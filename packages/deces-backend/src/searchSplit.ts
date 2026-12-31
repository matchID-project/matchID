import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { estypes } from '@elastic/elasticsearch';
import type { BodyResponse, ScrolledResponse } from './models/body';
import { runRequest } from './runRequest';
import { hitCount, recordEngineTime, type SearchAccessLog } from './searchAccessLog';
import { copyStats, countServedBySurch, resetCopyState, type NotComparedReason } from './searchCopy';
import { createBreaker, errorReason, postSurch, SurchError } from './surchClient';
import { log, readSplitConfig, resetConfigWarning, type SplitConfig } from './surchConfig';

type Backend = 'es' | 'surch';
type SearchBody = BodyResponse | ScrolledResponse;

const index = 'deces';
const surchScrollPrefix = 'surch:';
const maxRememberedScrolls = 2000;
// Each replayed page costs one Elasticsearch call.
const maxReplayedPages = 100;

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
  byShape: {dateNaissance: 0, dateDeces: 0, noDate: 0},
});
let counters = newCounters();
const breaker = createBreaker('service');

const countShape = ({dateNaissance, dateDeces}: ReturnType<typeof inspectShape>) => {
  if (dateNaissance) counters.byShape.dateNaissance++;
  if (dateDeces) counters.byShape.dateDeces++;
  if (!dateNaissance && !dateDeces) counters.byShape.noDate++;
};

const rate = (part: number, total: number): number | null => total ? part / total : null;

export const splitStats = () => {
  const config = readSplitConfig();
  const {served, requests, errors, fallbacks} = counters;
  return {
    config: {percent: config.percent},
    served: {...served},
    surchShare: rate(served.surch, served.es + served.surch),
    fallbacks,
    ...breaker.stats(config),
    byShape: {...counters.byShape},
    requests: {...requests},
    errors: {...errors},
    errorRate: {es: rate(errors.es, requests.es), surch: rate(errors.surch, requests.surch)},
    copy: copyStats(),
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
  breaker.reset();
  rememberedScrolls.clear();
  resetConfigWarning();
  resetCopyState();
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
    const result = await postSurch(`${baseUrl}${path}`, JSON.stringify(payload), AbortSignal.timeout(timeoutMs));
    if (result?.timed_out || result?._shards?.failed > 0) throw new SurchError('partial_response');
    if (!Number.isFinite(result?.hits?.total?.value) || !Array.isArray(result.hits.hits) ||
        !result.hits.hits.every(isUsableHit)) throw new SurchError('invalid_response');
    return result;
  } catch (error) {
    counters.errors.surch++;
    throw error;
  }
};

const requestEs = async (
  body: SearchBody, scroll: string, accessLog?: SearchAccessLog, skipCopy?: NotComparedReason
): Promise<any> => {
  counters.requests.es++;
  const result = await runRequest(body, scroll, accessLog, skipCopy);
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
    breaker.record(config, probe, healthy);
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
  const admission = config.percent > 0 && isSurchAllowed(body) ? breaker.admit(config) : undefined;
  if (admission) {
    const startedAt = performance.now();
    try {
      const response = await withBreaker(config, admission.probe, () =>
        requestSurch(config.baseUrl, '/_search/scroll', {scroll_id: token.id, scroll}, config.timeoutMs), scrollIdErrors);
      recordEngineTime(accessLog, startedAt);
      recordSurchResult(accessLog, response);
      countServedBySurch(undefined);
      return labelScroll(response, token.pages + 1, body);
    } catch (error) {
      recordEngineTime(accessLog, startedAt);
      logFallback(accessLog, 'scroll', errorReason(error));
    }
  }
  // Elasticsearch cannot read a surch scroll id. Without the query it reports the scroll as failed.
  if (!body || token.pages > maxReplayedPages) return requestEs(request, scroll, accessLog);
  // These pages replay a scroll that surch started: their timing says nothing about a normal search.
  let result = await requestEs(body, scroll, accessLog, 'surchFailedFirst');
  for (let page = 0; page < token.pages && !result.error && result._scroll_id && result.hits.hits.length; page++) {
    result = await requestEs({scroll, scroll_id: result._scroll_id}, scroll, accessLog, 'surchFailedFirst');
  }
  return result;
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
  const admission = shape.surchAllowed && chooseBackend(body.query, config.percent) === 'surch'
    ? breaker.admit(config) : undefined;
  if (admission) {
    const startedAt = performance.now();
    try {
      const response = await withBreaker(config, admission.probe, () => searchSurch(config, body, scroll, config.timeoutMs));
      recordEngineTime(accessLog, startedAt);
      recordSurchResult(accessLog, response);
      countServedBySurch(body, accessLog);
      counters.served.surch++;
      return labelScroll(response, 1, body);
    } catch (error) {
      recordEngineTime(accessLog, startedAt);
      logFallback(accessLog, 'search', errorReason(error));
    }
  }
  const result = await requestEs(body, scroll, accessLog, admission ? 'surchFailedFirst' : undefined);
  counters.served.es++;
  return result;
};
