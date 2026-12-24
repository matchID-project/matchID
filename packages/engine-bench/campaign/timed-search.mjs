export function timedSearchUrl(url, index, operation = '_search', engine, profile) {
  // ES 8.6.1 rejects request_cache on the _msearch URL. Every item must set
  // request_cache in its NDJSON header instead.
  const cache = operation === '_msearch' && (engine === 'es' || profile === 'reframe') ? '' : '?request_cache=false';
  return `${url.replace(/\/$/, '')}/${encodeURIComponent(index)}/${operation}${cache}`;
}

export async function postSearch(url, body, signal, ndjson = false) {
  const response = await fetch(url, {
    method: 'POST', body, signal, redirect: 'error',
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
  });
  return { status: response.status, text: await response.text() };
}

export function searchResult(response) {
  const { hits } = response ?? {};
  const total = hits?.total;
  if (response?.error || response?.timed_out === true ||
      (response?._shards != null && response._shards.failed !== 0) ||
      !Number.isSafeInteger(total?.value) || total.value < 0 || !['eq', 'gte'].includes(total.relation) ||
      !Array.isArray(hits?.hits) || hits.hits.some((hit) => typeof hit?._id !== 'string')) return null;
  return hits;
}

const hitCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export async function cacheSnapshot(url, index, engine, { settings = true, profile, lazyProved = false } = {}) {
  const origin = url.replace(/\/$/, '');
  const base = `${origin}/${encodeURIComponent(index)}`;
  if (engine === 'surch') {
    let hits = null;
    try {
      const response = await fetch(`${origin}/_prometheus_metrics`, {
        signal: AbortSignal.timeout(3000), redirect: 'error',
      });
      const metrics = response.ok ? await response.text() : '';
      const series = metrics.match(/^surch_search_cache_hit_total (\d+)$/m);
      // Counters are registered on first increment. A successful Prometheus
      // scrape without this series is zero on the pinned surch image.
      if (series) hits = hitCount(Number(series[1]));
      else if ((profile !== 'reframe' || lazyProved) && /^# TYPE /m.test(metrics)) hits = 0;
    } catch { /* Preserve an unavailable scrape. */ }
    return { query_cache_enabled: null, query_cache_hits: null, request_cache_hits: hits,
      source: 'process-wide surch_search_cache_hit_total (dedicated engine)' };
  }
  const get = async (path) => {
    try {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(3000), redirect: 'error' });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  const hits = await get('/_stats/query_cache,request_cache');
  const stats = hits?.indices?.[index]?.total;
  const entry = settings && engine === 'es' ? (await get('/_settings?flat_settings=true&include_defaults=true'))?.[index] : null;
  const queryCache = entry?.settings?.['index.queries.cache.enabled'] ?? entry?.defaults?.['index.queries.cache.enabled'];
  return {
    ...(profile === 'reframe' ? {request_cache_enabled: String(entry?.settings?.['index.requests.cache.enable']) !== 'false'} : {}),
    query_cache_enabled: queryCache === 'false' || queryCache === false ? false :
      queryCache === 'true' || queryCache === true ? true : null,
    query_cache_hits: hitCount(stats?.query_cache?.hit_count),
    request_cache_hits: hitCount(stats?.request_cache?.hit_count),
    source: 'index _stats',
  };
}

export function cacheEvidence(engine, before, after) {
  const delta = (key) => before?.[key] != null && after?.[key] != null &&
    after[key] >= before[key] ? after[key] - before[key] : null;
  const query_cache_hit_delta = delta('query_cache_hits');
  const request_cache_hit_delta = delta('request_cache_hits');
  const valid = before?.request_cache_enabled !== true && after?.request_cache_enabled !== true && (engine === 'es'
    ? before?.query_cache_enabled === false && query_cache_hit_delta === 0 && request_cache_hit_delta === 0
    : request_cache_hit_delta === 0);
  return { valid, before, after, query_cache_hit_delta, request_cache_hit_delta,
    request_cache_policy: 'request_cache=false in search URL and in each msearch item header' };
}

export function cacheReady(engine, before) {
  return before.request_cache_enabled !== true && before.request_cache_hits !== null &&
    (engine !== 'es' || (before.query_cache_enabled === false && before.query_cache_hits !== null));
}

// Reframe legs also require both ES policies to be read back as disabled on
// each side of the leg. A field that was not read is not a disabled cache.
export function uncachedLeg(engine, before, after) {
  if (!['es', 'surch'].includes(engine)) throw Error('unknown engine');
  const evidence = cacheEvidence(engine, before, after);
  const policy = engine !== 'es' || [before, after].every((x) =>
    x?.request_cache_enabled === false && x.query_cache_enabled === false);
  return { ...evidence, valid: evidence.valid && policy };
}

// The positive control enables the cache on purpose. It must move the counter
// and be refused by the same predicate, otherwise a zero delta proves nothing.
export function cacheDetected(engine, before, after) {
  return hitCount(after?.request_cache_hits) !== null &&
    after.request_cache_hits > (before?.request_cache_hits ?? 0) &&
    !uncachedLeg(engine, before, after).valid;
}

// `issue` sends one request and returns a volatile digest of its wire bytes.
// Different requests cannot hit a cache, so they cannot certify a bypass.
export async function repeatUncached(engine, snapshot, issue, calls = 2) {
  const before = await snapshot();
  const wires = [];
  for (let i = 0; i < calls; i++) wires.push(await issue(i));
  const evidence = uncachedLeg(engine, before, await snapshot());
  const repeated = calls >= 2 && wires.every((w) => typeof w === 'string' && w && w === wires[0]);
  return { ...evidence, calls, valid: evidence.valid && repeated };
}
