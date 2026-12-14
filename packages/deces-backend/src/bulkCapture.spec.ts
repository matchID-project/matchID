import { Client } from '@elastic/elasticsearch';
import { BaseConnection, Serializer } from '@elastic/transport';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { finished } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {msearch, writeLog, registerWorker, addChunk} = vi.hoisted(() => ({
  msearch: vi.fn(), writeLog: vi.fn(), registerWorker: vi.fn(), addChunk: vi.fn(),
}));

vi.mock('./logger', () => ({default: {write: writeLog}}));
vi.mock('./elasticsearch', () => ({getClient: () => ({msearch}), getSearchIndex: () => 'deces'}));
vi.mock('./mail', () => ({sendJobUpdate: vi.fn()}));
vi.mock('./webhook', () => ({sendWebhook: vi.fn()}));
vi.mock('bullmq', () => {
  class BullMock {
    add = addChunk;
    constructor(name: string, process?: unknown) {
      if (typeof process === 'function') registerWorker(name, process);
    }
    on() {}
  }
  return {Queue: BullMock, QueueEvents: BullMock, Worker: BullMock};
});

const marker = 'sŷnthetic-query-fragment';
const request = {searches: [{index: 'deces'}, {query: {match: {NOM: marker}}}]};
const success = {
  took: 4, hits: {total: {value: 3, relation: 'gte'}, hits: []},
  timed_out: true, _shards: {failed: 1}, status: 200,
};
const failure = {status: 400, error: {reason: marker}};
const response = {responses: [success, failure]};
const serializer = new Serializer();
const wireRequest = vi.fn();
const backendResponse = vi.fn();
const drain = () => new Promise<void>(resolve => setImmediate(resolve));
let directory: string;

const client = new Client({node: 'http://engine.invalid:9200', Connection: BaseConnection});

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
  directory = await mkdtemp(join(process.cwd(), 'node_modules', '.bulk-capture-'));
  vi.stubEnv('BACKEND_BULK_CAPTURE_DIR', directory);
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_SEGMENT_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_ENVELOPE_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_TTL_S', undefined);
  vi.stubEnv('SEARCH_ENGINE_LABEL', 'surch');
  backendResponse.mockReturnValue(response);
  msearch.mockImplementation((params, options) => client.msearch(params, options));
  vi.spyOn(BaseConnection.prototype, 'request').mockImplementation((params): Promise<any> => {
    wireRequest(params.body);
    return Promise.resolve({
      body: JSON.stringify(backendResponse()), statusCode: 200,
      headers: {'x-elastic-product': 'Elasticsearch', 'content-type': 'application/json'},
    });
  });
});

afterEach(async () => {
  await drain();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, {recursive: true, force: true});
});

const records = async (sealed = false) => {
  const result = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!name.endsWith(sealed ? '.ndjson' : '.open')) continue;
    const text = await readFile(join(directory, name), 'utf8');
    result.push(...text.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  }
  return result;
};

describe('bulk search capture', () => {
  it.each([undefined, '0', '-1', '1.1', 'NaN', '1'])('skips capture when disabled with ratio %s', async ratio => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', ratio);
    if (ratio === '1') vi.stubEnv('BACKEND_BULK_CAPTURE_DIR', undefined);
    const {runBulkRequest} = await import('./runRequest');
    const random = vi.spyOn(Math, 'random');
    const metadata = vi.fn();
    expect(await runBulkRequest(request, undefined, metadata)).toEqual(response);
    expect(random).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect(msearch.mock.calls).toEqual([[request]]);
    expect(await readdir(directory)).toEqual([]);
  });

  it('samples CSV envelopes before metadata collection and ignores non-CSV callers', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '0.5');
    const {runBulkRequest} = await import('./runRequest');
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.50).mockReturnValueOnce(0.49);
    const metadata = vi.fn(() => ({job: {}, rows: []}));
    await runBulkRequest(request);
    expect(random).not.toHaveBeenCalled();
    await runBulkRequest(request, undefined, metadata);
    await drain();
    expect(metadata).not.toHaveBeenCalled();
    expect(msearch.mock.calls).toEqual([[request], [request]]);
    await runBulkRequest(request, undefined, metadata);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(msearch.mock.calls[2]).toEqual([request, {meta: true}]);
    expect(random).toHaveBeenCalledTimes(2);
  });

  it('omits capture metadata from an unselected chunk and does not resample it in the worker', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '0.5');
    const {ProcessStream} = await import('./processStream');
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.50).mockReturnValue(0);
    const chunkWorker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    addChunk.mockImplementation((_jobId, data) => ({
      waitUntilFinished: () => chunkWorker({data}),
      remove: vi.fn(),
    }));
    backendResponse.mockReturnValueOnce({responses: [success]});
    const stream = new ProcessStream({
      id: 'unsampled', data: {totalRows: 2, candidateNumber: 1}, opts: {}, updateProgress: vi.fn(),
    } as any, {name: 'lastName'});
    stream.resume();
    stream.end({name: marker});
    await finished(stream);
    const [, queued] = addChunk.mock.calls[0];
    expect(queued.captureSelected).toBe(false);
    expect(queued).not.toHaveProperty('captureJob');
    expect(msearch.mock.calls[0]).toHaveLength(1);
    expect(random).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  });

  it('captures transport bytes, effective clauses and safe metrics from the CSV worker', async () => {
    const {ProcessStream} = await import('./processStream');
    const chunkWorker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    addChunk.mockImplementation((_jobId, data) => ({
      waitUntilFinished: () => chunkWorker({data: JSON.parse(JSON.stringify(data))}),
      remove: vi.fn(),
    }));
    const stream = new ProcessStream({
      id: 'omitted-job',
      data: {
        totalRows: 122, chunkSize: '30', candidateNumber: '2', pruneScore: 0.1, dateFormatA: 'yyyy-MM-dd',
        block: JSON.stringify({scope: ['name', 'birthDate', 'omitted-job-scope'], minimum_match: 1, should: true}),
        fileName: 'omitted-file.csv', user: 'omitted-user@example.org', ip: '192.0.2.1',
      },
      opts: {priority: 1},
      updateProgress: vi.fn(),
    } as any, {
      'omitted-first-header': 'firstName', 'omitted-name-header': 'lastName', 'omitted-date-header': 'birthDate',
      'omitted-city-header': 'birthCity', 'omitted-fuzzy-header': 'fuzzy', 'omitted-size-header': 'size', block: 'block',
    });
    backendResponse.mockReturnValue({responses: [success, {took: 5, hits: {hits: []}, status: 200}]});
    const serialize = vi.spyOn(Serializer.prototype, 'ndserialize');
    const adaptiveRow = {
      'omitted-first-header': 'synthetic-given-name', 'omitted-name-header': marker, 'omitted-date-header': '1987-12-24',
      'omitted-city-header': 'synthetic-city', 'omitted-fuzzy-header': 'false', 'omitted-size-header': '1987',
      block: JSON.stringify({scope: ['name', 'omitted-row-scope'], minimum_match: 1, should: true}),
      'omitted-extra-header': 'omitted-other-value',
    };
    stream.resume();
    stream.write(adaptiveRow);
    stream.end({...adaptiveRow, 'omitted-first-header': '', 'omitted-size-header': '10',
      block: JSON.stringify({scope: ['name', 'birthDate', 'birthCity'], minimum_match: 1, should: true})});
    await finished(stream);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));

    const [{body, ...entry}] = await records();
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(Buffer.from(body)).toEqual(Buffer.from(wireRequest.mock.calls[0][0]));
    const queries = body.trimEnd().split('\n').map(line => JSON.parse(line));
    expect(JSON.stringify(queries[1])).not.toContain('synthetic-city');
    expect(JSON.stringify(queries[3])).toContain('synthetic-city');
    expect(queries[1].size).toBe('1987');
    expect(entry).toMatchObject({
      v: 2, type: 'capture', items: 2, engine: 'surch', engineMs: expect.any(Number),
      results: [
        {
          queryShape: 'name_date.fuzzy', effective: {fuzzy: true, place: false},
          requestedOptions: {fuzzy: false, size: '101+', block: {scope: ['name'], minimum_match: 1, should: true}},
          took: 4, hits: {total: {value: 3, relation: 'gte'}, returned: 0}, status: 200,
          timed_out: true, _shards: {failed: 1},
        },
        {
          queryShape: 'name_date_place.exact', effective: {fuzzy: false, place: true},
          requestedOptions: {fuzzy: false, size: '1-20'},
          took: 5, hits: {total: {value: null, relation: null}, returned: 0}, status: 200,
          timed_out: null, _shards: {failed: null},
        },
      ],
      requestedOptions: {
        candidateNumber: 2, chunkSize: 50, requestedChunkSize: 30, pruneScore: 0.1, dateFormatA: 'yyyy-MM-dd',
        estimatedLineBreaks: 122, mappedFields: ['firstName', 'lastName', 'birthDate', 'birthCity', 'size', 'fuzzy', 'block'],
        unmappedColumns: 1, block: {scope: ['name', 'birthDate'], minimum_match: 1, should: true},
      },
    });
    expect(entry.engineMs).toBeGreaterThanOrEqual(0);
    expect(new Date(entry.at).toISOString()).toBe(entry.at);
    for (const value of [marker, 'synthetic-city', '1987-12-24', 'omitted-', '192.0.2.1']) {
      expect(JSON.stringify(entry)).not.toContain(value);
      expect(JSON.stringify(addChunk.mock.calls[0][1].captureJob)).not.toContain(value);
    }
    expect(body).not.toContain('omitted-');
    expect(writeLog).not.toHaveBeenCalled();
  });

  it('preserves raw request bytes and excludes engine diagnostics and arbitrary option strings', async () => {
    const {runBulkRequest} = await import('./runRequest');
    const body = '{"index":"deces"}\r\n  {"query": { "match_all": {} }}\n{"index":"deces"}\n{}';
    await runBulkRequest({body}, undefined, () => ({
      job: {candidateNumber: marker, dateFormatA: marker, mappedFields: [marker, 'birthCity'],
        block: {scope: [marker], minimum_match: marker}},
      rows: [],
    }));
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    const [entry] = await records();
    expect(Buffer.from(entry.body)).toEqual(Buffer.from(body));
    expect(entry.items).toBe(2);
    expect(entry.requestedOptions).toEqual({
      dateFormatA: 'custom', mappedFields: ['birthCity'], block: {scope: [], minimum_match: 'custom', should: false},
    });
    expect(entry.results[1]).toMatchObject({
      status: 400, hits: {total: {value: null, relation: null}, returned: null},
      took: null, timed_out: null, _shards: {failed: null},
    });
    expect(JSON.stringify(entry)).not.toContain(marker);
  });

  it('labels the legacy queued upload estimate and counts all LF, CRLF and quoted line breaks explicitly', async () => {
    const {countEstimatedLineBreaks} = await import('./processStream');
    expect(countEstimatedLineBreaks(Buffer.from('name,city\nX,Y\n'))).toBe(2);
    expect(countEstimatedLineBreaks(Buffer.from('name,city\r\nX,Y\r\n'))).toBe(4);
    expect(countEstimatedLineBreaks(Buffer.from('name,city\n"X\nX",Y\n'))).toBe(3);

    const chunkWorker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    backendResponse.mockReturnValueOnce({responses: [success]});
    await chunkWorker({data: {chunk: [{lastName: marker}], captureJob: {totalRows: 42}, candidateNumber: 1}});
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    const [entry] = await records();
    expect(entry.requestedOptions).toEqual({chunkSize: 50, estimatedLineBreaks: 42, candidateNumber: 1});
  });

  it('counts busy skips, oversize drops, engine failures and disk errors without exposing content', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append');
    let failWrite: (error: Error) => void;
    append.mockImplementationOnce(() => new Promise((_resolve, reject) => { failWrite = reject; }));
    append.mockRejectedValueOnce(Object.assign(new Error(marker), {code: 'ENOSPC'}));
    const {runBulkRequest} = await import('./runRequest');
    const metadata = vi.fn(() => ({job: {}, rows: []}));
    expect(await runBulkRequest(request, undefined, true)).toEqual(response);
    expect(append).not.toHaveBeenCalled();
    await drain();
    expect(await runBulkRequest(request, undefined, metadata)).toEqual(response);
    expect(metadata).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    failWrite(Object.assign(new Error(marker), {code: 'EACCES'}));
    await drain();
    await runBulkRequest(request, undefined, true);
    await drain();
    expect(append).toHaveBeenCalledTimes(2);

    const huge = {searches: [{}, {query: {match: {NOM: 'é'.repeat(70_000)}}}]};
    await runBulkRequest(huge, undefined, metadata);
    await drain();
    expect(metadata).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(2);

    msearch.mockRejectedValueOnce(new Error(marker));
    await expect(runBulkRequest(request, undefined, true)).rejects.toThrow(/^Elasticsearch bulk request failed$/);
    expect(writeLog).toHaveBeenCalledTimes(1);
    expect(writeLog.mock.calls[0][0]).not.toContain(marker);

    await runBulkRequest(request, undefined, true);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(2));
    const [, stats] = await records(true);
    expect(stats).toMatchObject({
      type: 'stats', eligible: 6, sampled: 6, busySkips: 1, oversizeDrops: 1,
      engineFailures: 1, writesOk: 1, writeErrors: 2,
    });
    expect(JSON.stringify(stats)).not.toContain(marker);
  });

  it('writes due stats after a busy interval without overlapping the capture write', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append');
    const {runBulkRequest} = await import('./runRequest');
    let finishEngine: () => void;
    msearch.mockImplementationOnce(() => new Promise(resolve => {
      finishEngine = () => resolve({body: response, meta: {request: {params: {body: serializer.ndserialize(request.searches)}}}});
    }));
    const matching = runBulkRequest(request, undefined, true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(append).not.toHaveBeenCalled();
    finishEngine();
    await matching;
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(2));
    const [captured, stats] = await records(true);
    expect(captured.type).toBe('capture');
    expect(stats).toMatchObject({type: 'stats', eligible: 1, sampled: 1, writesOk: 1});
  });

  it('reports event-loop delay for large admitted and oversized envelopes', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append');
    const {runBulkRequest} = await import('./runRequest');
    const body = serializer.ndserialize(Array.from({length: 50}, () =>
      [{index: 'deces'}, {query: {match: {NOM: 'é'.repeat(1100)}}}]).flat());
    const tooLarge = body + body;
    const delay = monitorEventLoopDelay({resolution: 1});
    const lag = async (ndjson: string) => {
      msearch.mockResolvedValueOnce({body: response, meta: {request: {params: {body: ndjson}}}});
      await runBulkRequest({body: ndjson}, undefined, true);
      const start = performance.now();
      await drain(); // Runs after the capture's synchronous work on the same turn.
      return performance.now() - start;
    };
    delay.enable();
    try {
      const admittedMs = await lag(body);
      await vi.waitFor(async () => expect(await records()).toHaveLength(1));
      const oversizeMs = await lag(tooLarge);
      expect(append).toHaveBeenCalledTimes(1);
      expect((await records())[0].items).toBe(50);
      process.stdout.write(`capture event-loop benchmark: admitted=${Buffer.byteLength(body)}B ${admittedMs.toFixed(2)}ms, ` +
        `oversize=${Buffer.byteLength(tooLarge)}B ${oversizeMs.toFixed(2)}ms, ` +
        `histogram max=${(delay.max / 1e6).toFixed(2)}ms\n`);
    } finally {
      delay.disable();
    }
  });
});

describe('capture segment storage', () => {
  it('rotates mode-0600 UTF-8 files and evicts enough old segments to stay under the byte cap', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const storage = new BulkCaptureStorage(directory, 70, 55, 60_000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    for (const prefix of ['1', '2', '3', '4']) {
      const line = prefix + 'é'.repeat(10) + '\n';
      await storage.append(line, Buffer.byteLength(line));
      clock.mockReturnValue(Date.now() + 1000);
    }
    const newest = '5' + 'é'.repeat(25) + '\n';
    await storage.append(newest, Buffer.byteLength(newest));
    await storage.seal();
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    const file = join(directory, files[0]);
    // eslint-disable-next-line no-bitwise
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(file)).size).toBe(Buffer.byteLength(newest));
    expect(await readFile(file, 'utf8')).toBe(newest);
  });

  it('prunes expired sealed and active segments and discards incomplete files on process restart', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const storage = new BulkCaptureStorage(directory, 1000, 100, 1200);
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await storage.append('first\n', 6);
    await storage.seal();
    clock.mockReturnValue(start + 1000);
    await storage.append('second\n', 7);
    clock.mockReturnValue(start + 2500);
    await storage.append('third\n', 6);
    expect(await readdir(directory)).toHaveLength(1);
    await writeFile(join(directory, 'capture-1800000000000-00000000-0000-0000-0000-000000000000.ndjson.open'), marker);
    const restarted = new BulkCaptureStorage(directory, 1000, 100, 1200);
    await restarted.seal();
    expect(await readdir(directory)).toEqual([]);
  });
});
