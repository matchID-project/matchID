import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { consumption, rates } from './phase-resources.mjs';
import {
  capture,
  cgroupPath,
  checkProbeEngineMemory,
  counters,
  memoryPoint,
  probeEngineFaultReason,
  probeEngineState,
  resident,
  roleMemoryFaults,
} from './linux-counters.mjs';
import { optionalLegs, report, supervise, phaseResult } from './paired-meter.mjs';
import { probeDeadlines, scaleCsvBatchMs, scaleHttpMs, scaleIdPageMs, scaleIdScanMs } from './probe-deadlines.mjs';
import { compareWide, runWideProbe, widePhases } from './wide-probe.mjs';
import { controls } from './f16-projection.mjs';
import { terminalReader, timeIndex } from './index-clock.mjs';
import { estimate, floors, limit } from './scale-guard.mjs';
import { scaleReport } from './scale-report.mjs';
import { indexPair, indexingFailure, scanDataprep, scanIndexIds } from './scale-index-validation.mjs';
import { configureExpectedRecipe, countRawInput, countRecipeRows } from './scale-input-count.mjs';
import { patchDataprep } from './scale-dataprep-patch.mjs';
import { driverDiagnosis, driverFailure, meterCause, phaseLocation } from './phase-diagnosis.mjs';
import { servingCacheCheck, servingCacheSnapshot } from './timed-search.mjs';

const cwd = fileURLToPath(new URL('.', import.meta.url));
function scratch(t) {
  const base = join(cwd, '../../../tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'meter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = (file) => JSON.parse(readFileSync(file));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const id = 'a'.repeat(64);

test('scale admission reserves workspace above both continuous floors', () => {
  const need = estimate('full', false);
  assert.equal(limit(floors), '');
  assert.equal(limit({ ...floors, disk: floors.disk - 1 }), 'free disk on /');
  assert.equal(limit({ ...floors, memory: floors.memory - 1 }), 'host MemAvailable');
  assert.equal(limit(floors, need), 'free disk on / and host MemAvailable');
  assert.equal(limit({ disk: floors.disk + need.disk, memory: floors.memory + need.memory }, need), '');
  const MiB = 2 ** 20;
  assert.equal(floors.disk, 47500 * MiB);
  assert.equal(estimate('small', false).disk, 2048 * MiB);
  assert.equal(estimate('small', true).disk, 2048 * MiB);
  assert.equal(need.disk, 6144 * MiB);
  assert.equal(estimate('full', true).disk, 4096 * MiB);
  assert.equal(estimate('small', true).memory, 10.5 * 1024 * MiB);
  assert.equal(need.memory, 16.5 * 1024 * MiB);
  const medium = estimate('medium', false);
  assert.deepEqual(estimate('medium', true), medium);
  assert.equal(medium.memory, 13.5 * 1024 * MiB);
  assert.ok(medium.disk > estimate('small', false).disk && medium.disk < need.disk);
  const host = { disk: floors.disk + medium.disk, memory: floors.memory + medium.memory };
  assert.equal(limit(host, medium), '');
  assert.equal(limit({ ...host, disk: host.disk - 1 }, medium), 'free disk on /');
});

test('dataprep source mismatch fails closed before writing the private copy', (t) => {
  const path = join(scratch(t), 'recipes.py');
  const source = 'invented source with helpers.bulk(self.connector.es, actions)\n';
  writeFileSync(path, source);
  assert.throws(() => patchDataprep(path), /unexpected dataprep recipes.py source/);
  assert.equal(readFileSync(path, 'utf8'), source);
});

test('the scale prefix emits only the requested invented lines and fails on truncation', (t) => {
  const dir = scratch(t);
  const source = join(dir, 'invented.gz'), output = join(dir, 'prefix.gz');
  const text = 'invented one\ninvented two\ninvented three\n';
  writeFileSync(source, execFileSync('gzip', ['-c'], { input: text }));
  const run = (limit) => spawnSync('bash', ['-euo', 'pipefail', '-c',
    '. ./scale-input.sh; scale_prefix "$@"', 'fixture', source, output, limit], { cwd });
  assert.equal(run('2').status, 0);
  assert.equal(execFileSync('gzip', ['-dc', output], { encoding: 'utf8' }), text.split('\n').slice(0, 2).join('\n') + '\n');
  assert.notEqual(run('4').status, 0);
  writeFileSync(source, readFileSync(source).subarray(0, -4));
  assert.notEqual(run('2').status, 0);
});

test('the scale launcher sends the expected counter mode and raw receipt as separate arguments', (t) => {
  const out = scratch(t);
  mkdirSync(join(out, 'evidence'));
  const raw = '{"inputRows": 100000, "rawExtraCopies": 0}';
  writeFileSync(join(out, 'evidence/scale-input-raw.json'), raw + '\n');
  const launcher = readFileSync(join(cwd, 'live-rehearsal.sh'), 'utf8');
  const entry = launcher.match(/^scale_expected_input\(\) \{\n[\s\S]*?^\}/m);
  assert.ok(entry);
  const proc = spawnSync('bash', ['-euo', 'pipefail', '-c', `${entry[0]}
    OUT=$1 tag=fixture
    timeout() { shift; "$@"; }
    docker() {
      case "$2" in
        fixture-dataprep)
          if [[ $3 == node ]]; then printf '%s\\0' "$@"; fi ;;
        -i) cat >/dev/null ;;
        *) return 1 ;;
      esac
    }
    scale_expected_input
  `, 'fixture', out], { encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.stderr);
  assert.deepEqual(readFileSync(join(out, 'evidence/scale-input.json'), 'utf8').split('\0'),
    ['exec', 'fixture-dataprep', 'node', '/bench/campaign/scale-input-count.mjs', 'expected', raw, '']);
});

test('medium stages the first 300,000 full input lines in order with the opposition fixture', (t) => {
  const source = scratch(t);
  const dest = join(source, 'medium');
  const input = 'deces-1975.txt.gz';
  const opposition = 'opposition.fixture';
  const lines = Array.from({ length: 300001 }, (_, i) => String(i + 1) + '\n');
  writeFileSync(join(source, input), execFileSync('gzip', ['-c'], { input: lines.join('') }));
  writeFileSync(join(source, 'deces-2000.txt.gz'), execFileSync('gzip', ['-c'], { input: 'second file\n' }));
  writeFileSync(join(source, opposition), 'invented opposition\n');
  execFileSync('bash', ['-euo', 'pipefail', '-c', '. ./scale-input.sh; scale_input "$@"',
    'fixture', 'medium', source, join(source, opposition), dest], { cwd });
  assert.deepEqual(readdirSync(dest).sort(), [input, opposition]);
  assert.equal(readFileSync(join(dest, opposition), 'utf8'), 'invented opposition\n');
  const actual = execFileSync('gzip', ['-dc', join(dest, input)], { encoding: 'utf8', maxBuffer: 4 * 2 ** 20 });
  assert.ok(actual === lines.slice(0, 300000).join(''), 'medium contains the ordered prefix');
});

test('scale mode refuses VM slots and the monthly profile before staging', () => {
  const args = ['medium', '--local-image', 'sha256:' + id, 'a'.repeat(40)];
  for (const overrides of [{ VM_SLOT: 'paired-sample' }, { BENCH_PROFILE: 'monthly' }]) {
    const proc = spawnSync('bash', ['scale-rehearsal.sh', ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, DOCKER_CONTEXT: 'kiri', ...overrides },
    });
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, /requires a non-root user on kiri/);
  }
  const proc = spawnSync('bash', ['bootstrap.sh', '--rehearse-monthly'], {
    cwd, encoding: 'utf8',
    env: { ...process.env, PAIR_SCALE_STEP: 'medium', BENCH_ROOT: '/srv/bench' },
  });
  assert.notEqual(proc.status, 0);
  assert.match(proc.stderr + proc.stdout, /scale settings require/);
});

test('scale watchdog lets a worker finish slow cleanup and preserves interrupted phase evidence', (t) => {
  const dir = scratch(t);
  const proc = spawnSync(process.execPath, ['scale-guard.mjs', 'run', dir, 'bash', '-c',
    'mkdir -p "$1/run/paired/evidence"; trap \'sleep 3.3; echo 1 > "$1/run/paired/evidence/teardown.txt"; exit 1\' TERM; sleep 20',
    'fixture', dir], { cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PAIR_SCALE_STEP: 'small', PAIR_SCALE_REPEATS: '1',
      PAIR_SCALE_MAX_MINUTES: '0.001', PAIR_SCALE_INDEX_ONLY: '0' },
  });
  assert.equal(proc.status, 12);
  const out = join(dir, 'run/paired/evidence');
  assert.equal(readFileSync(join(out, 'stop.txt'), 'utf8').trim(), 'slot deadline');
  assert.equal(read(join(out, 'resources.json')).teardown, '1');
  assert.match(readFileSync(join(out, 'resources.md'), 'utf8'), /City count on a wide selection/);
});

test('scale guard reports a between-ticks floor breach and kills an uncooperative group', (t) => {
  const dir = scratch(t);
  const preload = join(dir, 'low-disk.cjs');
  const tag = 'bench-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  writeFileSync(preload, `
    require('node:fs').statfsSync = () => ({ bavail: 44031, bsize: 1048576 });
    require('node:module').syncBuiltinESMExports();
  `);
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
    set -eu
    case "$1 $2" in
      'ps -aq'|'volume ls'|'network ls')
        for filter in "$@"; do :; done
        [[ $filter == "label=matchid.rehearsal=$RUN_LABEL" ]]
        if [[ -f "$BENCH_ROOT/$1" ]]; then echo "fixture-$1"; fi ;;
      'rm -f')
        [[ $# == 4 && $3 == -- && $4 == fixture-ps ]]
        if [[ ! -f "$BENCH_ROOT/tried" ]]; then
          touch "$BENCH_ROOT/tried"
          sleep 4.7
          exit 1
        fi
        rm "$BENCH_ROOT/ps" ;;
      'volume rm'|'network rm')
        [[ $# == 4 && $3 == -- && $4 == "fixture-$1" ]]
        rm "$BENCH_ROOT/$1" ;;
      *) exit 1 ;;
    esac
  `, { mode: 0o700 });
  const out = join(dir, 'run/paired/evidence');
  const proc = spawnSync(process.execPath, ['scale-guard.mjs', 'run', dir, 'bash', '-c', `
    mkdir -p "$BENCH_ROOT/run/paired/evidence" "$BENCH_ROOT/scratch"
    printf '%s\n' "$RUN_LABEL" > "$BENCH_ROOT/run/paired/evidence/run-label.txt"
    touch "$BENCH_ROOT"/{ps,volume,network,another-run}
    trap ': > "$BENCH_ROOT/scale-stop"; trap "" TERM; exec sleep 90' TERM
    node --require "$1" scale-guard.mjs check || test "$?" = 12
    sleep 90
  `, 'fixture', preload], { cwd, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, BENCH_ROOT: dir, RUN_LABEL: tag,
      PAIR_SCALE_STEP: 'small', PAIR_SCALE_REPEATS: '1',
      PAIR_SCALE_MAX_MINUTES: '1', PAIR_SCALE_INDEX_ONLY: '0' },
  });
  assert.equal(proc.status, 12);
  assert.equal(readFileSync(join(out, 'stop.txt'), 'utf8').trim(), 'free disk on / below floor');
  assert.equal(read(join(out, 'resources.json')).stop, 'free disk on / below floor');
  assert.equal(read(join(out, 'teardown.txt')), 1);
  assert.deepEqual(read(join(out, 'cleanup.json')), { containers: 0, volumes: 0, networks: 0 });
  assert.equal(readFileSync(join(dir, 'another-run'), 'utf8'), '');
  assert.throws(() => readFileSync(join(dir, 'scratch')), { code: 'ENOENT' });
});

test('scale teardown reports objects still present after the retry limit', (t) => {
  const dir = scratch(t);
  const label = 'bench-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  writeFileSync(join(dir, 'run-label.txt'), label + '\n');
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
    set -eu
    case "$1 $2" in
      'ps -aq'|'volume ls'|'network ls')
        for filter in "$@"; do :; done
        [[ $filter == "label=matchid.rehearsal=$RUN_LABEL" ]]
        if [[ $1 == volume ]]; then echo stubborn; fi ;;
      'volume rm')
        [[ $# == 4 && $3 == -- && $4 == stubborn ]]
        echo attempt >> "$BENCH_ROOT/attempts"
        exit 1 ;;
      *) exit 1 ;;
    esac
  `, { mode: 0o700 });
  const proc = spawnSync(process.execPath, ['scale-guard.mjs', 'cleanup', dir], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, BENCH_ROOT: dir, RUN_LABEL: label },
  });
  assert.equal(proc.status, 1);
  assert.equal(readFileSync(join(dir, 'attempts'), 'utf8'), 'attempt\nattempt\nattempt\n');
  assert.equal(read(join(dir, 'teardown.txt')), 0);
  assert.deepEqual(read(join(dir, 'cleanup.json')), { containers: 0, volumes: 1, networks: 0 });
});

test('scale serving retries slow counter reads and uses the same verdicts for both engines', async (t) => {
  const requests = { es: 0, surch: 0 };
  const server = createServer((req, res) => {
    const es = req.url === '/fixture/_stats/query_cache,request_cache';
    assert.ok(es || req.url === '/_prometheus_metrics');
    const engine = es ? 'es' : 'surch';
    const call = ++requests[engine];
    if (call === 1 || call === 4) return;
    if (call === 5) {
      res.writeHead(503).end('invented sensitive text');
      return;
    }
    const count = call === 6 ? 2 : 0;
    if (es) {
      res.end(JSON.stringify({
        _shards: { total: call >= 7 ? 2 : 1, successful: 1, failed: call >= 7 ? 1 : 0 },
        indices: { fixture: { total: {
          query_cache: { hit_count: 0 }, request_cache: { hit_count: count },
        } } },
      }));
    } else {
      res.end(call === 7 ? '# TYPE invented_counter counter\n' :
        call === 8 ? 'surch_search_cache_hit_total malformed\n' : 'surch_search_cache_hit_total ' + count + '\n');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  await Promise.all(['es', 'surch'].map(async (engine) => {
    const before = await servingCacheSnapshot(url, 'fixture', engine);
    assert.deepEqual(before.issues, ['timeout']);
    assert.equal(requests[engine], 2);
    const after = await servingCacheSnapshot(url, 'fixture', engine);
    assert.deepEqual(servingCacheCheck(before, after), { status: 'verified' });
    const unavailable = await servingCacheSnapshot(url, 'fixture', engine, [150, 1000]);
    assert.deepEqual(servingCacheCheck(before, unavailable),
      { status: 'unknown', reason: 'after timeout, HTTP 503' });
    assert.deepEqual(servingCacheCheck(unavailable, after),
      { status: 'unknown', reason: 'before timeout, HTTP 503' });
    const hits = await servingCacheSnapshot(url, 'fixture', engine);
    assert.deepEqual(servingCacheCheck(unavailable, hits),
      { status: 'failed', reason: 'cache hits after request 2' });
    const partial = await servingCacheSnapshot(url, 'fixture', engine);
    assert.deepEqual(servingCacheCheck(before, partial),
      { status: 'unknown', reason: engine === 'es' ? 'after incomplete shard counters, incomplete shard counters' :
        'after counter absent, counter parse failure' });
  }));
});

test('surch serving cache verdict uses the cumulative counter delta, ES stays absolute', async (t) => {
  const snap = (request, issues = []) => ({ counters: { request }, issues });
  assert.deepEqual(servingCacheCheck(snap(5), snap(5), 'surch'), { status: 'verified' });
  assert.deepEqual(servingCacheCheck(snap(0), snap(0), 'surch'), { status: 'verified' });
  assert.deepEqual(servingCacheCheck(snap(5), snap(8), 'surch'), {
    status: 'failed', reason: 'cache hits request before 5 after 8 delta 3',
    before: 5, after: 8, delta: 3,
  });
  assert.deepEqual(servingCacheCheck(snap(null, ['timeout']), snap(5), 'surch'),
    { status: 'unknown', reason: 'before timeout' });
  assert.deepEqual(servingCacheCheck(snap(5), snap(null, ['counter absent']), 'surch'),
    { status: 'unknown', reason: 'after counter absent' });
  assert.deepEqual(servingCacheCheck(snap(null, ['timeout']), snap(null, ['counter absent']), 'surch'),
    { status: 'unknown', reason: 'before timeout / after counter absent' });
  assert.deepEqual(servingCacheCheck(snap(8), snap(5), 'surch'), {
    status: 'unknown', reason: 'cache counter decreased request before 8 after 5',
    before: 8, after: 5, delta: -3,
  });
  // ES semantics are unchanged: absolute zeros at both bounds, old reasons.
  const es = (request, query, issues = []) => ({ counters: { request, query }, issues });
  assert.deepEqual(servingCacheCheck(es(0, 0), es(0, 0), 'es'), { status: 'verified' });
  assert.deepEqual(servingCacheCheck(es(0, 0), es(2, 0), 'es'),
    { status: 'failed', reason: 'cache hits after request 2' });
  assert.deepEqual(servingCacheCheck(es(0, 1), es(0, 0)),
    { status: 'failed', reason: 'cache hits before query 1' });
  assert.deepEqual(servingCacheCheck(es(0, 0), es(null, 0, ['timeout'])),
    { status: 'unknown', reason: 'after timeout' });
  // The live driver passes its engine to the check at both serving call sites.
  const live = readFileSync(join(cwd, 'live-rehearsal.mjs'), 'utf8');
  assert.equal(live.split('servingCacheCheck(before, after, side)').length - 1, 2);
  // Snapshot reads the process-wide cumulative surch counter from prometheus.
  let cumulative = 7;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/_prometheus_metrics');
    res.end('# TYPE surch_search_cache_hit_total counter\nsurch_search_cache_hit_total ' + cumulative + '\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const before = await servingCacheSnapshot(url, 'fixture', 'surch');
  assert.deepEqual(before.counters, { request: 7 });
  assert.deepEqual(servingCacheCheck(before, await servingCacheSnapshot(url, 'fixture', 'surch'), 'surch'),
    { status: 'verified' });
  cumulative = 9;
  assert.deepEqual(servingCacheCheck(before, await servingCacheSnapshot(url, 'fixture', 'surch'), 'surch'), {
    status: 'failed', reason: 'cache hits request before 7 after 9 delta 2',
    before: 7, after: 9, delta: 2,
  });
});

test('engine error receipt conserves the full body and the failing search identity', async (t) => {
  const fullBody = '{"error":{"type":"too_many_requests_exception","reason":"invented full engine body with detail"}}';
  const { preserveEngineError, engineErrorDetail } = await import('./timed-search.mjs');
  assert.equal(typeof preserveEngineError, 'function');
  assert.equal(typeof engineErrorDetail, 'function');
  const err = preserveEngineError(Error('HTTP 429 engine too_many_requests_exception'), fullBody, { phase: 'F16 API terms' });
  assert.equal(err.message, 'HTTP 429 engine too_many_requests_exception');
  preserveEngineError(err, undefined, { ordinal: 3, field: 'COMMUNE_NAISSANCE.raw' });
  assert.deepEqual(engineErrorDetail(err), {
    engineErrorText: fullBody,
    searchIdentity: { phase: 'F16 API terms', ordinal: 3, field: 'COMMUNE_NAISSANCE.raw' },
  });
  assert.equal(engineErrorDetail(Error('plain')), null);
  assert.equal(engineErrorDetail(null), null);
  // The surch counter snapshot 429 path carries the full body, not only the type.
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(fullBody, { status: 429 }));
  const { cacheSnapshot } = await import('./timed-search.mjs');
  await assert.rejects(
    cacheSnapshot('http://engine.invalid', 'deces', 'surch', { profile: 'scale' }),
    (error) => {
      assert.equal(error.message, 'HTTP 429 engine too_many_requests_exception');
      assert.deepEqual(engineErrorDetail(error), {
        engineErrorText: fullBody,
        searchIdentity: { phase: 'cacheSnapshot', endpoint: '/_prometheus_metrics' },
      });
      return true;
    },
  );
  mock.mock.restore();
  // Live driver wiring: terms ordinal+field, interactive ordinal+route+form,
  // preserved json() 429 bodies, and the extra receipt line in failScale.
  const live = readFileSync(join(cwd, 'live-rehearsal.mjs'), 'utf8');
  assert.match(live, /preserveEngineError\(error, undefined, \{ phase, ordinal, field \}\)/);
  assert.match(live, /preserveEngineError\(e, undefined, \{ phase, ordinal: row\.ordinal, route: row\.route, form: row\.form \}\)/);
  assert.match(live, /preserveEngineError\(Error\('HTTP 429 '/);
  assert.match(live, /preserveEngineError\(Error\('HTTP 429 engine '/);
  assert.match(live, /engineErrorDetail\(error\)/);
  assert.match(live, /'engine error ' \+ JSON\.stringify\(detail\)/);
});

test('scale meter persists the full engine error receipt in failure.json beyond the stderr tail window', async (t) => {
  const { captureDriverStderr, saveDiagnosis } = await import('./paired-meter.mjs');
  const { driverEngineError } = await import('./phase-diagnosis.mjs');
  assert.equal(typeof captureDriverStderr, 'function', 'meter captures driver stderr');
  assert.equal(typeof saveDiagnosis, 'function', 'meter saves a diagnosis');
  assert.equal(typeof driverEngineError, 'function', 'diagnosis parses an engine error receipt');
  const syntheticText =
    'SYNTHETIC-ENGINE-ERROR-START ' + 'x'.repeat(9000) + ' SYNTHETIC-ENGINE-ERROR-END';
  const detail = {
    engineErrorText: syntheticText,
    searchIdentity: { phase: 'F16 API terms', ordinal: 4242, field: 'COMMUNE_NAISSANCE.raw' },
  };
  const canonical = 'scale failure live-rehearsal.mjs:650 HTTP 429 engine too_many_requests_exception\n';
  const engineLine = 'engine error ' + JSON.stringify(detail) + '\n';
  assert.ok(engineLine.length > 8192, 'synthetic engine line exceeds the 8192 tail window');
  const pilot = (echo) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { writeSync } from 'node:fs';
       writeSync(2, ${JSON.stringify(canonical)});
       writeSync(2, ${JSON.stringify(engineLine)});
       process.exit(1);`],
    { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const captured = captureDriverStderr(child, echo);
    child.once('error', reject);
    child.once('close', (code) => {
      captured.flush();
      resolve({ code, captured });
    });
  });
  // Scale path: driver stderr in a pipe, nothing echoed to the meter stderr.
  const { code, captured } = await pilot(false);
  assert.equal(code, 1);
  assert.doesNotMatch(captured.tail(), /scale failure/, 'canonical line pushed out of the tail');
  assert.doesNotMatch(captured.tail(), /SYNTHETIC-ENGINE-ERROR-START/, 'engine text start lost from the tail');
  assert.deepEqual(captured.engineError(), detail);
  assert.deepEqual(driverEngineError(engineLine), detail);
  assert.equal(driverEngineError('engine error not json\n'), undefined);
  const error = Error('incomplete measured command');
  error.driverDiagnosis = driverDiagnosis(captured.failureText());
  error.driverEngineError = captured.engineError();
  const dir = scratch(t);
  saveDiagnosis(dir, 'es', 'M', error);
  const failure = read(join(dir, 'es-M-failure.json'));
  assert.equal(failure.code, 'HTTP');
  assert.equal(failure.httpStatus, 429);
  assert.equal(failure.reason, 'HTTP 429 engine too_many_requests_exception');
  assert.deepEqual(failure.engineError, detail);
  assert.equal(failure.engineError.searchIdentity.ordinal, 4242);
  assert.equal(failure.engineError.searchIdentity.field, 'COMMUNE_NAISSANCE.raw');
  assert.ok(failure.engineError.engineErrorText.includes('SYNTHETIC-ENGINE-ERROR-START'));
  assert.ok(failure.engineError.engineErrorText.endsWith('SYNTHETIC-ENGINE-ERROR-END'));
  // Non-scale path: piped capture echoes every chunk to the meter stderr,
  // so the caller $phase.log redirect keeps both driver lines.
  const echoed = [];
  const second = await pilot((chunk) => echoed.push(String(chunk)));
  assert.equal(second.code, 1);
  assert.equal(echoed.join(''), canonical + engineLine);
  assert.deepEqual(second.captured.engineError(), detail);
});

test('failure diagnostics preserve local source and known counter facts only', () => {
  assert.throws(() => servingCacheCheck({}, {}), (error) => {
    assert.match(phaseLocation(error), /^timed-search\.mjs:\d+$/);
    return true;
  });
  assert.deepEqual(driverDiagnosis('scale failure live-rehearsal.mjs:1050 cache hits after request 2\n'), {
    file: 'live-rehearsal.mjs', line: 1050, code: 'cache hits',
    boundary: 'after', counter: 'request', count: 2, reason: 'cache hits after request 2',
  });
  assert.deepEqual(driverDiagnosis('scale failure csv-probe.mjs:22 HTTP 429\n'), {
    file: 'csv-probe.mjs', line: 22, code: 'HTTP', httpStatus: 429, reason: 'HTTP 429',
  });
  assert.equal(driverDiagnosis('scale failure csv-probe.mjs:22 HTTP 429 invented private text\n'), undefined);
  const error = { cause: { name: 'Error', code: 'ENOENT', syscall: 'open', path: '/private/fixture' } };
  assert.deepEqual(meterCause(error), {
    errorType: 'Error', code: 'ENOENT', syscall: 'open', signal: null, operation: null, exitCode: null, timeout: false,
  });
  assert.equal(meterCause({ meterOperation: 'docker top', killed: true, signal: 'SIGKILL' }).timeout, true);
  assert.equal(meterCause({ meterOperation: 'docker inspect', status: 1 }).exitCode, 1);
  assert.equal(meterCause(new SyntaxError('private malformed payload')).errorType, 'SyntaxError');
  assert.deepEqual(driverDiagnosis(driverFailure({}, 'HTTP 429 backend backend_job_limit')), {
    file: null, line: null, code: 'HTTP', httpStatus: 429, origin: 'backend', errorType: 'backend_job_limit',
    reason: 'HTTP 429 backend backend_job_limit',
  });
});

test('v2 layouts, kernel units, swap refusal and namespace-hidden PID fallback', async (t) => {
  const root = scratch(t);
  assert.throws(() => cgroupPath(id, root));
  for (const [i, path] of [
    'docker/' + id,
    'system.slice/docker-' + id + '.scope',
    'kiri/' + id,
  ].entries()) {
    const base = join(root, String(i));
    const dir = join(base, path);
    mkdirSync(dir, { recursive: true });
    const files = {
      'cpu.stat':
        'usage_usec 1500000\nnr_periods 10\nnr_throttled 2\nthrottled_usec 70',
      'memory.current': 1024,
      'memory.peak': 8192,
      'memory.swap.current': 0,
      'memory.stat': 'anon 256\nfile 512\npgmajfault 3',
      'memory.events': 'oom 0\noom_kill 0',
      'memory.pressure': 'full avg10=0.00 total=15',
      'cpu.max': '150000 100000',
      'memory.max': 4294967296,
      'io.stat': '8:0 rbytes=100 wbytes=900 rios=3 wios=2',
      'cgroup.procs': 0,
    };
    for (const [k, v] of Object.entries(files))
      writeFileSync(join(dir, k), String(v));
    assert.equal(cgroupPath(id, base), dir);
    const group = { dir, id };
    const c = counters(group);
    assert.deepEqual(
      [
        c.cpuUs,
        c.periods,
        c.throttled,
        c.throttledPeriods,
        c.io,
        c.psi,
        c.limit,
        c.anon,
        c.file,
        c.peak,
      ],
      [1500000, 10, 70, 2, 1000, 15, 4294967296, 256, 512, 8192],
    );
    assert.equal(memoryPoint(group).memory, 1024);
    const take = (first) =>
      capture({ engine: group, driver: group }, first, () => ({
        rss: 100,
        rssSource: 'proc',
      }));
    const a = await take(true),
      z = await take(false);
    let starts = 0;
    await capture({ engine: group, driver: group }, false, async () => {
      starts++;
      await Promise.resolve();
      assert.equal(starts, 2);
      return { rss: 400, rssSource: 'docker-top' };
    });
    assert.ok(a.ticks > 0 && a.available > 0 && a.driver.at <= a.engine.at);
    assert.ok(z.engine.at <= z.driver.at && z.engine.at > a.engine.at);
    rmSync(join(dir, 'io.stat'));
    assert.equal(counters(group).io, null);
    assert.deepEqual(
      await resident(group, base, (...args) => {
        assert.deepEqual(args, ['top', id, '-eo', 'pid,rss']);
        return 'PID     RSS\n 3   5\n 11 7';
      }),
      { rss: 12288, rssSource: 'docker-top' },
    );
    writeFileSync(join(dir, 'cgroup.procs'), String(process.pid));
    const rss = await resident(group, '/proc', () => assert.fail());
    assert.ok(rss.rss > 0 && rss.rssSource === 'proc');
    writeFileSync(join(dir, 'memory.swap.current'), '1');
    assert.throws(() => counters(group), /swap/);
    const engine = { ...group, probeEngine: true };
    assert.throws(() => memoryPoint(engine), (err) =>
      probeEngineFaultReason(err) === 'engine used swap');
    writeFileSync(join(dir, 'memory.swap.current'), '0');
    writeFileSync(join(dir, 'memory.swap.peak'), '1');
    assert.throws(() => checkProbeEngineMemory(dir, true), (err) =>
      probeEngineFaultReason(err) === 'engine used swap');
    let memory;
    const record = (value) => { memory = value; };
    assert.throws(() => counters(group, record), /swap/);
    assert.deepEqual(roleMemoryFaults(memory), ['swap current=0 B, peak=1 B, sampled maximum=0 B']);
    writeFileSync(join(dir, 'memory.swap.peak'), '0');
    writeFileSync(join(dir, 'memory.events'), 'oom 2\noom_kill 0');
    assert.throws(() => counters(group, record), /OOM/);
    assert.deepEqual(roleMemoryFaults(memory), ['memory.events oom=2']);
    writeFileSync(join(dir, 'memory.events'), 'oom 1\noom_kill 1');
    assert.throws(() => counters(group, record), /OOM/);
    assert.deepEqual(roleMemoryFaults(memory), ['memory.events oom=1', 'memory.events oom_kill=1']);
    assert.equal(memory.peak, 8192);
    assert.equal(memory.limit, 4294967296);
    assert.throws(() => counters(engine), (err) =>
      probeEngineFaultReason(err) === 'engine OOM killed');
  }
});

test('probe engine state distinguishes stopped, OOM killed, and restarted', () => {
  const tag = 'bench-fixture';
  const started = '2026-01-01T00:00:00Z';
  const inspect = (status, time = started, container = id) =>
    probeEngineState(container + ' ' + tag + ' ' + status + ' ' + time, tag, id + ' ' + started);
  assert.equal(inspect('0 true false').reason, null);
  assert.equal(inspect('0 false false').reason, 'engine stopped');
  assert.equal(inspect('0 false true').reason, 'engine OOM killed');
  assert.equal(inspect('1 true false').reason, 'engine restarted');
  assert.equal(inspect('0 true false', '2026-01-01T00:01:00Z').reason, 'engine restarted');
  assert.equal(inspect('0 true false', started, 'b'.repeat(64)).reason, 'engine restarted');
});

test('probe deadlines cover all sequential calls and phase acknowledgments', () => {
  for (const [mode, seconds] of [
    ['wide', 10 + 10 + 6 + 10 + 30 + 24 + 30 + 6],
    ['csv', 10 + 10 + 6 + 3 + 30 + 22 * 30 + 30 + 3 + 6],
  ]) {
    const { driver, host } = probeDeadlines(mode);
    assert.ok(driver > seconds * 1000);
    assert.ok(host > driver);
  }
  for (const [mode, http] of [
    ['csv', 22 * scaleCsvBatchMs],
    ['snapshot', scaleHttpMs.snapshot + scaleHttpMs.engine],
    ['restore', scaleHttpMs.restore + 6 * scaleHttpMs.engine],
  ]) {
    const { driver, host } = probeDeadlines(mode, true);
    assert.ok(driver > http + 60000);
    assert.ok(host > driver);
  }
  assert.equal(scaleIdPageMs, 15000);
  assert.equal(scaleIdScanMs, 180000);
  const { driver, host } = probeDeadlines('count', true);
  assert.ok(scaleIdScanMs < driver && driver < host);
});

test('terminal poll consumes incremental bytes, new files, split marker and an outstanding PUT', async (t) => {
  const dir = scratch(t);
  const file = join(dir, 'deces_dataprep.log');
  writeFileSync(join(dir, 'outside'), 'end of all');
  const r = terminalReader(dir);
  assert.equal(r.poll(), false);
  let now = 0,
    done;
  const request = new Promise((resolve) => {
    done = resolve;
  });
  const result = await timeIndex(
    r,
    () => request,
    1,
    () => now,
    async (ms) => {
      assert.equal(ms, 50);
      now += 50000;
      appendFileSync(file, now === 50000 ? 'end of' : ' all');
    },
  );
  assert.equal(result.request, request);
  assert.ok(r.poll());
  assert.equal(r.bytes, 10);
  done();
  const { wallUs, lastNegativeUs, maxGapUs, polls, bytesRead } = result.clock;
  assert.deepEqual(
    [wallUs, lastNegativeUs, maxGapUs, polls, bytesRead],
    [100000, 50000, 50000, 3, 10],
  );
  await assert.rejects(
    timeIndex(
      { poll: () => false },
      async () => {},
      0.01,
      () => now,
      async () => {
        now += 50000;
      },
    ),
    /deadline/,
  );
});

const cost = { samplerCpuUs: 25, sampleMs: 1 };
const counter = (at) => ({
  at,
  id,
  limit: 1000,
  quota: '150000 100000',
  cpuUs: at * 500000,
  throttled: at * 10000,
  rss: 100,
  rssSource: 'proc',
  faults: at,
  psi: at,
  io: at,
  anon: 120,
  file: 60,
  memory: 200,
  peak: 700,
  periods: 10 * at,
  throttledPeriods: at,
});
const sample = (at, roles = ['engine']) => ({
  ...cost,
  ...Object.fromEntries(roles.map((k) => [k, counter(at)])),
});
test('mean cores use elapsed time, throttle is a delta, sampled and cumulative peaks stay distinct', () => {
  const samples = [sample(0), sample(1), sample(4)];
  samples[1].engine.cpuUs = 1250000;
  samples[1].engine.rssSource = 'docker-top';
  const result = phaseResult(
    'es',
    'M',
    {
      samples,
      wallUs: 4000000,
      engineMemory: [{ ...cost, at: 2, memory: 600 }],
    },
    ['engine'],
    { rows: 1100, requests: 466, searches: 213 },
  );
  const u = result.groups.engine;
  assert.deepEqual(result.rssReads, { proc: 2, dockerTop: 1 });
  assert.deepEqual(
    [
      u.cpuSeconds,
      u.meanCores,
      u.p95Cores,
      u.throttledSeconds,
      u.throttledPeriods,
    ],
    [2, 0.5, 1.25, 0.04, 4],
  );
  assert.deepEqual(
    [u.maxMemory, u.endMemory, u.lifetimePeak, u.maxRss],
    [600, 200, 700, 100],
  );
  assert.deepEqual(result.perSecond, {
    rows: 275,
    requests: 116.5,
    searches: 53.25,
  });
  assert.equal(result.samplerCpuSeconds, 0.0001);
  assert.equal(result.cpuSecondsPerUnit, undefined);
  assert.equal(rates(2, { docs: 10 }, 3).cpuSecondsPerUnit, 0.3);
  for (const change of [
    { faults: 0 },
    { psi: 0 },
    { io: 0 },
    { periods: 0 },
    { throttledPeriods: 0 },
    { at: 12 },
    { id: 'new' },
    { quota: 'max' },
    { limit: 10 },
    { peak: 1 },
    { throttled: 1 },
    { cpuUs: 0 },
    { rss: null },
  ]) {
    const broken = structuredClone(samples);
    Object.assign(broken.at(-1).engine, change);
    assert.throws(() => consumption(broken, 'engine'));
  }
});

function client(code) {
  return spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { measurePhase } from './phase-client.mjs';" + code,
    ],
    { cwd, stdio: ['pipe', 'pipe', 'ignore'] },
  );
}
test('real child pipes bracket consecutive short phases, deliver a receipt and fail closed', async () => {
  const child = client(
    "for(const name of ['snapshot','restore']) await measurePhase(name,async()=>new Promise(r=>setTimeout(r,130))); console.log(JSON.stringify({ok:true}));process.exit(0)",
  );
  const order = [];
  const { receipt, windows } = await supervise(
    child,
    ['snapshot', 'restore'],
    (first) => {
      order.push(first);
      return sample(order.length);
    },
    () => ({ memory: 7 }),
  );
  assert.deepEqual(receipt, { ok: true });
  assert.deepEqual(order, [true, false, true, false]);
  for (const w of Object.values(windows))
    assert.ok(w.wallUs >= 100000 && w.engineMemory.length >= 1);
  await assert.rejects(
    supervise(client("await measurePhase('M',async()=>{})"), ['U'], () => {}),
  );
  await assert.rejects(supervise(client("console.log('{}')"), ['U'], () => {}));
  await assert.rejects(
    supervise(client("await measurePhase('U',async()=>{})"), ['U'], () => {
      throw Error('missing');
    }),
  );
});

test('an optional child deadline and failure preserve completed legs on both sides of them', async () => {
  const expected = ['wideCity', 'wideCount', 'wideReference', 'narrowCity'];
  const { windows, receipt } = await optionalLegs(expected, async (phase) => {
    const end = phase === 'wideCount' ? 'process.exit(124)' :
      phase === 'wideReference' ? 'throw Error("private response")' : 'return 7';
    const data = {
      legs: { [phase]: { requests: 7 } },
      cacheHits: { query: null, request: phase === 'narrowCity' ? null : 5 },
    };
    const code = `await measurePhase('${phase}', async () => { ${end} }); console.log('${JSON.stringify(data)}'); process.exit(0)`;
    return supervise(client(code), [phase], () => sample(1));
  });
  assert.deepEqual(Object.keys(windows), ['wideCity', 'narrowCity']);
  assert.deepEqual(Object.keys(receipt.legs), ['wideCity', 'narrowCity']);
  assert.deepEqual(receipt.failures, { wideCount: 'timed out', wideReference: 'failed' });
  assert.deepEqual(receipt.cacheHits, { query: null, request: 5 });
  assert.doesNotMatch(JSON.stringify(receipt), /private response/);
});

test('a watchdog during the initial capture sends no acknowledgment and retains the timeout', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.exitCode = null;
  const writes = [];
  let release;
  const capture = new Promise((resolve) => { release = resolve; });
  child.stdin = new Writable({
    write(chunk, encoding, callback) {
      writes.push(chunk.toString());
      child.exitCode = 1;
      child.stdout.end();
      child.emit('close', 1);
      release(sample(1));
      callback();
    },
  });
  child.stdout.write('@start wideCity\n');
  await assert.rejects(
    supervise(child, ['wideCity'], () => capture, undefined, 50),
    { name: 'TimeoutError' },
  );
  assert.deepEqual(writes, ['abort\n']);
});

test('a probe driver logs its allowlisted code without echoing an invalid leg', () => {
  const result = spawnSync(process.execPath,
    ['live-rehearsal.mjs', 'wide', 'es', '--u100', 'private-fixture'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, BACKEND_TOKEN_KEY: 'ab', INPUT_ROOT: id },
    });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'optional probe failed wide validation\n');
  assert.equal(result.stdout, '');
});

test('a host deadline stops an optional child that never starts a phase', async () => {
  const child = client('await new Promise(r => setTimeout(r, 30000))');
  await assert.rejects(
    supervise(child, ['wideCity'], () => sample(1), undefined, 50),
    { name: 'TimeoutError' },
  );
  assert.equal(child.signalCode, 'SIGKILL');
});

function paired(t, profile = 'sample') {
  const dir = scratch(t);
  const docs = profile === 'monthly' ? 29357141 : 27005;
  const digest = 'sha256:' + 'b'.repeat(64),
    surch = 'ghcr.io/rhanka/surch@' + digest,
    surchRevision = 'c'.repeat(40);
  write(join(dir, 'run.json'), {
    first: 'surch',
    profile,
    surch,
    surchRevision,
  });
  write(join(dir, 'surch-identity.json'), {
    containerId: id,
    platform: 'linux/amd64',
    reference: surch,
    digest,
    ociRevision: surchRevision,
    imageId: 'sha256:' + id,
  });
  for (const side of ['es', 'surch']) {
    const put = (part, v) => write(join(dir, side + '-' + part + '.json'), v);
    put('clock', {
      wallUs: 2000000,
      lastNegativeUs: 1950000,
      maxGapUs: 51000,
      polls: 41,
      pollMs: 50,
      bytesRead: 10,
      pollCpuUs: 20,
      pollReadUs: 25,
    });
    put('index', {
      side,
      docs,
      snapshot: true,
      restore: true,
      wallMs: 2000,
      subchunks: 55,
    });
    const U = {
      unitary: { requests: 466, cursorsClosed: 151 },
      searches: 213,
      identifiers: 21,
    };
    const B = { bulk: { rows: 1100, batches: 22, wallMs: 1000 } };
    put('search', {
      side,
      speed: '--u100',
      U,
      B,
      M: { ...U, ...B, overlap: 1 },
    });
    let origin = side === 'surch' ? 0 : 60;
    const window = (serve = false) => {
      const roles = serve
        ? ['engine', 'driver', 'backend', 'redis']
        : ['engine', 'driver', 'dataprep'];
      origin += 3;
      return {
        wallUs: 2000000,
        samples: [sample(origin, roles), sample(origin + 2, roles)],
        engineMemory: [],
      };
    };
    put('ingest-samples', { indexing: window() });
    put('indexed-samples', { snapshot: window(), restore: window() });
    put('serve-samples', { U: window(true), B: window(true), M: window(true) });
  }
  return dir;
}

test('scale report keeps every indexing pass and rejects disagreement between counts', (t) => {
  const dir = scratch(t);
  const config = { step: 'full', repeats: 3, indexOnly: true, surch: 'sha256:' + id, surchRevision: 'b'.repeat(40) };
  const input = { inputRows: 969803, rawExtraCopies: 16469, additionalUidCopies: 1, oppositionExcludedUids: 12,
    eligibleRows: 969791, expectedRecords: 953321 };
  write(join(dir, 'scale-input.json'), input);
  const count = { docs: 953321, checkedIds: 953321, missingIds: 0 };
  const recipe = { expectedRows: 969791, retries: 0 };
  for (let pass = 1; pass <= 3; pass++) {
    write(join(dir, 'pass-' + pass + '-pair.json'), indexPair(
      { side: 'es', indexed: true, recipe, count },
      { side: 'surch', indexed: true, recipe, count }, input,
    ));
    for (const engine of ['es', 'surch']) {
      const path = join(dir, 'pass-' + pass + '-' + engine);
      mkdirSync(path);
      const put = (name, data) => write(join(path, engine + '-' + name + '.json'), data);
      for (const phase of ['indexing', 'count'])
        writeFileSync(join(path, phase + '.status'), 'measured');
      put('dataprep', { chunks: 13, subchunks: 1910, retries: 0,
        retryWaitUpperSeconds: 4, retryPositions: [] });
      put('dataprep-patch', { originalSha256: id, patchedSha256: 'b'.repeat(64) });
      writeFileSync(join(path, 'index-bytes.txt'), String(pass * 1000));
      put('count', count);
      put('clock', { wallUs: 990000, lastNegativeUs: 980000, pollCpuUs: 20, pollReadUs: 40 });
      const roles = ['engine', 'dataprep', 'driver'];
      put('ingest-samples', {
        indexing: { wallUs: 1000000, engineMemory: [], samples: [sample(1, roles), sample(2, roles)] },
      });
      if (engine === 'surch') put('identity', { imageId: config.surch, ociRevision: config.surchRevision, containerId: id });
    }
  }
  const load = () => read(join(dir, 'resources.json'));
  assert.equal(scaleReport(dir, config), false);
  assert.equal(load().indexedRecords, 953321);
  assert.deepEqual(load().results.map(({ pass, engine, indexBytes }) => [pass, engine, indexBytes]), [
    [1, 'es', 1000], [1, 'surch', 1000], [2, 'surch', 2000], [2, 'es', 2000], [3, 'es', 3000], [3, 'surch', 3000],
  ]);
  const table = readFileSync(join(dir, 'resources.md'), 'utf8');
  assert.match(table, /indexing pass 3/);
  assert.match(table, /969803 input lines.*\nExtra copies of identical raw lines 16469.*Expected distinct records 953321/);
  assert.match(table, /Distinct records\/s/);
  assert.match(table, /\| 2 \| surch \| 953321 \| .* \| 13 \| 1910 \| 0 \| 0 \| 0.990 \| — \|/);
  assert.match(table, /Scale patched the private dataprep/);
  assert.ok(table.includes(id + ' → ' + 'b'.repeat(64)));
  assert.equal((table.match(/not measured \(indexing-only\)/g) ?? []).length, 6);
  write(join(dir, 'pass-3-surch/surch-count.json'), { docs: 953320 });
  assert.equal(scaleReport(dir, config), true);
  assert.equal(load().indexedRecords, null);
  assert.equal(load().results.length, 6);
  assert.equal(load().passes.find((p) => p.pass === 3 && p.engine === 'es').verifiedDocs, null);
});

test('medium report applies the 300,000-line count bound', (t) => {
  const dir = scratch(t);
  const config = { step: 'medium', repeats: 1, indexOnly: true };
  const memory = {
    peak: 4294967296, limit: 4294967296, oom: 3, oomKill: 2, swapCurrent: 0,
    swapPeak: 0, dockerOomKilled: false, source: 'cgroup',
  };
  const reason = 'dataprep memory.events oom=3, memory.events oom_kill=2 (peak 4294967296 B, limit 4294967296 B)';
  for (const [engine, docs] of [['es', 300000], ['surch', 300001]]) {
    const path = join(dir, 'pass-1-' + engine);
    mkdirSync(path);
    write(join(path, engine + '-count.json'), { docs });
    writeFileSync(join(path, 'count.status'), 'measured');
    if (engine === 'es') {
      writeFileSync(join(path, 'indexing.status'), 'failed');
      write(join(path, 'es-indexing-failure.json'), { reason, roleMemory: { dataprep: memory } });
    }
  }
  assert.equal(scaleReport(dir, config), true);
  const report = read(join(dir, 'resources.json'));
  assert.equal(report.inputLines, 300000);
  assert.deepEqual(report.passes.map(({ docs }) => docs), [300000, null]);
  assert.equal(report.indexedRecords, null);
  assert.deepEqual(report.passes[0].memory.indexing.dataprep, memory);
  const table = readFileSync(join(dir, 'resources.md'), 'utf8');
  assert.match(table, /Scale medium has 300000 input lines/);
  assert.ok(table.includes(reason));
  assert.ok(table.includes('| 1 | es | indexing | dataprep | 4096.000 | 4096.000 | 3 | 2 | 0 | 0 | — | false | cgroup |'));
});

test('scale input accounting counts raw extra copies, UID collapse and opposition', async (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'deces-1975.txt.gz'), gzipSync(Buffer.from('INVENTÉ\nINVENTÉ\nEXCLU\n', 'latin1')));
  writeFileSync(join(dir, 'deces-2000.txt.gz'), gzipSync(Buffer.from('INVENTE \nAUTRE', 'latin1')));
  const raw = await countRawInput(dir);
  assert.deepEqual(raw, { inputRows: 5, rawExtraCopies: 1 });
  const output = join(dir, 'private.csv');
  writeFileSync(output, "b'Invented0000';\nb'Invented0000';\nb'Invented0000';\nb'Invented0001';1\nb'Invented0002';\n");
  const { counts, ids } = await countRecipeRows(output, raw, 5);
  assert.deepEqual(counts, { ...raw, additionalUidCopies: 1, oppositionExcludedUids: 1,
    eligibleRows: 4, expectedRecords: 2 });
  assert.equal(ids, 'Invented0000Invented0002');
  await assert.rejects(countRecipeRows(output, raw, 6));
});

test('the scale count recipe reuses the configured parser, UID generation and opposition join', (t) => {
  const dir = scratch(t);
  const project = join(cwd, '../../deces-dataprep/projects/deces-dataprep');
  const file = join('recipes', 'deces_dataprep.yml');
  mkdirSync(join(dir, 'recipes'));
  const original = readFileSync(join(project, file), 'utf8');
  writeFileSync(join(dir, file), original);
  configureExpectedRecipe(dir);
  const copy = readFileSync(join(dir, 'recipes', 'scale_expected.yml'), 'utf8');
  assert.match(copy, /input: deces_src/);
  assert.match(copy, /names: \[UID, OPPOSITION_RGPD\]/);
  const start = '    steps:\n';
  const cutoff = '      #####';
  assert.equal(copy.split(start)[1].split(cutoff)[0], original.split(start)[1].split(cutoff)[0]);
  assert.doesNotMatch(copy, /dataset: deces_index|dataset: french_citycodes/);
});

test('scale identifier checks accept input duplicates and reject a block lost by both engines', async (t) => {
  const dir = scratch(t);
  const records = Array.from({ length: 5 }, (_, i) => 'Invented' + String(i).padStart(4, '0'));
  writeFileSync(join(dir, 'deces-1975.txt.gz'), gzipSync('A\nA\nB\nC\nD\nE\n'));
  const raw = await countRawInput(dir);
  const output = join(dir, 'private.csv');
  writeFileSync(output, [records[0], ...records].map((uid) => "b'" + uid + "';\n").join(''));
  const { counts, ids } = await countRecipeRows(output, raw, 6);
  const expected = Buffer.from(ids);
  const fake = (uids) => async (path, body, signal) => {
    assert.equal(path, '/deces/_mget');
    assert.ok(signal instanceof AbortSignal);
    return { docs: body.docs.map(({ _id, _source }) => {
      assert.deepEqual(_source, ['UID']);
      return uids.includes(_id) ? { _id, found: true, _source: { UID: _id } } : { _id, found: false };
    }) };
  };
  const leg = (side, docs, coverage) => ({
    side, indexed: true, recipe: { expectedRows: 6, retries: 0 }, count: { docs, ...coverage },
  });
  const complete = await scanIndexIds(fake(records), expected);
  const accepted = indexPair(leg('es', 5, complete), leg('surch', 5, complete), counts);
  assert.equal(accepted.failure, null);
  assert.equal(accepted.expectedRecords, 5);
  const expanded = (side) => ({ ...leg(side, 5, complete), recipe: { expectedRows: 7, retries: 0 } });
  assert.match(indexPair(expanded('es'), expanded('surch'), counts).failure, /recipe row count differs/);
  assert.equal(indexPair(leg('es', 5, complete), leg('surch', 5, complete)).agreement, null);

  const incomplete = await scanIndexIds(fake(records.slice(2)), expected);
  const sharedLoss = indexPair(leg('es', 3, incomplete), leg('surch', 3, incomplete), counts);
  assert.equal(sharedLoss.agreement, false);
  assert.equal(sharedLoss.expectedRows, 6);
  assert.equal(sharedLoss.expectedRecords, 5);
  assert.deepEqual(sharedLoss.missingRows, { es: 2, surch: 2 });
  assert.deepEqual(sharedLoss.missingIds, { es: 2, surch: 2 });
  assert.deepEqual(sharedLoss.unexpectedIds, { es: 0, surch: 0 });
  assert.match(sharedLoss.failure, /indexed count differs/);
  assert.doesNotMatch(JSON.stringify(sharedLoss), /Invented|digest/);

  const substitute = indexPair(leg('es', 5, complete), leg('surch', 5, incomplete), counts);
  assert.match(substitute.failure, /surch is missing input identifiers/);
  assert.deepEqual(substitute.unexpectedIds, { es: 0, surch: 2 });
  const empty = indexPair(leg("es", 5, complete), leg("surch", 0,
    { checkedIds: 5, missingIds: 5 }), counts);
  assert.deepEqual(empty.missingIds, { es: 0, surch: 5 });
  assert.deepEqual(empty.unexpectedIds, { es: 0, surch: 0 });
  const inconsistent = indexPair(leg("es", 4, complete), leg("surch", 5, complete), counts);
  assert.equal(inconsistent.agreement, null);
  assert.match(indexPair(leg('es', 6, complete), leg('surch', 6, complete), counts).failure, /indexed count differs/);
  await assert.rejects(scanIndexIds(fake(records), Buffer.from(records[0].repeat(2))), /identifier scan/);
  await assert.rejects(scanIndexIds(async () => ({ docs: [] }), expected), /identifier scan/);
  await assert.rejects(scanIndexIds(fake(records), expected, AbortSignal.abort()), { name: 'AbortError' });
});

test('full-sized UID coverage uses 194 bounded lookup pages', async () => {
  const size = 969803;
  const expected = Buffer.alloc(size * 12);
  for (let i = 0; i < size; i++) expected.write('Invent' + String(i).padStart(6, '0'), i * 12);
  let pages = 0;
  const coverage = await scanIndexIds(async (path, { docs }, signal) => {
    assert.equal(path, '/deces/_mget');
    assert.equal(signal.aborted, false);
    assert.equal(docs.length, ++pages < 194 ? 5000 : 4803);
    return { docs: docs.map(({ _id }) => ({ _id, found: true, _source: { UID: _id } })) };
  }, expected, AbortSignal.timeout(scaleIdScanMs));
  assert.equal(pages, 194);
  assert.deepEqual(coverage, { checkedIds: size, missingIds: 0 });
});

test('scale dataprep scan counts successful retries and retains only value-free failure evidence', async (t) => {
  const dir = scratch(t);
  const file = join(dir, 'fixture-deces_dataprep.log');
  const prefix = '2026-12-26 01:00:04.123456 - 0:00:04.123456';
  const inserted = `${prefix} - chunk 0 : write - inserted subchunk 7, 500 lines to engine/index`;
  const retry = `${prefix} - chunk 1 : write - inserted subchunk 7, 500 lines to engine/index on 2th try`;
  const success = `${prefix} - end : run - fixture ran successfully`;
  const recipe = [1, 2].flatMap((chunk) => [
    `${prefix} - chunk ${chunk} - subchunk 1 in file ${chunk}/2 secret : run_chunk - proceed 600 rows from deces_src with recipe deces_dataprep`,
    `${prefix} - chunk ${chunk - 1} : write - wrote 500 to deces_index after recipe deces_dataprep`,
  ]);
  const scan = () => scanDataprep(dir, Date.parse('2026-12-26T01:00:00Z'));
  const second = retry.replace(' on 2th try', '');
  writeFileSync(file, [inserted, second, ...recipe, success].join('\n'));
  writeFileSync(join(dir, 'fixture-deces_dataprep.reject.csv'), 'Ooops fixture reject payload\n');
  const receipt = await scan();
  assert.equal(indexingFailure(receipt, 1200), null);
  assert.equal(receipt.outputRows, 1000);
  assert.equal(receipt.chunks, 2);
  assert.equal(receipt.inputRows, 1200);
  assert.match(indexingFailure(receipt, 1201), /recipe row evidence incomplete/);
  assert.equal(receipt.subchunks, 2);
  assert.equal(receipt.insertedLines, 1000);
  assert.equal(receipt.retries, 0);
  writeFileSync(file, [inserted, retry, ...recipe, success].join('\n'));
  const retried = await scan();
  assert.match(indexingFailure(retried, 1200), /retry budget exceeded \(1 retries, limit 0\)/);
  assert.equal(retried.retryWaitUpperSeconds, 4);
  assert.deepEqual(retried.retryPositions, [{
    log: 1, line: 2, chunk: 1, subchunk: 7, lines: 500, retries: 1,
    successElapsedMs: 4123, firstFailureElapsedMs: null, cause: 'unknown',
  }]);
  assert.match(indexingFailure({ ...receipt, terminalSuccess: 0 }), /terminal success marker missing/);
  writeFileSync(file, [inserted, second, ...recipe.slice(0, -1), success].join('\n'));
  assert.match(indexingFailure(await scan(), 1200), /recipe row evidence incomplete/);
  writeFileSync(file, [inserted, second, ...recipe, success].join('\n').replace('500 to deces_index', '501 to deces_index'));
  assert.match(indexingFailure(await scan(), 1200), /subchunk acknowledgements disagree/);
  writeFileSync(file, [inserted, retry, retry, retry, success].join('\n'));
  assert.match(indexingFailure(await scan()), /retry budget exceeded \(3 retries/);
  writeFileSync(file, [inserted, retry.replace('2th', '3th'), success].join('\n'));
  assert.match(indexingFailure(await scan()), /2 retries, limit 0/);
  writeFileSync(file, [inserted, retry, success,
    `${prefix} - chunk 1 : write - Ooops: elasticsearch bulk of subchunk 8 failed after 3 tries secret BulkIndexError HTTP 429 es_rejected_execution_exception`,
    `${prefix} - chunk 1 : write - ConnectionTimeout Too Many Requests SerializationError`,
  ].join('\n'));
  const failed = await scan();
  assert.equal(failed.counts.failedSubchunk, 1);
  assert.equal(failed.counts.rejectedExecution, 1);
  assert.equal(failed.counts.connectionTimeout, 1);
  assert.equal(failed.counts.http429, 1);
  assert.equal(indexingFailure(failed), 'failed HTTP 429 engine unclassified');
  assert.doesNotMatch(JSON.stringify(failed), /secret|engine\/index|payload/);
});

test('scale report keeps serving numbers with an unknown cache check and shows failure reasons', (t) => {
  const dir = scratch(t);
  const config = { step: 'small', repeats: 1, indexOnly: false, surch: 'sha256:' + id, surchRevision: 'b'.repeat(40) };
  const es = join(dir, 'pass-1-es');
  mkdirSync(es);
  for (const phase of ['U', 'B']) writeFileSync(join(es, phase + '.status'), 'measured');
  for (const phase of ['M', 'restore', 'probe-start']) writeFileSync(join(es, phase + '.status'), 'failed');
  const indexFailure = 'failed dataprep log validation (failedSubchunk 1, http429 1)';
  writeFileSync(join(es, 'indexing.status'), indexFailure);
  write(join(es, 'es-dataprep.json'), { failure: indexFailure, subchunks: 199, retries: 1,
    counts: { failedSubchunk: 1, http429: 1, connectionTimeout: 0, serializationError: 0 },
    retryWaitUpperSeconds: 4, retryPositions: [] });
  write(join(es, 'es-M-failure.json'), {
    phase: 'M', file: 'live-rehearsal.mjs', line: 1020, code: 'cache hits',
    boundary: 'after', counter: 'query', count: 2, reason: 'cache hits after query 2',
  });
  const unitary = { requests: 466, cursorsClosed: 151, matchedSearches: 211 };
  const bulk = { rows: 1100, batches: 22, matched: 500, wallMs: 2000 };
  write(join(es, 'es-U.json'), {
    U: { unitary, searches: 213, identifiers: 21 },
    cacheCheck: { status: 'unknown', reason: 'before timeout, HTTP 503' },
  });
  write(join(es, 'es-B.json'), { B: { bulk }, cacheCheck: { status: 'unknown', reason: 'before counter absent' } });
  for (const phase of ['U', 'B']) {
    const roles = ['engine', 'backend', 'redis', 'driver'];
    write(join(es, 'es-' + phase + '-samples.json'), {
      [phase]: { wallUs: 1000000, engineMemory: [], samples: [sample(1, roles), sample(2, roles)] },
    });
  }
  const csvFields = { total: 4, relation: 2, members: 1, order: 3, scores: 1000, sort: 0, representation: 0 };
  const surch = join(dir, 'pass-1-surch');
  mkdirSync(surch);
  write(join(surch, 'surch-serving-identity.json'), {
    imageId: config.surch, ociRevision: config.surchRevision, containerId: id,
  });
  writeFileSync(join(surch, 'B.status'), 'measured');
  write(join(surch, 'surch-B-samples.json'), read(join(es, 'es-B-samples.json')));
  write(join(surch, 'surch-B.json'), {
    B: { bulk: { ...bulk, matched: 501 } }, cacheCheck: { status: 'verified' },
    csvDecisions: { status: 'compared', unreproduced: 0, compared: 1100, sameRequests: true, rows: [{
      ordinal: 42, changed: ['match', 'members'], searchChanged: ['scores'],
      selected: { es: 0, surch: 1 },
      candidates: { es: 2, surch: 2, shared: 2, sameMembers: true, sameSharedOrder: true, sharedEngineScoresChanged: 1 },
      engineScoreDeltas: [0.125], decision: ['backend threshold'], gapHundredths: { es: -1, surch: 0 },
    }], issues: [{ ordinal: 43, at: 'models/result.js:76', reason: 'scorer execution' }] },
  });
  const refusal = {
    code: 'HTTP', httpStatus: 429, origin: 'engine', errorType: 'circuit_breaking_exception',
    reason: 'HTTP 429 engine circuit_breaking_exception',
  };
  writeFileSync(join(surch, 'M.status'), 'failed');
  for (const phase of ['M', 'csvOther', 'wideCity'])
    write(join(surch, 'surch-' + phase + '-failure.json'), { ...refusal, phase });
  write(join(surch, 'surch-csv-probe.json'), {
    shape: { batches: 22, items: 1100, itemsByBatch: Array(22).fill(50),
      zeroByBatch: Array(22).fill(10), zero: 220, other: 880 },
    sameMixed: 0, offlineMatch: 1,
    legs: { csvAll: { items: 1100, batches: 22, changed: 0, paths: {
      paths: null, general: null, topkExactBool: null, fullScanFallback: null,
    } } },
    differences: { csvAll: 1000 }, differenceFields: { csvAll: csvFields },
    scoreRows: [{ ordinal: 42, deltas: [0.125] }], scoringLegs: ['B'],
    failures: {}, cacheHits: { request: null, query: null },
    cacheChecks: { csvAll: { status: 'unknown', reason: 'after counter parse failure' } },
  });
  write(join(es, 'es-csv-probe.json'), {
    legs: {}, failures: {}, cacheHits: { query: null, request: null }, scoringLegs: ['B'],
  });
  write(join(surch, 'surch-csv-samples.json'), { csvAll: {
    wallUs: 1000000, engineMemory: [], samples: [sample(1, ['engine', 'driver']), sample(2, ['engine', 'driver'])],
  } });
  writeFileSync(join(dir, 'teardown.txt'), '0\n');
  write(join(dir, 'cleanup.json'), { containers: 0, volumes: 1, networks: null });
  assert.equal(scaleReport(dir, config), true);
  const { results, states, csvSummary } = read(join(dir, 'resources.json'));
  assert.deepEqual(results.map(({ phase, wallSeconds, cacheCheck }) => [phase, wallSeconds, cacheCheck.status]),
    [['U', 1, 'unknown'], ['B', 1, 'unknown'], ['B', 1, 'verified']]);
  assert.deepEqual(csvSummary.differenceFields.csvAll, csvFields);
  assert.equal(states.find((s) => s.phase === 'M' && s.engine === 'es').diagnosis.count, 2);
  const report = readFileSync(join(dir, 'resources.md'), 'utf8');
  assert.match(report, /U cache check \| unknown \| before timeout, HTTP 503/);
  assert.match(report, /indexing \| failed \| failed dataprep log validation \(failedSubchunk 1, http429 1\)/);
  assert.match(report, /Recipe log lines with HTTP 429 1, ConnectionTimeout 0, SerializationError 0/);
  assert.match(report, /M \| failed \| cache hits after query 2 \[live-rehearsal.mjs:1020\]/);
  assert.match(report, /csvAll cache check \| unknown \| after counter parse failure/);
  assert.match(report, /csvAll \| 4 \| 2 \| 1 \| 3 \| 1000 \| 0 \| 0/);
  assert.match(report, /csvAll \| not measured \| restored index required/);
  for (const phase of ['M', 'csvOther', 'wideCity'])
    assert.ok(report.includes('| surch | ' + phase + ' | Failed (' + refusal.reason + ') |'));
  assert.match(report, /\| surch \| — \| Failed \(HTTP 429 engine circuit_breaking_exception\) \| 501 \/ 1100 \| Failed/);
  assert.ok(report.includes('| B | 42 | match, members | scores | 0 / 1 | 2 / 2 / 2 | yes | yes | 0.125 | backend threshold | -1 | 0 |'));
  assert.match(report, /scorer execution at models\/result\.js:76\. Row ordinals 43\./);
  assert.match(report, /\| 42 \| 0\.125 \| surch \| unknown \|/);
  assert.match(report, /teardown \| failed .*containers 0, volumes 1, networks unknown/);
});

test('scale city rows and wide table use live probe comparisons and the exact ES terms count', async (t) => {
  const dir = scratch(t);
  const config = { step: 'small', repeats: 1, indexOnly: false, surch: 'sha256:' + id, surchRevision: 'b'.repeat(40) };
  const phases = ['wideCity', 'wideCount', 'narrowCity'];
  let es;
  for (const engine of ['es', 'surch']) {
    const path = join(dir, 'pass-1-' + engine);
    mkdirSync(path);
    const put = (name, data) => write(join(path, engine + '-' + name + '.json'), data);
    put('count', { docs: 98321 });
    if (engine === 'surch')
      put('serving-identity', { imageId: config.surch, ociRevision: config.surchRevision, containerId: id });
    const roles = ['engine', 'driver'];
    const search = async (body) => JSON.stringify({
      _shards: { successful: 1, failed: 0 },
      hits: { total: { relation: 'eq',
        value: 'DEPARTEMENT_NAISSANCE' in body.query.bool.filter[0].term ? 2048 : 60000 } },
      aggregations: { probe: body.aggs.probe.cardinality ? { value: engine === 'es' ? 799 : 800 } : { buckets } },
    });
    const buckets = Array.from({ length: 800 }, (_, i) => ({ key: 'invented-' + i, doc_count: 1 }));
    const { legs, comparison } = await runWideProbe(
      search, { sex: 'fixture', department: 'fixture' },
      (_, work) => work(), phases, 98321, 65536, true,
    );
    const windows = {};
    for (const phase of phases) {
      Object.assign(legs[phase], { p50Ms: 2, p95Ms: 5, maxMs: 7 });
      if (engine === 'surch') legs[phase].paths = { paths: 10 };
      windows[phase] = { wallUs: 1000000, engineMemory: [], samples: [sample(1, roles), sample(2, roles)] };
    }
    if (engine === 'es') es = comparison;
    else {
      const mismatch = { ...comparison, narrowCity: { ...comparison.narrowCity, matchingDocuments: 2047 } };
      assert.equal(compareWide(es, mismatch).narrowCity.equalMatchingDocuments, 0);
    }
    put('wide-samples', windows);
    put('wide-probe', {
      legs, failures: {}, cacheHits: { request: 0, query: 0 },
      differences: engine === 'es' ? {} : compareWide(es, comparison),
    });
  }
  assert.equal(scaleReport(dir, config), true);
  const table = readFileSync(join(dir, 'resources.md'), 'utf8');
  assert.match(table, /City statistics on a narrow selection \| 2048, [\d.]+, 5\.000, complete ES terms \| 2048, [\d.]+, 5\.000, agrees with ES terms, 10/);
  assert.match(table, /City statistics on a wide selection \| 60000, [\d.]+, 5\.000, complete ES terms \| 60000, [\d.]+, 5\.000, agrees with ES terms, 10/);
  assert.match(table, /City count on a wide selection \| 60000, [\d.]+, 5\.000, ES estimate 799\. Exact ES terms count 800 \| 60000, [\d.]+, 5\.000, surch count 800 agrees with exact ES terms count 800, 10/);
  assert.match(table, /\| wideCity \| 0 \| 0 \| 0 \| 1 \| 1 \|/);
  assert.match(table, /wideCount cardinality was 799 on Elasticsearch and 800 on surch\. Equal matching totals = 1/);
  assert.match(table, /The exact Elasticsearch terms count was 800/);
});

function addProbes(dir) {
  const path = (k) => join(dir, k + '.json');
  write(path('run'), { ...read(path('run')), csvProbe: true, wideProbe: true });
  const phases = ['csvAll', 'csvZero', 'csvOther', 'csvOne'];
  const data = {
    shape: {
      items: 1100,
      batches: 22,
      zero: 184,
      other: 916,
      itemsByBatch: Array(22).fill(50),
      zeroByBatch: Array.from({ length: 22 }, (_, i) => (i % 3 ? 8 : 9)),
    },
    offlineMatch: 1,
    cacheHits: { query: 0, request: 0 },
    sameMixed: 1,
    legs: {},
  };
  const roles = ['engine', 'driver'];
  for (const side of ['surch', 'es']) {
    const p = path(side + '-serve-samples');
    const windows = {};
    let origin = read(p).M.samples.at(-1).engine.at;
    for (const [i, phase] of phases.entries()) {
      data.legs[phase] = {
        items: [1100, 184, 916, 184][i],
        batches: 22,
        changed: 0,
        paths: {
          paths: null,
          general: null,
          topkExactBool: null,
          fullScanFallback: null,
        },
      };
      windows[phase] = {
        wallUs: 1000000,
        samples: [sample(++origin, roles), sample(++origin, roles)],
        engineMemory: [],
      };
    }
    write(path(side + '-csv-samples'), windows);
    if (side === 'es')
      data.differences = Object.fromEntries(phases.map((k) => [k, 0]));
    write(path(side + '-csv-probe'), data);
    const legs = {};
    const wideWindows = {};
    const differences = {};
    for (const phase of widePhases) {
      legs[phase] = {
        matchingDocuments:
          phase === 'openCity' ? 27005 : phase === 'narrowCity' ? 52 : 8300,
        requests: 100,
        p50Ms: 1,
        p95Ms: 3,
        maxMs: 6,
        ...(phase === 'wideCount'
          ? { cardinality: side === 'es' ? 15 : 19 }
          : { buckets: side === 'es' ? 100 : 99 }),
      };
      const wideRoles = ['engine', 'driver'];
      wideWindows[phase] = {
        wallUs: 1000000,
        samples: [sample(++origin, wideRoles), sample(++origin, wideRoles)],
        engineMemory: [],
      };
      if (phase !== 'wideCount')
        differences[phase] = {
          missing: 2,
          extra: 1,
          changed: 3,
          equalBucketTotals: 0,
        };
    }
    write(path(side + '-wide-samples'), wideWindows);
    write(path(side + '-wide-probe'), {
      legs,
      cacheHits:
        side === 'es'
          ? { request: 0, query: 0 }
          : { request: null, query: null },
      ...(side === 'es' && { differences }),
    });
  }
  return path;
}

test('CSV and wide windows coexist and verify separately from the twelve benchmark windows', (t) => {
  const dir = paired(t);
  const path = addProbes(dir);
  const table = report(dir, '--u100');
  assert.match(table, /CSV probe/);
  assert.match(table, /Wide aggregation probe/);
  assert.match(table, /es 0 \/ 0, surch unknown \/ unknown/);
  assert.match(
    table,
    /wideCount cardinality was 15 on Elasticsearch and 19 on surch/,
  );
  assert.equal(report(dir, '--u100', true), table);
  const r = read(path('resources'));
  assert.equal(r.results.length, 12);
  assert.equal(r.csvProbe.results.length, 8);
  assert.equal(r.csvProbe.status, 'complete');
  assert.equal(r.csvProbe.results[1].perSecond.requests, 184);
  assert.equal(r.wideProbe.results.length, 10);
  assert.equal(r.wideProbe.status, 'complete');
  assert.equal(r.wideProbe.results[0].perSecond.requests, 100);
  assert.equal(r.wideProbe.results[0].cpuMsPerRequest, 5);
  assert.deepEqual(r.wideProbe.differences.wideCity, {
    missing: 2,
    extra: 1,
    changed: 3,
    equalMatchingDocuments: 1,
    equalBucketTotals: 0,
  });
  const wideFile = path('es-wide-samples');
  const measured = read(wideFile);
  for (const key of ['cpuUs', 'memory']) {
    const bad = structuredClone(measured);
    delete bad.narrowCity.samples[1].engine[key];
    write(wideFile, bad);
    assert.throws(
      () => report(dir, '--u100', true),
      /missing resource counter/,
    );
  }
  write(wideFile, measured);
  const wideReceipt = path('es-wide-probe');
  const complete = read(wideReceipt);
  delete complete.legs.openCity.requests;
  write(wideReceipt, complete);
  assert.throws(() => report(dir, '--u100', true));
  complete.legs.openCity.requests = 100;
  write(wideReceipt, complete);
  assert.equal(report(dir, '--u100', true), table);
  const p = path('es-csv-samples');
  const windows = read(p);
  delete windows.csvOne;
  write(p, windows);
  assert.throws(() => report(dir, '--u100', true));
});

test('two engines, all six phases, probe engine faults, F16 and local archive round trip', (t) => {
  const dir = paired(t);
  const path = addProbes(dir);
  for (const [side, mode, phase, status] of [
    ['surch', 'csv', 'csvAll', 'failed'],
    ['es', 'wide', 'wideCity', 'timed out'],
  ]) {
    const samples = path(side + '-' + mode + '-samples');
    const windows = read(samples);
    delete windows[phase];
    write(samples, windows);
    const receipt = path(side + '-' + mode + '-probe');
    const data = read(receipt);
    delete data.legs[phase];
    if (mode === 'csv')
      for (const leg of Object.values(data.legs)) leg.changed = null;
    write(receipt, {
      ...data, failures: { [phase]: status },
      ...(mode === 'csv' && {
        cacheHits: { query: 0, request: 5 },
        engineFaults: ['engine used swap'],
      }),
      ...(mode === 'wide' && { cacheHits: { query: 0, request: 7 } }),
    });
  }
  write(path('es-probe-health'), ['engine OOM killed']);
  const table = report(dir, '--u100');
  const file = join(dir, 'resources.json');
  write(file, Object.fromEntries(Object.entries(read(file)).reverse()));
  assert.equal(report(dir, '--u100', true), table);
  assert.match(table, /Sampling overhead/);
  assert.match(table, /Docker top calls/);
  assert.match(table, /Max file MiB/);
  const { results, csvProbe, wideProbe } = read(join(dir, 'resources.json'));
  assert.equal(results.length, 12);
  assert.equal(csvProbe.status, 'incomplete');
  assert.equal(wideProbe.status, 'incomplete');
  assert.equal(csvProbe.results.length, 7);
  assert.equal(wideProbe.results.length, 9);
  assert.equal(csvProbe.differences.csvAll, undefined);
  assert.equal(csvProbe.differences.csvOne, 0);
  assert.equal(wideProbe.differences.wideCity, undefined);
  assert.equal(wideProbe.differences.openCity.changed, 3);
  assert.match(table, /\| surch \| csvAll \| failed \| probe leg failed \|/);
  assert.match(table, /\| es \| wideCity \| timed out \| probe deadline exceeded \|/);
  assert.match(table, /surch 0 \/ 5/);
  assert.match(table, /es 0 \/ 7/);
  assert.match(table, /\| surch \| engine used swap \|/);
  assert.match(table, /\| es \| engine OOM killed \|/);
  for (const side of ['surch', 'es']) {
    const rows = results.filter((r) => r.engine === side);
    assert.deepEqual(
      rows.map((r) => r.phase),
      ['indexing', 'snapshot', 'restore', 'U', 'B', 'M'],
    );
    assert.equal(rows[0].completionGapMs, 50);
    assert.equal(rows[0].perSecond.docs, 13502.5);
    assert.equal(rows[5].perSecond.rows, 550);
    assert.equal(rows[5].jobRowsPerSecond, 1100);
    assert.ok(table.includes('| ' + side + ' | restore |'));
    assert.ok(table.includes('| ' + side + ' | M |'));
  }
  writeFileSync(join(dir, 'runner.log'), 'counter fixtures\n');
  for (const side of ['es', 'surch']) {
    const path = join(dir, side + '-search.json');
    const data = read(path);
    data.terms = Object.fromEntries(
      [
        'birthCity',
        'birthDepartment',
        'sex',
        'deathAge',
        'firstName',
        'lastName',
      ].map((k) => [
        k,
        {
          ordered: true,
          buckets: 1,
          ...(side === 'es' && {
            sameOrder: true,
            missing: 0,
            extra: 0,
            changed: 0,
          }),
        },
      ]),
    );
    for (const phase of ['U', 'M']) data[phase].unitary.differences = {};
    write(path, data);
  }
  write(join(dir, 'f16.json'), {
    records: 27005,
    sourceUidMissing: 0,
    sourceCityChanged: 0,
    allVsEs: { mismatches: 0 },
    esVsSurch: { mismatches: 0 },
    other: Object.fromEntries(
      Object.keys(controls).map((k) => [
        k,
        { multiple: 1, sameSource: 1, mismatches: 0 },
      ]),
    ),
  });
  const root = scratch(t);
  execFileSync(
    'bash',
    [
      '-euc',
      `
    mkdir -p "$BENCH_RUN" "$root/results/rehearsal"
    since=$(date -u +%FT%TZ)
    node f16-projection.mjs "$BENCH_OUT" report
    bash pack.sh --role j --slot rehearsal --no-push
    cp "$BENCH_OUT/pack/"{DONE.json,"$RUN_ID".tar.zst,"$RUN_ID".tar.zst.sha256} "$root/results/rehearsal/"
    bash collect.sh j --slot rehearsal --source "local:$root" --once --since "$since" --expect-host "$(hostname -s)" --out "$root/collected"
    for file in "$BENCH_OUT"/{*.json,resources.md}; do cmp "$file" "$root/collected/rehearsal/$RUN_ID/$(basename "$file")"; done
    node paired-meter.mjs "$root/collected/rehearsal/$RUN_ID" verify --u100 > "$root/table"
    node f16-projection.mjs "$root/collected/rehearsal/$RUN_ID" verify |
      jq -e '.F16=="MATCH" and (.multivalued|length==5 and all(.[]; .=="MATCH"))' >/dev/null
    jq -e '.profile=="sample" and .speed=="--u100" and (.results|length)==12' "$root/collected/rehearsal/$RUN_ID/resources.json" >/dev/null
    jq -e '[.csvProbe, .wideProbe] | all(.status == "incomplete" and (.failures|length)==1)' "$root/collected/rehearsal/$RUN_ID/resources.json" >/dev/null
    jq -e '.engineFaults == [{"engine":"surch","reason":"engine used swap"},{"engine":"es","reason":"engine OOM killed"}]' "$root/collected/rehearsal/$RUN_ID/resources.json" >/dev/null
    # Exercise the runner's status selection on collected evidence.
    OUT=$root slot=rehearsal tag=$RUN_ID
    log() { :; }
    status_checks=$(sed -n '/^if jq -e .*engineFaults/,$p' live-rehearsal.sh)
    [[ -n $status_checks ]]
    status=0
    (eval "$status_checks") || status=$?
    [[ $status == 11 ]]
    summary="$root/collected/rehearsal/$RUN_ID/resources.json"
    jq 'del(.engineFaults)' "$summary" > "$summary.fixture"
    mv "$summary.fixture" "$summary"
    status=0
    (eval "$status_checks") || status=$?
    [[ $status == 10 ]]
    jq '.csvProbe.status="complete" | .wideProbe.status="complete"' "$summary" > "$summary.fixture"
    mv "$summary.fixture" "$summary"
    (eval "$status_checks")
  `,
    ],
    {
      cwd,
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        LC_ALL: process.env.LC_ALL,
        root,
        TMPDIR: root,
        HOME: root,
        BENCH_OUT: dir,
        BENCH_RUN: join(root, 'run'),
        S3_ENV_FILE: '/dev/null',
        RUN_ID: 'bench-11111111-2222-3333-4444-555555555555',
      },
    },
  );

  const runPath = join(dir, 'run.json');
  const identityPath = join(dir, 'surch-identity.json');
  const { digest, ...identity } = read(identityPath);
  const run = { ...read(runPath), surch: identity.imageId };
  const local = { ...identity, source: 'local', reference: identity.imageId };
  write(runPath, run);
  write(identityPath, { ...local, digest });
  assert.throws(() => report(dir, '--u100'), /surch image mismatch/);
  write(identityPath, local);
  write(runPath, { ...run, profile: 'monthly', csvProbe: false, wideProbe: false });
  assert.throws(() => report(dir, '--u100'), /surch image mismatch/);
  write(runPath, run);
  for (const file of ['resources.json', 'resources.md', 'parity.json'])
    rmSync(join(dir, file));
  const localTable = report(dir, '--u100');
  assert.ok(localTable.startsWith('surch local and unpublished image ID ' + identity.imageId));
  assert.equal(report(dir, '--u100', true), localTable);
  execFileSync(process.execPath, ['f16-projection.mjs', dir, 'report'], { cwd });
  const parity = JSON.parse(execFileSync(process.execPath, ['f16-projection.mjs', dir, 'verify'], { cwd }));
  assert.deepEqual(parity.surchImage, {
    source: 'local',
    publication: 'unpublished',
    imageId: identity.imageId,
    ociRevision: identity.ociRevision,
  });
});

test('accelerated and terms-only runs report only their own work', (t) => {
  for (const speed of ['--fast', '--terms']) {
    const dir = paired(t);
    for (const side of ['es', 'surch']) {
      const file = join(dir, side + '-search.json');
      if (speed === '--fast') write(file, { ...read(file), speed });
      else {
        const samples = join(dir, side + '-serve-samples.json');
        write(samples, { diagnostic: read(samples).U });
        write(file, { sourceRecords: 27005 });
      }
    }
    report(dir, speed);
    assert.equal(
      read(join(dir, 'resources.json')).results.length,
      speed === '--fast' ? 12 : 8,
    );
  }
});

test('monthly count is distinct, missing phases and swapped engines cannot publish', (t) => {
  const dir = paired(t, 'monthly');
  report(dir, '--u100');
  appendFileSync(join(dir, 'resources.md'), 'changed');
  assert.throws(() => report(dir, '--u100', true), /table mismatch/);
  assert.equal(
    read(join(dir, 'resources.json')).results[1].units.docs,
    29357141,
  );
  for (const mutate of [
    (raw) => delete raw.M,
    (raw) => {
      raw.U.samples[0].engine.id = 'other';
    },
  ]) {
    const invalid = paired(t);
    const file = join(invalid, 'es-serve-samples.json');
    const raw = read(file);
    mutate(raw);
    write(file, raw);
    assert.throws(() => report(invalid, '--u100'));
  }
});

test('abort reaches the workload even while its promise is pending', async () => {
  const child = client(
    "await measurePhase('U',()=>new Promise(r=>setTimeout(r,30000)))",
  );
  await assert.rejects(
    supervise(
      child,
      ['U'],
      () => sample(1),
      () => {
        throw Error('lost sample');
      },
    ),
    /lost sample/,
  );
  assert.equal(child.exitCode, 1);
  assert.equal(child.signalCode, null);
});
test('summary binds OCI revision, container identity and the driver across engines', (t) => {
  for (const [part, mutate] of [
    ['surch-identity', (r) => (r.ociRevision = '0'.repeat(40))],
    ['surch-identity', (r) => (r.containerId = '1'.repeat(64))],
    ['surch-identity', (r) => (r.digest = 'sha256:' + '2'.repeat(64))],
    [
      'es-ingest-samples',
      (r) => r.indexing.samples.forEach((s) => (s.driver.id = 'new')),
    ],
    [
      'surch-indexed-samples',
      (r) => (r.snapshot.samples[0].engine.periods = 0),
    ],
  ]) {
    const dir = paired(t);
    const file = join(dir, part + '.json');
    const data = read(file);
    mutate(data);
    write(file, data);
    assert.throws(() => report(dir, '--u100'));
  }
});
