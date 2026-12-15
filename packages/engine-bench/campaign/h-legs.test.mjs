import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fuzzyOnly, nestedMsm, saturation, throughput } from './h-legs.mjs';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'h-legs.mjs');

test('query classification and saturation are explicit', () => {
  const branch = { bool: { should: [{ term: { key: 'sample' } }] } };
  assert.ok(nestedMsm({ bool: { minimum_should_match: '2', should: [branch] } }));
  assert.ok(!nestedMsm({ bool: { minimum_should_match: 1, should: [branch] } }));
  const fuzzy = { match: { key: { query: 'example', fuzziness: 'AUTO' } } };
  assert.ok(fuzzyOnly({ query: { function_score: { query: { bool: { must: [fuzzy], should: [branch] } } } } }));
  assert.ok(!fuzzyOnly({ query: { bool: { must: [fuzzy], filter: [branch] } } }));
  const stage = (concurrency, req_s) => ({ concurrency, req_s, completed: 20, successes: 20 });
  assert.deepEqual(saturation([stage(1, 10), stage(4, 20), stage(8, 21), stage(16, 21)]),
    { concurrency: 4, status: 'observed' });
  assert.deepEqual(saturation([stage(1, 10), stage(4, 20), stage(8, 19), stage(16, 40)]),
    { concurrency: null, status: 'not_observed' });
  assert.deepEqual(saturation([stage(1, 10), { ...stage(4, 20), drain_errors: { http: 1 } }]),
    { concurrency: null, status: 'timeout_or_drain_failure' });
});

test('both engines disable caching and all P1 legs emit only allowed evidence', async (t) => {
  const dir = mkdtempSync(join(here, '.h-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cpu = join(dir, 'cpu.stat');
  const g = join(dir, 'g.ndjson');
  const extra = join(dir, 'extra.ndjson');
  const paritySource = join(dir, 'parity-source.ndjson');
  const fuzzySource = join(dir, 'fuzzy-source.ndjson');
  const out = (file) => readFileSync(join(dir, file), 'utf8');
  function ndjson(path, rows) {
    writeFileSync(path, rows.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
  }
  function body(i) {
    return { query: { term: { key: 'fixture' } }, size: i };
  }
  const msm = { bool: { minimum_should_match: 2, should: [{ bool: { should: [{ match_all: {} }] } }] } };
  const gRows = Array.from({ length: 88 }, (_, i) => ({
    kind: i < 62 ? 'median' : 'slow', share: 1, i, body: body(i === 25 ? 21 : i),
  }));
  ndjson(g, gRows);
  ndjson(paritySource, Array.from({ length: 200 }, (_, i) => ({ body: { query: msm, size: i + 88 } })));
  const fuzzy = Array.from({ length: 4 }, (_, i) =>
    ({ kind: 'low-selectivity-fuzzy', es_total: 100_000, body: { query: { fuzzy: { key: 'fixture' } }, size: 288 + i } }));
  ndjson(fuzzySource, fuzzy.slice(0, 1));
  await assert.rejects(exec(process.execPath, [script, 'select', paritySource, fuzzySource, extra]));
  ndjson(fuzzySource, [fuzzy[0], fuzzy[0], ...fuzzy.slice(2)]);
  await assert.rejects(exec(process.execPath, [script, 'select', paritySource, fuzzySource, extra]));
  ndjson(fuzzySource, fuzzy);
  await exec(process.execPath, [script, 'select', paritySource, fuzzySource, extra]);
  assert.equal((await exec(process.execPath, [script, 'check', g, extra])).stdout.trim(), '292');
  await exec(process.execPath, [script, 'key', dir]);

  for (const engine of ['es', 'surch']) {
    const bad = [];
    const batchSizes = [];
    let cpuUsage = 0;
    writeFileSync(cpu, 'usage_usec 0\n');
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.endsWith('/_stats/query_cache,request_cache')) {
        return res.end(JSON.stringify({ indices: { test: { total: {
          query_cache: { hit_count: 0 }, request_cache: { hit_count: 0 },
        } } } }));
      }
      if (url.pathname.endsWith('/_settings')) {
        return res.end(JSON.stringify({ test: { settings: { 'index.queries.cache.enabled': 'false' } } }));
      }
      if (url.pathname === '/_prometheus_metrics') return res.end('surch_search_cache_hit_total 0\n');
      const isBatch = url.pathname.endsWith('/_msearch');
      const esBatch = isBatch && engine === 'es';
      const wantsCacheOff = esBatch ? !url.search : url.search === '?request_cache=false';
      if (req.method !== 'POST' || !wantsCacheOff) bad.push('request');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      function hit(shape) {
        const ids = engine === 'surch' && shape.size === 4 ? ['fixture-2', 'fixture-1'] : ['fixture-1', 'fixture-2'];
        return { hits: { total: { value: engine === 'surch' && shape.size === 6 ? 4 : 3,
          relation: engine === 'surch' && shape.size === 12 ? 'gte' : 'eq' }, hits: ids.map((_id) => ({ _id })) } };
      }
      let response;
      if (isBatch) {
        if (!raw.endsWith('\n') || req.headers['content-type'] !== 'application/x-ndjson') bad.push('ndjson');
        const lines = raw.trimEnd().split('\n').map((line) => JSON.parse(line));
        const responses = [];
        for (let i = 0; i < lines.length; i += 2) {
          if (lines[i].request_cache !== false) bad.push('item');
          const shape = lines[i + 1];
          if (shape.size === 1) responses.push({ hits: { total: { value: 3, relation: 'eq' }, hits: [] } });
          else if (shape.size === 2) responses.push({ status: 400, error: { type: 'fixture-error' } });
          else responses.push(hit(shape));
        }
        batchSizes.push(responses.length);
        response = { responses };
      } else {
        response = hit(JSON.parse(raw));
      }
      await sleep(1);
      writeFileSync(`${cpu}.next`, `usage_usec ${cpuUsage += 1000}\n`);
      renameSync(`${cpu}.next`, cpu);
      res.end(JSON.stringify(response));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await assert.rejects(exec(process.execPath, [script, 'measure', g, extra, dir, dir, engine,
        `http://127.0.0.1:${server.address().port}`, 'test', dir, '180000', '1000', '250']), { code: 1, stderr: '' });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(batchSizes, [50, 50, 50, 50, 50, 42]);
    const throughput = JSON.parse(out(`h-throughput-${engine}.json`));
    assert.deepEqual(throughput.stages.map((stage) => stage.concurrency), [1, 4, 8, 16]);
    for (const stage of throughput.stages) {
      assert.ok(stage.req_s > 0 && stage.cpu_us > 0);
      assert.ok(stage.p50_ms <= stage.p95_ms && stage.p95_ms <= stage.p99_ms);
    }
  }
  const report = join(dir, 'h-parity.json');
  await exec(process.execPath, [script, 'summary', dir, report]);
  assert.deepEqual(JSON.parse(out('h-parity.json')), {
    reference: 'es', expected: 292, compared: 292, equal: 289, diverging: 3, incomplete: 0,
    diverging_indices: [4, 6, 12], incomplete_indices: [],
  });
  const batches = out('h-msearch.jsonl').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(batches.length, 12);
  assert.ok(batches.every(({ cpu_us, wall_ms, request_error }) => cpu_us > 0 && wall_ms > 0 && request_error === null));
  for (const batch of batches.filter(({ batch }) => batch === 0)) {
    assert.equal(batch.matched_rows, 48);
    assert.equal(batch.zero_match_rows, 1);
    assert.equal(batch.item_errors, 1);
  }
  for (const file of ['h-parity.json', 'h-msearch.jsonl', 'h-throughput-es.json', 'h-throughput-surch.json']) {
    assert.ok(!out(file).includes('fixture'));
  }
  rmSync(join(dir, 'parity-surch.json'));
  await assert.rejects(exec(process.execPath, [script, 'summary', dir, report]));
  assert.equal(JSON.parse(out('h-parity.json')).incomplete_indices.length, 292);
});

test('a timed-out request in the drain invalidates saturation and prevents another stage', async (t) => {
  const dir = mkdtempSync(join(here, '.h-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cpu.stat'), 'usage_usec 0\n');
  const server = createServer(() => {}).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const stage = await throughput(`http://127.0.0.1:${server.address().port}`, [{ body: '{}' }], 1, 20, 100, dir);
  assert.equal(stage.attempted, 1);
  assert.equal(stage.in_flight_at_end, 1);
  assert.equal(stage.drain_errors.timeout, 1);
  assert.equal(stage.unsafe_to_continue, true);
  assert.equal(saturation([stage]).status, 'timeout_or_drain_failure');
});

test('Run H observes ES settings and counters, validates every CPU pass and reports paired coverage', async (t) => {
  const dir = mkdtempSync(join(here, '.h-cpu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cpu.stat'), 'usage_usec 1000\n');
  writeFileSync(join(dir, 'io.stat'), '8:0 rbytes=0\n');
  writeFileSync(join(dir, 'memory.peak'), '900\n');
  writeFileSync(join(dir, 'cpu.max'), '250000 100000\n');
  const g = join(dir, 'g.ndjson');
  const cpu = join(dir, 'h-cpu.jsonl');
  const containers = join(dir, 'containers.jsonl');
  const meta = join(dir, 'cpu.json');
  writeFileSync(g, [0, 1, 2].map((i) => JSON.stringify({
    kind: 'median', share: 0.5, family: 'GET /search', i, body: { size: i },
  })).join('\n') + '\n', { mode: 0o600 });
  let enabled = false;
  let bump = false;
  let requests = 0;
  const server = createServer((req, res) => {
    if (req.url.includes('/_settings')) return res.end(JSON.stringify({
      test: { settings: { 'index.queries.cache.enabled': String(enabled) } },
    }));
    if (req.url.includes('/_stats/')) return res.end(JSON.stringify({ indices: { test: { total: {
      query_cache: { hit_count: Number(bump && requests > 0) }, request_cache: { hit_count: 0 },
    } } } }));
    if (req.url === '/test/_count') return res.end('{"count":3}');
    assert.equal(req.url, '/test/_search?request_cache=false');
    requests++;
    if (requests === 1) {
      res.statusCode = 503;
      return res.end('{}');
    }
    if (requests === 2) return res.end('invalid json');
    if (requests === 7) return res.end('{"_shards":{"failed":1},"hits":{"total":{"value":0,"relation":"eq"},"hits":[]}}');
    res.end('{"_shards":{"failed":0},"hits":{"total":{"value":0,"relation":"eq"},"hits":[]}}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const measure = () => exec(process.execPath, [join(here, 'g-cpu.mjs'), 'measure', g, cpu,
    meta, 'es', 'P1', `http://127.0.0.1:${server.address().port}`, 'test', dir, '10', '1000', '10000', '3', 'h']);
  const readMeta = () => JSON.parse(readFileSync(meta, 'utf8'));

  enabled = true;
  await measure();
  assert.equal(requests, 0);
  assert.equal(readMeta().stop_reason, 'cache_policy_invalid');

  enabled = false;
  await measure();
  const run = readMeta();
  assert.equal(requests, 15);
  assert.equal(run.stop_reason, 'partial_coverage');
  assert.equal(run.cache.valid, true);
  assert.equal(run.passes.cold.successful, 1);
  assert.equal(run.passes.cold.statuses[503], 1);
  assert.equal(run.passes.cold.invalid_responses, 1);
  assert.equal(run.passes['1'].successful, 2);
  assert.equal(run.passes['1'].invalid_responses, 1);
  const esRows = readFileSync(cpu, 'utf8').trim().split('\n').map(JSON.parse);
  const observed = esRows.flatMap((row) => [
    { ...row, cpu_us: 1000, wall_ms: row.i * 10 + 1 },
    { ...row, engine: 'surch', status: 200, invalid_response: false, cpu_us: 500, wall_ms: row.i + 1 },
  ]);
  writeFileSync(cpu, observed.map((row) => JSON.stringify(row)).join('\n'));
  writeFileSync(containers, ['es', 'surch'].map((engine) => JSON.stringify({ ...run, envelope: 'P1', engine,
    oom_count: null, oom_killed: false })).join('\n'));
  await exec(process.execPath, [join(here, 'h-report.mjs'), g, containers, dir]);
  const report = JSON.parse(readFileSync(join(dir, 'h-summary.json'), 'utf8'));
  const p1 = report.envelopes.P1;
  assert.equal(p1.warm.weighted_cpu.retained_bodies, 2);
  assert.equal(p1.warm.weighted_cpu.completed_paired_passes, 8);
  assert.equal(p1.warm.weighted_cpu.surch_over_es, 0.5);
  assert.equal(p1.warm.route_latency['GET /search'].paired.es_p95_ms, 21);
  assert.equal(p1.engines.es.memory.oom, 'unknown');
  assert.equal(p1.engines.es.memory.cgroup_oom_kill, null);
  assert.equal(p1.engines.es.cgroup_limits.cpu_max, '250000 100000');
  assert.equal(report.parity.incomplete, 292);

  requests = 0;
  bump = true;
  await measure();
  assert.equal(readMeta().cache.query_cache_hit_delta, 1);
  assert.equal(readMeta().stop_reason, 'cache_policy_invalid');
});

test('the Run H shell restore probe and ES index creation use the cache policy', async (t) => {
  const dir = mkdtempSync(join(here, '.h-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const extract = (file, name) => readFileSync(join(here, file), 'utf8').match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))[0];
  writeFileSync(join(dir, 'probe.sh'), [
    'set -euo pipefail',
    extract('run-b.sh', 'restore_surch'),
    extract('run-d.sh', 'd_surch_restore'),
    extract('run-b.sh', 'ingest_engine'),
    'phase() { :; }; log() { :; }; die() { exit 1; }; start_surch() { :; }',
    's3_repo_body() { echo "{}"; }; restore_body() { echo "{}"; }; count_of() { echo 1; }',
    'd_snap_check() { :; }; c_index_state() { :; }; c_reopen_check() { :; }; stop_engine() { :; }; d_write_snap_source() { :; }',
    'now_ms() { date +%s%3N; }',
    'curl() { for arg; do [[ "$arg" != *"/_search"* ]] || printf "%s\\n" "$arg" >> "$OUT/urls"; done; }',
    'timeout() { shift; "$@"; }',
    'node() { if [ "$2" = restore-cache ]; then echo "{\\"valid\\":true}"; else printf "%s\\n" "$@" >> "$OUT/settings"; fi; }',
    'RUN_H=1 S3_ON=1 DRY=0 RESTORED=test RESTORED_URL=http://fixture RESTORED_NAME=surch RESTORED_VOLUME=test RESTORED_PORT=7700 CPUSET_SURCH=0',
    'SURCH_NAME=surch SNAP_SOURCE_OBJECTS=1 SNAP_SOURCE_BYTES=1 SNAP_SOURCE_LISTING_SHA256=abc SNAP_SOURCE_PATH=test SNAP_NAME=test T_RESTORE=1 EXPECT_COUNT=1',
    'T_INGEST=1 B=test INDEX=test CORPUS_ZST=test DOCS=500 CONCURRENCY=30 MAPPING=test',
    'RUN=$1 OUT=$1; d_surch_restore; ingest_engine es http://fixture; ingest_engine surch http://fixture',
  ].join('\n'));
  await exec('bash', [join(dir, 'probe.sh'), dir]);
  assert.equal(readFileSync(join(dir, 'urls'), 'utf8').trim(), 'http://fixture/test/_search?request_cache=false');
  const settings = readFileSync(join(dir, 'settings'), 'utf8').split('\n').filter((line) => line.startsWith('{')).map(JSON.parse);
  assert.equal(settings[0]['queries.cache.enabled'], false);
  assert.equal(settings[1]['queries.cache.enabled'], undefined);
});
