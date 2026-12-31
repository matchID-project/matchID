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

const clauseTypes = ['match', 'match_phrase', 'fuzzy', 'term', 'terms', 'prefix', 'range', 'geo_distance'];
const placeField = /^(?:COMMUNE|CODE_POSTAL|CODE_INSEE|DEPARTEMENT|PAYS|GEOPOINT)_(?:NAISSANCE|DECES)(?:_|$)/;
const clauseOptions = new Set(['_name', 'boost', 'distance', 'distance_type', 'validation_method', 'ignore_unmapped']);

export const classifySearchBody = (body: unknown, fullText = false) => {
  let fuzzy = false;
  let place = false;
  let name = false;
  let date = false;
  let matchAll = false;
  let id = false;
  let otherFilter = false;
  const visitField = (field: string) => {
    const fieldBase = field.split(/[.^]/, 1)[0];
    if (/^(?:NOM|PRENOM|PRENOMS|PRENOM_NOM|PRENOMS_NOM)$/.test(fieldBase)) name = true;
    else if (/^(?:DATE_NAISSANCE|DATE_DECES)(?:_NORM)?$/.test(fieldBase)) date = true;
    else if (placeField.test(fieldBase)) place = true;
    else if (fieldBase === 'UID') id = true;
    else otherFilter = true;
  };
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 32) return;
    if (Array.isArray(node)) {
      node.forEach(clause => visit(clause, depth + 1));
      return;
    }
    const query = node as Record<string, any>;
    matchAll ||= Boolean(query.match_all);
    id ||= Boolean(query.ids);
    if (typeof query.exists?.field === 'string') visitField(query.exists.field);
    if (query.multi_match) {
      fuzzy ||= Boolean(query.multi_match.fuzziness);
      const fields = query.multi_match.fields;
      if (Array.isArray(fields) && fields.length) {
        for (const field of fields) if (typeof field === 'string') visitField(field);
      } else {
        otherFilter = true;
      }
    }
    for (const type of clauseTypes) {
      const fields = query[type];
      if (!fields || typeof fields !== 'object') continue;
      fuzzy ||= type === 'fuzzy';
      for (const field of Object.keys(fields)) {
        if (clauseOptions.has(field)) continue;
        visitField(field);
        fuzzy ||= Boolean(fields[field]?.fuzziness);
      }
    }
    const bool = query.bool;
    if (bool) [bool.filter, bool.must, bool.must_not, bool.should].forEach(clause => visit(clause, depth + 1));
    visit(query.function_score?.query, depth + 1);
  };
  visit((body as {query?: unknown})?.query, 0);
  const base = otherFilter ? 'filtered' : name && date ? (place ? 'name_date_place' : 'name_date')
    : name && !place ? 'name_only' : 'filtered';
  const isFullText = !otherFilter && (fullText || (matchAll && !name && !date && !place));
  const queryShape: QueryShape = id && !otherFilter ? 'id_lookup' : isFullText
    ? `fulltext.${fuzzy ? 'fuzzy' : 'match_all'}` : `${base}.${fuzzy ? 'fuzzy' : 'exact'}`;
  return {queryShape, effective: {fuzzy, place}};
};

// Whether a copy of the search was sent to surch: copies off, search left out of the copied share, or copied.
export type CopyMode = 'copyOff' | 'notCopied' | 'copied';

export interface SearchAccessLog {
  queryShape: QueryShape;
  engine: typeof engineLabel;
  correlationId?: string;
  copy?: CopyMode;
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
  const {queryShape} = classifySearchBody(body, Boolean(input.fullText));
  return queryShape !== 'id_lookup' && hasExplicitSort && body.sort.length > 0 ? `${queryShape}.sorted` : queryShape;
};

export const hitCount = (response?: Pick<estypes.SearchResponse, '_shards' | 'hits'>): number | null | undefined => {
  const total = response?.hits?.total;
  // Preserve a known partial count across later scroll or aggregation responses.
  if (response?._shards?.failed > 0 || (typeof total === 'object' && total?.relation === 'gte')) return null;
  const value = typeof total === 'number' ? total : total?.value;
  return Number.isFinite(value) ? value : undefined;
};

export const recordEngineTime = (accessLog: SearchAccessLog | undefined, startedAt: number | undefined): number | undefined => {
  if (startedAt === undefined) return undefined;
  const elapsed = performance.now() - startedAt;
  if (accessLog) accessLog.engineTimeMs = (accessLog.engineTimeMs ?? 0) + elapsed;
  return elapsed;
};
