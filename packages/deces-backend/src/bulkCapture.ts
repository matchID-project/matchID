import type { estypes } from '@elastic/elasticsearch';
import loggerStream from './logger';
import { getRedisClient } from './redisClient';
import { engineLabel } from './searchAccessLog';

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
  chunkSize?: number;
  requestedChunkSize?: number | string;
  candidateNumber?: number | string;
  pruneScore?: number;
  dateFormatA?: string;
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

const captureOptions = (options: BulkCaptureOptions) => ({
  chunkSize: finiteNumber(options.chunkSize),
  requestedChunkSize: numericOption(options.requestedChunkSize),
  candidateNumber: numericOption(options.candidateNumber),
  pruneScore: finiteNumber(options.pruneScore),
  // Date formats are supplied by users. Accept only date tokens and separators.
  dateFormatA: typeof options.dateFormatA === 'string' &&
    /^(?:yyyy|YYYY|MM|mm|dd|DD)(?:[/ .-]?(?:yyyy|YYYY|MM|mm|dd|DD)){0,2}$/.test(options.dateFormatA)
    ? options.dateFormatA : undefined,
});

let pending = false;

export const shouldCaptureBulk = (): boolean =>
  bulkCaptureEnabled && !pending && (configuredRatio === 1 || Math.random() < configuredRatio);

export const queueBulkCapture = (
  request: BulkCaptureRequest,
  response: estypes.MsearchResponse,
  options: BulkCaptureOptions,
  at: number,
  engineMs: number,
): void => {
  if (pending) return;
  pending = true;
  const write = async () => {
    try {
      const body = request.searches ?? request.body;
      if (body === undefined) return;
      const record = JSON.stringify({
        v: 1,
        at: new Date(at).toISOString(),
        items: (typeof body === 'string' ? body.split('\n').length - 1 : body.length) / 2,
        engine: engineLabel,
        engineMs,
        results: response.responses.map(item => {
          const total = 'hits' in item ? item.hits?.total : undefined;
          return {
            took: 'took' in item ? finiteNumber(item.took) ?? null : null,
            hits: {total: {value: finiteNumber(typeof total === 'number' ? total : total?.value) ?? null}},
            status: finiteNumber(item.status) ?? null,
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
