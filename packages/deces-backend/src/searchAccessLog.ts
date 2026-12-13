import { performance } from 'node:perf_hooks';
import type { Response } from 'express';
import type { RequestInput } from './models/requestInput';

// ID lookups, aggregations and bulk uploads have route-specific shapes. Searches
// use the first matching shape below. Structured searches default to fuzzy matching.
export type QueryShape =
  | 'id_lookup'
  | 'agg'
  | 'bulk_csv'
  | 'scroll_next_page'
  | 'sorted'
  | 'paginated'
  | 'fulltext'
  | 'exact'
  | 'name_date_place'
  | 'name_date'
  | 'name_only'
  | 'filtered';

const classifySearch = (input: RequestInput, hasSort: boolean): QueryShape => {
  if (input.scroll && input.scrollId) return 'scroll_next_page';
  if (hasSort) return 'sorted';
  if (input.page > 1) return 'paginated';
  if (input.fullText) return 'fulltext';
  const fuzzy = input.fuzzy?.value;
  if (fuzzy === false || fuzzy === 'false') return 'exact';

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

export interface SearchAccessLog {
  queryShape: QueryShape;
  engine: string;
  engineTimeMs?: number;
  hits?: number;
  page?: number;
  size?: number;
}

export const startSearchAccessLog = (
  response: Response | undefined, queryShape: QueryShape, page?: number, size?: number
): SearchAccessLog | undefined => {
  if (!response?.locals) return;
  const accessLog: SearchAccessLog = {
    queryShape,
    engine: process.env.SEARCH_ENGINE_LABEL || 'es',
    page: Number.isFinite(page) ? page : undefined,
    size: Number.isFinite(size) ? size : undefined
  };
  response.locals.searchAccessLog = accessLog;
  return accessLog;
};

export const startSearchRequestLog = (
  response: Response | undefined, input: RequestInput, hasSort: boolean, size = input.size
): SearchAccessLog | undefined => {
  const shape = classifySearch(input, hasSort);
  return shape === 'scroll_next_page'
    ? startSearchAccessLog(response, shape)
    : startSearchAccessLog(response, shape, input.page, size);
};

export const hitCount = (total?: number | { value: number }): number | undefined => {
  const value = typeof total === 'number' ? total : total?.value;
  return Number.isFinite(value) ? value : undefined;
};

export const recordEngineTime = (accessLog: SearchAccessLog | undefined, startedAt: number | undefined): void => {
  if (accessLog && startedAt !== undefined) {
    accessLog.engineTimeMs = (accessLog.engineTimeMs ?? 0) + (performance.now() - startedAt);
  }
};
