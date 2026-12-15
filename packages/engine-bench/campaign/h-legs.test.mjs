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
import { fuzzyOnly, nestedMsm, saturation } from './h-legs.mjs';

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
  ndjson(g, Array.from({ length: 88 }, (_, i) => ({
    kind: i < 62 ? 'median' : 'slow', share: 1, i, body: body(i),
  })));
  ndjson(paritySource, Array.from({ length: 200 }, (_, i) => ({ body: { query: msm, size: i + 88 } })));
  ndjson(fuzzySource, [
    { kind: 'low-selectivity-fuzzy', es_total: 100_000, body: { query: { fuzzy: { key: 'fixture' } }, size: 288 } },
  ]);
  await exec(process.execPath, [script, 'select', paritySource, fuzzySource, extra]);
  assert.equal((await exec(process.execPath, [script, 'check', g, extra])).stdout.trim(), '289');
  await exec(process.execPath, [script, 'key', dir]);

  for (const engine of ['es', 'surch']) {
    const bad = [];
    const batchSizes = [];
    let cpuUsage = 0;
    writeFileSync(cpu, 'usage_usec 0\n');
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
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
          responses.push(hit(lines[i + 1]));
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
      await exec(process.execPath, [script, 'measure', g, extra, dir, dir, engine,
        `http://127.0.0.1:${server.address().port}`, 'test', dir, '180000', '1000', '180']);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(batchSizes, [50, 50, 50, 50, 50, 39]);
    const throughput = JSON.parse(out(`h-throughput-${engine}.json`));
    assert.deepEqual(throughput.stages.map((stage) => stage.concurrency), [1, 4, 8, 16]);
    for (const stage of throughput.stages) {
      assert.ok(stage.req_s > 0 && stage.cpu_us > 0);
      assert.ok(stage.p50_ms <= stage.p95_ms && stage.p95_ms <= stage.p99_ms);
    }
  }
  const report = join(dir, 'h-parity.json');
  await exec(process.execPath, [script, 'summary', dir, report, '289']);
  assert.deepEqual(JSON.parse(out('h-parity.json')), {
    reference: 'es', expected: 289, compared: 289, diverging_indices: [4, 6, 12], incomplete_indices: [],
  });
  const batches = out('h-msearch.jsonl').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(batches.length, 12);
  assert.ok(batches.every(({ cpu_us, wall_ms, item_errors }) => cpu_us > 0 && wall_ms > 0 && item_errors === 0));
  for (const file of ['h-parity.json', 'h-msearch.jsonl', 'h-throughput-es.json', 'h-throughput-surch.json']) {
    assert.ok(!out(file).includes('fixture'));
  }
  rmSync(join(dir, 'parity-surch.json'));
  await assert.rejects(exec(process.execPath, [script, 'summary', dir, report, '289']));
  assert.equal(JSON.parse(out('h-parity.json')).incomplete_indices.length, 289);
});
