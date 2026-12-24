import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { estypes } from '@elastic/elasticsearch';
import { getClient } from './elasticsearch';
import loggerStream from './logger';
import type { BodyResponse, ScrolledResponse } from './models/body';
import { runRequest } from './runRequest';
import { hitCount, recordEngineTime, type SearchAccessLog } from './searchAccessLog';

type Backend = 'es' | 'surch';
type SearchBody = BodyResponse | ScrolledResponse;

const index = 'deces';
const topK = 10;
const maxShadowInFlight = 10;
const maxTimeoutMs = 30_000;
const maxBreakerThreshold = 1000;
const maxBreakerMs = 600_000;
const surchScrollPrefix = 'surch:';
const maxRememberedScrolls = 2000;
// Each replayed page costs one Elasticsearch call.
const maxReplayedPages = 100;

const log = (json: Record<string, unknown>) => {
  loggerStream.write(JSON.stringify({
    backend: {
      'server-date': new Date(Date.now()).toISOString(),
      ...json
    }
  }));
};

export interface SplitConfig {
  baseUrl: string;
  percent: number;
  shadow: boolean;
  timeoutMs: number;
  shadowTimeoutMs: number;
  shadowLogIds: boolean;
  breaker: boolean;
  breakerThreshold: number;
  breakerWindowMs: number;
  breakerOpenMs: number;
}

const disabled: SplitConfig = {
  baseUrl: '', percent: 0, shadow: false, timeoutMs: 0, shadowTimeoutMs: 0, shadowLogIds: false,
  breaker: false, breakerThreshold: 0, breakerWindowMs: 0, breakerOpenMs: 0,
};
let lastWarning = '';

const isValidBaseUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
};

const parseInteger = (value: string, min: number, max: number): number | undefined => {
  const parsed = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  return parsed >= min && parsed <= max ? parsed : undefined;
};

// Any invalid setting disables the whole split, leaving Elasticsearch alone.
export const readSplitConfig = (): SplitConfig => {
  const read = (name: string, fallback = '') => process.env[name]?.trim() || fallback;
  const baseUrl = read('SURCH_BASE_URL').replace(/\/+$/, '');
  const percent = parseInteger(read('SURCH_TRAFFIC_PERCENT', '0'), 0, 100);
  const shadow = read('SURCH_SHADOW', '0');
  const timeoutMs = parseInteger(read('SURCH_TIMEOUT_MS', '2000'), 1, maxTimeoutMs);
  const shadowTimeoutMs = parseInteger(read('SURCH_SHADOW_TIMEOUT_MS', '2000'), 1, maxTimeoutMs);
  const shadowLogIds = read('SURCH_SHADOW_LOG_IDS', '0');
  const breakerFlag = read('SURCH_BREAKER', '1');
  const breakerThreshold = parseInteger(read('SURCH_BREAKER_THRESHOLD', '10'), 1, maxBreakerThreshold);
  const breakerWindowMs = parseInteger(read('SURCH_BREAKER_WINDOW_MS', '60000'), 1, maxBreakerMs);
  const breakerOpenMs = parseInteger(read('SURCH_BREAKER_OPEN_MS', '30000'), 1, maxBreakerMs);

  const invalid: string[] = [];
  if (percent === undefined) invalid.push('SURCH_TRAFFIC_PERCENT');
  if (!['0', '1'].includes(shadow)) invalid.push('SURCH_SHADOW');
  if (timeoutMs === undefined) invalid.push('SURCH_TIMEOUT_MS');
  if (shadowTimeoutMs === undefined) invalid.push('SURCH_SHADOW_TIMEOUT_MS');
  if (!['0', '1'].includes(shadowLogIds)) invalid.push('SURCH_SHADOW_LOG_IDS');
  if (!['0', '1'].includes(breakerFlag)) invalid.push('SURCH_BREAKER');
  if (breakerThreshold === undefined) invalid.push('SURCH_BREAKER_THRESHOLD');
  if (breakerWindowMs === undefined) invalid.push('SURCH_BREAKER_WINDOW_MS');
  if (breakerOpenMs === undefined) invalid.push('SURCH_BREAKER_OPEN_MS');
  if (baseUrl ? !isValidBaseUrl(baseUrl) : percent > 0 || shadow === '1') invalid.push('SURCH_BASE_URL');

  const warning = invalid.join(', ');
  if (warning && warning !== lastWarning) {
    // Name the settings only: a rejected URL can contain credentials.
    log({level: 'warning', code: 'SURCH_SPLIT_CONFIG_INVALID', msg: `Invalid ${warning}; using Elasticsearch only`});
  }
  lastWarning = warning;
  if (warning || !baseUrl) return disabled;
  return {
    baseUrl, percent, shadow: shadow === '1', timeoutMs, shadowTimeoutMs, shadowLogIds: shadowLogIds === '1',
    breaker: breakerFlag === '1', breakerThreshold, breakerWindowMs, breakerOpenMs,
  };
};

const normalizeText = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

// Pagination, page size and sorting are outside `query`, so they keep the same backend.
export const searchBucket = (query: unknown): number => {
  const text = JSON.stringify(query, (_key, value: unknown) => typeof value === 'string' ? normalizeText(value) : value);
  return createHash('sha256').update(text).digest().readUInt32BE(0) % 100;
};

// Buckets below the percentage use surch: raising it only moves queries from Elasticsearch to surch.
export const chooseBackend = (query: unknown, percent: number): Backend =>
  searchBucket(query) < percent ? 'surch' : 'es';

// surch can filter on dates, but takes seconds to sort on them. The API filters on DATE_NAISSANCE and
// DATE_DECES and sorts on their _NORM variants.
const dateFields = {dateNaissance: /^DATE_NAISSANCE/i, dateDeces: /^DATE_DECES/i};
// Any other request part stays on Elasticsearch, including `aggs` and `post_filter`: surch takes seconds to aggregate.
const knownBodyKeys = ['min_score', '_source', 'track_total_hits', 'query', 'sort', 'size', 'from'];
const knownLeafClauses = ['match', 'match_all', 'prefix', 'range', 'geo_distance'];
const dateLeafClauses = ['term', 'fuzzy', 'exists'];
const boolClauses = ['must', 'should', 'filter', 'must_not'];
const boolOptions = ['minimum_should_match', 'boost'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];

// Fields are named by object keys, or by `field` and `fields`. Other values can be user input.
const fieldNames = (node: unknown): string[] => {
  if (Array.isArray(node)) return node.flatMap(item => fieldNames(item));
  if (!isObject(node)) return [];
  return Object.entries(node).flatMap(([key, value]) => [
    key,
    ...(key === 'field' || key === 'fields' ? asList(value).filter(item => typeof item === 'string') : []),
    ...fieldNames(value),
  ]);
};

const isDateField = (name: unknown): boolean =>
  typeof name === 'string' && Object.values(dateFields).some(pattern => pattern.test(name));

const isDateClause = (type: string, value: Record<string, unknown>): boolean => {
  const fields = type === 'exists' && Object.keys(value).length === 1 ? [value.field] : Object.keys(value);
  return dateLeafClauses.includes(type) && fields.length > 0 && fields.every(isDateField);
};

const isKnownClause = (clause: unknown): boolean =>
  isObject(clause) && Object.keys(clause).length > 0 && Object.entries(clause).every(([type, value]) => {
    if (!isObject(value)) return false;
    if (type === 'function_score') return Object.keys(value).every(key => key === 'query') && isKnownClause(value.query);
    if (type === 'bool') return Object.entries(value).every(([key, nested]) => boolOptions.includes(key) ||
      (boolClauses.includes(key) && asList(nested).every(item => isKnownClause(item))));
    return knownLeafClauses.includes(type) || isDateClause(type, value);
  });

const isKnownSort = (sort: unknown): boolean => sort === undefined || asList(sort).every(item =>
  isObject(item) && Object.keys(item).every(key => key === '_score' || !key.startsWith('_')));

// `_source` lists the date fields in every request, so only `query` and `sort` are searched for them.
const inspectShape = (body: BodyResponse) => {
  const sortNames = asList(body.sort).flatMap(item => typeof item === 'string' ? [item] : fieldNames(item));
  const names = [...fieldNames(body.query), ...sortNames];
  const dateNaissance = names.some(name => dateFields.dateNaissance.test(name));
  const dateDeces = names.some(name => dateFields.dateDeces.test(name));
  const known = Object.keys(body).every(key => knownBodyKeys.includes(key)) &&
    isKnownClause(body.query) && isKnownSort(body.sort);
  return {dateNaissance, dateDeces, surchAllowed: known && !sortNames.some(isDateField)};
};

const isSurchAllowed = (body: BodyResponse | undefined): boolean => Boolean(body) && inspectShape(body).surchAllowed;

const newCounters = () => ({
  served: {es: 0, surch: 0},
  requests: {es: 0, surch: 0},
  errors: {es: 0, surch: 0},
  fallbacks: 0,
  breakerOpenings: 0,
  breakerRejections: 0,
  byShape: {dateNaissance: 0, dateDeces: 0, noDate: 0},
  shadow: {compared: 0, identical: 0, different: 0, failed: 0, skipped: 0},
});
let counters = newCounters();
let shadowInFlight = 0;

const countShape = ({dateNaissance, dateDeces}: ReturnType<typeof inspectShape>) => {
  if (dateNaissance) counters.byShape.dateNaissance++;
  if (dateDeces) counters.byShape.dateDeces++;
  if (!dateNaissance && !dateDeces) counters.byShape.noDate++;
};

interface Breaker {
  failures: number[];
  openUntil?: number;
  probing: boolean;
}

const newBreaker = (): Breaker => ({failures: [], probing: false});
let breaker = newBreaker();

const breakerState = (): 'closed' | 'open' | 'half-open' => {
  if (breaker.openUntil === undefined) return 'closed';
  return performance.now() < breaker.openUntil ? 'open' : 'half-open';
};

const openBreaker = (config: SplitConfig) => {
  breaker = {...newBreaker(), openUntil: performance.now() + config.breakerOpenMs};
  counters.breakerOpenings++;
  log({level: 'warning', code: 'SURCH_BREAKER_OPEN', msg: `surch is failing; using Elasticsearch for ${config.breakerOpenMs} ms`});
};

// Once the open period has elapsed, a single request probes surch; the others stay on Elasticsearch.
const admitToSurch = (config: SplitConfig): {probe: boolean} | undefined => {
  if (!config.breaker || breaker.openUntil === undefined) return {probe: false};
  if (breakerState() === 'open' || breaker.probing) {
    counters.breakerRejections++;
    return undefined;
  }
  breaker.probing = true;
  return {probe: true};
};

const recordOutcome = (config: SplitConfig, probe: boolean, healthy: boolean) => {
  if (!config.breaker) return;
  if (probe) {
    if (!healthy) return openBreaker(config);
    breaker = newBreaker();
    log({code: 'SURCH_BREAKER_CLOSED', msg: 'surch answers again'});
    return;
  }
  // Requests sent before the circuit opened can still finish: only the probe decides from then on.
  if (healthy || breaker.openUntil !== undefined) return;
  const now = performance.now();
  breaker.failures = [...breaker.failures.filter(at => now - at < config.breakerWindowMs), now];
  if (breaker.failures.length >= config.breakerThreshold) openBreaker(config);
};

const rate = (part: number, total: number): number | null => total ? part / total : null;

export const splitStats = () => {
  const {percent, shadow, breaker: breakerEnabled} = readSplitConfig();
  const {served, requests, errors, fallbacks, breakerOpenings, breakerRejections} = counters;
  return {
    config: {percent, shadow},
    served: {...served},
    surchShare: rate(served.surch, served.es + served.surch),
    fallbacks,
    breakerState: breakerEnabled ? breakerState() : 'disabled',
    breakerOpenings,
    breakerRejections,
    byShape: {...counters.byShape},
    requests: {...requests},
    errors: {...errors},
    errorRate: {es: rate(errors.es, requests.es), surch: rate(errors.surch, requests.surch)},
    shadow: {...counters.shadow, identicalRate: rate(counters.shadow.identical, counters.shadow.compared)},
  };
};

// Context of scrolls opened on surch, for clients that send only the scroll id on later pages.
const rememberedScrolls = new Map<string, BodyResponse>();

const rememberScroll = (id: string, body: BodyResponse | undefined) => {
  if (!body) return;
  rememberedScrolls.delete(id);
  rememberedScrolls.set(id, body);
  if (rememberedScrolls.size > maxRememberedScrolls) {
    rememberedScrolls.delete(rememberedScrolls.keys().next().value);
  }
};

export const resetSplitState = (): void => {
  counters = newCounters();
  breaker = newBreaker();
  rememberedScrolls.clear();
  lastWarning = '';
};

class SurchError extends Error {}

const errorReason = (error: unknown): string => {
  if (error instanceof SurchError) return error.message;
  const name = (error as Error)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return name === 'SyntaxError' ? 'invalid_response' : 'request_failed';
};

const optionalText = (value: unknown) => value == null || typeof value === 'string';

// Reject anything buildResult cannot render, so that it falls back instead of failing the request.
const isUsableHit = (hit: any): boolean =>
  typeof hit?._source?.UID === 'string' && optionalText(hit._source.PRENOMS) && optionalText(hit._source.NOM);

const requestSurch = async (
  baseUrl: string, path: string, payload: unknown, timeoutMs: number
): Promise<estypes.SearchResponse> => {
  counters.requests.surch++;
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      void response.body?.cancel().catch((): void => undefined);
      throw new SurchError(`http_${response.status}`);
    }
    const result: any = await response.json();
    if (result?.timed_out || result?._shards?.failed > 0) throw new SurchError('partial_response');
    if (!Number.isFinite(result?.hits?.total?.value) || !Array.isArray(result.hits.hits) ||
        !result.hits.hits.every(isUsableHit)) throw new SurchError('invalid_response');
    return result;
  } catch (error) {
    counters.errors.surch++;
    throw error;
  }
};

const requestEs = async (body: SearchBody, scroll: string, accessLog?: SearchAccessLog): Promise<any> => {
  counters.requests.es++;
  const result = await runRequest(body, scroll, accessLog);
  if (result.error) counters.errors.es++;
  return result;
};

const searchSurch = (config: SplitConfig, body: BodyResponse, scroll: string, timeoutMs: number) =>
  requestSurch(config.baseUrl, `/${index}/_search${scroll ? `?scroll=${encodeURIComponent(scroll)}` : ''}`, body, timeoutMs);

// An expired or forged scroll id says nothing about the health of surch.
const scrollIdErrors = ['http_400', 'http_404'];

const withBreaker = async (
  config: SplitConfig, probe: boolean, send: () => Promise<estypes.SearchResponse>, ignoredErrors: string[] = []
): Promise<estypes.SearchResponse> => {
  let healthy = false;
  try {
    const response = await send();
    healthy = true;
    return response;
  } catch (error) {
    healthy = ignoredErrors.includes(errorReason(error));
    throw error;
  } finally {
    recordOutcome(config, probe, healthy);
  }
};

const recordSurchResult = (accessLog: SearchAccessLog | undefined, result: estypes.SearchResponse) => {
  if (!accessLog) return;
  accessLog.engine = 'surch';
  accessLog.hits = hitCount(result);
};

// Label the scroll id with its backend and the number of pages already returned.
const labelScroll = (result: estypes.SearchResponse, pages: number, body: BodyResponse | undefined) => {
  if (!result._scroll_id) return result;
  rememberScroll(result._scroll_id, body);
  return {...result, _scroll_id: `${surchScrollPrefix}${pages}:${result._scroll_id}`};
};

const parseSurchScroll = (scrollId: string | undefined) => {
  const match = /^surch:(\d{1,6}):(.+)$/s.exec(scrollId ?? '');
  return match ? {pages: Number(match[1]), id: match[2]} : undefined;
};

const logFallback = (accessLog: SearchAccessLog | undefined, operation: string, reason: string) => {
  counters.fallbacks++;
  log({
    code: 'SURCH_FALLBACK',
    msg: `surch request failed during ${operation}; using Elasticsearch`,
    reason,
    'correlation-id': accessLog?.correlationId,
  });
};

const continueSurchScroll = async (
  config: SplitConfig, token: {pages: number; id: string}, request: SearchBody, scroll: string,
  accessLog?: SearchAccessLog, firstPage?: () => SearchBody
): Promise<any> => {
  const body = rememberedScrolls.get(token.id) ?? firstPage?.() as BodyResponse | undefined;
  // Without its query, a scroll cannot be shown to be safe for surch.
  const admission = config.percent > 0 && isSurchAllowed(body) ? admitToSurch(config) : undefined;
  if (admission) {
    const startedAt = performance.now();
    try {
      const response = await withBreaker(config, admission.probe, () =>
        requestSurch(config.baseUrl, '/_search/scroll', {scroll_id: token.id, scroll}, config.timeoutMs), scrollIdErrors);
      recordEngineTime(accessLog, startedAt);
      recordSurchResult(accessLog, response);
      return labelScroll(response, token.pages + 1, body);
    } catch (error) {
      recordEngineTime(accessLog, startedAt);
      logFallback(accessLog, 'scroll', errorReason(error));
    }
  }
  // Elasticsearch cannot read a surch scroll id. Without the query it reports the scroll as failed.
  if (!body || token.pages > maxReplayedPages) return requestEs(request, scroll, accessLog);
  let result = await requestEs(body, scroll, accessLog);
  for (let page = 0; page < token.pages && !result.error && result._scroll_id && result.hits.hits.length; page++) {
    result = await requestEs({scroll, scroll_id: result._scroll_id}, scroll, accessLog);
  }
  return result;
};

interface Observation {
  ids?: string[];
  total?: number | null;
  latencyMs: number;
  error?: string;
}

const observe = (result: any, startedAt: number): Observation => ({
  ids: result.hits.hits.slice(0, topK).map((hit: any) => hit._source?.UID ?? hit._id),
  total: hitCount(result),
  latencyMs: performance.now() - startedAt,
});

const observeFailure = (error: string, startedAt: number): Observation =>
  ({error, latencyMs: performance.now() - startedAt});

const queryForShadow = async (backend: Backend, config: SplitConfig, body: BodyResponse): Promise<Observation> => {
  const startedAt = performance.now();
  try {
    if (backend === 'surch') return observe(await searchSurch(config, body, '', config.shadowTimeoutMs), startedAt);
    counters.requests.es++;
    try {
      const result = await getClient().search({index, body: body as any}, {
        requestTimeout: config.shadowTimeoutMs, maxRetries: 0, signal: AbortSignal.timeout(config.shadowTimeoutMs),
      });
      return observe(result, startedAt);
    } catch (error) {
      counters.errors.es++;
      throw error;
    }
  } catch (error) {
    return observeFailure(errorReason(error), startedAt);
  }
};

// Person ids are logged only on request, for a short diagnostic series.
const logged = ({ids, total, latencyMs, error}: Observation, logIds: boolean) =>
  ({ids: logIds ? ids : undefined, total, 'latency-ms': Math.round(latencyMs * 10) / 10, error});

const compare = async (
  config: SplitConfig, body: BodyResponse, servedBy: Backend, observed: Partial<Record<Backend, Observation>>,
  correlationId: string
): Promise<void> => {
  if (!isSurchAllowed(body) || shadowInFlight >= maxShadowInFlight) {
    counters.shadow.skipped++;
    return;
  }
  shadowInFlight++;
  try {
    const es = observed.es ?? await queryForShadow('es', config, body);
    const surch = observed.surch ?? await queryForShadow('surch', config, body);
    let identical: boolean | null = null;
    if (es.error || surch.error) {
      counters.shadow.failed++;
    } else {
      identical = JSON.stringify(es.ids) === JSON.stringify(surch.ids);
      counters.shadow.compared++;
      counters.shadow[identical ? 'identical' : 'different']++;
    }
    log({
      code: 'SEARCH_SHADOW_COMPARED',
      'correlation-id': correlationId,
      'served-by': servedBy,
      identical,
      es: logged(es, config.shadowLogIds),
      surch: logged(surch, config.shadowLogIds),
    });
  } catch {
    counters.shadow.failed++;
  } finally {
    shadowInFlight--;
  }
};

/**
 * Run a /search request on Elasticsearch or surch.
 * `firstPage` rebuilds the initial query when a surch scroll has to restart on Elasticsearch.
 */
export const runSearchRequest = async (
  body: SearchBody, scroll: string, accessLog?: SearchAccessLog, firstPage?: () => SearchBody
): Promise<any> => {
  const config = readSplitConfig();
  const token = parseSurchScroll(body.scroll_id);
  if (token) return continueSurchScroll(config, token, body, scroll, accessLog, firstPage);
  if (!('query' in body)) return runRequest(body, scroll, accessLog);
  const shape = inspectShape(body);
  countShape(shape);
  if (!config.baseUrl || body.scroll_id) return runRequest(body, scroll, accessLog);

  const correlationId = randomUUID();
  if (accessLog) accessLog.correlationId = correlationId;
  const observed: Partial<Record<Backend, Observation>> = {};
  let servedBy = shape.surchAllowed ? chooseBackend(body.query, config.percent) : 'es';
  let result: any;
  const admission = servedBy === 'surch' ? admitToSurch(config) : undefined;
  const rejected = servedBy === 'surch' && !admission;
  if (rejected) servedBy = 'es';

  if (admission) {
    const startedAt = performance.now();
    try {
      const response = await withBreaker(config, admission.probe, () => searchSurch(config, body, scroll, config.timeoutMs));
      recordEngineTime(accessLog, startedAt);
      recordSurchResult(accessLog, response);
      observed.surch = observe(response, startedAt);
      result = labelScroll(response, 1, body);
    } catch (error) {
      const reason = errorReason(error);
      recordEngineTime(accessLog, startedAt);
      observed.surch = observeFailure(reason, startedAt);
      logFallback(accessLog, 'search', reason);
      servedBy = 'es';
    }
  }
  if (servedBy === 'es') {
    const startedAt = performance.now();
    result = await requestEs(body, scroll, accessLog);
    observed.es = result.error ? observeFailure('request_failed', startedAt) : observe(result, startedAt);
  }
  counters.served[servedBy]++;
  // Comparing a query refused by the open circuit would send it to surch anyway.
  if (config.shadow && rejected) counters.shadow.skipped++;
  // Deliberately not awaited: the comparison starts once the user response is ready.
  else if (config.shadow) setImmediate(() => void compare(config, body, servedBy, observed, correlationId));
  return result;
};
