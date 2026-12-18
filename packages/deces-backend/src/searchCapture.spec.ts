import { errors, UndiciConnection } from '@elastic/transport';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BodyResponse } from './models/body';
import { startSearchAccessLog } from './searchAccessLog';

const log = vi.hoisted(() => vi.fn());
vi.mock('./logger', () => ({default: {write: log}}));
const marker = 'synthetic-omitted';
const base = '/deces/api/v1';
const request = {query: {bool: {must: []}}, size: 1} as BodyResponse;
const response = {hits: {total: {value: 7}, hits: [{_source: {marker}}]}};
const reply = (body: unknown, statusCode = 200): any => Promise.resolve({
  statusCode, body: JSON.stringify(body),
  headers: {'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch', 'x-custom': marker},
});
const access = (path: string, method = 'GET') => startSearchAccessLog({
  locals: {}, req: {method, route: {path: base + path}, url: marker, headers: {authorization: marker},
    ip: marker, user: marker},
} as unknown as Response, 'id_lookup');

const entries: any[] = [];
const wire: any[] = [];
let send: ReturnType<typeof vi.spyOn>;
let append: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
  vi.stubEnv('BACKEND_CAPTURE_UNTIL', new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'));
  vi.stubEnv('BACKEND_BULK_CAPTURE_DIR', process.cwd() + '/node_modules/.mock-search-storage');
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '0');
  vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '1');
  vi.stubEnv('BACKEND_BULK_CAPTURE_ENVELOPE_BYTES', '131072');
  vi.stubEnv('ES_INDEX', 'deces');
  log.mockClear();
  entries.length = wire.length = 0;
  const {BulkCaptureStorage} = await import('./bulkCaptureStorage');
  vi.spyOn(BulkCaptureStorage.prototype, 'seal').mockResolvedValue();
  append = vi.spyOn(BulkCaptureStorage.prototype, 'append').mockImplementation((line, bytes) => {
    entries.push({...JSON.parse(line), byteMatch: Buffer.byteLength(line) === bytes});
    return Promise.resolve();
  });
  send = vi.spyOn(UndiciConnection.prototype, 'request').mockImplementation(params => {
    wire.push(params);
    return reply(response);
  });
});

afterEach(async () => {
  (await import('./elasticsearch')).resetClient();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const snapshot = async () => {
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.waitFor(() => expect(entries[entries.length - 1]?.type).toBe('stats'));
  return entries[entries.length - 1].search;
};

it.each([undefined, '0', '-1', '1.1', 'NaN'])('leaves searches unchanged at ratio %s', async ratio => {
  vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', ratio);
  const {runRequest} = await import('./runRequest');
  expect(await runRequest(request, '', access('/search'))).toEqual(response);
  expect(append).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('captures only the matched template and serialized engine fields, including scroll and msearch', async () => {
  const {runRequest, runBulkRequest} = await import('./runRequest');
  for (const [path, method] of [['/search', 'POST'], ['/id/:id', 'GET'], ['/agg', 'POST']]) {
    await runRequest(request, '', access(path, method));
  }
  await runRequest(request, '1m', access('/search'));
  await runRequest({scroll_id: 'cursor', scroll: '1m'}, '1m', access('/search'));
  send.mockImplementationOnce(params => {
    wire.push(params);
    return reply({responses: [response, response]});
  });
  const multi = {searches: [{index: 'deces'}, request, {index: 'deces'}, request]};
  await runBulkRequest(multi, access('/updated'));
  await runBulkRequest(multi, access('/updated'), true, true);
  await runRequest(request, '', access('/id/' + marker));
  const stats = await snapshot();
  expect(stats).toMatchObject({eligible: 6, writesOk: 6});
  expect(JSON.stringify(entries).includes(marker)).toBe(false);
  const paths = ['POST /search', 'GET /id/:id', 'POST /agg', 'GET /search', 'GET /search', 'GET /updated'];
  paths.forEach((path, i) => {
    const {method, path: endpoint, querystring, body} = wire[i];
    const {body: saved, ...fields} = entries[i];
    expect(saved === body).toBe(true);
    expect(fields).toEqual({
      v: 2, type: 'search', recordSeq: i + 1, seq: i + 1, series: entries[entries.length - 1].series, byteMatch: true,
      at: expect.stringMatching(/Z$/), engineMs: expect.any(Number), engine: expect.any(String),
      method, endpoint: endpoint + (querystring ? '?' + querystring : ''),
      ...(i === 4 && {cursorIn: expect.stringMatching(/^[a-f0-9]{64}$/)}),
      route: path.replace(' /', ' ' + base + '/'), status: 200, hits: i === 5 ? 14 : 7,
    });
  });
  expect(entries[3].endpoint).toContain('scroll=1m');
  expect(entries[4].endpoint).toBe('/_search/scroll');
  expect(entries[5].endpoint).toBe('/_msearch');
});

it('includes bodyless count and index metadata calls for version', async () => {
  const {StatusController} = await import('./controllers/status.controller');
  send.mockImplementationOnce(() => reply({count: 45})).mockImplementationOnce(() => reply({hits: {hits: []}}))
    .mockImplementationOnce(() => reply([]));
  await new StatusController().version();
  expect(await snapshot()).toMatchObject({eligible: 3, writesOk: 3});
  expect(entries[0]).toMatchObject({endpoint: '/deces/_count', body: '', method: 'GET', hits: 45});
  expect(entries[1].endpoint).toBe('/deces/_search');
  expect(entries[2].endpoint).toContain('/_cat/indices/deces?');
});

it('settles mixed retries before backoff across a minute boundary', async () => {
  const {getClient} = await import('./elasticsearch');
  const {searchOptions} = await import('./searchCapture');
  let now = Date.parse('2026-12-01T00:00:59.900Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  send.mockImplementationOnce(() => reply({hits: {total: 42}}, 503))
    .mockRejectedValueOnce(new errors.ConnectionError('synthetic'));
  const [options] = searchOptions('GET /deces/api/v1/search');
  await getClient().search({index: 'deces', body: request as any}, {
    ...options, retryBackoff: () => { now += 250; return 0.25; },
  });
  expect(await snapshot()).toMatchObject({eligible: 3, engineFailures: 2, writesOk: 3});
  expect(entries.slice(0, 3).map(e => e.status)).toEqual([503, 0, 200]);
  expect(entries[1].hits).toBeUndefined();
  expect(entries[1].engineMs).toBeLessThan(200);
  expect(entries.slice(0, 3).map(e => e.at.slice(14, 16))).toEqual(['00', '00', '01']);
});

it.each([undefined, 'invalid', '2099-02-30T00:00:00Z', '2099-01-01T00:00:00', '2000-01-01T00:00:00Z'])(
  'disables both streams for missing, invalid or expired cutoff %s', async until => {
    vi.stubEnv('BACKEND_CAPTURE_UNTIL', until);
    vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
    const {sampleBulkCapture, recordSearch} = await import('./bulkCapture');
    const project = vi.fn();
    recordSearch(project);
    expect(project).not.toHaveBeenCalled();
    expect(sampleBulkCapture()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

it('stops both streams and late bulk completions at the cutoff', async () => {
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  const capture = await import('./bulkCapture');
  expect(capture.sampleBulkCapture()).toBe(true);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(process.env.BACKEND_CAPTURE_UNTIL));
  const project = vi.fn();
  capture.recordSearch(project);
  capture.queueBulkCapture('{}\n{}\n', {responses: []} as any, project, Date.now(), 1);
  capture.recordBulkCompletion('a'.repeat(64), 1, true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(project).not.toHaveBeenCalled();
  expect(capture.sampleBulkCapture()).toBe(false);
  expect(append).not.toHaveBeenCalled();
});

it.each([
  ['1970-01-01T00:00:00Z', false], ['2027-01-02T02:00:00Z', true],
  ['2027-01-02T02:00:01Z', false], ['2099-01-01T00:00:00Z', false],
  ['2027-01-01T01:00:00.000Z', false], ['2027-01-01T01:00:00.123Z', false],
  ['2027-01-01T01:00:00+00:00', false], ['2027-01-01T24:00:00Z', false],
] as const)('bounds startup admission at fixed UTC for %s', async (until, enabled) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00Z'));
  vi.stubEnv('BACKEND_CAPTURE_UNTIL', until);
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  const capture = await import('./bulkCapture');
  expect(capture.sampleBulkCapture()).toBe(enabled);
  expect(capture.searchCaptureEnabled).toBe(enabled);
});

it.each(['UTC', 'monotonic'])('latches %s expiry despite a wall clock rollback', async clock => {
  const until = Date.parse(process.env.BACKEND_CAPTURE_UNTIL);
  const wall = vi.spyOn(Date, 'now').mockReturnValue(until - 1000);
  const monotonic = vi.spyOn(process.hrtime, 'bigint').mockReturnValue(0n);
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  const capture = await import('./bulkCapture');
  expect(capture.sampleBulkCapture()).toBe(true);
  if (clock === 'UTC') wall.mockReturnValue(until);
  else monotonic.mockReturnValue(1_000_000_000n);
  expect(capture.sampleBulkCapture()).toBe(false);
  wall.mockReturnValue(until - 2000);
  const read = vi.fn();
  capture.recordSearch(read);
  expect(read).not.toHaveBeenCalled();
  expect(capture.sampleBulkCapture()).toBe(false);
});

it('retires route options, request timing and maintenance after expiry', async () => {
  const {getClient, resetClient} = await import('./elasticsearch');
  const {searchOptions} = await import('./searchCapture');
  const route = 'GET /deces/api/v1/search';
  const [options] = searchOptions(route);
  const connection = getClient().connectionPool.connections[0];
  expect(connection.constructor).not.toBe(UndiciConnection);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(process.env.BACKEND_CAPTURE_UNTIL));
  expect(searchOptions(route)).toEqual([]);
  const timing = vi.spyOn(performance, 'now');
  await connection.request({method: 'POST', path: '/_search'}, options as any);
  expect(timing).not.toHaveBeenCalled();
  timing.mockRestore();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(vi.getTimerCount()).toBe(0);
  resetClient();
  expect(getClient().connectionPool.connections[0].constructor).toBe(UndiciConnection);
});

it('counts missing scroll identifiers as representation failures', async () => {
  const {recordSearch} = await import('./bulkCapture');
  for (const id of [undefined, '', '   ', 42]) {
    recordSearch(() => ({
      route: 'GET /deces/api/v1/search', method: 'POST', endpoint: '/_search/scroll',
      body: JSON.stringify({scroll_id: id}), status: 200, engineMs: 1,
    }));
  }
  expect(await snapshot()).toMatchObject({eligible: 4, representationFailures: 4, writesOk: 0});
});

it('links interleaved scroll attempts through rotations without copying response cursors', async () => {
  const {runRequest} = await import('./runRequest');
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    send.mockImplementationOnce(() => reply({...response, _scroll_id: id}));
  }
  const open = () => runRequest(request, '1m', access('/search'));
  const next = (id: string) => runRequest({scroll_id: id, scroll: '1m'}, '1m', access('/search'));
  await Promise.all([open(), open()]);
  await Promise.all([next('b'), next('a')]);
  await next('c');
  await snapshot();
  expect(entries.slice(0, 5).some(e => 'issuedCursor' in e || '_scroll_id' in e)).toBe(false);
  const digest = (id: string) => createHash('sha256').update(entries[0].series + '\0' + id).digest('hex');
  expect(entries.slice(0, 5).map(e => e.cursorOut)).toEqual(['a', 'b', 'c', 'd', 'e'].map(digest));
  expect(entries.slice(2, 5).map(e => e.cursorIn)).toEqual(['b', 'a', 'c'].map(digest));
});

it('skips hit projection above 1 MiB in UTF-8 while keeping large scroll links', async () => {
  const {runRequest} = await import('./runRequest');
  const large = {...response, padding: 'é'.repeat(524288), _scroll_id: 'cursor'};
  send.mockImplementation(() => reply(large));
  await Promise.all(Array.from({length: 4}, () => runRequest(request, '1m', access('/search'))));
  await snapshot();
  expect(entries.slice(0, 4).map(e => e.hits)).toEqual([null, null, null, null]);
  expect(entries[0].cursorOut).toMatch(/^[a-f0-9]{64}$/);
});

it('keeps each transport attempt when a search is retried', async () => {
  const {runRequest} = await import('./runRequest');
  send.mockImplementationOnce(() => reply({error: marker}, 503));
  expect(await runRequest(request, '', access('/search'))).toEqual(response);
  expect(await snapshot()).toMatchObject({eligible: 2, writesOk: 2, engineFailures: 1});
  expect(entries.slice(0, 2).map(entry => entry.status)).toEqual([503, 200]);
  expect(entries[0].body === entries[1].body).toBe(true);
  expect(JSON.stringify(entries).includes(marker)).toBe(false);
});

it('samples independently and counts representation, size and disk errors without changing responses', async () => {
  vi.stubEnv('BACKEND_SEARCH_CAPTURE_RATIO', '0.5');
  const {runRequest} = await import('./runRequest');
  const {recordSearch} = await import('./bulkCapture');
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.75);
  const skipped = vi.fn();
  recordSearch(skipped);
  expect(skipped).not.toHaveBeenCalled();
  random.mockReturnValue(0.25);
  recordSearch(() => { throw new Error(marker); });
  append.mockRejectedValueOnce(new Error(marker));
  expect(await runRequest(request, '', access('/search'))).toEqual(response);
  await runRequest({...request, _source: ['x'.repeat(140000)]}, '', access('/search'));
  send.mockImplementationOnce(() => reply({error: marker}, 400));
  expect((await runRequest(request, '', access('/search'))).status).toBe(500);
  expect(await snapshot()).toMatchObject({eligible: 5, sampled: 4, representationFailures: 1,
    oversizeDrops: 1, writeErrors: 1, engineFailures: 1, writesOk: 1});
  expect(entries[0].status).toBe(400);
  expect(JSON.stringify([entries, log.mock.calls]).includes(marker)).toBe(false);
});

it.runIf(global.gc)('releases interactive response objects behind a stalled writer', async () => {
  let resume: () => void;
  append.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const {recordSearch} = await import('./bulkCapture');
  const submit = () => {
    const result = {hits: [{_source: Buffer.alloc(1024 * 1024)}]};
    recordSearch(() => ({
      route: 'GET /deces/api/v1/search', method: 'POST', endpoint: '/_search', body: '{}',
      status: 200, hits: result.hits.length, engineMs: 1,
    }));
    return new WeakRef(result);
  };
  const refs = [submit(), submit()];
  await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
  global.gc();
  expect(refs.every(ref => !ref.deref())).toBe(true);
  resume();
  expect(await snapshot()).toMatchObject({eligible: 2, writesOk: 2});
});

it('limits queued bytes and preserves interactive sequence gaps under pressure', async () => {
  let resume: () => void;
  append.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const {recordSearch} = await import('./bulkCapture');
  const submit = (body: string) => recordSearch(() => ({
    route: 'GET /deces/api/v1/search', method: 'POST', endpoint: '/_search', body, status: 200, engineMs: 1,
  }));
  submit('é'.repeat(70_000));
  for (let i = 0; i < 18; i++) submit('x'.repeat(130_000));
  await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
  resume();
  expect(await snapshot()).toMatchObject({eligible: 19, oversizeDrops: 1, busySkips: 2, writesOk: 16});
  submit('{}');
  await vi.waitFor(() => expect(entries[entries.length - 1]?.seq).toBe(20));
  expect(entries[entries.length - 1]?.recordSeq).toBe(18);
});

it('bounds a stalled writer independently of CSV capacity without awaiting disk', async () => {
  vi.stubEnv('BACKEND_BULK_CAPTURE_RATIO', '1');
  let resume: () => void;
  append.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const {runRequest} = await import('./runRequest');
  const {sampleBulkCapture, recordBulkEngineFailure} = await import('./bulkCapture');
  for (let i = 0; i < 66; i++) expect(await runRequest(request, '', access('/search'))).toEqual(response);
  await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
  expect(sampleBulkCapture()).toBe(true);
  recordBulkEngineFailure(true);
  resume();
  expect(await snapshot()).toMatchObject({eligible: 66, busySkips: 2, writesOk: 64});
});
