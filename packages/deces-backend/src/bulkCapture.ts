import type { estypes } from '@elastic/elasticsearch';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { BulkCaptureStorage, maxCaptureBytes } from './bulkCaptureStorage';
import { fuzzyTransform } from './masks';
import { bulkSearchFields } from './models/requestInput';
import { engineLabel, type QueryShape } from './searchAccessLog';

export interface BulkCaptureOptions {
  estimatedLineBreaks?: number;
  mappedFields?: string[];
  unmappedColumns?: number;
  chunkSize?: number;
  requestedChunkSize?: number | string;
  candidateNumber?: number | string;
  pruneScore?: number;
  dateFormatA?: string;
  block?: unknown;
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const numericOption = (value: unknown): number | undefined => {
  if (typeof value === 'string' && value.length <= 32 && value.trim() !== '') return finiteNumber(Number(value));
  return finiteNumber(value);
};

const countOption = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const blockingFields = ['name', ...bulkSearchFields.filter(field =>
  !['q', 'firstName', 'lastName', 'legalName', 'lastSeenAliveDate', 'size', 'fuzzy', 'block'].includes(field)
)];

const captureMinimumMatch = (value: unknown): number | string | undefined => {
  if (value === undefined) return undefined;
  const threshold = typeof value === 'string' && value.length <= 5 && /^-?\d{1,3}%?$/.test(value)
    ? Number(value.replace('%', '')) : value;
  if (typeof threshold !== 'number' || !Number.isInteger(threshold) || Math.abs(threshold) > 100) return 'custom';
  return typeof value === 'string' && value.endsWith('%') ? `${threshold}%` : threshold;
};

export const captureBlock = (value: unknown) => {
  if (!value || typeof value !== 'object') return undefined;
  const {scope, minimum_match, should} = value as Record<string, unknown>;
  const boundedScope = (Array.isArray(scope) || typeof scope === 'string') && scope.length <= 256 ? scope : undefined;
  return {
    scope: boundedScope && blockingFields.filter(field => boundedScope.includes(field)),
    minimum_match: captureMinimumMatch(minimum_match),
    should: Boolean(should),
  };
};

const captureDateFormat = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined;
  // Date formats are supplied by users. Accept only date tokens and separators.
  return value.length <= 12 && /^(?:yyyy|YYYY|MM|mm|dd|DD)(?:[/ .-]?(?:yyyy|YYYY|MM|mm|dd|DD)){0,2}$/.test(value) ? value : 'custom';
};

const captureOptions = (options: BulkCaptureOptions) => ({
  estimatedLineBreaks: countOption(options.estimatedLineBreaks),
  mappedFields: Array.isArray(options.mappedFields)
    ? bulkSearchFields.filter(field => options.mappedFields.includes(field)) : undefined,
  unmappedColumns: countOption(options.unmappedColumns),
  chunkSize: finiteNumber(options.chunkSize),
  requestedChunkSize: numericOption(options.requestedChunkSize),
  candidateNumber: numericOption(options.candidateNumber),
  pruneScore: finiteNumber(options.pruneScore),
  dateFormatA: captureDateFormat(options.dateFormatA),
  block: captureBlock(options.block),
});

const captureSize = (value: unknown): string => {
  const size = numericOption(value);
  if (size === undefined || !Number.isInteger(size) || size < 0) return 'invalid';
  if (size === 0) return '0';
  if (size <= 20) return '1-20';
  if (size <= 100) return '21-100';
  return '101+';
};

export interface BulkCaptureMetadata {
  job: BulkCaptureOptions;
  rows: {fuzzy?: string | boolean; size?: number | string; block?: unknown}[];
}

const boundedInteger = (value: string | undefined, fallback: number, max: number, min = 1): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
};

const directory = process.env.BACKEND_BULK_CAPTURE_DIR;
const ratio = Number(process.env.BACKEND_BULK_CAPTURE_RATIO);
export const bulkCaptureEnabled = Boolean(directory && isAbsolute(directory) && ratio > 0 && ratio <= 1);
const maxBytes = Math.min(maxCaptureBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_MAX_BYTES, maxCaptureBytes, Number.MAX_SAFE_INTEGER, 512));
const segmentBytes = Math.min(maxBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_SEGMENT_BYTES, 1024 * 1024, 64 * 1024 * 1024, 512));
const envelopeBytes = Math.min(segmentBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_ENVELOPE_BYTES, 128 * 1024, 256 * 1024));
const ttlSeconds = boundedInteger(process.env.BACKEND_BULK_CAPTURE_TTL_S, 7 * 24 * 60 * 60, 2_147_483_647);
const storage = bulkCaptureEnabled ? new BulkCaptureStorage(directory, maxBytes, segmentBytes, ttlSeconds * 1000) : undefined;
const statsIntervalMs = 30_000;
const series = storage && randomUUID();
const counters = {
  eligible: 0, sampled: 0, busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0,
  writesOk: 0, writeErrors: 0,
};
let busy = false;
let statsDirty = false;
let statsDue = false;

export const selectBulkCapture = (): boolean => ratio === 1 || Math.random() < ratio;

export const sampleBulkCapture = (selected?: boolean): boolean => {
  if (!storage) return false;
  counters.eligible++;
  statsDirty = true;
  if (!(selected ?? selectBulkCapture())) return false;
  counters.sampled++;
  if (busy) {
    counters.busySkips++;
    return false;
  }
  busy = true;
  return true;
};

export const recordBulkEngineFailure = (sampled: boolean): void => {
  if (!storage) return;
  counters.engineFailures++;
  statsDirty = true;
  if (sampled) releaseCapture();
};

const releaseCapture = (): void => {
  busy = false;
  if (statsDue) void writeStats();
};

const writeStats = async (): Promise<void> => {
  statsDue = true;
  if (busy) return;
  statsDue = false;
  busy = true;
  try {
    if (statsDirty) {
      const line = JSON.stringify({v: 2, type: 'stats', at: new Date().toISOString(), series, ...counters}) + '\n';
      statsDirty = false;
      try {
        await storage.append(line, Buffer.byteLength(line));
      } catch {
        counters.writeErrors++;
        statsDirty = true;
      }
    }
    await storage.seal();
  } catch {
    counters.writeErrors++;
    statsDirty = true;
  } finally {
    releaseCapture();
  }
};

if (storage) setInterval(() => { void writeStats(); }, statsIntervalMs).unref();

const clauseTypes = ['match', 'match_phrase', 'fuzzy', 'term', 'terms', 'prefix', 'range', 'geo_distance'];
const placeField = /^(?:COMMUNE|CODE_POSTAL|CODE_INSEE|DEPARTEMENT|PAYS|GEOPOINT)_(?:NAISSANCE|DECES)(?:_|$)/;
const clauseOptions = new Set(['_name', 'boost', 'distance', 'distance_type', 'validation_method', 'ignore_unmapped']);

const effectiveShape = (body: unknown) => {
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
  const queryShape: QueryShape = id ? 'id_lookup' : matchAll && !name && !date && !place && !otherFilter
    ? 'fulltext.match_all' : `${base}.${fuzzy ? 'fuzzy' : 'exact'}`;
  return {queryShape, effective: {fuzzy, place}};
};

const parseQuery = (part: string): unknown => {
  try {
    return JSON.parse(part);
  } catch {
    return undefined;
  }
};

// Count the UTF-8 bytes that JSON escaping adds before making a copy of the body.
const encodedBodyBytes = (body: string): number => {
  if (body.length > envelopeBytes) return Infinity;
  let bytes = Buffer.byteLength(body) + 2;
  for (let i = 0; i < body.length && bytes <= envelopeBytes; i++) {
    const code = body.charCodeAt(i);
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
      bytes++;
    } else if (code < 32) {
      bytes += 5;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      const next = body.charCodeAt(i + 1);
      if (code < 0xdc00 && next >= 0xdc00 && next <= 0xdfff) i++;
      else bytes += 3;
    }
  }
  return bytes;
};

export const queueBulkCapture = (
  body: string | undefined,
  response: estypes.MsearchResponse,
  metadata: (() => BulkCaptureMetadata) | undefined,
  at: number,
  engineMs: number,
): void => {
  if (body === undefined) {
    counters.representationFailures++;
    statsDirty = true;
    releaseCapture();
    return;
  }
  const write = async () => {
    try {
      const bodyBytes = encodedBodyBytes(body);
      if (bodyBytes >= envelopeBytes) {
        counters.oversizeDrops++;
        return;
      }
      const parts = body.trimEnd().split('\n');
      const items = Math.floor(parts.length / 2);
      if (items > 256) {
        counters.oversizeDrops++;
        return;
      }
      const requested = metadata?.();
      const fields = JSON.stringify({
        v: 2, type: 'capture', at: new Date(at).toISOString(), items, engine: engineLabel, engineMs,
        results: Array.from({length: items}, (_, index) => {
          const item = response.responses[index];
          const hits = item && 'hits' in item ? item.hits : undefined;
          const total = hits?.total;
          const relation = typeof total === 'object' ? total?.relation : undefined;
          const row = requested?.rows[index];
          return {
            ...effectiveShape(parseQuery(parts[2 * index + 1])),
            requestedOptions: row && {
              fuzzy: row.fuzzy === undefined ? true : Boolean(fuzzyTransform(row.fuzzy)),
              size: captureSize(row.size ?? 20),
              block: captureBlock(row.block),
            },
            took: item && 'took' in item ? finiteNumber(item.took) ?? null : null,
            hits: {
              total: {
                value: countOption(typeof total === 'number' ? total : total?.value) ?? null,
                relation: relation === 'eq' || relation === 'gte' ? relation : null,
              },
              returned: Array.isArray(hits?.hits) ? hits.hits.length : null,
            },
            timed_out: item && 'timed_out' in item && typeof item.timed_out === 'boolean' ? item.timed_out : null,
            _shards: {failed: item && '_shards' in item ? countOption(item._shards?.failed) ?? null : null},
            status: finiteNumber(item?.status) ?? null,
          };
        }),
        requestedOptions: requested && captureOptions(requested.job),
      });
      const bytes = Buffer.byteLength(fields) + bodyBytes + 9; // ,"body": and final newline
      if (bytes > envelopeBytes) {
        counters.oversizeDrops++;
        return;
      }
      const line = fields.slice(0, -1) + ',"body":' + JSON.stringify(body) + '}\n';
      await storage.append(line, bytes);
      counters.writesOk++;
    } catch {
      counters.writeErrors++;
    } finally {
      statsDirty = true;
      releaseCapture();
    }
  };
  setImmediate(() => { void write(); }).unref();
};
