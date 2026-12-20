#!/usr/bin/env node
// replay-run.mjs — Replay a prepared (decrypted) Run M replay pack against a
// single engine (ES, surch-baseline, or surch-candidate) and record value-free
// per-request metrics + cgroup CPU/memory/scroll stats.
//
// Workloads:
//   R1a  bulk alone, original pacing, max observed concurrency (capped at 2)
//   R1b  bulk alone, 3 in-flight saturation (no pacing delay)
//   R2x1 interactive alone, open loop at original inter-arrival (x1)
//   R2x4 interactive alone, open loop at 4x rate (offsets / 4)
//   R3   R1a + R2x1 concurrently with shared original relative offsets
//
// Privacy: NEVER writes request bodies, query values, response documents,
// _source, or live scroll IDs to any output.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_WORKLOADS = ['R1a', 'R1b', 'R2x1', 'R2x4', 'R3'];
const VALID_WORKLOADS = new Set(DEFAULT_WORKLOADS);
const SCROLL_KEEPALIVE = '1m';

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
  if (workload === 'R2x4') return offsetMs / 4;
  return offsetMs;
}

export function normalizeEndpointPath(endpoint) {
  const idx = endpoint.indexOf('?');
  return idx === -1 ? endpoint : endpoint.slice(0, idx);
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
    const n = Number(text.trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

async function readCgroupSnapshot(dir) {
  if (!dir) {
    return {
      cpuUsec: null,
      memCurrent: null,
      memPeak: null,
      memAnon: null,
      oomKill: null,
    };
  }
  const [cpuUsec, memCurrent, memPeak, memAnon, oomKill] = await Promise.all([
    readCgroupNumber(dir, 'cpu.stat', /^usage_usec (\d+)$/m),
    readCgroupNumber(dir, 'memory.current', null),
    readCgroupNumber(dir, 'memory.peak', null),
    readCgroupNumber(dir, 'memory.stat', /^anon (\d+)$/m),
    readCgroupNumber(dir, 'memory.events', /^oom_kill (\d+)$/m),
  ]);
  return { cpuUsec, memCurrent, memPeak, memAnon, oomKill };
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
  writeRecord,
}) {
  if (batches.length === 0) return { requests: 0, items: 0, errors: 0, timeouts: 0 };
  const baseOffset = alignToOrigin ? 0 : batches[0].offsetMs;
  let nextIdx = 0;
  let requests = 0;
  let itemsTotal = 0;
  let errors = 0;
  let timeouts = 0;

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
            for (const item of parsed.responses) {
              const st = typeof item?.status === 'number' ? item.status : (item?.error ? 500 : 200);
              if (st >= 400 || item?.error) ok = false;
              itemStatuses.push(st);
              const tot = extractTotal(item?.hits);
              itemTotals.push(tot);
              const { orderedHash, multisetHash } = computeTopKHashes(item?.hits, topK);
              itemTopKHashes.push(orderedHash);
              itemTopKMultisetHashes.push(multisetHash);
            }
          }
        } catch {
          ok = false;
        }
      }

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
        ok,
        error: resp.error,
      });
    }
  };

  const workers = Array.from({ length: Math.max(1, maxInFlight) }, () => worker());
  await Promise.all(workers);
  return { requests, items: itemsTotal, errors, timeouts };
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
  writeRecord,
}) {
  if (requests.length === 0) return { requests: 0, errors: 0, timeouts: 0, scrollMissing: 0 };
  const baseOffset = alignToOrigin ? 0 : requests[0].offsetMs;
  let errors = 0;
  let timeouts = 0;
  let scrollMissing = 0;

  const inflight = [];
  for (const r of requests) {
    const rawOffset = Math.max(0, r.offsetMs - baseOffset);
    const delayMs = scaleOffsetMs(rawOffset, workload);
    const target = originPerf + delayMs;
    await sleepMs(target - performance.now());

    const p = (async () => {
      const epPath = normalizeEndpointPath(r.endpoint);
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
          topKIds: [],
          topKScores: [],
          ok: false,
          error: 'missing_scroll_context',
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
      let topKIds = [];
      let topKScores = [];
      let issuedScrollId = null;

      if (resp.text) {
        try {
          const parsed = JSON.parse(resp.text);
          if (typeof parsed?._scroll_id === 'string') {
            issuedScrollId = parsed._scroll_id;
          }
          if (Array.isArray(parsed?.responses)) {
            let sum = 0;
            let allOk = true;
            for (const item of parsed.responses) {
              const t = extractTotal(item?.hits);
              if (t.value === null) allOk = false;
              else sum += t.value;
            }
            if (allOk) {
              totalValue = sum;
              totalRelation = 'eq';
            }
          } else if (typeof parsed?.found === 'boolean') {
            totalValue = parsed.found ? 1 : 0;
            totalRelation = 'eq';
            if (parsed.found && parsed._id) {
              topKIds = [String(parsed._id)];
              topKScores = [null];
            }
          } else if (parsed?.hits) {
            const t = extractTotal(parsed.hits);
            totalValue = t.value;
            totalRelation = t.relation;
            const tk = extractTopK(parsed.hits, topK);
            topKIds = tk.ids;
            topKScores = tk.scores;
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
        topKIds,
        topKScores,
        ok,
        error: resp.error,
      });
    })();
    inflight.push(p);
  }
  await Promise.all(inflight);
  return { requests: requests.length, errors, timeouts, scrollMissing };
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
  allowNonstandardInFlight = false,
}) {
  const absPack = resolve(packDir);
  const absOut = resolve(outFile);
  for (const wl of workloads) {
    if (!VALID_WORKLOADS.has(wl)) throw new Error('Unknown workload');
  }

  const meta = parseJsonSafe(await readFile(join(absPack, 'meta.json'), 'utf8'), 'meta.json');
  const bulk = await readNdjsonFile(join(absPack, 'bulk.ndjson'));
  const interactive = await readNdjsonFile(join(absPack, 'interactive.ndjson'));

  const rawObserved = meta?.bulk?.observedMaxInFlight;
  let observedMaxInFlight;
  if (rawObserved === undefined || rawObserved === null) {
    observedMaxInFlight = 2;
  } else if (!Number.isSafeInteger(rawObserved) || rawObserved < 1) {
    throw new Error('Invalid meta.bulk.observedMaxInFlight value');
  } else if (rawObserved !== 2) {
    if (!allowNonstandardInFlight) {
      throw new Error(`Unexpected meta.bulk.observedMaxInFlight (${rawObserved}); expected 2 (pass --allow-nonstandard-inflight to override)`);
    }
    process.stderr.write(`replay-run: warning: non-standard observedMaxInFlight=${rawObserved} (expected 2)\n`);
    observedMaxInFlight = rawObserved;
  } else {
    observedMaxInFlight = 2;
  }

  const ws = createWriteStream(absOut, { mode: 0o600 });
  const writeRecord = (rec) => {
    ws.write(JSON.stringify(rec) + '\n');
  };

  try {
    const workloadSummaries = [];
    for (const workload of workloads) {
      const scrollMapper = createScrollMapper(SCROLL_KEEPALIVE);
      const beforeCg = await readCgroupSnapshot(cgroupDir);
      const beforeRestarts = readContainerRestarts(container);
      const beforeDmesgOom = readDmesgOomCount();

      let sampledMemPeak = beforeCg.memPeak ?? beforeCg.memCurrent ?? null;
      const pollTimer = cgroupDir
        ? setInterval(async () => {
            const cur = await readCgroupNumber(cgroupDir, 'memory.current', null);
            if (cur !== null && (sampledMemPeak === null || cur > sampledMemPeak)) {
              sampledMemPeak = cur;
            }
          }, 500)
        : null;
      pollTimer?.unref?.();

      const originPerf = performance.now();
      let bulkRes = { requests: 0, items: 0, errors: 0, timeouts: 0 };
      let intRes = { requests: 0, errors: 0, timeouts: 0, scrollMissing: 0 };

      if (workload === 'R1a') {
        bulkRes = await runBulkStream({
          workload, batches: bulk, baseUrl: url,
          maxInFlight: observedMaxInFlight, paced: true, alignToOrigin: false,
          originPerf, timeoutMs, topK, writeRecord,
        });
      } else if (workload === 'R1b') {
        bulkRes = await runBulkStream({
          workload, batches: bulk, baseUrl: url,
          maxInFlight: 3, paced: false, alignToOrigin: false,
          originPerf, timeoutMs, topK, writeRecord,
        });
      } else if (workload === 'R2x1' || workload === 'R2x4') {
        intRes = await runInteractiveStream({
          workload, requests: interactive, baseUrl: url,
          scrollMapper, alignToOrigin: false,
          originPerf, timeoutMs, topK, writeRecord,
        });
      } else if (workload === 'R3') {
        const [br, ir] = await Promise.all([
          runBulkStream({
            workload, batches: bulk, baseUrl: url,
            maxInFlight: observedMaxInFlight, paced: true, alignToOrigin: true,
            originPerf, timeoutMs, topK, writeRecord,
          }),
          runInteractiveStream({
            workload, requests: interactive, baseUrl: url,
            scrollMapper, alignToOrigin: true,
            originPerf, timeoutMs, topK, writeRecord,
          }),
        ]);
        bulkRes = br;
        intRes = ir;
      }

      const wallMs = Math.round((performance.now() - originPerf) * 1000) / 1000;
      const scrollPeak = scrollMapper.peakContexts();

      // Snapshot cgroup/CPU/memory/restart counters BEFORE scroll cleanup so
      // DELETE /_search/scroll work is excluded from workload CPU and wall time.
      if (pollTimer) clearInterval(pollTimer);
      const afterCg = await readCgroupSnapshot(cgroupDir);
      const afterRestarts = readContainerRestarts(container);
      const afterDmesgOom = readDmesgOomCount();

      await cleanupScrollContexts(url, scrollMapper, timeoutMs);

      const cpuUsecDelta = beforeCg.cpuUsec !== null && afterCg.cpuUsec !== null
        ? Math.max(0, afterCg.cpuUsec - beforeCg.cpuUsec)
        : null;
      const oomKillDelta = beforeCg.oomKill !== null && afterCg.oomKill !== null
        ? Math.max(0, afterCg.oomKill - beforeCg.oomKill)
        : null;
      const dmesgOomDelta = beforeDmesgOom !== null && afterDmesgOom !== null
        ? Math.max(0, afterDmesgOom - beforeDmesgOom)
        : null;
      const restartsDelta = beforeRestarts !== null && afterRestarts !== null
        ? Math.max(0, afterRestarts - beforeRestarts)
        : null;

      let rssPeakBytes = afterCg.memPeak ?? sampledMemPeak ?? afterCg.memCurrent ?? null;
      if (sampledMemPeak !== null && (rssPeakBytes === null || sampledMemPeak > rssPeakBytes)) {
        rssPeakBytes = sampledMemPeak;
      }
      const rssFinalBytes = afterCg.memCurrent ?? null;
      if (rssFinalBytes !== null && rssPeakBytes !== null && rssFinalBytes > rssPeakBytes) {
        rssPeakBytes = rssFinalBytes;
      }

      const wlMeta = {
        type: 'workload_meta',
        engine,
        workload,
        wallMs,
        cpuUsecDelta,
        rssPeakBytes,
        rssFinalBytes,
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
      };
      writeRecord(wlMeta);
      workloadSummaries.push(wlMeta);
    }
    return { ok: true, engine, workloads: workloadSummaries };
  } finally {
    await new Promise((res) => ws.end(res));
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
    allowNonstandardInFlight: false,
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
    else if (a === '--allow-nonstandard-inflight') args.allowNonstandardInFlight = true;
    else throw new Error('Unknown argument');
  }
  if (!args.packDir || !args.engine || !args.url || !args.outFile) {
    throw new Error('Required: --pack --engine --url --out');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
