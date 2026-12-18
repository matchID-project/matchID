import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BulkCaptureStorage, maxCaptureBytes, maxSegmentBytes } from './bulkCaptureStorage';

vi.setConfig({testTimeout: 15_000});

const exec = promisify(execFile);
const script = join(process.cwd(), 'scripts', 'extract-bulk-capture.mjs');
const name = 'capture-1800000000000-00000000-0000-0000-0000-000000000000.ndjson';
const newerName = name.replace('1800000000000', '1800000000001');
const marker = 'synthetic-fragment';
const secret = 'synthetic-extractor-environment-secret';
const capture = JSON.stringify({v: 2, type: 'capture', body: `{}\n{"query":"${marker}"}\n`}) + '\n';
const stats = JSON.stringify({v: 2, type: 'stats', eligible: 3}) + '\n';
const at = (minute: number) => new Date(1800000000000 + minute * 60000).toISOString();
const windowId = 'window-0123456789ab';
const jobHash = 'b'.repeat(64);
const counters = {busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0, writeErrors: 0};
const heartbeat = (minute: number, eligible: number, recordSeq: number, busySkips = 0) => JSON.stringify({
  v: 2, type: 'stats', series: 'one', recordSeq, lostMarkers: 0, at: at(minute), ...counters,
  search: {...counters, since: at(0), eligible, busySkips},
}) + '\n';
const interactive = (minute: number, seq: number, recordSeq: number) => JSON.stringify({
  v: 2, type: 'search', series: 'one', recordSeq, seq, at: at(minute), body: marker,
}) + '\n';
const diagnostics = 'Bulk capture export requires Node child process, stream and inspector diagnostics to be disabled.\n';
const exportFailure = 'Bulk capture export failed or its verification did not pass.\n';
const deleteFailure = 'Bulk capture deletion could not be confirmed. The verified export was retained.\n';
let root: string;
let output: string;
let log: string;
const check = (target = jobHash) => exec(process.execPath,
  [join(process.cwd(), 'scripts', 'check-bulk-window.mjs'), output, windowId, target]);

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), 'node_modules', '.capture-extractor-'));
  output = join(root, windowId);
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
const wantsCredentials = fail === 'credentials';
if (process.env.SYNTHETIC_PROFILE !== (wantsCredentials ? 'test-profile' : undefined) ||
    process.env.SYNTHETIC_TOKEN !== (wantsCredentials ? 'test-token' : undefined)) process.exit(3);
if (args.slice(0, 4).join() !== '--context,production-test,--namespace,matchid-prod') process.exit(2);
if (args[4] === 'get' && args.slice(5, 8).join() === 'pods,-l,app.kubernetes.io/name=deces-backend') {
  fs.appendFileSync(join(root, 'kubectl.log'), 'get\\n');
  while (fail === 'stall' && !fs.existsSync(join(root, 'resume'))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (fail === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  process.stdout.write('backend-a\\nbackend-b\\n');
} else if (args[4] === 'exec' && args.slice(6, 11).join() === '-c,deces-backend,--,node,-e') {
  const pod = args[5];
  const operation = args[13];
  const file = join(root, pod, args[14] ?? '');
  fs.appendFileSync(join(root, 'kubectl.log'), pod + ' ' + operation + '\\n');
  if (pod === 'backend-a' && operation === fail) process.exit(42);
  if (operation === 'list' && fail === 'save-script') fs.writeFileSync(join(root, 'remote-script'), args[11]);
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

const run = async (options: {
  remove?: boolean; incremental?: boolean; env?: NodeJS.ProcessEnv; failure?: string; failSync?: boolean; passEnv?: string;
} = {}) => {
  await writeFile(join(root, 'failure-mode'), options.failure ?? '');
  const argv = ['--context', 'production-test', ...(options.remove ? ['--delete'] : []),
    ...(options.incremental ? ['--incremental'] : []),
    ...(options.passEnv === undefined ? [] : ['--pass-env', options.passEnv]), output];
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
        PATH: root + delimiter + process.env.PATH, SYNTHETIC_SECRET: secret,
        SYNTHETIC_PROFILE: 'test-profile', SYNTHETIC_TOKEN: 'test-token'},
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
  const result = await run({env, passEnv: 'SYNTHETIC_PROFILE,SYNTHETIC_TOKEN'});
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

it('exports each verified segment once and checks full batches across polls without printing data', async () => {
  await mkdir(output, {mode: 0o700});
  const jobId = 'b'.repeat(64);
  const batch = (index: number, recordSeq = index + 1) => JSON.stringify({
    recordSeq, attempt: 1, transportRetries: 0,
    v: 2, type: 'capture', jobId, series: 'one', at: at(2), engineMs: 32,
    batch: index, items: 50, body: JSON.parse(capture).body.repeat(50),
  }) + '\n';
  const end = JSON.stringify({v: 2, type: 'jobEnd', jobId, series: 'one', singleAttempt: true, recordSeq: 3, at: at(3), rows: 100}) + '\n';
  await writeFile(join(root, 'backend-a', name), batch(1) + end);
  await writeFile(join(root, 'backend-b', name), interactive(0, 1, 4) + heartbeat(1, 1, 5));
  const first = await run({incremental: true});
  expect(first.code).toBe(0);
  expect(first.stderr).toBe('');
  expect(first.stdout).toMatch(/^(records=\d+ captures=\d+ bytes=\d+ sha256=[a-f0-9]{64}\n){2}expiredSegments=0\n$/);
  await expect(check()).rejects.toMatchObject({code: 2, stdout: 'missingRecords=1\njobs=1 complete=0\n', stderr: ''});
  await writeFile(join(root, 'backend-b', newerName), batch(0), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  expect(await run({incremental: true})).toEqual({code: 0, stdout: 'expiredSegments=0\n', stderr: ''});
  expect((await readFile(log, 'utf8')).match(/ read/g)).toHaveLength(3);
  await expect(check()).rejects.toMatchObject({code: 2, stdout: expect.stringContaining('hourComplete=0'), stderr: ''});
  await writeFile(join(root, 'backend-b', newerName.replace('1800000000001', '1800000000002')),
    interactive(59, 2, 6) + interactive(60, 3, 7) + heartbeat(61, 3, 8), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  const {stdout, stderr} = await check();
  expect(stderr).toBe('');
  expect(stdout.includes(marker)).toBe(false);
  expect(stdout).toContain(`rows=100 captures=2 sha256=${jobId}\njobs=1 complete=1\nselectedSha256=${jobId}`);
  expect(stdout).toContain(`interactive=2 perMinute=1,${'0,'.repeat(58)}1 missing=0`);
  expect(stdout).toContain('hourComplete=1');
  for (const file of await readdir(output)) {
    // eslint-disable-next-line no-bitwise
    expect((await stat(join(output, file))).mode & 0o777).toBe(0o600);
  }
  await writeFile(join(root, 'backend-a', newerName), batch(1, 9), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  await expect(check()).rejects.toMatchObject({code: 2});
  await writeFile(join(output, (await readdir(output))[0]), marker);
  await expect(check()).rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
  expect((await run({incremental: true, remove: true})).code).toBe(1);
  expect(await readFile(log, 'utf8')).not.toContain('delete');
});

it('checks the requested job and rejects missing sequences and counter increases around the first job', async () => {
  await mkdir(output, {mode: 0o700});
  const job = (minute: number, jobId: string, recordSeq: number) => JSON.stringify({
    ...JSON.parse(capture), series: 'one', recordSeq, attempt: 1, transportRetries: 0, jobId, batch: 0, items: 1, at: at(minute), engineMs: 0,
  }) + '\n' + JSON.stringify({v: 2, type: 'jobEnd', series: 'one', recordSeq: recordSeq + 1, singleAttempt: true, jobId, rows: 1, at: at(minute)}) + '\n';
  const data = job(150, 'a'.repeat(64), 1) + job(40, jobHash, 3) + heartbeat(9, 5, 5, 1) +
    interactive(10, 6, 6) + interactive(69, 8, 7) + heartbeat(70, 8, 8, 2);
  await writeFile(join(root, 'backend-a', name), data);
  await writeFile(join(root, 'backend-b', name), data);
  expect((await run({incremental: true})).code).toBe(0);
  await expect(check()).rejects.toMatchObject({code: 2, stderr: '',
    stdout: expect.stringMatching(/selectedSha256=b{64}\ninteractive=2 .* missing=1\nbulk busySkips=0 .*\nsearch busySkips=1 .*\nhourComplete=0/),
  });
});

const writeWindow = async (options: {
  body?: string; attempt?: number; transportRetries?: number; singleAttempt?: boolean; gap?: number; lostMarkers?: number;
} = {}) => {
  await mkdir(output, {mode: 0o700});
  const batch = {
    ...JSON.parse(capture), series: 'one', jobId: jobHash, batch: 0, items: 1, at: at(2), engineMs: 1,
    body: options.body ?? JSON.parse(capture).body, attempt: options.attempt ?? 1,
    transportRetries: options.transportRetries ?? 0, recordSeq: 1 + (options.gap ?? 0),
  };
  const end = {v: 2, type: 'jobEnd', series: 'one', jobId: jobHash, rows: 1, at: at(3),
    recordSeq: batch.recordSeq + 1, singleAttempt: options.singleAttempt ?? true};
  const tick = {...JSON.parse(heartbeat(61, 1, batch.recordSeq + 3)), lostMarkers: options.lostMarkers ?? 0};
  const data = JSON.stringify(batch) + '\n' + JSON.stringify(end) + '\n' +
    interactive(1, 1, batch.recordSeq + 2) + JSON.stringify(tick) + '\n';
  const hash = createHash('sha256').update(data).digest('hex');
  await writeFile(join(output, hash + '.ndjson'), data, {mode: 0o600});
};

it.each([{attempt: 2}, {singleAttempt: false}, {transportRetries: 1}])(
  'rejects a lone capture when a retry could hide a missing request %o', async options => {
    await writeWindow(options);
    await expect(check()).rejects.toMatchObject({code: 2, stderr: '', stdout: expect.stringContaining('complete=0')});
  });

it.each(['missing newline', 'truncated query', 'invalid header', 'array query'])(
  'rejects a digest-valid body with %s without printing content', async kind => {
    const body = JSON.parse(capture).body;
    const invalid = {
      'missing newline': body.slice(0, -1), 'truncated query': body.slice(0, -2) + '\n',
      'invalid header': 'null' + body.slice(2), 'array query': '{}\n[]\n',
    };
    await writeWindow({body: invalid[kind]});
    await expect(check()).rejects.toMatchObject({code: 2, stderr: '', stdout: 'missingRecords=0\njobs=1 complete=0\n'});
  });

it('detects an entire segment evicted before the first list', async () => {
  await writeWindow({gap: 3});
  await expect(check()).rejects.toMatchObject({code: 2, stdout: expect.stringMatching(/missingRecords=3[\s\S]*hourComplete=0/)});
});

it('rejects a lost completion marker during the hour', async () => {
  await writeWindow({lostMarkers: 1});
  await expect(check()).rejects.toMatchObject({code: 2, stdout: expect.stringMatching(/lostMarkers=1[\s\S]*hourComplete=0/)});
});

const wrapper = async () => {
  const path = join(root, 'export-bulk-window.sh');
  const source = await readFile(join(process.cwd(), 'scripts', 'export-bulk-window.sh'), 'utf8');
  await writeFile(path, source.replace(/^base=.*$/m, 'base="$PWD"')
    .replace(/^scripts=.*$/m, 'scripts="' + join(process.cwd(), 'scripts') + '"'));
  return (...args: string[]) => exec('bash', [path, ...args], {
    cwd: root, env: {...process.env, NODE_DEBUG: '', NODE_OPTIONS: '', PATH: root + delimiter + process.env.PATH},
  });
};

it('isolates a fresh window and refuses a stale directory or a different job as the gate', async () => {
  await writeWindow();
  const runWindow = await wrapper();
  const fresh = (await runWindow('--init')).stdout.trim();
  expect(fresh).not.toBe(windowId);
  expect((await runWindow('--check', windowId, jobHash)).stdout).toContain('hourComplete=1');
  await expect(runWindow('--check', fresh, jobHash)).rejects.toMatchObject({code: 2});
  await expect(runWindow('--check', windowId, 'a'.repeat(64))).rejects.toMatchObject({code: 2});
  await expect(runWindow('--check', windowId)).rejects.toMatchObject({code: 2});
  await expect(exec(process.execPath, [join(process.cwd(), 'scripts', 'check-bulk-window.mjs'), output, fresh, jobHash]))
    .rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
});

it('locks the entire poll across windows and alerts on delayed successful exports', async () => {
  const runWindow = await wrapper();
  const first = (await runWindow('--init')).stdout.trim();
  const second = (await runWindow('--init')).stdout.trim();
  await writeFile(join(root, 'failure-mode'), 'stall');
  // Test the lock independently of host speed. Advance the apparent interval below.
  await writeFile(join(root, 'date'), '#!/bin/sh\necho 1800000000000\n', {mode: 0o700});
  const poll = runWindow('production-test', first);
  try {
    await vi.waitFor(() => stat(log), {timeout: 4000});
    await expect(runWindow('production-test', second)).rejects.toMatchObject({code: 3, stderr: 'pollBusy=1\n'});
  } finally {
    await writeFile(join(root, 'resume'), '');
  }
  expect((await poll).stderr).toBe('');
  expect((await readFile(log, 'utf8')).match(/get/g)).toHaveLength(1);
  await writeFile(join(root, 'failure-mode'), '');
  await writeFile(join(root, first, '.last-success'), '1\n');
  await expect(runWindow('production-test', first)).rejects.toMatchObject({code: 3, stderr: 'pollDelayed=1\n'});
});

it('terminates hung kubectl discovery within the poll deadline', async () => {
  const runWindow = await wrapper();
  const id = (await runWindow('--init')).stdout.trim();
  await writeFile(join(root, 'failure-mode'), 'hang');
  await expect(runWindow('production-test', id)).rejects.toMatchObject({code: 1, stderr: 'pollFailed=1\n'});
}, 11_000);

it('deletes only verified sealed segments with --delete and preserves the durable export', async () => {
  expect(await run({remove: true})).toEqual({code: 0, stdout: summary + 'deletedSegments=2\n', stderr: ''});
  expect(await readdir(join(root, 'backend-a'))).toEqual([name + '.open']);
  expect(await readdir(join(root, 'backend-b'))).toEqual([]);
  expect(await readFile(output, 'utf8')).toBe(capture + stats + capture);
});

it('passes only explicitly named credentials through discovery, reads and deletes', async () => {
  expect(await run({remove: true, failure: 'credentials', passEnv: 'SYNTHETIC_PROFILE,SYNTHETIC_TOKEN'})).toEqual({
    code: 0, stdout: summary + 'deletedSegments=2\n', stderr: '',
  });
});

it.each(['', 'SYNTHETIC_PROFILE=test-profile', 'SYNTHETIC_PROFILE,', 'SYNTHETIC-PROFILE'])('rejects an invalid --pass-env list %j', async passEnv => {
  expect(await run({passEnv})).toEqual({
    code: 1, stdout: '',
    stderr: 'Usage: node scripts/extract-bulk-capture.mjs --context CONTEXT [--pass-env NAME[,NAME]] ([--delete] OUTPUT.ndjson | --incremental DIRECTORY)\n',
  });
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
  await expect(stat(output)).rejects.toMatchObject({code: 'ENOENT'});
});

it('recovers an old lock left before the reader wrote its PID', async () => {
  const lock = join(root, 'backend-a', '.reader.lock');
  await writeFile(lock, '', {mode: 0o600});
  await utimes(lock, 0, 0);
  expect(await run()).toEqual({code: 0, stdout: summary, stderr: ''});
  await expect(stat(lock)).rejects.toMatchObject({code: 'ENOENT'});
});

it.runIf(process.platform === 'linux')('bounds allocated blocks while a stalled reader holds a pruned segment', async () => {
  expect(await run({failure: 'save-script'})).toEqual({code: 0, stdout: summary, stderr: ''});
  const remoteScript = await readFile(join(root, 'remote-script'), 'utf8');
  const directory = join(root, 'bounded');
  await mkdir(directory);
  const createdAt = Date.now() - 10_000;
  const segmentPath = (offset: number) => join(directory, `capture-${createdAt + offset}-${name.slice(22)}`);
  const payload = Buffer.alloc(maxSegmentBytes, 97);
  await writeFile(segmentPath(0), payload, {mode: 0o600});
  const original = await stat(segmentPath(0));
  const largeSegment = Buffer.alloc(8193);
  const smallSegment = Buffer.alloc(4097);
  // Fill the slots with files just past block boundaries, near the old cap.
  for (let start = 1; start < 4096; start += 32) {
    await Promise.all(Array.from({length: Math.min(32, 4096 - start)}, (_, index) => {
      const offset = start + index;
      return writeFile(segmentPath(offset), offset % 8 ? largeSegment : smallSegment, {mode: 0o600});
    }));
  }

  const remoteArgs = ['-e', remoteScript, '--'];
  const remoteEnv = {BACKEND_BULK_CAPTURE_DIR: directory};
  const path = basename(segmentPath(0));
  const readArgs = ['read', path, String(payload.length)];
  const reader = spawn(process.execPath, [...remoteArgs, ...readArgs], {env: remoteEnv, stdio: ['ignore', 'pipe', 'ignore']});
  reader.stdout.once('data', () => reader.stdout.pause());
  const closed = once(reader, 'close');
  const lock = join(directory, '.reader.lock');
  const fdDirectory = `/proc/${reader.pid}/fd`;
  const runRemote = (...args: string[]) => exec(process.execPath, [...remoteArgs, ...args], {env: remoteEnv, timeout: 5000});
  try {
    const descriptor = await vi.waitFor(async () => {
      for (const fd of await readdir(fdDirectory)) {
        const fdPath = join(fdDirectory, fd);
        const info = await stat(fdPath).catch(() => undefined);
        if (info?.ino === original.ino && info.dev === original.dev) return fdPath;
      }
      throw new Error('Reader has not opened the segment');
    });
    expect(await readFile(lock, 'utf8')).toBe(`${reader.pid}\n`);
    await utimes(lock, 0, 0);
    const hash = createHash('sha256').update(payload).digest('hex');
    for (const args of [['list'], readArgs, ['delete', path, String(payload.length), hash]]) {
      await expect(runRemote(...args)).rejects.toMatchObject({
        code: 1, stdout: '', stderr: 'Bulk capture remote operation failed.\n',
      });
    }
    await utimes(lock, new Date(), new Date());
    const storage = new BulkCaptureStorage(directory, maxCaptureBytes, 64 * maxSegmentBytes, 60_000);
    const line = 'a'.repeat(64 * 1024 - 1) + '\n';
    for (let i = 0; i < 32; i++) await storage.append(line, line.length);
    await storage.seal();
    await expect(stat(segmentPath(0))).rejects.toMatchObject({code: 'ENOENT'});
    const pinned = await stat(descriptor);
    expect(pinned).toMatchObject({nlink: 0, size: maxSegmentBytes, blocks: original.blocks});
    expect(pinned.blocks).toBeGreaterThan(0);
    const linked = await Promise.all((await readdir(directory)).map(file => stat(join(directory, file))));
    expect(Math.max(...linked.map(file => file.size))).toBe(maxSegmentBytes);
    const blocks = linked.reduce((total, file) => total + file.blocks, pinned.blocks);
    expect(blocks * 512 + 1024 * 1024).toBeLessThanOrEqual(48 * 1024 * 1024);
    // A disconnected or stalled workstation must not pin the reader forever.
    const [code] = await closed;
    expect(code).toBe(1);
  } finally {
    if (reader.exitCode === null) reader.kill('SIGKILL');
  }
  expect(await readFile(lock, 'utf8')).toBe(`${reader.pid}\n`);
  expect((await runRemote(...readArgs)).stdout).toBe('0');
  await expect(stat(lock)).rejects.toMatchObject({code: 'ENOENT'});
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
