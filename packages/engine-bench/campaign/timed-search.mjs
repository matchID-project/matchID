import { servingCacheTimeouts } from './probe-deadlines.mjs';
import { httpErrorType } from './phase-diagnosis.mjs';

export function timedSearchUrl(
  url,
  index,
  operation = '_search',
  engine,
  profile,
) {
  // ES 8.6.1 rejects request_cache on the _msearch URL. Every item must set
  // request_cache in its NDJSON header instead.
  const cache =
    operation === '_search' ||
    (operation === '_msearch' && engine !== 'es' && profile !== 'reframe')
      ? '?request_cache=false'
      : '';
  return `${url.replace(/\/$/, '')}/${encodeURIComponent(index)}/${operation}${cache}`;
}

export async function postSearch(url, body, signal, ndjson = false) {
  const response = await fetch(url, {
    method: 'POST',
    body,
    signal,
    redirect: 'error',
    headers: {
      'content-type': ndjson ? 'application/x-ndjson' : 'application/json',
    },
  });
  return { status: response.status, text: await response.text() };
}

export function searchResult(response) {
  const { hits } = response ?? {};
  const total = hits?.total;
  if (
    response?.error ||
    response?.timed_out === true ||
    (response?._shards != null && response._shards.failed !== 0) ||
    !Number.isSafeInteger(total?.value) ||
    total.value < 0 ||
    !['eq', 'gte'].includes(total.relation) ||
    !Array.isArray(hits?.hits) ||
    hits.hits.some((hit) => typeof hit?._id !== 'string')
  )
    return null;
  return hits;
}

const hitCount = (value) =>
  Number.isSafeInteger(value) && value >= 0 ? value : null;

// Conserve the full engine error body and the failing search identity on
// the thrown error. The message stays the classified summary, so existing
// status and failure.json shapes keep their old fields and reasons; the
// detail is an addition to the phase receipt only.
export function preserveEngineError(error, text, identity) {
  if (error && typeof error === 'object') {
    if (typeof text === 'string' && text) error.engineErrorText = text;
    if (identity) error.searchIdentity = { ...error.searchIdentity, ...identity };
  }
  return error;
}

export function engineErrorDetail(error) {
  const detail = {};
  if (typeof error?.engineErrorText === 'string' && error.engineErrorText)
    detail.engineErrorText = error.engineErrorText;
  if (error?.searchIdentity) detail.searchIdentity = error.searchIdentity;
  return Object.keys(detail).length ? detail : null;
}

export async function cacheSnapshot(
  url,
  index,
  engine,
  { settings = true, profile, lazyProved = false, timeoutMs = 3000, unavailable } = {},
) {
  const origin = url.replace(/\/$/, '');
  const base = `${origin}/${encodeURIComponent(index)}`;
  const get = async (url, read) => {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (response.ok) return await read(response);
      if (profile === 'scale' && response.status === 429) {
        const text = await response.text().catch(() => '');
        const type = httpErrorType(text, 'engine');
        let endpoint = '/_prometheus_metrics';
        try { endpoint = new URL(url).pathname; } catch {}
        throw preserveEngineError(Error('HTTP 429 engine ' + type), text, { phase: 'cacheSnapshot', endpoint });
      }
      unavailable?.('HTTP ' + response.status);
    } catch (error) {
      if (profile === 'scale' && /^HTTP 429\b/.test(error.message)) throw error;
      unavailable?.(error.name === 'TimeoutError' ? 'timeout' :
        error instanceof SyntaxError ? profile === 'scale' ? 'counter parse failure' : 'invalid counter response' :
        'counter read failed');
    }
    return null;
  };
  if (engine === 'surch') {
    let hits = null, absent = false;
    const metrics = await get(`${origin}/_prometheus_metrics`, (response) => response.text());
    if (metrics !== null) {
      const series = metrics
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter((x) => /^surch_search_cache_hit_total\b/.test(x));
      if (series.length) {
        const values = series.map(
          (x) =>
            x.match(
              /^surch_search_cache_hit_total(?:\{.*\})?\s+(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:\s+\d+)?$/,
            )?.[1],
        );
        hits = hitCount(values.reduce((sum, v) => sum + Number(v), 0));
        if (profile === 'scale' && hits === null) unavailable?.('counter parse failure');
      } else if (/^# TYPE /m.test(metrics)) {
        if (profile === 'legacy' || lazyProved === true) hits = 0;
        // Only the positive control may start from this. No leg counts it as zero.
        else absent = true;
      } else if (profile === 'scale') unavailable?.('invalid counter response');
    }
    if (profile === 'scale' && absent) unavailable?.('counter absent');
    return {
      query_cache_enabled: null,
      query_cache_hits: null,
      request_cache_hits: hits,
      ...(absent ? { request_cache_series: 'absent' } : {}),
      source: 'process-wide surch_search_cache_hit_total (dedicated engine)',
    };
  }
  const json = (path) => get(base + path, (response) => response.json());
  const hits = await json('/_stats/query_cache,request_cache');
  const stats = hits?.indices?.[index]?.total;
  const shards = hits?._shards;
  const complete = Number.isSafeInteger(shards?.successful) && shards.successful > 0 &&
    shards.total === shards.successful && shards.failed === 0;
  if (profile === 'scale' && hits) {
    const values = [stats?.query_cache?.hit_count, stats?.request_cache?.hit_count];
    if (values.some((value) => value !== undefined && hitCount(value) === null))
      unavailable?.('counter parse failure');
    else if (values.includes(undefined)) unavailable?.('counter absent');
    else if (!complete) unavailable?.('incomplete shard counters');
  }
  const statCount = (value) =>
    profile === 'scale' && !complete && value === 0 ? null : hitCount(value);
  const entry =
    settings && engine === 'es'
      ? (await json('/_settings?flat_settings=true&include_defaults=true'))?.[
          index
        ]
      : null;
  const queryCache =
    entry?.settings?.['index.queries.cache.enabled'] ??
    (profile === 'legacy'
      ? entry?.defaults?.['index.queries.cache.enabled']
      : undefined);
  return {
    ...(profile !== 'legacy'
      ? {
          // An absent key is the enabled default. An unread index is unknown.
          request_cache_enabled: entry
            ? String(entry.settings?.['index.requests.cache.enable']) !==
              'false'
            : null,
        }
      : {}),
    query_cache_enabled:
      queryCache === 'false' || queryCache === false
        ? false
        : queryCache === 'true' || queryCache === true
          ? true
          : null,
    query_cache_hits: statCount(stats?.query_cache?.hit_count),
    request_cache_hits: statCount(stats?.request_cache?.hit_count),
    source: 'index _stats',
  };
}

const servingCounters = (engine) => engine === 'es' ? ['request', 'query'] : ['request'];

// Scale restore already checks ES cache settings. Serving requires absolute zero
// hit counts at both boundaries. Never retry away a known hit in a partial read.
export async function servingCacheSnapshot(url, index, engine, timeouts = servingCacheTimeouts) {
  const issues = [];
  let counters;
  for (const timeoutMs of timeouts) {
    let issue;
    const snapshot = await cacheSnapshot(url, index, engine, {
      settings: false, profile: 'scale', timeoutMs, unavailable: (reason) => { issue = reason; },
    });
    counters = Object.fromEntries(servingCounters(engine).map((name) =>
      [name, snapshot[name + '_cache_hits']]));
    const values = Object.values(counters);
    if (values.every((count) => count !== null) || values.some((count) => count > 0)) break;
    issues.push(issue ?? 'invalid counter response');
  }
  return { counters, issues };
}

export function servingCacheCheck(before, after, engine) {
  if (engine === 'surch') {
    // surch_search_cache_hit_total is process-cumulative: only the delta
    // between the two bounds proves this leg added no cache hit. An absent
    // or unreadable bound (or a counter reset) is never verified by default.
    const start = before.counters.request;
    const end = after.counters.request;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      const unknown = Object.entries({ before, after }).filter(([, snapshot]) =>
        !Number.isSafeInteger(snapshot.counters.request));
      return {
        status: 'unknown',
        reason: unknown.map(([boundary, snapshot]) => boundary + ' ' +
          (snapshot.issues?.length ? snapshot.issues.join(', ') : 'counter absent')).join(' / '),
      };
    }
    if (end > start)
      return { status: 'failed', reason: `cache hits request before ${start} after ${end} delta ${end - start}`, before: start, after: end, delta: end - start };
    if (end < start)
      return { status: 'unknown', reason: `cache counter decreased request before ${start} after ${end}`, before: start, after: end, delta: end - start };
    return { status: 'verified' };
  }
  for (const [boundary, snapshot] of Object.entries({ before, after })) {
    for (const [name, count] of Object.entries(snapshot.counters))
      if (count > 0)
        return { status: 'failed', reason: `cache hits ${boundary} ${name} ${count}` };
  }
  const unknown = Object.entries({ before, after }).filter(([, snapshot]) =>
    Object.values(snapshot.counters).includes(null));
  return unknown.length ? {
    status: 'unknown',
    reason: unknown.map(([boundary, snapshot]) => boundary + ' ' + snapshot.issues.join(', ')).join(' / '),
  } : { status: 'verified' };
}

export function cacheEvidence(engine, before, after) {
  const delta = (key) =>
    before?.[key] != null && after?.[key] != null && after[key] >= before[key]
      ? after[key] - before[key]
      : null;
  const query_cache_hit_delta = delta('query_cache_hits');
  const request_cache_hit_delta = delta('request_cache_hits');
  const valid =
    cacheReady(engine, before) &&
    cacheReady(engine, after) &&
    request_cache_hit_delta === 0 &&
    (engine === 'surch' || query_cache_hit_delta === 0);
  return {
    valid,
    before,
    after,
    query_cache_hit_delta,
    request_cache_hit_delta,
    request_cache_policy: !valid
      ? null
      : 'request_cache=false in search URL and in each msearch item header',
  };
}

export function cacheReady(engine, before) {
  return (
    hitCount(before?.request_cache_hits) !== null &&
    (engine === 'surch'
      ? before.request_cache_enabled !== true
      : engine === 'es' &&
        before.request_cache_enabled === false &&
        before.query_cache_enabled === false &&
        hitCount(before.query_cache_hits) !== null)
  );
}
// H and I only specified query-cache readback at admission.
export const legacySnapshot = (url, index, engine, opts) =>
  cacheSnapshot(url, index, engine, { ...opts, profile: 'legacy' });
export const legacyReady = (e, x) =>
  cacheReady(e, { ...x, request_cache_enabled: false });
export function legacyEvidence(e, a, b) {
  const r = cacheEvidence(
    e,
    { ...a, request_cache_enabled: false },
    {
      ...b,
      request_cache_enabled: false,
      query_cache_enabled: a?.query_cache_enabled,
    },
  );
  return { ...r, before: a, after: b };
}

// Reframe legs also require both ES policies to be read back as disabled on
// each side of the leg. A field that was not read is not a disabled cache.
export function uncachedLeg(engine, before, after) {
  if (!['es', 'surch'].includes(engine)) throw Error('unknown engine');
  const evidence = cacheEvidence(engine, before, after);
  const policy =
    engine !== 'es' ||
    [before, after].every(
      (x) =>
        x?.request_cache_enabled === false && x.query_cache_enabled === false,
    );
  return { ...evidence, valid: evidence.valid && policy };
}

// The positive control enables the cache on purpose. It must move the counter
// and be refused by the same predicate, otherwise a zero delta proves nothing.
export function cacheDetected(engine, before, after) {
  const start =
    before?.request_cache_series === 'absent'
      ? 0
      : hitCount(before?.request_cache_hits);
  return (
    start !== null &&
    hitCount(after?.request_cache_hits) !== null &&
    after.request_cache_hits > start &&
    !uncachedLeg(engine, before, after).valid
  );
}

// `issue` sends one request and returns a volatile digest of its wire bytes.
// Different requests cannot hit a cache, so they cannot certify a bypass.
export async function repeatUncached(engine, snapshot, issue, calls = 2) {
  const before = await snapshot();
  const wires = [];
  for (let i = 0; i < calls; i++) wires.push(await issue(i));
  const evidence = uncachedLeg(engine, before, await snapshot());
  const repeated =
    calls >= 2 &&
    wires.every((w) => typeof w === 'string' && w && w === wires[0]);
  return { ...evidence, calls, valid: evidence.valid && repeated };
}
