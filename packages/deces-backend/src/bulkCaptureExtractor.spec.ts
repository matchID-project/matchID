import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({testTimeout: 15_000});

const exec = promisify(execFile);
const script = join(process.cwd(), 'scripts', 'extract-bulk-capture.mjs');
const name = 'capture-1800000000000-00000000-0000-0000-0000-000000000000.ndjson';
const newerName = name.replace('1800000000000', '1800000000001');
const marker = 'synthetic-fragment';
const secret = 'synthetic-extractor-environment-secret';
const capture = JSON.stringify({v: 2, type: 'capture', body: `{}\n{"query":"${marker}"}\n`}) + '\n';
const stats = JSON.stringify({v: 2, type: 'stats', eligible: 3}) + '\n';
const diagnostics = 'Bulk capture export requires Node child process, stream and inspector diagnostics to be disabled.\n';
const exportFailure = 'Bulk capture export failed or its verification did not pass.\n';
const deleteFailure = 'Bulk capture deletion could not be confirmed. The verified export was retained.\n';
let root: string;
let output: string;
let log: string;

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), 'node_modules', '.capture-extractor-'));
  output = join(root, 'out.ndjson');
  log = join(root, 'kubectl.log');
  for (const pod of ['backend-a', 'backend-b']) await mkdir(join(root, pod));
  await writeFile(join(root, 'backend-a', name), capture + stats, {mode: 0o600});
  await writeFile(join(root, 'backend-a', name + '.open'), capture, {mode: 0o600});
  await writeFile(join(root, 'backend-b', name), capture, {mode: 0o600});
  await writeFile(join(root, 'kubectl'), `#!${process.execPath}
const fs = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const root = __dirname;
const fail = fs.readFileSync(join(root, 'failure-mode'), 'utf8');
const marker = 'synthetic-fragment';
process.stderr.write(marker + '\\n');
if (process.env.SYNTHETIC_SECRET !== undefined) process.exit(3);
if (args.slice(0, 4).join() !== '--context,production-test,--namespace,matchid-prod') process.exit(2);
if (args[4] === 'get' && args.slice(5, 8).join() === 'pods,-l,app.kubernetes.io/name=deces-backend') {
  fs.appendFileSync(join(root, 'kubectl.log'), 'get\\n');
  process.stdout.write('backend-a\\nbackend-b\\n');
} else if (args[4] === 'exec' && args.slice(6, 11).join() === '-c,deces-backend,--,node,-e') {
  const pod = args[5];
  const operation = args[13];
  const file = join(root, pod, args[14] ?? '');
  fs.appendFileSync(join(root, 'kubectl.log'), pod + ' ' + operation + '\\n');
  if (pod === 'backend-a' && operation === fail) process.exit(42);
  if (pod === 'backend-a' && operation === 'read' && fail === 'turnover' && args[14].includes('1800000000001')) {
    fs.unlinkSync(file);
  }
  if (pod === 'backend-a' && (fail === 'changed-' + operation)) {
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(marker, 'synthetic-replaced'));
  }
  const result = spawnSync(process.execPath, args.slice(10), {
    encoding: 'utf8',
    env: {...process.env, BACKEND_BULK_CAPTURE_DIR: join(root, pod)},
  });
  if (fail === 'count' && pod === 'backend-a' && operation === 'list') {
    const manifest = JSON.parse(result.stdout);
    manifest.segments[0].count++;
    process.stdout.write(JSON.stringify(manifest));
  } else {
    process.stdout.write(result.stdout);
  }
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
} else {
  process.exitCode = 2;
}
`, {mode: 0o700});
});

afterEach(async () => {
  await rm(root, {recursive: true, force: true});
});

const run = async (options: {remove?: boolean; env?: NodeJS.ProcessEnv; failure?: string; failSync?: boolean} = {}) => {
  await writeFile(join(root, 'failure-mode'), options.failure ?? '');
  const argv = ['--context', 'production-test', ...(options.remove ? ['--delete'] : []), output];
  const args = options.failSync ? ['--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import {syncBuiltinESMExports} from 'node:module';
    const open = fs.open;
    fs.open = async (...args) => {
      const file = await open(...args);
      if (args[1] === 'r') file.sync = async () => { throw new Error('synthetic-fragment'); };
      return file;
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(pathToFileURL(script).href)});
  `, '--', ...argv] : [script, ...argv];
  try {
    const {stdout, stderr} = await exec(process.execPath, args, {
      timeout: 12_000,
      env: {...process.env, NODE_DEBUG: '', NODE_OPTIONS: '', ...options.env,
        PATH: root + delimiter + process.env.PATH, SYNTHETIC_SECRET: secret},
    });
    return {code: 0, stdout, stderr};
  } catch (error) {
    return {code: error.code, stdout: error.stdout, stderr: error.stderr};
  }
};

const summary = `records=3 captures=2 bytes=${Buffer.byteLength(capture + stats + capture)} expiredSegments=0\n`;

it.each([
  {NODE_DEBUG: 'stream'},
  {NODE_DEBUG: 'str*'},
  {NODE_DEBUG: 'child_process'},
  {NODE_DEBUG: 'child*'},
  {NODE_DEBUG: 'inspector'},
  {NODE_OPTIONS: '--inspect-port=0'},
  {NODE_OPTIONS: '--inspect=0 --inspect-publish-uid=http'},
])('refuses to open the export or run kubectl with diagnostic settings %o', async env => {
  const result = await run({env});
  expect(result).toEqual({code: 1, stdout: '', stderr: diagnostics});
  expect(result.stdout + result.stderr).not.toContain(secret);
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
  await expect(stat(output)).rejects.toMatchObject({code: 'ENOENT'});
});

it('refuses wildcard diagnostics before kubectl or file access without exposing the environment', async () => {
  const {code, stdout, stderr} = await run({env: {NODE_DEBUG: '*'}});
  expect(code).toBe(1);
  expect(stdout).toBe('');
  // Node can emit module loader diagnostics before the script runs.
  expect(stderr.endsWith(diagnostics)).toBe(true);
  expect(stdout + stderr).not.toContain(secret);
  expect(stdout + stderr).not.toContain(marker);
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
  await expect(stat(output)).rejects.toMatchObject({code: 'ENOENT'});
});

it('exports sealed files from every selected pod and prints only the verified totals', async () => {
  expect(await run()).toEqual({code: 0, stdout: summary, stderr: ''});
  expect(await readFile(output, 'utf8')).toBe(capture + stats + capture);
  // eslint-disable-next-line no-bitwise
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  expect(await readFile(log, 'utf8')).toBe('get\nbackend-a list\nbackend-b list\nbackend-a read\nbackend-b read\n');
  expect(await run({remove: true})).toEqual({code: 1, stdout: '', stderr: exportFailure});
  expect(await readdir(join(root, 'backend-a'))).toEqual([name, name + '.open']);
});

it('deletes only verified sealed segments with --delete and preserves the durable export', async () => {
  expect(await run({remove: true})).toEqual({code: 0, stdout: summary + 'deletedSegments=2\n', stderr: ''});
  expect(await readdir(join(root, 'backend-a'))).toEqual([name + '.open']);
  expect(await readdir(join(root, 'backend-b'))).toEqual([]);
  expect(await readFile(output, 'utf8')).toBe(capture + stats + capture);
});

it.each([false, true])('keeps verified segments on both sides of a retention race with delete=%s', async remove => {
  await writeFile(join(root, 'backend-a', newerName), capture, {mode: 0o600});
  expect(await run({remove, failure: 'turnover'})).toEqual({
    code: 0,
    stdout: summary.replace('expiredSegments=0', 'expiredSegments=1') + (remove ? 'deletedSegments=2\n' : ''),
    stderr: '',
  });
  expect(await readFile(output, 'utf8')).toBe(capture + stats + capture);
  expect(await readFile(log, 'utf8')).toBe('get\nbackend-a list\nbackend-b list\nbackend-a read\nbackend-a read\nbackend-b read\n' +
    (remove ? 'backend-a delete\nbackend-b delete\n' : ''));
  expect(await readdir(join(root, 'backend-a'))).toEqual(remove ? [name + '.open'] : [name, name + '.open']);
  expect(await readdir(join(root, 'backend-b'))).toEqual(remove ? [] : [name]);
});

it.each(['changed-read', 'count', 'read'])('removes a partial export and never deletes after %s', async failure => {
  expect(await run({remove: true, failure})).toEqual({
    code: 1, stdout: '', stderr: exportFailure,
  });
  await expect(stat(output)).rejects.toMatchObject({code: 'ENOENT'});
  expect(await readFile(log, 'utf8')).not.toContain('delete');
});

it('never requests deletion if the destination directory sync fails', async () => {
  expect(await run({remove: true, failSync: true})).toEqual({code: 1, stdout: '', stderr: exportFailure});
  expect(await readFile(log, 'utf8')).toContain('backend-b read');
  expect(await readFile(log, 'utf8')).not.toContain('delete');
});

it.each(['changed-delete', 'delete'])('retains the export and reports only confirmed deletions after %s', async failure => {
  expect(await run({remove: true, failure})).toEqual({
    code: 1, stdout: summary + 'deletedSegments=1\n', stderr: deleteFailure,
  });
  expect(await readFile(output, 'utf8')).toBe(capture + stats + capture);
  expect(await readdir(join(root, 'backend-a'))).toEqual([name, name + '.open']);
  expect(await readdir(join(root, 'backend-b'))).toEqual([]);
});
