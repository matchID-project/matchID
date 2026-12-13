import { performance } from 'node:perf_hooks';
import type { Response } from 'express';
import type { RequestInput } from './models/requestInput';

// Search labels combine the base, matching mode and optional explicit sort.
export const QUERY_SHAPES = [
  'id_lookup',
  'agg',
  'bulk_csv',
  'scroll_next_page',
  'fulltext.fuzzy',
  'fulltext.fuzzy.sorted',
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

const classifySearch = (input: RequestInput, hasSort: boolean): QueryShape => {
  if (input.scroll && input.scrollId) return 'scroll_next_page';
  const suffix = hasSort ? '.sorted' : '';
  // The full-text builder ignores the fuzzy flag and uses AUTO fuzziness for
  // recognized names and dates, with a match_all fallback for other text.
  if (input.fullText) return `fulltext.fuzzy${suffix}`;

  const base = classifyStructuredBase(input);
  const fuzzy = input.fuzzy?.value;
  const match = fuzzy === false || fuzzy === 'false' ? 'exact' : 'fuzzy';
  return `${base}.${match}${suffix}`;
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
