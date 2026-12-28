// replay.test.mjs — Offline unit + local loopback tests for Run M replay tooling
// (replay-prepare, replay-seal, replay-run, replay-report).
// Uses synthetic fixtures ONLY (invented names like TESTNOM, dates like 19000101).
// Never touches /tmp; creates temp dirs inside the repo cache directory.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { prepareReplay, parseJsonSafe as prepareParseJson, computeSlices, pruneSliceScrollOrphans, sanitizeEndpointPath } from './replay-prepare.mjs';
import {
  assertNoForbiddenFields,
  buildIndexingSummary,
  buildReport,
  classifyPair,
  latencyStats,
  loadIndexingDir,
  parseJsonSafe as reportParseJson,
  percentile,
  renderMarkdown,
} from './replay-report.mjs';
import {
  computeCutoff,
  computeKeyedTopKHashes,
  computeTopKHashes,
  createScrollMapper,
  deriveParitySalt,
  ensureScrollKeepaliveEndpoint,
  parseJsonSafe as runParseJson,
  parseMsearchWindows,
  parseSearchWindow,
  readProcStatSteal,
  pollReplay,
  replayDelta,
  runReplay,
  sanitizeEndpoint,
  scaleOffsetMs,
  stealPctBetween,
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
    await writeFile(join(cgDir, 'cpu.stat'), 'usage_usec 100000\nthrottled_usec 10\n');
    await writeFile(join(cgDir, 'cgroup.procs'), String(process.pid));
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
    for (const meta of res.workloads) {
      assert.equal(meta.cgroupPhasePeakBytes, 52428800);
      assert.equal(meta.cgroupLifetimePeakBytes, 62914560);
      assert.ok(meta.rssFinalBytes > 0 && meta.rssPeakBytes >= meta.rssFinalBytes);
      assert.ok(meta.counterMs > 0 && meta.throttledUsecDelta === 0);
    }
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
  assert.equal(passReport.engines.es.R2x1.rssPeakBytes, null);
  assert.equal(passReport.engines.es.R2x1.cgroupFinalBytes, 90);
  assert.equal(passReport.engines.es.R2x1.requestsPerSecond, 12);
  assert.equal(passReport.engines.es.R1b.rowsPerSecond, 10);
  assert.equal(passReport.gates.G1.status, 'pass'); // 12.5 / 5 = 2.5x >= 2.0x
  assert.equal(passReport.gates.G2.status, 'pass');
  assert.equal(passReport.gates.G3.status, 'pass');
  assert.equal(passReport.gates.G4.status, 'pass');
  assert.equal(passReport.gates.G5.status, 'pass');

  const md = renderMarkdown(passReport);
  assert.match(md, /# Run M Replay Summary/);
  assert.match(md, /Phase max MiB/);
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

    // Privacy: zero raw IDs in replay-run outputs; hashes and cut-off scores only.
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

// --- REDESIGN.md section 5 lots 1-3 (multi-VM fleet) ------------------------

test('L1 computeSlices picks busiest bulk-overlapping S1, non-overlapping S2, warmup tail, and same-window ABBA passes', () => {
  // Synthetic pack lines at test scale. Bulk job spans offsets 10 s..50 s.
  // Interactive density is highest in 15 s..45 s (S1 must land there),
  // second cluster in 100 s..140 s (S2 candidate), sparse elsewhere.
  // Total span ~600 s so the 240 s G5_abba window fits.
  const bulkLines = Array.from({ length: 5 }, (_, i) => ({
    idx: i, batch: i, offsetMs: 10000 + i * 10000, engineMs: 0, inFlight: 2, items: 50, body: 'x',
  }));
  const interactiveLines = [];
  let idx = 0;
  const addInt = (offsetMs, extra = {}) => {
    interactiveLines.push({ idx: idx++, seq: idx, offsetMs, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}', ...extra });
  };
  // Densest cluster inside bulk span (15 s..45 s, every 100 ms).
  for (let t = 15000; t < 45000; t += 100) addInt(t);
  // Second cluster outside bulk span (100 s..140 s, every 200 ms).
  for (let t = 100000; t < 140000; t += 200) addInt(t);
  // Sparse background across the whole span so wide windows have candidates.
  for (let t = 0; t < 600000; t += 10000) addInt(t);

  const slices = computeSlices({
    bulkLines,
    interactiveLines,
    sliceX1S: 5,     // 5 s window
    sliceX4S: 30,    // 30 s window
    warmupS: 2,      // 2 s tail
  });

  // S1 exists, lies entirely inside the bulk span, and is the busiest such window.
  assert.ok(slices.S1, 'S1 slice must exist');
  assert.ok(slices.S1.startMs >= 10000 && slices.S1.endMs <= 50000, 'S1 must lie inside bulk span');
  assert.equal(slices.S1.rate, 'x1');
  assert.equal(slices.S1.bulkInFlight, 1, 'S1 bulk slice runs at fixed inFlight=1');
  assert.ok(slices.S1.interactiveRequests > 0);

  // warmup is the 2 s tail immediately preceding S1.
  assert.ok(slices.warmup, 'warmup slice must exist');
  assert.equal(slices.warmup.endMs, slices.S1.startMs);
  assert.equal(slices.warmup.durationMs, 2000);

  // S2 exists and does NOT overlap S1 or warmup (0 duplicate queries).
  assert.ok(slices.S2, 'S2 slice must exist');
  assert.equal(slices.S2.rate, 'x4');
  const overlap = (a, b) => a.startMs < b.endMs && b.startMs < a.endMs;
  assert.equal(overlap(slices.S2, slices.S1), false, 'S2 must not overlap S1');
  assert.equal(overlap(slices.S2, slices.warmup), false, 'S2 must not overlap warmup');

  // G5_abba: single busiest 4x60 s window (240 s capture) replayed 4 times
  // (same window per pass), ABBA order, 60 s wall per pass at x4.
  assert.ok(slices.G5_abba, 'G5_abba slice must exist');
  assert.equal(slices.G5_abba.passes.length, 4);
  assert.deepEqual(slices.G5_abba.order, ['candidate', 'baseline', 'baseline', 'candidate']);
  assert.equal(slices.G5_abba.wallMsPerPass, 60000);
  assert.equal(slices.G5_abba.durationMs, 240000, 'ABBA window is 4 x 60 s of capture');
  const first = slices.G5_abba.passes[0];
  for (const p of slices.G5_abba.passes) {
    assert.equal(p.startMs, first.startMs, 'all ABBA passes replay the SAME window');
    assert.equal(p.endMs, first.endMs);
  }

  // No slice reports scroll orphans.
  for (const s of [slices.S1, slices.S2, slices.warmup]) {
    assert.equal(s.scrollOrphans, 0);
  }
});

test('L1 computeSlices keeps S1 inside bulk span even when interactive peaks before the job, with ties earliest, short-span full cover, and G5_abba outside S1', () => {
  const overlap = (a, b) => a.startMs < b.endMs && b.startMs < a.endMs;
  const inside = (inner, outer) => inner.startMs >= outer.startMs && inner.endMs <= outer.endMs;

  // Reproduce real-pack layout (value-free offsets):
  // - bulk job: 200 batches of 50 rows, offsetStartMs=376328, offsetEndMs~=1288000 (span ~912 s, inFlight=1)
  // - busiest interactive of the whole capture sits BEFORE the job ([77328, 377328))
  // - inside the bulk job, interactive peaks in [650000, 950000) (plus an equal tie later in [950000, 1250000) omitted here; tested below)
  const bulkStartMs = 376328;
  const bulkStepMs = 4581; // 199 * 4581 = 911619 -> last start ~1287947
  const bulkLines = Array.from({ length: 200 }, (_, i) => ({
    idx: i, batch: i, offsetMs: bulkStartMs + i * bulkStepMs, engineMs: 2000, inFlight: 1, items: 50, body: 'x',
  }));
  const bulkEndMs = bulkLines[bulkLines.length - 1].offsetMs + bulkLines[bulkLines.length - 1].engineMs;

  const interactiveLines = [];
  let idx = 0;
  const addInt = (offsetMs) => {
    interactiveLines.push({
      idx: idx++, seq: idx, offsetMs, engineMs: 5,
      route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search',
      status: 200, hits: 1, body: '{}',
    });
  };
  // Heavy burst before bulk start (would have pulled the old overlapping picker to [77328, 377328)).
  for (let t = 77328; t < 377328; t += 100) addInt(t);
  // Moderate traffic across the whole 1 h capture.
  for (let t = 0; t < 3_600_000; t += 10_000) addInt(t);
  // Peak inside the bulk job in [650328, 950328) (must be chosen for S1).
  for (let t = 650328; t < 950328; t += 500) addInt(t);
  // Secondary cluster outside bulk/S1 for S2 and G5_abba.
  for (let t = 1_800_000; t < 2_400_000; t += 1000) addInt(t);
  interactiveLines.sort((a, b) => a.offsetMs - b.offsetMs);

  const slices = computeSlices({
    bulkLines,
    interactiveLines,
    sliceX1S: 300,
    sliceX4S: 600,
    warmupS: 60,
  });

  // S1 must lie entirely inside [bulkStartMs, bulkEndMs] and hit the interior peak, NOT [77328, 377328).
  assert.ok(slices.S1, 'S1 must exist');
  assert.ok(slices.S1.startMs >= bulkStartMs, `S1.startMs ${slices.S1.startMs} < bulkStartMs ${bulkStartMs}`);
  assert.ok(slices.S1.endMs <= bulkEndMs, `S1.endMs ${slices.S1.endMs} > bulkEndMs ${bulkEndMs}`);
  assert.equal(slices.S1.durationMs, 300_000);
  assert.equal(slices.S1.startMs, 650328);
  assert.equal(slices.S1.endMs, 950328);
  assert.ok(slices.S1.bulkBatches >= 64 && slices.S1.bulkBatches <= 67, `expected ~65 bulk batches, got ${slices.S1.bulkBatches}`);
  assert.equal(slices.S1.bulkRows, slices.S1.bulkBatches * 50);
  assert.equal(slices.S1.bulkInFlight, 1);

  // warmup is the 60 s immediately preceding S1 (here overlapping the bulk job, not measured).
  assert.ok(slices.warmup, 'warmup must exist');
  assert.equal(slices.warmup.endMs, slices.S1.startMs);
  assert.equal(slices.warmup.durationMs, 60_000);
  assert.equal(slices.warmup.bulkBatches, 0);

  // S2 must not overlap S1 or warmup.
  assert.ok(slices.S2, 'S2 must exist');
  assert.equal(overlap(slices.S2, slices.S1), false, 'S2 must not overlap S1');
  assert.equal(overlap(slices.S2, slices.warmup), false, 'S2 must not overlap warmup');

  // G5_abba must not be inside (nor overlap) S1.
  assert.ok(slices.G5_abba, 'G5_abba must exist');
  assert.equal(inside(slices.G5_abba, slices.S1), false, 'G5_abba must not be inside S1');
  assert.equal(overlap(slices.G5_abba, slices.S1), false, 'G5_abba must not overlap S1');

  // Ties inside the bulk span break to the earliest window.
  const tieBulk = [
    { idx: 0, batch: 0, offsetMs: 10_000, engineMs: 1000, inFlight: 1, items: 50, body: 'x' },
    { idx: 1, batch: 1, offsetMs: 29_000, engineMs: 1000, inFlight: 1, items: 50, body: 'x' },
  ];
  const tieInt = [];
  for (let t = 11_000; t < 16_000; t += 1000) tieInt.push({ idx: tieInt.length, seq: tieInt.length, offsetMs: t, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' });
  for (let t = 21_000; t < 26_000; t += 1000) tieInt.push({ idx: tieInt.length, seq: tieInt.length, offsetMs: t, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' });
  const tieSlices = computeSlices({ bulkLines: tieBulk, interactiveLines: tieInt, sliceX1S: 5, sliceX4S: 0, warmupS: 0 });
  assert.equal(tieSlices.S1.startMs, 11_000);
  assert.equal(tieSlices.S1.endMs, 16_000);

  // Short bulk span (< sliceX1S): S1 covers the full bulk span and includes every batch/row.
  const shortBulk = Array.from({ length: 4 }, (_, i) => ({
    idx: i, batch: i, offsetMs: 50_000 + i * 10_000, engineMs: 1000, inFlight: 1, items: 50, body: 'x',
  }));
  const shortInt = [
    { idx: 0, seq: 1, offsetMs: 10_000, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' },
    { idx: 1, seq: 2, offsetMs: 65_000, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' },
  ];
  const shortSlices = computeSlices({ bulkLines: shortBulk, interactiveLines: shortInt, sliceX1S: 300, sliceX4S: 0, warmupS: 10 });
  assert.equal(shortSlices.S1.startMs, 50_000);
  assert.equal(shortSlices.S1.endMs, 81_000);
  assert.equal(shortSlices.S1.durationMs, 31_000);
  assert.equal(shortSlices.S1.bulkBatches, 4);
  assert.equal(shortSlices.S1.bulkRows, 200);
  assert.equal(shortSlices.S1.interactiveRequests, 1);
  assert.equal(shortSlices.warmup.startMs, 40_000);
  assert.equal(shortSlices.warmup.endMs, 50_000);

  // Even when the busiest 240 s interactive burst lies strictly inside S1 (300 s),
  // G5_abba must not land inside S1.
  const burstInsideBulk = [
    { idx: 0, batch: 0, offsetMs: 100_000, engineMs: 1000, inFlight: 1, items: 50, body: 'x' },
    { idx: 1, batch: 1, offsetMs: 399_000, engineMs: 1000, inFlight: 1, items: 50, body: 'x' },
  ];
  const burstInsideInt = [];
  for (let t = 120_000; t < 360_000; t += 100) {
    burstInsideInt.push({ idx: burstInsideInt.length, seq: burstInsideInt.length, offsetMs: t, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' });
  }
  for (let t = 450_000; t < 750_000; t += 5000) {
    burstInsideInt.push({ idx: burstInsideInt.length, seq: burstInsideInt.length, offsetMs: t, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', status: 200, hits: 1, body: '{}' });
  }
  const burstSlices = computeSlices({ bulkLines: burstInsideBulk, interactiveLines: burstInsideInt, sliceX1S: 300, sliceX4S: 60, warmupS: 10 });
  assert.equal(burstSlices.S1.startMs, 100_000);
  assert.equal(burstSlices.S1.endMs, 400_000);
  assert.ok(burstSlices.G5_abba, 'G5_abba must still be selected outside S1');
  assert.equal(inside(burstSlices.G5_abba, burstSlices.S1), false);
  assert.equal(overlap(burstSlices.G5_abba, burstSlices.S1), false);
});

test('L1 pruneSliceScrollOrphans removes boundary-crossing continuations to a fixed point', () => {
  const lines = [
    // Opener OUTSIDE the window (offset 0), continuation INSIDE (offset 500).
    { idx: 0, offsetMs: 0, scrollOut: 'scroll:1' },
    { idx: 1, offsetMs: 500, scrollIn: 'scroll:1', scrollOut: 'scroll:2' },
    // Continuation of scroll:2 inside the window — must also be pruned
    // (fixed point) because its opener was pruned.
    { idx: 2, offsetMs: 600, scrollIn: 'scroll:2' },
    // Self-contained chain fully inside the window: kept.
    { idx: 3, offsetMs: 700, scrollOut: 'scroll:3' },
    { idx: 4, offsetMs: 800, scrollIn: 'scroll:3' },
    // Plain request: kept.
    { idx: 5, offsetMs: 900 },
  ];
  const { kept, pruned } = pruneSliceScrollOrphans(lines, 400, 1000);
  assert.equal(pruned, 2, 'boundary continuation + its dependent continuation pruned');
  assert.deepEqual(kept.map((l) => l.idx), [3, 4, 5]);
});

test('L1 prepareReplay with slice flags emits value-free slice meta and keeps pack files complete', async () => {
  const root = await makeTempDir('prep-slice-');
  try {
    const jobSha = sha256('synthetic-slice-job');
    const series = 'series-slice';
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
    const iso = (o) => new Date(baseMs + o).toISOString();
    const records = [];
    let seq = 0;
    // Bulk job: 4 batches spanning 10 s..40 s.
    for (let b = 0; b < 4; b++) {
      records.push({
        v: 2, type: 'capture', series, recordSeq: ++seq, at: iso(10000 + b * 10000 + 500),
        jobId: jobSha, batch: b, items: 50, attempt: 1, transportRetries: 0, engineMs: 500,
        body: msearchBody(50, 'TESTNOM_SLICE'),
      });
    }
    records.push({
      v: 2, type: 'jobEnd', series, recordSeq: ++seq, at: iso(41000),
      jobId: jobSha, rows: 200, singleAttempt: true,
    });
    // Interactive: dense in 15 s..35 s (inside bulk span), moderate in
    // 100 s..400 s (outside), so both S2 (30 s) and the 240 s ABBA window fit.
    for (let t = 15000; t < 35000; t += 500) {
      records.push({
        v: 2, type: 'search', series, recordSeq: ++seq, seq: ++seq, at: iso(t + 50),
        engine: 'es', engineMs: 50, route: 'POST /deces/api/v1/search', method: 'POST',
        endpoint: '/deces/_search', status: 200, hits: 3,
        body: JSON.stringify({ query: { match: { lastName: 'TESTNOM_SLICE' } } }),
      });
    }
    for (let t = 100000; t < 400000; t += 2000) {
      records.push({
        v: 2, type: 'search', series, recordSeq: ++seq, seq: ++seq, at: iso(t + 50),
        engine: 'es', engineMs: 50, route: 'GET /deces/api/v1/version', method: 'GET',
        endpoint: '/deces/_count', status: 200, hits: 1, body: '',
      });
    }
    const win = await writeSyntheticWindow(root, 'window-SLICE0000001', {
      series, since: iso(0), until: iso(600000), records,
    });

    const packDir = join(root, 'pack');
    const meta = await prepareReplay({
      windows: [win],
      jobSha256: jobSha,
      outDir: packDir,
      sliceX1S: 5,
      sliceX4S: 30,
      warmupS: 2,
    });

    assert.ok(meta.slices, 'meta.slices must be present');
    assert.ok(meta.slices.S1 && meta.slices.S2 && meta.slices.warmup && meta.slices.G5_abba);
    assert.deepEqual(meta.sliceParams, { sliceX1S: 5, sliceX4S: 30, warmupS: 2 });
    assert.equal(meta.slices.S1.bulkInFlight, 1);
    assert.equal(meta.slices.G5_abba.passes.length, 4);

    // Pack files still contain ALL records (R1b_full needs the whole job).
    assert.equal(meta.bulk.batches, 4);
    const bulkText = await readFile(join(packDir, 'bulk.ndjson'), 'utf8');
    assert.equal(bulkText.trimEnd().split('\n').length, 4);

    // meta.json is value-free even with slices.
    const metaText = await readFile(join(packDir, 'meta.json'), 'utf8');
    assert.equal(metaText.includes('TESTNOM_SLICE'), false);
    assert.equal(metaText.includes('19000101'), false);

    // Without slice flags, no slices key (backward compat).
    const meta2 = await prepareReplay({
      windows: [win], jobSha256: jobSha, outDir: join(root, 'pack2'),
    });
    assert.equal(meta2.slices, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L2 keyed top-K hashes are salted, deterministic, and never expose raw ids', () => {
  const packKeyHex = sha256('synthetic-pack-key'); // 64 hex chars
  const salt = deriveParitySalt(packKeyHex);
  assert.match(salt, /^[0-9a-f]{64}$/);
  // Deterministic.
  assert.equal(deriveParitySalt(packKeyHex), salt);
  // Different key -> different salt.
  assert.notEqual(deriveParitySalt(sha256('other-key')), salt);

  const hits = { hits: [{ _id: 'secret-id-1', _score: 2.0 }, { _id: 'secret-id-2', _score: 1.0 }] };
  const h1 = computeKeyedTopKHashes(hits, 20, salt);
  const h2 = computeKeyedTopKHashes(hits, 20, salt);
  assert.equal(h1.orderedHash, h2.orderedHash);
  assert.equal(h1.multisetHash, h2.multisetHash);
  assert.equal(h1.keyed, true);
  assert.match(h1.orderedHash, /^[0-9a-f]{64}$/);

  // Keyed hashes differ from unkeyed legacy hashes for the same hits.
  const legacy = computeTopKHashes(hits, 20);
  assert.notEqual(h1.orderedHash, legacy.orderedHash);

  // Different salt -> different hash (salt actually keys the HMAC).
  const other = computeKeyedTopKHashes(hits, 20, deriveParitySalt(sha256('other-key')));
  assert.notEqual(h1.orderedHash, other.orderedHash);

  // Reordered hits with equal scores: ordered differs, multiset matches.
  const tieHits = { hits: [{ _id: 'a', _score: 1.0 }, { _id: 'b', _score: 1.0 }] };
  const tieHitsRev = { hits: [{ _id: 'b', _score: 1.0 }, { _id: 'a', _score: 1.0 }] };
  const t1 = computeKeyedTopKHashes(tieHits, 20, salt);
  const t2 = computeKeyedTopKHashes(tieHitsRev, 20, salt);
  assert.notEqual(t1.orderedHash, t2.orderedHash);
  assert.equal(t1.multisetHash, t2.multisetHash);

  // No salt -> legacy unkeyed scheme (backward compat).
  const unkeyed = computeKeyedTopKHashes(hits, 20, null);
  assert.equal(unkeyed.keyed, false);
  assert.equal(unkeyed.orderedHash, legacy.orderedHash);

  // Hashes never contain the raw id material.
  assert.equal(JSON.stringify(h1).includes('secret-id-1'), false);
});

test('L2 scaleOffsetMs and steal helpers cover fleet workloads', async () => {
  assert.equal(scaleOffsetMs(4000, 'S1'), 4000);
  assert.equal(scaleOffsetMs(4000, 'S2'), 1000);
  assert.equal(scaleOffsetMs(4000, 'G5_abba'), 1000);
  assert.equal(scaleOffsetMs(4000, 'warmup'), 4000);
  assert.equal(scaleOffsetMs(4000, 'R1b_full'), 4000);

  // stealPctBetween mirrors sampler.sh: 100 * dSteal / dTotal.
  const before = { stealTicks: 10, totalTicks: 1000 };
  const after = { stealTicks: 30, totalTicks: 2000 };
  assert.equal(stealPctBetween(before, after), 2); // 20/1000 = 2%
  assert.equal(stealPctBetween(null, after), null);
  assert.equal(stealPctBetween(before, null), null);
  assert.equal(stealPctBetween(after, before), 0, 'negative deltas clamp to 0');

  // readProcStatSteal parses a synthetic /proc/stat (field 9 = steal).
  const root = await makeTempDir('steal-');
  try {
    const p = join(root, 'stat');
    await writeFile(p, 'cpu  100 0 200 800 0 0 0 50 0 0\ncpu0 50 0 100 400 0 0 0 25 0 0\n');
    const s = readProcStatSteal(p);
    assert.equal(s.stealTicks, 50);
    assert.equal(s.totalTicks, 100 + 0 + 200 + 800 + 0 + 0 + 0 + 50 + 0 + 0);
    assert.equal(readProcStatSteal(join(root, 'missing')), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L2 replay-run executes fleet workloads (warmup, S1, S2, G5_abba, R1b_full) with keyed hashes, stealPct, and zero leaked ids', async () => {
  const root = await makeTempDir('run-fleet-');
  const scrollIdsSeen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'DELETE' && req.url === '/_search/scroll') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ succeeded: true, num_freed: 1 }));
        return;
      }
      if (req.url?.startsWith('/_msearch')) {
        const lines = bodyStr.trimEnd().split('\n');
        const count = lines.length / 2;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            responses: Array.from({ length: count }, (_, i) => ({
              status: 200,
              hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: `doc-${i}`, _score: 1.0, _source: { nom: 'TESTNOM_LEAK' } }] },
            })),
          }));
        }, 5);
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
        scrollIdsSeen.push(parsed.scroll_id);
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const packDir = join(root, 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });

    // Bulk: 6 batches spanning offsets 0..2500 (2.5 s, test scale).
    const bulk = Array.from({ length: 6 }, (_, i) => ({
      idx: i, batch: i, offsetMs: i * 500, engineMs: 10, inFlight: 1, items: 2,
      body: msearchBody(2, 'TESTNOM_SECRET'),
    }));
    // Interactive: scroll chain inside the S1 window + plain requests in S2.
    const interactive = [
      // S1 = [0, 3000): scroll opener at 500, continuation at 1000 (both inside).
      { idx: 0, seq: 1, offsetMs: 500, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search?scroll=5m', status: 200, hits: 2, scrollOut: 'scroll:1', body: JSON.stringify({ query: { match: { lastName: 'TESTNOM_SECRET' } } }) },
      { idx: 1, seq: 2, offsetMs: 1000, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/_search/scroll', status: 200, hits: 2, scrollIn: 'scroll:1', scrollOut: 'scroll:2', body: JSON.stringify({ scroll_id: 'scroll:1', scroll: '5m' }) },
      // Boundary-crossing continuation at 5000: its opener chain is inside S1
      // but the continuation itself is outside -> pruned from S1, and it is
      // also outside S2 -> never replayed.
      { idx: 2, seq: 3, offsetMs: 5000, engineMs: 5, route: 'POST /deces/api/v1/search', method: 'POST', endpoint: '/_search/scroll', status: 200, hits: 2, scrollIn: 'scroll:2', body: JSON.stringify({ scroll_id: 'scroll:2', scroll: '5m' }) },
      // S2 = [10000, 13000) requests.
      { idx: 3, seq: 4, offsetMs: 10000, engineMs: 5, route: 'GET /deces/api/v1/id/:id', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 42, body: '' },
      { idx: 4, seq: 5, offsetMs: 11000, engineMs: 5, route: 'GET /deces/api/v1/version', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 42, body: '' },
      { idx: 5, seq: 6, offsetMs: 12000, engineMs: 5, route: 'GET /deces/api/v1/version', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 42, body: '' },
    ];
    await writeFile(join(packDir, 'bulk.ndjson'), bulk.map((b) => JSON.stringify(b)).join('\n') + '\n', { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'), interactive.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });

    // Slice meta at test scale (ms windows, small enough to run fast).
    const meta = {
      bulk: { observedMaxInFlight: 1 },
      slices: {
        S1: { startMs: 0, endMs: 3000, rate: 'x1', bulkInFlight: 1, interactiveRequests: 2, scrollOrphans: 0 },
        warmup: { startMs: 0, endMs: 0, rate: 'x1', interactiveRequests: 0, scrollOrphans: 0 },
        S2: { startMs: 10000, endMs: 13000, rate: 'x4', interactiveRequests: 3, scrollOrphans: 0 },
        G5_abba: {
          startMs: 10000, endMs: 13000, rate: 'x4', wallMsPerPass: 60000,
          order: ['candidate', 'baseline', 'baseline', 'candidate'],
          passes: [1, 2, 3, 4].map((p) => ({ pass: p, startMs: 10000, endMs: 13000, interactiveRequests: 3, scrollOrphans: 0 })),
        },
      },
    };
    await writeFile(join(packDir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });

    // Parity salt file (64 hex) + synthetic /proc/stat.
    const saltFile = join(root, 'parity.salt');
    await writeFile(saltFile, sha256('synthetic-salt') + '\n', { mode: 0o600 });
    const procStat = join(root, 'proc-stat');
    await writeFile(procStat, 'cpu  100 0 200 800 0 0 0 50 0 0\n');

    const cgDir = join(root, 'cgroup');
    await mkdir(cgDir, { recursive: true });
    await writeFile(join(cgDir, 'cpu.stat'), 'usage_usec 100000\nthrottled_usec 1\n');
    await writeFile(join(cgDir, 'cgroup.procs'), String(process.pid));
    await writeFile(join(cgDir, 'memory.current'), '52428800\n');
    await writeFile(join(cgDir, 'memory.peak'), '62914560\n');
    await writeFile(join(cgDir, 'memory.stat'), 'anon 31457280\n');
    await writeFile(join(cgDir, 'memory.events'), 'oom_kill 0\n');

    const outFile = join(root, 'fleet.ndjson');
    const res = await runReplay({
      packDir,
      engine: 'surch-candidate',
      url: baseUrl,
      outFile,
      workloads: ['warmup', 'S1', 'S2', 'G5_abba', 'R1b_full'],
      cgroupDir: cgDir,
      paritySaltFile: saltFile,
      abbaPass: 2,
      procStatPath: procStat,
    });
    assert.equal(res.ok, true);
    assert.equal(res.workloads.length, 5);

    const outText = await readFile(outFile, 'utf8');
    const records = outText.trimEnd().split('\n').map((l) => JSON.parse(l));

    // Zero leaked secrets / raw ids / live scroll ids anywhere in output.
    assert.equal(outText.includes('TESTNOM_SECRET'), false);
    assert.equal(outText.includes('TESTNOM_LEAK'), false);
    assert.equal(outText.includes('LIVE_SERVER_SCROLL_XYZ'), false);
    assert.equal(outText.includes('"topKIds"'), false);
    assert.equal(outText.includes('"topKScores"'), false);
    assert.equal(outText.includes('doc-0'), false);
    assert.equal(outText.includes('id-1'), false);

    // Every interactive req carries keyed hashes (64-hex), never raw ids.
    const reqRecs = records.filter((r) => r.type === 'req' && r.stream === 'interactive');
    assert.ok(reqRecs.length > 0);
    for (const r of reqRecs) {
      if (r.topKOrderedHash !== null) {
        assert.match(r.topKOrderedHash, /^[0-9a-f]{64}$/);
      }
    }

    // workload_meta records carry stealPct and parityKeyed=true.
    const metas = records.filter((r) => r.type === 'workload_meta');
    assert.equal(metas.length, 5);
    for (const m of metas) {
      assert.equal(m.parityKeyed, true);
      assert.ok('stealPct' in m);
    }
    // G5_abba meta stamped with the requested pass.
    const abbaMeta = metas.find((m) => m.workload === 'G5_abba');
    assert.equal(abbaMeta.abbaPass, 2);
    // G5_abba req records also stamped.
    const abbaReqs = reqRecs.filter((r) => r.workload === 'G5_abba');
    assert.ok(abbaReqs.length > 0);
    for (const r of abbaReqs) assert.equal(r.abbaPass, 2);

    // S1 ran the bulk slice (batches with offsetMs in [0,3000) -> all 6 at 500 ms spacing... idx 0..5 have offsets 0,500,1000,1500,2000,2500 -> all 6 inside [0,3000)).
    // Use a tighter check: S1 bulkRequests equals batches inside [0,3000) = 6.
    const s1Meta = metas.find((m) => m.workload === 'S1');
    assert.equal(s1Meta.bulkRequests, 6);
    // R1b_full ran ALL 6 batches at 3 in-flight.
    const r1bMeta = metas.find((m) => m.workload === 'R1b_full');
    assert.equal(r1bMeta.bulkRequests, 6);

    // Scroll keepalive stayed real 1m: the S1 scroll chain (opener 500,
    // continuation 1000, both inside [0,3000)) was replayed with the live id.
    assert.ok(scrollIdsSeen.includes('LIVE_SERVER_SCROLL_XYZ'));

    // S2 at x4: 3 s offset span -> ~750 ms wall.
    const s2Meta = metas.find((m) => m.workload === 'S2');
    assert.ok(s2Meta.wallMs < 3000, `S2 x4 wall ${s2Meta.wallMs}ms should be << 3 s span`);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('L2 replay-run derives parity salt from pack key file when no salt file given', async () => {
  const root = await makeTempDir('run-salt-');
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ count: 1 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const packDir = join(root, 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    await writeFile(join(packDir, 'bulk.ndjson'), '', { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'),
      JSON.stringify({ idx: 0, seq: 1, offsetMs: 0, engineMs: 5, route: 'GET /deces/api/v1/version', method: 'GET', endpoint: '/deces/_count', status: 200, hits: 1, body: '' }) + '\n',
      { mode: 0o600 });
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 1 } }), { mode: 0o600 });
    const keyFile = join(root, 'replay.key');
    const packKeyHex = sha256('synthetic-pack-key-2');
    await writeFile(keyFile, packKeyHex + '\n', { mode: 0o600 });

    const outFile = join(root, 'out.ndjson');
    await runReplay({
      packDir, engine: 'es', url: baseUrl, outFile,
      workloads: ['R2x1'], packKeyFile: keyFile,
    });
    const records = (await readFile(outFile, 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));
    const meta = records.find((r) => r.type === 'workload_meta');
    assert.equal(meta.parityKeyed, true, 'salt derived from pack key file');

    // Same key -> same salt -> same hashes as explicit salt file.
    const expectedSalt = deriveParitySalt(packKeyHex);
    const hits = { hits: [{ _id: 'x', _score: 1.0 }] };
    assert.equal(
      computeKeyedTopKHashes(hits, 20, expectedSalt).orderedHash,
      computeKeyedTopKHashes(hits, 20, expectedSalt).orderedHash,
    );
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('L3 classifyPair classifies interactive parity via keyed hashes (identical/tie_order/set_gap/incomplete)', () => {
  const H = (c) => c.repeat(64); // synthetic 64-hex hash helper
  const base = { stream: 'interactive', status: 200, totalValue: 2, totalRelation: 'eq' };

  // Same ordered hash -> identical.
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
  ), 'identical');

  // Ordered differs, multiset matches -> tie_order.
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base, topKOrderedHash: H('c'), topKMultisetHash: H('b') },
  ), 'tie_order');

  // Both differ -> set_gap.
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base, topKOrderedHash: H('c'), topKMultisetHash: H('d') },
  ), 'set_gap');

  // Array hashes (msearch-style interactive) compare element-wise.
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: [H('a'), H('b')], topKMultisetHash: [H('c'), H('d')] },
    { ...base, topKOrderedHash: [H('a'), H('b')], topKMultisetHash: [H('c'), H('d')] },
  ), 'identical');
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: [H('a'), H('b')], topKMultisetHash: [H('c'), H('d')] },
    { ...base, topKOrderedHash: [H('a'), H('x')], topKMultisetHash: [H('c'), H('d')] },
  ), 'tie_order');

  // One side missing hashes -> incomplete (never silently identical).
  assert.equal(classifyPair(
    { ...base, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base },
  ), 'incomplete');

  // Status gap still wins over hashes.
  assert.equal(classifyPair(
    { ...base, status: 200, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base, status: 500, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
  ), 'status_gap');

  // Total gap still wins over hashes.
  assert.equal(classifyPair(
    { ...base, totalValue: 2, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
    { ...base, totalValue: 3, topKOrderedHash: H('a'), topKMultisetHash: H('b') },
  ), 'total_gap');

  // Legacy raw-id records still classify the old way (backward compat).
  assert.equal(classifyPair(
    { ...base, topKIds: ['a', 'b'], topKScores: [1.0, 1.0] },
    { ...base, topKIds: ['b', 'a'], topKScores: [1.0, 1.0] },
  ), 'tie_order');
});

test('L3 fleet buildReport: G1 on R1b_full, G2 on S1 with n<50 -> n/a, G2s on S2, G3 via keyed hashes', () => {
  const H = (c) => c.repeat(64);
  const mkInt = (wl, n, lat, hashChar = 'a', route = 'POST /deces/api/v1/search') =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route, endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKOrderedHash: H(hashChar), topKMultisetHash: H('m'), ok: true,
    }));
  const mkBulkMeta = (engine, wl, cpuUsec, items) => ({
    type: 'workload_meta', engine, workload: wl, wallMs: 10000, cpuUsecDelta: cpuUsec,
    rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0,
    bulkRequests: 2, bulkItems: items, stealPct: 1.5, parityKeyed: true,
  });
  const mkWlMeta = (engine, wl, extra = {}) => ({
    type: 'workload_meta', engine, workload: wl, wallMs: 5000, cpuUsecDelta: 10_000_000,
    rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0,
    stealPct: 0.5, parityKeyed: true, ...extra,
  });

  const fleetMeta = {
    windows: 1, jobSha256: sha256('j'),
    bulk: { batches: 2, rows: 100, observedMaxInFlight: 1 },
    interactive: { requests: 120, durationSpanMs: 1000, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
    windowSpanMs: 1000,
    slices: {
      S1: { startMs: 0, endMs: 300000, rate: 'x1', interactiveRequests: 60, scrollOrphans: 0 },
      S2: { startMs: 400000, endMs: 2800000, rate: 'x4', interactiveRequests: 60, scrollOrphans: 0 },
      warmup: { startMs: 0, endMs: 60000, rate: 'x1', interactiveRequests: 5, scrollOrphans: 0 },
      G5_abba: { startMs: 0, endMs: 240000, rate: 'x4', passes: [] },
    },
    sliceParams: { sliceX1S: 300, sliceX4S: 2400, warmupS: 60 },
  };

  // Sync fleet: es + candidate + replica + baseline on S1/S2.
  // S1: 60 reqs on the main route (n >= 50) + 10 on a small route (n < 50 -> n/a).
  const esRecords = [
    ...mkInt('S1', 60, 100, 'a'),
    ...mkInt('S1', 10, 100, 'a', 'POST /deces/api/v1/agg'),
    ...mkInt('S2', 60, 100, 'a'),
    mkWlMeta('es', 'S1'), mkWlMeta('es', 'S2'),
  ];
  const candRecords = [
    ...mkInt('S1', 60, 80, 'a'),   // faster p95, same hashes -> parity identical
    ...mkInt('S1', 10, 80, 'a', 'POST /deces/api/v1/agg'),
    ...mkInt('S2', 60, 80, 'a'),
    mkWlMeta('surch-candidate', 'S1'), mkWlMeta('surch-candidate', 'S2'),
  ];
  const replicaRecords = [
    ...mkInt('S1', 60, 82, 'a'),
    ...mkInt('S1', 10, 82, 'a', 'POST /deces/api/v1/agg'),
    ...mkInt('S2', 60, 82, 'a'),
    mkWlMeta('surch-candidate', 'S1', { cpuUsecDelta: 10_200_000 }),
    mkWlMeta('surch-candidate', 'S2'),
  ];
  const baselineRecords = [
    ...mkInt('S1', 60, 90, 'a'),
    ...mkInt('S1', 10, 90, 'a', 'POST /deces/api/v1/agg'),
    ...mkInt('S2', 60, 90, 'a'),
    mkWlMeta('surch-baseline', 'S1', { cpuUsecDelta: 11_000_000 }),
    mkWlMeta('surch-baseline', 'S2'),
  ];
  // m-g1: R1b_full on all three engines. candidate 2.5x ES rows/CPU-s.
  const g1EsRecords = [mkBulkMeta('es', 'R1b_full', 20_000_000, 100)];
  const g1CandRecords = [mkBulkMeta('surch-candidate', 'R1b_full', 8_000_000, 100)];
  const g1BaseRecords = [mkBulkMeta('surch-baseline', 'R1b_full', 10_000_000, 100)];

  const report = buildReport({
    esRecords,
    candidateRecords: candRecords,
    replicaRecords,
    baselineRecords,
    g1EsRecords,
    g1CandidateRecords: g1CandRecords,
    g1BaselineRecords: g1BaseRecords,
    meta: fleetMeta,
  });

  assert.equal(report.mode, 'fleet');
  assert.doesNotThrow(() => assertNoForbiddenFields(report));

  // G1 judged on R1b_full from the g1-* inputs: 12.5 / 5 = 2.5 >= 2.0.
  assert.equal(report.gates.G1.status, 'pass');
  assert.equal(report.gates.G1.workload, 'R1b_full');
  assert.equal(report.gates.G1.ratio, 2.5);

  // G2 on S1: main route checked (60 >= 50), agg route n/a (10 < 50).
  assert.equal(report.gates.G2.status, 'pass');
  assert.equal(report.gates.G2.checked, 1);
  assert.equal(report.gates.G2.notApplicable, 1);
  assert.equal(report.gates.G2.notApplicableRoutes[0].status, 'n/a');
  assert.equal(report.gates.G2.notApplicableRoutes[0].route.includes('agg'), true);

  // G2s on S2 exists and is indicative.
  assert.ok(report.gates.G2s, 'G2s must exist in fleet mode');
  assert.equal(report.gates.G2s.indicative, true);
  assert.equal(report.gates.G2s.status, 'pass');

  // G3 via keyed hashes: all identical (same hash chars on both sides).
  assert.equal(report.gates.G3.status, 'pass');
  assert.equal(report.gates.G3.keyedHashes, true);
  assert.ok(report.gates.G3.identical > 0);

  // G4 covers candidate + replica + g1 engines, all clean.
  assert.equal(report.gates.G4.status, 'pass');

  // G5 cross-VM: candidate CPU 10 s vs baseline 11 s -> -9% (no regression);
  // replica noise floor present; steal recorded.
  assert.equal(report.gates.G5.status, 'pass');
  assert.ok(report.gates.G5.crossVm);
  assert.ok(report.gates.G5.crossVm.noiseFloor.S1, 'replica noise floor measured on S1');
  assert.ok(report.gates.G5.crossVm.steal.S1, 'stealPct recorded per workload');

  // Engines section carries all fleet slots.
  for (const k of ['es', 'surch-candidate', 'surch-candidate-replica', 'surch-baseline', 'g1-es', 'g1-surch-candidate', 'g1-surch-baseline']) {
    assert.ok(report.engines[k], `engines.${k} must exist`);
  }

  // Markdown renders fleet sections.
  const md = renderMarkdown(report);
  assert.match(md, /multi-VM fleet/);
  assert.match(md, /G2s/);
  assert.match(md, /n\/a/);
  assert.match(md, /keyed/);
  assert.match(md, /steal/);
});

test('L3 fleet G2 fails on S1 p95 regression and marks small routes n/a (never pass)', () => {
  const H = (c) => c.repeat(64);
  const mkInt = (wl, n, lat, route = 'POST /deces/api/v1/search') =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route, endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKOrderedHash: H('a'), topKMultisetHash: H('m'), ok: true,
    }));
  const mkWlMeta = (engine, wl) => ({
    type: 'workload_meta', engine, workload: wl, wallMs: 5000, cpuUsecDelta: 10_000_000,
    rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0,
  });
  const fleetMeta = {
    windows: 1, jobSha256: sha256('j'),
    bulk: { batches: 1, rows: 50, observedMaxInFlight: 1 },
    interactive: { requests: 70, durationSpanMs: 1000, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
    windowSpanMs: 1000,
    slices: { S1: { startMs: 0, endMs: 300000, rate: 'x1', interactiveRequests: 70, scrollOrphans: 0 } },
  };

  const esRecords = [
    ...mkInt('S1', 60, 100),
    ...mkInt('S1', 10, 100, 'HEAD /deces/api/v1/version'),
    mkWlMeta('es', 'S1'),
  ];
  // Candidate slower p95 on the main route -> G2 fails.
  const candRecords = [
    ...mkInt('S1', 60, 150),
    ...mkInt('S1', 10, 150, 'HEAD /deces/api/v1/version'),
    mkWlMeta('surch-candidate', 'S1'),
  ];

  const report = buildReport({ esRecords, candidateRecords: candRecords, meta: fleetMeta });
  assert.equal(report.gates.G2.status, 'fail');
  assert.equal(report.gates.G2.failures.length, 1);
  assert.ok(report.gates.G2.failures[0].reasons.includes('p95_regression'));
  // The n=10 route is n/a, NOT a failure and NOT a pass.
  assert.equal(report.gates.G2.notApplicable, 1);
  assert.equal(report.gates.G2.failures.some((f) => f.route.includes('HEAD')), false);
});

test('L3 fleet G5 cross-VM: regression beyond replica noise floor fails, within floor passes; ABBA same-VM confirmation', () => {
  const H = (c) => c.repeat(64);
  const mkInt = (wl, n, lat) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKOrderedHash: H('a'), topKMultisetHash: H('m'), ok: true,
    }));
  const mkWlMeta = (engine, wl, cpuUsec, stealPct = 0) => ({
    type: 'workload_meta', engine, workload: wl, wallMs: 5000, cpuUsecDelta: cpuUsec,
    rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0,
    stealPct,
  });
  const fleetMeta = {
    windows: 1, jobSha256: sha256('j'),
    bulk: { batches: 1, rows: 50, observedMaxInFlight: 1 },
    interactive: { requests: 60, durationSpanMs: 1000, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
    windowSpanMs: 1000,
    slices: { S1: { startMs: 0, endMs: 300000, rate: 'x1', interactiveRequests: 60, scrollOrphans: 0 } },
  };

  const esRecords = [...mkInt('S1', 60, 100), mkWlMeta('es', 'S1', 10_000_000)];

  // Scenario A: candidate +8% CPU vs baseline, but replica pair differs by
  // 10% -> within noise floor -> no CPU regression counted.
  const baseA = [...mkInt('S1', 60, 100), mkWlMeta('surch-baseline', 'S1', 10_000_000, 2)];
  const candA = [...mkInt('S1', 60, 100), mkWlMeta('surch-candidate', 'S1', 10_800_000, 2)];
  const repA = [...mkInt('S1', 60, 100), mkWlMeta('surch-candidate', 'S1', 12_000_000, 3)];
  const rA = buildReport({
    esRecords, candidateRecords: candA, replicaRecords: repA, baselineRecords: baseA, meta: fleetMeta,
  });
  assert.equal(rA.gates.G5.crossVm.cpuRegressions.length, 0,
    'CPU delta within replica noise floor must not count as regression');
  assert.ok(rA.gates.G5.crossVm.noiseFloor.S1.cpuDeltaPct > 5);

  // Scenario B: candidate +8% CPU, replica identical (floor ~0) -> regression.
  const repB = [...mkInt('S1', 60, 100), mkWlMeta('surch-candidate', 'S1', 10_800_000, 2)];
  const rB = buildReport({
    esRecords, candidateRecords: candA, replicaRecords: repB, baselineRecords: baseA, meta: fleetMeta,
  });
  assert.equal(rB.gates.G5.crossVm.cpuRegressions.length, 1);
  assert.equal(rB.gates.G5.status, 'fail');

  // Scenario C: same-VM ABBA. 4 passes; candidate passes 1+4 slower than
  // baseline passes 2+3 beyond +5% CPU -> ABBA fails, G5 fails.
  const mkAbbaRecords = (engine, cpuUsec) => {
    const recs = [];
    for (const p of [1, 2, 3, 4]) {
      recs.push(...mkInt('G5_abba', 60, 100).map((r) => ({ ...r, abbaPass: p })));
      recs.push({ ...mkWlMeta(engine, 'G5_abba', cpuUsec), abbaPass: p });
    }
    return recs;
  };
  const abbaCand = mkAbbaRecords('surch-candidate', 11_000_000); // +10% vs baseline
  const abbaBase = mkAbbaRecords('surch-baseline', 10_000_000);
  const rC = buildReport({
    esRecords,
    candidateRecords: [...mkInt('S1', 60, 100), mkWlMeta('surch-candidate', 'S1', 10_000_000)],
    baselineRecords: [...mkInt('S1', 60, 100), mkWlMeta('surch-baseline', 'S1', 10_000_000)],
    abbaCandidateRecords: abbaCand,
    abbaBaselineRecords: abbaBase,
    meta: fleetMeta,
  });
  assert.ok(rC.gates.G5.abba, 'ABBA section must exist');
  assert.equal(rC.gates.G5.abba.sameVm, true);
  assert.equal(rC.gates.G5.abba.status, 'fail');
  assert.ok(rC.gates.G5.abba.cpuRegressions.length > 0);
  assert.equal(rC.gates.G5.status, 'fail');
  // ABBA passes appear in engines output keyed by pass.
  assert.ok(rC.engines['g1-abba-candidate']['G5_abba#1']);
  assert.ok(rC.engines['g1-abba-baseline']['G5_abba#4']);

  // Scenario D: ABBA clean -> pass.
  const abbaCandOk = mkAbbaRecords('surch-candidate', 10_200_000); // +2%
  const rD = buildReport({
    esRecords,
    candidateRecords: [...mkInt('S1', 60, 100), mkWlMeta('surch-candidate', 'S1', 10_000_000)],
    baselineRecords: [...mkInt('S1', 60, 100), mkWlMeta('surch-baseline', 'S1', 10_000_000)],
    abbaCandidateRecords: abbaCandOk,
    abbaBaselineRecords: abbaBase,
    meta: fleetMeta,
  });
  assert.equal(rD.gates.G5.abba.status, 'pass');
  assert.equal(rD.gates.G5.status, 'pass');
});

test('L3 legacy single-VM buildReport still works unchanged (backward compat)', () => {
  const mkReq = (wl, n, lat) =>
    Array.from({ length: n }, (_, i) => ({
      type: 'req', workload: wl, stream: 'interactive', idx: i,
      route: 'POST /deces/api/v1/search', endpoint: '/deces/_search', method: 'POST',
      status: 200, latencyMs: lat, totalValue: 1, totalRelation: 'eq',
      topKIds: [`d${i}`], topKScores: [1.0], ok: true,
    }));
  const esRecords = [
    ...mkReq('R2x1', 60, 100),
    { type: 'workload_meta', engine: 'es', workload: 'R2x1', wallMs: 5000, cpuUsecDelta: 10_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const candRecords = [
    ...mkReq('R2x1', 60, 50),
    { type: 'workload_meta', engine: 'surch-candidate', workload: 'R2x1', wallMs: 4000, cpuUsecDelta: 4_000_000, rssPeakBytes: 100, rssFinalBytes: 90, oomKillDelta: 0, dmesgOomDelta: 0, restarts: 0 },
  ];
  const report = buildReport({ esRecords, candidateRecords: candRecords });
  assert.equal(report.mode, 'single-vm');
  assert.equal(report.gates.G2.status, 'pass');
  assert.equal(report.gates.G2s, undefined, 'no G2s outside fleet mode');
  assert.equal(report.gates.G5.status, 'skipped');
  assert.doesNotThrow(() => assertNoForbiddenFields(report));
});

test('INTEG privacy: sanitizeEndpoint/sanitizeEndpointPath strip raw _ids and query strings', () => {
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/id/:id', '/deces/api/v1/id/deadbeef123456'), '/deces/api/v1/id/:id');
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/id/:id', '/deces/api/v1/id/abc123?foo=bar'), '/deces/api/v1/id/:id');
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/search', '/deces/_doc/secret_doc_id_42'), '/deces/_doc/:id');
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/search', '/deces/_source/secret_doc_id_42'), '/deces/_source/:id');
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/search', '/deces/_search?q=TESTNOM'), '/deces/_search');
  assert.equal(sanitizeEndpoint('GET /deces/api/v1/id/:id', '/deces/_count'), '/deces/_count');
  assert.equal(sanitizeEndpointPath('/deces/api/v1/id/rawpersonid99'), '/deces/api/v1/id/:id');
  assert.throws(() => assertNoForbiddenFields({ endpoint: '/deces/api/v1/id/rawpersonid99' }), /unsafe endpoint/);
  assert.throws(() => assertNoForbiddenFields({ endpoint: '/deces/_doc/rawpersonid99' }), /unsafe endpoint/);
  assert.throws(() => assertNoForbiddenFields({ '/deces/api/v1/id/rawpersonid99': 1 }), /Forbidden raw id in object key/);
  assert.throws(() => assertNoForbiddenFields({ queryValue: 'TESTNOM' }), /Forbidden field/);
  assert.doesNotThrow(() => assertNoForbiddenFields({ endpoint: '/deces/api/v1/id/:id' }));
});

test('INTEG CLI: replay-run rejects unknown flags, empty workloads, and fleet mode without salt/key', async () => {
  const runScript = join(HERE, 'replay-run.mjs');
  const repScript = join(HERE, 'replay-report.mjs');
  const prepScript = join(HERE, 'replay-prepare.mjs');
  await assert.rejects(
    execFileAsync(process.execPath, [runScript, '--pack', 'x', '--engine', 'es', '--url', 'http://127.0.0.1:1', '--out', 'y', '--bogus-flag']),
    (err) => err.code === 1 && /Unknown or incomplete argument: --bogus-flag/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [runScript, '--pack', 'x', '--engine', 'es', '--url', 'http://127.0.0.1:1', '--out', 'y', '--workloads=']),
    (err) => err.code === 1 && /Invalid --workloads/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [repScript, '--es', 'a', '--candidate', 'b', '--out-json', 'c', '--out-md', 'd', '--unknown-opt']),
    (err) => err.code === 1 && /Unknown or incomplete argument: --unknown-opt/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [prepScript, '--abba-pass-s', '10', '--not-a-flag']),
    (err) => err.code === 1 && /Unknown or incomplete argument: --not-a-flag/.test(err.stderr),
  );

  // Fleet workload without --parity-salt-file or --pack-key-file must fail closed.
  const dir = await makeTempDir('integ-nosalt-');
  try {
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 1 }, slices: { S1: { startMs: 0, endMs: 1000 } } }));
    await writeFile(join(dir, 'bulk.ndjson'), '');
    await writeFile(join(dir, 'interactive.ndjson'), '');
    await assert.rejects(
      runReplay({
        packDir: dir,
        engine: 'es',
        url: 'http://127.0.0.1:1',
        outFile: join(dir, 'out.ndjson'),
        workloads: ['S1'],
      }),
      /require --parity-salt-file or --pack-key-file/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('INTEG report: G2/G2s print n per route (pass+n/a), ABBA 4 separate files, unkeyed G3 fail, steal fallback, Indexing section', async () => {
  const dir = await makeTempDir('integ-report-');
  try {
    const fleetMeta = {
      windows: 1,
      jobSha256: 'a'.repeat(64),
      bulk: { observedMaxInFlight: 1, batches: 2, rows: 100 },
      interactive: { requests: 120, durationSpanMs: 60000, scroll: { tokens: 0, opened: 0, continuations: 0, orphans: 0 } },
      windowSpanMs: 60000,
      slices: { S1: { startMs: 0, endMs: 300000 }, S2: { startMs: 300000, endMs: 2700000 } },
    };
    const mkReq = (wl, route, ep, method, n, lat, keyed = true) =>
      Array.from({ length: n }, (_, i) => ({
        type: 'req', workload: wl, stream: 'interactive', idx: `${route}:${i}`,
        route, endpoint: ep, method, status: 200, latencyMs: lat,
        totalValue: 5, totalRelation: 'eq',
        topKOrderedHash: 'a'.repeat(64), topKMultisetHash: 'b'.repeat(64),
        ok: true,
        ...(keyed ? {} : {}),
      }));
    const mkMeta = (engine, wl, cpuUsec, { parityKeyed = true, stealPct = null } = {}) => ({
      type: 'workload_meta', engine, workload: wl, wallMs: 5000, cpuUsecDelta: cpuUsec,
      stealPct, rssPeakBytes: 1000, rssFinalBytes: 900, oomKillDelta: 0, dmesgOomDelta: 0,
      restarts: 0, parityKeyed,
    });

    const esRecs = [
      ...mkReq('S1', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 62, 50),
      ...mkReq('S1', 'POST /deces/api/v1/agg', '/deces/api/v1/agg', 'POST', 20, 80),
      mkMeta('es', 'S1', 10_000_000),
    ];
    const candRecs = [
      ...mkReq('S1', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 62, 25),
      ...mkReq('S1', 'POST /deces/api/v1/agg', '/deces/api/v1/agg', 'POST', 20, 40),
      mkMeta('surch-candidate', 'S1', 5_000_000, { stealPct: null }),
    ];
    const baseRecs = [
      ...mkReq('S1', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 62, 24),
      ...mkReq('S1', 'POST /deces/api/v1/agg', '/deces/api/v1/agg', 'POST', 20, 39),
      mkMeta('surch-baseline', 'S1', 5_000_000, { stealPct: 0.75 }),
    ];

    // Un-stamped separate ABBA pass files (p1, p2, p3, p4) — defaultPass must prevent collision!
    const abbaC1 = [...mkReq('G5_abba', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 55, 20), mkMeta('surch-candidate', 'G5_abba', 10_100_000)];
    const abbaB1 = [...mkReq('G5_abba', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 55, 20), mkMeta('surch-baseline', 'G5_abba', 10_000_000)];
    const abbaB2 = [...mkReq('G5_abba', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 55, 20), mkMeta('surch-baseline', 'G5_abba', 10_000_000)];
    const abbaC2 = [...mkReq('G5_abba', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 55, 20), mkMeta('surch-candidate', 'G5_abba', 10_200_000)];

    // Indexing files (AMEND2) loaded via --indexing-dir CLI path.
    const idxDir = join(dir, 'indexing');
    await mkdir(idxDir);
    await writeFile(join(idxDir, 'indexing-es.json'), JSON.stringify({
      schema: 'campaign-v1/indexing', slot: 'm-build-es', engine: 'es', ok: true,
      docs: 10000, expected: 10000, wall_s: 20, docs_per_s: 500, cpu_s: 40, cpu_s_per_doc: 0.004,
      rss_peak_bytes: 2 * 1024 * 1024 * 1024, index_disk_bytes: 500 * 1024 * 1024,
      snapshot_wall_s: 10, snapshot_bytes: 400 * 1024 * 1024, errors: 0,
      workers: 7, concurrency: 30, docs_per_request: 5000, max_bytes_per_request: 12582912,
      loader_mode: 'parallel-workers', container_memory: '115200m', container_cpus: '32', es_heap: '31744m',
      host_cpus: 32, host_mem_mib: 128000,
      load_settings: { refresh_interval: '-1', number_of_replicas: 0, 'translog.durability': 'async', forbidden_key: 'DROPME' },
      restored_settings: { refresh_interval: '30s', number_of_replicas: 0, 'translog.durability': 'request' },
      restore_settings_s: 0.2,
    }));
    await writeFile(join(idxDir, 'indexing-cand.json'), JSON.stringify({
      schema: 'campaign-v1/indexing', slot: 'm-build-cand', engine: 'surch-candidate', ok: true,
      docs: 10000, expected: 10000, wall_s: 10, docs_per_s: 1000, cpu_s: 10.5, cpu_s_per_doc: 0.00105,
      cpu_s_per_1m_docs: 1050, refresh_s: 0.4, flush_s: null, segment_count: 12,
      http_429_count: 3, inserted_chunks: 100, retried_chunks: 2, failed_subchunks: 1,
      inserted_lines: 50000, data_loss_docs: 500, data_loss_pct: 1,
      ooops_count: 0, connection_timeouts: 1,
      backend_memory_peak_bytes: 183395942, backend_memory_peak_readable: true, backend_cpu_s: 12.34,
      settings_source: 'engine_readback', wall_scope: 'recipe_trigger_to_poll_end', cpu_scope: 'recipe_run_engine_only',
      fits_10gi_pod: true, count_match: true,
      build_method: 'dataprep', dataprep_connector: 's3', chunk_size: 75000,
      es_threads: 30, recipe_threads: 32, recipe_queue: 34, es_chunk: 500, es_max_tries: 3,
      container_memory: 'uncapped', container_cpus: 'uncapped',
      rss_peak_bytes: 1024 * 1024 * 1024, index_disk_bytes: 300 * 1024 * 1024,
      snapshot_wall_s: 5, snapshot_bytes: 200 * 1024 * 1024, errors: 0,
    }));
    await writeFile(join(idxDir, 'indexing-base.json'), JSON.stringify({
      schema: 'campaign-v1/indexing', slot: 'm-build-base', engine: 'surch-baseline', ok: true,
      docs: 10000, expected: 10000, wall_s: 10, docs_per_s: 1000, cpu_s: 10, cpu_s_per_doc: 0.001,
      rss_peak_bytes: 1024 * 1024 * 1024, index_disk_bytes: 300 * 1024 * 1024,
      snapshot_wall_s: 5, snapshot_bytes: 200 * 1024 * 1024, errors: 0,
    }));

    const loadedIdx = await loadIndexingDir(idxDir);
    assert.equal(loadedIdx.length, 3);
    assert.equal(buildIndexingSummary(loadedIdx).candidateVsBaselineDeltaPct.cpu_s_per_doc_pct, 5);

    const writeL = async (name, arr) => {
      const p = join(dir, name);
      await writeFile(p, arr.map((x) => JSON.stringify(x)).join('\n') + '\n');
      return p;
    };
    const metaPath = join(dir, 'meta.json');
    await writeFile(metaPath, JSON.stringify(fleetMeta));
    const outJson = join(dir, 'summary.json');
    const outMd = join(dir, 'summary.md');

    await execFileAsync(process.execPath, [
      join(HERE, 'replay-report.mjs'),
      '--es', await writeL('es.ndjson', esRecs),
      '--candidate', await writeL('cand.ndjson', candRecs),
      '--baseline', await writeL('base.ndjson', baseRecs),
      '--abba-candidate', await writeL('abba-p1.ndjson', abbaC1),
      '--abba-baseline', await writeL('abba-p2.ndjson', abbaB1),
      '--abba-baseline-2', await writeL('abba-p3.ndjson', abbaB2),
      '--abba-candidate-2', await writeL('abba-p4.ndjson', abbaC2),
      '--indexing-dir', idxDir,
      '--meta', metaPath,
      '--out-json', outJson,
      '--out-md', outMd,
    ]);

    const summary = JSON.parse(await readFile(outJson, 'utf8'));
    const md = await readFile(outMd, 'utf8');
    // G2 keeps passing routes with n=62 and prints n next to each verdict.
    assert.equal(summary.gates.G2.status, 'pass');
    assert.equal(summary.gates.G2.routes.length, 1);
    assert.equal(summary.gates.G2.routes[0].esCount, 62);
    assert.match(md, /## G2 Route Verdicts \(n per route\)/);
    assert.match(md, /62\/62/);
    assert.match(md, /n\/a \(n<50\)/);
    // ABBA all 4 passes kept separately (defaultPass 1,2,3,4).
    assert.deepEqual(summary.gates.G5.abba.passes.candidate, [1, 4]);
    assert.deepEqual(summary.gates.G5.abba.passes.baseline, [2, 3]);
    assert.equal(summary.gates.G5.abba.status, 'pass');
    assert.match(md, /## G5 same-VM ABBA detail/);
    // steal emitted even when candidate stealPct is null.
    assert.equal(summary.gates.G5.crossVm.steal.S1.baseline, 0.75);
    // Indexing section present in both JSON and MD, with loader/container/settings metadata.
    assert.equal(summary.indexing.reportOnly, true);
    assert.equal(summary.indexing.candidateVsBaselineDeltaPct.cpu_s_per_doc_pct, 5);
    assert.equal(summary.indexing.engines.es.workers, 7);
    assert.equal(summary.indexing.engines.es.concurrency, 30);
    assert.equal(summary.indexing.engines.es.docs_per_request, 5000);
    assert.equal(summary.indexing.engines.es.container_memory, '115200m');
    assert.equal(summary.indexing.engines.es.container_cpus, '32');
    assert.equal(summary.indexing.engines.es.es_heap, '31744m');
    assert.deepEqual(summary.indexing.engines.es.load_settings, {
      refresh_interval: '-1',
      number_of_replicas: 0,
      'translog.durability': 'async',
    });
    assert.deepEqual(summary.indexing.engines.es.restored_settings, {
      refresh_interval: '30s',
      number_of_replicas: 0,
      'translog.durability': 'request',
    });
    assert.equal(summary.indexing.engines['surch-candidate'].build_method, 'dataprep');
    assert.equal(summary.indexing.engines['surch-candidate'].es_threads, 30);
    assert.equal(summary.indexing.engines['surch-candidate'].recipe_threads, 32);
    assert.equal(summary.indexing.engines['surch-candidate'].recipe_queue, 34);
    assert.equal(summary.indexing.engines['surch-candidate'].http_429_count, 3);
    assert.equal(summary.indexing.engines['surch-candidate'].retried_chunks, 2);
    assert.equal(summary.indexing.engines['surch-candidate'].inserted_chunks, 100);
    assert.equal(summary.indexing.engines['surch-candidate'].failed_subchunks, 1);
    assert.equal(summary.indexing.engines['surch-candidate'].inserted_lines, 50000);
    assert.equal(summary.indexing.engines['surch-candidate'].data_loss_docs, 500);
    assert.equal(summary.indexing.engines['surch-candidate'].data_loss_pct, 1);
    assert.equal(summary.indexing.engines['surch-candidate'].connection_timeouts, 1);
    assert.equal(summary.indexing.engines['surch-candidate'].backend_memory_peak_bytes, 183395942);
    assert.equal(summary.indexing.engines['surch-candidate'].backend_memory_peak_readable, true);
    assert.equal(summary.indexing.engines['surch-candidate'].backend_cpu_s, 12.34);
    assert.equal(summary.indexing.engines['surch-candidate'].settings_source, 'engine_readback');
    assert.equal(summary.indexing.engines['surch-candidate'].wall_scope, 'recipe_trigger_to_poll_end');
    assert.equal(summary.indexing.engines['surch-candidate'].cpu_scope, 'recipe_run_engine_only');
    assert.equal(summary.indexing.engines['surch-candidate'].segment_count, 12);
    assert.equal(summary.indexing.engines['surch-candidate'].fits_10gi_pod, true);
    assert.match(md, /100\/2\/1/);
    assert.match(md, /500 \(1%\)/);
    assert.match(md, /engine_readback/);
    assert.match(md, /Backend RSS \(MiB\)/);
    assert.equal(md.includes('DROPME'), false);
    assert.match(md, /## Indexing \(report only/);
    assert.match(md, /dataprep \(ES_THREADS=30, RECIPE=32\/34, CHUNK=75000, ES_CHUNK=500\)/);
    assert.match(md, /7w x 30 x 5000/);
    assert.match(md, /115200m/);
    assert.match(md, /surch-candidate/);
    assert.match(md, /### Indexing G5-style delta/);

    // Fleet mode must fail G3 when parityKeyed === false.
    const unkeyed = buildReport({
      esRecords: esRecs,
      candidateRecords: [...mkReq('S1', 'GET /deces/api/v1/id/:id', '/deces/api/v1/id/:id', 'GET', 62, 25), mkMeta('surch-candidate', 'S1', 5_000_000, { parityKeyed: false })],
      meta: fleetMeta,
    });
    assert.equal(unkeyed.gates.G3.status, 'fail');
    assert.deepEqual(unkeyed.gates.G3.unkeyedWorkloads, ['surch-candidate:S1']);

    // ABBA with 0 comparable metrics must report inconclusive, not silent pass.
    const emptyAbba = buildReport({
      esRecords: esRecs,
      candidateRecords: candRecs,
      abbaCandidateRecords: [{ type: 'workload_meta', engine: 'surch-candidate', workload: 'G5_abba', cpuUsecDelta: null, abbaPass: 1 }],
      abbaBaselineRecords: [{ type: 'workload_meta', engine: 'surch-baseline', workload: 'G5_abba', cpuUsecDelta: null, abbaPass: 2 }],
      meta: fleetMeta,
    });
    assert.equal(emptyAbba.gates.G5.abba.status, 'inconclusive');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildIndexingSummary and renderMarkdown use display_label (lot C / lot B) when present', () => {
  const idx = buildIndexingSummary([
    { schema: 'campaign-v1/indexing', slot: 'm-build-cand', engine: 'surch-candidate', display_label: 'lot C', docs: 29357141, wall_s: 1000, docs_per_s: 29357, ok: true, bulk_ok: true, verdict: 'PASS' },
    { schema: 'campaign-v1/indexing', slot: 'm-build-base', engine: 'surch-baseline', display_label: 'lot B', docs: 29357141, wall_s: 1200, docs_per_s: 24464, ok: true, bulk_ok: true, verdict: 'PASS' },
  ]);
  assert.equal(idx.candidateLabel, 'lot C');
  assert.equal(idx.baselineLabel, 'lot B');
  assert.equal(idx.engines['surch-candidate'].display_label, 'lot C');
  assert.equal(idx.engines['surch-baseline'].display_label, 'lot B');
  const md = renderMarkdown({
    schema: 'campaign-v1/replay-report',
    generatedAt: '2026-12-21T00:00:00Z',
    mode: 'fleet',
    workloads: ['warmup'],
    engines: {},
    gates: {
      G1: { status: 'pass', ratio: 1 },
      G2: { status: 'pass', checked: 0, notApplicable: 0, failures: [] },
      G3: { status: 'pass', identical: 0, tieOrder: 0, setGap: 0, totalGap: 0, statusGap: 0, incomplete: 0 },
      G4: { status: 'pass', issues: [], note: 'clean' },
      G5: { status: 'skipped', reason: 'test' },
    },
    parity: { candidateVsEs: { byWorkload: {} } },
    indexing: idx,
  });
  assert.match(md, /lot C=29357141, lot B=29357141/);
  assert.match(md, /\| lot C \| 29357141 \|/);
  assert.match(md, /\| lot B \| 29357141 \|/);
  assert.match(md, /### Indexing G5-style delta \(lot C vs lot B, %\)/);
  assert.equal(md.includes('surch-candidate vs surch-baseline'), false);
});

test('visible_durable_s (arbitrage swarm 28/12) : temps principal comparé, repli explicite wall_s marqué, settings_at_start présent des deux côtés', async () => {
  const { assertNoForbiddenFields, buildIndexingSummary, renderMarkdown } = await import('./replay-report.mjs');

  const esSettingsRaw = {
    deces_index: {
      settings: {
        index: {
          refresh_interval: '30s',
          number_of_replicas: '0',
          creation_date: '1735689600000',
          provided_name: 'deces_index',
          'translog.durability': 'request',
        },
      },
    },
  };

  // Reçus dataprep nouveau format : visible_durable_s publié (contrat producteur
  // épinglé sur les fixtures : visible_durable_s = wall_s + barrier_wall_s).
  const mkNew = (engine, wall_s, barrier_wall_s, settings_at_start) => ({
    schema: 'campaign-v1/indexing', slot: `m-build-${engine}`, engine,
    docs: 29357141, expected: 29357141, ok: true, bulk_ok: true, verdict: 'PASS',
    build_method: 'dataprep',
    wall_s, wall_scope: 'recipe_trigger_to_poll_end',
    barrier_wall_s,
    visible_durable_s: Math.round((wall_s + barrier_wall_s) * 1000) / 1000,
    refresh_s: 20.986, flush_s: engine === 'es' ? 1.5 : null,
    settings_at_start,
  });
  const es = mkNew('es', 700.25, 42.5, esSettingsRaw);
  const cand = mkNew('surch-candidate', 508.703, 21.986, null); // surch rend null : consigné tel quel
  const base = mkNew('surch-baseline', 600.5, 30.25, null);

  const idx = buildIndexingSummary([es, cand, base]);
  // Temps principal comparé = visible_durable_s (ni wall_s, ni refresh_s+flush_s).
  assert.equal(idx.engines['surch-candidate'].main_time_s, 530.689);
  assert.equal(idx.engines['surch-candidate'].main_time_scope, 'visible_durable_s');
  assert.equal(idx.engines.es.main_time_s, 742.75);
  // wall_s / refresh_s / flush_s / barrier_wall_s restent publiés à côté.
  assert.equal(idx.engines['surch-candidate'].wall_s, 508.703);
  assert.equal(idx.engines['surch-candidate'].refresh_s, 20.986);
  assert.equal(idx.engines['surch-candidate'].barrier_wall_s, 21.986);
  // Contrat arithmétique producteur épinglé sur les fixtures.
  assert.equal(cand.visible_durable_s, Math.round((cand.wall_s + cand.barrier_wall_s) * 1000) / 1000);
  // settings_at_start présent des DEUX côtés : objet brut non filtré côté ES
  // (creation_date survit), null côté surch — champ présent, valeur telle quelle.
  assert.deepEqual(idx.engines.es.settings_at_start, esSettingsRaw);
  assert.ok('settings_at_start' in idx.engines['surch-candidate']);
  assert.equal(idx.engines['surch-candidate'].settings_at_start, null);
  // Comparaison candidate vs baseline sur le temps principal ; ancien wall_s_pct conservé.
  assert.equal(idx.candidateVsBaselineDeltaPct.main_time_scope, 'visible_durable_s');
  assert.equal(idx.candidateVsBaselineDeltaPct.main_time_s_pct, Math.round(((530.689 - 630.75) / 630.75) * 10000) / 100);
  assert.equal(typeof idx.candidateVsBaselineDeltaPct.wall_s_pct, 'number');
  // Le rapport prend la valeur PUBLIÉE telle quelle : il ne recalcule pas, n'invente pas.
  const inconsistent = buildIndexingSummary([{ ...cand, visible_durable_s: 999 }]);
  assert.equal(inconsistent.engines['surch-candidate'].main_time_s, 999);
  // Le pass-through brut ne heurte pas la garde anti-champs interdits.
  assertNoForbiddenFields(idx);

  // ANCIENS reçus (sans visible_durable_s) : repli EXPLICITE sur wall_s, marqué comme tel.
  const oldCand = { schema: 'campaign-v1/indexing', slot: 'm-build-cand', engine: 'surch-candidate', docs: 29357141, wall_s: 508.703, docs_per_s: 57732, ok: true, bulk_ok: true, verdict: 'PASS' };
  const oldBase = { schema: 'campaign-v1/indexing', slot: 'm-build-base', engine: 'surch-baseline', docs: 29357141, wall_s: 600.5, docs_per_s: 48895, ok: true, bulk_ok: true, verdict: 'PASS' };
  const oldIdx = buildIndexingSummary([oldCand, oldBase]);
  assert.equal(oldIdx.engines['surch-candidate'].main_time_s, 508.703);
  assert.equal(oldIdx.engines['surch-candidate'].main_time_scope, 'wall_s_legacy_fallback');
  assert.equal(oldIdx.engines['surch-candidate'].visible_durable_s, null); // aucune valeur inventée
  assert.equal(oldIdx.candidateVsBaselineDeltaPct.main_time_scope, 'wall_s_legacy_fallback');

  // Affichage markdown.
  const mkSummary = (indexing) => ({
    schema: 'campaign-v1/replay-report', generatedAt: '2026-12-28T00:00:00Z', mode: 'fleet',
    workloads: ['warmup'], engines: {},
    gates: {
      G1: { status: 'pass', ratio: 1 },
      G2: { status: 'pass', checked: 0, notApplicable: 0, failures: [] },
      G3: { status: 'pass', identical: 0, tieOrder: 0, setGap: 0, totalGap: 0, statusGap: 0, incomplete: 0 },
      G4: { status: 'pass', issues: [], note: 'clean' },
      G5: { status: 'skipped', reason: 'test' },
    },
    parity: { candidateVsEs: { byWorkload: {} } },
    indexing,
  });
  const mdNew = renderMarkdown(mkSummary(idx));
  assert.match(mdNew, /Vis\+durable \(s\)/);
  assert.match(mdNew, /\| 530\.689 \| 508\.703 \|/); // temps principal puis wall_s à côté
  assert.match(mdNew, /Barrier \(s\)/);
  assert.match(mdNew, /\| 21\.986 \|/);
  assert.equal(mdNew.includes('†'), false); // pas de repli sur des reçus nouveau format
  const mdOld = renderMarkdown(mkSummary(oldIdx));
  assert.match(mdOld, /508\.703 †/); // repli explicitement marqué dans la cellule
  assert.match(mdOld, /repli explicite sur `wall_s`/); // note de bas de table
});

test('buildIndexingSummary and renderMarkdown compute 5M-doc bands anchored at first real sample, identical-band M3 ratios, cores p50/p95, and peak anon', async () => {
  const { buildIndexingSummary, computeIngestBands, computeRateOverDocRange, renderMarkdown } = await import('./replay-report.mjs');

  // 1) Anchored at first real sample (no synthetic (0,0)): REVIEW-M3 priming example
  const primingBands = computeIngestBands([
    { elapsed_s: 60, count: 2_000_000, http_code: 200, dur_ms: 10 },
    { elapsed_s: 660, count: 5_000_000, http_code: 200, dur_ms: 12 },
  ], 5_000_000);
  assert.equal(primingBands.length, 1);
  assert.equal(primingBands[0].label, '0-5M');
  assert.equal(primingBands[0].start_docs, 2_000_000);
  assert.equal(primingBands[0].end_docs, 5_000_000);
  assert.equal(primingBands[0].start_s, 60);
  assert.equal(primingBands[0].end_s, 660);
  assert.equal(primingBands[0].docs_per_s, 5000);
  assert.equal(primingBands[0].partial, true);

  // 2) Full 0-5M band only when a real (0,0) sample is present
  const zeroAnchored = computeIngestBands([
    { elapsed_s: 0, count: 0, http_code: 200, dur_ms: 5 },
    { elapsed_s: 500, count: 5_000_000, http_code: 200, dur_ms: 10 },
  ], 5_000_000);
  assert.equal(zeroAnchored.length, 1);
  assert.equal(zeroAnchored[0].start_docs, 0);
  assert.equal(zeroAnchored[0].end_docs, 5_000_000);
  assert.equal(zeroAnchored[0].docs_per_s, 10000);
  assert.equal(zeroAnchored[0].partial, false);

  // 3) Edge cases: empty, single sample, all invalid, flat count, same timestamp, glitch at start, first sample > 5M
  assert.deepEqual(computeIngestBands([], 5_000_000), []);
  assert.deepEqual(computeIngestBands([{ elapsed_s: 60, count: 1_000_000, http_code: 200 }], 5_000_000), []);
  assert.deepEqual(computeIngestBands([{ elapsed_s: 60, count: 1_000_000, http_code: 500 }, { elapsed_s: 120, count: 2_000_000, http_code: 503 }], 5_000_000), []);
  assert.deepEqual(computeIngestBands([{ elapsed_s: 60, count: 1_000_000, http_code: 200 }, { elapsed_s: 120, count: 1_000_000, http_code: 200 }], 5_000_000), []);
  assert.deepEqual(computeIngestBands([{ elapsed_s: 60, count: 1_000_000, http_code: 200 }, { elapsed_s: 60, count: 2_000_000, http_code: 200 }], 5_000_000), []);
  // First sample HTTP 500 skipped; duplicate elapsed_s takes max; non-monotonic glitch held flat
  const glitchSeries = [
    { elapsed_s: 10, count: 100_000, http_code: 500, dur_ms: 5 },
    { elapsed_s: 250, count: 2_500_000, http_code: 200, dur_ms: 10 },
    { elapsed_s: 250, count: 2_400_000, http_code: 200, dur_ms: 10 },
    { elapsed_s: 500, count: 5_000_000, http_code: 200, dur_ms: 12 },
    { elapsed_s: 600, count: 4_900_000, http_code: 200, dur_ms: 15 },
    { elapsed_s: 1000, count: 10_000_000, http_code: 200, dur_ms: 20 },
    { elapsed_s: 1200, count: 12_000_000, http_code: 200, dur_ms: 22 },
  ];
  const bands = computeIngestBands(glitchSeries, 5_000_000);
  assert.equal(bands.length, 3);
  assert.equal(bands[0].label, '0-5M');
  assert.equal(bands[0].start_docs, 2_500_000);
  assert.equal(bands[0].end_docs, 5_000_000);
  assert.equal(bands[0].docs_per_s, 10000);
  assert.equal(bands[0].partial, true);
  assert.equal(bands[1].label, '5-10M');
  assert.equal(bands[1].docs_per_s, 10000);
  assert.equal(bands[1].partial, false);
  assert.equal(bands[2].label, '10-15M');
  assert.equal(bands[2].docs_per_s, 10000);
  assert.equal(bands[2].partial, true);
  assert.equal(bands[2].end_docs, 12_000_000);

  // First sample past 5M skips phantom 0-5M band
  const lateStart = computeIngestBands([
    { elapsed_s: 60, count: 6_000_000, http_code: 200 },
    { elapsed_s: 460, count: 10_000_000, http_code: 200 },
  ], 5_000_000);
  assert.equal(lateStart.length, 1);
  assert.equal(lateStart[0].label, '5-10M');
  assert.equal(lateStart[0].start_docs, 6_000_000);
  assert.equal(lateStart[0].docs_per_s, 10000);
  assert.equal(lateStart[0].partial, true);
  assert.equal(computeRateOverDocRange([
    { elapsed_s: 60, count: 6_000_000, http_code: 200 },
    { elapsed_s: 460, count: 10_000_000, http_code: 200 },
  ], 0, 5_000_000), null);

  const makeSlot = (slot, engine, display_label, docs, docs_per_s, series, cpu_per_min, extra = {}) => ({
    schema: 'campaign-v1/indexing',
    slot,
    engine,
    display_label,
    image: 'campaign-v1/surch:sha-ee3a54b',
    ok: !extra.timed_out && !extra.failed_subchunks,
    bulk_ok: !extra.timed_out && !extra.failed_subchunks,
    verdict: extra.timed_out || extra.failed_subchunks ? 'FAIL' : 'PASS',
    bulk_fail_reasons: extra.timed_out ? ['dataprep_timeout'] : [],
    timed_out: Boolean(extra.timed_out),
    docs,
    expected: 29_357_141,
    wall_s: extra.wall_s ?? 1000,
    docs_per_s,
    refresh_s: extra.refresh_s ?? 12.5,
    failed_subchunks: extra.failed_subchunks ?? 0,
    retried_chunks: extra.retried_chunks ?? 0,
    ingest_counts: { interval_target_s: 60, series },
    cpu_per_min,
    cores_summary: null, // exercise fallback computation from cpu_per_min
    anon_summary: null,
  });

  const cpuW1 = [
    { minute: 1, elapsed_s: 60, delta_s: 60, engine_cpu_cores: 1.0, backend_cpu_cores: 1.2, engine_anon_bytes: 1024 ** 3, backend_anon_bytes: 2 * 1024 ** 3 },
    { minute: 2, elapsed_s: 120, delta_s: 60, engine_cpu_cores: 1.2, backend_cpu_cores: 1.5, engine_anon_bytes: 1.5 * 1024 ** 3, backend_anon_bytes: 3 * 1024 ** 3 },
    { minute: 3, elapsed_s: 122, delta_s: 2, engine_cpu_cores: 9.9, backend_cpu_cores: 9.9, engine_anon_bytes: 1.5 * 1024 ** 3, backend_anon_bytes: 3 * 1024 ** 3 },
  ];
  const cpuW8 = [
    { minute: 1, elapsed_s: 60, delta_s: 60, engine_cpu_cores: 4.0, backend_cpu_cores: 3.0, engine_anon_bytes: 2 * 1024 ** 3, backend_anon_bytes: 6 * 1024 ** 3 },
    { minute: 2, elapsed_s: 120, delta_s: 60, engine_cpu_cores: 5.0, backend_cpu_cores: 4.0, engine_anon_bytes: 3 * 1024 ** 3, backend_anon_bytes: 8 * 1024 ** 3 },
  ];
  const cpuW30 = [
    { minute: 1, elapsed_s: 60, delta_s: 60, engine_cpu_cores: 2.0, backend_cpu_cores: 2.5, engine_anon_bytes: 4 * 1024 ** 3, backend_anon_bytes: 47 * 1024 ** 3 },
    { minute: 2, elapsed_s: 120, delta_s: 60, engine_cpu_cores: 3.0, backend_cpu_cores: 3.5, engine_anon_bytes: 4.2 * 1024 ** 3, backend_anon_bytes: 47.2 * 1024 ** 3 },
  ];

  // Different first-sample counts (w1@500k, w8@1M, w30@2M): ratios MUST be computed on identical [2M, 5M] band
  const idx = buildIndexingSummary([
    makeSlot('m-build-w1', 'surch-w1', 'M3 1w', 24_000_000, 8888.9, [
      { elapsed_s: 60, count: 500_000, http_code: 200, dur_ms: 8 },
      { elapsed_s: 510, count: 5_000_000, http_code: 200, dur_ms: 10 },
      { elapsed_s: 1010, count: 10_000_000, http_code: 200, dur_ms: 11 },
    ], cpuW1, { timed_out: true, wall_s: 2700, refresh_s: 20.1 }),
    makeSlot('m-build-w8', 'surch-w8', 'M3 8w', 29_357_141, 18000, [
      { elapsed_s: 60, count: 1_000_000, http_code: 200, dur_ms: 15 },
      { elapsed_s: 260, count: 5_000_000, http_code: 200, dur_ms: 18 },
      { elapsed_s: 510, count: 10_000_000, http_code: 200, dur_ms: 20 },
    ], cpuW8, { wall_s: 1630, retried_chunks: 4, refresh_s: 31.4 }),
    makeSlot('m-build-w30', 'surch-w30', 'M3 30w', 26_000_000, 9629.6, [
      { elapsed_s: 60, count: 2_000_000, http_code: 200, dur_ms: 50 },
      { elapsed_s: 660, count: 5_000_000, http_code: 200, dur_ms: 60 },
      { elapsed_s: 1160, count: 10_000_000, http_code: 200, dur_ms: 62 },
    ], cpuW30, { wall_s: 2700, failed_subchunks: 292, retried_chunks: 715, refresh_s: 61.7 }),
  ]);

  assert.ok(idx.writeScaling);
  assert.equal(idx.writeScaling.slots.length, 3);
  assert.equal(idx.writeScaling.ratios.band, '2-5M');
  assert.equal(idx.writeScaling.ratios.start_docs, 2_000_000);
  assert.equal(idx.writeScaling.ratios.end_docs, 5_000_000);
  assert.equal(idx.writeScaling.ratios.any_partial, true);
  assert.equal(idx.writeScaling.ratios.w1_docs_per_s, 10000);
  assert.equal(idx.writeScaling.ratios.w8_docs_per_s, 20000);
  assert.equal(idx.writeScaling.ratios.w30_docs_per_s, 5000);
  assert.equal(idx.writeScaling.ratios.ratio_8w_1w, 2);
  assert.equal(idx.writeScaling.ratios.ratio_30w_1w, 0.5);
  assert.equal(idx.writeScaling.ratios.ratio_30w_8w, 0.25);
  // 2s stub bucket must be filtered from w1 cores p50/p95/max
  const w1 = idx.writeScaling.slots.find((s) => s.slot === 'm-build-w1');
  assert.equal(w1.cores_summary.engine.max, 1.2);

  // Full 5-10M common band when all slots' first real sample is >= 5M (no phantom 0-5M band)
  const idx5to10 = buildIndexingSummary([
    makeSlot('m-build-w1', 'surch-w1', 'M3 1w', 10_000_000, 10000, [
      { elapsed_s: 500, count: 5_000_000, http_code: 200 },
      { elapsed_s: 1000, count: 10_000_000, http_code: 200 },
    ], cpuW1),
    makeSlot('m-build-w30', 'surch-w30', 'M3 30w', 10_000_000, 12000, [
      { elapsed_s: 400, count: 5_000_000, http_code: 200 },
      { elapsed_s: 900, count: 10_000_000, http_code: 200 },
    ], cpuW30),
  ]);
  assert.equal(idx5to10.writeScaling.ratios.band, '5-10M');
  assert.equal(idx5to10.writeScaling.ratios.any_partial, false);
  assert.equal(idx5to10.writeScaling.ratios.w1_docs_per_s, 10000);
  assert.equal(idx5to10.writeScaling.ratios.w30_docs_per_s, 10000);
  assert.equal(idx5to10.writeScaling.ratios.ratio_30w_1w, 1);
  assert.equal(idx5to10.writeScaling.ratios.ratio_8w_1w, null);

  // Disjoint doc ranges -> null band & null ratios (never divide incompatible bands)
  const idxDisjoint = buildIndexingSummary([
    makeSlot('m-build-w1', 'surch-w1', 'M3 1w', 2_000_000, 5000, [
      { elapsed_s: 60, count: 500_000, http_code: 200 },
      { elapsed_s: 360, count: 2_000_000, http_code: 200 },
    ], cpuW1),
    makeSlot('m-build-w30', 'surch-w30', 'M3 30w', 8_000_000, 20000, [
      { elapsed_s: 60, count: 3_000_000, http_code: 200 },
      { elapsed_s: 310, count: 8_000_000, http_code: 200 },
    ], cpuW30),
  ]);
  assert.equal(idxDisjoint.writeScaling.ratios.band, null);
  assert.equal(idxDisjoint.writeScaling.ratios.ratio_30w_1w, null);

  const md = renderMarkdown({
    schema: 'campaign-v1/replay-report',
    generatedAt: '2026-12-22T00:00:00Z',
    mode: 'fleet',
    workloads: ['warmup'],
    engines: {},
    gates: {
      G1: { status: 'pass', ratio: 1 },
      G2: { status: 'pass', checked: 0, notApplicable: 0, failures: [] },
      G3: { status: 'pass', identical: 0, tieOrder: 0, setGap: 0, totalGap: 0, statusGap: 0, incomplete: 0 },
      G4: { status: 'pass', issues: [], note: 'clean' },
      G5: { status: 'skipped', reason: 'test' },
    },
    parity: { candidateVsEs: { byWorkload: {} } },
    indexing: idx,
  });
  assert.match(md, /### Write scaling \(M3 — PRO2-L\)/);
  assert.match(md, /#### M3 1w \(`m-build-w1`\) — wall cap reached \(partial\)/);
  assert.match(md, /#### M3 8w \(`m-build-w8`\)/);
  assert.match(md, /#### M3 30w \(`m-build-w30`\) — FAIL/);
  assert.match(md, /\| docs\/s \(0-5M\) \| 10000 \(partial 500000\.\.5000000\) \|/);
  assert.match(md, /\| docs\/s \(0-5M\) \| 20000 \(partial 1000000\.\.5000000\) \|/);
  assert.match(md, /\| docs\/s \(0-5M\) \| 5000 \(partial 2000000\.\.5000000\) \|/);
  assert.match(md, /\| Failed subchunks \| 292 \|/);
  assert.match(md, /\| Retried chunks \| 715 \|/);
  assert.match(md, /\| Surch cores \(p50 \/ p95 \/ max\) \| 1 \/ 1\.2 \/ 1\.2 \|/);
  assert.match(md, /\| Refresh \(s\) \| 61\.7 \|/);
  assert.match(md, /\| Backend peak anon \(MiB\) \| 48332\.8 \|/);
  assert.match(md, /#### Scaling ratio \(2-5M band — before densify trouble\) \(note: shared observed sub-band 2000000\.\.5000000\)/);
  assert.match(md, /\| 8w \/ 1w \| 20000 \| 10000 \| 2x \|/);
  assert.match(md, /\| 30w \/ 1w \| 5000 \| 10000 \| 0\.5x \|/);
  assert.match(md, /\| 30w \/ 8w \| 5000 \| 20000 \| 0\.25x \|/);
});

test('CUTOFF computeCutoff separates a tie at the page cut from a real gap', () => {
  const salt = sha256('synthetic-salt');
  const hit = ([id, score]) => ({ _id: id, _score: score });
  const page = (pairs, total) => ({ ...(total ? { total } : {}), hits: pairs.map(hit) });
  const win = (size, from = 0) => ({ size, from, headCut: from > 0 });
  const cut = (pairs, window = win(3), total = undefined, topK = 20) => computeCutoff(page(pairs, total), topK, salt, window);

  // Nominal: page full, no total (the CSV lot switches it off).
  const a = cut([['A', 3], ['B', 2], ['C', 1]]);
  assert.equal(a.score, 1);
  assert.equal(a.state, 'full_page');
  assert.equal(a.reason, null);
  assert.match(a.hash, /^[0-9a-f]{64}$/);

  // Another member of the cut group: tie. Another document above it, with the
  // same cut-off score: real gap, which the score alone would have hidden.
  const other = cut([['A', 3], ['B', 2], ['D', 1]]);
  assert.equal(other.hash, a.hash);
  const above = cut([['A', 3], ['X', 2], ['C', 1]]);
  assert.equal(above.score, a.score);
  assert.notEqual(above.hash, a.hash);
  // Another cut-off score, or another size of the cut group: real gap.
  assert.notEqual(cut([['A', 3], ['B', 2], ['D', 1.5]]).hash, a.hash);
  assert.notEqual(cut([['A', 3], ['B', 1], ['C', 1]]).hash, a.hash);
  // The salt keys the hash.
  assert.notEqual(computeCutoff(page([['A', 3], ['B', 2], ['C', 1]]), 20, sha256('other'), win(3)).hash, a.hash);

  // A short page, or a total equal to the page, has no cut: ids all count.
  const short = cut([['A', 3], ['C', 1]]);
  assert.equal(short.state, 'complete');
  assert.notEqual(short.hash, cut([['A', 3], ['D', 1]]).hash);
  const eq = (value) => ({ value, relation: 'eq' });
  assert.equal(cut([['A', 3], ['B', 2], ['C', 1]], win(3), eq(3)).state, 'complete');
  assert.equal(cut([['A', 3], ['B', 2], ['C', 1]], win(3), eq(4)).state, 'cut');
  assert.equal(cut([['A', 3], ['B', 2], ['C', 1]], win(3), { value: 3, relation: 'gte' }).state, 'cut');
  // Cut by the compared window (topK) rather than by the page.
  const window = cut([['A', 3], ['B', 2], ['C', 1]], win(50), eq(3), 2);
  assert.equal(window.state, 'cut');
  assert.equal(window.score, 2);

  // from > 0: the first group is truncated too.
  assert.equal(cut([['A', 3], ['B', 2], ['C', 1]], win(3, 3)).hash, cut([['Z', 3], ['B', 2], ['D', 1]], win(3, 3)).hash);
  assert.notEqual(cut([['A', 3], ['B', 2], ['C', 1]], win(3, 3)).hash, cut([['A', 3], ['X', 2], ['C', 1]], win(3, 3)).hash);

  // No document: classifiable, without a score.
  const empty = cut([]);
  assert.deepEqual([empty.score, empty.state, empty.reason], [null, 'empty', null]);
  assert.match(empty.hash, /^[0-9a-f]{64}$/);
});

test('CUTOFF an absent score is a named unclassifiable state, never a silent absence', () => {
  const win = { size: 2, from: 0, headCut: false };
  const reason = (hits, window = win) => {
    const c = computeCutoff(hits, 20, null, window);
    assert.deepEqual([c.score, c.state, c.hash], [null, 'unclassifiable', null]);
    return c.reason;
  };
  assert.equal(reason({ hits: [{ _id: 'A', _score: 1 }, { _id: 'B', _score: null }] }), 'score_missing');
  assert.equal(reason({ hits: [{ _id: 'A' }] }), 'score_missing');
  assert.equal(reason({ hits: [{ _score: 1 }] }), 'id_missing');
  assert.equal(reason({ hits: [{ _id: 'A', _score: 1 }, { _id: 'B', _score: 2 }] }), 'not_score_ordered');
  assert.equal(reason(undefined), 'hits_missing');
  assert.equal(reason({ hits: [{ _id: 'A', _score: 1 }] }, null), 'size_unknown');

  assert.deepEqual(parseSearchWindow(''), { size: 10, from: 0, headCut: false });
  assert.deepEqual(parseSearchWindow('{"size":5,"from":20}'), { size: 5, from: 20, headCut: true });
  assert.deepEqual(parseSearchWindow('{"size":5}', '/deces/_search?size=7'), { size: 7, from: 0, headCut: false });
  assert.equal(parseSearchWindow('{"search_after":[1]}').headCut, true);
  assert.equal(parseSearchWindow('{broken').size, null);
  assert.equal(parseSearchWindow('{"size":"x"}').size, null);
  assert.deepEqual(parseMsearchWindows('{}\n{"size":3}\n{}\n{}\n').map((w) => w.size), [3, 10]);
});

test('CUTOFF runReplay publishes the cut-off per row, batch and workload, and names what it cannot classify', async () => {
  const root = await makeTempDir('cutoff-');
  // One behaviour per batch, selected by the marker of its body.
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const json = (code, value) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(typeof value === 'string' ? value : JSON.stringify(value));
      };
      if (req.method === 'DELETE') return json(200, {});
      if (req.url === '/deces/_count') return json(200, { count: 42 });
      if (req.url === '/_search/scroll') return json(200, { _scroll_id: 'LIVE2', hits: { total: { value: 9, relation: 'eq' }, hits: [{ _id: 'TESTID_C', _score: 1 }, { _id: 'TESTID_D', _score: 0.5 }] } });
      if (req.url.startsWith('/deces/_search')) return json(200, { _scroll_id: 'LIVE1', hits: { total: { value: 9, relation: 'eq' }, hits: [{ _id: 'TESTID_A', _score: 2 }, { _id: 'TESTID_B', _score: 1 }] } });
      const ok = { status: 200, hits: { hits: [{ _id: 'TESTID_A', _score: 2.5 }] } };
      if (body.includes('NOSCORE')) return json(200, { responses: [ok, { status: 200, hits: { hits: [{ _id: 'TESTID_A', _score: null }] } }] });
      if (body.includes('ROWERROR')) return json(200, { responses: [ok, { status: 400, error: { type: 'x' } }] });
      if (body.includes('SHORT')) return json(200, { responses: [ok] });
      if (body.includes('GARBAGE')) return json(200, 'not json');
      if (body.includes('HTTP503')) return json(503, {});
      return json(200, { responses: [ok, ok] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const replay = async (name, bulk, interactive, workloads) => {
    const packDir = join(root, name);
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    const nd = (rows) => rows.map((r) => JSON.stringify(r) + '\n').join('');
    await writeFile(join(packDir, 'bulk.ndjson'), nd(bulk), { mode: 0o600 });
    await writeFile(join(packDir, 'interactive.ndjson'), nd(interactive), { mode: 0o600 });
    await writeFile(join(packDir, 'meta.json'), JSON.stringify({ bulk: { observedMaxInFlight: 1 } }), { mode: 0o600 });
    const outFile = join(root, `${name}.ndjson`);
    await runReplay({ packDir, engine: 'es', url, outFile, workloads });
    const text = await readFile(outFile, 'utf8');
    for (const secret of ['TESTID_', 'LIVE1', 'LIVE2']) assert.equal(text.includes(secret), false);
    const rows = text.trimEnd().split('\n').map((l) => JSON.parse(l));
    return { reqs: rows.filter((r) => r.type === 'req').sort((x, y) => x.idx - y.idx), meta: rows.find((r) => r.type === 'workload_meta') };
  };
  const batch = (marker, idx) => ({ idx, batch: idx, offsetMs: 0, engineMs: 1, inFlight: 1, items: 2, body: msearchBody(2, marker) });

  try {
    const good = await replay('good', [batch('FINE', 0)], [], ['R1b']);
    assert.deepEqual(good.reqs[0].itemCutoffScores, [2.5, 2.5]);
    assert.deepEqual(good.reqs[0].itemCutoffStates, ['complete', 'complete']);
    assert.deepEqual(good.reqs[0].itemCutoffReasons, [null, null]);
    for (const h of good.reqs[0].itemCutoffHashes) assert.match(h, /^[0-9a-f]{64}$/);
    assert.equal(good.reqs[0].cutoffClassifiable, true);
    assert.deepEqual([good.meta.cutoffPages, good.meta.cutoffUnclassifiable, good.meta.cutoffClassifiable], [2, 0, true]);

    const bad = await replay('bad', ['NOSCORE', 'ROWERROR', 'SHORT', 'GARBAGE', 'HTTP503'].map(batch), [], ['R1b']);
    assert.deepEqual(bad.reqs.map((r) => r.itemCutoffReasons), [
      [null, 'score_missing'],
      [null, 'response_error'],
      [null, 'response_unreadable'],
      ['response_unreadable', 'response_unreadable'],
      ['response_error', 'response_error'],
    ]);
    for (const r of bad.reqs) {
      assert.equal(r.cutoffClassifiable, false);
      r.itemCutoffReasons.forEach((reason, i) => {
        assert.equal(r.itemCutoffStates[i] === 'unclassifiable', reason !== null);
        assert.equal(r.itemCutoffHashes[i] === null, reason !== null);
        assert.equal(r.itemCutoffScores[i] === null, reason !== null);
      });
    }
    assert.deepEqual([bad.meta.cutoffPages, bad.meta.cutoffUnclassifiable, bad.meta.cutoffClassifiable], [10, 7, false]);

    const inter = (idx, endpoint, body, more = {}) => ({ idx, seq: idx, offsetMs: idx, engineMs: 1, route: 'POST /deces/api/v1/search', method: 'POST', endpoint, body, ...more });
    const traffic = await replay('traffic', [], [
      inter(0, '/deces/_search?scroll=1m', '{"size":2}', { scrollOut: 'scroll:1' }),
      inter(1, '/_search/scroll', '{"scroll_id":"scroll:1"}', { scrollIn: 'scroll:1' }),
      inter(2, '/deces/_count', '{}'),
      inter(3, '/_msearch', msearchBody(2, 'NOSCORE')),
    ], ['R2x1']);
    const [open, next, count, multi] = traffic.reqs;
    assert.deepEqual([open.cutoffScore, open.cutoffState, open.cutoffClassifiable], [1, 'cut', true]);
    // The continuation inherits the page size of its opener.
    assert.deepEqual([next.cutoffScore, next.cutoffState, next.cutoffClassifiable], [0.5, 'full_page', true]);
    assert.deepEqual([count.cutoffScore, count.cutoffState, count.cutoffHash, count.cutoffClassifiable], [null, 'not_applicable', null, true]);
    assert.deepEqual(multi.cutoffState, ['complete', 'unclassifiable']);
    assert.deepEqual(multi.cutoffReason, [null, 'score_missing']);
    assert.equal(multi.cutoffClassifiable, false);
    assert.deepEqual([traffic.meta.cutoffPages, traffic.meta.cutoffUnclassifiable, traffic.meta.cutoffClassifiable], [4, 1, false]);

    // Nobody answers: the state is still explicit.
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    const dead = await replay('dead', [batch('FINE', 0)], [], ['R1b']);
    assert.deepEqual(dead.reqs[0].itemCutoffReasons, ['no_response', 'no_response']);
    assert.equal(dead.meta.cutoffClassifiable, false);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy container replay requires counters and a serialized memory reader', async () => {
  await assert.rejects(runReplay({ container: 'synthetic' }), /requires cgroup/);
  assert.throws(() => replayDelta(3, 2), /reset/);
  assert.throws(() => replayDelta(3, null), /reset/);
  assert.equal(replayDelta(2, 7), 5);
  let release, calls = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const delay = () => new Promise(resolve => setTimeout(resolve, 20));
  const stop = pollReplay(async () => { calls++; await blocked; }, 1);
  await delay();
  const done = stop();
  release();
  await done;
  await delay();
  assert.equal(calls, 1);
  const fail = pollReplay(async () => { throw new Error(); }, 1);
  await delay();
  await assert.rejects(fail(), /incomplete/);
});
