import { Client } from '@elastic/elasticsearch';
import { BaseConnection, Serializer } from '@elastic/transport';
import { lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { finished } from 'node:stream/promises';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchAccessLog } from './searchAccessLog';

const {msearch, writeLog, registerWorker, addChunk} = vi.hoisted(() => ({
  msearch: vi.fn(), writeLog: vi.fn(), registerWorker: vi.fn(), addChunk: vi.fn(),
}));

vi.mock('./logger', () => ({default: {write: writeLog}}));
vi.mock('./elasticsearch', () => ({
  getClient: () => ({msearch, serializer: activeClient.serializer}), getSearchIndex: () => 'deces',
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {...fs, writeFile: vi.fn(fs.writeFile), readdir: vi.fn(fs.readdir), lstat: vi.fn(fs.lstat)};
});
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
const compressedClient = new Client({node: 'http://engine.invalid:9200', Connection: BaseConnection, compression: true});
let activeClient: Client;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
  directory = await mkdtemp(join(process.cwd(), 'node_modules', '.bulk-capture-'));
  vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '0');
  vi.stubEnv('BACKEND_CAPTURE_UNTIL', new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'));
  vi.stubEnv('BACKEND_BULK_CAPTURE_DIR', directory);
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_SEGMENT_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_ENVELOPE_BYTES', undefined);
  vi.stubEnv('BACKEND_BULK_CAPTURE_TTL_S', undefined);
  vi.stubEnv('SEARCH_ENGINE_LABEL', 'surch');
  backendResponse.mockReturnValue(response);
  activeClient = client;
  msearch.mockImplementation((params, options) => activeClient.msearch(params, options));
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
    expect(msearch.mock.calls[2]).toEqual([{searches: serializer.ndserialize(request.searches)}]);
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
    backendResponse.mockReturnValueOnce({responses: Array(50).fill(success)}).mockReturnValue({responses: [success]});
    const stream = new ProcessStream({
      id: 'unsampled', data: {totalRows: 52, candidateNumber: 1}, opts: {}, updateProgress: vi.fn(),
    } as any, {name: 'lastName'});
    stream.resume();
    for (let row = 0; row < 50; row++) stream.write({name: marker});
    stream.end({name: marker});
    await finished(stream);
    const [[, unsampled], [, sampled]] = addChunk.mock.calls;
    expect(unsampled.captureSelected).toBe(false);
    expect(unsampled).not.toHaveProperty('captureJob');
    expect(msearch.mock.calls[0][0].searches).toHaveLength(100);
    expect(sampled.captureSelected).toBe(true);
    expect(sampled.captureJob).toMatchObject({mappedFields: ['lastName'], chunkSize: 50});
    expect(random).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    expect((await records())[0].items).toBe(1);
  });

  it('captures transport bytes, effective clauses and safe metrics from the CSV worker', async () => {
    const {ProcessStream} = await import('./processStream');
    const chunkWorker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    const jobId = 'a'.repeat(64);
    addChunk.mockImplementation((id, data) => ({
      waitUntilFinished: () => chunkWorker({id, attemptsStarted: 1, data: JSON.parse(JSON.stringify(data))}),
      remove: vi.fn(),
    }));
    const mapField = {
      'omitted-first-header': 'firstName', 'omitted-name-header': 'lastName', 'omitted-date-header': 'birthDate',
      'omitted-city-header': 'birthCity', 'omitted-fuzzy-header': 'fuzzy', 'omitted-size-header': 'size', block: 'block',
    };
    const stream = new ProcessStream({
      id: jobId,
      data: {
        totalRows: 122, chunkSize: '30', candidateNumber: '2', pruneScore: 0.1, dateFormat: 'yyyy-MM-dd',
        csvLifecycleVersion: 1, csvMappingsVerified: true, mapField,
        block: JSON.stringify({scope: ['name', 'birthDate', 'omitted-job-scope'], minimum_match: 1, should: true}),
        fileName: 'omitted-file.csv', user: 'omitted-user@example.org', ip: '192.0.2.1',
      },
      opts: {priority: 1},
      updateProgress: vi.fn(),
    } as any, mapField);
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
      v: 2, type: 'capture', jobId, batch: 0, attempt: 1, transportRetries: 0, items: 2, engine: 'surch', engineMs: expect.any(Number),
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
    expect(msearch.mock.calls[0]).toEqual([{body}, {meta: true}]);
    expect(wireRequest.mock.calls[0][0]).toBe(body);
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

  it.each([
    {compressed: false, key: 'searches'},
    {compressed: true, key: 'body'},
  ])('serializes once without transport metadata ($key, compression $compressed)', async ({compressed, key}) => {
    if (compressed) activeClient = compressedClient;
    const serialize = vi.spyOn(activeClient.serializer, 'ndserialize');
    const {runBulkRequest} = await import('./runRequest');
    expect(await runBulkRequest({[key]: request.searches, index: 'deces'}, undefined, true)).toEqual(response);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    const [{body}] = await records();
    expect(serialize).toHaveBeenCalledExactlyOnceWith(request.searches);
    expect(msearch.mock.calls[0]).toEqual([{[key]: body, index: 'deces'}]);
    const wire = wireRequest.mock.calls[0][0];
    expect(compressed ? gunzipSync(wire) : Buffer.from(wire)).toEqual(Buffer.from(body));
  });

  it('includes array serialization in engineMs just as the unsampled engine timer does', async () => {
    let clock = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const serialize = client.serializer.ndserialize.bind(client.serializer);
    vi.spyOn(client.serializer, 'ndserialize').mockImplementation(body => {
      clock += 25;
      return serialize(body);
    });
    wireRequest.mockImplementation(() => { clock += 6; });
    const {runBulkRequest} = await import('./runRequest');
    const accessLog: SearchAccessLog = {engine: 'surch', queryShape: 'bulk_csv'};
    await runBulkRequest(request, accessLog, true, false);
    await runBulkRequest(request, undefined, true, true);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    expect(accessLog.engineTimeMs).toBe(31);
    expect((await records())[0].engineMs).toBe(accessLog.engineTimeMs);
  });

  it('counts unavailable representations separately while still submitting the original request', async () => {
    vi.spyOn(client.serializer, 'ndserialize').mockImplementationOnce(() => { throw new Error(marker); });
    const {runBulkRequest} = await import('./runRequest');
    const metadata = vi.fn();
    expect(await runBulkRequest(request, undefined, metadata)).toEqual(response);
    expect(msearch.mock.calls[0]).toEqual([request]);
    expect(metadata).not.toHaveBeenCalled();
    expect(writeLog).not.toHaveBeenCalled();
    expect(await records()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(1));
    expect((await records(true))[0]).toMatchObject({type: 'stats', representationFailures: 1, writeErrors: 0, writesOk: 0});
    expect(JSON.stringify(await records(true))).not.toContain(marker);
  });

  it('labels emitted sex, source and death-age filters alongside name, date and place clauses', async () => {
    const {buildBulkSearchRequest} = await import('./processStream');
    const {runBulkRequest} = await import('./runRequest');
    const name = {lastName: marker, fuzzy: false};
    const bulk = buildBulkSearchRequest([
      name,
      {...name, sex: 'F'},
      {...name, birthDate: '1987', source: '2021-m02'},
      {...name, deathAge: '70-80'},
      {...name, birthDate: '1987', birthGeoPoint: {latitude: 45, longitude: -73}},
    ], {});
    await runBulkRequest(bulk, undefined, true);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    const [{body, results}] = await records();
    const queries = body.trimEnd().split('\n').filter((_line, index) => index % 2 === 1);
    for (const [index, field] of ['NOM', 'SEXE', 'SOURCE', 'AGE_DECES', 'GEOPOINT_NAISSANCE'].entries()) {
      expect(queries[index]).toContain(`"${field}"`);
    }
    expect(results.map(result => result.queryShape)).toEqual([
      'name_only.exact', 'filtered.exact', 'filtered.exact', 'filtered.exact', 'name_date_place.exact',
    ]);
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
    expect(entry.requestedOptions).toEqual({chunkSize: 50, estimatedLineBreaks: 42, candidateNumber: 1, dateFormatA: 'dd/MM/yyyy'});
  });

  it('projects large hits and CSV rows before a stalled write and reserves markers at capacity', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    let resume: () => void;
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append').mockResolvedValue();
    const seal = vi.spyOn(BulkCaptureStorage.prototype, 'seal').mockResolvedValue();
    append.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const {queueBulkCapture, sampleBulkCapture, recordBulkCompletion} = await import('./bulkCapture');
    const body = serializer.ndserialize(request.searches);
    const refs: WeakRef<object>[] = [];
    const submit = () => {
      const hit = {_source: {payload: Buffer.alloc(1024 * 1024)}};
      const row = {size: 1, metadata: {source: Buffer.alloc(1024 * 1024)}};
      refs.push(new WeakRef(hit), new WeakRef(row));
      const hits = [hit];
      expect(sampleBulkCapture()).toBe(true);
      queueBulkCapture(body, {responses: [{hits: {hits}}]} as any,
        () => ({job: {}, rows: [row]}), Date.now(), 1);
      hits.push(hit);
      row.size = 1000;
    };
    expect(sampleBulkCapture()).toBe(true);
    const oversizedMetadata = vi.fn();
    queueBulkCapture('é'.repeat(70_000), response as any, oversizedMetadata, Date.now(), 1);
    expect(oversizedMetadata).not.toHaveBeenCalled();
    for (let i = 0; i < 6; i++) submit();
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
    if (global.gc) {
      global.gc();
      expect(refs.filter(ref => ref.deref())).toHaveLength(0);
    }
    expect(sampleBulkCapture()).toBe(false);
    for (let i = 0; i < 7; i++) recordBulkCompletion(String(i).repeat(64), 1, true);
    await vi.advanceTimersByTimeAsync(30_000);
    resume();
    await vi.waitFor(() => expect(seal).toHaveBeenCalledOnce());
    const entries = append.mock.calls.map(([line]) => JSON.parse(line));
    expect(entries).toHaveLength(13);
    expect(entries.slice(0, 6).every(entry => entry.results[0].hits.returned === 1 &&
      entry.results[0].requestedOptions.size === '1-20')).toBe(true);
    expect(entries.filter(entry => entry.type === 'jobEnd')).toHaveLength(6);
    expect(entries[12]).toMatchObject({type: 'stats', lostMarkers: 1, busySkips: 1, oversizeDrops: 1, recordSeq: 13});
  });

  it('reports a retried chunk even when its successful capture is skipped', async () => {
    const {ProcessStream} = await import('./processStream');
    const {sampleBulkCapture, recordBulkEngineFailure} = await import('./bulkCapture');
    const worker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    const jobId = 'a'.repeat(64);
    addChunk.mockImplementation((id, data) => ({
      waitUntilFinished: async () => {
        const task = {id, data, opts: {attempts: 2}, attemptsMade: 0, attemptsStarted: 1};
        backendResponse.mockReturnValueOnce({responses: [failure]});
        await expect(worker(task)).rejects.toThrow();
        for (let i = 0; i < 5; i++) expect(sampleBulkCapture()).toBe(true);
        backendResponse.mockReturnValueOnce({responses: [success]});
        const result = await worker({...task, attemptsMade: 1, attemptsStarted: 2});
        for (let i = 0; i < 5; i++) recordBulkEngineFailure(true);
        return result;
      },
      remove: vi.fn(),
    }));
    const stream = new ProcessStream({
      id: jobId, data: {totalRows: 1, candidateNumber: 1}, opts: {}, updateProgress: vi.fn(),
    } as any, {name: 'lastName'});
    stream.resume();
    stream.end({name: marker});
    await finished(stream);
    expect(stream.singleAttempt).toBe(false);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    expect((await records())[0].attempt).toBe(1);
  });

  it('records Elasticsearch transport retries on a successful CSV call', async () => {
    const {runBulkRequest} = await import('./runRequest');
    vi.spyOn(BaseConnection.prototype, 'request').mockResolvedValueOnce({
      statusCode: 503, body: '{}', headers: {'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch'},
    } as any);
    await runBulkRequest(request, undefined, () => ({
      job: {chunkId: 'c'.repeat(64) + '-0', attempt: 1}, rows: [],
    }));
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
    expect((await records())[0].transportRetries).toBe(1);
  });

  it('serializes overlapping full-rate captures and seals exact job totals after their batches', async () => {
    const {runBulkRequest} = await import('./runRequest');
    const {recordBulkCompletion} = await import('./bulkCapture');
    const jobId = 'b'.repeat(64);
    await Promise.all([0, 1, 2].map(batch => runBulkRequest(request, undefined, () => ({
      job: {chunkId: `${jobId}-${batch}`}, rows: [],
    }))));
    recordBulkCompletion('omitted-job', 3, true);
    recordBulkCompletion(jobId, 3, true);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(5));
    const entries = await records(true);
    expect(entries.slice(0, 3).map(entry => entry.batch)).toEqual([0, 1, 2]);
    expect(entries[3]).toMatchObject({type: 'jobEnd', jobId, rows: 3});
  });

  it('counts busy skips, oversize drops, engine failures and disk errors without exposing content', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '0.5');
    vi.spyOn(Math, 'random').mockReturnValue(0);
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

    const accessLog: SearchAccessLog = {engine: 'surch', queryShape: 'bulk_csv'};
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(106);
    msearch.mockRejectedValueOnce(new Error(marker));
    await expect(runBulkRequest(request, accessLog, true)).rejects.toThrow(/^Elasticsearch bulk request failed$/);
    expect(accessLog.engineTimeMs).toBe(6);
    expect(clock).toHaveBeenCalledTimes(2);
    clock.mockRestore();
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

  it('drops new chunk flags after expiry and honors already queued result contracts', async () => {
    const {ProcessStream} = await import('./processStream');
    const worker = registerWorker.mock.calls.find(([name]) => name === 'chunks')[1];
    const attempts: number[] = [];
    addChunk.mockImplementation((id, data) => ({
      waitUntilFinished: async () => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(process.env.BACKEND_CAPTURE_UNTIL));
        const result = await worker({id, attemptsStarted: 1, data});
        attempts.push(Array.isArray(result) ? 0 : result.attempt);
        return result;
      },
      remove: vi.fn(),
    }));
    backendResponse.mockReturnValueOnce({responses: Array(50).fill(success)}).mockReturnValue({responses: [success]});
    const stream = new ProcessStream({
      id: 'expiry', data: {totalRows: 51}, opts: {}, updateProgress: vi.fn(),
    } as any, {name: 'lastName'});
    stream.resume();
    for (let row = 0; row < 50; row++) stream.write({name: marker});
    stream.end({name: marker});
    await finished(stream);
    expect(attempts).toEqual([1, 0]);
    const next = addChunk.mock.calls[1][1];
    for (const flag of ['captureSelected', 'captureJob', 'reportAttempt']) expect(flag in next).toBe(false);
  });

  it.each([false, true])('withholds health on append failure with recovery=%s', async recover => {
    vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '1');
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append');
    const seal = vi.spyOn(BulkCaptureStorage.prototype, 'seal');
    append.mockRejectedValueOnce(new Error());
    if (!recover) append.mockRejectedValueOnce(new Error());
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await import('./bulkCapture');
    const read = async () => JSON.parse(await readFile(join(directory, '.heartbeat'), 'utf8'));
    await vi.waitFor(async () => expect((await read()).pid).toBe(process.pid));
    const initial = await read();
    for (let tick = 1; tick <= 2; tick++) {
      wall.mockReturnValue(Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(seal.mock.settledResults[tick - 1]?.type).toBe('fulfilled'));
      expect(append.mock.calls.length).toBe(tick);
      if (tick === 1 || !recover) {
        expect(vi.mocked(writeFile).mock.calls.length).toBe(1);
        expect((await read()).at).toBe(initial.at);
      }
    }
    if (recover) {
      await vi.waitFor(async () => expect((await read()).at).not.toBe(initial.at));
      expect((await records(true))[0].writeErrors).toBe(1);
    } else expect((await records(true)).length).toBe(0);
  });

  it('publishes the current series heartbeat and freezes search counters at the seal boundary', async () => {
    vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '1');
    const {recordSearch} = await import('./bulkCapture');
    const readHeartbeat = async () => JSON.parse(await readFile(join(directory, '.heartbeat'), 'utf8'));
    await vi.waitFor(async () => expect((await readHeartbeat()).pid).toBe(process.pid));
    const initial = await readHeartbeat();
    const submit = () => recordSearch(() => ({
      route: 'GET /deces/api/v1/search', method: 'POST', endpoint: '/deces/_search', body: '{}', status: 200, engineMs: 1,
    }));
    submit();
    vi.advanceTimersByTime(30_000);
    submit();
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(2));
    const tick = (await records(true))[1];
    expect(initial.elapsedMs).toEqual(expect.any(Number));
    expect(tick.elapsedMs).toBeGreaterThanOrEqual(initial.elapsedMs);
    expect(tick).toMatchObject({type: 'stats', recordSeq: 2, series: initial.series,
      search: {eligible: 1, sampled: 1, writesOk: 1, since: initial.since}});
    await vi.waitFor(async () => expect((await readHeartbeat()).at).not.toBe(initial.at));
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
  });

  it('seals on schedule even while a bulk engine call remains outstanding', async () => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const append = vi.spyOn(BulkCaptureStorage.prototype, 'append');
    const {runBulkRequest} = await import('./runRequest');
    let finishEngine: () => void;
    msearch.mockImplementationOnce(() => new Promise(resolve => {
      finishEngine = () => resolve(response);
    }));
    const matching = runBulkRequest(request, undefined, true);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(1));
    expect(append).toHaveBeenCalledOnce();
    expect((await records(true))[0]).toMatchObject({type: 'stats', eligible: 1, writesOk: 0});
    finishEngine();
    await matching;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => expect(await records(true)).toHaveLength(3));
    expect((await records(true)).some(entry => entry.writesOk === 1)).toBe(true);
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
      msearch.mockResolvedValueOnce(response);
      const start = performance.now();
      await runBulkRequest({body: ndjson}, undefined, true);
      await drain();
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
  it.each([false, true])('fails closed after rotation EIO and recovers with maintenance=%s', async maintenance => {
    const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
    const storage = new BulkCaptureStorage(directory, 512, 512, 60_000);
    const first = 'a'.repeat(409) + '\n';
    const next = 'b'.repeat(409) + '\n';
    const eio = Object.assign(new Error('injected scan failure'), {code: 'EIO'});
    await storage.append(first, 410);
    vi.mocked(readdir).mockRejectedValueOnce(eio);
    await expect(storage.append(next, 410)).rejects.toBe(eio);
    const [sealed] = await readdir(directory);
    expect(sealed).toMatch(/\.ndjson$/);
    expect(await readFile(join(directory, sealed), 'utf8')).toBe(first);

    vi.mocked(lstat).mockRejectedValueOnce(eio);
    if (maintenance) {
      await expect(storage.seal()).rejects.toBe(eio);
      await storage.seal();
    } else {
      await expect(storage.append(next, 410)).rejects.toBe(eio);
    }
    expect(await readdir(directory)).toEqual([sealed]);

    await storage.append(next, 410);
    await storage.seal();
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    expect((await stat(join(directory, files[0]))).size).toBe(410);
    expect(await readFile(join(directory, files[0]), 'utf8')).toBe(next);
  });

  it('clamps an unsafe startup budget and leaves block and directory headroom with many small segments', async () => {
    vi.stubEnv('BACKEND_BULK_CAPTURE_MAX_BYTES', String(64 * 1024 * 1024));
    const segment = Buffer.alloc(16_385);
    for (let offset = 0; offset < 3500; offset += 32) {
      await Promise.all(Array.from({length: Math.min(32, 3500 - offset)}, (_, index) => {
        const name = `capture-${1_800_000_000_000 + offset + index}-00000000-0000-0000-0000-000000000000.ndjson`;
        return writeFile(join(directory, name), segment, {mode: 0o600});
      }));
    }
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_005_000);
    vi.stubEnv('BACKEND_CAPTURE_UNTIL', '2027-01-15T09:00:00Z');
    const {runBulkRequest} = await import('./runRequest');
    await runBulkRequest(request, undefined, true);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), {timeout: 5_000});
    const sizes = await Promise.all((await readdir(directory)).map(async name => (await stat(join(directory, name))).size));
    expect(sizes.filter(size => size === segment.length)).toHaveLength(Math.floor(29 * 1024 * 1024 / segment.length));
    const allocated = sizes.reduce((total, size) => total + Math.ceil(size / 4096) * 4096, 1024 * 1024);
    expect(allocated + 2 * 1024 * 1024).toBeLessThanOrEqual(48 * 1024 * 1024);
  });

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

  it('prunes a legacy oversized sealed segment before it can be exported', async () => {
    const {BulkCaptureStorage, maxCaptureBytes, maxSegmentBytes} = await import('./bulkCaptureStorage');
    const createdAt = Date.now();
    const legacy = `capture-${createdAt}-00000000-0000-0000-0000-000000000000.ndjson`;
    await writeFile(join(directory, legacy), Buffer.alloc(maxSegmentBytes + 1), {mode: 0o600});
    const storage = new BulkCaptureStorage(directory, maxCaptureBytes, maxSegmentBytes, 60_000);
    await storage.seal();
    expect(await readdir(directory)).toEqual([]);
  });
});
