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

import { prepareReplay, parseJsonSafe as prepareParseJson } from './replay-prepare.mjs';
import {
  assertNoForbiddenFields,
  buildReport,
  classifyPair,
  latencyStats,
  parseJsonSafe as reportParseJson,
  percentile,
  renderMarkdown,
} from './replay-report.mjs';
import {
  computeTopKHashes,
  createScrollMapper,
  ensureScrollKeepaliveEndpoint,
  parseJsonSafe as runParseJson,
  runReplay,
  scaleOffsetMs,
} from './replay-run.mjs';
import { openPack, parseJsonSafe as sealParseJson, sealPack } from './replay-seal.mjs';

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
  const otherJobSha = sha256('synthetic-other-job-999');
  const series1 = 'series-synth-1';
  const series2 = 'series-synth-2';
  const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
  const iso = (offset) => new Date(baseMs + offset).toISOString();
  const cDigest = (s, id) => sha256(`${s}\0${id}`);

  const scroll1 = 'SYNTH_SCROLL_SECRET_1';
  const scroll1Rotated = 'SYNTH_SCROLL_SECRET_1B';
  const orphanScroll = 'SYNTH_ORPHAN_SECRET_9';

  const win1Records = [
    // Prior stats snapshot strictly before selected job start (1000ms): has 1 earlier bulk failure
    // so we prove delta scoping ignores losses that happened before the selected job.
    {
      v: 2, type: 'stats', series: series1, recordSeq: 1, at: iso(500), elapsedMs: 500,
      eligible: 1, sampled: 1, busySkips: 0, oversizeDrops: 0, engineFailures: 1,
      representationFailures: 0, writesOk: 0, writeErrors: 0, lostMarkers: 0,
      search: {
        eligible: 10, sampled: 10, busySkips: 2, oversizeDrops: 0, engineFailures: 0,
        representationFailures: 0, writesOk: 8, writeErrors: 0, scrollOverlap: 0, scrollInFlight: 1,
      },
    },
    // Unrelated job batch (must be ignored when selecting jobSha)
    {
      v: 2, type: 'capture', series: series1, recordSeq: 2, at: iso(900),
      jobId: otherJobSha, batch: 0, items: 3, attempt: 1, transportRetries: 0, engineMs: 100,
      body: msearchBody(3, 'OTHER_JOB_IGNORE'),
    },
    {
      v: 2, type: 'jobEnd', series: series1, recordSeq: 3, at: iso(950),
      jobId: otherJobSha, rows: 3, singleAttempt: true,
    },
    // Deliberately write batch 2 BEFORE batch 0 and batch 1 to test sorting!
    // Batch 2: [2000, 2200]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 4, at: iso(2200),
      jobId: jobSha, batch: 2, items: 2, attempt: 1, transportRetries: 0, engineMs: 200,
      body: msearchBody(2, 'TESTNOM_C'),
    },
    // Batch 0: [1000, 1400]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 5, at: iso(1400),
      jobId: jobSha, batch: 0, items: 2, attempt: 1, transportRetries: 0, engineMs: 400,
      body: msearchBody(2, 'TESTNOM_A'),
    },
    // Batch 1 overlaps batch 0: [1200, 1600] -> observed inFlight = 2!
    {
      v: 2, type: 'capture', series: series1, recordSeq: 6, at: iso(1600),
      jobId: jobSha, batch: 1, items: 2, attempt: 1, transportRetries: 0, engineMs: 400,
      body: msearchBody(2, 'TESTNOM_B'),
    },
    // Batch 3: [2300, 2500]
    {
      v: 2, type: 'capture', series: series1, recordSeq: 7, at: iso(2500),
      jobId: jobSha, batch: 3, items: 1, attempt: 1, transportRetries: 0, engineMs: 200,
      body: msearchBody(1, 'TESTNOM_D'),
    },
    // Interactive 1: initial scroll search at start=800, end=850
    {
      v: 2, type: 'search', series: series1, recordSeq: 8, seq: 1, at: iso(850),
      engine: 'es', engineMs: 50, route: 'POST /deces/api/v1/search', method: 'POST',
      endpoint: '/deces/_search?scroll=1m', status: 200, hits: 12,
      cursorOut: cDigest(series1, scroll1),
      body: JSON.stringify({ query: { match: { lastName: 'TESTNOM' } }, size: 5 }),
    },
    // Interactive 2: scroll continuation using scroll1 -> returns scroll1Rotated
    {
      v: 2, type: 'search', series: series1, recordSeq: 9, seq: 2, at: iso(1050),
      engine: 'es', engineMs: 30, route: 'POST /deces/api/v1/search', method: 'POST',
      endpoint: '/_search/scroll', status: 200, hits: 12,
      cursorIn: cDigest(series1, scroll1),
      cursorOut: cDigest(series1, scroll1Rotated),
      body: JSON.stringify({ scroll_id: scroll1, scroll: '1m' }),
    },
    // Interactive 3: normal search with synthetic identity
    {
      v: 2, type: 'search', series: series1, recordSeq: 10, seq: 3, at: iso(1800),
      engine: 'es', engineMs: 20, route: 'GET /deces/api/v1/id/:id', method: 'GET',
      endpoint: '/deces/_count', status: 200, hits: 42,
      body: '',
    },
    // Closing stats snapshot: bulk engineFailures stayed at 1 (delta=0 for selected job!),
    // interactive drops grew to busySkips=3, oversizeDrops=1.
    {
      v: 2, type: 'stats', series: series1, recordSeq: 11, at: iso(3000), elapsedMs: 3000,
      eligible: 5, sampled: 5, busySkips: 0, oversizeDrops: 0, engineFailures: 1,
      representationFailures: 0, writesOk: 4, writeErrors: 0, lostMarkers: 0,
      search: {
        eligible: 14, sampled: 14, busySkips: 3, oversizeDrops: 1, engineFailures: 2,
        representationFailures: 0, writesOk: 10, writeErrors: 0, scrollOverlap: 1, scrollInFlight: 2,
      },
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

    // M5 capture stats: value-free counts carried, prior bulk failure ignored for selected job.
    assert.equal(meta.captureStats.statsRecords, 2);
    assert.equal(meta.captureStats.bulk.engineFailures, 1);
    assert.equal(meta.captureStats.selectedJobBulkLosses.lossesTotal, 0);
    assert.equal(meta.captureStats.search.busySkips, 3);
    assert.equal(meta.captureStats.search.oversizeDrops, 1);
    assert.equal(meta.captureStats.search.engineFailures, 2);
    assert.equal(meta.captureStats.search.dropsTotal, 4);
    assert.equal(meta.captureStats.search.scrollOverlap, 1);
    assert.equal(meta.captureStats.search.scrollInFlightMax, 2);

    // Unrelated job batches must not appear in bulk.ndjson.
    const bulkRawText = await readFile(join(packDir, 'bulk.ndjson'), 'utf8');
    assert.equal(bulkRawText.includes('OTHER_JOB_IGNORE'), false);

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

test('replay-prepare M5 refuses when bulk losses occurred for selected job', async () => {
  const root = await makeTempDir('prep-loss-');
  try {
    const jobSha = sha256('lossy-job');
    const series = 'series-loss';
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
    const iso = (o) => new Date(baseMs + o).toISOString();
    const win = await writeSyntheticWindow(root, 'window-LOSSYJOB0001', {
      series,
      since: iso(0),
      until: iso(60_000),
      records: [
        {
          v: 2, type: 'stats', series, recordSeq: 1, at: iso(50), elapsedMs: 50,
          eligible: 0, sampled: 0, busySkips: 0, oversizeDrops: 0, engineFailures: 0,
          representationFailures: 0, writesOk: 0, writeErrors: 0, lostMarkers: 0,
        },
        {
          v: 2, type: 'capture', series, recordSeq: 2, at: iso(200),
          jobId: jobSha, batch: 0, items: 2, attempt: 1, transportRetries: 0, engineMs: 100,
          body: msearchBody(2),
        },
        {
          v: 2, type: 'stats', series, recordSeq: 3, at: iso(300), elapsedMs: 300,
          eligible: 2, sampled: 2, busySkips: 1, oversizeDrops: 0, engineFailures: 1,
          representationFailures: 0, writesOk: 1, writeErrors: 0, lostMarkers: 0,
        },
      ],
    });
    await assert.rejects(
      () => prepareReplay({ windows: [win], jobSha256: jobSha, outDir: join(root, 'out') }),
      /capture losses.*busySkips=1.*engineFailures=1/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-seal rejects tampered meta.json sha256 even when GCM tag is valid', async () => {
  const root = await makeTempDir('seal-meta-');
  try {
    const { jobSha, win1, win2 } = await buildTwoWindowFixture(root);
    const packDir = join(root, 'pack');
    await prepareReplay({ windows: [win1, win2], jobSha256: jobSha, outDir: packDir });

    const metaPath = join(packDir, 'meta.json');
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    meta.files['bulk.ndjson'].sha256 = '0'.repeat(64);
    await writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });

    const sealedFile = join(root, 'tampered-meta.sealed');
    const keyFile = join(root, 'pack.key');
    await sealPack({ packDir, outFile: sealedFile, keyOutFile: keyFile });

    const openedDir = join(root, 'opened');
    await assert.rejects(
      () => openPack({ inFile: sealedFile, keyFile, outDir: openedDir }),
      /Integrity mismatch for bulk\.ndjson/,
    );
    await assert.rejects(() => stat(join(openedDir, 'bulk.ndjson')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replay-run pacing verifies R2x1 vs R2x4 elapsed time, L2 inflight guard, and L3 excludes scroll cleanup', async () => {
  const root = await makeTempDir('run-l23-');
  const seen = { deleteCalledAt: 0, maxBulkInFlight: 0, curBulkInFlight: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'DELETE' && req.url === '/_search/scroll') {
        seen.deleteCalledAt = Date.now();
        // Deliberately delay cleanup by 200ms to prove L3 wallMs excludes cleanup.
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ succeeded: true, num_freed: 1 }));
        }, 200);
        return;
      }
      if (req.url?.startsWith('/_msearch')) {
        seen.curBulkInFlight++;
        if (seen.curBulkInFlight > seen.maxBulkInFlight) seen.maxBulkInFlight = seen.curBulkInFlight;
        const lines = Buffer.concat(chunks).toString('utf8').trimEnd().split('\n');
        const count = lines.length / 2;
        setTimeout(() => {
          seen.curBulkInFlight--;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            responses: Array.from({ length: count }, () => ({
              status: 200,
              hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: 'd1', _score: 1.0 }] },
            })),
          }));
        }, 20);
        return;
      }
      if (req.url?.startsWith('/deces/_search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ _scroll_id: 'LIVE_SCROLL_CLEANUP', hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: 'd1', _score: 1.0 }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ count: 1 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const packDir = join(root, 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    // Multiple bulk batches to observe actual R1a concurrency for value 1 vs 2.
    const bulk = Array.from({ length: 4 }, (_, i) => ({
      idx: i, batch: i, offsetMs: i * 2, engineMs: 10, inFlight: 1, items: 1, body: msearchBody(1),
    }));
    const interactive = [
      { idx: 0, seq: 1, offsetMs: 0, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search?scroll=1m', status: 200, hits: 1, scrollOut: 'scroll:1', body: '{}' },
      { idx: 1, seq: 2, offsetMs: 160, engineMs: 5, route: 'GET /deces/api/v1/id/:id', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 1, body: '' },
    ];
    await writeFile(join(packDir, 'bulk.ndjson'), bulk.map((b) => JSON.stringify(b)).join('\n') + '\n', { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'), interactive.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });

    // Missing, <1, >3, and non-integer observedMaxInFlight are rejected.
    for (const badMeta of [
      {},
      { bulk: {} },
      { bulk: { observedMaxInFlight: null } },
      { bulk: { observedMaxInFlight: 0 } },
      { bulk: { observedMaxInFlight: -1 } },
      { bulk: { observedMaxInFlight: 4 } },
      { bulk: { observedMaxInFlight: 1.5 } },
      { bulk: { observedMaxInFlight: 'TESTNOM_BAD' } },
    ]) {
      await writeFile(join(packDir, 'meta.json'), JSON.stringify(badMeta), { mode: 0o600 });
      await assert.rejects(
        () => runReplay({ packDir, engine: 'es', url: baseUrl, outFile: join(root, 'out-bad.ndjson'), workloads: ['R1a'] }),
        (err) => {
          assert.match(err.message, /observedMaxInFlight/);
          assert.equal(err.message.includes('TESTNOM_BAD'), false);
          return true;
        },
      );
    }

    // observedMaxInFlight=1 is valid directly (no override flag needed) and limits R1a concurrency to 1.
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 1 } }), { mode: 0o600 });
    seen.maxBulkInFlight = 0;
    const res1 = await runReplay({
      packDir, engine: 'es', url: baseUrl, outFile: join(root, 'out-if1.ndjson'),
      workloads: ['R1a', 'R2x1', 'R2x4'],
    });
    assert.equal(seen.maxBulkInFlight, 1, 'R1a must respect observedMaxInFlight=1');
    assert.equal(res1.workloads.find((w) => w.workload === 'R1a').observedMaxInFlight, 1);

    const r2x1 = res1.workloads.find((w) => w.workload === 'R2x1');
    const r2x4 = res1.workloads.find((w) => w.workload === 'R2x4');
    // R2x1 spans ~160ms; R2x4 spans ~40ms. Both must NOT include the 200ms DELETE cleanup delay (L3)!
    assert.ok(r2x1.wallMs >= 130 && r2x1.wallMs < 300, `Expected R2x1 wallMs ~160ms (excluding 200ms cleanup), got ${r2x1.wallMs}`);
    assert.ok(r2x4.wallMs >= 25 && r2x4.wallMs < 130, `Expected R2x4 wallMs ~40ms (excluding 200ms cleanup), got ${r2x4.wallMs}`);
    assert.ok(seen.deleteCalledAt > 0);

    // observedMaxInFlight=2 is valid directly and allows R1a concurrency of 2.
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 2 } }), { mode: 0o600 });
    seen.maxBulkInFlight = 0;
    const res2 = await runReplay({
      packDir, engine: 'es', url: baseUrl, outFile: join(root, 'out-if2.ndjson'),
      workloads: ['R1a'],
    });
    assert.equal(seen.maxBulkInFlight, 2, 'R1a must respect observedMaxInFlight=2');
    assert.equal(res2.workloads.find((w) => w.workload === 'R1a').observedMaxInFlight, 2);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('M1/M3/M4/M5/L1/L4 report gates, error rates, bulk tie-order label, interactive drops, and sanitized JSON parsing', async () => {
  // M4: malformed JSON error messages never include input preview across all 4 modules.
  const secretInput = '{"lastName":"TESTNOM_PII_SENTINEL"';
  for (const [name, fn] of [
    ['prepare', prepareParseJson],
    ['seal', sealParseJson],
    ['run', runParseJson],
    ['report', reportParseJson],
  ]) {
    assert.throws(
      () => fn(secretInput, `${name}-fixture`),
      (err) => {
        assert.match(err.message, /Invalid JSON/);
        assert.equal(err.message.includes('TESTNOM_PII_SENTINEL'), false, `${name} leaked input in error`);
        return true;
      },
    );
  }

  // M1: dmesgOomDelta alone does NOT fail G4; oomCount uses cgroup oomKillDelta only.
  const mkReq = (wl, n, lat, ok = true, err = null) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: ok ? 200 : 500, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKIds: [`d${i}`], topKScores: [1.0], ok, error: err,
    }));

  const es60 = [
    ...mkReq('R2x1', 60, 100, true, null),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const candDmesgOnly = [
    ...mkReq('R2x1', 60, 50, true, null),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 4_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 3, restarts: 0 },
  ];
  const rM1 = buildReport({
    esRecords: es60,
    candidateRecords: candDmesgOnly,
    meta: {
      windows: 1,
      jobSha256: sha256('j'),
      bulk: { batches: 1, rows: 1 },
      interactive: { requests: 60, durationSpanMs: 1000, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
      windowSpanMs: 1000,
      captureStats: {
        statsRecords: 2,
        series: 1,
        bulk: { busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0, writeErrors: 0, lostMarkers: 0, lossesTotal: 0 },
        selectedJobBulkLosses: { busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0, writeErrors: 0, lostMarkers: 0, lossesTotal: 0 },
        search: { busySkips: 5, oversizeDrops: 2, engineFailures: 1, representationFailures: 0, writeErrors: 0, scrollOverlap: 0, scrollInFlightMax: 1, dropsTotal: 7 },
      },
    },
  });
  assert.equal(rM1.gates.G4.status, 'pass');
  assert.equal(rM1.engines['surch-candidate'].R2x1.oomCount, 0);
  assert.equal(rM1.engines['surch-candidate'].R2x1.dmesgOomDelta, 3);
  const mdM1 = renderMarkdown(rM1);
  // L1 label + M5 interactive drops + M1 informational dmesg column
  assert.match(mdM1, /tie-order aware \(multiset hash\)/);
  assert.match(mdM1, /Interactive drops: total=7/);
  assert.match(mdM1, /dmesg OOM \(info\)/);

  // M3/R2-1: candidate n < 50 with ES n >= 50 -> G2 fails with insufficient_candidate_count.
  const candTooFew = [
    ...mkReq('R2x1', 20, 10, true, null),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 1000, cpuUsecDelta: 1_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rM3Count = buildReport({ esRecords: es60, candidateRecords: candTooFew });
  assert.equal(rM3Count.gates.G2.status, 'fail');
  assert.equal(rM3Count.gates.G2.checked, 1);
  assert.equal(rM3Count.gates.G2.failures[0].esCount, 60);
  assert.equal(rM3Count.gates.G2.failures[0].candidateCount, 20);
  assert.ok(rM3Count.gates.G2.failures[0].reasons.includes('insufficient_candidate_count'));

  // M3: candidate faster p95 (50 vs 100) but higher error/timeout rate -> G2 fails!
  const candErrors = [
    ...mkReq('R2x1', 55, 50, true, null),
    ...mkReq('R2x1', 5, 50, false, 'timeout').map((r, i) => ({ ...r, idx: 55 + i })),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 4_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rM3Err = buildReport({ esRecords: es60, candidateRecords: candErrors });
  assert.equal(rM3Err.gates.G2.status, 'fail');
  assert.ok(rM3Err.gates.G2.failures[0].reasons.includes('error_rate_regression'));
  assert.ok(rM3Err.gates.G2.failures[0].reasons.includes('timeout_rate_regression'));
  assert.match(renderMarkdown(rM3Err), /8\.33%/); // 5/60 = 8.33%

  // L4: assertNoForbiddenFields rejects querystrings in endpoint/route/values.
  assert.throws(() => assertNoForbiddenFields({ endpoint: '/deces/_search?q=TESTNOM' }), /endpoint/);
  assert.throws(() => assertNoForbiddenFields({ route: 'GET /secret/route' }), /route/);
  assert.throws(() => assertNoForbiddenFields({ note: 'leaked ?lastName=TESTNOM' }), /querystring/);
  assert.doesNotThrow(() => assertNoForbiddenFields(rM1));
});

test('R2-1 G2 fails with insufficient_candidate_count when ES has n >= 50 and candidate is missing or < 50', () => {
  const mkReq = (wl, route, n, lat) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route, endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKIds: [`d${i}`], topKScores: [1.0], ok: true, error: null,
    }));

  const es60 = [
    ...mkReq('R2x1', 'POST /deces/api/v1/search', 60, 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];

  // Missing route on candidate -> fail with candidateCount=0.
  const candMissing = [
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 1000, cpuUsecDelta: 1_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rMissing = buildReport({ esRecords: es60, candidateRecords: candMissing });
  assert.equal(rMissing.gates.G2.status, 'fail');
  assert.equal(rMissing.gates.G2.checked, 1);
  assert.equal(rMissing.gates.G2.failures[0].esCount, 60);
  assert.equal(rMissing.gates.G2.failures[0].candidateCount, 0);
  assert.deepEqual(rMissing.gates.G2.failures[0].reasons, ['insufficient_candidate_count']);
  assert.match(renderMarkdown(rMissing), /insufficient_candidate_count/);

  // Candidate below 50 on R3 -> fail with insufficient_candidate_count.
  const esR3 = [
    ...mkReq('R3', 'POST /deces/api/v1/search', 55, 80),
    { type: 'workload_meta', engine: 'es', workload: 'R3', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const candR3Low = [
    ...mkReq('R3', 'POST /deces/api/v1/search', 15, 20),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R3', wallMs: 1000, cpuUsecDelta: 1_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rLow = buildReport({ esRecords: esR3, candidateRecords: candR3Low });
  assert.equal(rLow.gates.G2.status, 'fail');
  assert.equal(rLow.gates.G2.failures[0].workload, 'R3');
  assert.equal(rLow.gates.G2.failures[0].candidateCount, 15);
  assert.deepEqual(rLow.gates.G2.failures[0].reasons, ['insufficient_candidate_count']);

  // ES itself below 50 -> still inconclusive.
  const esSmall = [
    ...mkReq('R2x1', 'POST /deces/api/v1/search', 20, 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 1000, cpuUsecDelta: 1_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rInconc = buildReport({ esRecords: esSmall, candidateRecords: candMissing });
  assert.equal(rInconc.gates.G2.status, 'inconclusive');
});

test('R2-2 bulk parity is tie-order aware via (id, score) multiset hashes end-to-end and keeps outputs hash-only', async () => {
  // Unit checks on computeTopKHashes.
  const h1 = computeTopKHashes({ hits: [{ _id: 'a', _score: 1.0 }, { _id: 'b', _score: 1.0 }] }, 20);
  const h2 = computeTopKHashes({ hits: [{ _id: 'b', _score: 1.0 }, { _id: 'a', _score: 1.0 }] }, 20);
  assert.notEqual(h1.orderedHash, h2.orderedHash);
  assert.equal(h1.multisetHash, h2.multisetHash);
  assert.match(h1.orderedHash, /^[0-9a-f]{64}$/);
  assert.match(h1.multisetHash, /^[0-9a-f]{64}$/);

  // Null scores reordered -> same multiset hash.
  const hn1 = computeTopKHashes({ hits: [{ _id: 'a', _score: null }, { _id: 'b', _score: null }] }, 20);
  const hn2 = computeTopKHashes({ hits: [{ _id: 'b', _score: null }, { _id: 'a', _score: null }] }, 20);
  assert.notEqual(hn1.orderedHash, hn2.orderedHash);
  assert.equal(hn1.multisetHash, hn2.multisetHash);

  // -0 vs 0 score normalized identically.
  const hz1 = computeTopKHashes({ hits: [{ _id: 'a', _score: -0 }] }, 20);
  const hz2 = computeTopKHashes({ hits: [{ _id: 'a', _score: 0 }] }, 20);
  assert.equal(hz1.multisetHash, hz2.multisetHash);

  // Different scores swapped -> different multiset hash.
  const hs1 = computeTopKHashes({ hits: [{ _id: 'a', _score: 2.0 }, { _id: 'b', _score: 1.0 }] }, 20);
  const hs2 = computeTopKHashes({ hits: [{ _id: 'b', _score: 2.0 }, { _id: 'a', _score: 1.0 }] }, 20);
  assert.notEqual(hs1.multisetHash, hs2.multisetHash);

  // Score diff > SCORE_EPS (1e-8 > 1e-9) -> different multiset hash.
  const he1 = computeTopKHashes({ hits: [{ _id: 'a', _score: 1.0 }, { _id: 'b', _score: 1.0 }] }, 20);
  const he2 = computeTopKHashes({ hits: [{ _id: 'a', _score: 1.0 + 1e-8 }, { _id: 'b', _score: 1.0 }] }, 20);
  assert.notEqual(he1.multisetHash, he2.multisetHash);

  // Multiset preserves multiplicity.
  const hm1 = computeTopKHashes({ hits: [{ _id: 'a', _score: 1.0 }, { _id: 'a', _score: 1.0 }, { _id: 'b', _score: 1.0 }] }, 20);
  const hm2 = computeTopKHashes({ hits: [{ _id: 'a', _score: 1.0 }, { _id: 'b', _score: 1.0 }, { _id: 'b', _score: 1.0 }] }, 20);
  assert.notEqual(hm1.multisetHash, hm2.multisetHash);

  // Direct classifyPair checks on bulk records.
  const mkBulk = (st, tot, ord, multi) => ({
    stream: 'bulk', status: 200,
    itemStatuses: st, itemTotals: tot,
    itemTopKHashes: ord, itemTopKMultisetHashes: multi,
  });
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], [h1.multisetHash]),
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], [h1.multisetHash]),
  ), 'identical');
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], [h1.multisetHash]),
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h2.orderedHash], [h2.multisetHash]),
  ), 'tie_order');
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [hs1.orderedHash], [hs1.multisetHash]),
    mkBulk([200], [{ value: 2, relation: 'eq' }], [hs2.orderedHash], [hs2.multisetHash]),
  ), 'set_gap');
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], undefined),
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h2.orderedHash], undefined),
  ), 'set_gap');
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], [h1.multisetHash]),
    mkBulk([200], [{ value: 3, relation: 'eq' }], [h2.orderedHash], [h2.multisetHash]),
  ), 'total_gap');
  assert.equal(classifyPair(
    mkBulk([200], [{ value: 2, relation: 'eq' }], [h1.orderedHash], [h1.multisetHash]),
    mkBulk([500], [{ value: 2, relation: 'eq' }], [h2.orderedHash], [h2.multisetHash]),
  ), 'status_gap');
  // Multi-item batch: tie_order + set_gap -> set_gap.
  assert.equal(classifyPair(
    mkBulk([200, 200], [{ value: 2, relation: 'eq' }, { value: 2, relation: 'eq' }], [h1.orderedHash, hs1.orderedHash], [h1.multisetHash, hs1.multisetHash]),
    mkBulk([200, 200], [{ value: 2, relation: 'eq' }, { value: 2, relation: 'eq' }], [h2.orderedHash, hs2.orderedHash], [h2.multisetHash, hs2.multisetHash]),
  ), 'set_gap');

  // End-to-end replay-run -> replay-report with mock ES and candidate servers.
  const root = await makeTempDir('r2-2-');
  const startMock = (responsesFn) => new Promise((resolveFn) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ responses: responsesFn() }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolveFn(srv));
  });

  const esSrv = await startMock(() => [
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_ALPHA', _score: 1.5 }, { _id: 'TESTID_BETA', _score: 1.5 }] } },
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_GAMMA', _score: 2.0 }, { _id: 'TESTID_DELTA', _score: 1.0 }] } },
  ]);
  const candTieSrv = await startMock(() => [
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_BETA', _score: 1.5 }, { _id: 'TESTID_ALPHA', _score: 1.5 }] } },
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_GAMMA', _score: 2.0 }, { _id: 'TESTID_DELTA', _score: 1.0 }] } },
  ]);
  const candScoreGapSrv = await startMock(() => [
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_BETA', _score: 1.5 }, { _id: 'TESTID_ALPHA', _score: 1.5 }] } },
    { status: 200, hits: { total: { value: 2, relation: 'eq' }, hits: [{ _id: 'TESTID_DELTA', _score: 2.0 }, { _id: 'TESTID_GAMMA', _score: 1.0 }] } },
  ]);

  try {
    const packDir = join(root, 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    await writeFile(join(packDir, 'bulk.ndjson'), JSON.stringify({ idx: 0, batch: 0, offsetMs: 0, engineMs: 5, inFlight: 1, items: 2, body: msearchBody(2) }) + '\n', { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'), '', { mode: 0o600 });
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 2 } }), { mode: 0o600 });

    const esOut = join(root, 'es.ndjson');
    const tieOut = join(root, 'tie.ndjson');
    const gapOut = join(root, 'gap.ndjson');
    await runReplay({ packDir, engine: 'es', url: `http://127.0.0.1:${esSrv.address().port}`, outFile: esOut, workloads: ['R1a'] });
    await runReplay({ packDir, engine: 'surch-candidate', url: `http://127.0.0.1:${candTieSrv.address().port}`, outFile: tieOut, workloads: ['R1a'] });
    await runReplay({ packDir, engine: 'surch-candidate', url: `http://127.0.0.1:${candScoreGapSrv.address().port}`, outFile: gapOut, workloads: ['R1a'] });

    // Privacy: zero raw IDs or scores in replay-run outputs; hashes only.
    for (const f of [esOut, tieOut, gapOut]) {
      const text = await readFile(f, 'utf8');
      for (const secret of ['TESTID_ALPHA', 'TESTID_BETA', 'TESTID_GAMMA', 'TESTID_DELTA']) {
        assert.equal(text.includes(secret), false);
      }
      const reqRec = text.trimEnd().split('\n').map((l) => JSON.parse(l)).find((r) => r.type === 'req');
      assert.equal(reqRec.itemTopKHashes.length, 2);
      assert.equal(reqRec.itemTopKMultisetHashes.length, 2);
      for (const hx of [...reqRec.itemTopKHashes, ...reqRec.itemTopKMultisetHashes]) {
        assert.match(hx, /^[0-9a-f]{64}$/);
      }
    }

    const load = async (f) => (await readFile(f, 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));
    const esRecs = await load(esOut);
    const tieRecs = await load(tieOut);
    const gapRecs = await load(gapOut);

    const tieReport = buildReport({ esRecords: esRecs, candidateRecords: tieRecs });
    assert.equal(tieReport.parity.candidateVsEs.byStream.bulk.tie_order, 1);
    assert.equal(tieReport.parity.candidateVsEs.byStream.bulk.set_gap, 0);
    assert.equal(tieReport.gates.G3.status, 'pass');
    assert.equal(tieReport.gates.G3.tieOrder, 1);
    assert.equal(tieReport.gates.G3.setGap, 0);

    const gapReport = buildReport({ esRecords: esRecs, candidateRecords: gapRecs });
    assert.equal(gapReport.parity.candidateVsEs.byStream.bulk.set_gap, 1);
    assert.equal(gapReport.gates.G3.status, 'fail');
    assert.equal(gapReport.gates.G3.setGap, 1);
  } finally {
    esSrv.close();
    candTieSrv.close();
    candScoreGapSrv.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('R2-3 assertNoForbiddenFields rejects querystrings in object keys without echoing the key', () => {
  assert.throws(
    () => assertNoForbiddenFields({ engines: { es: { R2x1: { routes: { 'POST /deces/api/v1/search | POST /deces/_search?scroll=1m&q=TESTNOM': {} } } } } }),
    (err) => {
      assert.match(err.message, /querystring.*key/i);
      assert.equal(err.message.includes('TESTNOM'), false);
      return true;
    },
  );
  assert.throws(
    () => assertNoForbiddenFields({ 'foo?lastName=TESTNOM': 1 }),
    (err) => {
      assert.match(err.message, /querystring.*key/i);
      assert.equal(err.message.includes('TESTNOM'), false);
      return true;
    },
  );
  assert.throws(
    () => assertNoForbiddenFields({ '/deces/_search?': {} }),
    /querystring.*key/i,
  );
  assert.doesNotThrow(() => assertNoForbiddenFields({ routes: { 'POST /deces/api/v1/search | POST /deces/_search': { count: 1 } } }));
});

test('R2-4 G5 fails with insufficient_candidate_count when baseline has n >= 50 and candidate is missing or < 50', () => {
  const mkReq = (wl, n, lat) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKIds: [`d${i}`], topKScores: [1.0], ok: true, error: null,
    }));

  const esRecords = [
    ...mkReq('R2x1', 60, 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const baseRecords = [
    ...mkReq('R2x1', 60, 80),
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 5_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];

  // Candidate has faster p95 (20ms vs 80ms) but only 20 requests (< 50) -> G5 must fail.
  const candLow = [
    ...mkReq('R2x1', 20, 20),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 2000, cpuUsecDelta: 2_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rLow = buildReport({ esRecords, baselineRecords: baseRecords, candidateRecords: candLow });
  assert.equal(rLow.gates.G5.status, 'fail');
  assert.equal(rLow.gates.G5.p95Regressions.length, 1);
  assert.equal(rLow.gates.G5.p95Regressions[0].reason, 'insufficient_candidate_count');
  assert.equal(rLow.gates.G5.p95Regressions[0].baselineCount, 60);
  assert.equal(rLow.gates.G5.p95Regressions[0].candidateCount, 20);

  // Candidate missing route completely -> G5 must fail with candidateCount=0.
  const candMissing = [
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 2000, cpuUsecDelta: 2_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rMissing = buildReport({ esRecords, baselineRecords: baseRecords, candidateRecords: candMissing });
  assert.equal(rMissing.gates.G5.status, 'fail');
  assert.equal(rMissing.gates.G5.p95Regressions[0].reason, 'insufficient_candidate_count');
  assert.equal(rMissing.gates.G5.p95Regressions[0].candidateCount, 0);

  // Baseline itself < 50 -> skipped (no G5 p95 regression).
  const baseSmall = [
    ...mkReq('R2x1', 20, 80),
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 5_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const rSmall = buildReport({ esRecords, baselineRecords: baseSmall, candidateRecords: candMissing });
  assert.equal(rSmall.gates.G5.status, 'pass');
  assert.equal(rSmall.gates.G5.p95Regressions.length, 0);
});

test('R3-1 G5 records missing_candidate_workload for CPU and p95 when candidate omits a baseline workload', () => {
  const mkReq = (wl, n, lat) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKIds: [`d${i}`], topKScores: [1.0], ok: true, error: null,
    }));

  const esRecords = [
    ...mkReq('R2x1', 60, 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
    { type: 'workload_meta', engine: 'es', workload: 'R1b', wallMs: 10000, cpuUsecDelta: 20_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, bulkRequests: 2, bulkItems: 100 },
  ];
  const baseRecords = [
    ...mkReq('R2x1', 60, 80),
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 5_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
    { type: 'workload_meta', engine: 'surch-baseline', workload: 'R1b', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, bulkRequests: 2, bulkItems: 100 },
  ];
  // Candidate completely omits R2x1 (only ran R1b).
  const candNoR2x1 = [
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R1b', wallMs: 4000, cpuUsecDelta: 8_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, bulkRequests: 2, bulkItems: 100 },
  ];

  const report = buildReport({ esRecords, baselineRecords: baseRecords, candidateRecords: candNoR2x1 });
  assert.doesNotThrow(() => assertNoForbiddenFields(report));
  assert.equal(report.gates.G5.status, 'fail');
  assert.equal(report.gates.G5.cpuRegressions.length, 1);
  assert.equal(report.gates.G5.cpuRegressions[0].workload, 'R2x1');
  assert.equal(report.gates.G5.cpuRegressions[0].baselineCpuS, 5);
  assert.equal(report.gates.G5.cpuRegressions[0].candidateCpuS, null);
  assert.equal(report.gates.G5.cpuRegressions[0].deltaPct, null);
  assert.equal(report.gates.G5.cpuRegressions[0].reason, 'missing_candidate_workload');

  assert.equal(report.gates.G5.p95Regressions.length, 1);
  assert.equal(report.gates.G5.p95Regressions[0].workload, 'R2x1');
  assert.equal(report.gates.G5.p95Regressions[0].route, null);
  assert.equal(report.gates.G5.p95Regressions[0].candidateCount, 0);
  assert.equal(report.gates.G5.p95Regressions[0].deltaPct, null);
  assert.equal(report.gates.G5.p95Regressions[0].reason, 'missing_candidate_workload');
});

test('G1 in summary.json and summary.md states R1a in-flight value (1 or 2) from pack meta and R1b value (3)', () => {
  const esRecords = [
    { type: 'workload_meta', engine: 'es', workload: 'R1b', wallMs: 10000, cpuUsecDelta: 20_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, bulkRequests: 2, bulkItems: 100 },
  ];
  const candRecords = [
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R1b', wallMs: 4000, cpuUsecDelta: 8_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0, bulkRequests: 2, bulkItems: 100 },
  ];

  for (const val of [1, 2]) {
    const report = buildReport({
      esRecords,
      candidateRecords: candRecords,
      meta: {
        windows: 1,
        jobSha256: sha256('j'),
        bulk: { batches: 2, rows: 100, observedMaxInFlight: val },
        interactive: { requests: 0, durationSpanMs: 0, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
        windowSpanMs: 1000,
      },
    });
    assert.doesNotThrow(() => assertNoForbiddenFields(report));
    assert.equal(report.gates.G1.status, 'pass');
    assert.equal(report.gates.G1.r1aInFlight, val);
    assert.equal(report.gates.G1.r1aInFlightSource, 'meta.bulk.observedMaxInFlight');
    assert.equal(report.gates.G1.r1bInFlight, 3);

    const md = renderMarkdown(report);
    const g1Line = md.split('\n').find((l) => l.startsWith('| G1 |'));
    assert.ok(g1Line, 'G1 row must exist in summary.md');
    assert.match(g1Line, new RegExp(`R1a in-flight=${val} \\(meta\\.bulk\\.observedMaxInFlight\\)`));
    assert.match(g1Line, /R1b in-flight=3/);
  }

  // Inconclusive G1 still reports R1a (from pack meta) and R1b (3).
  const inconc = buildReport({
    esRecords: [],
    candidateRecords: [],
    meta: {
      windows: 1,
      jobSha256: sha256('j'),
      bulk: { batches: 1, rows: 1, observedMaxInFlight: 1 },
      interactive: { requests: 0, durationSpanMs: 0, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
      windowSpanMs: 1000,
    },
  });
  assert.equal(inconc.gates.G1.status, 'inconclusive');
  assert.equal(inconc.gates.G1.r1aInFlight, 1);
  assert.equal(inconc.gates.G1.r1aInFlightSource, 'meta.bulk.observedMaxInFlight');
  assert.equal(inconc.gates.G1.r1bInFlight, 3);
  const inconcG1Line = renderMarkdown(inconc).split('\n').find((l) => l.startsWith('| G1 |'));
  assert.match(inconcG1Line, /R1a in-flight=1 \(meta\.bulk\.observedMaxInFlight\)/);
  assert.match(inconcG1Line, /R1b in-flight=3/);
});
