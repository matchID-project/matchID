#!/usr/bin/env node
// replay-report.mjs — Aggregate Run M replay results across engines (ES,
// surch-baseline 6f21b85, surch-candidate 30c85e8), compute parity vs ES and
// evaluate gates G1..G5 from replay-plan.md.
//
// Writes aggregates only (summary.json + summary.md). Never emits request
// bodies, response documents, query values, or top-k IDs.
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCORE_EPS = 1e-9;
const G2_MIN_COUNT = 50;
const R1B_IN_FLIGHT = 3;
const PARITY_CLASSES = ['identical', 'tie_order', 'set_gap', 'total_gap', 'status_gap', 'incomplete'];
const SAFE_ENDPOINT_RE = /^\/[a-zA-Z0-9_./:-]*$/;
const SAFE_ROUTE_RE = /^(?:bulk:_msearch|(?:GET|POST|HEAD) \/deces\/api\/v1\/(?:search|id\/:id|agg|updated|version))(?: \| (?:GET|POST|HEAD) \/[a-zA-Z0-9_./:-]*)?$/;
const QUERYSTRING_VALUE_RE = /\?[a-zA-Z0-9_]+=/;
const ENDPOINT_QUERY_RE = /(?:_search|_count|_msearch|\/deces\/)[^\s]*\?/i;
const BULK_TIE_ORDER_NOTE = 'Bulk _msearch parity compares ordered top-k ID hashes, order-independent (id, score) multiset hashes, totals, and statuses (hashes only, no IDs or scores stored).';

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
      const rowsPerCpuSec = rows > 0 && cpuSeconds !== null && cpuSeconds > 0
        ? Math.round((rows / cpuSeconds) * 1000) / 1000
        : null;
      workloads[wl] = workloads[wl] || { meta: null, routes: {}, endpoints: {}, bulkLatencies: [] };
      workloads[wl].meta = {
        wallMs: rec.wallMs ?? null,
        wallS: rec.wallMs !== null && rec.wallMs !== undefined ? Math.round((rec.wallMs / 1000) * 1000) / 1000 : null,
        cpuSeconds,
        rssPeakBytes: rec.rssPeakBytes ?? null,
        rssFinalBytes: rec.rssFinalBytes ?? null,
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
    ?? null;
  if (Number.isSafeInteger(recVal) && recVal >= 1 && recVal <= 3) {
    return { value: recVal, source: 'workload_meta.observedMaxInFlight (from pack meta)' };
  }
  return { value: null, source: null };
}

function evaluateGates({ es, baseline, candidate, parityCandidateVsEs, meta = null, g2MinCount = G2_MIN_COUNT }) {
  // G1: matching throughput (R1b): rows per CPU-s Surch >= 2.0 x ES
  const r1a = resolveR1aInFlight({ meta, es, candidate });
  const r1bEs = es?.workloads?.R1b?.rowsPerCpuSec ?? null;
  const r1bCand = candidate?.workloads?.R1b?.rowsPerCpuSec ?? null;
  let g1;
  if (r1bEs === null || r1bCand === null || r1bEs <= 0) {
    g1 = {
      status: 'inconclusive',
      reason: 'missing_r1b_rows_per_cpu_s',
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
      esRowsPerCpuSec: r1bEs,
      candidateRowsPerCpuSec: r1bCand,
      ratio,
      threshold: 2.0,
      r1aInFlight: r1a.value,
      r1aInFlightSource: r1a.source,
      r1bInFlight: R1B_IN_FLIGHT,
    };
  }

  // G2: route p95 (R2x1, R3): when ES has n >= 50 on a route, candidate must
  // also have n >= 50 (else fails with insufficient_candidate_count), p95 <= ES
  // p95, and error/timeout rates <= ES rates.
  const g2Failures = [];
  const g2Checked = [];
  for (const wl of ['R2x1', 'R3']) {
    const esRoutes = es?.workloads?.[wl]?.routes || {};
    const candRoutes = candidate?.workloads?.[wl]?.routes || {};
    for (const [key, esStats] of Object.entries(esRoutes)) {
      const candStats = candRoutes[key];
      if (esStats.count < g2MinCount) continue;
      if (!candStats || candStats.count < g2MinCount) {
        const esErrorRate = roundRate(esStats.errors ?? 0, esStats.count) ?? 0;
        const candCount = candStats?.count ?? 0;
        const candErrorRate = candStats ? (roundRate(candStats.errors ?? 0, candStats.count) ?? 0) : null;
        const esTimeoutRate = roundRate(esStats.timeouts ?? 0, esStats.count) ?? 0;
        const candTimeoutRate = candStats ? (roundRate(candStats.timeouts ?? 0, candStats.count) ?? 0) : null;
        const entry = {
          workload: wl,
          route: key,
          esCount: esStats.count,
          candidateCount: candCount,
          esP95: esStats.p95,
          candidateP95: candStats?.p95 ?? null,
          ratio: null,
          esErrorRate,
          candidateErrorRate: candErrorRate,
          esTimeoutRate,
          candidateTimeoutRate: candTimeoutRate,
          reasons: ['insufficient_candidate_count'],
        };
        g2Checked.push(entry);
        g2Failures.push(entry);
        continue;
      }
      const esErrorRate = roundRate(esStats.errors ?? 0, esStats.count) ?? 0;
      const candErrorRate = roundRate(candStats.errors ?? 0, candStats.count) ?? 0;
      const esTimeoutRate = roundRate(esStats.timeouts ?? 0, esStats.count) ?? 0;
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
      g2Checked.push(entry);
      if (reasons.length > 0) g2Failures.push(entry);
    }
  }
  const g2 = g2Checked.length === 0 && g2Failures.length === 0
    ? { status: 'inconclusive', reason: `no_route_with_n_gte_${g2MinCount}`, checked: 0, failures: [] }
    : { status: g2Failures.length === 0 ? 'pass' : 'fail', minCount: g2MinCount, checked: g2Checked.length, failures: g2Failures };

  // G3: parity: 0 total gap, 0 unexplained set gap, status parity
  const pt = parityCandidateVsEs?.total ?? emptyParityCounts();
  const g3Ok = pt.total_gap === 0 && pt.set_gap === 0 && pt.status_gap === 0 && pt.incomplete === 0;
  const g3 = {
    status: g3Ok ? 'pass' : 'fail',
    totalGap: pt.total_gap,
    setGap: pt.set_gap,
    statusGap: pt.status_gap,
    incomplete: pt.incomplete,
    tieOrder: pt.tie_order,
    identical: pt.identical,
  };

  // G4: stability: 0 container-scoped cgroup OOM kills, 0 restart, RSS final <= RSS peak (R4 out of scope)
  const g4Issues = [];
  for (const [wl, stats] of Object.entries(candidate?.workloads || {})) {
    if ((stats.oomCount ?? 0) > 0) g4Issues.push({ workload: wl, reason: 'oom', value: stats.oomCount });
    if ((stats.restarts ?? 0) > 0) g4Issues.push({ workload: wl, reason: 'restart', value: stats.restarts });
    if (stats.rssFinalBytes !== null && stats.rssPeakBytes !== null && stats.rssFinalBytes > stats.rssPeakBytes) {
      g4Issues.push({ workload: wl, reason: 'rss_final_gt_peak', rssFinalBytes: stats.rssFinalBytes, rssPeakBytes: stats.rssPeakBytes });
    }
  }
  const g4 = {
    status: g4Issues.length === 0 ? 'pass' : 'fail',
    issues: g4Issues,
    oomSource: 'cgroup memory.events oom_kill delta only (dmesgOomDelta informational)',
    note: 'R4 soak not run (out of scope)',
  };

  // G5: non-regression candidate 30c85e8 vs baseline 6f21b85: CPU <= +5%, route p95 <= +10%
  let g5;
  if (!baseline) {
    g5 = { status: 'skipped', reason: 'no_baseline_provided' };
  } else {
    const cpuRegressions = [];
    const p95Regressions = [];
    for (const [wl, baseWl] of Object.entries(baseline.workloads || {})) {
      const candWl = candidate?.workloads?.[wl];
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
      if (baseWl.cpuSeconds !== null && candWl.cpuSeconds !== null && baseWl.cpuSeconds > 0) {
        const pct = Math.round(((candWl.cpuSeconds - baseWl.cpuSeconds) / baseWl.cpuSeconds) * 10000) / 100;
        if (pct > 5.0) cpuRegressions.push({ workload: wl, baselineCpuS: baseWl.cpuSeconds, candidateCpuS: candWl.cpuSeconds, deltaPct: pct });
      }
      for (const [key, baseRoute] of Object.entries(baseWl.routes || {})) {
        const candRoute = candWl.routes?.[key];
        if (baseRoute.count < g2MinCount) continue;
        if (!candRoute || candRoute.count < g2MinCount) {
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
          if (pct > 10.0) p95Regressions.push({ workload: wl, route: key, baselineP95: baseRoute.p95, candidateP95: candRoute.p95, deltaPct: pct });
        }
      }
    }
    g5 = {
      status: cpuRegressions.length === 0 && p95Regressions.length === 0 ? 'pass' : 'fail',
      cpuThresholdPct: 5,
      p95ThresholdPct: 10,
      cpuRegressions,
      p95Regressions,
    };
  }

  return { G1: g1, G2: g2, G3: g3, G4: g4, G5: g5 };
}

export function assertNoForbiddenFields(obj, path = '', keyName = '') {
  if (typeof obj === 'string') {
    if (keyName === 'endpoint' && !SAFE_ENDPOINT_RE.test(obj)) {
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
    if (k === 'body' || k === '_source' || k === 'topKIds' || k === 'scroll_id') {
      throw new Error(`Forbidden field ${path}.${k} in aggregate summary`);
    }
    if (QUERYSTRING_VALUE_RE.test(k) || ENDPOINT_QUERY_RE.test(k)) {
      throw new Error(`Forbidden querystring in object key at ${path || '<root>'}`);
    }
    assertNoForbiddenFields(v, `${path}.${k}`, k);
  }
}

export function buildReport({ esRecords, baselineRecords = null, candidateRecords, meta = null, g2MinCount = G2_MIN_COUNT }) {
  const es = summarizeEngineRecords(esRecords);
  const candidate = summarizeEngineRecords(candidateRecords);
  const baseline = baselineRecords ? summarizeEngineRecords(baselineRecords) : null;

  const parityCandidateVsEs = computeParity(es.byKey, candidate.byKey);
  const parityBaselineVsEs = baseline ? computeParity(es.byKey, baseline.byKey) : null;
  const gates = evaluateGates({ es, baseline, candidate, parityCandidateVsEs, meta, g2MinCount });

  const summary = {
    schema: 'campaign-v1/m-replay-summary',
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
    },
  };

  assertNoForbiddenFields(summary);
  return summary;
}

export function renderMarkdown(summary) {
  const lines = [];
  lines.push('# Run M Replay Summary');
  lines.push('');
  lines.push('## Gates');
  lines.push('');
  lines.push('| Gate | Status | Details |');
  lines.push('|------|--------|---------|');
  for (const [name, g] of Object.entries(summary.gates)) {
    let details = '';
    if (name === 'G1') {
      const base = g.ratio !== null ? `ratio=${g.ratio}x (cand=${g.candidateRowsPerCpuSec}, es=${g.esRowsPerCpuSec} rows/CPU-s)` : g.reason;
      const r1aTxt = g.r1aInFlight !== null && g.r1aInFlight !== undefined
        ? `R1a in-flight=${g.r1aInFlight} (${g.r1aInFlightSource || 'pack meta'})`
        : 'R1a in-flight=unknown';
      details = `${base}; ${r1aTxt}; R1b in-flight=${g.r1bInFlight ?? R1B_IN_FLIGHT}`;
    }
    else if (name === 'G2') details = g.status === 'inconclusive' ? g.reason : `checked=${g.checked}, failures=${g.failures.length}`;
    else if (name === 'G3') details = `identical=${g.identical}, tie_order=${g.tieOrder}, set_gap=${g.setGap}, total_gap=${g.totalGap}, status_gap=${g.statusGap}, incomplete=${g.incomplete}`;
    else if (name === 'G4') details = g.issues.length === 0 ? `0 OOM, 0 restarts (${g.note})` : `${g.issues.length} issue(s) (${g.note})`;
    else if (name === 'G5') details = g.status === 'skipped' ? g.reason : `cpuReg=${g.cpuRegressions.length}, p95Reg=${g.p95Regressions.length}`;
    lines.push(`| ${name} | **${g.status.toUpperCase()}** | ${details} |`);
  }
  lines.push('');

  lines.push('## Parity vs ES (candidate)');
  lines.push('');
  lines.push(`> Bulk parity note: compares ordered top-k ID hashes, order-independent \`(id, score)\` multiset hashes, totals, and statuses (hashes only).`);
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

  if (summary.gates.G2?.failures?.length) {
    lines.push('## G2 Route Failures');
    lines.push('');
    lines.push('| Workload | Route | n (ES/cand) | p95 ES/cand (ms) | Error rate ES/cand | Timeout rate ES/cand | Reasons |');
    lines.push('|----------|-------|-------------|------------------|--------------------|----------------------|---------|');
    for (const f of summary.gates.G2.failures) {
      lines.push(`| ${f.workload} | ${f.route} | ${f.esCount}/${f.candidateCount} | ${f.esP95 ?? '-'}/${f.candidateP95 ?? '-'} | ${fmtPct(f.esErrorRate)}/${fmtPct(f.candidateErrorRate)} | ${fmtPct(f.esTimeoutRate)}/${fmtPct(f.candidateTimeoutRate)} | ${(f.reasons || []).join(', ')} |`);
    }
    lines.push('');
  }

  lines.push('## Workloads');
  lines.push('');
  for (const [engine, workloads] of Object.entries(summary.engines)) {
    lines.push(`### ${engine}`);
    lines.push('');
    lines.push('| Workload | Wall (s) | CPU (s) | Rows/CPU-s | Bulk p50/p95/p99 (ms) | RSS peak/final (MiB) | Scroll peak | OOM (cgroup) | dmesg OOM (info) | Restarts |');
    lines.push('|----------|----------|---------|------------|-----------------------|----------------------|-------------|--------------|------------------|----------|');
    const mib = (b) => (b === null || b === undefined ? '-' : (b / (1024 * 1024)).toFixed(1));
    for (const [wl, s] of Object.entries(workloads)) {
      const bb = s.bulkBatchLatencyMs ? `${s.bulkBatchLatencyMs.p50}/${s.bulkBatchLatencyMs.p95}/${s.bulkBatchLatencyMs.p99}` : '-';
      lines.push(`| ${wl} | ${s.wallS ?? '-'} | ${s.cpuSeconds ?? '-'} | ${s.rowsPerCpuSec ?? '-'} | ${bb} | ${mib(s.rssPeakBytes)}/${mib(s.rssFinalBytes)} | ${s.scrollContextsPeak ?? 0} | ${s.oomCount ?? 0} | ${s.dmesgOomDelta ?? '-'} | ${s.restarts ?? '-'} |`);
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
  const args = { es: '', baseline: '', candidate: '', meta: '', outJson: '', outMd: '', g2MinCount: G2_MIN_COUNT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--es' && argv[i + 1]) args.es = argv[++i];
    else if (a.startsWith('--es=')) args.es = a.slice(5);
    else if (a === '--baseline' && argv[i + 1]) args.baseline = argv[++i];
    else if (a.startsWith('--baseline=')) args.baseline = a.slice(11);
    else if (a === '--candidate' && argv[i + 1]) args.candidate = argv[++i];
    else if (a.startsWith('--candidate=')) args.candidate = a.slice(12);
    else if (a === '--meta' && argv[i + 1]) args.meta = argv[++i];
    else if (a.startsWith('--meta=')) args.meta = a.slice(7);
    else if (a === '--out-json' && argv[i + 1]) args.outJson = argv[++i];
    else if (a.startsWith('--out-json=')) args.outJson = a.slice(11);
    else if (a === '--out-md' && argv[i + 1]) args.outMd = argv[++i];
    else if (a.startsWith('--out-md=')) args.outMd = a.slice(9);
    else if (a === '--g2-min-count' && argv[i + 1]) args.g2MinCount = Number(argv[++i]);
    else if (a.startsWith('--g2-min-count=')) args.g2MinCount = Number(a.slice(15));
    else throw new Error('Unknown argument');
  }
  if (!args.es || !args.candidate || !args.outJson || !args.outMd) {
    throw new Error('Required: --es --candidate --out-json --out-md');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCli(process.argv.slice(2));
    const esRecords = await readNdjson(cli.es);
    const candidateRecords = await readNdjson(cli.candidate);
    const baselineRecords = cli.baseline ? await readNdjson(cli.baseline) : null;
    const meta = cli.meta ? parseJsonSafe(await readFile(cli.meta, 'utf8'), 'meta.json') : null;
    const summary = buildReport({ esRecords, baselineRecords, candidateRecords, meta, g2MinCount: cli.g2MinCount });
    await writeFile(resolve(cli.outJson), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    await writeFile(resolve(cli.outMd), renderMarkdown(summary), { mode: 0o600 });
    process.stdout.write(JSON.stringify({
      ok: true,
      gates: Object.fromEntries(Object.entries(summary.gates).map(([k, v]) => [k, v.status])),
    }) + '\n');
  } catch (err) {
    process.stderr.write(`replay-report: ${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}
