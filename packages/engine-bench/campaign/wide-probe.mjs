import { performance } from 'node:perf_hooks';
import { check, digest } from './reframe.mjs';
import { measurePhase, checkSearchLimit } from './phase-client.mjs';
import { httpErrorType } from './phase-diagnosis.mjs';

export const widePhases = [
  'wideCity',
  'wideCount',
  'wideReference',
  'narrowCity',
  'openCity',
];
const city = 'COMMUNE_NAISSANCE.raw';
const code = 'CODE_INSEE_NAISSANCE';
const sex = 'SEXE';
const department = 'DEPARTEMENT_NAISSANCE';
const docs = 27005;
const bucketSize = 10000;
const warmups = 5;
const minRequests = 5;
const maxRequests = 100;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const positive = (n) => Number.isFinite(n) && n > 0;
const wide = (n, records = docs) => count(n) && n >= 4096 && n < records;
const narrow = (n) => count(n) && n >= 1 && n <= 2048;

export function wideSearch(engine, deadline, send = fetch, serial = 0, requestMs = 10000) {
  return async (body) => {
    // Both engines parse the same JSON. Surch's raw-body cache key also
    // changes on each request, even if an image ignores request_cache.
    const suffix = (serial++)
      .toString(2)
      .replaceAll('0', ' ')
      .replaceAll('1', '\t');
    const remaining = Math.ceil(
      (typeof deadline === 'function' ? deadline() : deadline) - performance.now(),
    );
    if (remaining <= 0) throw new DOMException('probe deadline', 'TimeoutError');
    const response = await send(engine + '/deces/_search?request_cache=false', {
      method: 'POST',
      body: JSON.stringify(body) + suffix,
      headers: {
        'content-type': 'application/json',
        'accept-encoding': 'identity',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(requestMs, remaining)),
    });
    if (requestMs > 10000 && !response.ok) {
      if (response.status === 429)
        throw Error('HTTP 429 engine ' + httpErrorType(await response.text().catch(() => ''), 'engine'));
      checkSearchLimit(await response.text());
    }
    check(response.ok, 'HTTP ' + response.status);
    return Buffer.from(await response.arrayBuffer());
  };
}

function response(bytes, records = docs) {
  const r = JSON.parse(bytes);
  if (r.timed_out === true) throw new DOMException('probe deadline', 'TimeoutError');
  check(
    !r.error &&
      !r.timed_out &&
      r._shards?.successful > 0 &&
      r._shards.failed === 0,
  );
  const total = r.hits?.total;
  check(total?.relation === 'eq' && count(total.value) && total.value <= records);
  return { matchingDocuments: total.value, aggs: r.aggregations };
}

function buckets(agg, size = bucketSize, rejectAtCapacity = size !== bucketSize) {
  check(
    Array.isArray(agg?.buckets) &&
      agg.buckets.length <= size &&
      (!rejectAtCapacity || agg.buckets.length < size) &&
      (agg.sum_other_doc_count ?? 0) === 0 &&
      (agg.doc_count_error_upper_bound ?? 0) === 0,
    size !== bucketSize ? 'bucket limit or truncated aggregation' : undefined,
  );
  return agg.buckets;
}

export async function chooseScaleFilter(search, records, isNarrow) {
  const pick = async (field, size, eligible) => {
    const { matchingDocuments, aggs } = response(await search({
      size: 0, track_total_hits: true,
      aggs: { filter: { terms: { field, size } } },
    }), records);
    check(matchingDocuments === records);
    const selected = buckets(aggs.filter, size, field === code)
      .filter((b) => typeof b.key === 'string' && b.key && eligible(b.doc_count))
      .sort((a, b) => b.doc_count - a.doc_count ||
        Number(a.key > b.key) - Number(a.key < b.key))[0];
    return selected ? { [field]: selected.key } : null;
  };
  if (isNarrow) {
    const filter = await pick(department, 256, narrow) ?? await pick(code, 65536, narrow);
    check(filter, 'no eligible narrow filter');
    return filter;
  }
  const filter = await pick(sex, 10, (n) => wide(n, records));
  check(filter, 'no eligible wide filter');
  return filter;
}

export async function chooseFilters(search) {
  const { matchingDocuments, aggs } = response(
    await search({
      size: 0,
      track_total_hits: true,
      aggs: {
        sex: { terms: { field: sex, size: 10 } },
        department: { terms: { field: department, size: 256 } },
      },
    }),
  );
  check(matchingDocuments === docs);
  const pick = (agg, eligible) => {
    const selected = buckets(agg)
      .filter(
        (b) => typeof b.key === 'string' && b.key && eligible(b.doc_count),
      )
      .sort((a, b) => b.doc_count - a.doc_count ||
        Number(a.key > b.key) - Number(a.key < b.key))[0];
    check(selected);
    return selected.key;
  };
  return {
    sex: pick(aggs.sex, wide),
    department: pick(aggs.department, narrow),
  };
}

export function wideBody(phase, filters, size = bucketSize) {
  const field = phase === 'wideReference' ? code : city;
  const filter = filters.term ??
    (phase === 'narrowCity'
      ? { [department]: filters.department }
      : { [sex]: filters.sex });
  return {
    size: 0,
    track_total_hits: true,
    ...(phase !== 'openCity' && {
      query: { bool: { filter: [{ term: filter }] } },
    }),
    aggs: {
      probe:
        phase === 'wideCount'
          ? { cardinality: { field } }
          : { terms: { field, size } },
    },
  };
}

function matches(phase, n, records = docs) {
  if (phase === 'openCity') return n === records;
  if (phase === 'narrowCity') return narrow(n);
  return wide(n, records);
}

export async function runWideProbe(
  search, filters, measure = measurePhase, phases = widePhases,
  records = docs, size = bucketSize, scale = false,
) {
  const legs = {};
  const comparison = {};
  for (const phase of phases) {
    const body = wideBody(phase, filters, size);
    for (let i = 0; i < warmups; i++) {
      const warmup = response(await search(body), records);
      check(matches(phase, warmup.matchingDocuments, records));
      if (phase !== 'wideCount') buckets(warmup.aggs.probe, size);
    }
    const times = [];
    const replies = await measure(phase, async () => {
      const replies = [];
      const start = performance.now();
      let maxMs = 0;
      while (times.length < maxRequests) {
        const now = performance.now();
        if (times.length >= minRequests && now - start + maxMs >= 9000) break;
        replies.push(await search(body));
        const ms = performance.now() - now;
        times.push(ms);
        maxMs = Math.max(maxMs, ms);
      }
      return replies;
    });
    const { matchingDocuments, aggs } = response(replies.pop(), records);
    check(matches(phase, matchingDocuments, records));
    for (const bytes of replies) {
      const earlier = response(bytes, records);
      check(earlier.matchingDocuments === matchingDocuments);
      if (phase !== 'wideCount') buckets(earlier.aggs.probe, size);
    }

    times.sort((a, b) => a - b);
    const percentile = (p) => times[Math.ceil(times.length * p) - 1];
    legs[phase] = {
      matchingDocuments,
      requests: times.length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: times.at(-1),
    };
    const agg = aggs.probe;
    if (phase === 'wideCount') {
      check(count(agg?.value));
      legs[phase].cardinality = agg.value;
    } else {
      const keys = new Map();
      for (const b of buckets(agg, size)) {
        check(
          typeof b.key === 'string' && count(b.doc_count) && b.doc_count > 0,
        );
        const id = digest(b.key);
        check(!keys.has(id));
        keys.set(id, b.doc_count);
      }
      comparison[phase] = scale ? { matchingDocuments, buckets: [...keys] } : [...keys];
      legs[phase].buckets = keys.size;
    }
    if (scale && phase === 'wideCount')
      comparison[phase] = { matchingDocuments, cardinality: agg.value };
  }
  return { legs, comparison };
}

// Always report missing from and extra over ES, regardless of launch order.
export function compareWide(es, surch) {
  return Object.fromEntries(
    widePhases
      .filter((p) => es[p] && surch[p])
      .map((phase) => {
        const e = es[phase], s = surch[phase];
        const totals = Array.isArray(e) ? {} : {
          equalMatchingDocuments: Number(e.matchingDocuments === s.matchingDocuments),
        };
        if (phase === 'wideCount')
          return [phase, { es: e.cardinality, surch: s.cardinality, ...totals }];
        const left = new Map(e.buckets ?? e);
        const right = new Map(s.buckets ?? s);
        const sum = (keys) =>
          [...keys.values()].reduce((total, n) => total + n, 0);
        return [
          phase,
          {
            ...totals,
            missing: [...left.keys()].filter((k) => !right.has(k)).length,
            extra: [...right.keys()].filter((k) => !left.has(k)).length,
            changed: [...left].filter(
              ([k, v]) => right.has(k) && right.get(k) !== v,
            ).length,
            equalBucketTotals: Number(sum(left) === sum(right)),
          },
        ];
      }),
  );
}

export function wideUnits(leg, phase, records = docs, size = bucketSize) {
  check(
    matches(phase, leg.matchingDocuments, records) &&
      count(leg.requests) &&
      leg.requests >= minRequests &&
      leg.requests <= maxRequests &&
      positive(leg.p50Ms) &&
      positive(leg.p95Ms) &&
      positive(leg.maxMs) &&
      leg.p50Ms <= leg.p95Ms &&
      leg.p95Ms <= leg.maxMs &&
      (phase === 'wideCount'
        ? count(leg.cardinality)
        : count(leg.buckets) && leg.buckets <= size),
  );
  return { requests: leg.requests };
}

export function wideResult(result, leg) {
  const engine = result.groups.engine;
  check(
    positive(engine.cpuSeconds) &&
      positive(result.cpuSecondsPerUnit) &&
      positive(engine.maxMemory) &&
      positive(engine.endMemory) &&
      positive(result.perSecond.requests) &&
      leg.maxMs <= result.wallSeconds * 1000,
    'missing wide probe measurement',
  );
  const { matchingDocuments, p50Ms, p95Ms, maxMs, buckets, cardinality } = leg;
  return {
    ...result,
    cpuMsPerRequest: result.cpuSecondsPerUnit * 1000,
    matchingDocuments,
    p50Ms,
    p95Ms,
    maxMs,
    ...(result.phase === 'wideCount' ? { cardinality } : { buckets }),
  };
}

export function wideSummary(first, probes, results, partial = false) {
  const second = first === 'es' ? 'surch' : 'es';
  const differences = {};
  const cacheHits = {};
  for (const side of ['es', 'surch']) {
    const { legs, cacheHits: hits } = probes[side];
    const totals = ['wideCity', 'wideCount', 'wideReference']
      .flatMap((phase) => legs[phase] ? [legs[phase].matchingDocuments] : []);
    check(new Set(totals).size <= 1);
    for (const key of ['query', 'request'])
      check(partial
        ? hits[key] === null || count(hits[key])
        : hits[key] === 0 || (side === 'surch' && hits[key] === null));
    cacheHits[side] = { query: hits.query, request: hits.request };
  }
  for (const phase of widePhases) {
    const es = probes.es.legs[phase];
    const surch = probes.surch.legs[phase];
    if (!es || !surch) continue;
    const equalMatchingDocuments = Number(
      es.matchingDocuments === surch.matchingDocuments,
    );
    if (phase === 'wideCount') {
      differences[phase] = {
        es: es.cardinality,
        surch: surch.cardinality,
        equalMatchingDocuments,
      };
      continue;
    }
    const { missing, extra, changed, equalBucketTotals } =
      probes[second].differences[phase];
    check(
      count(missing) &&
        missing <= es.buckets &&
        count(extra) &&
        extra <= surch.buckets &&
        count(changed) &&
        changed <= es.buckets - missing &&
        es.buckets - missing === surch.buckets - extra &&
        [0, 1].includes(equalBucketTotals),
    );
    differences[phase] = {
      missing,
      extra,
      changed,
      equalMatchingDocuments,
      equalBucketTotals,
    };
  }
  return { results, differences, cacheHits };
}

export function wideTable({ results, differences, cacheHits, exactCityCount }, failures = []) {
  const lines = [
    '',
    '## Wide aggregation probe after F16 checks',
    '',
    'Five warmup requests per leg. Peak is sampled memory.current. Elasticsearch cardinality may be estimated.',
    'Cache hits during the probe (query / request). ' +
      ['es', 'surch'].map((side) =>
        side + ' ' + (cacheHits[side].query ?? 'unknown') + ' / ' +
        (cacheHits[side].request ?? 'unknown'),
      ).join(', ') + '.',
    '',
    '| Engine | Leg | Matches | Requests | Wall s | p50 ms | p95 ms | Max ms | CPU s | CPU ms/request | Peak MiB | End MiB | Requests/s | Buckets or cardinality |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of results) {
    const u = r.groups.engine;
    lines.push(
      '| ' +
        [
          r.engine,
          r.phase,
          r.matchingDocuments,
          r.units.requests,
          ...[
            r.wallSeconds,
            r.p50Ms,
            r.p95Ms,
            r.maxMs,
            u.cpuSeconds,
            r.cpuMsPerRequest,
            u.maxMemory / 1048576,
            u.endMemory / 1048576,
            r.perSecond.requests,
          ].map((n) => n.toFixed(3)),
          r.buckets ?? r.cardinality,
        ].join(' | ') +
        ' |',
    );
  }
  for (const { engine, phase, reason } of failures)
    lines.push('| ' + [engine, phase, 'Failed (' + reason + ')', ...Array(11).fill('—')].join(' | ') + ' |');
  lines.push(
    '',
    'Missing and extra are relative to Elasticsearch. Equal totals use 1 for equal and 0 for different. Bucket totals sum the counts of returned buckets.',
    '',
    '| Leg | Missing keys | Extra keys | Changed counts | Equal matching totals | Equal bucket totals |',
    '|---|---:|---:|---:|---:|---:|',
  );
  for (const phase of widePhases.filter((p) => p !== 'wideCount')) {
    const d = differences[phase];
    if (!d) continue;
    lines.push(
      '| ' +
        [
          phase,
          d.missing,
          d.extra,
          d.changed,
          d.equalMatchingDocuments,
          d.equalBucketTotals,
        ].join(' | ') +
        ' |',
    );
  }
  if (differences.wideCount) {
    const { es, surch, equalMatchingDocuments } = differences.wideCount;
    lines.push(
      '',
      `wideCount cardinality was ${es} on Elasticsearch and ${surch} on surch. Equal matching totals = ${equalMatchingDocuments}.`,
      ...(exactCityCount == null ? [] : [`The exact Elasticsearch terms count was ${exactCityCount}.`]),
      '',
    );
  }
  return lines.join('\n');
}
