import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { BulkCaptureStorage, maxCaptureBytes, maxSegmentBytes } from './bulkCaptureStorage';

vi.setConfig({testTimeout: 15_000});

const exec = promisify(execFile);
let script: string;
const scripts = join(process.cwd(), 'scripts');
const epoch = Math.floor(Date.now() / 1000) * 1000 - 65 * 60_000;
const name = 'capture-' + epoch + '-00000000-0000-0000-0000-000000000000.ndjson';
const newerName = name.replace(String(epoch), String(epoch + 1));
const marker = 'synthetic-fragment';
const secret = 'synthetic-extractor-environment-secret';
const capture = JSON.stringify({v: 2, type: 'capture', body: `{}\n{"query":"${marker}"}\n`}) + '\n';
const stats = JSON.stringify({v: 2, type: 'stats', eligible: 3}) + '\n';
const at = (minute: number) => new Date(epoch + minute * 60000).toISOString();
const windowId = 'window-0123456789ab';
const jobHash = 'b'.repeat(64);
const binding = {windowId, context: 'production-test', pod: 'backend-a', uid: 'uid-a', series: 'one',
  start: at(-1), since: at(0), until: at(1560).replace('.000Z', 'Z')};
const bind = async (settings = binding) => {
  await mkdir(output, {mode: 0o700});
  await writeFile(join(output, '.window.json'), JSON.stringify(settings), {mode: 0o600});
};
const counters = {eligible: 1, sampled: 1, writesOk: 1, busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0, writeErrors: 0};
const heartbeat = (minute: number, eligible: number, recordSeq: number, busySkips = 0) => JSON.stringify({
  v: 2, type: 'stats', series: 'one', recordSeq, lostMarkers: 0, elapsedMs: minute * 60_000, at: at(minute), ...counters,
  search: {...counters, since: at(0), eligible, sampled: eligible, writesOk: eligible - busySkips, busySkips,
    scrollOverlap: 0, scrollInFlight: 0},
}) + '\n';
const interactive = (minute: number, seq: number, recordSeq: number) => JSON.stringify({
  v: 2, type: 'search', series: 'one', recordSeq, seq, at: at(minute), body: JSON.stringify({query: marker}),
  route: 'GET /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', engineMs: 1, status: 200,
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
  root = await realpath(await mkdtemp(join(process.cwd(), 'node_modules', '.capture-extractor-')));
  // Redirect the compiled-in private base only in disposable copies, never by CLI or environment.
  script = join(root, 'extract-bulk-capture.mjs');
  for (const file of ['capture-window.mjs', 'check-bulk-window.mjs', 'extract-bulk-capture.mjs', 'export-bulk-window.sh']) {
    const source = await readFile(join(scripts, file), 'utf8');
    await writeFile(join(root, file), source
      .replaceAll('/home/antoinefa/src/matchID/matchID/tmp/bench-cache/bulk-capture-private', root)
      .replace('bavail * bsize', '100 * 1024 ** 3'));
  }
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
  if (args.at(-1).includes('.metadata.uid')) {
    process.stdout.write('backend-a ' + (fail === 'replaced' ? 'uid-b' : 'uid-a') + '\\n');
    if (fail === 'extra') process.stdout.write('backend-b uid-b\\n');
  } else process.stdout.write('backend-a\\nbackend-b\\n');
} else if (args[4] === 'exec' && args.slice(6, 11).join() === '-c,deces-backend,--,node,-e') {
  const pod = args[5];
  const operation = args[13];
  const file = join(root, pod, args[14] ?? '');
  fs.appendFileSync(join(root, 'kubectl.log'), pod + ' ' + operation + '\\n');
  if (pod === 'backend-a' && operation === fail) process.exit(42);
  if (operation === 'list' && fail === 'save-script') fs.writeFileSync(join(root, 'remote-script'), args[11]);
  if (pod === 'backend-a' && operation === 'read' && fail === 'turnover' && args[14].includes('${epoch + 1}')) {
    fs.unlinkSync(file);
  }
  if (pod === 'backend-a' && (fail === 'changed-' + operation)) {
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(marker, 'synthetic-replaced'));
  }
  const until = fail === 'wrongYear' ? '2099-01-01T00:00:00Z' : '${binding.until}';
  if (operation === 'list' && args[14] === 'window') {
    fs.writeFileSync(join(root, pod, '.heartbeat'), JSON.stringify({
      series: fail === 'restart' ? 'two' : 'one', since: '${binding.since}', until,
      elapsedMs: fail === 'clock' ? 0 : Date.now() - ${epoch},
      at: new Date(Date.now() - (fail === 'stale' ? 120000 : 0)).toISOString(), pid: process.pid,
    }), {mode: 0o600});
  }
  const result = spawnSync(process.execPath, args.slice(10), {
    encoding: 'utf8',
    env: {...process.env, BACKEND_BULK_CAPTURE_DIR: fail === 'unset' ? '' : join(root, pod),
      BACKEND_BULK_CAPTURE_RATIO: '1', BACKEND_SEARCH_CAPTURE_RATIO: fail === 'disabled' ? '0' : '1',
      BACKEND_CAPTURE_UNTIL: until},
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

it.each([true, false])('refuses unsafe destinations before discovery with incremental=%s', async incremental => {
  const shared = join(root, 'window-aaaaaaaaaaaa');
  const link = join(root, 'window-bbbbbbbbbbbb');
  const outside = join(root, 'backend-a', windowId);
  await mkdir(outside, {mode: 0o700});
  await mkdir(shared, {mode: 0o700});
  await symlink(shared, link);
  for (const destination of [link, shared, outside]) {
    if (destination === shared) await chmod(shared, 0o755);
    output = incremental ? destination : join(destination, 'export.ndjson');
    expect((await run({incremental})).code).toBe(1);
    await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
  }
});

it.each([true, false])('checks private base mode and ownership with incremental=%s', async incremental => {
  if (incremental) await bind();
  await chmod(root, 0o755);
  expect((await run({incremental})).code).toBe(1);
  await chmod(root, 0o700);
  await writeFile(script, (await readFile(script, 'utf8')).replace('info.uid !== process.getuid()', 'info.uid !== -1'));
  expect((await run({incremental})).code).toBe(1);
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
});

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
  await bind();
  const jobId = 'b'.repeat(64);
  const batch = (index: number, recordSeq = index + 1, minute = 0.1) => JSON.stringify({
    recordSeq, attempt: 1, transportRetries: 0,
    v: 2, type: 'capture', jobId, series: 'one', at: at(minute), engineMs: 32,
    batch: index, items: 50, body: JSON.parse(capture).body.repeat(50),
  }) + '\n';
  const end = JSON.stringify({v: 2, type: 'jobEnd', jobId, series: 'one', singleAttempt: true, recordSeq: 3, at: at(0.2), rows: 100}) + '\n';
  await writeFile(join(root, 'backend-a', name), batch(1) + end);
  const tick = (minute: number, eligible: number, seq: number) => JSON.stringify({
    ...JSON.parse(heartbeat(minute, eligible, seq)), eligible: 2, sampled: 2, writesOk: 2,
  }) + '\n';
  await writeFile(join(root, 'backend-a', newerName), tick(1, 0, 4) + tick(2, 0, 5) + tick(3, 0, 6) + interactive(4, 1, 7) + tick(4, 1, 8), {mode: 0o600});
  const first = await run({incremental: true});
  expect(first.code).toBe(0);
  expect(first.stderr).toBe('');
  expect(first.stdout).toMatch(/^(records=\d+ captures=\d+ bytes=\d+ sha256=[a-f0-9]{64}\n){2}expiredSegments=0\n$/);
  await expect(check()).rejects.toMatchObject({code: 2, stdout: 'missingRecords=1\njobs=1 complete=0\n', stderr: ''});
  await writeFile(join(root, 'backend-a', name.replace(String(epoch), String(epoch + 2))), batch(0), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  expect(await run({incremental: true})).toEqual({code: 0, stdout: 'expiredSegments=0\n', stderr: ''});
  expect((await readFile(log, 'utf8')).match(/ read/g)).toHaveLength(3);
  await expect(check()).rejects.toMatchObject({code: 2, stdout: expect.stringContaining('hourComplete=0'), stderr: ''});
  await writeFile(join(root, 'backend-a', name.replace(String(epoch), String(epoch + 3))),
    Array.from({length: 54}, (_, i) => tick(i + 5, 1, i + 9)).join('') +
    interactive(59, 2, 63) + tick(59, 2, 64) + interactive(60, 3, 65) + tick(60, 3, 66), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  const {stdout, stderr} = await check();
  expect(stderr).toBe('');
  expect(stdout.includes(marker)).toBe(false);
  expect(stdout).toContain(`rows=100 captures=2 sha256=${jobId}\njobs=1 complete=1\nselectedSha256=${jobId}`);
  expect(stdout).toContain(`interactive=2 perMinute=0,0,0,0,1,${'0,'.repeat(54)}1 missing=0`);
  expect(stdout).toContain('hourComplete=1');
  for (const file of await readdir(output)) {
    // eslint-disable-next-line no-bitwise
    expect((await stat(join(output, file))).mode & 0o777).toBe(0o600);
  }
  await writeFile(join(root, 'backend-a', name.replace(String(epoch), String(epoch + 4))), batch(1, 67, 61), {mode: 0o600});
  expect((await run({incremental: true})).code).toBe(0);
  await expect(check()).rejects.toMatchObject({code: 2});
  await writeFile(join(output, (await readdir(output)).find(file => file.endsWith('.ndjson'))), marker);
  await expect(check()).rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
  expect((await run({incremental: true, remove: true})).code).toBe(1);
  expect(await readFile(log, 'utf8')).not.toContain('delete');
});

it('checks the requested job and rejects missing sequences and counter increases around the first job', async () => {
  await bind();
  const job = (minute: number, jobId: string, recordSeq: number) => JSON.stringify({
    ...JSON.parse(capture), series: 'one', recordSeq, attempt: 1, transportRetries: 0, jobId, batch: 0, items: 1, at: at(minute), engineMs: 0,
  }) + '\n' + JSON.stringify({v: 2, type: 'jobEnd', series: 'one', recordSeq: recordSeq + 1, singleAttempt: true, jobId, rows: 1, at: at(minute)}) + '\n';
  let data = '';
  let seq = 0;
  for (let minute = 1; minute <= 70; minute++) {
    if (minute === 5 || minute === 40) {
      data += job(minute, minute === 5 ? 'a'.repeat(64) : jobHash, seq + 1);
      seq += 2;
    }
    if (minute === 10 || minute === 69) data += interactive(minute, minute === 10 ? 2 : 4, ++seq);
    const bulk = Number(minute >= 5) + Number(minute >= 40);
    const eligible = minute < 9 ? 0 : minute < 10 ? 1 : minute < 69 ? 2 : 4;
    data += JSON.stringify({...JSON.parse(heartbeat(minute, eligible, ++seq, Math.ceil(eligible / 2))),
      eligible: bulk, sampled: bulk, writesOk: bulk}) + '\n';
  }
  await writeFile(join(root, 'backend-a', name), data);
  expect((await run({incremental: true})).code).toBe(0);
  await expect(check()).rejects.toMatchObject({code: 2, stderr: '',
    stdout: expect.stringMatching(/selectedSha256=b{64}\ninteractive=2 .* missing=1\nbulk busySkips=0 .*\nsearch busySkips=1 .*\nincompleteInteractive=1\nhourComplete=0/),
  });
});

const saveSeries = async (entries: any[]) => {
  const data = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
  const hash = createHash('sha256').update(data).digest('hex');
  await writeFile(join(output, hash + '.ndjson'), data, {mode: 0o600});
};

const writeWindow = async (options: {
  change?: (entries: any[]) => void; scrolls?: Record<string, unknown>[];
  search?: Record<string, unknown>; earlyMarker?: boolean; lateSearch?: boolean; stale?: boolean; regress?: boolean;
  body?: string; attempt?: number; transportRetries?: number; singleAttempt?: boolean; gap?: number; lostMarkers?: number;
} = {}) => {
  await bind(options.stale ? {...binding, start: at(10)} : binding);
  const jobMinute = options.scrolls ? 40 : 2;
  const batch = {
    ...JSON.parse(capture), series: 'one', jobId: jobHash, batch: 0, items: 1, at: at(jobMinute), engineMs: 1,
    body: options.body ?? JSON.parse(capture).body, attempt: options.attempt ?? 1,
    transportRetries: options.transportRetries ?? 0, recordSeq: 0,
  };
  const end = {v: 2, type: 'jobEnd', series: 'one', jobId: jobHash, rows: 1, at: at(jobMinute),
    recordSeq: 0, singleAttempt: options.singleAttempt ?? true};
  const entries: any[] = [];
  const searches = options.scrolls ?? [options.search];
  let eligible = 0;
  for (let minute = 1; minute <= 70; minute++) {
    if (minute === jobMinute) entries.push(batch, end);
    for (const search of searches) {
      if ((search?.minute ?? 4) === minute) entries.push({...JSON.parse(interactive(minute, ++eligible, 0)), ...search});
    }
    const bulk = Number(minute >= jobMinute);
    entries.push({...JSON.parse(heartbeat(minute, eligible, 0)), eligible: bulk, sampled: bulk, writesOk: bulk,
      lostMarkers: options.lostMarkers ?? 0});
  }
  if (options.regress) entries.push(JSON.parse(heartbeat(71, 0, 0)));
  if (options.lateSearch) entries.push(...entries.splice(entries.findIndex(e => e.type === 'search'), 1));
  options.change?.(entries);
  entries.forEach((entry, i) => { entry.recordSeq = i + 1 + (options.gap ?? 0); });
  if (options.earlyMarker) [batch.recordSeq, end.recordSeq] = [end.recordSeq, batch.recordSeq];
  await saveSeries(entries);
};

it.each([
  ['missing method', {method: undefined}], ['wrong method', {method: 'GET'}],
  ['missing endpoint', {endpoint: undefined}], ['unknown endpoint', {endpoint: '/other'}],
  ['missing route', {route: undefined}], ['unmatched route', {route: 'GET /other'}],
  ['negative duration', {engineMs: -1}], ['invalid duration', {engineMs: null}],
  ['truncated JSON', {body: '{"query":"synthetic-fragment'}], ['empty POST', {body: ''}],
  ['array search', {body: '[]'}], ['null scroll', {endpoint: '/_search/scroll', body: 'null'}],
  ['header only', {endpoint: '/_msearch', body: '{}\n'}],
  ['missing newline', {endpoint: '/_msearch', body: '{}\n{}'}],
  ['bad header', {endpoint: '/_msearch', body: '[]\n{}\n'}],
  ['bad query', {endpoint: '/_msearch', body: '{}\n{\n'}],
  ['unexpected body', {method: 'GET', endpoint: '/deces/_count'}],
] as const)('rejects digest-valid interactive records with %s', async (_kind, search) => {
  await writeWindow({search});
  await expect(check()).rejects.toMatchObject({code: 1, stdout: '', stderr: 'invalidInteractive=1\n'});
});

it.each([
  {endpoint: '/_msearch', body: '{}\n{}\n{}\n{}\n'},
  {endpoint: '/deces/_search?scroll=1m', cursorOut: jobHash},
  {endpoint: '/deces/_count', method: 'GET', body: ''},
  {endpoint: '/_cat/indices/deces?format=json', method: 'GET', body: ''},
])('accepts a valid interactive $endpoint', async search => {
  await writeWindow({search});
  expect((await check()).stdout).toContain('hourComplete=1');
});

const cursor = (id: string) => createHash('sha256').update('one\0' + id).digest('hex');
const openScroll = (id: string, minute: number) => ({minute, endpoint: '/deces/_search?scroll=1m', cursorOut: cursor(id)});
const page = (id: string, next: string, minute: number) => ({
  minute, endpoint: '/_search/scroll', body: JSON.stringify({scroll_id: id}), cursorIn: cursor(id), cursorOut: cursor(next),
});

it('resolves interleaved scrolls and rotations with setup before the hour', async () => {
  await writeWindow({scrolls: [
    openScroll('a', 2), openScroll('b', 3), page('b', 'c', 11), page('a', 'd', 12),
    page('c', 'c', 13), page('d', 'e', 14), page('c', 'f', 15),
  ]});
  const {stdout} = await check();
  expect(stdout).toContain('interactive=5 ');
  expect(stdout).toContain('hourComplete=1');
});

it('keeps unrelated searches replayable after an indeterminate attempt', async () => {
  await writeWindow({scrolls: [
    openScroll('a', 9), {...page('a', 'a', 10), status: 0, cursorOut: undefined},
    {minute: 11, status: 0}, {minute: 12}, openScroll('b', 13), page('b', 'b', 14),
  ]});
  expect((await check()).stdout).toContain('hourComplete=1');
});

it('ignores interactive loss after the closing snapshot', async () => {
  await writeWindow({change: entries => {
    entries.push(JSON.parse(interactive(71, 3, 0)), JSON.parse(heartbeat(71, 3, 0, 1)));
  }});
  expect((await check()).stdout).toContain('hourComplete=1');
});

const incomplete = {code: 2, stdout: expect.stringMatching(/incompleteInteractive=1\nhourComplete=0/), stderr: ''};

it.each([
  ['success first, stable', 'a', false], ['success first, rotated', 'b', false],
  ['timeout first, stable', 'a', true], ['timeout first, rotated', 'b', true],
] as const)('rejects overlapping attempts offline with %s', async (_label, next, timeoutFirst) => {
  const timeout = {...page('a', 'a', 21), status: 0, cursorOut: undefined, engineMs: 30_000};
  const success = {...page('a', next, 21), engineMs: 40};
  // Both finish before the same tick. Leave the live overlap counter zero.
  const [first, last] = timeoutFirst ? [timeout, success] : [success, timeout];
  await writeWindow({scrolls: [openScroll('a', 20), {...first, at: at(21 - 20 / 60_000)}, last]});
  await expect(check()).rejects.toMatchObject(incomplete);
  const runWindow = await wrapper();
  await expect(runWindow('--check', windowId, jobHash)).rejects.toMatchObject(incomplete);
});

it.each(['a', 'b'])('rejects a sticky overlap from setup within 1 ms when the first page issues %s', async next => {
  await writeWindow({scrolls: [openScroll('a', 2), page('a', next, 3), page('a', 'a', 3), {minute: 11}],
    change: entries => {
      for (const entry of entries) if (entry.elapsedMs >= 180_000) entry.search.scrollOverlap = 1;
    }});
  await expect(check()).rejects.toMatchObject(incomplete);
});

it('keeps an hour incomplete without scroll counters', async () => {
  await writeWindow({change: entries => {
    for (const entry of entries) if (entry.type === 'stats') {
      delete entry.search.scrollInFlight;
      delete entry.search.scrollOverlap;
    }
  }});
  await expect(check()).rejects.toMatchObject(incomplete);
});

it('waits for a pending continuation and accepts an unused timeout after settlement', async () => {
  let lastSeq: number;
  await writeWindow({scrolls: [openScroll('a', 69)], change: entries => {
    lastSeq = entries.length;
    entries[lastSeq - 1].search.scrollInFlight = 1;
  }});
  const runWindow = await wrapper();
  await expect(check()).rejects.toMatchObject(incomplete);
  await expect(runWindow('--check', windowId, jobHash)).rejects.toMatchObject(incomplete);
  await saveSeries([{...JSON.parse(interactive(70.1, 2, lastSeq + 1)), ...page('a', 'a', 71),
    status: 0, cursorOut: undefined, engineMs: 30_000}, JSON.parse(heartbeat(71, 2, lastSeq + 2))]);
  expect((await check()).stdout).toContain('hourComplete=1');
  expect((await runWindow('--check', windowId, jobHash)).stdout).toContain('hourComplete=1');
});

it('ignores unrelated timeout and reuse after the closing snapshot', async () => {
  await writeWindow({scrolls: [{minute: 11}], change: entries => {
    const later = [openScroll('a', 71), {...page('a', 'a', 71), status: 0, cursorOut: undefined}, page('a', 'a', 71)];
    later.forEach((entry, i) => entries.push({...JSON.parse(interactive(70 + (i + 1) / 60, i + 2, 0)), ...entry}));
    entries.push(JSON.parse(heartbeat(71, 4, 0)));
  }});
  expect((await check()).stdout).toContain('hourComplete=1');
  const runWindow = await wrapper();
  expect((await runWindow('--check', windowId, jobHash)).stdout).toContain('hourComplete=1');
});

it.each([1, 2])('checks the offline tolerance for successes overlapping by %i ms', async ms => {
  await writeWindow({scrolls: [openScroll('a', 2), page('a', 'a', 11), {...page('a', 'c', 12), engineMs: 60_000 + ms}]});
  if (ms === 1) expect((await check()).stdout).toContain('hourComplete=1');
  else await expect(check()).rejects.toMatchObject(incomplete);
});

it.each([
  ['origin before rollout', [page('a', 'b', 11)]],
  ['ambiguous origin', [openScroll('a', 2), openScroll('a', 3), page('a', 'b', 11)]],
  ['reused rotated cursor', [openScroll('a', 2), page('a', 'b', 11), page('a', 'c', 12)]],
  ['future origin', [page('a', 'b', 11), openScroll('a', 12)]],
  ['missing cursor', [{endpoint: '/_search/scroll', minute: 11}]],
  ['empty cursor', [openScroll(' ', 2), page(' ', 'b', 11)]],
  ['mismatched input digest', [openScroll('a', 2), {...page('b', 'c', 11), cursorIn: cursor('a')}]],
] as const)('rejects scroll chain with %s', async (_label, scrolls) => {
  await writeWindow({scrolls: [...scrolls]});
  await expect(check()).rejects.toMatchObject({code: 1, stdout: '', stderr: 'invalidInteractive=1\n'});
});

it('accepts quiet traffic with regular snapshots', async () => {
  await writeWindow();
  expect((await check()).stdout).toContain('hourComplete=1');
});

it.each(['forward step', 'backward step', 'slow drift', 'two ticks', 'writer order', 'impossible start'])(
  'rejects elapsed time evidence with %s', async fault => {
    await writeWindow({change: entries => {
      for (const entry of entries) {
        if (entry.type === 'stats' && entry.elapsedMs >= 600000) {
          if (fault === 'forward step') entry.elapsedMs -= 15000;
          if (fault === 'backward step') entry.elapsedMs += 15000;
          if (fault === 'slow drift') entry.elapsedMs *= 0.98;
        }
        if (entry.type === 'capture' || entry.type === 'jobEnd') {
          if (fault === 'writer order') entry.at = at(entry.type === 'capture' ? 25 : 26);
          if (fault === 'impossible start' && entry.type === 'capture') entry.engineMs = 180_000;
        }
      }
      if (fault === 'two ticks') {
        const keep = entries.filter(e => e.type !== 'stats' || [60000, 3600000].includes(e.elapsedMs));
        entries.splice(0, entries.length, ...keep);
      }
    }});
    await expect(check()).rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
  });

it.each([{stale: true}, {earlyMarker: true}, {lateSearch: true}, {regress: true}])(
  'rejects historical imports or inconsistent chronology %o', async options => {
    await writeWindow(options);
    await expect(check()).rejects.toMatchObject({code: expect.any(Number), stderr: ''});
  });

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

const init = ['--init', binding.context, binding.pod, binding.uid, binding.start, binding.until];
const wrapper = async () => {
  const path = join(root, 'export-bulk-window.sh');
  await writeFile(join(root, 'failure-mode'), '');
  return (...args: string[]) => exec('bash', [path, ...args], {
    cwd: root, env: {...process.env, NODE_DEBUG: '', NODE_OPTIONS: '', PATH: root + delimiter + process.env.PATH},
  });
};

it.each(['clean', 'dropped page', 'fresh opening after loss', 'failure before advance', 'broken HTTP 200 read', 'pending overlap'])(
  'checks stable cursor history with %s', async scenario => {
    vi.resetModules();
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
    onTestFinished(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    vi.stubEnv('BACKEND_CAPTURE_UNTIL', binding.until);
    vi.stubEnv('BACKEND_BULK_CAPTURE_DIR', root);
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '1');
    let seconds = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => epoch + seconds * 1000);
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => BigInt(seconds) * 1000000000n);
    // Wait for the writer to finish publishing before advancing the next tick.
    const heartbeatPath = join(root, '.heartbeat');
    let publications = 0;
    vi.doMock('node:fs/promises', () => ({
      ...fs,
      rename: async (from: string, to: string) => {
        await fs.rename(from, to);
        if (to === heartbeatPath) publications++;
      },
    }));
    onTestFinished(() => { vi.doUnmock('node:fs/promises'); });
    const writer = await import('./bulkCapture');
    const {getClient, resetClient} = await import('./elasticsearch');
    onTestFinished(resetClient);
    const client = getClient();
    const options = {context: {captureRoute: 'GET /deces/api/v1/search'}};
    const open = () => client.search({index: 'deces', scroll: '1m', query: {match_all: {}}}, options);
    const next = (id = 'stable') => client.scroll({scroll_id: id, scroll: '1m'}, options);
    const loss = scenario === 'dropped page' || scenario === 'fresh opening after loss';
    const overlap = scenario === 'pending overlap';
    const retry = !loss && !overlap && scenario !== 'clean';
    let attempts = 0;
    let advances = 0;
    const connection = client.connectionPool.connections[0] as import('@elastic/transport').UndiciConnection;
    const send = vi.spyOn(connection.pool, 'request').mockImplementation((): any => {
      attempts++;
      if (attempts === 2 && scenario === 'failure before advance') throw new Error('unavailable');
      advances++;
      const fresh = (scenario === 'fresh opening after loss' && attempts === 3) || (overlap && seconds >= 4171);
      const body = attempts === 2 && scenario === 'broken HTTP 200 read'
        ? new Readable({read() { this.destroy(new Error('interrupted')); }})
        : Readable.from([JSON.stringify({_scroll_id: fresh ? 'fresh' : 'stable'})]);
      return Promise.resolve({statusCode: 200, headers: {'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch'}, body});
    });

    let snapshot = 0;
    const tick = async (until: number) => {
      while (snapshot < until) {
        snapshot += 30;
        seconds = snapshot;
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(publications).toBe(1 + snapshot / 30), {interval: 2});
      }
    };
    await tick(540);
    const {BulkCaptureStorage: Storage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(Storage.prototype, 'append');
    seconds = 545;
    await open();
    await vi.waitFor(() => expect(append.mock.settledResults[0]?.type).toBe('fulfilled'));
    if (!retry) {
      seconds = 555;
      // Fill every interactive slot before the writer gets another turn.
      for (let i = 0; i < (loss ? 64 : 63); i++) writer.recordSearch(() => JSON.parse(interactive(0, 0, 0)));
      await next();
    }
    await tick(600);
    seconds = 601;
    if (scenario === 'fresh opening after loss') await open();
    else await next();
    expect(advances).toBe(scenario === 'failure before advance' ? 2 : 3);
    await tick(2370);
    seconds = 2400;
    expect(writer.sampleBulkCapture()).toBe(true);
    writer.queueBulkCapture('{}\n{}\n', {responses: []} as any,
      () => ({job: {chunkId: jobHash + '-0', attempt: 1}, rows: [{}]}), Date.now(), 0, 0);
    writer.recordBulkCompletion(jobHash, 1, true);
    if (overlap) {
      await tick(4170);
      seconds = 4171;
      await open();
      let timeout: () => void;
      send.mockImplementationOnce((): any => new Promise((_, reject) => {
        timeout = () => reject(Object.assign(new Error(), {code: 'UND_ERR_HEADERS_TIMEOUT'}));
      }));
      seconds = 4180;
      const pending = next('fresh');
      await vi.waitFor(() => expect(timeout).toBeDefined());
      seconds = 4190;
      await next('fresh');
      await tick(4200);
      expect(JSON.parse(await readFile(heartbeatPath, 'utf8'))).toMatchObject({scrollInFlight: 1, scrollOverlap: 1});
      seconds = 4210;
      timeout();
      await expect(pending).rejects.toMatchObject({name: 'TimeoutError'});
    }
    await tick(4230);

    const {series} = JSON.parse(await readFile(heartbeatPath, 'utf8'));
    await bind({...binding, series});
    const records = [];
    for (const file of await readdir(root)) {
      if (!file.endsWith('.ndjson')) continue;
      const data = await readFile(join(root, file));
      await writeFile(join(output, createHash('sha256').update(data).digest('hex') + '.ndjson'), data, {mode: 0o600});
      records.push(...data.toString().trimEnd().split('\n').map(line => JSON.parse(line)));
    }
    const baseline = records.find(e => e.elapsedMs === 570_000);
    expect(baseline.search.busySkips).toBe(Number(loss));
    const closing = records.find(e => e.elapsedMs === 4_200_000);
    if (overlap) {
      expect(closing.search).toMatchObject({scrollInFlight: 1, scrollOverlap: 1});
      expect(records.find(e => e.elapsedMs === 4_230_000).search).toMatchObject({scrollInFlight: 0, scrollOverlap: 1});
    }
    if (loss) expect(closing.search).toMatchObject({writesOk: 66, eligible: 67});
    const pages = records.filter(e => e.cursorIn || e.cursorOut).sort((a, b) => a.seq - b.seq);
    if (loss) expect(pages.map(e => e.seq)).toEqual([1, 67]);
    if (retry) expect(pages.map(e => e.status)).toEqual([200, 0, 200]);
    const runWindow = await wrapper();
    if (scenario === 'clean') {
      expect((await check()).stdout).toContain('hourComplete=1');
      expect((await runWindow('--check', windowId, jobHash)).stdout).toContain('hourComplete=1');
    } else {
      await expect(check()).rejects.toMatchObject(incomplete);
      await expect(runWindow('--check', windowId, jobHash)).rejects.toMatchObject(incomplete);
    }
  });

it('isolates a fresh window and refuses a stale directory or a different job as the gate', async () => {
  await writeWindow();
  const runWindow = await wrapper();
  const fresh = (await runWindow(...init)).stdout.trim();
  expect(fresh).not.toBe(windowId);
  expect((await runWindow('--check', windowId, jobHash)).stdout).toContain('hourComplete=1');
  await expect(runWindow('--check', fresh, jobHash)).rejects.toMatchObject({code: 2});
  const historical = (await readdir(output)).find(file => file.endsWith('.ndjson'));
  const manifest = join(root, fresh, '.window.json');
  await writeFile(manifest, JSON.stringify({...binding, windowId: fresh, start: at(62), since: at(63), series: 'two'}));
  await writeFile(join(root, fresh, historical), await readFile(join(output, historical)), {mode: 0o600});
  await expect(runWindow('--check', fresh, jobHash)).rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
  await expect(runWindow('--check', windowId, 'a'.repeat(64))).rejects.toMatchObject({code: 2});
  await expect(runWindow('--check', windowId)).rejects.toMatchObject({code: 2});
  await expect(exec(process.execPath, [join(process.cwd(), 'scripts', 'check-bulk-window.mjs'), output, fresh, jobHash]))
    .rejects.toMatchObject({code: 1, stdout: '', stderr: ''});
});

it.each(['extra', 'replaced', 'disabled', 'unset', 'stale', 'restart', 'clock'])(
  'refuses an unexpected rollout or heartbeat before reading segments: %s', async failure => {
    await bind();
    expect((await run({incremental: true, failure})).code).toBe(1);
    expect(await readFile(log, 'utf8')).not.toContain(' read');
  });

it('pins the rollout at init and excludes older process segments', async () => {
  const runWindow = await wrapper();
  await expect(runWindow(...init.slice(0, -2), at(5), binding.until)).rejects.toMatchObject({code: 1});
  const id = (await runWindow(...init)).stdout.trim();
  expect(JSON.parse(await readFile(join(root, id, '.window.json'), 'utf8'))).toMatchObject({...binding, windowId: id});
  await writeFile(join(root, 'backend-a', name.replace(String(epoch), String(epoch - 100))), capture, {mode: 0o600});
  await writeFile(join(root, 'backend-a', name), interactive(1, 1, 1));
  await runWindow(binding.context, id);
  expect((await readdir(join(root, id))).filter(file => file.endsWith('.ndjson'))).toHaveLength(1);
});

it('requires the approved cutoff at init and rejects more than 26 hours', async () => {
  const runWindow = await wrapper();
  await expect(runWindow(...init.slice(0, -1))).rejects.toMatchObject({code: 1});
  await expect(runWindow(...init.slice(0, -1), at(1500).replace('.000Z', 'Z'))).rejects.toMatchObject({code: 1});
  await writeFile(join(root, 'failure-mode'), 'wrongYear');
  await expect(runWindow(...init.slice(0, -1), '2099-01-01T00:00:00Z')).rejects.toMatchObject({code: 1});
});

it('requires 60 GiB free before initialization', async () => {
  const runWindow = await wrapper();
  const source = await readFile(script, 'utf8');
  await writeFile(script, source.replace('100 * 1024 ** 3', '59 * 1024 ** 3'));
  await expect(runWindow(...init)).rejects.toMatchObject({code: 4, stderr: 'stopAndRevert=1\n'});
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
  await writeFile(script, source.replace('100 * 1024 ** 3', '60 * 1024 ** 3'));
  expect((await runWindow(...init)).stdout.trim()).toMatch(/^window-[a-zA-Z0-9]{12}$/);
});

it('permits polling above the 50 GiB floor', async () => {
  await bind();
  await writeFile(script, (await readFile(script, 'utf8')).replace('100 * 1024 ** 3', '51 * 1024 ** 3'));
  await writeFile(join(root, 'backend-a', name), interactive(1, 1, 1));
  expect((await run({incremental: true})).code).toBe(0);
});

it.each(['floor', 'budget'])('stops before discovery at the disk %s', async limit => {
  await bind();
  if (limit === 'budget') {
    const path = join(output, jobHash + '.ndjson');
    await writeFile(path, '', {mode: 0o600});
    await truncate(path, 10 * 1024 ** 3);
  } else {
    await writeFile(script, (await readFile(script, 'utf8')).replace('100 * 1024 ** 3', '50 * 1024 ** 3'));
  }
  const runWindow = await wrapper();
  await expect(runWindow(binding.context, windowId)).rejects.toMatchObject({code: 4, stderr: 'stopAndRevert=1\n'});
  await expect(stat(log)).rejects.toMatchObject({code: 'ENOENT'});
});

it('removes only abandoned private exporter partials under the poll lock', async () => {
  await bind();
  const partial = join(output, '00000000-0000-4000-8000-000000000000.partial');
  await writeFile(partial, '', {mode: 0o600});
  await writeFile(join(root, 'backend-a', name), interactive(1, 1, 1));
  const runWindow = await wrapper();
  const unrelated = join(output, 'unrelated.partial');
  await writeFile(unrelated, '', {mode: 0o600});
  await runWindow(binding.context, windowId);
  expect((await stat(unrelated)).isFile()).toBe(true);
  await expect(stat(partial)).rejects.toMatchObject({code: 'ENOENT'});
  await writeFile(partial, '', {mode: 0o644});
  await chmod(partial, 0o644);
  await expect(runWindow(binding.context, windowId)).rejects.toMatchObject({code: 1});
  expect((await stat(partial)).isFile()).toBe(true);
});

it('locks the entire poll across windows and alerts on delayed successful exports', async () => {
  const runWindow = await wrapper();
  const first = (await runWindow(...init)).stdout.trim();
  const second = (await runWindow(...init)).stdout.trim();
  await writeFile(join(root, 'backend-a', name), interactive(1, 1, 1));
  await writeFile(log, '');
  await writeFile(join(root, 'failure-mode'), 'stall');
  // Test the lock independently of host speed. Advance the apparent interval below.
  await writeFile(join(root, 'date'), '#!/bin/sh\necho 1800000000000\n', {mode: 0o700});
  const poll = runWindow('production-test', first);
  try {
    await vi.waitFor(async () => expect((await stat(log)).size).toBeGreaterThan(0), {timeout: 4000});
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
  const id = (await runWindow(...init)).stdout.trim();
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
