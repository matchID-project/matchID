import { performance } from 'node:perf_hooks';
import type { estypes } from '@elastic/elasticsearch';
import type { Response } from 'express';
import type { BodyResponse, ScrolledResponse } from './models/body';
import type { RequestInput } from './models/requestInput';

const ENGINE_LABELS = ['es', 'surch'] as const;
const configuredEngine = process.env.SEARCH_ENGINE_LABEL ?? 'es';
export const engineLabel = ENGINE_LABELS.find(label => label === configuredEngine) ?? 'unknown';

// Search labels combine the base, matching mode and optional explicit sort.
export const QUERY_SHAPES = [
  'id_lookup',
  'agg',
  'bulk_csv',
  'scroll_next_page',
  'fulltext.fuzzy',
  'fulltext.fuzzy.sorted',
  'fulltext.match_all',
  'fulltext.match_all.sorted',
  'name_date_place.fuzzy',
  'name_date_place.fuzzy.sorted',
  'name_date_place.exact',
  'name_date_place.exact.sorted',
  'name_date.fuzzy',
  'name_date.fuzzy.sorted',
  'name_date.exact',
  'name_date.exact.sorted',
  'name_only.fuzzy',
  'name_only.fuzzy.sorted',
  'name_only.exact',
  'name_only.exact.sorted',
  'filtered.fuzzy',
  'filtered.fuzzy.sorted',
  'filtered.exact',
  'filtered.exact.sorted',
] as const;

export type QueryShape = typeof QUERY_SHAPES[number];

const classifyStructuredBase = (input: RequestInput) => {
  // RequestInput maps lastSeenAliveDate to a deathDate filter.
  const hasDate = Boolean(input.birthDate || input.deathDate);
  const hasPlace = Boolean(
    input.birthCity || input.birthPostalCode || input.birthLocationCode || input.birthDepartment ||
    input.birthCountry || input.birthGeoPoint || input.deathCity || input.deathPostalCode ||
    input.deathLocationCode || input.deathDepartment || input.deathCountry || input.deathGeoPoint
  );
  if (input.name && hasDate) return hasPlace ? 'name_date_place' : 'name_date';
  if (input.name && !hasPlace && !input.sex && !input.deathAge && !input.source) return 'name_only';
  return 'filtered';
};

const hasFuzzyClause = (query: estypes.QueryDslQueryContainer | estypes.QueryDslQueryContainer[]): boolean => {
  if (!query) return false;
  if (Array.isArray(query)) return query.some(hasFuzzyClause);
  if (query.match) {
    return Object.values(query.match).some(match => typeof match === 'object' && Boolean(match?.fuzziness));
  }
  if (query.bool) return hasFuzzyClause(query.bool.must) || hasFuzzyClause(query.bool.should);
  const functionScore = query.function_score;
  return functionScore && !Array.isArray(functionScore) ? hasFuzzyClause(functionScore.query) : false;
};

export interface SearchAccessLog {
  queryShape: QueryShape;
  engine: typeof engineLabel;
  engineTimeMs?: number;
  hits?: number | null;
  page?: number;
  size?: number;
}

export const startSearchAccessLog = (
  response: Response | undefined, queryShape: QueryShape, page?: number, size?: number
): SearchAccessLog | undefined => {
  if (!response?.locals) return;
  const accessLog: SearchAccessLog = {
    queryShape,
    engine: engineLabel,
    page: Number.isFinite(page) ? page : undefined,
    size: Number.isFinite(size) ? size : undefined
  };
  response.locals.searchAccessLog = accessLog;
  return accessLog;
};

export const startSearchRequestLog = (
  response: Response | undefined, input: RequestInput, body: BodyResponse | ScrolledResponse, hasExplicitSort: boolean
): SearchAccessLog | undefined => {
  if (!response?.locals) return;
  if (!('query' in body)) return startSearchAccessLog(response, 'scroll_next_page');
  return startSearchAccessLog(response, classifySearchQuery(input, body, hasExplicitSort), input.page, body.size);
};

export const classifySearchQuery = (
  input: RequestInput, body: BodyResponse, hasExplicitSort = false
): QueryShape => {
  const suffix = hasExplicitSort && body.sort.length > 0 ? '.sorted' : '';
  const fuzzy = hasFuzzyClause(body.query);
  return input.fullText
    ? `fulltext.${fuzzy ? 'fuzzy' : 'match_all'}${suffix}`
    : `${classifyStructuredBase(input)}.${fuzzy ? 'fuzzy' : 'exact'}${suffix}`;
};

export const hitCount = (response?: Pick<estypes.SearchResponse, '_shards' | 'hits'>): number | null | undefined => {
  const total = response?.hits?.total;
  // Preserve a known partial count across later scroll or aggregation responses.
  if (response?._shards?.failed > 0 || (typeof total === 'object' && total?.relation === 'gte')) return null;
  const value = typeof total === 'number' ? total : total?.value;
  return Number.isFinite(value) ? value : undefined;
};

export const recordEngineTime = (accessLog: SearchAccessLog | undefined, startedAt: number | undefined): void => {
  if (accessLog && startedAt !== undefined) {
    accessLog.engineTimeMs = (accessLog.engineTimeMs ?? 0) + (performance.now() - startedAt);
  }
};
