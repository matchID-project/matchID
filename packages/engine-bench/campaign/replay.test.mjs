// replay.test.mjs — Offline unit + local loopback tests for Run M replay tooling
// (replay-prepare, replay-seal, replay-run, replay-report).
// Uses synthetic fixtures ONLY (invented names like TESTNOM, dates like 19000101).
// Never touches /tmp; creates temp dirs inside the repo cache directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { prepareReplay } from './replay-prepare.mjs';
import { buildReport, classifyPair, latencyStats, percentile, renderMarkdown } from './replay-report.mjs';
import { createScrollMapper, ensureScrollKeepaliveEndpoint, runReplay, scaleOffsetMs } from './replay-run.mjs';
import { openPack, sealPack } from './replay-seal.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const TEST_ROOT_BASE = resolve(HERE, '../../../tmp/replay-m-test-work');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function makeTempDir(prefix) {
  await mkdir(TEST_ROOT_BASE, { recursive: true, mode: 0o700 });
  return mkdtemp(join(TEST_ROOT_BASE, prefix));
}

function msearchBody(count, marker = 'TESTNOM') {
  let out = '';
  for (let i = 0; i < count; i++) {
    out += JSON.stringify({ index: 'deces' }) + '\n';
    out += JSON.stringify({
      query: { bool: { must: [{ match: { lastName: `${marker}${i}` } }, { term: { birthDate: '19000101' } }] } },
      size: 20,
    }) + '\n';
  }
  return out;
}

async function writeSyntheticWindow(baseDir, windowId, { series, since, until, records }) {
  const winDir = join(baseDir, windowId);
  await mkdir(winDir, { recursive: true, mode: 0o700 });
  await chmod(winDir, 0o700);
  const binding = {
    windowId,
    context: 'synthetic-ctx',
    pod: 'synthetic-pod',
    uid: 'synthetic-uid',
    start: since,
    since,
    until,
    series,
  };
  const winJsonPath = join(winDir, '.window.json');
  await writeFile(winJsonPath, JSON.stringify(binding) + '\n', { mode: 0o600 });
  await chmod(winJsonPath, 0o600);

  const ndjson = Buffer.from(records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const segName = `${sha256(ndjson)}.ndjson`;
  const segPath = join(winDir, segName);
  await writeFile(segPath, ndjson, { mode: 0o600 });
  await chmod(segPath, 0o600);
  return winDir;
}

async function buildTwoWindowFixture(root) {
  const jobSha = sha256('synthetic-job-001');
  const series1 = 'series-synth-1';
  const series2 = 'series-synth-2';
  const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
  const iso = (offset) => new Date(baseMs + offset).toISOString();
  const cDigest = (s, id) => sha256(`${s}\0${id}`);

  const scroll1 = 'SYNTH_SCROLL_SECRET_1';
  const scroll1Rotated = 'SYNTH_SCROLL_SECRET_1B';
  const orphanScroll = 'SYNTH_ORPHAN_SECRET_9';

  const win1Records = [
    // Batch 0: [1000, 1400]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 1, at: iso(1400),
      jobId: jobSha, batch: 0, items: 2, attempt: 1, transportRetries: 0, engineMs: 400,
      body: msearchBody(2, 'TESTNOM_A'),
    },
    // Batch 1 overlaps batch 0: [1200, 1600] -> observed inFlight = 2!
    {
      v: 2, type: 'capture', series: series1, recordSeq: 2, at: iso(1600),
      jobId: jobSha, batch: 1, items: 2, attempt: 1, transportRetries: 0, engineMs: 400,
      body: msearchBody(2, 'TESTNOM_B'),
    },
    // Batch 2: [2000, 2200]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 3, at: iso(2200),
      jobId: jobSha, batch: 2, items: 2, attempt: 1, transportRetries: 0, engineMs: 200,
      body: msearchBody(2, 'TESTNOM_C'),
    },
    // Batch 3: [2300, 2500]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 4, at: iso(2500),
      jobId: jobSha, batch: 3, items: 1, attempt: 1, transportRetries: 0, engineMs: 200,
      body: msearchBody(1, 'TESTNOM_D'),
    },
    // Interactive 1: initial scroll search at start=800, end=850
    {
      v: 2, type: 'search', series: series1, recordSeq: 5, seq: 1, at: iso(850),
      engine: 'es', engineMs: 50, route: 'POST /deces/api/v1/search', method: 'POST',
      endpoint: '/deces/_search?scroll=1m', status: 200, hits: 12,
      cursorOut: cDigest(series1, scroll1),
      body: JSON.stringify({ query: { match: { lastName: 'TESTNOM' } }, size: 5 }),
    },
    // Interactive 2: scroll continuation using scroll1 -> returns scroll1Rotated
    {
      v: 2, type: 'search', series: series1, recordSeq: 6, seq: 2, at: iso(1050),
      engine: 'es', engineMs: 30, route: 'POST /deces/api/v1/search', method: 'POST',
      endpoint: '/_search/scroll', status: 200, hits: 12,
      cursorIn: cDigest(series1, scroll1),
      cursorOut: cDigest(series1, scroll1Rotated),
      body: JSON.stringify({ scroll_id: scroll1, scroll: '1m' }),
    },
    // Interactive 3: normal search with synthetic identity
    {
      v: 2, type: 'search', series: series1, recordSeq: 7, seq: 3, at: iso(1800),
      engine: 'es', engineMs: 20, route: 'GET /deces/api/v1/id/:id', method: 'GET',
      endpoint: '/deces/_count', status: 200, hits: 42,
      body: '',
    },
  ];

  // Window 2 contributes an orphan scroll continuation and jobEnd marker (out of order check!)
  const win2Records = [
    {
      v: 2, type: 'search', series: series2, recordSeq: 1, seq: 1, at: iso(2100),
      engine: 'es', engineMs: 15, route: 'POST /deces/api/v1/search', method: 'POST',
      endpoint: '/_search/scroll', status: 200, hits: 5,
      cursorIn: cDigest(series2, orphanScroll),
      body: JSON.stringify({ scroll_id: orphanScroll, scroll: '1m' }),
    },
    {
      v: 2, type: 'capture', series: series2, recordSeq: 2, at: iso(2700),
      jobId: jobSha, batch: 4, items: 50, attempt: 1, transportRetries: 0, engineMs: 100,
      body: msearchBody(50, 'TESTNOM_E'),
    },
  ];

  const win1 = await writeSyntheticWindow(root, 'window-SYNTH0000001', {
    series: series1,
    since: iso(0),
    until: iso(60_000),
    records: win1Records,
  });
  const win2 = await writeSyntheticWindow(root, 'window-SYNTH0000002', {
    series: series2,
    since: iso(0),
    until: iso(60_000),
    records: win2Records,
  });
  return { jobSha, win1, win2, secrets: [scroll1, scroll1Rotated, orphanScroll] };
}

test('replay-prepare converts synthetic multi-window fixture with scroll tokens, concurrency, value-free meta, and 0700/0600 modes', async () => {
  const root = await makeTempDir('prep-');
  try {
    const { jobSha, win1, win2, secrets } = await buildTwoWindowFixture(root);
    const packDir = join(root, 'pack');
    const meta = await prepareReplay({
      windows: [win1, win2],
      jobSha256: jobSha,
      outDir: packDir,
    });

    assert.equal(meta.windows, 2);
    assert.equal(meta.bulk.batches, 5);
    assert.equal(meta.bulk.rows, 57);
    assert.equal(meta.bulk.observedMaxInFlight, 2);
    assert.equal(meta.interactive.requests, 4);
    assert.equal(meta.interactive.scroll.tokens, 3);
    assert.equal(meta.interactive.scroll.opened, 1);
    assert.equal(meta.interactive.scroll.continuations, 2);
    assert.equal(meta.interactive.scroll.orphans, 1);

    // Permissions check: 0700 dir, 0600 files.
    assert.equal((await stat(packDir)).mode & 0o777, 0o700);
    for (const f of ['bulk.ndjson', 'interactive.ndjson', 'meta.json']) {
      assert.equal((await stat(join(packDir, f))).mode & 0o777, 0o600);
    }

    // meta.json must contain ZERO query values or raw scroll IDs.
    const metaText = await readFile(join(packDir, 'meta.json'), 'utf8');
    assert.equal(metaText.includes('TESTNOM'), false);
    assert.equal(metaText.includes('19000101'), false);
    for (const s of secrets) assert.equal(metaText.includes(s), false);

    // interactive.ndjson must replace every literal scroll_id with symbolic scroll:<n>.
    const intText = await readFile(join(packDir, 'interactive.ndjson'), 'utf8');
    for (const s of secrets) assert.equal(intText.includes(s), false);
    const intLines = intText.trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(intLines[0].offsetMs, 0); // earliest event in window (start=800)
    assert.equal(intLines[0].scrollOut, 'scroll:1');
    assert.equal(intLines[1].scrollIn, 'scroll:1');
    assert.equal(JSON.parse(intLines[1].body).scroll_id, 'scroll:1');
    assert.equal(intLines[1].scrollOut, 'scroll:2');
    assert.equal(intLines[3].scrollIn, 'scroll:3');
    assert.equal(JSON.parse(intLines[3].body).scroll_id, 'scroll:3');

    // bulk.ndjson preserves batch order and relative offset from shared origin (800).
    const bulkLines = (await readFile(join(packDir, 'bulk.ndjson'), 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(bulkLines.map((b) => b.batch), [0, 1, 2, 3, 4]);
    assert.equal(bulkLines[0].offsetMs, 200); // 1000 - 800
    assert.equal(bulkLines[1].inFlight, 2);
    assert.equal(bulkLines[2].inFlight, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-prepare rejects incomplete job relative to jobEnd unless allowIncomplete', async () => {
  const root = await makeTempDir('prep-inc-');
  try {
    const jobSha = sha256('incomplete-job');
    const series = 'series-inc';
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
    const iso = (o) => new Date(baseMs + o).toISOString();
    const win = await writeSyntheticWindow(root, 'window-INCOMPL00001', {
      series,
      since: iso(0),
      until: iso(60_000),
      records: [
        {
          v: 2, type: 'capture', series, recordSeq: 1, at: iso(200),
          jobId: jobSha, batch: 0, items: 50, attempt: 1, transportRetries: 0, engineMs: 100,
          body: msearchBody(50),
        },
        {
          v: 2, type: 'jobEnd', series, recordSeq: 2, at: iso(300),
          jobId: jobSha, rows: 100, singleAttempt: true,
        },
      ],
    });
    await assert.rejects(() => prepareReplay({ windows: [win], jobSha256: jobSha, outDir: join(root, 'out') }), /incomplete/);
    const meta = await prepareReplay({ windows: [win], jobSha256: jobSha, outDir: join(root, 'out2'), allowIncomplete: true });
    assert.equal(meta.bulk.batches, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-seal round trip, permissions, key isolation, and tamper detection', async () => {
  const root = await makeTempDir('seal-');
  try {
    const { jobSha, win1, win2 } = await buildTwoWindowFixture(root);
    const packDir = join(root, 'pack');
    await prepareReplay({ windows: [win1, win2], jobSha256: jobSha, outDir: packDir });

    // Key inside pack must be rejected.
    await assert.rejects(
      () => sealPack({ packDir, outFile: join(root, 'p.sealed'), keyOutFile: join(packDir, 'k.hex') }),
      /inside the pack/,
    );

    const sealedFile = join(root, 'pack.sealed');
    const keyFile = join(root, 'pack.key');
    const sealedInfo = await sealPack({ packDir, outFile: sealedFile, keyOutFile: keyFile });
    assert.equal(sealedInfo.ok, true);
    assert.equal((await stat(sealedFile)).mode & 0o777, 0o600);
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    const keyText = (await readFile(keyFile, 'utf8')).trim();
    assert.match(keyText, /^[0-9a-f]{64}$/);

    // Round-trip open.
    const openedDir = join(root, 'opened');
    await openPack({ inFile: sealedFile, keyFile, outDir: openedDir });
    assert.equal((await stat(openedDir)).mode & 0o777, 0o700);
    for (const f of ['bulk.ndjson', 'interactive.ndjson', 'meta.json']) {
      assert.equal((await stat(join(openedDir, f))).mode & 0o777, 0o600);
      const orig = await readFile(join(packDir, f));
      const got = await readFile(join(openedDir, f));
      assert.deepEqual(got, orig);
    }

    // Tamper detection: flip 1 byte in magic, IV, ciphertext, authTag.
    const origSealed = await readFile(sealedFile);
    for (const pos of [0, 10, 25, origSealed.length - 1]) {
      const tampered = Buffer.from(origSealed);
      tampered[pos] ^= 0xff;
      const tamperedFile = join(root, `tampered-${pos}.sealed`);
      await writeFile(tamperedFile, tampered, { mode: 0o600 });
      const badOut = join(root, `bad-out-${pos}`);
      await assert.rejects(() => openPack({ inFile: tamperedFile, keyFile, outDir: badOut }));
      await assert.rejects(() => stat(join(badOut, 'bulk.ndjson')));
    }

    // Wrong key must fail and leave no output files.
    const wrongKey = join(root, 'wrong.key');
    await writeFile(wrongKey, `${'0'.repeat(64)}\n`, { mode: 0o600 });
    const wrongOut = join(root, 'wrong-out');
    await assert.rejects(() => openPack({ inFile: sealedFile, keyFile: wrongKey, outDir: wrongOut }));
    await assert.rejects(() => stat(join(wrongOut, 'bulk.ndjson')));

    // Truncated file must fail.
    const truncFile = join(root, 'trunc.sealed');
    await writeFile(truncFile, origSealed.subarray(0, 24), { mode: 0o600 });
    await assert.rejects(() => openPack({ inFile: truncFile, keyFile, outDir: join(root, 'trunc-out') }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-run pacing helpers and scroll mapper handle x1/x4, keepalive, async waits, and rotation', async () => {
  assert.equal(scaleOffsetMs(4000, 'R2x1'), 4000);
  assert.equal(scaleOffsetMs(4000, 'R2x4'), 1000);
  assert.equal(scaleOffsetMs(4000, 'R3'), 4000);
  assert.equal(ensureScrollKeepaliveEndpoint('/deces/_search?scroll=5m&size=10', '1m'), '/deces/_search?scroll=1m&size=10');

  const mapper = createScrollMapper('1m');
  // Continuation waits for parent request to issue the live scroll ID.
  const waiter = mapper.prepareRequest({
    endpoint: '/_search/scroll',
    scrollIn: 'scroll:1',
    body: JSON.stringify({ scroll_id: 'scroll:1', scroll: '5m' }),
  }, 500);
  setTimeout(() => mapper.recordIssued('scroll:1', 'LIVE_ID_A'), 20);
  const prepared = await waiter;
  assert.equal(prepared.missing, false);
  assert.deepEqual(JSON.parse(prepared.body), { scroll_id: 'LIVE_ID_A', scroll: '1m' });
  assert.equal(mapper.peakContexts(), 1);

  // Rotating scroll id maps scroll:2 -> LIVE_ID_B and tracks peak = 2.
  mapper.recordIssued('scroll:2', 'LIVE_ID_B');
  assert.equal(mapper.peakContexts(), 2);
  const prep2 = await mapper.prepareRequest({
    endpoint: '/_search/scroll',
    scrollIn: 'scroll:2',
    body: JSON.stringify({ scroll_id: 'scroll:2' }),
  }, 200);
  assert.equal(JSON.parse(prep2.body).scroll_id, 'LIVE_ID_B');

  // Orphan token never issued returns missing=true after short timeout.
  const orphan = await mapper.prepareRequest({
    endpoint: '/_search/scroll',
    scrollIn: 'scroll:999',
    body: JSON.stringify({ scroll_id: 'scroll:999' }),
  }, 30);
  assert.equal(orphan.missing, true);
});

test('replay-run executes R1a, R1b (concurrency=3), R2x1, R2x4, R3 against mock server with zero leaked bodies/IDs', async () => {
  const root = await makeTempDir('run-');
  const seen = { bulkInFlight: 0, bulkMaxInFlight: 0, bulkByHeader: 0, scrollIdsSeen: [], deleteScrollCalled: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'DELETE' && req.url === '/_search/scroll') {
        seen.deleteScrollCalled = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ succeeded: true, num_freed: 1 }));
        return;
      }
      if (req.url?.startsWith('/_msearch')) {
        seen.bulkInFlight++;
        if (seen.bulkInFlight > seen.bulkMaxInFlight) seen.bulkMaxInFlight = seen.bulkInFlight;
        const lines = bodyStr.trimEnd().split('\n');
        const count = lines.length / 2;
        setTimeout(() => {
          seen.bulkInFlight--;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            responses: Array.from({ length: count }, (_, i) => ({
              status: 200,
              hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: `doc-${i}`, _score: 1.0, _source: { nom: 'TESTNOM_LEAK' } }] },
            })),
          }));
        }, 30);
        return;
      }
      if (req.url?.startsWith('/deces/_search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          _scroll_id: 'LIVE_SERVER_SCROLL_XYZ',
          hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'id-1', _score: 2.0, _source: { nom: 'TESTNOM_LEAK' } }, { _id: 'id-2', _score: 1.0 }] },
        }));
        return;
      }
      if (req.url === '/_search/scroll') {
        const parsed = JSON.parse(bodyStr);
        seen.scrollIdsSeen.push(parsed.scroll_id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          _scroll_id: 'LIVE_SERVER_SCROLL_XYZ_2',
          hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'id-3', _score: 1.0 }] },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ count: 42 }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const packDir = join(root, 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    const bulk = Array.from({ length: 6 }, (_, i) => ({
      idx: i, batch: i, offsetMs: i * 5, engineMs: 10, inFlight: 2, items: 2, body: msearchBody(2, 'TESTNOM_SECRET'),
    }));
    const interactive = [
      { idx: 0, seq: 1, offsetMs: 0, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search?scroll=5m', status: 200, hits: 2, scrollOut: 'scroll:1', body: JSON.stringify({ query: { match: { lastName: 'TESTNOM_SECRET' } } }) },
      { idx: 1, seq: 2, offsetMs: 40, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/_search/scroll', status: 200, hits: 2, scrollIn: 'scroll:1', scrollOut: 'scroll:2', body: JSON.stringify({ scroll_id: 'scroll:1', scroll: '5m' }) },
      { idx: 2, seq: 3, offsetMs: 80, engineMs: 5, route: 'GET /deces/api/v1/id/:id', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 42, body: '' },
    ];
    await writeFile(join(packDir, 'bulk.ndjson'), bulk.map((b) => JSON.stringify(b)).join('\n') + '\n', { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'), interactive.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 2 } }), { mode: 0o600 });

    // Synthetic cgroup dir.
    const cgDir = join(root, 'cgroup');
    await mkdir(cgDir, { recursive: true });
    await writeFile(join(cgDir, 'cpu.stat'), 'usage_usec 100000\n');
    await writeFile(join(cgDir, 'memory.current'), '52428800\n');
    await writeFile(join(cgDir, 'memory.peak'), '62914560\n');
    await writeFile(join(cgDir, 'memory.stat'), 'anon 31457280\n');
    await writeFile(join(cgDir, 'memory.events'), 'oom_kill 0\n');

    const outFile = join(root, 'es.ndjson');
    const res = await runReplay({
      packDir,
      engine: 'es',
      url: baseUrl,
      outFile,
      workloads: ['R1a', 'R1b', 'R2x1', 'R2x4', 'R3'],
      cgroupDir: cgDir,
    });
    assert.equal(res.ok, true);
    assert.equal(seen.bulkMaxInFlight, 3); // R1b must hit 3 in flight!
    assert.ok(seen.scrollIdsSeen.includes('LIVE_SERVER_SCROLL_XYZ'));
    assert.equal(seen.deleteScrollCalled, true);

    const outText = await readFile(outFile, 'utf8');
    assert.equal(outText.includes('TESTNOM_SECRET'), false);
    assert.equal(outText.includes('TESTNOM_LEAK'), false);
    assert.equal(outText.includes('LIVE_SERVER_SCROLL_XYZ'), false);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-report computes percentiles, parity classes, and gates G1..G5 with value-free outputs', () => {
  assert.equal(percentile([1, 2, 3, 4, 5, 100], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 100], 95), 100);
  const st = latencyStats([10, 20, 30, 40, 50]);
  assert.deepEqual(st, { count: 5, p50: 30, p95: 50, p99: 50, max: 50 });

  assert.equal(classifyPair(
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [1.5, 1.0] },
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [1.5, 1.0] },
  ), 'identical');
  assert.equal(classifyPair(
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [1.0, 1.0] },
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['b', 'a'], topKScores: [1.0, 1.0] },
  ), 'tie_order');
  assert.equal(classifyPair(
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [2.0, 1.0] },
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['b', 'a'], topKScores: [2.0, 1.0] },
  ), 'set_gap');
  assert.equal(classifyPair(
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [1, 1] },
    { stream: 'interactive', status: 200, totalValue: 3, totalRelation: 'eq', topKIds: ['a', 'b'], topKScores: [1, 1] },
  ), 'total_gap');
  assert.equal(classifyPair(
    { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq', topKIds: ['a'], topKScores: [1] },
    { stream: 'interactive', status: 500, totalValue: null, totalRelation: null, topKIds: [], topKScores: [] },
  ), 'status_gap');

  const mkInteractive = (wl, n, latFn, idsFn = (i) => [`d${i}`]) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: latFn(i), totalValue: 1, totalRelation: 'eq',
      topKIds: idsFn(i), topKScores: [1.0], ok: true,
    }));

  const esRecords = [
    ...mkInteractive('R2x1', 60, () => 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 1, bulkRequests: 0, bulkItems: 0, interactiveRequests: 60 },
    { type: 'workload_meta', engine: 'es', workload: 'R1b', wallMs: 10000, cpuUsecDelta: 20_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 0, bulkRequests: 2, bulkItems: 100, interactiveRequests: 0 },
  ];
  const baseRecords = [
    ...mkInteractive('R2x1', 60, () => 60),
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 4_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 1, bulkRequests: 0, bulkItems: 0, interactiveRequests: 60 },
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R1b', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 0, bulkRequests: 2, bulkItems: 100, interactiveRequests: 0 },
  ];
  const candPass = [
    ...mkInteractive('R2x1', 60, () => 50),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 3800, cpuUsecDelta: 4_100_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 1, bulkRequests: 0, bulkItems: 0, interactiveRequests: 60 },
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R1b', wallMs: 4500, cpuUsecDelta: 8_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 0, bulkRequests: 2, bulkItems: 100, interactiveRequests: 0 },
  ];

  const passReport = buildReport({ esRecords, baselineRecords: baseRecords, candidateRecords: candPass });
  assert.equal(passReport.gates.G1.status, 'pass'); // 12.5 / 5 = 2.5x >= 2.0x
  assert.equal(passReport.gates.G2.status, 'pass');
  assert.equal(passReport.gates.G3.status, 'pass');
  assert.equal(passReport.gates.G4.status, 'pass');
  assert.equal(passReport.gates.G5.status, 'pass');

  const md = renderMarkdown(passReport);
  assert.match(md, /# Run M Replay Summary/);
  assert.match(md, /G1.*PASS/);
  assert.match(md, /Prod ES Reference Context/);
  assert.equal(JSON.stringify(passReport).includes('topKIds'), false);

  // Failing scenario across all 5 gates.
  const candFail = [
    ...mkInteractive('R2x1', 60, () => 120, (i) => [`other${i}`]),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 5_000_000, rssPeakBytes: 100, rssFinalBytes: 120, oomKillDelta: 1, dmesgOomDelta: 0, restarts: 1, scrollContextsPeak: 1, bulkRequests: 0, bulkItems: 0, interactiveRequests: 60 },
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R1b', wallMs: 10000, cpuUsecDelta: 15_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, scrollContextsPeak: 0, bulkRequests: 2, bulkItems: 100, interactiveRequests: 0 },
  ];
  const failReport = buildReport({ esRecords, baselineRecords: baseRecords, candidateRecords: candFail });
  assert.equal(failReport.gates.G1.status, 'fail');
  assert.equal(failReport.gates.G2.status, 'fail');
  assert.equal(failReport.gates.G3.status, 'fail');
  assert.equal(failReport.gates.G4.status, 'fail');
  assert.equal(failReport.gates.G5.status, 'fail');

  // Skipped G5 when baseline omitted.
  const noBaseReport = buildReport({ esRecords, candidateRecords: candPass });
  assert.equal(noBaseReport.gates.G5.status, 'skipped');
});
