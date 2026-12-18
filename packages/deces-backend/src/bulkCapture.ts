import type { estypes } from '@elastic/elasticsearch';
import { createHash, randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { BulkCaptureStorage, maxCaptureBytes, maxSegmentBytes } from './bulkCaptureStorage';
import { fuzzyTransform } from './masks';
import { bulkSearchFields } from './models/requestInput';
import { classifySearchBody, engineLabel } from './searchAccessLog';

export interface BulkCaptureOptions {
  chunkId?: string;
  attempt?: number;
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
const until = process.env.BACKEND_CAPTURE_UNTIL;
const maxDurationMs = 26 * 60 * 60 * 1000;
const started = process.hrtime.bigint();
const startup = Date.now();
const elapsedMs = () => Number((process.hrtime.bigint() - started) / 1_000_000n);
const cutoff = Date.parse(until);
const duration = cutoff - startup;
const configured = directory && isAbsolute(directory) && until !== '1970-01-01T00:00:00Z' &&
  duration > 0 && duration <= maxDurationMs && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(until) &&
  new Date(cutoff).toISOString() === until.replace('Z', '.000Z');

// Either clock can end admission. Neither can reopen it during this process.
let closed = !configured;
const active = (now = Date.now(), elapsed = elapsedMs()): boolean => {
  if (now >= cutoff || elapsed >= duration) closed = true;
  return !closed;
};
const ratio = Number(process.env.BACKEND_BULK_CAPTURE_RATIO);
export const bulkCaptureEnabled = Boolean(configured && ratio > 0 && ratio <= 1);
export const fullBulkCapture = bulkCaptureEnabled && ratio === 1;
const searchRatio = Number(process.env.BACKEND_SEARCH_CAPTURE_RATIO);
export const searchCaptureEnabled = Boolean(configured && searchRatio > 0 && searchRatio <= 1);
export const searchCaptureActive = (): boolean => searchCaptureEnabled && !closed && active();
export const bulkCaptureActive = (): boolean => bulkCaptureEnabled && !closed && active();
const maxBytes = Math.min(maxCaptureBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_MAX_BYTES, maxCaptureBytes, Number.MAX_SAFE_INTEGER, 512));
const segmentBytes = Math.min(maxBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_SEGMENT_BYTES, maxSegmentBytes, maxSegmentBytes, 512));
const envelopeBytes = Math.min(segmentBytes,
  boundedInteger(process.env.BACKEND_BULK_CAPTURE_ENVELOPE_BYTES, 128 * 1024, 256 * 1024));
const ttlSeconds = boundedInteger(process.env.BACKEND_BULK_CAPTURE_TTL_S, 7 * 24 * 60 * 60, 2_147_483_647);
const storage = bulkCaptureEnabled || searchCaptureEnabled
  ? new BulkCaptureStorage(directory, maxBytes, segmentBytes, ttlSeconds * 1000) : undefined;
const statsIntervalMs = 30_000;
const series = storage && randomUUID();
const baseCounters = {
  eligible: 0, sampled: 0, busySkips: 0, oversizeDrops: 0, engineFailures: 0, representationFailures: 0,
  writesOk: 0, writeErrors: 0,
};
const counters = {...baseCounters, lostMarkers: 0};
const search = {...baseCounters, since: new Date(startup).toISOString(), scrollOverlap: 0, scrollInFlight: 0};

// A pod restart can leave sealed files on the same volume. Publish identity
// atomically at startup and only renew it after a successful maintenance tick.
const heartbeat = async (): Promise<void> => {
  const now = Date.now();
  const elapsed = elapsedMs();
  if (!fullBulkCapture || !searchCaptureEnabled || searchRatio !== 1 || !active(now, elapsed)) return;
  const path = join(directory, '.heartbeat');
  const data = {series, since: search.since, until, at: new Date(now).toISOString(), elapsedMs: elapsed, pid: process.pid,
    scrollOverlap: search.scrollOverlap, scrollInFlight: search.scrollInFlight};
  await writeFile(path + '.new', JSON.stringify(data), {mode: 0o600});
  await rename(path + '.new', path);
};
let searchPending = 0;
// At full sampling allow the three production chunk workers to overlap I/O.
// Data slots share a UTF-8 budget. Six small markers and one heartbeat have reserved slots.
const pendingLimit = ratio === 1 ? 6 : 1;
let pending = 0;
let writes = heartbeat().catch(() => { counters.writeErrors++; });
let statsDirty = false;
const maxQueuedBytes = 2 * 1024 * 1024;
let queuedBytes = 0;
let markersPending = 0;
let recordSeq = 0;

const selectedByRatio = () => ratio === 1 || Math.random() < ratio;
export const selectBulkCapture = (): boolean | undefined => bulkCaptureActive() ? selectedByRatio() : undefined;

export const sampleBulkCapture = (selected?: boolean): boolean => {
  if (!bulkCaptureActive()) return false;
  counters.eligible++;
  statsDirty = true;
  if (!(selected ?? selectedByRatio())) return false;
  counters.sampled++;
  if (pending >= pendingLimit) {
    counters.busySkips++;
    return false;
  }
  pending++;
  return true;
};

export const recordBulkEngineFailure = (sampled: boolean): void => {
  if (sampled) pending--;
  if (!bulkCaptureActive()) return;
  counters.engineFailures++;
  statsDirty = true;
};

// Only an encoded line crosses the asynchronous boundary. Never close over a
// response, a metadata callback, or a request object in the writer chain.
const enqueueLine = (line: string, kind: 'search' | 'capture' | 'jobEnd'): void => {
  const bytes = Buffer.byteLength(line);
  const counts = kind === 'search' ? search : counters;
  if (kind === 'jobEnd') {
    if (markersPending >= 6) {
      counters.lostMarkers++;
      return;
    }
    markersPending++;
  } else {
    if (bytes > envelopeBytes || queuedBytes + bytes > maxQueuedBytes) {
      if (bytes > envelopeBytes) counts.oversizeDrops++;
      else counts.busySkips++;
      if (kind === 'capture') pending--;
      return;
    }
    queuedBytes += bytes;
    if (kind === 'search') searchPending++;
  }
  recordSeq++;
  writes = writes.then(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await storage.append(line, bytes);
    if (kind !== 'jobEnd') counts.writesOk++;
  }).catch(() => {
    counts.writeErrors++;
    if (kind === 'jobEnd') counters.lostMarkers++;
  }).finally(() => {
    if (kind === 'jobEnd') markersPending--;
    else {
      queuedBytes -= bytes;
      if (kind === 'search') searchPending--;
      else pending--;
    }
    statsDirty = true;
  });
};

let maintaining = false;
const writeStats = (): void => {
  if (maintaining) return;
  maintaining = true;
  // Join the FIFO even with active engine calls. Later writes cannot delay this seal.
  // Freeze admissions and completion time at the queue boundary. The FIFO
  // settles earlier disk writes before we read their success/error counts.
  const now = Date.now();
  const elapsed = elapsedMs();
  const seq = active(now, elapsed) && (statsDirty || searchCaptureEnabled) ? ++recordSeq : undefined;
  const snapshot = {...counters};
  const interactive = {...search};
  writes = writes.then(async () => {
    if (seq) {
      for (const key of ['writesOk', 'writeErrors'] as const) {
        snapshot[key] = counters[key];
        interactive[key] = search[key];
      }
      snapshot.lostMarkers = counters.lostMarkers;
      const line = JSON.stringify({v: 2, type: 'stats', at: new Date(now).toISOString(), elapsedMs: elapsed, series, recordSeq: seq, ...snapshot,
        search: searchCaptureEnabled ? interactive : undefined}) + '\n';
      statsDirty = false;
      try {
        await storage.append(line, Buffer.byteLength(line));
      } finally {
        await storage.seal();
      }
      await heartbeat();
    } else {
      // The final seal follows all admitted data in the FIFO.
      await storage.seal();
      if (closed) clearInterval(maintenance);
    }
  }).catch(() => {
    counters.writeErrors++;
    statsDirty = true;
  }).finally(() => { maintaining = false; });
};

const maintenance = storage && setInterval(writeStats, statsIntervalMs).unref();

export const recordBulkCompletion = (jobId: string, rows: number, singleAttempt: boolean): void => {
  const now = Date.now();
  if (!fullBulkCapture || !active(now) || !/^[a-f0-9]{64}$/.test(jobId) || !rows) return;
  statsDirty = true;
  enqueueLine(JSON.stringify({v: 2, type: 'jobEnd', at: new Date(now).toISOString(), series, recordSeq: recordSeq + 1,
    jobId, rows, singleAttempt}) + '\n', 'jobEnd');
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

interface SearchRecord {
  route: string;
  method: string;
  endpoint: string;
  body: string;
  status: number;
  hits?: number | null;
  issuedCursor?: string;
  engineMs: number;
}

// Scope equality to this random series and let the checker verify the saved
// request bytes. Never include the response cursor itself in a record.
const cursorDigest = (id: unknown): string | undefined =>
  typeof id === 'string' && id.trim() ? createHash('sha256').update(series + '\0' + id).digest('hex') : undefined;

// Count even unrepresentable continuations until settlement. Only digests
// of active inputs are retained, including when the first caller finishes first.
const activeScrolls = new Map<string, number>();
export const trackScroll = (body: unknown): (() => void) => {
  const input = typeof body === 'string' && body.length <= envelopeBytes
    ? parseQuery(body) as {scroll_id?: unknown} : undefined;
  const digest = cursorDigest(input?.scroll_id);
  search.scrollInFlight++;
  if (digest) {
    const concurrent = activeScrolls.get(digest) ?? 0;
    if (concurrent) search.scrollOverlap++;
    activeScrolls.set(digest, concurrent + 1);
  }
  return () => {
    search.scrollInFlight--;
    if (!digest) return;
    const remaining = activeScrolls.get(digest) - 1;
    if (remaining) activeScrolls.set(digest, remaining);
    else activeScrolls.delete(digest);
  };
};

// Admit completed requests only. A slow engine consumes no writer slots.
export const recordSearch = (read: () => SearchRecord, at = Date.now()): void => {
  if (!searchCaptureActive() || at >= cutoff) return;
  const seq = ++search.eligible;
  if (searchRatio !== 1 && Math.random() >= searchRatio) return;
  search.sampled++;
  if (searchPending >= 64) {
    search.busySkips++;
    return;
  }
  try {
    const {route, method, endpoint, body, status, hits, issuedCursor, engineMs} = read();
    if (!status || status >= 400) search.engineFailures++;
    if (body.length + endpoint.length > envelopeBytes) {
      search.oversizeDrops++;
      return;
    }
    let cursorIn: string | undefined;
    if (endpoint.split('?')[0] === '/_search/scroll') {
      cursorIn = cursorDigest(JSON.parse(body)?.scroll_id);
      if (!cursorIn) throw new Error();
    }
    const line = JSON.stringify({v: 2, type: 'search', series, recordSeq: recordSeq + 1, seq, at: new Date(at).toISOString(),
      engine: engineLabel, engineMs, route, method, endpoint, status, hits: hits === null ? null : countOption(hits),
      cursorIn, cursorOut: cursorDigest(issuedCursor), body}) + '\n';
    enqueueLine(line, 'search');
  } catch {
    search.representationFailures++;
  }
};

export const queueBulkCapture = (
  body: string | undefined,
  response: estypes.MsearchResponse,
  metadata: (() => BulkCaptureMetadata) | undefined,
  at: number,
  engineMs: number,
  transportRetries?: number,
): void => {
  if (!bulkCaptureEnabled) return;
  if (!active()) {
    pending--;
    return;
  }
  statsDirty = true;
  try {
    if (body === undefined) {
      counters.representationFailures++;
      pending--;
      return;
    }
    const bodyBytes = encodedBodyBytes(body);
    if (bodyBytes >= envelopeBytes) {
      counters.oversizeDrops++;
      pending--;
      return;
    }
    const parts = body.trimEnd().split('\n');
    const items = Math.floor(parts.length / 2);
    if (items > 256) {
      counters.oversizeDrops++;
      pending--;
      return;
    }
    const requested = metadata?.();
    const chunk = fullBulkCapture && /^([a-f0-9]{64})-(\d{1,10})$/.exec(requested?.job.chunkId);
    const line = JSON.stringify({
      v: 2, type: 'capture', series, recordSeq: recordSeq + 1, at: new Date(at).toISOString(),
      items, engine: engineLabel, engineMs,
      ...(chunk && {jobId: chunk[1], batch: Number(chunk[2]), attempt: countOption(requested.job.attempt), transportRetries}),
      results: Array.from({length: items}, (_, index) => {
        const item = response.responses[index];
        const hits = item && 'hits' in item ? item.hits : undefined;
        const total = hits?.total;
        const relation = typeof total === 'object' ? total?.relation : undefined;
        const row = requested?.rows[index];
        return {
          ...classifySearchBody(parseQuery(parts[2 * index + 1])),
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
      body,
    }) + '\n';
    enqueueLine(line, 'capture');
  } catch {
    counters.representationFailures++;
    pending--;
  }
};
