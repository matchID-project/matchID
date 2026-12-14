import { Serializer } from '@elastic/transport';
import RedisMock from 'ioredis-mock';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const { getRedisClient, msearch, writeLog } = vi.hoisted(() => ({
  getRedisClient: vi.fn(),
  msearch: vi.fn(),
  writeLog: vi.fn(),
}));

vi.mock('./redisClient', () => ({
  getRedisClient,
  buildRedisConnectionOptions: () => ({}),
}));
vi.mock('./logger', () => ({ default: {write: writeLog} }));
vi.mock('./elasticsearch', () => ({
  getClient: () => ({msearch}),
  getSearchIndex: () => 'deces',
}));
vi.mock('./mail', () => ({sendJobUpdate: vi.fn()}));
vi.mock('./webhook', () => ({sendWebhook: vi.fn()}));
vi.mock('bullmq', () => {
  class QueueMock { on() {} }
  return {Queue: QueueMock, QueueEvents: QueueMock, Worker: QueueMock};
});

const key = 'matchid:bulk-msearch:capture:v1';
const marker = 'synthetic-query-fragment';
const request = {searches: [{index: 'deces'}, {query: {match: {NOM: marker}}}]};
const response = {
  responses: [
    {took: 4, hits: {total: {value: 3, relation: 'eq'}, hits: []}, status: 200},
    {status: 400, error: {reason: marker}},
  ],
};
const options = {chunkSize: 50, candidateNumber: 2};
const drainCapture = () => new Promise<void>(resolve => setImmediate(resolve));
let redis: InstanceType<typeof RedisMock>;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_ENTRIES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_TTL_S', undefined);
  vi.stubEnv('SEARCH_ENGINE_LABEL', 'surch');
  redis = new RedisMock();
  await redis.flushall();
  getRedisClient.mockReturnValue(redis);
  msearch.mockResolvedValue(response);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  redis.disconnect();
});

describe('bulk search capture', () => {
  it.each([undefined, '0', '-1', '1.1', 'NaN'])('does not sample or access Redis with ratio %s', async ratio => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', ratio);
    const {runBulkRequest} = await import('./runRequest');
    const random = vi.spyOn(Math, 'random');
    expect(await runBulkRequest(request, undefined, options)).toBe(response);
    await drainCapture();
    expect(random).not.toHaveBeenCalled();
    expect(getRedisClient).not.toHaveBeenCalled();
    expect(writeLog).not.toHaveBeenCalled();
  });

  it('samples individual CSV envelopes and ignores other msearch callers', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '0.5');
    const {runBulkRequest} = await import('./runRequest');
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.49).mockReturnValueOnce(0.50);
    await runBulkRequest(request);
    await drainCapture();
    expect(random).not.toHaveBeenCalled();
    expect(getRedisClient).not.toHaveBeenCalled();

    await runBulkRequest(request, undefined, options);
    await drainCapture();
    await runBulkRequest(request, undefined, options);
    await drainCapture();
    expect(random).toHaveBeenCalledTimes(2);
    expect(getRedisClient).toHaveBeenCalledTimes(1);
    expect(await redis.llen(key)).toBe(1);
  });

  it('captures the request built by the CSV chunk path and only numeric response metadata', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    const {processChunk} = await import('./processStream');
    const rows = [{lastName: marker, fuzzy: false}, {lastName: 'synthetic-row-2', fuzzy: true}];
    const params = {
      ...options, requestedChunkSize: '30', pruneScore: 0.1, dateFormatA: 'yyyy-MM-dd',
      fileName: 'omitted-file.csv', user: 'omitted-user@example.org', ip: '192.0.2.1', id: 'omitted-job',
    };
    msearch.mockResolvedValueOnce({
      responses: [response.responses[0], {took: 5, hits: {hits: []}, status: 200}],
    });
    expect(await processChunk(rows, 2, params)).toEqual(rows.map(row => [row]));
    expect(getRedisClient).not.toHaveBeenCalled();
    await drainCapture();

    const [stored] = await redis.lrange(key, 0, -1);
    const entry = JSON.parse(stored);
    const serializer = new Serializer();
    expect(serializer.ndserialize(entry.body)).toBe(serializer.ndserialize(msearch.mock.calls[0][0].searches));
    expect(entry).toMatchObject({
      v: 1,
      items: 2,
      engine: 'surch',
      engineMs: expect.any(Number),
      results: [
        {took: 4, hits: {total: {value: 3}}, status: 200},
        {took: 5, hits: {total: {value: null}}, status: 200},
      ],
    });
    expect(entry.engineMs).toBeGreaterThanOrEqual(0);
    expect(new Date(entry.at).toISOString()).toBe(entry.at);
    expect(entry.options).toEqual({...options, requestedChunkSize: 30, pruneScore: 0.1, dateFormatA: 'yyyy-MM-dd'});
    expect(stored).not.toContain('omitted-');
    expect(writeLog).not.toHaveBeenCalled();
  });

  it('preserves raw NDJSON bytes and omits error details and arbitrary option strings', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    const {runBulkRequest} = await import('./runRequest');
    const body = '{"index":"deces"}\r\n  {"query": { "match_all": {} }}\n{"index":"deces"}\n{}\n';
    await runBulkRequest({body}, undefined, {
      ...options, candidateNumber: marker, dateFormatA: 'dd/MM/yyyy-' + marker,
    });
    await drainCapture();
    const [stored] = await redis.lrange(key, 0, -1);
    const entry = JSON.parse(stored);
    expect(Buffer.from(entry.body)).toEqual(Buffer.from(body));
    expect(entry.items).toBe(2);
    expect(entry.options).toEqual({chunkSize: 50});
    expect(entry.results[1]).toEqual({took: null, hits: {total: {value: null}}, status: 400});
    expect(stored).not.toContain(marker);
  });

  it('trims the oldest entries by count without extending the initial expiry', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_ENTRIES', '1');
    vi.stubEnv('BACKEND_BULK_CAPTURE_TTL_S', '60');
    const {runBulkRequest} = await import('./runRequest');
    await runBulkRequest(request, undefined, options);
    await drainCapture();
    const expiry = await redis.pexpiretime(key);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(60);
    await runBulkRequest({searches: [{}, {}]}, undefined, options);
    await drainCapture();
    const entries = await redis.lrange(key, 0, -1);
    expect(entries.map(entry => JSON.parse(entry).body)).toEqual([[{}, {}]]);
    expect(await redis.pexpiretime(key)).toBe(expiry);
  });

  it('bounds UTF-8 bytes, evicts oldest first and skips oversized captures', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_BYTES', '1600');
    const {runBulkRequest} = await import('./runRequest');
    for (const index of [1, 2, 3]) {
      const searches = [{}, {query: {match: {NOM: String(index) + 'é'.repeat(200)}}}];
      await runBulkRequest({searches}, undefined, options);
      await drainCapture();
    }
    const entries = await redis.lrange(key, 0, -1);
    expect(entries).toHaveLength(2);
    const bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(entry), 0);
    expect(bytes).toBeLessThanOrEqual(1600);
    const decoded = entries.map(entry => JSON.parse(entry));
    expect(Number(decoded[1].listBytes)).toBe(bytes);
    expect(decoded.map(entry => entry.body[1].query.match.NOM[0])).toEqual(['2', '3']);
    expect(await redis.ttl(key)).toBeGreaterThan(6 * 24 * 60 * 60);

    await runBulkRequest({searches: [{}, {query: {match: {NOM: 'é'.repeat(1000)}}}]}, undefined, options);
    await drainCapture();
    expect(await redis.lrange(key, 0, -1)).toEqual(entries);
    expect(getRedisClient).toHaveBeenCalledTimes(3);
  });

  it('returns the bulk response without waiting for Redis and never logs error arguments', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    const {runBulkRequest} = await import('./runRequest');
    let rejectWrite: (error: Error) => void;
    getRedisClient.mockReturnValue({eval: () => new Promise((_resolve, reject) => { rejectWrite = reject; })});
    expect(await runBulkRequest(request, undefined, options)).toBe(response);
    expect(getRedisClient).not.toHaveBeenCalled();
    await drainCapture();
    expect(await runBulkRequest(request, undefined, options)).toBe(response);
    await drainCapture();
    expect(getRedisClient).toHaveBeenCalledTimes(1);

    rejectWrite(new Error(marker));
    await drainCapture();
    expect(writeLog.mock.calls).toEqual([['{"backend":{"bulkCaptureErrors":1}}']]);
  });

  it('keeps an engine rejection containing the CSV query out of errors and logs', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    const {runBulkRequest} = await import('./runRequest');
    msearch.mockRejectedValueOnce(new Error(marker));
    await expect(runBulkRequest(request, undefined, options)).rejects.toThrow(/^Elasticsearch bulk request failed$/);
    await drainCapture();
    expect(getRedisClient).not.toHaveBeenCalled();
    expect(writeLog.mock.calls).toHaveLength(1);
    expect(writeLog.mock.calls[0][0]).not.toContain(marker);
  });
});
