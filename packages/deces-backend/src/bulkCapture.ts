import type { estypes } from '@elastic/elasticsearch';
import loggerStream from './logger';
import type { BodyResponse } from './models/body';
import { bulkSearchFields, type RequestInput } from './models/requestInput';
import { getRedisClient } from './redisClient';
import { classifySearchQuery, engineLabel } from './searchAccessLog';

const BULK_CAPTURE_KEY = 'matchid:bulk-msearch:capture:v1';

const boundedInteger = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : fallback;
};

const configuredRatio = Number(process.env.BACKEND_BULK_CAPTURE_RATIO);
export const bulkCaptureEnabled = configuredRatio > 0 && configuredRatio <= 1;
const maxBytes = boundedInteger(process.env.BACKEND_BULK_CAPTURE_MAX_BYTES, 32 * 1024 * 1024);
const maxEntries = boundedInteger(process.env.BACKEND_BULK_CAPTURE_MAX_ENTRIES, 1_024);
const ttlSeconds = boundedInteger(process.env.BACKEND_BULK_CAPTURE_TTL_S, 7 * 24 * 60 * 60);

// Keep the byte total in the newest entry so appends read only that entry and
// the entries being evicted. The fixed-width field counts its own bytes too.
const appendScript = `
local key = KEYS[1]
local record = ARGV[1]
local maxBytes, maxEntries, ttl = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local prefix = '{"listBytes":"'
local recordBytes = #prefix + 10 + 2 + #record - 1
if recordBytes > maxBytes then return 0 end

local newest = redis.call('LINDEX', key, -1)
local bytes = 0
if newest then
  bytes = tonumber(string.match(newest, '^{"listBytes":"(%d+)"'))
  if not bytes or bytes < #newest then return redis.error_reply('ERR invalid bulk capture list') end
end
local count = redis.call('LLEN', key)
local expiry = redis.call('PEXPIRETIME', key)
while count >= maxEntries or bytes + recordBytes > maxBytes do
  local oldest = redis.call('LPOP', key)
  bytes = bytes - #oldest
  count = count - 1
end

redis.call('RPUSH', key, prefix .. string.format('%010d', bytes + recordBytes) .. '",' .. string.sub(record, 2))
if expiry < 0 then
  redis.call('EXPIRE', key, ttl)
elseif count == 0 then
  redis.call('PEXPIREAT', key, expiry)
end
return 1
`;

export interface BulkCaptureOptions {
  totalRows?: number;
  mappedFields?: string[];
  unmappedColumns?: number;
  chunkSize?: number;
  requestedChunkSize?: number | string;
  candidateNumber?: number | string;
  pruneScore?: number;
  dateFormatA?: string;
  block?: unknown;
}

type BulkCaptureRequest = {
  searches?: estypes.MsearchRequestItem[];
  body?: estypes.MsearchRequestItem[] | string;
};

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const numericOption = (value: unknown): number | undefined => {
  if (typeof value === 'string' && value.trim() !== '') return finiteNumber(Number(value));
  return finiteNumber(value);
};

const countOption = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const blockingFields = ['name', ...bulkSearchFields.filter(field =>
  !['q', 'firstName', 'lastName', 'legalName', 'lastSeenAliveDate', 'size', 'fuzzy', 'block'].includes(field)
)];

const captureMinimumMatch = (value: unknown): number | string | undefined => {
  if (value === undefined) return undefined;
  const threshold = typeof value === 'string' && /^-?\d{1,3}%?$/.test(value)
    ? Number(value.replace('%', '')) : value;
  if (typeof threshold !== 'number' || !Number.isInteger(threshold) || Math.abs(threshold) > 100) return 'custom';
  return typeof value === 'string' && value.endsWith('%') ? `${threshold}%` : threshold;
};

export const captureBlock = (value: unknown) => {
  if (!value || typeof value !== 'object') return undefined;
  const {scope, minimum_match, should} = value as Record<string, unknown>;
  return {
    scope: blockingFields.filter(field => (Array.isArray(scope) || typeof scope === 'string') && scope.includes(field)),
    minimum_match: captureMinimumMatch(minimum_match),
    should: Boolean(should),
  };
};

const captureDateFormat = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined;
  // Date formats are supplied by users. Accept only date tokens and separators.
  return /^(?:yyyy|YYYY|MM|mm|dd|DD)(?:[/ .-]?(?:yyyy|YYYY|MM|mm|dd|DD)){0,2}$/.test(value) ? value : 'custom';
};

const captureOptions = (options: BulkCaptureOptions) => ({
  totalRows: countOption(options.totalRows),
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

// Raw NDJSON callers have no RequestInput. Use only known clause names in the label.
const queryClauses = [
  'bool', 'function_score', 'geo_distance', 'match', 'match_all', 'match_none', 'prefix', 'range', 'term', 'terms',
] as const;

const classifyRawQuery = (body: unknown): string => {
  const clauses = new Set<string>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === 'object') {
      const query = node as Record<string, unknown>;
      queryClauses.forEach(clause => { if (Object.prototype.hasOwnProperty.call(query, clause)) clauses.add(clause); });
      const bool = query.bool as Record<string, unknown> | undefined;
      if (bool) [bool.filter, bool.must, bool.must_not, bool.should].forEach(visit);
      const score = query.function_score as {query?: unknown} | undefined;
      if (score) visit(score.query);
    }
  };
  visit((body as {query?: unknown})?.query);
  return queryClauses.filter(clause => clauses.has(clause)).join('.') || 'unknown';
};

const parseQuery = (part: string | estypes.MsearchRequestItem): unknown => {
  if (typeof part !== 'string') return part;
  try {
    return JSON.parse(part);
  } catch {
    return undefined;
  }
};

let pending = false;

export const shouldCaptureBulk = (): boolean =>
  bulkCaptureEnabled && !pending && (configuredRatio === 1 || Math.random() < configuredRatio);

export const queueBulkCapture = (
  request: BulkCaptureRequest,
  response: estypes.MsearchResponse,
  options: BulkCaptureOptions,
  at: number,
  engineMs: number,
  inputs?: RequestInput[],
): void => {
  if (pending) return;
  pending = true;
  const write = async () => {
    try {
      const body = request.searches ?? request.body;
      if (body === undefined) return;
      const parts = typeof body === 'string' ? body.trimEnd().split('\n') : body;
      const items = Math.floor(parts.length / 2);
      const record = JSON.stringify({
        v: 1,
        at: new Date(at).toISOString(),
        items,
        engine: engineLabel,
        engineMs,
        results: Array.from({length: items}, (_, index) => {
          const item = response.responses[index];
          const total = item && 'hits' in item ? item.hits?.total : undefined;
          const input = inputs?.[index];
          const query = parseQuery(parts[2 * index + 1]);
          return {
            queryShape: input ? classifySearchQuery(input, query as BodyResponse) : classifyRawQuery(query),
            options: input && {
              fuzzy: input.fuzzy ? Boolean(input.fuzzy.mask.transform(input.fuzzy.value)) : true,
              size: captureSize(input.size),
              block: captureBlock(input.block),
            },
            took: item && 'took' in item ? finiteNumber(item.took) ?? null : null,
            hits: {total: {value: finiteNumber(typeof total === 'number' ? total : total?.value) ?? null}},
            status: finiteNumber(item?.status) ?? null,
          };
        }),
        options: captureOptions(options),
        body,
      });
      if (Buffer.byteLength(record) <= maxBytes) {
        await getRedisClient().eval(appendScript, 1, BULK_CAPTURE_KEY, record, maxBytes, maxEntries, ttlSeconds);
      }
    } catch {
      // Redis errors can carry their command arguments.
      try {
        loggerStream.write('{"backend":{"bulkCaptureErrors":1}}');
      } catch {
        // A logging failure must not escape the detached capture.
      }
    } finally {
      pending = false;
    }
  };
  setImmediate(() => { void write(); }).unref();
};
