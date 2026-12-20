#!/usr/bin/env node
// replay-prepare.mjs — workstation-only converter from private production
// capture window(s) (v2 format from d784f3d5) into an unencrypted replay pack.
//
// Input:  one or more window-<12> directories (mode 0700, .window.json and
//         <sha256>.ndjson files mode 0600) + selected bulk job sha256.
// Output: a mode-0700 pack directory with mode-0600 files:
//           - bulk.ndjson        (selected job batches in order)
//           - interactive.ndjson (all captured interactive requests; scroll_id
//                                 replaced by symbolic tokens scroll:<n>)
//           - meta.json          (value-free counts, shapes, route counts,
//                                 offset spans, sha256s; zero query values)
//
// Never prints query values, request bodies, or scroll IDs to stdout/stderr.
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOW_NAME_RE = /^window-[a-zA-Z0-9]{12}$/;
const SEGMENT_NAME_RE = /^[a-f0-9]{64}\.ndjson$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ROUTE_RE = /^(GET|POST|HEAD) \/deces\/api\/v1\/(search|id\/:id|agg|updated|version)$/;
const ENDPOINT_RE = /^\/[a-zA-Z0-9_./-]+(?:\?[^\s#]+)?$/;
const MAX_SEGMENT_BYTES = 1024 * 1024;
const BATCH_MAX_ITEMS = 50;

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

const isPrivateFile = (stat) =>
  stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600;

const isPrivateDir = (stat) =>
  stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700;

const isSafeInt = (v) => Number.isSafeInteger(v) && v >= 0;

const BULK_STAT_KEYS = [
  'eligible', 'sampled', 'writesOk',
  'busySkips', 'oversizeDrops', 'engineFailures', 'representationFailures', 'writeErrors', 'lostMarkers',
];
const BULK_LOSS_KEYS = [
  'busySkips', 'oversizeDrops', 'engineFailures', 'representationFailures', 'writeErrors', 'lostMarkers',
];
const SEARCH_STAT_KEYS = [
  'eligible', 'sampled', 'writesOk',
  'busySkips', 'oversizeDrops', 'engineFailures', 'representationFailures', 'writeErrors',
  'scrollOverlap', 'scrollInFlight',
];
const SEARCH_DROP_KEYS = [
  'busySkips', 'oversizeDrops', 'representationFailures', 'writeErrors',
];

export function parseJsonSafe(text, context = 'JSON input') {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${context}`);
    }
    throw new Error(`Failed to parse ${context}`);
  }
}

function formatCliError(err) {
  if (!err) return 'failed';
  if (err instanceof SyntaxError) return 'Invalid JSON input';
  const msg = typeof err.message === 'string' ? err.message : 'failed';
  return msg.replace(/[\r\n]+/g, ' ').slice(0, 240);
}

function readStatBucket(obj, keys, label) {
  const out = {};
  for (const key of keys) {
    const val = obj?.[key];
    if (val === undefined) {
      out[key] = 0;
    } else if (isSafeInt(val)) {
      out[key] = val;
    } else {
      throw new Error(`Invalid ${label} stats counter: ${key}`);
    }
  }
  return out;
}

function isJsonObject(part) {
  try {
    const val = JSON.parse(part);
    return val !== null && typeof val === 'object' && !Array.isArray(val);
  } catch {
    return false;
  }
}

export function isReplayableMsearch(body, expectedItems) {
  if (typeof body !== 'string' || !body.endsWith('\n')) return false;
  const parts = body.slice(0, -1).split('\n');
  if (parts.length % 2 !== 0) return false;
  if (expectedItems !== undefined && parts.length !== expectedItems * 2) return false;
  return parts.every(isJsonObject);
}

function validWindowBinding(binding, dirPath) {
  if (!binding || typeof binding !== 'object') throw new Error('Invalid .window.json');
  const { windowId, since, until, series } = binding;
  if (!WINDOW_NAME_RE.test(windowId) || basename(dirPath) !== windowId) {
    throw new Error('Window directory name does not match windowId');
  }
  if (!series || typeof series !== 'string') throw new Error('Missing window series');
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) {
    throw new Error('Invalid window time bounds');
  }
  return { windowId, sinceMs, untilMs, series };
}

function endpointPath(endpoint) {
  const idx = endpoint.indexOf('?');
  return idx === -1 ? endpoint : endpoint.slice(0, idx);
}

function computeInFlight(batches) {
  // batches: array of { startMs, endMs }. For each batch, count how many
  // batches of the selected job are active at startMs (inclusive of self).
  let maxInFlight = 0;
  const result = batches.map((b) => {
    let count = 0;
    for (const other of batches) {
      if (other.startMs <= b.startMs && other.endMs > b.startMs) count++;
    }
    if (count === 0) count = 1; // zero-duration batch still counts itself
    if (count > maxInFlight) maxInFlight = count;
    return count;
  });
  return { perBatch: result, maxInFlight };
}

function replaceScrollIdInBody(body, token) {
  const parsed = parseJsonSafe(body, 'scroll continuation body');
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid scroll continuation body');
  }
  parsed.scroll_id = token;
  return JSON.stringify(parsed);
}

async function loadWindow(dirPath, { allowRelaxedMode = false } = {}) {
  const absDir = resolve(dirPath);
  const dirStat = await lstat(absDir);
  if (!dirStat.isDirectory()) throw new Error('Window path is not a directory');
  if (!allowRelaxedMode && !isPrivateDir(dirStat)) {
    throw new Error('Window directory must be owned by current user with mode 0700');
  }
  const bindingPath = join(absDir, '.window.json');
  const bindingStat = await lstat(bindingPath);
  if (!bindingStat.isFile()) throw new Error('Missing .window.json file');
  if (!allowRelaxedMode && !isPrivateFile(bindingStat)) {
    throw new Error('.window.json must be owned by current user with mode 0600');
  }
  const binding = validWindowBinding(parseJsonSafe(await readFile(bindingPath, 'utf8'), '.window.json'), absDir);

  const records = [];
  const names = (await readdir(absDir)).sort();
  for (const name of names) {
    if (!SEGMENT_NAME_RE.test(name)) continue;
    const filePath = join(absDir, name);
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > MAX_SEGMENT_BYTES) {
      throw new Error('Invalid segment file');
    }
    if (!allowRelaxedMode && !isPrivateFile(stat)) {
      throw new Error('Segment file must be owned by current user with mode 0600');
    }
    const raw = await readFile(filePath);
    if (`${sha256Hex(raw)}.ndjson` !== name) {
      throw new Error('Segment sha256 mismatch');
    }
    const text = raw.toString('utf8').trimEnd();
    if (!text) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const entry = parseJsonSafe(lines[i], `segment ${name} line ${i + 1}`);
      if (entry.v !== 2 || entry.series !== binding.series || !isSafeInt(entry.recordSeq)) {
        throw new Error('Invalid capture record envelope');
      }
      const atMs = Date.parse(entry.at);
      if (!Number.isFinite(atMs) || atMs < binding.sinceMs || atMs >= binding.untilMs) {
        throw new Error('Capture record timestamp out of window bounds');
      }
      records.push({ entry, atMs, series: binding.series, windowId: binding.windowId });
    }
  }
  return { binding, records };
}

export async function prepareReplay({
  windows,
  jobSha256,
  outDir,
  allowIncomplete = false,
  allowRelaxedMode = false,
}) {
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new Error('At least one --window directory is required');
  }
  if (!SHA256_RE.test(jobSha256)) {
    throw new Error('--job must be a 64-character lowercase hex sha256');
  }
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('--out directory is required');
  }

  const bulkRaw = [];
  const searchRaw = [];
  const statsBySeries = new Map();
  let statsRecords = 0;
  let jobEndRows = null;
  let jobEndSeen = false;
  const jobSpanBySeries = new Map();
  let windowCount = 0;

  const touchJobSpan = (series, startMs, endMs) => {
    const existing = jobSpanBySeries.get(series);
    if (!existing) {
      jobSpanBySeries.set(series, { minStartMs: startMs, maxEndMs: endMs });
    } else {
      if (startMs < existing.minStartMs) existing.minStartMs = startMs;
      if (endMs > existing.maxEndMs) existing.maxEndMs = endMs;
    }
  };

  for (const winDir of windows) {
    const { records } = await loadWindow(winDir, { allowRelaxedMode });
    windowCount++;
    for (const rec of records) {
      const { entry, atMs, series } = rec;
      if (entry.type === 'stats') {
        const bulkStats = readStatBucket(entry, BULK_STAT_KEYS, 'bulk');
        const hasSearch = entry.search !== undefined && entry.search !== null;
        if (hasSearch && (typeof entry.search !== 'object' || Array.isArray(entry.search))) {
          throw new Error('Invalid search stats object');
        }
        const searchStats = hasSearch ? readStatBucket(entry.search, SEARCH_STAT_KEYS, 'search') : null;
        let list = statsBySeries.get(series);
        if (!list) {
          list = [];
          statsBySeries.set(series, list);
        }
        list.push({ recordSeq: entry.recordSeq, atMs, bulk: bulkStats, search: searchStats });
        statsRecords++;
      } else if (entry.type === 'capture' && entry.jobId === jobSha256) {
        if (!Number.isSafeInteger(entry.batch) || entry.batch < 0) {
          throw new Error('Invalid bulk batch index');
        }
        if (!Number.isSafeInteger(entry.items) || entry.items < 1 || entry.items > BATCH_MAX_ITEMS) {
          throw new Error('Invalid bulk batch item count');
        }
        if (!Number.isFinite(entry.engineMs) || entry.engineMs < 0) {
          throw new Error('Invalid bulk batch engineMs');
        }
        if (!isReplayableMsearch(entry.body, entry.items)) {
          throw new Error('Invalid bulk _msearch body');
        }
        const startMs = atMs - entry.engineMs;
        touchJobSpan(series, startMs, atMs);
        bulkRaw.push({
          batch: entry.batch,
          items: entry.items,
          atMs,
          startMs,
          endMs: atMs,
          engineMs: entry.engineMs,
          attempt: entry.attempt ?? 1,
          transportRetries: entry.transportRetries ?? 0,
          body: entry.body,
          series,
        });
      } else if (entry.type === 'jobEnd' && entry.jobId === jobSha256) {
        if (jobEndSeen) throw new Error('Duplicate jobEnd marker for selected job');
        if (!Number.isSafeInteger(entry.rows) || entry.rows < 1) {
          throw new Error('Invalid jobEnd row count');
        }
        touchJobSpan(series, atMs, atMs);
        jobEndSeen = true;
        jobEndRows = entry.rows;
      } else if (entry.type === 'search') {
        if (!Number.isFinite(entry.engineMs) || entry.engineMs < 0) {
          throw new Error('Invalid search engineMs');
        }
        if (typeof entry.route !== 'string' || !ROUTE_RE.test(entry.route)) {
          throw new Error('Invalid search route');
        }
        if (typeof entry.endpoint !== 'string' || !ENDPOINT_RE.test(entry.endpoint)) {
          throw new Error('Invalid search endpoint');
        }
        if (typeof entry.method !== 'string' || typeof entry.body !== 'string') {
          throw new Error('Invalid search method or body');
        }
        if (!Number.isInteger(entry.status) || (entry.status !== 0 && (entry.status < 100 || entry.status > 599))) {
          throw new Error('Invalid search status');
        }
        if (!isSafeInt(entry.seq)) {
          throw new Error('Invalid search seq');
        }
        const path = endpointPath(entry.endpoint);
        if (path === '/_search/scroll') {
          if (entry.method !== 'POST' || typeof entry.cursorIn !== 'string' || !SHA256_RE.test(entry.cursorIn)) {
            throw new Error('Invalid scroll continuation record');
          }
          const parsed = parseJsonSafe(entry.body, 'scroll continuation record');
          const expectedDigest = sha256Hex(`${series}\0${parsed?.scroll_id}`);
          if (typeof parsed?.scroll_id !== 'string' || expectedDigest !== entry.cursorIn) {
            throw new Error('Scroll continuation cursorIn digest mismatch');
          }
        }
        searchRaw.push({
          seq: entry.seq,
          atMs,
          startMs: atMs - entry.engineMs,
          engineMs: entry.engineMs,
          route: entry.route,
          method: entry.method,
          endpoint: entry.endpoint,
          status: entry.status,
          hits: entry.hits === null || entry.hits === undefined ? null : entry.hits,
          cursorIn: entry.cursorIn ?? null,
          cursorOut: entry.cursorOut ?? null,
          body: entry.body,
          series,
        });
      }
    }
  }

  if (bulkRaw.length === 0) {
    throw new Error('No bulk batches found for the selected job sha256');
  }

  // Aggregate capture stats (value-free counts) and refuse when bulk losses
  // occurred for the selected job.
  const bulkTotals = Object.fromEntries(BULK_STAT_KEYS.map((k) => [k, 0]));
  const searchTotals = Object.fromEntries(SEARCH_STAT_KEYS.filter((k) => k !== 'scrollInFlight').map((k) => [k, 0]));
  let scrollInFlightMax = 0;
  let searchStatsPresent = false;
  const selectedJobBulkLosses = Object.fromEntries(BULK_LOSS_KEYS.map((k) => [k, 0]));

  for (const [series, snapshots] of statsBySeries.entries()) {
    snapshots.sort((a, b) => a.recordSeq - b.recordSeq);
    // Validate monotonicity within each series and accumulate latest totals.
    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1];
      const cur = snapshots[i];
      for (const k of BULK_STAT_KEYS) {
        if (cur.bulk[k] < prev.bulk[k]) {
          throw new Error(`Non-monotonic bulk capture stats counter: ${k}`);
        }
      }
      if (cur.search && prev.search) {
        for (const k of SEARCH_STAT_KEYS) {
          if (k === 'scrollInFlight') continue;
          if (cur.search[k] < prev.search[k]) {
            throw new Error(`Non-monotonic search capture stats counter: ${k}`);
          }
        }
      }
    }
    const latest = snapshots[snapshots.length - 1];
    for (const k of BULK_STAT_KEYS) bulkTotals[k] += latest.bulk[k];
    for (const snap of snapshots) {
      if (snap.search && snap.search.scrollInFlight > scrollInFlightMax) {
        scrollInFlightMax = snap.search.scrollInFlight;
      }
    }
    const latestSearch = [...snapshots].reverse().find((s) => s.search !== null)?.search ?? null;
    if (latestSearch) {
      searchStatsPresent = true;
      for (const k of SEARCH_STAT_KEYS) {
        if (k === 'scrollInFlight') continue;
        searchTotals[k] += latestSearch[k];
      }
    }

    const span = jobSpanBySeries.get(series);
    if (span) {
      let before = null;
      let after = null;
      for (const snap of snapshots) {
        if (snap.atMs < span.minStartMs) before = snap;
        else if (after === null && snap.atMs >= span.maxEndMs) after = snap;
      }
      if (after === null) after = snapshots[snapshots.length - 1];
      if (!before || after.recordSeq > before.recordSeq) {
        for (const k of BULK_LOSS_KEYS) {
          selectedJobBulkLosses[k] += after.bulk[k] - (before ? before.bulk[k] : 0);
        }
      }
    }
  }

  const bulkLossesTotal = BULK_LOSS_KEYS.reduce((s, k) => s + bulkTotals[k], 0);
  const selectedJobLossesTotal = BULK_LOSS_KEYS.reduce((s, k) => s + selectedJobBulkLosses[k], 0);
  const searchDropsTotal = SEARCH_DROP_KEYS.reduce((s, k) => s + searchTotals[k], 0);

  if (selectedJobLossesTotal > 0) {
    const detail = BULK_LOSS_KEYS.map((k) => `${k}=${selectedJobBulkLosses[k]}`).join(', ');
    throw new Error(`Refusing to prepare replay pack: selected bulk job has capture losses (${detail})`);
  }

  // Deduplicate/validate bulk batches in batch order.
  bulkRaw.sort((a, b) => a.batch - b.batch);
  const seenBatches = new Set();
  let totalRows = 0;
  for (const b of bulkRaw) {
    if (seenBatches.has(b.batch)) throw new Error('Duplicate bulk batch index');
    seenBatches.add(b.batch);
    totalRows += b.items;
  }
  if (!allowIncomplete && jobEndSeen) {
    const expectedBatches = Math.ceil(jobEndRows / BATCH_MAX_ITEMS);
    if (bulkRaw.length !== expectedBatches || totalRows !== jobEndRows) {
      throw new Error('Selected bulk job is incomplete relative to jobEnd');
    }
    for (let i = 0; i < bulkRaw.length; i++) {
      if (bulkRaw[i].batch !== i) throw new Error('Selected bulk job has missing batch index');
    }
  }

  // Sort interactive requests by start time, then seq, then series.
  searchRaw.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.series !== b.series) return a.series < b.series ? -1 : 1;
    return a.seq - b.seq;
  });

  // Compute shared window origin so every relative offset is >= 0 and R3
  // preserves exact bulk-vs-interactive alignment.
  let originMs = Infinity;
  let maxEndMs = -Infinity;
  for (const b of bulkRaw) {
    if (b.startMs < originMs) originMs = b.startMs;
    if (b.endMs > maxEndMs) maxEndMs = b.endMs;
  }
  for (const s of searchRaw) {
    if (s.startMs < originMs) originMs = s.startMs;
    if (s.atMs > maxEndMs) maxEndMs = s.atMs;
  }

  const inFlightInfo = computeInFlight(bulkRaw);
  const bulkLines = bulkRaw.map((b, idx) => ({
    idx,
    batch: b.batch,
    offsetMs: Math.max(0, Math.round(b.startMs - originMs)),
    engineMs: b.engineMs,
    inFlight: inFlightInfo.perBatch[idx],
    items: b.items,
    body: b.body,
  }));

  // Assign symbolic scroll tokens scoped per (series, digest).
  const digestToToken = new Map();
  let nextScrollToken = 1;
  let scrollOpenedCount = 0;
  let scrollContinuationCount = 0;
  let scrollOrphanCount = 0;
  const routeCounts = {};
  const endpointCounts = {};
  const statusCounts = {};

  const tokenFor = (series, digest, isCreation) => {
    const key = `${series}\0${digest}`;
    let token = digestToToken.get(key);
    if (!token) {
      token = `scroll:${nextScrollToken++}`;
      digestToToken.set(key, token);
      if (!isCreation) scrollOrphanCount++;
    }
    return token;
  };

  const interactiveLines = searchRaw.map((s, idx) => {
    const path = endpointPath(s.endpoint);
    routeCounts[s.route] = (routeCounts[s.route] ?? 0) + 1;
    endpointCounts[path] = (endpointCounts[path] ?? 0) + 1;
    const statusKey = String(s.status);
    statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;

    let body = s.body;
    let scrollIn = undefined;
    let scrollOut = undefined;

    if (s.cursorIn) {
      scrollIn = tokenFor(s.series, s.cursorIn, false);
      body = replaceScrollIdInBody(body, scrollIn);
      scrollContinuationCount++;
    }
    if (s.cursorOut) {
      scrollOut = tokenFor(s.series, s.cursorOut, true);
      if (!s.cursorIn) scrollOpenedCount++;
    }

    const rec = {
      idx,
      seq: s.seq,
      offsetMs: Math.max(0, Math.round(s.startMs - originMs)),
      engineMs: s.engineMs,
      route: s.route,
      method: s.method,
      endpoint: s.endpoint,
      status: s.status,
      hits: s.hits,
      body,
    };
    if (scrollIn) rec.scrollIn = scrollIn;
    if (scrollOut) rec.scrollOut = scrollOut;
    return rec;
  });

  const absOut = resolve(outDir);
  await mkdir(absOut, { recursive: true, mode: 0o700 });
  await chmod(absOut, 0o700);

  const bulkBuf = Buffer.from(
    bulkLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf8',
  );
  const interactiveBuf = Buffer.from(
    interactiveLines.length > 0
      ? interactiveLines.map((l) => JSON.stringify(l)).join('\n') + '\n'
      : '',
    'utf8',
  );

  const bulkPath = join(absOut, 'bulk.ndjson');
  const interactivePath = join(absOut, 'interactive.ndjson');
  await writeFile(bulkPath, bulkBuf, { mode: 0o600 });
  await chmod(bulkPath, 0o600);
  await writeFile(interactivePath, interactiveBuf, { mode: 0o600 });
  await chmod(interactivePath, 0o600);

  const bulkOffsetMin = bulkLines[0]?.offsetMs ?? 0;
  const bulkOffsetMax = bulkLines.reduce((m, l) => Math.max(m, l.offsetMs), 0);
  const interactiveOffsetMin = interactiveLines.length > 0 ? interactiveLines[0].offsetMs : null;
  const interactiveOffsetMax = interactiveLines.length > 0
    ? interactiveLines.reduce((m, l) => Math.max(m, l.offsetMs), 0)
    : null;

  const meta = {
    schema: 'campaign-v1/replay-pack-meta',
    version: 1,
    windows: windowCount,
    jobSha256,
    jobEndSeen,
    bulk: {
      batches: bulkLines.length,
      rows: totalRows,
      observedMaxInFlight: inFlightInfo.maxInFlight,
      offsetStartMs: bulkOffsetMin,
      offsetEndMs: bulkOffsetMax,
      durationSpanMs: bulkOffsetMax - bulkOffsetMin,
      fields: ['idx', 'batch', 'offsetMs', 'engineMs', 'inFlight', 'items', 'body'],
    },
    interactive: {
      requests: interactiveLines.length,
      offsetStartMs: interactiveOffsetMin,
      offsetEndMs: interactiveOffsetMax,
      durationSpanMs: interactiveOffsetMin === null ? 0 : interactiveOffsetMax - interactiveOffsetMin,
      routes: routeCounts,
      endpoints: endpointCounts,
      statuses: statusCounts,
      scroll: {
        tokens: nextScrollToken - 1,
        opened: scrollOpenedCount,
        continuations: scrollContinuationCount,
        orphans: scrollOrphanCount,
      },
      fields: ['idx', 'seq', 'offsetMs', 'engineMs', 'route', 'method', 'endpoint', 'status', 'hits', 'scrollIn?', 'scrollOut?', 'body'],
    },
    windowSpanMs: Math.max(0, Math.round(maxEndMs - originMs)),
    captureStats: {
      statsRecords,
      series: statsBySeries.size,
      bulk: {
        ...bulkTotals,
        lossesTotal: bulkLossesTotal,
      },
      selectedJobBulkLosses: {
        ...selectedJobBulkLosses,
        lossesTotal: selectedJobLossesTotal,
      },
      search: searchStatsPresent ? {
        ...searchTotals,
        scrollInFlightMax,
        dropsTotal: searchDropsTotal,
      } : null,
    },
    files: {
      'bulk.ndjson': {
        bytes: bulkBuf.length,
        sha256: sha256Hex(bulkBuf),
      },
      'interactive.ndjson': {
        bytes: interactiveBuf.length,
        sha256: sha256Hex(interactiveBuf),
      },
    },
  };

  const metaPath = join(absOut, 'meta.json');
  const metaBuf = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
  await writeFile(metaPath, metaBuf, { mode: 0o600 });
  await chmod(metaPath, 0o600);

  return meta;
}

function parseCli(argv) {
  const args = { windows: [], jobSha256: '', outDir: '', allowIncomplete: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--window' && argv[i + 1]) args.windows.push(argv[++i]);
    else if (a.startsWith('--window=')) args.windows.push(a.slice(9));
    else if (a === '--job' && argv[i + 1]) args.jobSha256 = argv[++i];
    else if (a.startsWith('--job=')) args.jobSha256 = a.slice(6);
    else if (a === '--out' && argv[i + 1]) args.outDir = argv[++i];
    else if (a.startsWith('--out=')) args.outDir = a.slice(6);
    else if (a === '--allow-incomplete') args.allowIncomplete = true;
    else throw new Error('Unknown argument');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCli(process.argv.slice(2));
    const meta = await prepareReplay(cli);
    process.stdout.write(JSON.stringify({
      ok: true,
      bulkBatches: meta.bulk.batches,
      bulkRows: meta.bulk.rows,
      observedMaxInFlight: meta.bulk.observedMaxInFlight,
      interactiveRequests: meta.interactive.requests,
      interactiveDrops: meta.captureStats?.search?.dropsTotal ?? null,
      scrollTokens: meta.interactive.scroll.tokens,
      scrollOrphans: meta.interactive.scroll.orphans,
      windowSpanMs: meta.windowSpanMs,
    }) + '\n');
  } catch (err) {
    process.stderr.write(`replay-prepare: ${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}
