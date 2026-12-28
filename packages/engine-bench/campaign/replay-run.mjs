#!/usr/bin/env node
// replay-run.mjs — Replay a prepared (decrypted) Run M replay pack against a
// single engine (ES, surch-baseline, or surch-candidate) and record value-free
// per-request metrics + cgroup CPU/memory/scroll stats.
//
// Workloads (legacy single-VM):
//   R1a  bulk alone, original pacing, concurrency from meta.bulk.observedMaxInFlight (1..3)
//   R1b  bulk alone, 3 in-flight saturation (no pacing delay)
//   R2x1 interactive alone, open loop at original inter-arrival (x1)
//   R2x4 interactive alone, open loop at 4x rate (offsets / 4)
//   R3   R1a + R2x1 concurrently with shared original relative offsets
//
// Workloads (REDESIGN.md multi-VM fleet, selected by meta.slices):
//   warmup    interactive slice immediately before S1, x1 (JVM JIT + cache)
//   S1        busiest bulk-overlapping slice-x1 window at x1, with the
//             concurrent bulk slice at captured inFlight (default 1)
//   S2        non-overlapping slice-x4 window at x4, real scroll=1m keepalive
//   G5_abba   4 x 60 s busiest sub-slices of S2 at x4, one pass per invocation
//             (--abba-pass N selects the pass; the engine alternates
//             candidate/baseline/baseline/candidate across passes)
//   R1b_full  all bulk batches at 3 in-flight saturation (isolated m-g1)
//
// Privacy: NEVER writes request bodies, query values, response documents,
// _source, raw top-k IDs, or live scroll IDs to any output. Interactive
// records emit salted keyed SHA-256 topKOrderedHash/topKMultisetHash (salt
// from --parity-salt-file, derived from the pack key as
// HMAC-SHA256(packKey, "parity-salt")) so zero _ids leave the VM while
// off-VM identical/tie_order/set_gap classification still works.
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const LEGACY_WORKLOADS = ['R1a', 'R1b', 'R2x1', 'R2x4', 'R3'];
const FLEET_WORKLOADS = ['warmup', 'S1', 'S2', 'G5_abba', 'R1b_full'];
const DEFAULT_WORKLOADS = [...LEGACY_WORKLOADS];
const VALID_WORKLOADS = new Set([...LEGACY_WORKLOADS, ...FLEET_WORKLOADS]);
const R1B_IN_FLIGHT = 3;
const S1_BULK_IN_FLIGHT = 1;
const SCROLL_KEEPALIVE = '1m';
const PARITY_SALT_LABEL = 'parity-salt';
const HEX_64_RE = /^[0-9a-f]{64}$/;

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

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

export function scaleOffsetMs(offsetMs, workload) {
  if (!Number.isFinite(offsetMs) || offsetMs < 0) return 0;
  if (workload === 'R2x4' || workload === 'S2' || workload === 'G5_abba') return offsetMs / 4;
  return offsetMs;
}

// Filter pack lines to a slice window [startMs, endMs) and re-base offsets to
// the slice start so pacing starts at 0. Returns [] when the slice is absent.
export function sliceLines(lines, slice) {
  if (!slice || typeof slice.startMs !== 'number' || typeof slice.endMs !== 'number') return [];
  return lines
    .filter((l) => l.offsetMs >= slice.startMs && l.offsetMs < slice.endMs)
    .map((l) => ({ ...l, offsetMs: Math.max(0, l.offsetMs - slice.startMs) }));
}

// Apply the same scroll-orphan pruning as replay-prepare.mjs so a slice never
// replays a continuation whose opener lies outside the slice window.
export function pruneScrollOrphans(lines) {
  const opened = new Set();
  for (const l of lines) {
    if (l.scrollOut) opened.add(l.scrollOut);
  }
  let changed = true;
  let current = lines;
  while (changed) {
    changed = false;
    const next = [];
    const stillOpened = new Set();
    for (const l of current) {
      if (l.scrollIn && !opened.has(l.scrollIn)) {
        changed = true;
        continue;
      }
      next.push(l);
      if (l.scrollOut) stillOpened.add(l.scrollOut);
    }
    current = next;
    for (const t of [...opened]) {
      if (!stillOpened.has(t)) opened.delete(t);
    }
  }
  return current;
}

export function normalizeEndpointPath(endpoint) {
  const idx = endpoint.indexOf('?');
  return idx === -1 ? endpoint : endpoint.slice(0, idx);
}

// Strip query strings AND replace raw document IDs in path segments with :id
// so zero raw _ids ever leave a VM in per-request hash records.
export function sanitizeEndpoint(route, endpoint) {
  const path = normalizeEndpointPath(endpoint);
  if (/^\/deces\/api\/v1\/id\/.+/.test(path)) return '/deces/api/v1/id/:id';
  if (/^(\/[^/]+\/_doc\/).+/.test(path)) return path.replace(/^(\/[^/]+\/_doc\/).+/, '$1:id');
  if (/^(\/[^/]+\/_source\/).+/.test(path)) return path.replace(/^(\/[^/]+\/_source\/).+/, '$1:id');
  return path;
}

export function ensureScrollKeepaliveEndpoint(endpoint, keepalive = SCROLL_KEEPALIVE) {
  const qIdx = endpoint.indexOf('?');
  if (qIdx === -1) return endpoint;
  const path = endpoint.slice(0, qIdx);
  const params = new URLSearchParams(endpoint.slice(qIdx + 1));
  if (params.has('scroll')) {
    params.set('scroll', keepalive);
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function createScrollMapper(keepalive = SCROLL_KEEPALIVE) {
  const tokenToLive = new Map();
  const tokenWaiters = new Map();
  const liveContexts = new Set();
  let peakContexts = 0;

  const ensureWaiter = (token) => {
    let entry = tokenWaiters.get(token);
    if (!entry) {
      let resolveFn;
      const promise = new Promise((res) => {
        resolveFn = res;
      });
      entry = { promise, resolve: resolveFn, settled: false };
      tokenWaiters.set(token, entry);
    }
    return entry;
  };

  const trackLive = (liveId) => {
    if (typeof liveId === 'string' && liveId.length > 0) {
      liveContexts.add(liveId);
      if (liveContexts.size > peakContexts) peakContexts = liveContexts.size;
    }
  };

  return {
    peakContexts: () => peakContexts,
    activeContexts: () => liveContexts.size,
    allLiveIds: () => [...liveContexts],
    resolveToken(token) {
      return tokenToLive.get(token) ?? null;
    },
    async waitForToken(token, timeoutMs = 30000) {
      if (tokenToLive.has(token)) return tokenToLive.get(token);
      const entry = ensureWaiter(token);
      if (entry.settled) return tokenToLive.get(token) ?? null;
      let timer;
      try {
        return await Promise.race([
          entry.promise,
          new Promise((res) => {
            timer = setTimeout(() => res(null), timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    recordIssued(scrollOutToken, liveScrollId) {
      if (!scrollOutToken) return;
      if (typeof liveScrollId === 'string' && liveScrollId.length > 0) {
        tokenToLive.set(scrollOutToken, liveScrollId);
        trackLive(liveScrollId);
      }
      const entry = ensureWaiter(scrollOutToken);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(typeof liveScrollId === 'string' && liveScrollId.length > 0 ? liveScrollId : null);
      }
    },
    markFailed(scrollOutToken) {
      if (!scrollOutToken) return;
      const entry = ensureWaiter(scrollOutToken);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(null);
      }
    },
    async prepareRequest(req, timeoutMs = 30000) {
      const path = normalizeEndpointPath(req.endpoint);
      if (path === '/_search/scroll') {
        const parsed = req.body ? parseJsonSafe(req.body, 'scroll request body') : {};
        const token = req.scrollIn || (typeof parsed.scroll_id === 'string' && parsed.scroll_id.startsWith('scroll:')
          ? parsed.scroll_id
          : null);
        if (!token) {
          return { missing: true, endpoint: req.endpoint, body: '' };
        }
        const liveId = await this.waitForToken(token, timeoutMs);
        if (!liveId) {
          return { missing: true, endpoint: req.endpoint, body: '' };
        }
        parsed.scroll_id = liveId;
        parsed.scroll = keepalive;
        return {
          missing: false,
          endpoint: path,
          body: JSON.stringify(parsed),
          tokenIn: token,
        };
      }
      return {
        missing: false,
        endpoint: req.scrollOut ? ensureScrollKeepaliveEndpoint(req.endpoint, keepalive) : req.endpoint,
        body: req.body,
      };
    },
    clearLive(liveId) {
      liveContexts.delete(liveId);
    },
  };
}

async function readCgroupNumber(dir, file, pattern) {
  if (!dir) return null;
  try {
    const text = await readFile(join(dir, file), 'utf8');
    if (pattern) {
      const m = pattern.exec(text);
      return m ? Number(m[1]) : null;
    }
    return /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
  } catch {
    return null;
  }
}

// Process RSS is separate from the cgroup charge, which includes file cache.
// Legacy replay can also run offline without a visible PID namespace.
async function readGroupRss(dir, retry = true) {
  if (!dir) return null;
  try {
    const pids = (await readFile(join(dir, 'cgroup.procs'), 'utf8')).trim().split(/\s+/);
    if (!pids.every(p => /^[1-9]\d*$/.test(p))) return null;
    let rss = 0;
    for (const pid of pids) {
      const status = await readFile('/proc/' + pid + '/status', 'utf8');
      const value = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      if (!value) return null;
      rss += Number(value[1]) * 1024;
    }
    return rss;
  } catch (error) {
    if (retry && error.code === 'ENOENT') return readGroupRss(dir, false);
    return null;
  }
}

// Schedule the next read only after this one completes. Join any in-flight
// read before using the maxima or starting another workload.
export function pollReplay(read, interval = 500) {
  let timer, pending, stopped = false, failed = false;
  function schedule() {
    timer = setTimeout(() => {
      pending = Promise.resolve().then(read).then(() => {
        if (!stopped) schedule();
      }, () => { failed = true; });
    }, interval);
    timer.unref();
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
    if (failed) throw new Error('incomplete replay memory sample');
  };
}

export function replayDelta(before, after) {
  if (before === null && after === null) return null; // offline without a container
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before < 0 || after < before)
    throw new Error('invalid or reset replay counter');
  return after - before;
}

async function readCgroupSnapshot(dir) {
  if (!dir) {
    return {
      cpuUsec: null,
      throttledUsec: null,
      rss: null,
      memCurrent: null,
      memPeak: null,
      memAnon: null,
      oomKill: null,
    };
  }
  const at = performance.now();
  const [cpuUsec, memCurrent, memPeak, memAnon, oomKill, throttledUsec, rss] = await Promise.all([
    readCgroupNumber(dir, 'cpu.stat', /^usage_usec (\d+)$/m),
    readCgroupNumber(dir, 'memory.current', null),
    readCgroupNumber(dir, 'memory.peak', null),
    readCgroupNumber(dir, 'memory.stat', /^anon (\d+)$/m),
    readCgroupNumber(dir, 'memory.events', /^oom_kill (\d+)$/m),
    readCgroupNumber(dir, 'cpu.stat', /^throttled_usec (\d+)$/m),
    readGroupRss(dir),
  ]);
  if (![cpuUsec, memCurrent, memPeak, memAnon, oomKill, throttledUsec, rss]
    .every(n => Number.isSafeInteger(n) && n >= 0) || !memCurrent || !memPeak || !rss)
    throw new Error('incomplete replay cgroup snapshot');
  return { at, cpuUsec, memCurrent, memPeak, memAnon, oomKill, throttledUsec, rss };
}

function readContainerRestarts(container) {
  if (!container) return null;
  try {
    const out = execFileSync('docker', ['inspect', '-f', '{{.RestartCount}}', container], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    const n = Number(out);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function readDmesgOomCount() {
  try {
    const out = execFileSync('dmesg', [], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const matches = out.match(/Out of memory:|Killed process \d+/g);
    return matches ? matches.length : 0;
  } catch {
    return null;
  }
}

function extractTotal(hitsObj) {
  if (!hitsObj || typeof hitsObj !== 'object') return { value: null, relation: null };
  const t = hitsObj.total;
  if (typeof t === 'number') return { value: t, relation: 'eq' };
  if (t && typeof t === 'object') {
    return {
      value: typeof t.value === 'number' ? t.value : null,
      relation: t.relation === 'eq' || t.relation === 'gte' ? t.relation : null,
    };
  }
  return { value: null, relation: null };
}

function extractTopK(hitsObj, topK) {
  if (!hitsObj || !Array.isArray(hitsObj.hits)) return { ids: [], scores: [] };
  const slice = hitsObj.hits.slice(0, topK);
  const ids = slice.map((h) => (typeof h?._id === 'string' ? h._id : String(h?._id ?? '')));
  const scores = slice.map((h) => (typeof h?._score === 'number' && Number.isFinite(h._score) ? h._score : null));
  return { ids, scores };
}

function canonicalScoreForHash(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 'null';
  const v = score === 0 ? 0 : score;
  return Math.abs(v) >= 1e12 ? v.toExponential(9) : v.toFixed(9);
}

export function computeTopKHashes(hitsObj, topK) {
  const tk = extractTopK(hitsObj, topK);
  const orderedHash = sha256Hex(tk.ids.join('\0'));
  const multisetEntries = tk.ids.map((id, i) => JSON.stringify([id, canonicalScoreForHash(tk.scores[i])]));
  multisetEntries.sort();
  const multisetHash = sha256Hex(multisetEntries.join('\n'));
  return { orderedHash, multisetHash };
}

// Derive the parity salt from the pack key: HMAC-SHA256(packKey, "parity-salt").
// The pack key is 32 raw bytes (64 hex chars in the key file).
export function deriveParitySalt(packKeyHex) {
  if (typeof packKeyHex !== 'string' || !HEX_64_RE.test(packKeyHex)) {
    throw new Error('Invalid pack key for parity salt derivation');
  }
  const key = Buffer.from(packKeyHex, 'hex');
  try {
    return createHmac('sha256', key).update(PARITY_SALT_LABEL, 'utf8').digest('hex');
  } finally {
    key.fill(0);
  }
}

// Keyed (salted) top-K hashes: HMAC-SHA256(salt, <canonical payload>) so raw
// _ids never leave the VM and off-VM parity classification still works.
// Without a salt this degrades to the legacy unkeyed SHA-256 scheme.
export function computeKeyedTopKHashes(hitsObj, topK, saltHex = null) {
  const tk = extractTopK(hitsObj, topK);
  const orderedPayload = tk.ids.join('\0');
  const multisetEntries = tk.ids.map((id, i) => JSON.stringify([id, canonicalScoreForHash(tk.scores[i])]));
  multisetEntries.sort();
  const multisetPayload = multisetEntries.join('\n');
  if (typeof saltHex === 'string' && HEX_64_RE.test(saltHex)) {
    const salt = Buffer.from(saltHex, 'hex');
    try {
      const orderedHash = createHmac('sha256', salt).update(orderedPayload, 'utf8').digest('hex');
      const multisetHash = createHmac('sha256', salt).update(multisetPayload, 'utf8').digest('hex');
      return { orderedHash, multisetHash, keyed: true };
    } finally {
      salt.fill(0);
    }
  }
  return {
    orderedHash: sha256Hex(orderedPayload),
    multisetHash: sha256Hex(multisetPayload),
    keyed: false,
  };
}

// ---------------------------------------------------------------------------
// Page cut-off. The top-K hashes alone cannot tell a tie cut by the end of the
// page from a real gap, so every search page also publishes:
//   cutoffState   'cut'            more documents follow the page (proven)
//                 'full_page'      page full, no total to prove what follows
//                 'complete'       the page holds every remaining document
//                 'empty'          no document
//                 'not_applicable' not a search (count, get by id, cat)
//                 'unclassifiable' no cut-off could be computed: cutoffReason
//                                  says why, score and hash are null
//   cutoffScore   score of the last compared document (null when empty)
//   cutoffHash    keyed hash of the page where the score group truncated by the
//                 end of the page (and by its start, for from > 0, search_after
//                 and scroll continuations) counts as (score, size), without ids
// Two pages whose multiset hashes differ are a tie at the cut if and only if
// both cutoffHash are non-null and equal; both non-null and different is a real
// gap; any null is unclassifiable. Equal cutoffScore alone proves nothing.
const SEARCH_PATH_RE = /\/_(?:search|search\/scroll|msearch)$/;
const DEFAULT_PAGE_SIZE = 10;
const UNKNOWN_WINDOW = { size: null, from: null, headCut: false };

function unclassifiableCutoff(reason) {
  return { score: null, state: 'unclassifiable', reason, hash: null };
}

const NOT_APPLICABLE_CUTOFF = { score: null, state: 'not_applicable', reason: null, hash: null };

// Page window asked by one search body; size is null when it cannot be read.
export function parseSearchWindow(bodyText, endpoint = '') {
  let body = {};
  if (typeof bodyText === 'string' && bodyText.trim() !== '') {
    try {
      body = JSON.parse(bodyText);
    } catch {
      return UNKNOWN_WINDOW;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return UNKNOWN_WINDOW;
  }
  const qIdx = endpoint.indexOf('?');
  const params = new URLSearchParams(qIdx === -1 ? '' : endpoint.slice(qIdx + 1));
  const size = Number(params.get('size') ?? body.size ?? DEFAULT_PAGE_SIZE);
  const from = Number(params.get('from') ?? body.from ?? 0);
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(from) || from < 0) return UNKNOWN_WINDOW;
  return { size, from, headCut: from > 0 || body.search_after !== undefined };
}

export function parseMsearchWindows(bodyText) {
  const lines = typeof bodyText === 'string' ? bodyText.trimEnd().split('\n') : [];
  const windows = [];
  for (let i = 1; i < lines.length; i += 2) windows.push(parseSearchWindow(lines[i]));
  return windows;
}

export function computeCutoff(hitsObj, topK, saltHex = null, window = UNKNOWN_WINDOW) {
  if (!hitsObj || !Array.isArray(hitsObj.hits)) return unclassifiableCutoff('hits_missing');
  const { size, from, headCut } = window ?? UNKNOWN_WINDOW;
  if (size === null) return unclassifiableCutoff('size_unknown');
  const pageSize = hitsObj.hits.length;
  const hits = hitsObj.hits.slice(0, topK);
  const groups = [];
  for (const h of hits) {
    if (typeof h?._id !== 'string') return unclassifiableCutoff('id_missing');
    if (typeof h._score !== 'number' || !Number.isFinite(h._score)) return unclassifiableCutoff('score_missing');
    // Same rounding as the multiset hash, so both agree on what a tie is.
    const score = Number(canonicalScoreForHash(h._score));
    const last = groups[groups.length - 1];
    if (last && score > last.score) return unclassifiableCutoff('not_score_ordered');
    if (last && score === last.score) last.ids.push(h._id);
    else groups.push({ score, ids: [h._id] });
  }

  let state;
  const total = extractTotal(hitsObj);
  if (pageSize === 0) state = 'empty';
  else if (pageSize > topK) state = 'cut';
  else if (pageSize < size) state = 'complete';
  else if (total.value === null || from === null) state = 'full_page';
  else state = total.relation === 'gte' || total.value > from + pageSize ? 'cut' : 'complete';

  const tailCut = state === 'cut' || state === 'full_page';
  const entries = groups.flatMap((g, i) => {
    const truncated = (tailCut && i === groups.length - 1) || (headCut && i === 0);
    return truncated
      ? [JSON.stringify(['cut', g.score, g.ids.length])]
      : g.ids.map((id) => JSON.stringify(['doc', g.score, id])).sort();
  });
  const payload = entries.join('\n');
  const hash = typeof saltHex === 'string' && HEX_64_RE.test(saltHex)
    ? createHmac('sha256', Buffer.from(saltHex, 'hex')).update(payload, 'utf8').digest('hex')
    : sha256Hex(payload);
  return { score: groups.length > 0 ? groups[groups.length - 1].score : null, state, reason: null, hash };
}

function missingCutoffReason(resp) {
  if (resp.status === 0) return 'no_response';
  return resp.status >= 200 && resp.status < 300 ? 'response_unreadable' : 'response_error';
}

const countUnclassifiable = (cutoffs) => cutoffs.filter((c) => c.state === 'unclassifiable').length;

// Read /proc/stat steal ticks (field 9 of the aggregate "cpu" line) and total
// ticks, mirroring sampler.sh. Returns null when unavailable (non-Linux).
export function readProcStatSteal(procStatPath = '/proc/stat') {
  let text;
  try {
    text = readFileSync(procStatPath, 'utf8');
  } catch {
    return null;
  }
  const line = text.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 8 || fields.some((n) => !Number.isFinite(n))) return null;
  const total = fields.reduce((s, n) => s + n, 0);
  const steal = fields[7]; // user nice system idle iowait irq softirq steal
  return { stealTicks: steal, totalTicks: total };
}

export function stealPctBetween(before, after) {
  if (!before || !after) return null;
  const dSteal = after.stealTicks - before.stealTicks;
  const dTotal = after.totalTicks - before.totalTicks;
  if (dTotal <= 0 || dSteal < 0) return 0;
  return Math.round((100 * dSteal / dTotal) * 100) / 100;
}

function sleepMs(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((res) => setTimeout(res, ms));
}

async function readNdjsonFile(filePath) {
  const text = await readFile(filePath, 'utf8');
  const trimmed = text.trimEnd();
  if (!trimmed) return [];
  const name = basename(filePath);
  const lines = trimmed.split('\n');
  return lines.map((line, i) => parseJsonSafe(line, `${name} line ${i + 1}`));
}

async function sendRequest({ baseUrl, method, endpoint, body, timeoutMs }) {
  const url = `${baseUrl.replace(/\/$/, '')}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();
  try {
    const headers = {};
    const init = {
      method,
      headers,
      signal: controller.signal,
    };
    if (method !== 'GET' && method !== 'HEAD' && body !== undefined && body !== '') {
      headers['content-type'] = endpoint.includes('_msearch') ? 'application/x-ndjson' : 'application/json';
      init.body = body;
    }
    const resp = await fetch(url, init);
    const text = await resp.text();
    const latencyMs = performance.now() - start;
    return { status: resp.status, text, latencyMs, error: null };
  } catch (err) {
    const latencyMs = performance.now() - start;
    const isTimeout = err?.name === 'AbortError';
    return { status: 0, text: '', latencyMs, error: isTimeout ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

async function cleanupScrollContexts(baseUrl, scrollMapper, timeoutMs) {
  const ids = scrollMapper.allLiveIds();
  if (ids.length === 0) return;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    await sendRequest({
      baseUrl,
      method: 'DELETE',
      endpoint: '/_search/scroll',
      body: JSON.stringify({ scroll_id: chunk }),
      timeoutMs: Math.min(timeoutMs, 10000),
    }).catch(() => {});
    for (const id of chunk) scrollMapper.clearLive(id);
  }
}

async function runBulkStream({
  workload,
  batches,
  baseUrl,
  maxInFlight,
  paced,
  alignToOrigin,
  originPerf,
  timeoutMs,
  topK,
  paritySalt,
  writeRecord,
}) {
  if (batches.length === 0) return { requests: 0, items: 0, errors: 0, timeouts: 0, cutoffPages: 0, cutoffUnclassifiable: 0 };
  const baseOffset = alignToOrigin ? 0 : batches[0].offsetMs;
  let nextIdx = 0;
  let requests = 0;
  let itemsTotal = 0;
  let errors = 0;
  let timeouts = 0;
  let cutoffPages = 0;
  let cutoffUnclassifiable = 0;

  const worker = async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= batches.length) return;
      const b = batches[i];
      if (paced) {
        const target = originPerf + Math.max(0, b.offsetMs - baseOffset);
        await sleepMs(target - performance.now());
      }
      const resp = await sendRequest({
        baseUrl,
        method: 'POST',
        endpoint: '/_msearch',
        body: b.body,
        timeoutMs,
      });
      requests++;
      itemsTotal += b.items;
      let itemStatuses = null;
      let itemTotals = null;
      let itemTopKHashes = null;
      let itemTopKMultisetHashes = null;
      const cutoffs = [];
      let ok = resp.status >= 200 && resp.status < 300;
      if (resp.error === 'timeout') timeouts++;
      if (!ok) errors++;

      if (resp.text) {
        try {
          const parsed = JSON.parse(resp.text);
          if (Array.isArray(parsed?.responses)) {
            itemStatuses = [];
            itemTotals = [];
            itemTopKHashes = [];
            itemTopKMultisetHashes = [];
            const windows = parseMsearchWindows(b.body);
            for (const [i, item] of parsed.responses.entries()) {
              const st = typeof item?.status === 'number' ? item.status : (item?.error ? 500 : 200);
              if (st >= 400 || item?.error) ok = false;
              itemStatuses.push(st);
              const tot = extractTotal(item?.hits);
              itemTotals.push(tot);
              const { orderedHash, multisetHash } = computeKeyedTopKHashes(item?.hits, topK, paritySalt);
              itemTopKHashes.push(orderedHash);
              itemTopKMultisetHashes.push(multisetHash);
              cutoffs.push(st >= 400 || item?.error
                ? unclassifiableCutoff('response_error')
                : computeCutoff(item?.hits, topK, paritySalt, windows[i]));
            }
          }
        } catch {
          ok = false;
        }
      }
      // Every row asked for carries a state, even when nothing came back.
      const missingReason = missingCutoffReason(resp);
      while (cutoffs.length < b.items) cutoffs.push(unclassifiableCutoff(missingReason));
      const batchUnclassifiable = countUnclassifiable(cutoffs);
      cutoffPages += cutoffs.length;
      cutoffUnclassifiable += batchUnclassifiable;

      writeRecord({
        type: 'req',
        workload,
        stream: 'bulk',
        idx: b.idx,
        batch: b.batch,
        items: b.items,
        route: 'bulk:_msearch',
        endpoint: '/_msearch',
        method: 'POST',
        status: resp.status,
        latencyMs: Math.round(resp.latencyMs * 1000) / 1000,
        totalValue: null,
        totalRelation: null,
        itemStatuses,
        itemTotals,
        itemTopKHashes,
        itemTopKMultisetHashes,
        itemCutoffScores: cutoffs.map((c) => c.score),
        itemCutoffStates: cutoffs.map((c) => c.state),
        itemCutoffReasons: cutoffs.map((c) => c.reason),
        itemCutoffHashes: cutoffs.map((c) => c.hash),
        cutoffClassifiable: batchUnclassifiable === 0,
        ok,
        error: resp.error,
      });
    }
  };

  const workers = Array.from({ length: Math.max(1, maxInFlight) }, () => worker());
  await Promise.all(workers);
  return { requests, items: itemsTotal, errors, timeouts, cutoffPages, cutoffUnclassifiable };
}

async function runInteractiveStream({
  workload,
  requests,
  baseUrl,
  scrollMapper,
  alignToOrigin,
  originPerf,
  timeoutMs,
  topK,
  paritySalt,
  abbaPass = null,
  writeRecord,
}) {
  if (requests.length === 0) return { requests: 0, errors: 0, timeouts: 0, scrollMissing: 0, cutoffPages: 0, cutoffUnclassifiable: 0 };
  const baseOffset = alignToOrigin ? 0 : requests[0].offsetMs;
  let errors = 0;
  let timeouts = 0;
  let scrollMissing = 0;
  let cutoffPages = 0;
  let cutoffUnclassifiable = 0;
  // Page size of each scroll series, by token: a continuation does not repeat it.
  const scrollSizes = new Map();

  // cutoff is one page, or an array of pages for _msearch (as topKOrderedHash).
  const cutoffFields = (cutoff) => {
    const pages = (Array.isArray(cutoff) ? cutoff : [cutoff]).filter((c) => c.state !== 'not_applicable');
    const unclassifiable = countUnclassifiable(pages);
    cutoffPages += pages.length;
    cutoffUnclassifiable += unclassifiable;
    const pick = (key) => (Array.isArray(cutoff) ? cutoff.map((c) => c[key]) : cutoff[key]);
    return {
      cutoffScore: pick('score'),
      cutoffState: pick('state'),
      cutoffReason: pick('reason'),
      cutoffHash: pick('hash'),
      cutoffClassifiable: unclassifiable === 0,
    };
  };

  const inflight = [];
  for (const r of requests) {
    const rawOffset = Math.max(0, r.offsetMs - baseOffset);
    const delayMs = scaleOffsetMs(rawOffset, workload);
    const target = originPerf + delayMs;
    await sleepMs(target - performance.now());

    const path = normalizeEndpointPath(r.endpoint);
    const isSearch = SEARCH_PATH_RE.test(path);
    const window = path === '/_search/scroll'
      ? { size: scrollSizes.get(r.scrollIn) ?? null, from: null, headCut: true }
      : parseSearchWindow(path.endsWith('/_msearch') ? '' : r.body, r.endpoint);
    if (r.scrollOut) scrollSizes.set(r.scrollOut, window.size);

    const p = (async () => {
      const epPath = sanitizeEndpoint(r.route, r.endpoint);
      const prepared = await scrollMapper.prepareRequest(r, timeoutMs);
      if (prepared.missing) {
        scrollMissing++;
        errors++;
        if (r.scrollOut) scrollMapper.markFailed(r.scrollOut);
        writeRecord({
          type: 'req',
          workload,
          stream: 'interactive',
          idx: r.idx,
          route: r.route,
          endpoint: epPath,
          method: r.method,
          status: 0,
          latencyMs: 0,
          totalValue: null,
          totalRelation: null,
          topKOrderedHash: null,
          topKMultisetHash: null,
          ...cutoffFields(unclassifiableCutoff('no_response')),
          ok: false,
          error: 'missing_scroll_context',
          ...(abbaPass !== null ? { abbaPass } : {}),
        });
        return;
      }

      const resp = await sendRequest({
        baseUrl,
        method: r.method,
        endpoint: prepared.endpoint,
        body: prepared.body,
        timeoutMs,
      });
      if (resp.error === 'timeout') timeouts++;
      let ok = resp.status >= 200 && resp.status < 300;
      if (!ok) errors++;

      let totalValue = null;
      let totalRelation = null;
      let topKOrderedHash = null;
      let topKMultisetHash = null;
      let issuedScrollId = null;
      let cutoff = isSearch ? unclassifiableCutoff(missingCutoffReason(resp)) : NOT_APPLICABLE_CUTOFF;

      if (resp.text) {
        try {
          const parsed = JSON.parse(resp.text);
          if (typeof parsed?._scroll_id === 'string') {
            issuedScrollId = parsed._scroll_id;
          }
          if (Array.isArray(parsed?.responses)) {
            let sum = 0;
            let allOk = true;
            const itemOrdered = [];
            const itemMultiset = [];
            const windows = parseMsearchWindows(r.body);
            const itemCutoffs = [];
            for (const [i, item] of parsed.responses.entries()) {
              const t = extractTotal(item?.hits);
              if (t.value === null) allOk = false;
              else sum += t.value;
              const h = computeKeyedTopKHashes(item?.hits, topK, paritySalt);
              itemOrdered.push(h.orderedHash);
              itemMultiset.push(h.multisetHash);
              itemCutoffs.push(item?.status >= 400 || item?.error
                ? unclassifiableCutoff('response_error')
                : computeCutoff(item?.hits, topK, paritySalt, windows[i]));
            }
            if (allOk) {
              totalValue = sum;
              totalRelation = 'eq';
            }
            topKOrderedHash = itemOrdered;
            topKMultisetHash = itemMultiset;
            while (itemCutoffs.length < windows.length) itemCutoffs.push(unclassifiableCutoff('response_unreadable'));
            cutoff = itemCutoffs;
          } else if (typeof parsed?.found === 'boolean') {
            totalValue = parsed.found ? 1 : 0;
            totalRelation = 'eq';
            if (parsed.found && parsed._id !== undefined && parsed._id !== null) {
              const h = computeKeyedTopKHashes(
                { hits: [{ _id: String(parsed._id), _score: null }] }, 1, paritySalt,
              );
              topKOrderedHash = h.orderedHash;
              topKMultisetHash = h.multisetHash;
            }
          } else if (parsed?.hits) {
            const t = extractTotal(parsed.hits);
            totalValue = t.value;
            totalRelation = t.relation;
            const h = computeKeyedTopKHashes(parsed.hits, topK, paritySalt);
            topKOrderedHash = h.orderedHash;
            topKMultisetHash = h.multisetHash;
            if (ok) cutoff = computeCutoff(parsed.hits, topK, paritySalt, window);
          } else if (typeof parsed?.count === 'number') {
            totalValue = parsed.count;
            totalRelation = 'eq';
          }
        } catch {
          ok = false;
        }
      }

      if (r.scrollOut) {
        if (ok && issuedScrollId) scrollMapper.recordIssued(r.scrollOut, issuedScrollId);
        else scrollMapper.markFailed(r.scrollOut);
      }

      writeRecord({
        type: 'req',
        workload,
        stream: 'interactive',
        idx: r.idx,
        route: r.route,
        endpoint: epPath,
        method: r.method,
        status: resp.status,
        latencyMs: Math.round(resp.latencyMs * 1000) / 1000,
        totalValue,
        totalRelation,
        topKOrderedHash,
        topKMultisetHash,
        ...cutoffFields(cutoff),
        ok,
        error: resp.error,
        ...(abbaPass !== null ? { abbaPass } : {}),
      });
    })();
    inflight.push(p);
  }
  await Promise.all(inflight);
  return { requests: requests.length, errors, timeouts, scrollMissing, cutoffPages, cutoffUnclassifiable };
}

export async function runReplay({
  packDir,
  engine,
  url,
  outFile,
  workloads = DEFAULT_WORKLOADS,
  cgroupDir = null,
  container = null,
  timeoutMs = 30000,
  topK = 20,
  paritySaltFile = null,
  packKeyFile = null,
  abbaPass = null,
  procStatPath = '/proc/stat',
}) {
  if (container && !cgroupDir) throw new Error('container replay requires cgroup counters');
  const absPack = resolve(packDir);
  const absOut = resolve(outFile);
  if (!Array.isArray(workloads) || workloads.length === 0) {
    throw new Error('At least one workload is required');
  }
  for (const wl of workloads) {
    if (!VALID_WORKLOADS.has(wl)) throw new Error(`Unknown workload: ${wl}`);
  }

  // Parity salt: explicit file wins; otherwise derive from the pack key file
  // (HMAC-SHA256(packKey, "parity-salt")). Required for fleet workloads so
  // multi-VM runs never silently downgrade to unkeyed SHA-256.
  let paritySalt = null;
  if (paritySaltFile) {
    const text = (await readFile(resolve(paritySaltFile), 'utf8')).trim();
    if (!HEX_64_RE.test(text)) {
      throw new Error('Invalid --parity-salt-file: expected 64 lowercase hex chars');
    }
    paritySalt = text;
  } else if (packKeyFile) {
    const text = (await readFile(resolve(packKeyFile), 'utf8')).trim();
    paritySalt = deriveParitySalt(text);
  }
  const hasFleetWorkload = workloads.some((w) => FLEET_WORKLOADS.includes(w));
  if (hasFleetWorkload && paritySalt === null) {
    throw new Error('Fleet workloads require --parity-salt-file or --pack-key-file (refusing unkeyed hashes)');
  }

  const meta = parseJsonSafe(await readFile(join(absPack, 'meta.json'), 'utf8'), 'meta.json');
  const bulk = await readNdjsonFile(join(absPack, 'bulk.ndjson'));
  const interactive = await readNdjsonFile(join(absPack, 'interactive.ndjson'));

  const rawObserved = meta?.bulk?.observedMaxInFlight;
  if (rawObserved === undefined || rawObserved === null) {
    throw new Error('Missing meta.bulk.observedMaxInFlight value (expected integer in 1..3)');
  }
  if (!Number.isSafeInteger(rawObserved) || rawObserved < 1 || rawObserved > 3) {
    const detail = typeof rawObserved === 'number' && Number.isFinite(rawObserved) ? ` (${rawObserved})` : '';
    throw new Error(`Invalid meta.bulk.observedMaxInFlight${detail}; expected integer in 1..3`);
  }
  const observedMaxInFlight = rawObserved;

  const slices = meta?.slices ?? {};
  const needsSlices = workloads.some((w) => FLEET_WORKLOADS.includes(w) && w !== 'R1b_full');
  if (needsSlices && Object.keys(slices).length === 0) {
    throw new Error('Fleet workloads require meta.slices (run replay-prepare with --slice-x1-s/--slice-x4-s/--warmup-s)');
  }

  // Resolve per-workload line sets.
  const effectiveAbbaPass = abbaPass === null ? 1 : abbaPass;
  const resolveInteractive = (wl) => {
    if (wl === 'warmup') return pruneScrollOrphans(sliceLines(interactive, slices.warmup));
    if (wl === 'S1') return pruneScrollOrphans(sliceLines(interactive, slices.S1));
    if (wl === 'S2') return pruneScrollOrphans(sliceLines(interactive, slices.S2));
    if (wl === 'G5_abba') {
      const passes = slices.G5_abba?.passes ?? [];
      const idx = effectiveAbbaPass - 1;
      if (idx < 0 || idx >= passes.length) {
        throw new Error(`Invalid --abba-pass ${effectiveAbbaPass}: G5_abba has ${passes.length} pass(es)`);
      }
      const p = passes[idx];
      return pruneScrollOrphans(sliceLines(interactive, { startMs: p.startMs, endMs: p.endMs }));
    }
    return interactive;
  };
  const resolveBulk = (wl) => {
    if (wl === 'S1') {
      const s = slices.S1;
      if (!s) return [];
      return sliceLines(bulk, s);
    }
    return bulk;
  };

  const ws = createWriteStream(absOut, { mode: 0o600 });
  const writeRecord = (rec) => {
    ws.write(JSON.stringify(rec) + '\n');
  };

  let stopPoll;
  try {
    const workloadSummaries = [];
    for (const workload of workloads) {
      const scrollMapper = createScrollMapper(SCROLL_KEEPALIVE);
      const beforeRestarts = readContainerRestarts(container);
      const beforeDmesgOom = readDmesgOomCount();
      const beforeSteal = readProcStatSteal(procStatPath);

      const beforeCg = await readCgroupSnapshot(cgroupDir);
      let sampledMemPeak = beforeCg.memCurrent;
      let rssPeakBytes = beforeCg.rss;
      const observe = (cur, rss) => {
        if (cgroupDir && (!Number.isSafeInteger(cur) || cur <= 0 || !Number.isSafeInteger(rss) || rss <= 0))
          throw new Error('incomplete replay memory sample');
        if (cur !== null) sampledMemPeak = Math.max(cur, sampledMemPeak ?? 0);
        if (rss !== null) rssPeakBytes = Math.max(rss, rssPeakBytes ?? 0);
      };
      stopPoll = cgroupDir
        ? pollReplay(async () => {
            observe(...await Promise.all([
              readCgroupNumber(cgroupDir, 'memory.current', null),
              readGroupRss(cgroupDir),
            ]));
          })
        : null;

      const originPerf = performance.now();
      let bulkRes = { requests: 0, items: 0, errors: 0, timeouts: 0, cutoffPages: 0, cutoffUnclassifiable: 0 };
      let intRes = { requests: 0, errors: 0, timeouts: 0, scrollMissing: 0, cutoffPages: 0, cutoffUnclassifiable: 0 };

      if (workload === 'R1a') {
        bulkRes = await runBulkStream({
          workload, batches: bulk, baseUrl: url,
          maxInFlight: observedMaxInFlight, paced: true, alignToOrigin: false,
          originPerf, timeoutMs, topK, paritySalt, writeRecord,
        });
      } else if (workload === 'R1b' || workload === 'R1b_full') {
        bulkRes = await runBulkStream({
          workload, batches: bulk, baseUrl: url,
          maxInFlight: R1B_IN_FLIGHT, paced: false, alignToOrigin: false,
          originPerf, timeoutMs, topK, paritySalt, writeRecord,
        });
      } else if (workload === 'R2x1' || workload === 'R2x4') {
        intRes = await runInteractiveStream({
          workload, requests: interactive, baseUrl: url,
          scrollMapper, alignToOrigin: false,
          originPerf, timeoutMs, topK, paritySalt, writeRecord,
        });
      } else if (workload === 'R3') {
        const [br, ir] = await Promise.all([
          runBulkStream({
            workload, batches: bulk, baseUrl: url,
            maxInFlight: observedMaxInFlight, paced: true, alignToOrigin: true,
            originPerf, timeoutMs, topK, paritySalt, writeRecord,
          }),
          runInteractiveStream({
            workload, requests: interactive, baseUrl: url,
            scrollMapper, alignToOrigin: true,
            originPerf, timeoutMs, topK, paritySalt, writeRecord,
          }),
        ]);
        bulkRes = br;
        intRes = ir;
      } else if (workload === 'warmup' || workload === 'S2' || workload === 'G5_abba') {
        intRes = await runInteractiveStream({
          workload, requests: resolveInteractive(workload), baseUrl: url,
          scrollMapper, alignToOrigin: false,
          originPerf, timeoutMs, topK, paritySalt,
          abbaPass: workload === 'G5_abba' ? effectiveAbbaPass : null,
          writeRecord,
        });
      } else if (workload === 'S1') {
        const s1Bulk = resolveBulk('S1');
        const s1Interactive = resolveInteractive('S1');
        // REDESIGN.md section 3: S1 replays the concurrent bulk slice at
        // fixed inFlight=1 (prod pace), not the captured max in-flight.
        const s1InFlight = S1_BULK_IN_FLIGHT;
        const [br, ir] = await Promise.all([
          runBulkStream({
            workload, batches: s1Bulk, baseUrl: url,
            maxInFlight: s1InFlight, paced: true, alignToOrigin: true,
            originPerf, timeoutMs, topK, paritySalt, writeRecord,
          }),
          runInteractiveStream({
            workload, requests: s1Interactive, baseUrl: url,
            scrollMapper, alignToOrigin: true,
            originPerf, timeoutMs, topK, paritySalt, writeRecord,
          }),
        ]);
        bulkRes = br;
        intRes = ir;
      }

      const wallMs = Math.round((performance.now() - originPerf) * 1000) / 1000;
      const scrollPeak = scrollMapper.peakContexts();

      // Snapshot cgroup/CPU/memory/restart/steal counters BEFORE scroll cleanup
      // so DELETE /_search/scroll work is excluded from workload CPU and wall time.
      let afterCg, afterRestarts, afterDmesgOom, afterSteal;
      try {
        const stop = stopPoll;
        stopPoll = null;
        await stop?.();
        afterCg = await readCgroupSnapshot(cgroupDir);
        observe(afterCg.memCurrent, afterCg.rss);
        afterRestarts = readContainerRestarts(container);
        afterDmesgOom = readDmesgOomCount();
        afterSteal = readProcStatSteal(procStatPath);
      } finally {
        await cleanupScrollContexts(url, scrollMapper, timeoutMs);
      }
      const cpuUsecDelta = replayDelta(beforeCg.cpuUsec, afterCg.cpuUsec);
      const throttledUsecDelta = replayDelta(beforeCg.throttledUsec, afterCg.throttledUsec);
      const oomKillDelta = replayDelta(beforeCg.oomKill, afterCg.oomKill);
      replayDelta(beforeCg.memPeak, afterCg.memPeak);
      const dmesgOomDelta = beforeDmesgOom !== null && afterDmesgOom !== null
        ? Math.max(0, afterDmesgOom - beforeDmesgOom)
        : null;
      const restartsDelta = beforeRestarts !== null && afterRestarts !== null
        ? Math.max(0, afterRestarts - beforeRestarts)
        : null;
      const stealPct = stealPctBetween(beforeSteal, afterSteal);

      const wlMeta = {
        type: 'workload_meta',
        engine,
        workload,
        wallMs,
        cpuUsecDelta,
        throttledUsecDelta,
        counterMs: cgroupDir ? afterCg.at - beforeCg.at : null,
        measured: Boolean(cgroupDir),
        stealPct,
        cgroupPhasePeakBytes: sampledMemPeak,
        cgroupLifetimePeakBytes: afterCg.memPeak,
        cgroupFinalBytes: afterCg.memCurrent,
        rssPeakBytes,
        rssFinalBytes: afterCg.rss,
        rssAnonFinalBytes: afterCg.memAnon ?? null,
        oomKillDelta,
        dmesgOomDelta,
        restarts: restartsDelta,
        scrollContextsPeak: scrollPeak,
        bulkRequests: bulkRes.requests,
        bulkItems: bulkRes.items,
        observedMaxInFlight,
        interactiveRequests: intRes.requests,
        errors: bulkRes.errors + intRes.errors,
        timeouts: bulkRes.timeouts + intRes.timeouts,
        scrollMissing: intRes.scrollMissing,
        ...(workload === 'G5_abba' ? { abbaPass: effectiveAbbaPass } : {}),
        parityKeyed: paritySalt !== null,
        // Strict: false as soon as one search page has no cut-off, or when the
        // workload produced no search page at all.
        cutoffPages: bulkRes.cutoffPages + intRes.cutoffPages,
        cutoffUnclassifiable: bulkRes.cutoffUnclassifiable + intRes.cutoffUnclassifiable,
        cutoffClassifiable: bulkRes.cutoffPages + intRes.cutoffPages > 0
          && bulkRes.cutoffUnclassifiable + intRes.cutoffUnclassifiable === 0,
      };
      writeRecord(wlMeta);
      workloadSummaries.push(wlMeta);
    }
    return { ok: true, engine, workloads: workloadSummaries };
  } finally {
    try { await stopPoll?.(); }
    finally { await new Promise((res) => ws.end(res)); }
  }
}

function parseCli(argv) {
  const args = {
    packDir: '',
    engine: '',
    url: '',
    outFile: '',
    workloads: DEFAULT_WORKLOADS,
    cgroupDir: null,
    container: null,
    timeoutMs: 30000,
    topK: 20,
    paritySaltFile: null,
    packKeyFile: null,
    abbaPass: null,
    procStatPath: '/proc/stat',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pack' && argv[i + 1]) args.packDir = argv[++i];
    else if (a.startsWith('--pack=')) args.packDir = a.slice(7);
    else if (a === '--engine' && argv[i + 1]) args.engine = argv[++i];
    else if (a.startsWith('--engine=')) args.engine = a.slice(9);
    else if (a === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (a.startsWith('--url=')) args.url = a.slice(6);
    else if (a === '--out' && argv[i + 1]) args.outFile = argv[++i];
    else if (a.startsWith('--out=')) args.outFile = a.slice(6);
    else if (a === '--workloads' && argv[i + 1]) args.workloads = argv[++i].split(',').filter(Boolean);
    else if (a.startsWith('--workloads=')) args.workloads = a.slice(12).split(',').filter(Boolean);
    else if (a === '--cgroup' && argv[i + 1]) args.cgroupDir = argv[++i];
    else if (a.startsWith('--cgroup=')) args.cgroupDir = a.slice(9);
    else if (a === '--container' && argv[i + 1]) args.container = argv[++i];
    else if (a.startsWith('--container=')) args.container = a.slice(12);
    else if (a === '--timeout-ms' && argv[i + 1]) args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--top-k' && argv[i + 1]) args.topK = Number(argv[++i]);
    else if (a.startsWith('--top-k=')) args.topK = Number(a.slice(8));
    else if (a === '--parity-salt-file' && argv[i + 1]) args.paritySaltFile = argv[++i];
    else if (a.startsWith('--parity-salt-file=')) args.paritySaltFile = a.slice(19);
    else if (a === '--pack-key-file' && argv[i + 1]) args.packKeyFile = argv[++i];
    else if (a.startsWith('--pack-key-file=')) args.packKeyFile = a.slice(16);
    else if (a === '--abba-pass' && argv[i + 1]) args.abbaPass = Number(argv[++i]);
    else if (a.startsWith('--abba-pass=')) args.abbaPass = Number(a.slice(12));
    else if (a === '--proc-stat' && argv[i + 1]) args.procStatPath = argv[++i];
    else if (a.startsWith('--proc-stat=')) args.procStatPath = a.slice(12);
    else {
      const flag = a.startsWith('--') ? a.split('=')[0] : '<positional>';
      throw new Error(`Unknown or incomplete argument: ${flag}`);
    }
  }
  if (!args.packDir || !args.engine || !args.url || !args.outFile) {
    throw new Error('Required: --pack --engine --url --out');
  }
  if (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 1) {
    throw new Error('Invalid --timeout-ms: expected positive integer');
  }
  if (!Number.isSafeInteger(args.topK) || args.topK < 1) {
    throw new Error('Invalid --top-k: expected positive integer');
  }
  if (args.abbaPass !== null && (!Number.isSafeInteger(args.abbaPass) || args.abbaPass < 1)) {
    throw new Error('Invalid --abba-pass: expected positive integer');
  }
  if (args.workloads.length === 0) {
    throw new Error('Invalid --workloads: at least one workload required');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.BENCH_PROFILE === "reframe") {
    const { preflight } = await import("./phase-gate.mjs");
    try {
      const forms = preflight();
      if (process.argv[2] === '--verify') console.log(JSON.stringify(forms));
      else {
        if (process.argv[2] !== '--block') throw Error();
        const args = process.argv.slice(3);
        const [out] = args.splice(-1);
        // --block [ADAPTER-ARG] --out DIR
        if (args.pop() !== '--out' || !out || args.length > 1) throw Error();
        const { reserve, persist } = await import('./load-window.mjs');
        const { context } = await import('./release-adapter.mjs');
        const { cacheSnapshot } = await import('./timed-search.mjs');
        const { redisReader } = await import('./attempts.mjs');
        const { io, receipt, release } = await context('block', args[0]);
        if (
          !forms.every((f) => release.work.includes(f)) ||
          io.index !== release.restore.index ||
          !/^deces-[a-z0-9-]+$/.test(io.index) ||
          !['es', 'surch'].includes(io.engine) ||
          release.restore.engine !== (io.engine === 'es' ? 'ES' : 'surch')
        ) throw Error();
        io.redis = (queue) => redisReader(io.client(queue));
        io.cache = () => cacheSnapshot(io.url, io.index, io.engine, {
          profile: 'reframe',
          lazyProved: receipt.cache.some((r) => r.engine === 'surch' && r.control),
        });
        reserve(out);
        persist(out, io.engine, release, await runReframe(io, io.plan, receipt, release));
        console.log(JSON.stringify({ status: 'complete' }));
      }
    } catch {
      process.exit(2);
    }
    process.exit(0);
  }
  try {
    const cli = parseCli(process.argv.slice(2));
    const res = await runReplay(cli);
    process.stdout.write(JSON.stringify({
      ok: res.ok,
      engine: res.engine,
      workloads: res.workloads.map((w) => ({
        workload: w.workload,
        wallMs: w.wallMs,
        bulkRequests: w.bulkRequests,
        interactiveRequests: w.interactiveRequests,
        errors: w.errors,
        scrollContextsPeak: w.scrollContextsPeak,
      })),
    }) + '\n');
  } catch (err) {
    process.stderr.write(`replay-run: ${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}

export async function runReframe(...args) {
  const { block } = await import('./load-window.mjs');
  return block(...args);
}
