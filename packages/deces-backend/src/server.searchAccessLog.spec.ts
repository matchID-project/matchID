/* eslint max-classes-per-file: ["error", 2] -- The engine and BullMQ each expose constructors. */
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import type { Response } from 'express';
import { sign } from 'jsonwebtoken';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUERY_SHAPES } from './searchAccessLog';
import { copyStats, resetCopyState } from './searchCopy';
import { app } from './server';
import { updatedFields } from './updatedIds';

const { search, scroll, msearch, getAlias, writeLog, authenticate } = vi.hoisted(() => {
  vi.stubEnv('SEARCH_ENGINE_LABEL', undefined);
  return {
    search: vi.fn(), scroll: vi.fn(), msearch: vi.fn(), getAlias: vi.fn(), writeLog: vi.fn<(line: string) => void>(),
    authenticate: vi.fn(),
  };
});

vi.mock('./logger', () => ({ default: { write: writeLog } }));
vi.mock('@elastic/elasticsearch', () => {
  class ClientMock {
    search = search;
    scroll = scroll;
    msearch = msearch;
    indices = { getAlias };
  }
  return { Client: ClientMock };
});
vi.mock('./authentification', () => ({
  expressAuthentication: authenticate,
}));
vi.mock('./wikidata', () => ({ wikidata: {} }));
vi.mock('./mail', async (importOriginal) => ({
  ...await importOriginal<typeof import('./mail')>(),
  sendJobUpdate: vi.fn(),
}));
vi.mock('bullmq', () => {
  class QueueMock {
    getJobs = () => Promise.resolve([]);
    add = vi.fn();
    on = vi.fn();
  }
  return { Queue: QueueMock, Worker: QueueMock, QueueEvents: QueueMock };
});

const api = supertest(app);
const base = '/deces/api/v1';
const fields = ['query-shape', 'engine', 'engine-time-ms', 'hits', 'page', 'size'];
const engineResult = { took: 800, _shards: { failed: 0 }, hits: { total: { value: 42, relation: 'eq' }, hits: [] } };
const partialResults = [
  ['failed shards', { ...engineResult, _shards: { failed: 1 } }],
  ['a lower-bound total', { ...engineResult, hits: { ...engineResult.hits, total: { value: 42, relation: 'gte' } } }],
] as const;
const firstCompositePage = () => {
  const first = { firstName: 'Ari', lastName: 'Example' };
  const last = { firstName: 'Ari', lastName: 'Sample' };
  return {
    ...engineResult,
    aggregations: {
      firstName_count: { value: 1 }, lastName_count: { value: 2 },
      bucketResults: { buckets: [{ key: first, doc_count: 40 }, { key: last, doc_count: 2 }], after_key: last },
    },
  };
};
const lastCompositeAggregation = { bucketResults: { buckets: [] } };

const accessRecord = () => {
  const lines = writeLog.mock.calls
    .map(([line]) => JSON.parse(line).backend as Record<string, unknown>)
    .filter(backend => backend.method !== undefined);
  expect(lines).toHaveLength(1);
  const shape = lines[0]['query-shape'];
  if (shape !== undefined) expect(QUERY_SHAPES).toContain(shape);
  return lines[0];
};

const loggedFields = () => Object.fromEntries(Object.entries(accessRecord()).filter(([key]) => fields.includes(key)));
const allLogs = () => writeLog.mock.calls.map(([line]) => JSON.parse(line).backend);
const accessFields = (method: string, url: string, status: number) => ({
  'remote-address': expect.any(String),
  'server-date': expect.any(String),
  'response-time': expect.any(Number),
  method,
  url,
  'http-version': '1.1',
  'status-code': status,
  'content-length': expect.any(Number),
});
const authenticatedFields = {user: 'dc582314dadc583d', maildomain: 'example.test'};
const useJwtAuth = async () => {
  const actual = await vi.importActual<typeof import('./authentification')>('./authentification');
  authenticate.mockImplementationOnce(actual.expressAuthentication);
  const key = 'access-log-test-key';
  vi.stubEnv('BACKEND_TOKEN_KEY', key);
  return key;
};

describe('search fields in the JSON access log', () => {
  let clock: number;

  beforeEach(() => {
    clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    writeLog.mockClear();
    authenticate.mockReset().mockResolvedValue({user: 'test@example.test', scopes: ['admin']});
    msearch.mockReset();
    getAlias.mockReset();
    search.mockReset().mockImplementation(() => {
      clock += 1.24;
      return Promise.resolve(engineResult);
    });
    scroll.mockReset().mockImplementation(() => {
      clock += 2.42;
      return Promise.resolve(engineResult);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('exports at most 30 distinct query shapes', () => {
    expect(QUERY_SHAPES.length).toBeLessThanOrEqual(30);
    expect(new Set(QUERY_SHAPES).size).toBe(QUERY_SHAPES.length);
  });

  describe.each([
    ['name_only', { lastName: 'Example' }],
    ['name_date', { firstName: 'Ari', lastSeenAliveDate: '17/04/1902' }],
    ['name_date_place', { firstName: 'Ari', deathDate: '17/04/1902', deathPostalCode: '01230' }],
    ['filtered', { birthCountry: 'Exampleland' }],
  ])('GET /search with a %s query', (shape, filters) => {
    it.each([
      ['fuzzy', {}],
      ['fuzzy.sorted', { sort: '[{"score":"desc"}]', page: 3 }],
      ['exact', { fuzzy: 'false', page: 2 }],
      ['exact.sorted', { fuzzy: 'false', sort: '[{"deathDate":"asc"}]' }],
    ])('logs the %s matching and sorting label', async (match, options) => {
      await api.get(`${base}/search`).query({ ...filters, ...options }).expect(200);
      expect(loggedFields()).toEqual({
        'query-shape': `${shape}.${match}`, engine: 'es', 'engine-time-ms': 1.2, hits: 42,
        page: 'page' in options ? options.page : 1, size: 20
      });
    });
  });

  it('classifies a fuzzy name and date range search with a sort', async () => {
    await api.get(`${base}/search`).query({
      firstName: 'Ari', birthDate: '17/04/1902-21/06/1904', fuzzy: 'true', sort: '[{"deathDate":"asc"}]'
    }).expect(200);
    expect(loggedFields()['query-shape']).toBe('name_date.fuzzy.sorted');
  });

  it('classifies a surname and birth year with an emitted source filter as filtered', async () => {
    await api.get(`${base}/search`).query({
      lastName: 'Example', birthDate: '1987', source: '2021-m02', fuzzy: 'false',
    }).expect(200);
    expect(JSON.stringify(search.mock.calls[0][0].body.query)).toContain('"SOURCE"');
    expect(loggedFields()['query-shape']).toBe('filtered.exact');
  });

  it.each([
    [{ sex: 'F' }, { match: { SEXE: 'F' } }],
    [{ birthDate: '1902' }, { prefix: { DATE_NAISSANCE: '1902' } }],
    [{ birthDate: '17/04/1902-21/06/1904' }, { range: { DATE_NAISSANCE: { gte: '19020417', lte: '19040621' } } }],
  ])('classifies %j by the emitted non-fuzzy clause', async (filters, clause) => {
    await api.get(`${base}/search`).query({ ...filters, fuzzy: 'true' }).expect(200);
    expect(search.mock.calls[0][0].body.query.bool.must[0].function_score.query.bool.must).toEqual([clause]);
    expect(loggedFields()['query-shape']).toBe('filtered.exact');
  });

  it('logs a complete structured date as fuzzy when the builder emits a fuzzy clause', async () => {
    await api.get(`${base}/search`).query({ birthDate: '17/04/1902' }).expect(200);
    expect(JSON.stringify(search.mock.calls[0][0].body.query)).toContain('"fuzziness":"auto"');
    expect(loggedFields()['query-shape']).toBe('filtered.fuzzy');
  });

  it('classifies a full-text search as fuzzy by default', async () => {
    await api.get(`${base}/search`).query({ q: 'Example 17/04/1902' }).expect(200);
    expect(loggedFields()).toEqual({
      'query-shape': 'fulltext.fuzzy', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 1, size: 20
    });
  });

  it.each([
    [undefined, 'fulltext.match_all'],
    ['[{"score":"desc"}]', 'fulltext.match_all.sorted'],
  ])('classifies unrecognized full text with sort %s without logging the expression', async (sort, shape) => {
    const q = '1902';
    await api.get(`${base}/search`).query(sort ? { q, sort } : { q }).expect(200);
    expect(search.mock.calls[0][0].body.query.bool.must).toEqual([{ match_all: {} }]);
    const logged = loggedFields();
    expect(logged['query-shape']).toBe(shape);
    expect(JSON.stringify(logged)).not.toContain(q);
  });

  it.each(['get', 'post'] as const)('omits the sorted suffix for an empty effective %s sort', async method => {
    const path = `${base}/search`;
    const response = method === 'get'
      ? api.get(path).query({ lastName: 'Example', sort: '[{}]' })
      : api.post(path).send({ lastName: 'Example', sort: [{}] });
    await response.expect(200);
    expect(search.mock.calls[0][0].body.sort).toEqual([]);
    expect(loggedFields()['query-shape']).toBe('name_only.fuzzy');
  });

  it.each([
    [undefined, 'es'], ['es', 'es'], ['surch', 'surch'], ['unexpected-engine', 'unknown'], ['', 'unknown']
  ])('validates the engine label %j once when the module loads', async (configured, expected) => {
    vi.stubEnv('SEARCH_ENGINE_LABEL', configured);
    vi.resetModules();
    const { startSearchAccessLog } = await import('./searchAccessLog');
    vi.stubEnv('SEARCH_ENGINE_LABEL', 'changed-after-startup');
    const logged = startSearchAccessLog({ locals: {} } as Response, 'agg');
    expect(logged?.engine).toBe(expected);
  });

  it('logs only labels and paging/engine numbers from a POST with personal values', async () => {
    const personalValues = {
      firstName: 'Ari', lastName: 'Example', birthDate: '17/04/1902-21/06/1904', birthCity: 'Exampleville'
    };
    await api.post(`${base}/search`).send({
      ...personalValues, fuzzy: false, sort: [{ deathDate: 'asc' }], page: 3, size: 12
    }).expect(200);
    const logged = accessRecord();
    expect(logged).toEqual({
      ...accessFields('POST', `${base}/search`, 200),
      ...authenticatedFields,
      'query-shape': 'name_date_place.exact.sorted', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 3, size: 12
    });
    const serialized = JSON.stringify(logged);
    for (const value of [...Object.values(personalValues), ...personalValues.birthDate.split('-'), 'deathDate']) {
      expect(serialized).not.toContain(value);
    }
  });

  it('logs sorted full text as fuzzy and keeps the search expression out of the new fields', async () => {
    const q = 'Ari Example 17/04/1902';
    await api.post(`${base}/search`).send({ q, fuzzy: false, sort: [{ deathDate: 'asc' }], page: 2 }).expect(200);
    const logged = loggedFields();
    expect(logged).toEqual({
      'query-shape': 'fulltext.fuzzy.sorted', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 2, size: 20
    });
    expect(JSON.stringify(search.mock.calls[0][0].body.query)).toContain('"fuzziness":"auto"');
    const serialized = JSON.stringify(logged);
    for (const token of q.split(' ')) expect(serialized).not.toContain(token);
  });

  it('classifies an ID lookup without logging its ID', async () => {
    const id = 'private-person-id';
    await api.get(`${base}/id/${id}`).expect(200);
    expect(accessRecord()).toEqual({
      ...accessFields('GET', `${base}/id/:id`, 200),
      'query-shape': 'id_lookup', engine: 'es', 'engine-time-ms': 1.2, hits: 42,
    });
    expect(JSON.stringify(accessRecord())).not.toContain(id);
  });

  it('logs the complete GET access record with a browser family and validated addresses', async () => {
    const marker = 'PrivateSearchMarker';
    await api.get(`${base}/search`).query({firstName: marker, birthDate: '17/04/1902'})
      .set('Referer', `https://example.test/search?q=${marker}`)
      .set('User-Agent', 'Mozilla/5.0 Chrome/137.0 Safari/537.36')
      .set('X-Forwarded-For', '192.0.2.10, 2001:db8::11')
      .auth('test-user', 'test-password')
      .expect(200);
    expect(accessRecord()).toEqual({
      ...accessFields('GET', `${base}/search`, 200),
      'remote-address': '192.0.2.10',
      'forwarded-address': '192.0.2.10, 2001:db8::11',
      'user-agent': 'Chrome',
      ...authenticatedFields,
      'query-shape': 'name_date.fuzzy', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 1, size: 20,
    });
    expect(JSON.stringify(allLogs())).not.toMatch(/PrivateSearchMarker|1902|test-user|Mozilla/);
  });

  it('keeps a rejected Basic username and personal header text out of the whole access record', async () => {
    await useJwtAuth();
    const name = 'Private Person';
    const url = 'https://example.test/search?q=PrivateQuery';
    const marker = `${name} ${url}`;
    await api.get(`${base}/queue/jobs`).query({jobId: marker}).auth(marker, 'password')
      .set('Referer', url)
      .set('User-Agent', `Firefox/137.0 ${marker}`)
      .set('X-Forwarded-For', `${marker}, fe80::1%PrivateZone, 2001:db8::2, 999.1.2.3`)
      .expect(422, {message: 'jwt malformed'});
    expect(accessRecord()).toEqual({
      ...accessFields('GET', `${base}/queue/:queueName`, 422),
      'remote-address': '::ffff:127.0.0.1',
      'forwarded-address': '2001:db8::2',
      'user-agent': 'Firefox',
    });
    expect(JSON.stringify(allLogs())).not.toMatch(/Private|example\.test|999\.1\.2\.3|fe80/);
  });

  it.each(['Private Person https://example.test/?q=PrivateQuery', 'alice@example.test/path?q=PrivateQuery'])(
    'keeps only the account hash for a JWT username without a valid mail domain', async user => {
      const key = await useJwtAuth();
      const token = sign({user, scopes: ['user']}, key);
      await api.get(`${base}/search`).query({firstName: 'Ari'}).set('Authorization', `Bearer ${token}`).expect(200);
      expect(accessRecord()).toEqual({
        ...accessFields('GET', `${base}/search`, 200),
        user: createHash('sha256').update(user).digest('hex').slice(0, 16),
        'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 1, size: 20,
      });
      expect(JSON.stringify(allLogs())).not.toMatch(/Private|alice|example\.test/);
    },
  );

  it.each(['nbf', 'exp'])('returns the fixed invalid %s claim diagnostic for a signed JWT', async claim => {
    const key = await useJwtAuth();
    // Signing a JSON string bypasses sign()'s claim type checks while still signing the same payload.
    const token = sign(JSON.stringify({user: 'test@example.test', scopes: ['user'], [claim]: 'PrivateTimeClaim'}), key);
    await api.get(`${base}/queue/jobs`).set('Authorization', `Bearer ${token}`)
      .expect(422, {message: `invalid ${claim} value`});
    expect(JSON.stringify(allLogs())).not.toContain('PrivateTimeClaim');
  });

  it('returns and logs field names and fixed codes for a rejected comparison cell', async () => {
    const marker = 'PrivateCompareCell';
    const {body} = await api.post(`${base}/compare`).send({
      personA: {firstName: 'Example', sex: marker}, personB: {}, params: {},
    }).expect(422);
    const details = [{field: 'requestBody.personA.sex', code: 'INVALID_FIELD'}];
    expect(body).toEqual({message: 'Validation Failed', code: 'VALIDATION_FAILED', details});
    expect(allLogs()).toEqual([
      {'server-date': expect.any(String), code: 'VALIDATION_FAILED', path: `${base}/compare`, details},
      accessFields('POST', `${base}/compare`, 422),
    ]);
    expect(JSON.stringify({body, logs: allLogs()})).not.toContain(marker);
  });

  it('returns and logs a fixed 500 response for unexpected exceptions', async () => {
    const marker = 'PrivateUnexpectedError';
    search.mockResolvedValueOnce({get hits() { throw new Error(marker); }});
    const {body} = await api.get(`${base}/search`).query({firstName: marker}).expect(500);
    expect(body).toEqual({message: 'Internal Server Error', code: 'INTERNAL_SERVER_ERROR'});
    expect(allLogs()).toEqual([
      {'server-date': expect.any(String), code: 'INTERNAL_SERVER_ERROR', path: `${base}/search`},
      {...accessFields('GET', `${base}/search`, 500),
        ...authenticatedFields,
        'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 0, page: 1, size: 20},
    ]);
    expect(JSON.stringify({body, logs: allLogs()})).not.toContain(marker);
  });

  it.each([['get', 'search'], ['post', 'search'], ['get', 'agg'], ['post', 'agg']] as const)(
    'returns field-only validation errors for %s /%s', async (method, route) => {
    const marker = 'PrivateInvalidDate';
    const params = {birthDate: marker, ...(route === 'agg' && {aggs: ['birthCity']})};
    const validationRequest = api[method](`${base}/${route}`);
    const {body, text} = await (method === 'get' ? validationRequest.query(params) : validationRequest.send(params)).expect(400);
    expect(body).toEqual({msg: ['invalid birthDate'], details: [{field: 'birthDate', code: 'INVALID_FIELD'}]});
    expect(text).not.toContain(marker);
    expect(search).not.toHaveBeenCalled();
    expect(JSON.stringify({body, logs: allLogs()})).not.toContain(marker);
  });

  it('classifies /updated as a batch of ID lookups and counts the returned hits', async () => {
    updatedFields['first-id'] = [];
    updatedFields['second-id'] = [];
    msearch.mockImplementationOnce(() => {
      clock += 3.47;
      return Promise.resolve({ responses: [engineResult, { hits: { total: 2, hits: [] } }] });
    });
    try {
      await api.get(`${base}/updated`).expect(200);
      expect(loggedFields()).toEqual({ 'query-shape': 'id_lookup', engine: 'es', 'engine-time-ms': 3.5, hits: 44 });
    } finally {
      delete updatedFields['first-id'];
      delete updatedFields['second-id'];
    }
  });

  it.each(partialResults)('omits hits when one batch item has %s', async (_reason, partial) => {
    updatedFields['first-id'] = [];
    updatedFields['second-id'] = [];
    msearch.mockResolvedValueOnce({ responses: [engineResult, partial] });
    try {
      await api.get(`${base}/updated`).expect(200);
      expect(loggedFields()).not.toHaveProperty('hits');
    } finally {
      delete updatedFields['first-id'];
      delete updatedFields['second-id'];
    }
  });

  it.each(partialResults)('omits hits from a search with %s', async (_reason, partial) => {
    search.mockResolvedValueOnce(partial);
    const result = await api.get(`${base}/search`).query({ firstName: 'Ari' }).expect(200);
    expect(result.body.response.total).toBe(42);
    expect(loggedFields()).not.toHaveProperty('hits');
  });

  it('classifies scroll continuation without logging its cursor', async () => {
    await api.get(`${base}/search`).query({ scroll: '1m', scrollId: 'private-cursor' }).expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'scroll_next_page', engine: 'es', 'engine-time-ms': 2.4, hits: 42 });
    expect(scroll).toHaveBeenCalledWith({ scroll: '1m', scroll_id: 'private-cursor' });
  });

  it('sums search CSV engine calls and counts the hit total once', async () => {
    search.mockImplementationOnce(() => {
      clock += 1.24;
      const hit = { _score: 1, _source: { UID: 'fake-id', PRENOMS: 'Ari', NOM: 'Example', DATE_NAISSANCE: '19020417', DATE_DECES: '19820417' } };
      return Promise.resolve({ ...engineResult, _scroll_id: 'cursor', hits: { ...engineResult.hits, hits: [hit] } });
    });
    const response = await api.post(`${base}/search`).set('Accept', 'text/csv').send({ firstName: 'Ari', size: 5 });
    expect(response.status, response.text).toBe(200);
    expect(search.mock.calls[0][0].body.size).toBe(1000);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(loggedFields()).toEqual({ 'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 3.7, hits: 42, page: 1, size: 1000 });
  });

  it('classifies a GET aggregation', async () => {
    search.mockResolvedValueOnce({ ...engineResult, aggregations: { birthCity: { buckets: [] } } });
    await api.get(`${base}/agg`).query({ aggs: ['birthCity'] }).expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'agg', engine: 'es', 'engine-time-ms': 0, hits: 42 });
  });

  it.each([
    ['both complete', engineResult, engineResult, 42],
    ['first partial', partialResults[0][1], engineResult, undefined],
    ['last partial', engineResult, partialResults[1][1], undefined],
  ] as const)('sums aggregation times and checks all hit totals (%s)', async (_case, first, last, hits) => {
    search.mockImplementationOnce(() => {
      clock += 1.24;
      return Promise.resolve({ ...firstCompositePage(), ...first });
    }).mockImplementationOnce(() => {
      clock += 2.42;
      return Promise.resolve({ ...last, aggregations: lastCompositeAggregation });
    });
    await api.post(`${base}/agg`).send({ aggs: ['firstName', 'lastName'] }).expect(200);
    expect(search).toHaveBeenCalledTimes(2);
    const logged = loggedFields();
    expect(logged).toMatchObject({ 'query-shape': 'agg', engine: 'es', 'engine-time-ms': 3.7 });
    if (hits === undefined) expect(logged).not.toHaveProperty('hits');
    else expect(logged.hits).toBe(hits);
  });

  it('logs only completed engine calls when a composite aggregation client disconnects', async () => {
    let finishLastPage: () => void;
    const lastPage = new Promise(resolve => {
      finishLastPage = () => {
        clock += 50;
        resolve({ ...engineResult, aggregations: lastCompositeAggregation });
      };
    });
    search.mockImplementationOnce(() => {
      clock += 5;
      return Promise.resolve(firstCompositePage());
    }).mockReturnValueOnce(lastPage);
    const accessLogged = new Promise<void>(resolve => {
      writeLog.mockImplementationOnce(() => resolve());
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve, reject) => {
        const client = request({
          host: '127.0.0.1', port, path: `${base}/agg`, method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }, response => {
          response.once('data', () => {
            client.destroy();
            resolve();
          });
        });
        client.once('error', reject);
        client.end(JSON.stringify({ aggs: ['firstName', 'lastName'] }));
      });
      await accessLogged;
      expect(search).toHaveBeenCalledTimes(2);
      expect(loggedFields()).toEqual({ 'query-shape': 'agg', engine: 'es', 'engine-time-ms': 5, hits: 42 });
    } finally {
      finishLastPage();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(writeLog).toHaveBeenCalledOnce();
  });

  it.each([false, true])('times only the alias lookup during bulk CSV submission (failure: %s)', async (failed) => {
    vi.spyOn(fs, 'createWriteStream').mockReturnValueOnce(new Writable({
      write: (_chunk, _encoding, done) => done(),
    }) as fs.WriteStream);
    getAlias.mockImplementationOnce(() => {
      clock += 2.65;
      return failed ? Promise.reject(new Error('alias missing')) : Promise.resolve({ deces: {} });
    });
    if (failed) writeLog.mockImplementationOnce(() => { clock += 20; });
    await api.post(`${base}/search/csv`)
      .attach('fileName', Buffer.from('firstName\nAri\n'), { filename: 'people.csv', contentType: 'text/csv' })
      .expect(200);
    expect(getAlias).toHaveBeenCalledOnce();
    if (failed) expect(writeLog.mock.calls[0][0]).toContain('using configured index');
    expect(loggedFields()).toEqual({ 'query-shape': 'bulk_csv', engine: 'es', 'engine-time-ms': 2.7 });
  });

  it('omits hits after an engine error while recording time spent', async () => {
    const marker = 'PrivateEngineRejection';
    search.mockImplementationOnce(() => {
      clock += 1.24;
      return Promise.reject(new Error(marker));
    });
    writeLog.mockImplementationOnce(() => { clock += 10; });
    const result = await api.get(`${base}/search`).query({ firstName: marker }).expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 1.2, page: 1, size: 20 });
    expect(allLogs()[0]).toEqual({
      'server-date': expect.any(String),
      code: 'SEARCH_ENGINE_REQUEST_FAILED',
      msg: 'Elasticsearch request failed during search',
    });
    expect(result.body.response.total).toBe(0);
    expect(JSON.stringify({logs: allLogs(), response: result.body})).not.toContain(marker);
  });

  it('serves /search from surch and keeps other routes on Elasticsearch', async () => {
    vi.stubEnv('SURCH_BASE_URL', 'http://surch.example.test');
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '100');
    const surch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ ...engineResult, _scroll_id: 'raw' })));
    vi.stubGlobal('fetch', surch);
    try {
      const result = await api.post(`${base}/search`).send({ firstName: 'Ari', scroll: '1m' }).expect(200);
      expect(result.body.response).toMatchObject({ total: 42, scrollId: 'surch:1:raw' });
      expect(accessRecord()).toMatchObject({ engine: 'surch', hits: 42, 'correlation-id': expect.any(String) });
      expect(search).not.toHaveBeenCalled();

      await api.get(`${base}/id/abcdefghijkl`).expect(200);
      await api.post(`${base}/search`).set('Accept', 'text/csv').send({ firstName: 'Ari' }).expect(200);
      expect(search).toHaveBeenCalledTimes(2);
      expect(surch).toHaveBeenCalledOnce();

      const stats = await api.get(`${base}/search-split`).expect(200);
      expect(authenticate).toHaveBeenLastCalledWith(expect.anything(), 'jwt', ['admin'], expect.anything());
      expect(stats.body).toMatchObject({ served: { es: 0, surch: 1 }, surchShare: 1 });
      // Searches from the previous tests are counted too.
      expect(stats.body.byShape).toEqual({
        dateNaissance: expect.any(Number), dateDeces: expect.any(Number), noDate: expect.any(Number),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('changes the share of copied searches without a restart, for administrators only', async () => {
    const copy = `${base}/search-split/copy`;
    await api.put(copy).send({ percent: 5 }).expect(409);
    vi.stubEnv('SURCH_BASE_URL', 'http://surch.example.test');
    for (const percent of [-1, 101, 2.5, 'all', null]) await api.put(copy).send({ percent }).expect(422);
    const surch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(engineResult)));
    vi.stubGlobal('fetch', surch);
    try {
      expect((await api.put(copy).send({ percent: 100 }).expect(200)).body).toMatchObject({ percent: 100, percentSource: 'runtime' });
      expect(authenticate).toHaveBeenLastCalledWith(expect.anything(), 'jwt', ['admin'], expect.anything());
      const result = await api.post(`${base}/search`).send({ firstName: 'Ari' }).expect(200);
      expect(result.body.response.total).toBe(42);
      expect(surch).toHaveBeenCalledOnce();
      // Cutting off works even when the settings are gone.
      vi.stubEnv('SURCH_BASE_URL', '');
      await api.put(copy).send({ percent: 0 }).expect(200);
      vi.stubEnv('SURCH_BASE_URL', 'http://surch.example.test');
      await api.post(`${base}/search`).send({ firstName: 'Ari' }).expect(200);
      expect(surch).toHaveBeenCalledOnce();
      const { userResponseMs } = (await api.get(`${base}/search-split`).expect(200)).body.copy;
      expect(userResponseMs.copied.count).toBe(1);
      expect(userResponseMs.copyOff.count).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Last on purpose: enabling the copy here would add to the served and copied counters the tests above read.
  it('omits connection data from search logs while the copy is on', async () => {
    resetCopyState();
    vi.stubEnv('SURCH_BASE_URL', 'http://127.0.0.1:9');
    vi.stubEnv('SURCH_COPY_PERCENT', '100');
    await api.get(`${base}/search`).query({ firstName: 'Ari' })
      .set('X-Forwarded-For', '192.0.2.10').auth('test-user', 'test-password').expect(200);
    const logged = accessRecord();
    for (const field of ['remote-address', 'forwarded-address', 'user', 'maildomain']) {
      expect(logged).not.toHaveProperty(field);
    }
    expect(logged).toMatchObject({
      'query-shape': 'name_only.fuzzy', engine: 'es', hits: 42, page: 1, size: 20,
    });
  });

  it('counts CSV search responses in the copied user times while the copy is on', async () => {
    resetCopyState();
    vi.stubEnv('SURCH_BASE_URL', 'http://127.0.0.1:9');
    vi.stubEnv('SURCH_COPY_PERCENT', '100');
    const before = copyStats().userResponseMs.copied.count;
    await api.post(`${base}/search`).set('Accept', 'text/csv').send({ firstName: 'Ari', size: 5 }).expect(200);
    await vi.waitFor(() => expect(copyStats().userResponseMs.copied.count).toBe(before + 1));
  });

  it('omits search fields on a non-search request', async () => {
    await api.get(`${base}/healthcheck`).expect(200);
    expect(loggedFields()).toEqual({});
    expect(search).not.toHaveBeenCalled();
    expect(scroll).not.toHaveBeenCalled();
    expect(msearch).not.toHaveBeenCalled();
    expect(getAlias).not.toHaveBeenCalled();
  });
});
