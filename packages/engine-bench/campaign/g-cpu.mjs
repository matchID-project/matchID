#!/usr/bin/env node
// run-g.sh — mesure cgroup v2 et rapport public. Les réponses et les
// corps restent en mémoire, y compris quand un moteur renvoie une erreur.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { lireNdjson } from './realq.mjs';
import { legacyEvidence as cacheEvidence, legacyReady as cacheReady, legacySnapshot as cacheSnapshot, postSearch, searchResult, timedSearchUrl } from './timed-search.mjs';

export const PASSES = 3;
const KINDS = ['slow', 'total_mismatch', 'median'];
const FAMILY = /^(?:GET \/id\/:id *|GET \/search(?: (?:\+?(?:fuzziness|prefix|range|rawsort|deep)(?:\+(?:fuzziness|prefix|range|rawsort|deep))*)?)?)$/;
const key = ({ kind, i }) => `${kind}:${i}`;
const number = (value) => Number.isFinite(value) ? value : null;

const isHLike = (role) => role === 'h' || role === 'j';

export async function readBodies(file) {
  const { objets, illisibles } = await lireNdjson(file);
  const seen = new Set();
  if (illisibles || objets.length === 0) throw new Error();
  return objets.map(({ i, kind, family, share, body }) => {
    if (!Number.isSafeInteger(i) || i < 0 || !KINDS.includes(kind) || seen.has(key({ kind, i })) ||
        !body || typeof body !== 'object' || Array.isArray(body) ||
        (family != null && (typeof family !== 'string' || !FAMILY.test(family))) ||
        (share != null && (!Number.isFinite(share) || share < 0)) ||
        (kind === 'median' && share == null)) throw new Error();
    seen.add(key({ kind, i }));
    return { i, kind, family: family?.trim() || 'unknown', share: share ?? null, body: JSON.stringify(body) };
  });
}

function cgroupValue(dir, file, pattern) {
  try {
    return number(Number(readFileSync(join(dir, file), 'utf8').match(pattern)?.[1]));
  } catch {
    return null;
  }
}

function readBytes(dir) {
  try {
    const fields = readFileSync(join(dir, 'io.stat'), 'utf8').matchAll(/(?:^|[ \t])rbytes=(\d+)(?=\s|$)/gm);
    let total = 0n;
    for (const [, bytes] of fields) total += BigInt(bytes);
    return total;
  } catch {
    return null;
  }
}

async function measure([file, out, meta, engine, envelope, url, index, dir, idleMs, timeoutMs, budgetMs, expectedCount, role]) {
  const deadline = performance.now() + Number(budgetMs);
  const bodies = await readBodies(file);
  const endpoint = timedSearchUrl(url, index);
  const usage = () => cgroupValue(dir, 'cpu.stat', /^usage_usec (\d+)$/m);
  const phases = ['cold', '0', '1', '2', '3'];
  const report = { stop_reason: 'complete', background_cpu_us_per_ms: null, warmup_timeouts: 0, memory_peak_bytes: null,
    passes: Object.fromEntries(phases.map((pass) => [pass, {
      expected: bodies.length, attempted: 0, successful: 0, statuses: {}, invalid_responses: 0, timeouts: 0,
    }])),
    cgroup_limits: {
      cpu_max: readLimit('cpu.max'), memory_max: readLimit('memory.max'),
      memory_swap_max: readLimit('memory.swap.max'), cpuset_cpus_effective: readLimit('cpuset.cpus.effective'),
    },
  };
  function readLimit(name) {
    try { return readFileSync(join(dir, name), 'utf8').trim() || null; } catch { return null; }
  }
  const coldRows = [];
  const peak = () => {
    const bytes = cgroupValue(dir, 'memory.peak', /^(\d+)\s*$/);
    if (bytes !== null) report.memory_peak_bytes = Math.max(bytes, report.memory_peak_bytes ?? 0);
  };

  async function sampleBackground() {
    if (deadline - performance.now() <= Number(idleMs)) return 'budget';
    const idleStartCpu = usage();
    if (idleStartCpu === null) return 'cgroup_unavailable';
    const idleStart = performance.now();
    await sleep(Number(idleMs));
    const idleElapsed = performance.now() - idleStart;
    const idleEndCpu = usage();
    if (idleEndCpu === null || idleEndCpu < idleStartCpu) return 'cgroup_unavailable';
    report.background_cpu_us_per_ms = (idleEndCpu - idleStartCpu) / idleElapsed;
    return 'complete';
  }

  function writeMeasurement({ cpu_delta, wall, ...row }) {
    const rate = report.background_cpu_us_per_ms;
    appendFileSync(out, `${JSON.stringify({
      ...row, cpu_us: cpu_delta !== null && rate !== null ? Math.round(cpu_delta - rate * wall) : null,
      wall_ms: Math.round(wall * 1000) / 1000,
    })}\n`);
  }

  async function replay(passes) {
    // Pass 0 chauffe les caches. Une requête à la fois, corps de réponse inclus.
    for (const pass of passes) {
      for (const { body, ...labels } of bodies) {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1) return 'budget';
        const budgetLimited = remaining < Number(timeoutMs);
        const signal = AbortSignal.timeout(Math.min(remaining, Number(timeoutMs)));
        const before = pass !== 0 ? usage() : null;
        const readBefore = pass === 'cold' ? readBytes(dir) : null;
        if (pass !== 0 && before === null) return 'cgroup_unavailable';
        if (pass === 'cold' && readBefore === null) return 'io_stat_unavailable';
        const start = performance.now();
        let status = 0;
        let timedOut = false;
        let responseText;
        try {
          ({ status, text: responseText } = await postSearch(endpoint, body, signal));
        } catch {
          timedOut = signal.aborted;
        }
        const wall = performance.now() - start;
        const after = pass !== 0 ? usage() : null;
        const readAfter = pass === 'cold' ? readBytes(dir) : null;
        let response;
        try { response = JSON.parse(responseText); } catch { /* Payloads and parser errors stay private. */ }
        timedOut ||= response?.timed_out === true;
        const invalidResponse = status === 200 && !timedOut && !searchResult(response);
        const tally = report.passes[pass];
        tally.attempted++;
        tally.statuses[status] = (tally.statuses[status] ?? 0) + 1;
        tally.invalid_responses += Number(invalidResponse);
        tally.timeouts += Number(timedOut);
        tally.successful += Number(status === 200 && !timedOut && !invalidResponse);
        peak();
        if (pass === 0) {
          report.warmup_timeouts += Number(timedOut);
        } else {
          const total = response?.hits?.total;
          const row = {
            engine, envelope, pass, ...labels, wall, status,
            cpu_delta: after !== null && after >= before ? after - before : null,
            ...(isHLike(role) ? {} : { total: number(typeof total === 'number' ? total : total?.value) }),
            took: number(response?.took), timedOut, invalid_response: invalidResponse,
          };
          if (pass === 'cold') {
            row.read_bytes = readAfter !== null && readAfter >= readBefore ? Number(readAfter - readBefore) : null;
            coldRows.push(row);
          } else {
            writeMeasurement(row);
          }
          if (row.cpu_delta === null) return 'cgroup_unavailable';
          if (pass === 'cold' && row.read_bytes === null) return 'io_stat_unavailable';
        }
        if (budgetLimited && signal.aborted) return 'budget';
        if (isHLike(role) && timedOut) return 'timeout';
      }
    }
    return 'complete';
  }

  const beforeCache = isHLike(role) ? await cacheSnapshot(url, index, engine) : null;
  const coldStatus = beforeCache && !cacheReady(engine, beforeCache) ? 'cache_policy_invalid' : await replay(['cold']);
  // Mesurer le bruit de fond après le premier accès et avant la chauffe.
  const idleStatus = coldStatus === 'complete' ? await sampleBackground() : coldStatus;
  for (const row of coldRows) writeMeasurement(row);
  report.stop_reason = coldStatus === 'complete' ? idleStatus : coldStatus;
  if (report.stop_reason === 'complete') {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) {
      report.stop_reason = 'budget';
    } else {
      let count;
      try {
        const response = await fetch(`${url}/${encodeURIComponent(index)}/_count`, {
          signal: AbortSignal.timeout(Math.min(remaining, 10000)), redirect: 'error',
        });
        if (response.ok) count = (await response.json()).count;
      } catch { /* Le contrôle de corpus échoue sans exposer le contenu. */ }
      if (count === Number(expectedCount)) report.stop_reason = await replay([0, 1, 2, 3]);
      else report.stop_reason = performance.now() >= deadline ? 'budget' : 'count_mismatch';
    }
  }
  if (isHLike(role)) {
    const afterCache = await cacheSnapshot(url, index, engine, { settings: false });
    report.cache = cacheEvidence(engine, beforeCache, afterCache);
    if (!report.cache.valid) report.stop_reason = 'cache_policy_invalid';
  }
  if (report.stop_reason === 'complete' && Object.values(report.passes).some((pass) => pass.successful !== pass.expected)) {
    report.stop_reason = 'partial_coverage';
  }
  peak();
  writeFileSync(meta, JSON.stringify(report));
}

export function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

const ratio = (surch, es) => surch !== null && surch >= 0 && es > 0 ? surch / es : null;
const metrics = ['cpu_us', 'wall_ms'];

function statistics(rows, engines, weighted = false) {
  return Object.fromEntries(metrics.map((metric) => {
    const paired = rows.filter((row) => engines.every((engine) => row[engine][metric] !== null));
    const share = weighted ? paired.reduce((sum, row) => sum + row.share, 0) : null;
    const value = (engine) => {
      if (!engines.includes(engine)) return null;
      return weighted
        ? (share > 0 ? paired.reduce((sum, row) => sum + row.share * row[engine][metric], 0) / share : null)
        : median(paired.map((row) => row[engine][metric]));
    };
    const es = value('es');
    const surch = value('surch');
    return [metric, { es, surch, surch_over_es: ratio(surch, es), bodies: paired.length, ...(weighted ? { share } : {}) }];
  }));
}

function coldStatistics(rows, families) {
  const byFamily = Map.groupBy(rows, (row) => row.family);
  const readDeltas = rows.map((row) => row.read_bytes).filter(Number.isFinite);
  return {
    requests: rows.length,
    timeouts: rows.filter((row) => row.timedOut).length,
    read_bytes: readDeltas.length ? readDeltas.reduce((sum, bytes) => sum + bytes, 0) : null,
    read_samples: readDeltas.length,
    families: Object.fromEntries(families.map((family) => {
      const successful = (byFamily.get(family) ?? []).filter((row) => !row.timedOut && !row.invalid_response && row.status === 200);
      return [family, Object.fromEntries([...metrics, 'read_bytes'].map((metric) => {
        const values = successful.map((row) => row[metric]).filter(Number.isFinite).sort((a, b) => a - b);
        return [metric, { median: median(values), p95: values[Math.ceil(values.length * 0.95) - 1] ?? null, samples: values.length }];
      }))];
    })),
  };
}

async function summarize([file, measurements, containers, out, role = 'g']) {
  const bodies = await readBodies(file);
  const familyNames = [...new Set(bodies.map((row) => row.family))];
  const { objets: records } = await lireNdjson(measurements);
  const { objets: runs } = await lireNdjson(containers);
  const envelopes = Object.fromEntries([...new Set(runs.map((run) => run.envelope))].map((envelope) => {
    const legs = runs.filter((run) => run.envelope === envelope);
    const engines = legs.map((run) => run.engine);
    const rows = records.filter((row) => row.envelope === envelope);
    const byBody = new Map();
    for (const row of rows) {
      if (!byBody.has(key(row))) byBody.set(key(row), []);
      byBody.get(key(row)).push(row);
    }
    const comparisons = bodies.map(({ body, ...labels }) => {
      const observed = byBody.get(key(labels)) ?? [];
      const byPass = Array.from({ length: PASSES }, (_, i) => engines.map((engine) =>
        observed.find((row) => row.pass === i + 1 && row.engine === engine)));
      const completed = byPass.filter((pair) => pair.every((row) =>
        row && !row.timedOut && !row.invalid_response && (isHLike(role) ? row.status === 200 : row.status > 0)));
      const comparable = engines.length === 2 ? completed.filter((pair) => pair.every((row) => row.status >= 400 || row.total !== null)
        || pair[0].status !== pair[1].status) : [];
      const mismatch = comparable.filter(([es, surch]) => es.status !== surch.status || es.total !== surch.total).length;
      const values = Object.fromEntries(engines.map((engine, i) => [engine, Object.fromEntries(metrics.map((metric) => [
        metric, median(completed.filter((pair) => pair.every((row) => row[metric] !== null)).map((pair) => pair[i][metric])),
      ]))]));
      return { ...labels, ...values, parity: { compared: comparable.length, mismatched: mismatch,
        equal: mismatch > 0 ? false : comparable.length === PASSES ? true : null } };
    });
    const families = Object.fromEntries(familyNames.map((family) => {
      const group = comparisons.filter((row) => row.family === family);
      return [family, { bodies: group.length, ...statistics(group, engines) }];
    }));
    // Run F repeats the production share on every sampled body of a family.
    // Split it across those bodies so a larger sample cannot weight a family twice.
    const medianGroups = Map.groupBy(comparisons.filter((row) => row.kind === 'median'), (row) => row.family);
    const weighted = [...medianGroups.values()].flatMap((group) =>
      group.map((row) => ({ ...row, share: row.share / group.length })));
    const shared = (field) => legs.every((leg) => leg[field] === legs[0][field]) ? legs[0][field] : null;
    return [envelope, {
      cpus: shared('cpus'), memory: shared('memory'), es_heap: legs.find((leg) => leg.engine === 'es')?.es_heap ?? null,
      families,
      ...(isHLike(role) ? {} : { parity: engines.length === 2 ? {
        equal: comparisons.filter((row) => row.parity.equal === true).length,
        mismatched: comparisons.filter((row) => row.parity.equal === false).length,
        incomplete: comparisons.filter((row) => row.parity.equal === null).length,
        bodies: comparisons.map(({ es, surch, ...labels }) => labels),
      } : null }),
      weighted_median: { expected_bodies: weighted.length, expected_share: weighted.reduce((sum, row) => sum + row.share, 0),
        ...statistics(weighted, engines, true) },
      containers: Object.fromEntries(legs.map(({ engine, ...run }) => {
        const measured = rows.filter((row) => row.engine === engine && row.pass !== 'cold');
        const cold = coldStatistics(rows.filter((row) => row.engine === engine && row.pass === 'cold'), familyNames);
        const timeouts = measured.filter((row) => row.timedOut).length;
        return [engine, { ...run, measured_requests: measured.length, measured_timeouts: timeouts,
          timeouts: timeouts + (run.warmup_timeouts ?? 0), cold }];
      })),
    }];
  }));
  writeFileSync(out, `${JSON.stringify({
    schema: `campaign-v1/${role || 'g'}-summary`, bodies: bodies.length, passes: PASSES,
    cold_read_bytes: Object.values(envelopes).flatMap(({ containers }) => Object.values(containers))
      .reduce((sum, { cold }) => cold.read_bytes === null ? sum : (sum ?? 0) + cold.read_bytes, null),
    method: {
      cpu_us: 'cgroup v2 usage_usec delta less idle CPU rate times wall_ms; negative estimates are retained',
      cold: 'one pass before idle sampling and warm-up; io.stat rbytes delta summed across devices; family percentiles use successful requests and nearest-rank p95',
      family: 'median of per-body medians over completed passes, paired where both engines are configured',
      weighted_median: 'share-weighted means of per-body medians for kind=median; each family share is divided among its sampled bodies',
      ...(isHLike(role) ? {} : {
        parity: 'status and hits.total value per matched pass; timeouts and missing results are incomplete',
      }),
    },
    envelopes,
  }, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, ...args] = process.argv.slice(2);
  try {
    if (verb === 'check') await readBodies(args[0]);
    else if (verb === 'measure') await measure(args);
    else if (verb === 'summary') await summarize(args);
    else throw new Error();
  } catch {
    console.error('[g-cpu] échec de lecture, mesure ou écriture');
    process.exitCode = 1;
  }
}
