#!/usr/bin/env node
// replay-report.mjs — Aggregate Run M replay results across engines (ES,
// surch-baseline 6f21b85, surch-candidate 30c85e8), compute parity vs ES and
// evaluate gates G1..G5 from replay-plan.md / REDESIGN.md.
//
// Single-VM legacy mode: --es --baseline --candidate (workloads R1a/R1b/R2x1/
// R2x4/R3). Multi-VM fleet mode (REDESIGN.md section 5 lot 3): additionally
// --candidate-replica (m-cand-b), --g1-es/--g1-candidate/--g1-baseline
// (m-g1 R1b_full), --abba-candidate/--abba-baseline (m-g1 G5_abba passes).
//
// Interactive parity is classified via salted keyed topKOrderedHash /
// topKMultisetHash (never raw IDs): ordered hash equal -> identical; multiset
// hash equal -> tie_order; else set_gap. Legacy topKIds records still
// classify the old way. G1 runs on R1b_full (m-g1) when provided, else R1b.
// G2 is judged on S1 (routes with n < 50 report n/a, never pass); G2s
// (indicative) on S2. G5 combines cross-VM candidate-vs-baseline with the
// replica noise floor delta_vm and per-workload stealPct, plus same-VM ABBA.
//
// Writes aggregates only (summary.json + summary.md). Never emits request
// bodies, response documents, query values, or top-k IDs.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCORE_EPS = 1e-9;
const G2_MIN_COUNT = 50;
const R1B_IN_FLIGHT = 3;
const G5_CPU_THRESHOLD_PCT = 5;
const G5_P95_THRESHOLD_PCT = 10;
const PARITY_CLASSES = ['identical', 'tie_order', 'set_gap', 'total_gap', 'status_gap', 'incomplete'];
const SAFE_ENDPOINT_RE = /^\/[a-zA-Z0-9_./:-]*$/;
const RAW_ID_PATH_RE = /(?:^\/deces\/api\/v1\/id\/(?!:id(?:\/|$))[^/]+|\/_doc\/(?!:id(?:\/|$))[^/]+|\/_source\/(?!:id(?:\/|$))[^/]+)/;
const SAFE_ROUTE_RE = /^(?:bulk:_msearch|(?:GET|POST|HEAD) \/deces\/api\/v1\/(?:search|id\/:id|agg|updated|version))(?: \| (?:GET|POST|HEAD) \/[a-zA-Z0-9_./:-]*)?$/;
const QUERYSTRING_VALUE_RE = /\?[a-zA-Z0-9_]+=/;
const ENDPOINT_QUERY_RE = /(?:_search|_count|_msearch|\/deces\/)[^\s]*\?/i;
const BULK_TIE_ORDER_NOTE = 'Bulk _msearch parity compares ordered top-k ID hashes, order-independent (id, score) multiset hashes, totals, and statuses (hashes only, no IDs or scores stored).';
const INTERACTIVE_HASH_NOTE = 'Interactive parity compares salted keyed SHA-256 topKOrderedHash/topKMultisetHash (HMAC with salt derived from the pack key); zero raw _ids leave any VM.';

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

function endpointPathOnly(endpoint) {
  if (typeof endpoint !== 'string') return '';
  const idx = endpoint.indexOf('?');
  return idx === -1 ? endpoint : endpoint.slice(0, idx);
}

function roundRate(num, den) {
  if (!den || den <= 0) return null;
  return Math.round((num / den) * 10000) / 10000;
}

function fmtPct(rate) {
  if (rate === null || rate === undefined) return '-';
  return `${(rate * 100).toFixed(2)}%`;
}

export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  if (p <= 0) return sortedValues[0];
  if (p >= 100) return sortedValues[sortedValues.length - 1];
  const idx = Math.ceil((p / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(sortedValues.length - 1, idx))];
}

export function latencyStats(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { count: 0, p50: null, p95: null, p99: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const round = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1]),
  };
}

function sameIdOrder(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameIdSet(a, b) {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== new Set(b).size) return false;
  for (const id of b) if (!setA.has(id)) return false;
  return true;
}

function isTieOrderOnly(esIds, esScores, suIds, suScores) {
  if (!sameIdSet(esIds, suIds)) return false;
  // If scores are not available on both sides, treat pure reorder as tie_order only
  // when every item is present and scores are missing/null across the board.
  const hasEsScores = Array.isArray(esScores) && esScores.length === esIds.length;
  const hasSuScores = Array.isArray(suScores) && suScores.length === suIds.length;
  if (!hasEsScores || !hasSuScores) return false;

  const esScoreById = new Map();
  for (let i = 0; i < esIds.length; i++) esScoreById.set(esIds[i], esScores[i]);
  const suScoreById = new Map();
  for (let i = 0; i < suIds.length; i++) suScoreById.set(suIds[i], suScores[i]);

  for (let i = 0; i < esIds.length; i++) {
    if (esIds[i] === suIds[i]) continue;
    const ePosScore = esScores[i];
    const sPosScore = suScores[i];
    const sOwnScore = suScoreById.get(esIds[i]);
    if (ePosScore === null && sPosScore === null && sOwnScore === null) continue;
    if (typeof ePosScore !== 'number' || typeof sPosScore !== 'number' || typeof sOwnScore !== 'number') {
      return false;
    }
    if (Math.abs(ePosScore - sPosScore) > SCORE_EPS || Math.abs(ePosScore - sOwnScore) > SCORE_EPS) {
      return false;
    }
  }
  return true;
}

function hashesEqual(a, b) {
  // Hashes may be single strings or arrays (msearch responses).
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  }
  return typeof a === 'string' && a.length > 0 && a === b;
}

function hasInteractiveHashes(rec) {
  if (!rec) return false;
  const o = rec.topKOrderedHash;
  const m = rec.topKMultisetHash;
  const present = (v) => (typeof v === 'string' && v.length > 0) || (Array.isArray(v) && v.length > 0);
  return present(o) || present(m);
}

export function classifyPair(esRec, suRec) {
  if (!esRec || !suRec) return 'incomplete';
  if (esRec.status !== suRec.status) return 'status_gap';

  if (esRec.stream === 'bulk') {
    const esSt = esRec.itemStatuses || [];
    const suSt = suRec.itemStatuses || [];
    const esTot = esRec.itemTotals || [];
    const suTot = suRec.itemTotals || [];
    const esHashes = esRec.itemTopKHashes || [];
    const suHashes = suRec.itemTopKHashes || [];
    const esMulti = esRec.itemTopKMultisetHashes || [];
    const suMulti = suRec.itemTopKMultisetHashes || [];
    const len = Math.max(
      esSt.length, suSt.length,
      esTot.length, suTot.length,
      esHashes.length, suHashes.length,
      esMulti.length, suMulti.length,
    );
    if (len === 0) return 'identical';
    let hasSetGap = false;
    let hasTieOrder = false;
    for (let i = 0; i < len; i++) {
      if (esSt[i] !== suSt[i]) return 'status_gap';
      if (esTot[i]?.value !== suTot[i]?.value || esTot[i]?.relation !== suTot[i]?.relation) {
        return 'total_gap';
      }
      if (esHashes[i] !== suHashes[i]) {
        const eM = esMulti[i];
        const sM = suMulti[i];
        if (typeof eM === 'string' && eM.length > 0 && eM === sM) {
          hasTieOrder = true;
        } else {
          hasSetGap = true;
        }
      }
    }
    if (hasSetGap) return 'set_gap';
    if (hasTieOrder) return 'tie_order';
    return 'identical';
  }

  if (esRec.totalValue !== suRec.totalValue || esRec.totalRelation !== suRec.totalRelation) {
    return 'total_gap';
  }

  // Hash-based interactive parity (multi-VM fleet): keyed hashes only.
  if (hasInteractiveHashes(esRec) || hasInteractiveHashes(suRec)) {
    if (!hasInteractiveHashes(esRec) || !hasInteractiveHashes(suRec)) return 'incomplete';
    if (hashesEqual(esRec.topKOrderedHash, suRec.topKOrderedHash)) return 'identical';
    if (hashesEqual(esRec.topKMultisetHash, suRec.topKMultisetHash)) return 'tie_order';
    return 'set_gap';
  }

  // Legacy raw-ID interactive parity (single-VM packs).
  const esIds = Array.isArray(esRec.topKIds) ? esRec.topKIds : [];
  const suIds = Array.isArray(suRec.topKIds) ? suRec.topKIds : [];
  if (sameIdOrder(esIds, suIds)) return 'identical';
  if (isTieOrderOnly(esIds, esRec.topKScores, suIds, suRec.topKScores)) return 'tie_order';
  return 'set_gap';
}

function emptyParityCounts() {
  return Object.fromEntries(PARITY_CLASSES.map((c) => [c, 0]));
}
function summarizeEngineRecords(records) {
  const workloads = {};
  const byKey = new Map();

  for (const rec of records) {
    if (rec.type === 'workload_meta') {
      const wl = rec.workload;
      const cpuSeconds = rec.cpuUsecDelta !== null && rec.cpuUsecDelta !== undefined
        ? Math.round((rec.cpuUsecDelta / 1e6) * 10000) / 10000
        : null;
      const rows = rec.bulkItems ?? 0;
      const separate = Object.hasOwn(rec, 'cgroupPhasePeakBytes');
      const perSecond = count => count > 0 && rec.wallMs > 0 && !rec.errors && !rec.timeouts && !rec.scrollMissing
        ? count * 1000 / rec.wallMs : null;
      const rowsPerCpuSec = rows > 0 && cpuSeconds !== null && cpuSeconds > 0
        ? Math.round((rows / cpuSeconds) * 1000) / 1000
        : null;
      workloads[wl] = workloads[wl] || { meta: null, routes: {}, endpoints: {}, bulkLatencies: [] };
      workloads[wl].meta = {
        wallMs: rec.wallMs ?? null,
        wallS: rec.wallMs !== null && rec.wallMs !== undefined ? Math.round((rec.wallMs / 1000) * 1000) / 1000 : null,
        cpuSeconds,
        meanCores: cpuSeconds !== null && rec.counterMs > 0 ? rec.cpuUsecDelta / 1000 / rec.counterMs : null,
        throttledSeconds: Number.isFinite(rec.throttledUsecDelta) ? rec.throttledUsecDelta / 1e6 : null,
        rowsPerSecond: perSecond(rows),
        requestsPerSecond: perSecond(rec.interactiveRequests),
        stealPct: rec.stealPct ?? null,
        cgroupPhasePeakBytes: rec.cgroupPhasePeakBytes ?? null,
        cgroupLifetimePeakBytes: rec.cgroupLifetimePeakBytes ?? null,
        // Archived "rss" fields were memory.current and an ambiguous maximum.
        cgroupFinalBytes: (separate ? rec.cgroupFinalBytes : rec.rssFinalBytes) ?? null,
        legacyMemoryMaxBytes: separate ? null : rec.rssPeakBytes ?? null,
        rssPeakBytes: separate ? rec.rssPeakBytes ?? null : null,
        rssFinalBytes: separate ? rec.rssFinalBytes ?? null : null,
        rssAnonFinalBytes: rec.rssAnonFinalBytes ?? null,
        oomCount: rec.oomKillDelta ?? 0,
        oomKillDelta: rec.oomKillDelta ?? null,
        dmesgOomDelta: rec.dmesgOomDelta ?? null,
        restarts: rec.restarts ?? null,
        scrollContextsPeak: rec.scrollContextsPeak ?? 0,
        bulkRequests: rec.bulkRequests ?? 0,
        bulkItems: rows,
        observedMaxInFlight: rec.observedMaxInFlight ?? null,
        rowsPerCpuSec,
        interactiveRequests: rec.interactiveRequests ?? 0,
        errors: rec.errors ?? 0,
        timeouts: rec.timeouts ?? 0,
        scrollMissing: rec.scrollMissing ?? 0,
        abbaPass: rec.abbaPass ?? null,
        parityKeyed: rec.parityKeyed ?? null,
      };
    } else if (rec.type === 'req') {
      const wl = rec.workload;
      workloads[wl] = workloads[wl] || { meta: null, routes: {}, endpoints: {}, bulkLatencies: [] };
      const cleanEndpoint = endpointPathOnly(rec.endpoint);
      const rKey = `${rec.route} | ${rec.method} ${cleanEndpoint}`;
      if (!workloads[wl].routes[rKey]) {
        workloads[wl].routes[rKey] = {
          route: rec.route,
          endpoint: cleanEndpoint,
          method: rec.method,
          latencies: [],
          statuses: {},
          errors: 0,
          timeouts: 0,
        };
      }
      const rb = workloads[wl].routes[rKey];
      rb.latencies.push(rec.latencyMs);
      const sk = String(rec.status);
      rb.statuses[sk] = (rb.statuses[sk] ?? 0) + 1;
      if (!rec.ok) rb.errors++;
      if (rec.error === 'timeout') rb.timeouts++;

      if (rec.stream === 'bulk') {
        workloads[wl].bulkLatencies.push(rec.latencyMs);
      }

      byKey.set(`${wl}\0${rec.stream}\0${rec.idx}`, rec);
    }
  }

  const outWorkloads = {};
  for (const [wl, data] of Object.entries(workloads)) {
    const routesOut = {};
    for (const [k, v] of Object.entries(data.routes)) {
      const lat = latencyStats(v.latencies);
      routesOut[k] = {
        route: v.route,
        endpoint: v.endpoint,
        method: v.method,
        ...lat,
        statuses: v.statuses,
        errors: v.errors,
        timeouts: v.timeouts,
        errorRate: roundRate(v.errors, lat.count),
        timeoutRate: roundRate(v.timeouts, lat.count),
      };
    }
    const bulkLatency = latencyStats(data.bulkLatencies);
    outWorkloads[wl] = {
      ...data.meta,
      bulkBatchLatencyMs: bulkLatency.count > 0 ? bulkLatency : null,
      routes: routesOut,
    };
  }

  return { workloads: outWorkloads, byKey };
}

function computeParity(esMap, suMap) {
  const byWorkload = {};
  const byStream = {
    interactive: emptyParityCounts(),
    bulk: emptyParityCounts(),
  };
  const total = emptyParityCounts();
  const keys = new Set([...esMap.keys(), ...suMap.keys()]);
  for (const key of keys) {
    const parts = key.split('\0');
    const wl = parts[0];
    const stream = parts[1];
    if (!byWorkload[wl]) byWorkload[wl] = emptyParityCounts();
    const cls = classifyPair(esMap.get(key), suMap.get(key));
    byWorkload[wl][cls]++;
    if (stream === 'bulk' || stream === 'interactive') byStream[stream][cls]++;
    total[cls]++;
  }
  return { total, byWorkload, byStream, bulkNote: BULK_TIE_ORDER_NOTE };
}

function resolveR1aInFlight({ meta, es, candidate }) {
  const metaVal = meta?.bulk?.observedMaxInFlight;
  if (Number.isSafeInteger(metaVal) && metaVal >= 1 && metaVal <= 3) {
    return { value: metaVal, source: 'meta.bulk.observedMaxInFlight' };
  }
  const recVal = candidate?.workloads?.R1a?.observedMaxInFlight
    ?? es?.workloads?.R1a?.observedMaxInFlight
    ?? candidate?.workloads?.R1b?.observedMaxInFlight
    ?? es?.workloads?.R1b?.observedMaxInFlight
    ?? candidate?.workloads?.R1b_full?.observedMaxInFlight
    ?? es?.workloads?.R1b_full?.observedMaxInFlight
    ?? null;
  if (Number.isSafeInteger(recVal) && recVal >= 1 && recVal <= 3) {
    return { value: recVal, source: 'workload_meta.observedMaxInFlight (from pack meta)' };
  }
  return { value: null, source: null };
}

// Pick the workload name that carries bulk saturation rows for G1: R1b_full
// on m-g1 (fleet mode) when present, else legacy R1b.
function pickG1Workload(...engines) {
  for (const e of engines) {
    if (e?.workloads?.R1b_full) return 'R1b_full';
  }
  for (const e of engines) {
    if (e?.workloads?.R1b) return 'R1b';
  }
  return 'R1b_full';
}

// Evaluate one G2-style route-p95 gate over a set of workloads. Routes with
// ES n < minCount are reported as n/a (never pass, never fail). When
// indicative is true (G2s on S2), failures are recorded but the gate status
// is 'indicative' instead of fail.
function evaluateRouteP95Gate({
  name,
  workloads: wlList,
  es,
  candidate,
  minCount,
  indicative = false,
}) {
  const checked = [];
  const failures = [];
  const notApplicable = [];
  for (const wl of wlList) {
    const esRoutes = es?.workloads?.[wl]?.routes || {};
    const candRoutes = candidate?.workloads?.[wl]?.routes || {};
    for (const [key, esStats] of Object.entries(esRoutes)) {
      if (esStats.count < minCount) {
        notApplicable.push({
          workload: wl,
          route: key,
          esCount: esStats.count,
          candidateCount: candRoutes[key]?.count ?? 0,
          status: 'n/a',
          reason: `es_count_below_${minCount}`,
        });
        continue;
      }
      const candStats = candRoutes[key];
      const esErrorRate = roundRate(esStats.errors ?? 0, esStats.count) ?? 0;
      const esTimeoutRate = roundRate(esStats.timeouts ?? 0, esStats.count) ?? 0;
      if (!candStats || candStats.count < minCount) {
        const entry = {
          workload: wl,
          route: key,
          esCount: esStats.count,
          candidateCount: candStats?.count ?? 0,
          esP95: esStats.p95,
          candidateP95: candStats?.p95 ?? null,
          ratio: null,
          esErrorRate,
          candidateErrorRate: candStats ? (roundRate(candStats.errors ?? 0, candStats.count) ?? 0) : null,
          esTimeoutRate,
          candidateTimeoutRate: candStats ? (roundRate(candStats.timeouts ?? 0, candStats.count) ?? 0) : null,
          reasons: ['insufficient_candidate_count'],
        };
        checked.push(entry);
        failures.push(entry);
        continue;
      }
      const candErrorRate = roundRate(candStats.errors ?? 0, candStats.count) ?? 0;
      const candTimeoutRate = roundRate(candStats.timeouts ?? 0, candStats.count) ?? 0;
      const reasons = [];
      if (candStats.p95 === null || esStats.p95 === null) reasons.push('missing_p95');
      else if (candStats.p95 > esStats.p95) reasons.push('p95_regression');
      if (candErrorRate > esErrorRate) reasons.push('error_rate_regression');
      if (candTimeoutRate > esTimeoutRate) reasons.push('timeout_rate_regression');
      const ratio = esStats.p95 !== null && esStats.p95 > 0 && candStats.p95 !== null
        ? Math.round((candStats.p95 / esStats.p95) * 1000) / 1000
        : null;
      const entry = {
        workload: wl,
        route: key,
        esCount: esStats.count,
        candidateCount: candStats.count,
        esP95: esStats.p95,
        candidateP95: candStats.p95,
        ratio,
        esErrorRate,
        candidateErrorRate: candErrorRate,
        esTimeoutRate,
        candidateTimeoutRate: candTimeoutRate,
        ...(reasons.length > 0 ? { reasons } : {}),
      };
      checked.push(entry);
      if (reasons.length > 0) failures.push(entry);
    }
  }
  let status;
  if (checked.length === 0) {
    status = 'inconclusive';
  } else if (failures.length === 0) {
    status = 'pass';
  } else {
    status = indicative ? 'indicative_fail' : 'fail';
  }
  return {
    status,
    minCount,
    indicative,
    checked: checked.length,
    routes: checked,
    notApplicable: notApplicable.length,
    notApplicableRoutes: notApplicable,
    failures,
    ...(checked.length === 0 ? { reason: `no_route_with_n_gte_${minCount}` } : {}),
  };
}

// Cross-VM G5: candidate vs baseline on the sync fleet, with the replica
// noise floor delta_vm = |cand_a - cand_b| / mean(cand_a, cand_b) measured
// directly, plus per-workload stealPct. A regression only counts when it
// exceeds both the threshold and the measured inter-VM noise floor.
function evaluateG5CrossVm({ candidate, replica, baseline, workloads: wlList, minCount }) {
  const cpuRegressions = [];
  const p95Regressions = [];
  const noiseFloor = {};
  const steal = {};

  for (const wl of wlList) {
    const candWl = candidate?.workloads?.[wl];
    const repWl = replica?.workloads?.[wl];
    const baseWl = baseline?.workloads?.[wl];
    if (!baseWl) continue;

    // Inter-VM noise floor from the identical replica pair (cand-a vs cand-b).
    if (candWl && repWl) {
      const pair = {};
      if (candWl.cpuSeconds !== null && repWl.cpuSeconds !== null
        && candWl.cpuSeconds > 0 && repWl.cpuSeconds > 0) {
        const mean = (candWl.cpuSeconds + repWl.cpuSeconds) / 2;
        pair.cpuDeltaPct = Math.round((Math.abs(candWl.cpuSeconds - repWl.cpuSeconds) / mean) * 10000) / 100;
      }
      for (const [key, cRoute] of Object.entries(candWl.routes || {})) {
        const rRoute = repWl.routes?.[key];
        if (!rRoute || cRoute.count < minCount || rRoute.count < minCount) continue;
        if (cRoute.p95 === null || rRoute.p95 === null) continue;
        const mean = (cRoute.p95 + rRoute.p95) / 2;
        if (mean <= 0) continue;
        const d = Math.round((Math.abs(cRoute.p95 - rRoute.p95) / mean) * 10000) / 100;
        pair[`p95:${key}`] = d;
      }
      if (Object.keys(pair).length > 0) noiseFloor[wl] = pair;
    }
    if (candWl?.stealPct != null || repWl?.stealPct != null || baseWl?.stealPct != null) {
      steal[wl] = { candidate: candWl?.stealPct ?? null, replica: repWl?.stealPct ?? null, baseline: baseWl?.stealPct ?? null };
    }

    if (!candWl) {
      cpuRegressions.push({
        workload: wl,
        baselineCpuS: baseWl.cpuSeconds ?? null,
        candidateCpuS: null,
        deltaPct: null,
        reason: 'missing_candidate_workload',
      });
      p95Regressions.push({
        workload: wl,
        route: null,
        baselineCount: null,
        candidateCount: 0,
        baselineP95: null,
        candidateP95: null,
        deltaPct: null,
        reason: 'missing_candidate_workload',
      });
      continue;
    }

    // CPU: candidate vs baseline, normalized by CPU-s; noise floor from replica.
    if (baseWl.cpuSeconds !== null && candWl.cpuSeconds !== null && baseWl.cpuSeconds > 0) {
      const pct = Math.round(((candWl.cpuSeconds - baseWl.cpuSeconds) / baseWl.cpuSeconds) * 10000) / 100;
      const floor = noiseFloor[wl]?.cpuDeltaPct ?? 0;
      if (pct > G5_CPU_THRESHOLD_PCT && pct > floor) {
        cpuRegressions.push({
          workload: wl,
          baselineCpuS: baseWl.cpuSeconds,
          candidateCpuS: candWl.cpuSeconds,
          deltaPct: pct,
          noiseFloorPct: floor,
        });
      }
    }

    for (const [key, baseRoute] of Object.entries(baseWl.routes || {})) {
      if (baseRoute.count < minCount) continue;
      const candRoute = candWl.routes?.[key];
      if (!candRoute || candRoute.count < minCount) {
        p95Regressions.push({
          workload: wl,
          route: key,
          baselineCount: baseRoute.count,
          candidateCount: candRoute?.count ?? 0,
          baselineP95: baseRoute.p95,
          candidateP95: candRoute?.p95 ?? null,
          deltaPct: null,
          reason: 'insufficient_candidate_count',
        });
        continue;
      }
      if (baseRoute.p95 !== null && candRoute.p95 !== null && baseRoute.p95 > 0) {
        const pct = Math.round(((candRoute.p95 - baseRoute.p95) / baseRoute.p95) * 10000) / 100;
        const floor = noiseFloor[wl]?.[`p95:${key}`] ?? 0;
        if (pct > G5_P95_THRESHOLD_PCT && pct > floor) {
          p95Regressions.push({
            workload: wl,
            route: key,
            baselineP95: baseRoute.p95,
            candidateP95: candRoute.p95,
            deltaPct: pct,
            noiseFloorPct: floor,
          });
        }
      }
    }
  }

  return {
    cpuRegressions,
    p95Regressions,
    noiseFloor,
    steal,
    status: cpuRegressions.length === 0 && p95Regressions.length === 0 ? 'pass' : 'fail',
    cpuThresholdPct: G5_CPU_THRESHOLD_PCT,
    p95ThresholdPct: G5_P95_THRESHOLD_PCT,
  };
}

// Same-VM ABBA G5 confirmation on m-g1: 4 passes over the identical window
// with engines alternating candidate/baseline/baseline/candidate. Passes are
// matched by abbaPass number; candidate passes are 1 and 4, baseline 2 and 3.
// Zero inter-VM noise by construction (same VM, same window).
function evaluateG5Abba({ abbaCandidate, abbaBaseline, minCount }) {
  if (!abbaCandidate && !abbaBaseline) {
    return { status: 'skipped', reason: 'no_abba_inputs' };
  }
  const candPasses = abbaCandidate?.workloads?.G5_abba ? [abbaCandidate.workloads.G5_abba] : [];
  const basePasses = abbaBaseline?.workloads?.G5_abba ? [abbaBaseline.workloads.G5_abba] : [];
  // Multiple passes arrive as separate G5_abba workload_meta records merged
  // under one key only if the runner wrote them with distinct workload names;
  // replay-run writes one G5_abba meta per invocation with abbaPass set, and
  // summarizeEngineRecords keys by workload — so collect per-pass records
  // from the raw byKey maps instead. Callers pass pre-merged per-pass
  // summaries via abbaCandidatePasses/abbaBaselinePasses when available.
  const candList = abbaCandidate?.abbaPasses ?? candPasses;
  const baseList = abbaBaseline?.abbaPasses ?? basePasses;

  const cpuRegressions = [];
  const p95Regressions = [];
  const pairs = [];
  let comparedMetrics = 0;
  const n = Math.max(candList.length, baseList.length);
  for (let i = 0; i < n; i++) {
    const c = candList[i];
    const b = baseList[i];
    const passNo = c?.abbaPass ?? b?.abbaPass ?? i + 1;
    if (!c || !b) {
      cpuRegressions.push({ pass: passNo, reason: 'missing_abba_pass', candidate: !!c, baseline: !!b });
      continue;
    }
    const pairInfo = {
      candidatePass: c.abbaPass ?? null,
      baselinePass: b.abbaPass ?? null,
      candidateCpuS: c.cpuSeconds ?? null,
      baselineCpuS: b.cpuSeconds ?? null,
      cpuDeltaPct: null,
      routesCompared: 0,
    };
    if (b.cpuSeconds !== null && c.cpuSeconds !== null && b.cpuSeconds > 0) {
      comparedMetrics++;
      const pct = Math.round(((c.cpuSeconds - b.cpuSeconds) / b.cpuSeconds) * 10000) / 100;
      pairInfo.cpuDeltaPct = pct;
      if (pct > G5_CPU_THRESHOLD_PCT) {
        cpuRegressions.push({ pass: passNo, baselineCpuS: b.cpuSeconds, candidateCpuS: c.cpuSeconds, deltaPct: pct });
      }
    }
    for (const [key, bRoute] of Object.entries(b.routes || {})) {
      if (bRoute.count < minCount) continue;
      const cRoute = c.routes?.[key];
      if (!cRoute || cRoute.count < minCount) {
        p95Regressions.push({
          pass: passNo, route: key, baselineCount: bRoute.count,
          candidateCount: cRoute?.count ?? 0, reason: 'insufficient_candidate_count',
        });
        continue;
      }
      if (bRoute.p95 !== null && cRoute.p95 !== null && bRoute.p95 > 0) {
        comparedMetrics++;
        pairInfo.routesCompared++;
        const pct = Math.round(((cRoute.p95 - bRoute.p95) / bRoute.p95) * 10000) / 100;
        if (pct > G5_P95_THRESHOLD_PCT) {
          p95Regressions.push({ pass: passNo, route: key, baselineP95: bRoute.p95, candidateP95: cRoute.p95, deltaPct: pct });
        }
      }
    }
    pairs.push(pairInfo);
  }
  const hasFailures = cpuRegressions.length > 0 || p95Regressions.length > 0;
  return {
    status: hasFailures ? 'fail' : (comparedMetrics === 0 ? 'inconclusive' : 'pass'),
    ...(comparedMetrics === 0 && !hasFailures ? { reason: 'no_comparable_abba_metrics' } : {}),
    sameVm: true,
    passes: {
      candidate: candList.map((p) => p.abbaPass ?? null),
      baseline: baseList.map((p) => p.abbaPass ?? null),
    },
    pairs,
    cpuThresholdPct: G5_CPU_THRESHOLD_PCT,
    p95ThresholdPct: G5_P95_THRESHOLD_PCT,
    cpuRegressions,
    p95Regressions,
  };
}

function evaluateGates({
  es,
  baseline,
  candidate,
  replica = null,
  g1Es = null,
  g1Candidate = null,
  g1Baseline = null,
  abbaCandidate = null,
  abbaBaseline = null,
  parityCandidateVsEs,
  meta = null,
  g2MinCount = G2_MIN_COUNT,
}) {
  const fleetMode = !!(meta?.slices && Object.keys(meta.slices).length > 0);

  // G1: matching throughput: rows per CPU-s Surch >= 2.0 x ES, judged on
  // R1b_full (m-g1, isolated, zero inter-VM noise) in fleet mode, else R1b.
  const r1a = resolveR1aInFlight({ meta, es: g1Es ?? es, candidate: g1Candidate ?? candidate });
  const g1Wl = pickG1Workload(g1Es, g1Candidate, es, candidate);
  const g1EsSrc = g1Es ?? es;
  const g1CandSrc = g1Candidate ?? candidate;
  const r1bEs = g1EsSrc?.workloads?.[g1Wl]?.rowsPerCpuSec ?? null;
  const r1bCand = g1CandSrc?.workloads?.[g1Wl]?.rowsPerCpuSec ?? null;
  let g1;
  if (r1bEs === null || r1bCand === null || r1bEs <= 0) {
    g1 = {
      status: 'inconclusive',
      reason: 'missing_r1b_rows_per_cpu_s',
      workload: g1Wl,
      esRowsPerCpuSec: r1bEs,
      candidateRowsPerCpuSec: r1bCand,
      ratio: null,
      r1aInFlight: r1a.value,
      r1aInFlightSource: r1a.source,
      r1bInFlight: R1B_IN_FLIGHT,
    };
  } else {
    const ratio = Math.round((r1bCand / r1bEs) * 1000) / 1000;
    g1 = {
      status: ratio >= 2.0 ? 'pass' : 'fail',
      workload: g1Wl,
      esRowsPerCpuSec: r1bEs,
      candidateRowsPerCpuSec: r1bCand,
      ratio,
      threshold: 2.0,
      r1aInFlight: r1a.value,
      r1aInFlightSource: r1a.source,
      r1bInFlight: R1B_IN_FLIGHT,
    };
  }

  // G2: route p95 on S1 (fleet) or R2x1+R3 (legacy). Routes with ES n < 50
  // report n/a (never pass). G2s: indicative saturation gate on S2.
  const g2Workloads = fleetMode
    ? ['S1']
    : ['R2x1', 'R3'].filter((wl) => es?.workloads?.[wl] || candidate?.workloads?.[wl]);
  const g2 = evaluateRouteP95Gate({
    name: 'G2',
    workloads: g2Workloads,
    es,
    candidate,
    minCount: g2MinCount,
    indicative: false,
  });
  let g2s = null;
  if (fleetMode && (es?.workloads?.S2 || candidate?.workloads?.S2)) {
    g2s = evaluateRouteP95Gate({
      name: 'G2s',
      workloads: ['S2'],
      es,
      candidate,
      minCount: g2MinCount,
      indicative: true,
    });
  }

  // G3: parity: 0 total gap, 0 unexplained set gap, status parity. Fleet
  // mode covers all S1+S2 interactive requests plus all R1b_full bulk
  // batches via keyed hashes (parity computed by the caller over the
  // merged record sets). In fleet mode, refuse unkeyed parity records.
  const pt = parityCandidateVsEs?.total ?? emptyParityCounts();
  let unkeyedWorkloads = [];
  if (fleetMode) {
    for (const [engLabel, eng] of [['es', es], ['surch-candidate', candidate], ['surch-baseline', baseline], ['surch-candidate-replica', replica], ['g1-es', g1Es], ['g1-surch-candidate', g1Candidate], ['g1-surch-baseline', g1Baseline]]) {
      if (!eng) continue;
      for (const [wl, stats] of Object.entries(eng.workloads || {})) {
        if (stats.parityKeyed === false) unkeyedWorkloads.push(`${engLabel}:${wl}`);
      }
    }
  }
  const g3Ok = pt.total_gap === 0 && pt.set_gap === 0 && pt.status_gap === 0 && pt.incomplete === 0 && unkeyedWorkloads.length === 0;
  const g3 = {
    status: g3Ok ? 'pass' : 'fail',
    totalGap: pt.total_gap,
    setGap: pt.set_gap,
    statusGap: pt.status_gap,
    incomplete: pt.incomplete,
    tieOrder: pt.tie_order,
    identical: pt.identical,
    keyedHashes: fleetMode && unkeyedWorkloads.length === 0,
    ...(unkeyedWorkloads.length > 0 ? { unkeyedWorkloads } : {}),
    note: fleetMode ? INTERACTIVE_HASH_NOTE : BULK_TIE_ORDER_NOTE,
  };

  // G4: stability: 0 container-scoped cgroup OOM kills, 0 restarts,
  // RSS final <= RSS peak, across candidate, replica and m-g1 engines.
  const g4Issues = [];
  const g4Engines = { candidate, replica, 'g1-candidate': g1Candidate, 'g1-baseline': g1Baseline };
  for (const [label, eng] of Object.entries(g4Engines)) {
    if (!eng) continue;
    for (const [wl, stats] of Object.entries(eng.workloads || {})) {
      if ((stats.oomCount ?? 0) > 0) g4Issues.push({ engine: label, workload: wl, reason: 'oom', value: stats.oomCount });
      if ((stats.restarts ?? 0) > 0) g4Issues.push({ engine: label, workload: wl, reason: 'restart', value: stats.restarts });
      if (stats.rssFinalBytes !== null && stats.rssPeakBytes !== null && stats.rssFinalBytes > stats.rssPeakBytes) {
        g4Issues.push({ engine: label, workload: wl, reason: 'rss_final_gt_peak', rssFinalBytes: stats.rssFinalBytes, rssPeakBytes: stats.rssPeakBytes });
      }
      const max = stats.cgroupPhasePeakBytes ?? stats.legacyMemoryMaxBytes;
      if (max != null && stats.cgroupFinalBytes > max) g4Issues.push({ engine: label, workload: wl, reason: 'memory_final_gt_peak' });
    }
  }
  const g4 = {
    status: g4Issues.length === 0 ? 'pass' : 'fail',
    issues: g4Issues,
    oomSource: 'cgroup memory.events oom_kill delta only (dmesgOomDelta informational)',
    note: 'R4 soak not run (out of scope)',
  };

  // G5: non-regression candidate 30c85e8 vs baseline 6f21b85: CPU <= +5%,
  // route p95 <= +10%. Dual proof: (1) cross-VM on the sync fleet with
  // replica noise floor delta_vm and stealPct; (2) same-VM ABBA on m-g1.
  let g5;
  if (!baseline && !abbaCandidate && !abbaBaseline) {
    g5 = { status: 'skipped', reason: 'no_baseline_provided' };
  } else {
    const g5WlList = fleetMode
      ? ['S1', 'S2'].filter((wl) => baseline?.workloads?.[wl] || candidate?.workloads?.[wl])
      : Object.keys(baseline?.workloads || {});
    const crossVm = baseline
      ? evaluateG5CrossVm({ candidate, replica, baseline, workloads: g5WlList, minCount: g2MinCount })
      : { status: 'skipped', reason: 'no_baseline_provided', cpuRegressions: [], p95Regressions: [], noiseFloor: {}, steal: {} };
    const abba = evaluateG5Abba({ abbaCandidate, abbaBaseline, minCount: g2MinCount });
    const parts = [crossVm, abba].filter((p) => p.status !== 'skipped');
    const failed = parts.some((p) => p.status === 'fail' || p.status === 'indicative_fail');
    g5 = {
      status: parts.length === 0 ? 'skipped' : (failed ? 'fail' : 'pass'),
      crossVm,
      abba,
      cpuThresholdPct: G5_CPU_THRESHOLD_PCT,
      p95ThresholdPct: G5_P95_THRESHOLD_PCT,
      // Backward-compatible top-level arrays (cross-VM view).
      cpuRegressions: crossVm.cpuRegressions ?? [],
      p95Regressions: crossVm.p95Regressions ?? [],
    };
  }

  const gates = { G1: g1, G2: g2, G3: g3, G4: g4, G5: g5 };
  if (g2s) gates.G2s = g2s;
  return gates;
}

export function assertNoForbiddenFields(obj, path = '', keyName = '') {
  if (typeof obj === 'string') {
    if (keyName === 'endpoint' && (!SAFE_ENDPOINT_RE.test(obj) || RAW_ID_PATH_RE.test(obj))) {
      throw new Error(`Forbidden or unsafe endpoint value at ${path}`);
    }
    if (keyName === 'route' && !SAFE_ROUTE_RE.test(obj)) {
      throw new Error(`Forbidden or unsafe route value at ${path}`);
    }
    if (QUERYSTRING_VALUE_RE.test(obj) || ENDPOINT_QUERY_RE.test(obj)) {
      throw new Error(`Forbidden querystring value at ${path}`);
    }
    return;
  }
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoForbiddenFields(v, `${path}[${i}]`, keyName));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'body' || k === '_source' || k === 'topKIds' || k === 'topKScores' || k === 'scroll_id' || k === 'queryValue') {
      throw new Error(`Forbidden field ${path}.${k} in aggregate summary`);
    }
    if (QUERYSTRING_VALUE_RE.test(k) || ENDPOINT_QUERY_RE.test(k)) {
      throw new Error(`Forbidden querystring in object key at ${path || '<root>'}`);
    }
    if (RAW_ID_PATH_RE.test(k)) {
      throw new Error(`Forbidden raw id in object key at ${path || '<root>'}`);
    }
    assertNoForbiddenFields(v, `${path}.${k}`, k);
  }
}

// Normalize and validate value-free indexing metrics from AMEND2 builders.
function sanitizeIndexSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const allowed = new Set(['refresh_interval', 'number_of_replicas', 'number_of_shards', 'translog.durability', 'queries.cache.enabled']);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.has(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeCountSample(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const pickStr = (v) => (typeof v === 'string' ? v : null);
  const pickBool = (v) => (typeof v === 'boolean' ? v : null);
  return {
    ts: pickStr(raw.ts),
    elapsed_s: pickNum(raw.elapsed_s),
    count: pickNum(raw.count),
    http_code: pickNum(raw.http_code),
    dur_ms: pickNum(raw.dur_ms),
    delta_s: pickNum(raw.delta_s),
    delta_docs: pickNum(raw.delta_docs),
    docs_per_s: pickNum(raw.docs_per_s),
    during_ingest: pickBool(raw.during_ingest),
    error_type: pickStr(raw.error_type),
  };
}

function sanitizeIngestCounts(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const series = Array.isArray(raw.series)
    ? raw.series.map(sanitizeCountSample).filter(Boolean)
    : [];
  return {
    interval_target_s: pickNum(raw.interval_target_s),
    sample_1: sanitizeCountSample(raw.sample_1),
    sample_2: sanitizeCountSample(raw.sample_2),
    delta_s: pickNum(raw.delta_s),
    delta_docs: pickNum(raw.delta_docs),
    docs_per_s_interval: pickNum(raw.docs_per_s_interval),
    series,
  };
}

function sanitizeCpuBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const pickStr = (v) => (typeof v === 'string' ? v : null);
  return {
    ts: pickStr(raw.ts),
    minute: pickNum(raw.minute),
    elapsed_s: pickNum(raw.elapsed_s),
    delta_s: pickNum(raw.delta_s),
    engine_cpu_s: pickNum(raw.engine_cpu_s),
    engine_cpu_cores: pickNum(raw.engine_cpu_cores),
    engine_cpu_pct: pickNum(raw.engine_cpu_pct),
    backend_cpu_s: pickNum(raw.backend_cpu_s),
    backend_cpu_cores: pickNum(raw.backend_cpu_cores),
    backend_cpu_pct: pickNum(raw.backend_cpu_pct),
    engine_mem_bytes: pickNum(raw.engine_mem_bytes),
    backend_mem_bytes: pickNum(raw.backend_mem_bytes),
    engine_anon_bytes: pickNum(raw.engine_anon_bytes),
    backend_anon_bytes: pickNum(raw.backend_anon_bytes),
    count: pickNum(raw.count),
    count_http_code: pickNum(raw.count_http_code),
    count_dur_ms: pickNum(raw.count_dur_ms),
    docs_per_s: pickNum(raw.docs_per_s),
  };
}

function sanitizeCoreStatsBlock(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    count: pickNum(raw.count) ?? 0,
    p50: pickNum(raw.p50),
    p95: pickNum(raw.p95),
    max: pickNum(raw.max),
  };
}

function sanitizeCoresSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    filter_min_delta_s: typeof raw.filter_min_delta_s === 'number' && Number.isFinite(raw.filter_min_delta_s)
      ? raw.filter_min_delta_s : 0,
    engine: sanitizeCoreStatsBlock(raw.engine),
    backend: sanitizeCoreStatsBlock(raw.backend),
  };
}

function sanitizeAnonSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    engine_peak_bytes: pickNum(raw.engine_peak_bytes),
    backend_peak_bytes: pickNum(raw.backend_peak_bytes),
  };
}

function coreStatsFromValues(values) {
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, p50: null, p95: null, max: null };
  const round3 = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
  return {
    count: sorted.length,
    p50: round3(percentile(sorted, 50)),
    p95: round3(percentile(sorted, 95)),
    max: round3(sorted[sorted.length - 1]),
  };
}

export function computeCoresSummary(cpuPerMin, rawSummary = null) {
  if (rawSummary?.engine && rawSummary?.backend && (rawSummary.engine.count > 0 || rawSummary.backend.count > 0)) {
    return rawSummary;
  }
  const rows = Array.isArray(cpuPerMin) ? cpuPerMin : [];
  if (rows.length === 0) return null;
  const full = rows.filter((r) => typeof r.delta_s === 'number' && r.delta_s >= 5);
  const use = full.length > 0 ? full : rows;
  return {
    filter_min_delta_s: full.length > 0 ? 5 : 0,
    engine: coreStatsFromValues(use.map((r) => r.engine_cpu_cores)),
    backend: coreStatsFromValues(use.map((r) => r.backend_cpu_cores)),
  };
}

export function computeAnonPeak(cpuPerMin, rawAnonSummary = null, fallbackEngineAnon = null) {
  const rows = Array.isArray(cpuPerMin) ? cpuPerMin : [];
  const maxOf = (arr) => {
    const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
    return nums.length > 0 ? Math.max(...nums) : null;
  };
  const eng = rawAnonSummary?.engine_peak_bytes ?? maxOf(rows.map((r) => r.engine_anon_bytes)) ?? fallbackEngineAnon ?? null;
  const be = rawAnonSummary?.backend_peak_bytes ?? maxOf(rows.map((r) => r.backend_anon_bytes)) ?? null;
  return { engine_peak_bytes: eng, backend_peak_bytes: be };
}

function buildMonotoneSeries(series) {
  if (!Array.isArray(series) || series.length === 0) return [];
  const valid = series
    .filter((s) => s && typeof s.elapsed_s === 'number' && Number.isFinite(s.elapsed_s)
      && s.elapsed_s >= 0 && typeof s.count === 'number' && Number.isFinite(s.count)
      && s.count >= 0 && (s.http_code === null || s.http_code === undefined || s.http_code === 200))
    .sort((a, b) => a.elapsed_s - b.elapsed_s);
  if (valid.length === 0) return [];
  // Anchor strictly at the first real valid sample — never synthesize (0, 0).
  const pts = [];
  let maxC = -1;
  for (const s of valid) {
    if (s.count > maxC) maxC = s.count;
    if (pts.length > 0 && pts[pts.length - 1].t === s.elapsed_s) {
      pts[pts.length - 1].c = maxC;
    } else {
      pts.push({ t: s.elapsed_s, c: maxC });
    }
  }
  return pts;
}

function interpolateTimeAt(pts, target) {
  if (!Array.isArray(pts) || pts.length === 0) return null;
  const firstT = pts[0].t;
  const firstC = pts[0].c;
  const peak = pts[pts.length - 1].c;
  if (target < firstC || target > peak) return null;
  if (target === firstC) return firstT;
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    if (p1.c >= target) {
      const dc = p1.c - p0.c;
      if (dc <= 0) return p1.t;
      return p0.t + ((target - p0.c) / dc) * (p1.t - p0.t);
    }
  }
  return null;
}

export function computeRateOverDocRange(series, loDocs, hiDocs) {
  if (typeof loDocs !== 'number' || typeof hiDocs !== 'number'
    || !Number.isFinite(loDocs) || !Number.isFinite(hiDocs) || hiDocs <= loDocs) {
    return null;
  }
  const pts = buildMonotoneSeries(series);
  if (pts.length < 2) return null;
  const tLo = interpolateTimeAt(pts, loDocs);
  const tHi = interpolateTimeAt(pts, hiDocs);
  if (tLo === null || tHi === null || tHi <= tLo) return null;
  return Math.round(((hiDocs - loDocs) / (tHi - tLo)) * 100) / 100;
}

export function computeIngestBands(series, bandSize = 5_000_000) {
  if (!Array.isArray(series) || series.length === 0 || !(bandSize > 0)) return [];
  const pts = buildMonotoneSeries(series);
  if (pts.length < 2) return [];
  const firstT = pts[0].t;
  const firstC = pts[0].c;
  const endT = pts[pts.length - 1].t;
  const peak = pts[pts.length - 1].c;
  if (peak <= firstC || endT <= firstT) return [];

  const round2 = (x) => Math.round(x * 100) / 100;
  const round3 = (x) => Math.round(x * 1000) / 1000;
  const labelN = (n) => (n === 0 ? '0' : `${Math.round(n / 1_000_000)}`);
  const bands = [];
  const firstBandLo = Math.floor(firstC / bandSize) * bandSize;
  for (let lo = firstBandLo; lo < peak; lo += bandSize) {
    const hi = lo + bandSize;
    const startDocs = Math.max(lo, firstC);
    const endDocs = Math.min(hi, peak);
    if (endDocs <= startDocs) continue;
    const tLo = interpolateTimeAt(pts, startDocs);
    const tHi = interpolateTimeAt(pts, endDocs);
    if (tLo === null || tHi === null || tHi <= tLo) continue;
    const partial = startDocs > lo || endDocs < hi;
    bands.push({
      label: `${labelN(lo)}-${labelN(hi)}M`,
      band_lo: lo,
      band_hi: hi,
      start_docs: startDocs,
      end_docs: endDocs,
      start_s: round3(tLo),
      end_s: round3(tHi),
      docs_per_s: round2((endDocs - startDocs) / (tHi - tLo)),
      partial,
    });
  }
  return bands;
}

function formatBandDocsLabel(lo, hi) {
  const fmtM = (n) => {
    if (n === 0) return '0';
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}` : `${Number(m.toFixed(2))}`;
  };
  return `${fmtM(lo)}-${fmtM(hi)}M`;
}

function buildWriteScalingSummary(byEngine, bandSize = 5_000_000) {
  const entries = Object.values(byEngine);
  const hasScalingData = entries.some((e) => (
    (e.ingest_counts?.series?.length ?? 0) > 0
    || e.cores_summary !== null
    || /^surch-w(1|8|30)$/.test(e.engine ?? '')
    || /^m-build-w(1|8|30)$/.test(e.slot ?? '')
  ));
  if (!hasScalingData) return null;

  const slots = [];
  const byWriterKey = {};
  const seriesByWriterKey = {};
  for (const e of entries) {
    const series = e.ingest_counts?.series ?? [];
    const pts = buildMonotoneSeries(series);
    const bands = computeIngestBands(series, bandSize);
    const cores = computeCoresSummary(e.cpu_per_min, e.cores_summary);
    const anon = computeAnonPeak(e.cpu_per_min, e.anon_summary, e.rss_anon_bytes);
    const firstBand = bands.length > 0 && bands[0].band_lo === 0 ? bands[0] : null;
    const rec = {
      slot: e.slot,
      engine: e.engine,
      label: e.display_label || e.engine,
      verdict: e.verdict,
      timed_out: e.timed_out ?? false,
      docs: e.docs,
      docs_per_s_mean: e.docs_per_s,
      bands,
      band_0_5m_docs_per_s: firstBand ? firstBand.docs_per_s : null,
      band_0_5m_partial: firstBand ? firstBand.partial : null,
      failed_subchunks: e.failed_subchunks,
      retried_chunks: e.retried_chunks,
      cores_summary: cores,
      refresh_s: e.refresh_s,
      engine_anon_peak_bytes: anon.engine_peak_bytes,
      backend_anon_peak_bytes: anon.backend_peak_bytes,
      samples_count: series.length,
      first_sample_elapsed_s: pts.length > 0 ? pts[0].t : null,
      first_sample_docs: pts.length > 0 ? pts[0].c : null,
      peak_sample_docs: pts.length > 0 ? pts[pts.length - 1].c : null,
    };
    slots.push(rec);
    if (e.engine === 'surch-w1' || e.slot === 'm-build-w1') {
      byWriterKey.w1 = rec;
      seriesByWriterKey.w1 = { series, pts };
    } else if (e.engine === 'surch-w8' || e.slot === 'm-build-w8') {
      byWriterKey.w8 = rec;
      seriesByWriterKey.w8 = { series, pts };
    } else if (e.engine === 'surch-w30' || e.slot === 'm-build-w30') {
      byWriterKey.w30 = rec;
      seriesByWriterKey.w30 = { series, pts };
    }
  }

  const ratio = (num, den) => {
    if (typeof num !== 'number' || typeof den !== 'number' || !Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
      return null;
    }
    return Math.round((num / den) * 100) / 100;
  };

  let ratios = null;
  if (byWriterKey.w1 || byWriterKey.w8 || byWriterKey.w30) {
    // Compare all present writer slots on ONE identical observed doc band
    // (earliest shared band starting at max(first_sample_docs) up to min(bandHi, min(peak_sample_docs))).
    const active = ['w1', 'w8', 'w30']
      .filter((k) => byWriterKey[k])
      .map((k) => ({ key: k, ...seriesByWriterKey[k] }))
      .filter((a) => a.pts.length >= 2 && a.pts[a.pts.length - 1].c > a.pts[0].c && a.pts[a.pts.length - 1].t > a.pts[0].t);

    let commonLo = null;
    let commonHi = null;
    let bandLabel = null;
    let anyPartial = false;
    if (active.length > 0) {
      const maxFirst = Math.max(...active.map((a) => a.pts[0].c));
      const minPeak = Math.min(...active.map((a) => a.pts[a.pts.length - 1].c));
      if (minPeak > maxFirst) {
        const nomLo = Math.floor(maxFirst / bandSize) * bandSize;
        const nomHi = nomLo + bandSize;
        commonLo = maxFirst;
        commonHi = Math.min(nomHi, minPeak);
        bandLabel = formatBandDocsLabel(commonLo, commonHi);
        anyPartial = commonLo > nomLo || commonHi < nomHi;
      }
    }

    const r1 = commonLo !== null && seriesByWriterKey.w1
      ? computeRateOverDocRange(seriesByWriterKey.w1.series, commonLo, commonHi)
      : null;
    const r8 = commonLo !== null && seriesByWriterKey.w8
      ? computeRateOverDocRange(seriesByWriterKey.w8.series, commonLo, commonHi)
      : null;
    const r30 = commonLo !== null && seriesByWriterKey.w30
      ? computeRateOverDocRange(seriesByWriterKey.w30.series, commonLo, commonHi)
      : null;

    ratios = {
      band: bandLabel,
      start_docs: commonLo,
      end_docs: commonHi,
      w1_docs_per_s: r1,
      w8_docs_per_s: r8,
      w30_docs_per_s: r30,
      ratio_8w_1w: ratio(r8, r1),
      ratio_30w_1w: ratio(r30, r1),
      ratio_30w_8w: ratio(r30, r8),
      any_partial: anyPartial,
    };
  }

  return { slots, ratios };
}

function sanitizeIndexingEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const pickStr = (v) => (typeof v === 'string' ? v : null);
  const pickBool = (v) => (typeof v === 'boolean' ? v : null);
  const entry = {
    slot: pickStr(raw.slot),
    engine: pickStr(raw.engine),
    display_label: pickStr(raw.display_label),
    image: pickStr(raw.image),
    ok: pickBool(raw.ok),
    bulk_ok: pickBool(raw.bulk_ok ?? raw.ok),
    verdict: pickStr(raw.verdict) ?? (pickBool(raw.ok) === null ? null : (raw.ok ? 'PASS' : 'FAIL')),
    bulk_fail_reasons: Array.isArray(raw.bulk_fail_reasons) ? raw.bulk_fail_reasons.filter((x) => typeof x === 'string') : [],
    docs: pickNum(raw.docs),
    expected: pickNum(raw.expected),
    wall_s: pickNum(raw.wall_s),
    barrier_wall_s: pickNum(raw.barrier_wall_s),
    visible_durable_s: pickNum(raw.visible_durable_s),
    wall_scope: pickStr(raw.wall_scope),
    recipe_log_wall_s: pickNum(raw.recipe_log_wall_s),
    sync_wall_s: pickNum(raw.sync_wall_s),
    docs_per_s: pickNum(raw.docs_per_s),
    refresh_s: pickNum(raw.refresh_s),
    restore_settings_s: pickNum(raw.restore_settings_s),
    cpu_s: pickNum(raw.cpu_s),
    cpu_scope: pickStr(raw.cpu_scope),
    cpu_s_per_doc: pickNum(raw.cpu_s_per_doc),
    cpu_s_per_1m_docs: pickNum(raw.cpu_s_per_1m_docs),
    engine_cpu_s: pickNum(raw.engine_cpu_s),
    backend_cpu_s: pickNum(raw.backend_cpu_s),
    total_cpu_s: pickNum(raw.total_cpu_s),
    total_cpu_s_per_doc: pickNum(raw.total_cpu_s_per_doc),
    rss_peak_bytes: pickNum(raw.rss_peak_bytes ?? raw.memory_peak_bytes),
    rss_anon_bytes: pickNum(raw.rss_anon_bytes),
    memory_peak_readable: pickBool(raw.memory_peak_readable),
    memory_peak_error: pickStr(raw.memory_peak_error),
    backend_memory_peak_bytes: pickNum(raw.backend_memory_peak_bytes),
    backend_memory_peak_readable: pickBool(raw.backend_memory_peak_readable),
    backend_memory_peak_error: pickStr(raw.backend_memory_peak_error),
    backend_docker_mem_peak_bytes: pickNum(raw.backend_docker_mem_peak_bytes),
    ingest_counts: sanitizeIngestCounts(raw.ingest_counts),
    cpu_per_min: Array.isArray(raw.cpu_per_min) ? raw.cpu_per_min.map(sanitizeCpuBucket).filter(Boolean) : [],
    cores_summary: sanitizeCoresSummary(raw.cores_summary),
    anon_summary: sanitizeAnonSummary(raw.anon_summary),
    timed_out: pickBool(raw.timed_out),
    cap_elapsed_s: pickNum(raw.cap_elapsed_s),
    docs_at_cap: pickNum(raw.docs_at_cap),
    docs_after_stop: pickNum(raw.docs_after_stop),
    stop_elapsed_s: pickNum(raw.stop_elapsed_s),
    stop_wall_s: pickNum(raw.stop_wall_s),
    stop_method: pickStr(raw.stop_method),
    fits_10gi_pod: pickBool(raw.fits_10gi_pod),
    fits_10gi_pod_scope: pickStr(raw.fits_10gi_pod_scope),
    index_disk_bytes: pickNum(raw.index_disk_bytes),
    segment_count: pickNum(raw.segment_count),
    flush_s: pickNum(raw.flush_s),
    snapshot_wall_s: pickNum(raw.snapshot_wall_s),
    snapshot_bytes: pickNum(raw.snapshot_bytes),
    errors: pickNum(raw.errors),
    item_errors: pickNum(raw.item_errors),
    hard_failures: pickNum(raw.hard_failures),
    http_429_count: pickNum(raw.http_429_count),
    inserted_chunks: pickNum(raw.inserted_chunks),
    inserted_lines: pickNum(raw.inserted_lines),
    retried_chunks: pickNum(raw.retried_chunks),
    failed_subchunks: pickNum(raw.failed_subchunks),
    data_loss_docs: pickNum(raw.data_loss_docs),
    data_loss_pct: pickNum(raw.data_loss_pct),
    ooops_count: pickNum(raw.ooops_count),
    connection_timeouts: pickNum(raw.connection_timeouts),
    count_match: pickBool(raw.count_match),
    build_method: pickStr(raw.build_method),
    dataprep_backend_image: pickStr(raw.dataprep_backend_image),
    dataprep_connector: pickStr(raw.dataprep_connector),
    dataprep_input_prefix: pickStr(raw.dataprep_input_prefix),
    dataprep_bucket: pickStr(raw.dataprep_bucket),
    dataprep_recipe: pickStr(raw.dataprep_recipe),
    chunk_size: pickNum(raw.chunk_size),
    es_threads: pickNum(raw.es_threads),
    recipe_threads: pickNum(raw.recipe_threads),
    recipe_queue: pickNum(raw.recipe_queue),
    es_chunk: pickNum(raw.es_chunk),
    es_max_tries: pickNum(raw.es_max_tries),
    workers: pickNum(raw.workers),
    concurrency: pickNum(raw.concurrency),
    docs_per_request: pickNum(raw.docs_per_request),
    max_bytes_per_request: pickNum(raw.max_bytes_per_request),
    loader_mode: pickStr(raw.loader_mode),
    container_memory: pickStr(raw.container_memory),
    container_cpus: pickStr(raw.container_cpus),
    es_heap: pickStr(raw.es_heap),
    host_cpus: pickNum(raw.host_cpus),
    host_mem_mib: pickNum(raw.host_mem_mib),
    load_settings: sanitizeIndexSettings(raw.load_settings),
    restored_settings: sanitizeIndexSettings(raw.restored_settings),
    observed_settings: sanitizeIndexSettings(raw.observed_settings),
    settings_source: pickStr(raw.settings_source),
    // Réponse BRUTE du GET _settings au lancement de la passe (arbitrage swarm 28/12,
    // point 3) — pass-through tel quel (objet ou null), sans filtrage de champs.
    settings_at_start: raw.settings_at_start !== null && typeof raw.settings_at_start === 'object' ? raw.settings_at_start : null,
    recipe_index_settings_sha256: pickStr(raw.recipe_index_settings_sha256),
    oom_kill: pickNum(raw.oom_kill),
    docker_oom_killed: pickBool(raw.docker_oom_killed),
  };
  // Temps principal comparé (arbitrage swarm 28/12 15:53:30Z) : visible_durable_s
  // quand le reçu le porte (dataprep post-barrière) ; repli EXPLICITE sur wall_s
  // (ancien calcul) sinon — scope publié, jamais de valeur inventée.
  if (typeof entry.visible_durable_s === 'number') {
    entry.main_time_s = entry.visible_durable_s;
    entry.main_time_scope = 'visible_durable_s';
  } else if (typeof entry.wall_s === 'number') {
    entry.main_time_s = entry.wall_s;
    entry.main_time_scope = 'wall_s_legacy_fallback';
  } else {
    entry.main_time_s = null;
    entry.main_time_scope = null;
  }
  return entry;
}

function pctDelta(cand, base) {
  if (typeof cand !== 'number' || typeof base !== 'number' || !Number.isFinite(cand) || !Number.isFinite(base) || base === 0) {
    return null;
  }
  return Math.round(((cand - base) / base) * 10000) / 100;
}

export function buildIndexingSummary(indexingRecords) {
  if (!Array.isArray(indexingRecords) || indexingRecords.length === 0) return null;
  const byEngine = {};
  for (const raw of indexingRecords) {
    const entry = sanitizeIndexingEntry(raw);
    if (!entry || !entry.engine) continue;
    byEngine[entry.engine] = entry;
  }
  if (Object.keys(byEngine).length === 0) return null;
  const cand = byEngine['surch-candidate'] ?? null;
  const base = byEngine['surch-baseline'] ?? null;
  const g5Delta = cand && base ? {
    main_time_s_pct: pctDelta(cand.main_time_s, base.main_time_s),
    main_time_scope: cand.main_time_scope === base.main_time_scope ? cand.main_time_scope : 'mixed',
    wall_s_pct: pctDelta(cand.wall_s, base.wall_s),
    docs_per_s_pct: pctDelta(cand.docs_per_s, base.docs_per_s),
    cpu_s_per_doc_pct: pctDelta(cand.cpu_s_per_doc, base.cpu_s_per_doc),
    rss_peak_bytes_pct: pctDelta(cand.rss_peak_bytes, base.rss_peak_bytes),
    index_disk_bytes_pct: pctDelta(cand.index_disk_bytes, base.index_disk_bytes),
    snapshot_wall_s_pct: pctDelta(cand.snapshot_wall_s, base.snapshot_wall_s),
    snapshot_bytes_pct: pctDelta(cand.snapshot_bytes, base.snapshot_bytes),
  } : null;
  const docCounts = {};
  const positiveCounts = [];
  for (const [eng, entry] of Object.entries(byEngine)) {
    if (typeof entry.docs === 'number' && Number.isFinite(entry.docs)) {
      docCounts[eng] = entry.docs;
      if (entry.docs > 0) positiveCounts.push(entry.docs);
    }
  }
  const docCountConsistent = positiveCounts.length >= 2
    ? positiveCounts.every((c) => c === positiveCounts[0])
    : null;
  const writeScaling = buildWriteScalingSummary(byEngine);
  return {
    reportOnly: true,
    note: 'AMEND2 indexing benchmark on PRO2-L (report only; gates owner-defined later).',
    doc_counts: docCounts,
    doc_count_consistent: docCountConsistent,
    engines: byEngine,
    candidateLabel: cand?.display_label ?? null,
    baselineLabel: base?.display_label ?? null,
    candidateVsBaselineDeltaPct: g5Delta,
    ...(writeScaling ? { writeScaling } : {}),
  };
}

export async function loadIndexingDir(dirPath) {
  const abs = resolve(dirPath);
  const names = (await readdir(abs)).sort();
  const entries = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const data = parseJsonSafe(await readFile(join(abs, name), 'utf8'), name);
    if (data?.schema === 'campaign-v1/indexing') {
      entries.push(data);
    } else if (data?.schema === 'campaign-v1/snap-manifest-part' && data.indexing) {
      entries.push(data.indexing);
    } else if (data?.schema === 'campaign-v1/snap-manifest' && Array.isArray(data.indexing)) {
      entries.push(...data.indexing);
    }
  }
  return entries;
}

// Merge per-pass G5_abba workload_meta + req records into per-pass summaries.
// replay-run writes one G5_abba workload per invocation with abbaPass set;
// summarizeEngineRecords keys workloads by name, so passes must be split by
// the abbaPass field on the raw records before summarizing.
function splitAbbaPasses(records, defaultPass = 1) {
  if (!records) return null;
  const byPass = new Map();
  for (const rec of records) {
    if ((rec.type === 'workload_meta' || rec.type === 'req') && rec.workload === 'G5_abba') {
      const p = rec.abbaPass ?? defaultPass;
      if (!byPass.has(p)) byPass.set(p, []);
      byPass.get(p).push(rec);
    }
  }
  if (byPass.size === 0) return null;
  const passes = [];
  for (const p of [...byPass.keys()].sort((a, b) => a - b)) {
    const summary = summarizeEngineRecords(byPass.get(p));
    const wl = summary.workloads.G5_abba;
    if (wl) passes.push({ ...wl, abbaPass: p });
  }
  return passes.length > 0 ? passes : null;
}

export function buildReport({
  esRecords,
  baselineRecords = null,
  candidateRecords,
  replicaRecords = null,
  g1EsRecords = null,
  g1CandidateRecords = null,
  g1BaselineRecords = null,
  abbaCandidateRecords = null,
  abbaBaselineRecords = null,
  abbaCandidate2Records = null,
  abbaBaseline2Records = null,
  indexingRecords = null,
  meta = null,
  g2MinCount = G2_MIN_COUNT,
}) {
  const es = summarizeEngineRecords(esRecords);
  const candidate = summarizeEngineRecords(candidateRecords);
  const baseline = baselineRecords ? summarizeEngineRecords(baselineRecords) : null;
  const replica = replicaRecords ? summarizeEngineRecords(replicaRecords) : null;
  const g1Es = g1EsRecords ? summarizeEngineRecords(g1EsRecords) : null;
  const g1Candidate = g1CandidateRecords ? summarizeEngineRecords(g1CandidateRecords) : null;
  const g1Baseline = g1BaselineRecords ? summarizeEngineRecords(g1BaselineRecords) : null;

  // ABBA passes: split raw records per pass, then summarize each pass.
  // Support both single concatenated files and separate p1/p2/p3/p4 files.
  const abbaCandPasses = [
    ...(splitAbbaPasses(abbaCandidateRecords, 1) ?? []),
    ...(splitAbbaPasses(abbaCandidate2Records, 4) ?? []),
  ].sort((a, b) => (a.abbaPass ?? 0) - (b.abbaPass ?? 0));
  const abbaBasePasses = [
    ...(splitAbbaPasses(abbaBaselineRecords, 2) ?? []),
    ...(splitAbbaPasses(abbaBaseline2Records, 3) ?? []),
  ].sort((a, b) => (a.abbaPass ?? 0) - (b.abbaPass ?? 0));
  const abbaCandidate = abbaCandPasses.length > 0 ? { abbaPasses: abbaCandPasses } : null;
  const abbaBaseline = abbaBasePasses.length > 0 ? { abbaPasses: abbaBasePasses } : null;

  // Parity vs ES: fleet mode merges the sync-VM records (S1+S2 interactive)
  // with the m-g1 R1b_full bulk records so G3 covers all interactive
  // requests plus all 200 bulk batches.
  const fleetMode = !!(meta?.slices && Object.keys(meta.slices).length > 0);
  const esParityRecords = fleetMode && g1EsRecords
    ? [...esRecords, ...g1EsRecords]
    : esRecords;
  const candParityRecords = fleetMode && g1CandidateRecords
    ? [...candidateRecords, ...g1CandidateRecords]
    : candidateRecords;
  const esParity = summarizeEngineRecords(esParityRecords);
  const candParity = summarizeEngineRecords(candParityRecords);

  const parityCandidateVsEs = computeParity(esParity.byKey, candParity.byKey);
  const parityBaselineVsEs = baseline ? computeParity(esParity.byKey, summarizeEngineRecords(
    fleetMode && g1BaselineRecords ? [...baselineRecords, ...g1BaselineRecords] : baselineRecords,
  ).byKey) : null;

  const gates = evaluateGates({
    es,
    baseline,
    candidate,
    replica,
    g1Es,
    g1Candidate,
    g1Baseline,
    abbaCandidate,
    abbaBaseline,
    parityCandidateVsEs,
    meta,
    g2MinCount,
  });

  const indexing = buildIndexingSummary(indexingRecords);

  const summary = {
    schema: 'campaign-v1/m-replay-summary',
    mode: fleetMode ? 'fleet' : 'single-vm',
    ...(indexing ? { indexing } : {}),
    meta: meta ? {
      windows: meta.windows,
      jobSha256: meta.jobSha256,
      bulk: meta.bulk,
      interactive: {
        requests: meta.interactive?.requests,
        durationSpanMs: meta.interactive?.durationSpanMs,
        scroll: meta.interactive?.scroll,
      },
      windowSpanMs: meta.windowSpanMs,
      ...(meta.slices ? { slices: meta.slices, sliceParams: meta.sliceParams } : {}),
      ...(meta.captureStats ? { captureStats: meta.captureStats } : {}),
    } : null,
    prodReferenceContext: {
      note: 'Captured prod ES reference (context only, not a gate)',
      bulkBatch50Ms: { p50: 4100, p95: 8100, p99: 10400, max: 15500 },
      rows10kWallMin: 15.5,
    },
    gates,
    parity: {
      candidateVsEs: parityCandidateVsEs,
      baselineVsEs: parityBaselineVsEs,
    },
    engines: {
      es: es.workloads,
      ...(baseline ? { 'surch-baseline': baseline.workloads } : {}),
      'surch-candidate': candidate.workloads,
      ...(replica ? { 'surch-candidate-replica': replica.workloads } : {}),
      ...(g1Es ? { 'g1-es': g1Es.workloads } : {}),
      ...(g1Candidate ? { 'g1-surch-candidate': g1Candidate.workloads } : {}),
      ...(g1Baseline ? { 'g1-surch-baseline': g1Baseline.workloads } : {}),
      ...(abbaCandPasses.length > 0 ? { 'g1-abba-candidate': Object.fromEntries(abbaCandPasses.map((p) => [`G5_abba#${p.abbaPass}`, p])) } : {}),
      ...(abbaBasePasses.length > 0 ? { 'g1-abba-baseline': Object.fromEntries(abbaBasePasses.map((p) => [`G5_abba#${p.abbaPass}`, p])) } : {}),
    },
  };

  assertNoForbiddenFields(summary);
  return summary;
}

export function renderMarkdown(summary) {
  const lines = [];
  lines.push('# Run M Replay Summary');
  lines.push('');
  if (summary.mode === 'fleet') {
    lines.push('Mode: **multi-VM fleet** (REDESIGN.md). Interactive parity via salted keyed top-K hashes; zero raw _ids leave any VM.');
    lines.push('');
  }
  lines.push('## Gates');
  lines.push('');
  lines.push('| Gate | Status | Details |');
  lines.push('|------|--------|---------|');
  for (const [name, g] of Object.entries(summary.gates)) {
    let details = '';
    if (name === 'G1') {
      const base = g.ratio !== null ? `ratio=${g.ratio}x (cand=${g.candidateRowsPerCpuSec}, es=${g.esRowsPerCpuSec} rows/CPU-s on ${g.workload ?? 'R1b'})` : g.reason;
      const r1aTxt = g.r1aInFlight !== null && g.r1aInFlight !== undefined
        ? `R1a in-flight=${g.r1aInFlight} (${g.r1aInFlightSource || 'pack meta'})`
        : 'R1a in-flight=unknown';
      details = `${base}; ${r1aTxt}; R1b in-flight=${g.r1bInFlight ?? R1B_IN_FLIGHT}`;
    }
    else if (name === 'G2' || name === 'G2s') {
      if (g.status === 'inconclusive') details = g.reason;
      else details = `checked=${g.checked}, n/a=${g.notApplicable ?? 0}, failures=${g.failures.length}${g.indicative ? ' (indicative)' : ''}`;
    }
    else if (name === 'G3') details = `identical=${g.identical}, tie_order=${g.tieOrder}, set_gap=${g.setGap}, total_gap=${g.totalGap}, status_gap=${g.statusGap}, incomplete=${g.incomplete}${g.keyedHashes ? ' (keyed hashes)' : ''}`;
    else if (name === 'G4') details = g.issues.length === 0 ? `0 OOM, 0 restarts (${g.note})` : `${g.issues.length} issue(s) (${g.note})`;
    else if (name === 'G5') {
      if (g.status === 'skipped') details = g.reason;
      else {
        const cv = g.crossVm ?? {};
        const ab = g.abba ?? {};
        const parts = [];
        if (cv.status && cv.status !== 'skipped') {
          parts.push(`cross-VM: cpuReg=${(cv.cpuRegressions ?? []).length}, p95Reg=${(cv.p95Regressions ?? []).length}`);
        }
        if (ab.status && ab.status !== 'skipped') {
          parts.push(`same-VM ABBA: cpuReg=${(ab.cpuRegressions ?? []).length}, p95Reg=${(ab.p95Regressions ?? []).length}`);
        }
        details = parts.join('; ') || g.status;
      }
    }
    lines.push(`| ${name} | **${g.status.toUpperCase()}** | ${details} |`);
  }
  lines.push('');

  // G2/G2s per-route verdicts with real n (SURCH-NOTES.md P2: always print n next to each verdict).
  for (const gateName of ['G2', 'G2s']) {
    const g = summary.gates[gateName];
    const checkedRoutes = g?.routes ?? [];
    const naRoutes = g?.notApplicableRoutes ?? [];
    if (checkedRoutes.length || naRoutes.length) {
      const label = g?.indicative ? `${gateName} Route Verdicts (n per route, indicative)` : `${gateName} Route Verdicts (n per route)`;
      lines.push(`## ${label}`);
      lines.push('');
      lines.push('| Workload | Route | n (ES/cand) | p95 ES/cand (ms) | Ratio | Verdict |');
      lines.push('|----------|-------|-------------|------------------|-------|---------|');
      for (const r of checkedRoutes) {
        const verdict = r.reasons?.length ? `fail (${r.reasons.join(', ')})` : 'pass';
        lines.push(`| ${r.workload} | ${r.route} | ${r.esCount}/${r.candidateCount} | ${r.esP95 ?? '-'}/${r.candidateP95 ?? '-'} | ${r.ratio ?? '-'} | ${verdict} |`);
      }
      for (const r of naRoutes) {
        lines.push(`| ${r.workload} | ${r.route} | ${r.esCount}/${r.candidateCount} | -/- | - | n/a (n<${g.minCount}) |`);
      }
      lines.push('');
    }
  }

  // G2/G2s n/a routes (n < 50 -> n/a, never pass).
  for (const gateName of ['G2', 'G2s']) {
    const g = summary.gates[gateName];
    if (g?.notApplicableRoutes?.length) {
      lines.push(`## ${gateName} routes below n=${g.minCount} (n/a, never pass)`);
      lines.push('');
      lines.push('| Workload | Route | n (ES/cand) |');
      lines.push('|----------|-------|-------------|');
      for (const r of g.notApplicableRoutes) {
        lines.push(`| ${r.workload} | ${r.route} | ${r.esCount}/${r.candidateCount} |`);
      }
      lines.push('');
    }
  }

  lines.push('## Parity vs ES (candidate)');
  lines.push('');
  lines.push(`> Bulk parity note: compares ordered top-k ID hashes, order-independent \`(id, score)\` multiset hashes, totals, and statuses (hashes only).`);
  if (summary.mode === 'fleet') {
    lines.push('> Interactive parity note: compares salted keyed SHA-256 topKOrderedHash/topKMultisetHash (HMAC with salt derived from the pack key); zero raw _ids leave any VM.');
  }
  lines.push('');
  lines.push('| Workload | identical | tie_order | set_gap | total_gap | status_gap | incomplete |');
  lines.push('|----------|-----------|-----------|---------|-----------|------------|------------|');
  for (const [wl, c] of Object.entries(summary.parity.candidateVsEs.byWorkload)) {
    lines.push(`| ${wl} | ${c.identical} | ${c.tie_order} | ${c.set_gap} | ${c.total_gap} | ${c.status_gap} | ${c.incomplete} |`);
  }
  lines.push('');
  if (summary.parity.candidateVsEs.byStream) {
    lines.push('### Parity by stream (candidate vs ES)');
    lines.push('');
    lines.push('| Stream | identical | tie_order | set_gap | total_gap | status_gap | incomplete | Note |');
    lines.push('|--------|-----------|-----------|---------|-----------|------------|------------|------|');
    const ic = summary.parity.candidateVsEs.byStream.interactive;
    const bc = summary.parity.candidateVsEs.byStream.bulk;
    lines.push(`| interactive | ${ic.identical} | ${ic.tie_order} | ${ic.set_gap} | ${ic.total_gap} | ${ic.status_gap} | ${ic.incomplete} | - |`);
    lines.push(`| bulk | ${bc.identical} | ${bc.tie_order} | ${bc.set_gap} | ${bc.total_gap} | ${bc.status_gap} | ${bc.incomplete} | tie-order aware (multiset hash) |`);
    lines.push('');
  }

  if (summary.meta?.captureStats) {
    const cs = summary.meta.captureStats;
    lines.push('## Capture Completeness & Interactive Drops');
    lines.push('');
    lines.push(`Bulk stats records: ${cs.statsRecords ?? 0} across ${cs.series ?? 0} series.`);
    if (cs.bulk) {
      lines.push(`- Bulk capture losses (window cumulative): total=${cs.bulk.lossesTotal ?? 0} (busySkips=${cs.bulk.busySkips ?? 0}, oversizeDrops=${cs.bulk.oversizeDrops ?? 0}, engineFailures=${cs.bulk.engineFailures ?? 0}, representationFailures=${cs.bulk.representationFailures ?? 0}, writeErrors=${cs.bulk.writeErrors ?? 0}, lostMarkers=${cs.bulk.lostMarkers ?? 0})`);
    }
    if (cs.selectedJobBulkLosses) {
      lines.push(`- Selected job bulk losses: total=${cs.selectedJobBulkLosses.lossesTotal ?? 0}`);
    }
    if (cs.search) {
      lines.push(`- Interactive drops: total=${cs.search.dropsTotal ?? 0} (busySkips=${cs.search.busySkips ?? 0}, oversizeDrops=${cs.search.oversizeDrops ?? 0}, representationFailures=${cs.search.representationFailures ?? 0}, writeErrors=${cs.search.writeErrors ?? 0}); engineFailures=${cs.search.engineFailures ?? 0} (informational; failed attempts remain replayable)`);
      lines.push(`- Interactive scroll stats: scrollOverlap=${cs.search.scrollOverlap ?? 0}, scrollInFlightMax=${cs.search.scrollInFlightMax ?? 0}`);
    } else {
      lines.push('- Interactive capture stats: not present in meta.json');
    }
    lines.push('');
  }

  for (const gateName of ['G2', 'G2s']) {
    const failures = summary.gates[gateName]?.failures ?? [];
    if (failures.length) {
      lines.push(`## ${gateName} Route Failures`);
      lines.push('');
      lines.push('| Workload | Route | n (ES/cand) | p95 ES/cand (ms) | Error rate ES/cand | Timeout rate ES/cand | Reasons |');
      lines.push('|----------|-------|-------------|------------------|--------------------|----------------------|---------|');
      for (const f of failures) {
        lines.push(`| ${f.workload} | ${f.route} | ${f.esCount}/${f.candidateCount} | ${f.esP95 ?? '-'}/${f.candidateP95 ?? '-'} | ${fmtPct(f.esErrorRate)}/${fmtPct(f.candidateErrorRate)} | ${fmtPct(f.esTimeoutRate)}/${fmtPct(f.candidateTimeoutRate)} | ${(f.reasons || []).join(', ')} |`);
      }
      lines.push('');
    }
  }

  // G5 detail: replica noise floor + steal.
  const g5 = summary.gates.G5;
  if (g5 && g5.status !== 'skipped') {
    const cv = g5.crossVm;
    if (cv && cv.status !== 'skipped') {
      lines.push('## G5 cross-VM detail (candidate vs baseline, replica noise floor)');
      lines.push('');
      const nfEntries = Object.entries(cv.noiseFloor ?? {});
      if (nfEntries.length > 0) {
        lines.push('| Workload | Metric | delta_vm (replica \|a-b\|/mean, %) |');
        lines.push('|----------|--------|----------------------------------|');
        for (const [wl, pair] of nfEntries) {
          for (const [metric, val] of Object.entries(pair)) {
            lines.push(`| ${wl} | ${metric} | ${val} |`);
          }
        }
        lines.push('');
      }
      const stealEntries = Object.entries(cv.steal ?? {});
      if (stealEntries.length > 0) {
        lines.push('| Workload | stealPct candidate | stealPct replica | stealPct baseline |');
        lines.push('|----------|--------------------|-------------------|-------------------|');
        for (const [wl, s] of stealEntries) {
          lines.push(`| ${wl} | ${s.candidate ?? '-'} | ${s.replica ?? '-'} | ${s.baseline ?? '-'} |`);
        }
        lines.push('');
      }
      const regs = [...(cv.cpuRegressions ?? []), ...(cv.p95Regressions ?? [])];
      if (regs.length > 0) {
        lines.push('| Workload | Route | Baseline | Candidate | Delta % | Noise floor % |');
        lines.push('|----------|-------|----------|-----------|---------|---------------|');
        for (const r of cv.cpuRegressions ?? []) {
          lines.push(`| ${r.workload} | (cpu) | ${r.baselineCpuS ?? '-'} | ${r.candidateCpuS ?? '-'} | ${r.deltaPct ?? '-'} | ${r.noiseFloorPct ?? '-'} |`);
        }
        for (const r of cv.p95Regressions ?? []) {
          lines.push(`| ${r.workload} | ${r.route ?? '-'} | ${r.baselineP95 ?? '-'} | ${r.candidateP95 ?? '-'} | ${r.deltaPct ?? '-'} | ${r.noiseFloorPct ?? '-'} |`);
        }
        lines.push('');
      }
    }
    const ab = g5.abba;
    if (ab && ab.status !== 'skipped') {
      lines.push('## G5 same-VM ABBA detail (m-g1, zero inter-VM noise)');
      lines.push('');
      if (ab.pairs?.length) {
        lines.push('| Candidate Pass | Baseline Pass | CPU cand/base (s) | CPU delta % | Routes compared |');
        lines.push('|----------------|---------------|-------------------|-------------|-----------------|');
        for (const p of ab.pairs) {
          lines.push(`| ${p.candidatePass ?? '-'} | ${p.baselinePass ?? '-'} | ${p.candidateCpuS ?? '-'}/${p.baselineCpuS ?? '-'} | ${p.cpuDeltaPct ?? '-'} | ${p.routesCompared ?? 0} |`);
        }
        lines.push('');
      }
      const regs = [...(ab.cpuRegressions ?? []), ...(ab.p95Regressions ?? [])];
      if (regs.length === 0) {
        lines.push(ab.status === 'inconclusive'
          ? 'Inconclusive: no comparable ABBA metrics.'
          : 'No regression beyond thresholds on any ABBA pass.');
        lines.push('');
      } else {
        lines.push('| Pass | Route | Baseline | Candidate | Delta % |');
        lines.push('|------|-------|----------|-----------|---------|');
        for (const r of ab.cpuRegressions ?? []) {
          lines.push(`| ${r.pass ?? '-'} | (cpu) | ${r.baselineCpuS ?? '-'} | ${r.candidateCpuS ?? '-'} | ${r.deltaPct ?? '-'} |`);
        }
        for (const r of ab.p95Regressions ?? []) {
          lines.push(`| ${r.pass ?? '-'} | ${r.route ?? '-'} | ${r.baselineP95 ?? '-'} | ${r.candidateP95 ?? '-'} | ${r.deltaPct ?? '-'} |`);
        }
        lines.push('');
      }
    }
  }

  if (summary.indexing?.engines && Object.keys(summary.indexing.engines).length > 0) {
    lines.push('## Indexing (report only — AMEND2 PRO2-L builders)');
    lines.push('');
    lines.push(`> ${summary.indexing.note}`);
    lines.push('> Scope: in dataprep mode, `wall_s` and both `engine_cpu_s` and `backend_cpu_s` cover `[recipe PUT /run, poll_end]` (excluding S3 pre-sync, container boot, `_refresh`, and `_flush`). Since the 28/12 swarm arbitration, the principal compared time is `visible_durable_s` = `wall_s` + `barrier_wall_s`, where `barrier_wall_s` is measured by a single continuous timer from the first barrier call (`_refresh` then `_flush` on ES, `_refresh` on surch) to the reception of the final post-barrier `_count`; `refresh_s`/`flush_s` remain measured separately and published alongside. Receipts without `visible_durable_s` (older runs) fall back explicitly to `wall_s`, marked as such. `recipe_log_wall_s` records the backend log timestamp span; `Fits 10Gi` applies to engine peak RSS only (builders are uncapped). Periodic `_count` probes during ingest are capped at 60 s minimum interval (max 1 probe/min) and may add minor read load on the engine under test (especially disk-backed surch postings).');
    if (summary.indexing.doc_count_consistent !== null && summary.indexing.doc_count_consistent !== undefined) {
      const countsStr = Object.entries(summary.indexing.doc_counts ?? {})
        .map(([k, v]) => `${summary.indexing.engines[k]?.display_label || k}=${v}`)
        .join(', ');
      lines.push(`> Cross-engine doc count consistency: **${summary.indexing.doc_count_consistent ? 'PASS' : 'MISMATCH'}** (${countsStr})`);
    }
    lines.push('');
    const mib = (b) => (b === null || b === undefined ? '-' : (b / (1024 * 1024)).toFixed(1));
    lines.push('| Engine | Docs | Vis+durable (s) | Wall (s) | docs/s | CPU-s/doc | Peak RSS (MiB) | Backend RSS (MiB) | Backend CPU (s) | Index Disk (MiB) | Snap Wall (s) | Snap Size (MiB) | Errors |');
    lines.push('|--------|------|-----------------|----------|--------|-----------|----------------|-------------------|-----------------|------------------|---------------|-----------------|--------|');
    for (const [eng, s] of Object.entries(summary.indexing.engines)) {
      const engRss = s.rss_peak_bytes !== null ? mib(s.rss_peak_bytes) : (s.memory_peak_readable === false ? `unreadable (${s.memory_peak_error ?? 'err'})` : '-');
      const beRss = s.backend_memory_peak_bytes !== null
        ? mib(s.backend_memory_peak_bytes)
        : (s.backend_docker_mem_peak_bytes !== null
          ? `${mib(s.backend_docker_mem_peak_bytes)} (docker)`
          : (s.backend_memory_peak_readable === false ? `unreadable (${s.backend_memory_peak_error ?? 'err'})` : '-'));
      const engDisplay = s.display_label || eng;
      const mainCell = s.main_time_s === null || s.main_time_s === undefined ? '-' : `${s.main_time_s}${s.main_time_scope === 'wall_s_legacy_fallback' ? ' †' : ''}`;
      lines.push(`| ${engDisplay} | ${s.docs ?? '-'} | ${mainCell} | ${s.wall_s ?? '-'} | ${s.docs_per_s ?? '-'} | ${s.cpu_s_per_doc ?? '-'} | ${engRss} | ${beRss} | ${s.backend_cpu_s ?? '-'} | ${mib(s.index_disk_bytes)} | ${s.snapshot_wall_s ?? '-'} | ${mib(s.snapshot_bytes)} | ${s.errors ?? '-'} |`);
    }
    if (Object.values(summary.indexing.engines).some((s) => s.main_time_scope === 'wall_s_legacy_fallback')) {
      lines.push('> † repli explicite sur `wall_s` (ancien reçu sans `visible_durable_s`) — ancien calcul, affiché comme tel, aucune valeur inventée.');
    }
    lines.push('');
    const hasLoaderMeta = Object.values(summary.indexing.engines).some(
      (s) => s.build_method !== null || s.workers !== null || s.concurrency !== null || s.docs_per_request !== null || s.container_memory !== null,
    );
    if (hasLoaderMeta) {
      lines.push('| Engine | Method / Config | Verdict | CPUs | Memory | Heap | Refresh (s) | Flush (s) | Barrier (s) | Segments | 429 | Timeouts | Subchunks (ins/retry/fail) | Data Loss (lines-_count) | Fits 10Gi (engine) | Settings Source | Load Settings | Restored Settings |');
      lines.push('|--------|-----------------|---------|------|--------|------|-------------|-----------|-------------|----------|-----|----------|----------------------------|--------------------------|--------------------|-----------------|---------------|-------------------|');
      for (const [eng, s] of Object.entries(summary.indexing.engines)) {
        const loader = s.build_method === 'dataprep'
          ? `dataprep (ES_THREADS=${s.es_threads ?? '-'}, RECIPE=${s.recipe_threads ?? '-'}/${s.recipe_queue ?? '-'}, CHUNK=${s.chunk_size ?? '-'}, ES_CHUNK=${s.es_chunk ?? '-'})`
          : (s.workers !== null || s.concurrency !== null || s.docs_per_request !== null)
            ? `${s.workers ?? '-'}w x ${s.concurrency ?? '-'} x ${s.docs_per_request ?? '-'}`
            : '-';
        const loadS = s.load_settings ? JSON.stringify(s.load_settings) : '-';
        const restS = s.restored_settings ? JSON.stringify(s.restored_settings) : '-';
        const fits = s.fits_10gi_pod === null ? '-' : (s.fits_10gi_pod ? 'yes' : 'no');
        const subchunks = (s.inserted_chunks !== null || s.retried_chunks !== null || s.failed_subchunks !== null)
          ? `${s.inserted_chunks ?? '-'}/${s.retried_chunks ?? '-'}/${s.failed_subchunks ?? '-'}`
          : '-';
        const dataLoss = s.data_loss_docs !== null
          ? `${s.data_loss_docs}${s.data_loss_pct !== null ? ` (${s.data_loss_pct}%)` : ''}`
          : '-';
        const verdictStr = s.verdict
          ? (s.verdict === 'PASS' ? 'PASS' : `FAIL${s.bulk_fail_reasons?.length ? ` (${s.bulk_fail_reasons.join(',')})` : ''}`)
          : '-';
        const engDisplay = s.display_label || eng;
        lines.push(`| ${engDisplay} | ${loader} | ${verdictStr} | ${s.container_cpus ?? '-'} | ${s.container_memory ?? '-'} | ${s.es_heap ?? '-'} | ${s.refresh_s ?? '-'} | ${s.flush_s ?? '-'} | ${s.barrier_wall_s ?? '-'} | ${s.segment_count ?? '-'} | ${s.http_429_count ?? '-'} | ${s.connection_timeouts ?? '-'} | ${subchunks} | ${dataLoss} | ${fits} | ${s.settings_source ?? '-'} | \`${loadS}\` | \`${restS}\` |`);
      }
      lines.push('');
    }
    const d = summary.indexing.candidateVsBaselineDeltaPct;
    if (d) {
      const candLabel = summary.indexing.candidateLabel || 'surch-candidate';
      const baseLabel = summary.indexing.baselineLabel || 'surch-baseline';
      lines.push(`### Indexing G5-style delta (${candLabel} vs ${baseLabel}, %)`);
      lines.push('');
      lines.push('| Metric | Delta % |');
      lines.push('|--------|---------|');
      for (const [k, v] of Object.entries(d)) {
        lines.push(`| ${k} | ${v ?? '-'} |`);
      }
      lines.push('');
    }
    if (summary.indexing.writeScaling?.slots?.length > 0) {
      const ws = summary.indexing.writeScaling;
      const fmtCores = (c) => (c && c.count > 0 ? `${c.p50 ?? '-'} / ${c.p95 ?? '-'} / ${c.max ?? '-'}` : '-');
      lines.push('### Write scaling (M3 — PRO2-L)');
      lines.push('');
      for (const s of ws.slots) {
        const heading = s.slot ? `${s.label} (\`${s.slot}\`)` : `${s.label}`;
        const statusNote = s.timed_out ? ' — wall cap reached (partial)' : (s.verdict && s.verdict !== 'PASS' ? ` — ${s.verdict}` : '');
        lines.push(`#### ${heading}${statusNote}`);
        lines.push('');
        lines.push('| Metric | Value |');
        lines.push('|--------|-------|');
        lines.push(`| Docs | ${s.docs ?? '-'} |`);
        lines.push(`| docs/s mean | ${s.docs_per_s_mean ?? '-'} |`);
        if (s.bands.length > 0) {
          for (const b of s.bands) {
            const pNote = b.partial ? ` (partial ${b.start_docs}..${b.end_docs})` : '';
            lines.push(`| docs/s (${b.label}) | ${b.docs_per_s ?? '-'}${pNote} |`);
          }
        } else {
          lines.push('| docs/s by 5M-doc band | - |');
        }
        lines.push(`| Failed subchunks | ${s.failed_subchunks ?? '-'} |`);
        lines.push(`| Retried chunks | ${s.retried_chunks ?? '-'} |`);
        lines.push(`| Surch cores (p50 / p95 / max) | ${fmtCores(s.cores_summary?.engine)} |`);
        lines.push(`| Backend cores (p50 / p95 / max) | ${fmtCores(s.cores_summary?.backend)} |`);
        lines.push(`| Refresh (s) | ${s.refresh_s ?? '-'} |`);
        lines.push(`| Surch peak anon (MiB) | ${mib(s.engine_anon_peak_bytes)} |`);
        lines.push(`| Backend peak anon (MiB) | ${mib(s.backend_anon_peak_bytes)} |`);
        lines.push('');
      }
      if (ws.ratios) {
        const r = ws.ratios;
        const bandText = r.band ? `${r.band} band — before densify trouble` : 'no common doc band';
        const pNote = r.band && r.any_partial ? ` (note: shared observed sub-band ${r.start_docs}..${r.end_docs})` : '';
        lines.push(`#### Scaling ratio (${bandText})${pNote}`);
        lines.push('');
        lines.push('| Comparison | Numerator docs/s | Denominator docs/s | Ratio |');
        lines.push('|------------|------------------|--------------------|-------|');
        lines.push(`| 8w / 1w | ${r.w8_docs_per_s ?? '-'} | ${r.w1_docs_per_s ?? '-'} | ${r.ratio_8w_1w !== null ? `${r.ratio_8w_1w}x` : '-'} |`);
        lines.push(`| 30w / 1w | ${r.w30_docs_per_s ?? '-'} | ${r.w1_docs_per_s ?? '-'} | ${r.ratio_30w_1w !== null ? `${r.ratio_30w_1w}x` : '-'} |`);
        lines.push(`| 30w / 8w | ${r.w30_docs_per_s ?? '-'} | ${r.w8_docs_per_s ?? '-'} | ${r.ratio_30w_8w !== null ? `${r.ratio_30w_8w}x` : '-'} |`);
        lines.push('');
      }
    }
  }

  lines.push('## Workloads');
  lines.push('');
  for (const [engine, workloads] of Object.entries(summary.engines)) {
    lines.push(`### ${engine}`);
    lines.push('');
    lines.push('| Workload | Mean cores | Throttled s | Cgroup end MiB | Phase max MiB | Lifetime peak MiB | Interactive req/s | Bulk rows/s |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    const fixed = x => x == null ? '-' : x.toFixed(3);
    const mib = (b) => (b === null || b === undefined ? '-' : (b / (1024 * 1024)).toFixed(1));
    for (const [wl, s] of Object.entries(workloads)) {
      lines.push('| ' + [wl, fixed(s.meanCores), fixed(s.throttledSeconds), mib(s.cgroupFinalBytes),
        mib(s.cgroupPhasePeakBytes), mib(s.cgroupLifetimePeakBytes), fixed(s.requestsPerSecond), fixed(s.rowsPerSecond)].join(' | ') + ' |');
    }
    lines.push('');
    lines.push('| Workload | Wall (s) | CPU (s) | steal % | Rows/CPU-s | Bulk p50/p95/p99 (ms) | RSS peak/final (MiB) | Scroll peak | OOM (cgroup) | dmesg OOM (info) | Restarts |');
    lines.push('|----------|----------|---------|---------|------------|-----------------------|----------------------|-------------|--------------|------------------|----------|');
    for (const [wl, s] of Object.entries(workloads)) {
      const bb = s.bulkBatchLatencyMs ? `${s.bulkBatchLatencyMs.p50}/${s.bulkBatchLatencyMs.p95}/${s.bulkBatchLatencyMs.p99}` : '-';
      lines.push(`| ${wl} | ${s.wallS ?? '-'} | ${s.cpuSeconds ?? '-'} | ${s.stealPct ?? '-'} | ${s.rowsPerCpuSec ?? '-'} | ${bb} | ${mib(s.rssPeakBytes)}/${mib(s.rssFinalBytes)} | ${s.scrollContextsPeak ?? 0} | ${s.oomCount ?? 0} | ${s.dmesgOomDelta ?? '-'} | ${s.restarts ?? '-'} |`);
    }
    lines.push('');
    for (const [wl, s] of Object.entries(workloads)) {
      const routeEntries = Object.entries(s.routes || {});
      if (routeEntries.length === 0) continue;
      lines.push(`#### ${engine} / ${wl} routes`);
      lines.push('');
      lines.push('| Route | n | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | errors (rate) | timeouts (rate) |');
      lines.push('|-------|---|----------|----------|----------|----------|---------------|-----------------|');
      for (const [k, r] of routeEntries.sort((a, b) => b[1].count - a[1].count)) {
        lines.push(`| ${k} | ${r.count} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.errors} (${fmtPct(r.errorRate)}) | ${r.timeouts ?? 0} (${fmtPct(r.timeoutRate)}) |`);
      }
      lines.push('');
    }
  }

  lines.push('## Prod ES Reference Context (not a gate)');
  lines.push('');
  lines.push('Bulk batch of 50: p50 4.1 s / p95 8.1 s / p99 10.4 s / max 15.5 s, 10 000 rows in 15.5 min.');
  lines.push('');
  return lines.join('\n');
}

async function readNdjson(filePath) {
  const text = (await readFile(filePath, 'utf8')).trimEnd();
  if (!text) return [];
  const name = basename(filePath);
  const lines = text.split('\n');
  return lines.map((l, i) => parseJsonSafe(l, `${name} line ${i + 1}`));
}

function parseCli(argv) {
  const args = {
    es: '',
    baseline: '',
    candidate: '',
    candidateReplica: '',
    g1Es: '',
    g1Candidate: '',
    g1Baseline: '',
    abbaCandidate: '',
    abbaBaseline: '',
    abbaCandidate2: '',
    abbaBaseline2: '',
    indexingDir: '',
    meta: '',
    outJson: '',
    outMd: '',
    g2MinCount: G2_MIN_COUNT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--es' && argv[i + 1]) args.es = argv[++i];
    else if (a.startsWith('--es=')) args.es = a.slice(5);
    else if (a === '--baseline' && argv[i + 1]) args.baseline = argv[++i];
    else if (a.startsWith('--baseline=')) args.baseline = a.slice(11);
    else if (a === '--candidate' && argv[i + 1]) args.candidate = argv[++i];
    else if (a.startsWith('--candidate=')) args.candidate = a.slice(12);
    else if (a === '--candidate-replica' && argv[i + 1]) args.candidateReplica = argv[++i];
    else if (a.startsWith('--candidate-replica=')) args.candidateReplica = a.slice(20);
    else if (a === '--g1-es' && argv[i + 1]) args.g1Es = argv[++i];
    else if (a.startsWith('--g1-es=')) args.g1Es = a.slice(8);
    else if (a === '--g1-candidate' && argv[i + 1]) args.g1Candidate = argv[++i];
    else if (a.startsWith('--g1-candidate=')) args.g1Candidate = a.slice(15);
    else if (a === '--g1-baseline' && argv[i + 1]) args.g1Baseline = argv[++i];
    else if (a.startsWith('--g1-baseline=')) args.g1Baseline = a.slice(14);
    else if (a === '--abba-candidate' && argv[i + 1]) args.abbaCandidate = argv[++i];
    else if (a.startsWith('--abba-candidate=')) args.abbaCandidate = a.slice(17);
    else if (a === '--abba-baseline' && argv[i + 1]) args.abbaBaseline = argv[++i];
    else if (a.startsWith('--abba-baseline=')) args.abbaBaseline = a.slice(16);
    else if (a === '--abba-candidate-2' && argv[i + 1]) args.abbaCandidate2 = argv[++i];
    else if (a.startsWith('--abba-candidate-2=')) args.abbaCandidate2 = a.slice(19);
    else if (a === '--abba-baseline-2' && argv[i + 1]) args.abbaBaseline2 = argv[++i];
    else if (a.startsWith('--abba-baseline-2=')) args.abbaBaseline2 = a.slice(18);
    else if (a === '--indexing-dir' && argv[i + 1]) args.indexingDir = argv[++i];
    else if (a.startsWith('--indexing-dir=')) args.indexingDir = a.slice(15);
    else if (a === '--meta' && argv[i + 1]) args.meta = argv[++i];
    else if (a.startsWith('--meta=')) args.meta = a.slice(7);
    else if (a === '--out-json' && argv[i + 1]) args.outJson = argv[++i];
    else if (a.startsWith('--out-json=')) args.outJson = a.slice(11);
    else if (a === '--out-md' && argv[i + 1]) args.outMd = argv[++i];
    else if (a.startsWith('--out-md=')) args.outMd = a.slice(9);
    else if (a === '--g2-min-count' && argv[i + 1]) args.g2MinCount = Number(argv[++i]);
    else if (a.startsWith('--g2-min-count=')) args.g2MinCount = Number(a.slice(15));
    else {
      const flag = a.startsWith('--') ? a.split('=')[0] : '<positional>';
      throw new Error(`Unknown or incomplete argument: ${flag}`);
    }
  }
  if (!args.es || !args.candidate || !args.outJson || !args.outMd) {
    throw new Error('Required: --es --candidate --out-json --out-md');
  }
  if (!Number.isSafeInteger(args.g2MinCount) || args.g2MinCount < 1) {
    throw new Error('Invalid --g2-min-count: expected positive integer');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.BENCH_PROFILE === "reframe") process.exit((await import("./decision.mjs")).report(...process.argv.slice(2, 4)));
  try {
    const cli = parseCli(process.argv.slice(2));
    const esRecords = await readNdjson(cli.es);
    const candidateRecords = await readNdjson(cli.candidate);
    const baselineRecords = cli.baseline ? await readNdjson(cli.baseline) : null;
    const replicaRecords = cli.candidateReplica ? await readNdjson(cli.candidateReplica) : null;
    const g1EsRecords = cli.g1Es ? await readNdjson(cli.g1Es) : null;
    const g1CandidateRecords = cli.g1Candidate ? await readNdjson(cli.g1Candidate) : null;
    const g1BaselineRecords = cli.g1Baseline ? await readNdjson(cli.g1Baseline) : null;
    const abbaCandidateRecords = cli.abbaCandidate ? await readNdjson(cli.abbaCandidate) : null;
    const abbaBaselineRecords = cli.abbaBaseline ? await readNdjson(cli.abbaBaseline) : null;
    const abbaCandidate2Records = cli.abbaCandidate2 ? await readNdjson(cli.abbaCandidate2) : null;
    const abbaBaseline2Records = cli.abbaBaseline2 ? await readNdjson(cli.abbaBaseline2) : null;
    const indexingRecords = cli.indexingDir ? await loadIndexingDir(cli.indexingDir) : null;
    const meta = cli.meta ? parseJsonSafe(await readFile(cli.meta, 'utf8'), 'meta.json') : null;
    const summary = buildReport({
      esRecords,
      baselineRecords,
      candidateRecords,
      replicaRecords,
      g1EsRecords,
      g1CandidateRecords,
      g1BaselineRecords,
      abbaCandidateRecords,
      abbaBaselineRecords,
      abbaCandidate2Records,
      abbaBaseline2Records,
      indexingRecords,
      meta,
      g2MinCount: cli.g2MinCount,
    });
    await writeFile(resolve(cli.outJson), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    await writeFile(resolve(cli.outMd), renderMarkdown(summary), { mode: 0o600 });
    process.stdout.write(JSON.stringify({
      ok: true,
      mode: summary.mode,
      gates: Object.fromEntries(Object.entries(summary.gates).map(([k, v]) => [k, v.status])),
    }) + '\n');
  } catch (err) {
    process.stderr.write(`replay-report: ${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}

export async function reframeDecision(evidence) {
  return (await import('./decision.mjs')).decision(evidence);
}
