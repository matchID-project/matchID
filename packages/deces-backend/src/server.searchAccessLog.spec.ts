import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClient, resolveConcreteIndex } from './elasticsearch';
import { QUERY_SHAPES } from './searchAccessLog';
import { app } from './server';
import { updatedFields } from './updatedIds';

const { search, scroll, msearch, writeLog } = vi.hoisted(() => ({
  search: vi.fn(), scroll: vi.fn(), msearch: vi.fn(), writeLog: vi.fn<(line: string) => void>(),
}));

vi.mock('./logger', () => ({ default: { write: writeLog } }));
vi.mock('./elasticsearch', () => ({
  getClient: vi.fn(() => ({ search, scroll, msearch })),
  resolveConcreteIndex: vi.fn(),
}));
vi.mock('./authentification', () => ({
  expressAuthentication: () => Promise.resolve({ user: 'test@example.test', scopes: ['admin'] }),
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
const engineResult = { took: 800, hits: { total: { value: 42 }, hits: [] } };

const loggedFields = () => {
  const lines = writeLog.mock.calls
    .map(([line]) => JSON.parse(line).backend as Record<string, unknown>)
    .filter(backend => backend.method !== undefined);
  expect(lines).toHaveLength(1);
  const shape = lines[0]['query-shape'];
  if (shape !== undefined) expect(QUERY_SHAPES).toContain(shape);
  return Object.fromEntries(Object.entries(lines[0]).filter(([key]) => fields.includes(key)));
};

describe('search fields in the JSON access log', () => {
  let clock: number;

  beforeEach(() => {
    clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    writeLog.mockClear();
    vi.stubEnv('SEARCH_ENGINE_LABEL', undefined);
    vi.mocked(getClient).mockClear();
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

  it('exports at most 24 distinct query shapes', () => {
    expect(QUERY_SHAPES.length).toBeLessThanOrEqual(24);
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

  it('classifies a full-text search as fuzzy by default', async () => {
    await api.get(`${base}/search`).query({ q: 'Example 17/04/1902' }).expect(200);
    expect(loggedFields()).toEqual({
      'query-shape': 'fulltext.fuzzy', engine: 'es', 'engine-time-ms': 1.2, hits: 42, page: 1, size: 20
    });
  });

  it('logs only labels and paging/engine numbers from a POST with personal values', async () => {
    vi.stubEnv('SEARCH_ENGINE_LABEL', 'surch');
    const personalValues = {
      firstName: 'Ari', lastName: 'Example', birthDate: '17/04/1902-21/06/1904', birthCity: 'Exampleville'
    };
    await api.post(`${base}/search`).send({
      ...personalValues, fuzzy: false, sort: [{ deathDate: 'asc' }], page: 3, size: 12
    }).expect(200);
    const logged = loggedFields();
    expect(logged).toEqual({
      'query-shape': 'name_date_place.exact.sorted', engine: 'surch', 'engine-time-ms': 1.2, hits: 42, page: 3, size: 12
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
    expect(loggedFields()).toEqual({ 'query-shape': 'id_lookup', engine: 'es', 'engine-time-ms': 1.2, hits: 42 });
    expect(JSON.stringify(loggedFields())).not.toContain(id);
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
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(loggedFields()).toEqual({ 'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 3.7, hits: 42, page: 1, size: 5 });
  });

  it('classifies a GET aggregation', async () => {
    search.mockResolvedValueOnce({ ...engineResult, aggregations: { birthCity: { buckets: [] } } });
    await api.get(`${base}/agg`).query({ aggs: ['birthCity'] }).expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'agg', engine: 'es', 'engine-time-ms': 0, hits: 42 });
  });

  it('sums POST aggregation engine calls without adding repeated hit totals', async () => {
    const first = { firstName: 'Ari', lastName: 'Example' };
    const last = { firstName: 'Ari', lastName: 'Sample' };
    search.mockImplementationOnce(() => {
      clock += 1.24;
      return Promise.resolve({ ...engineResult, aggregations: {
        firstName_count: { value: 1 }, lastName_count: { value: 2 },
        bucketResults: { buckets: [{ key: first, doc_count: 40 }, { key: last, doc_count: 2 }], after_key: last },
      } });
    }).mockImplementationOnce(() => {
      clock += 2.42;
      return Promise.resolve({ ...engineResult, aggregations: { bucketResults: { buckets: [] } } });
    });
    await api.post(`${base}/agg`).send({ aggs: ['firstName', 'lastName'] }).expect(200);
    expect(search).toHaveBeenCalledTimes(2);
    expect(loggedFields()).toEqual({ 'query-shape': 'agg', engine: 'es', 'engine-time-ms': 3.7, hits: 42 });
  });

  it('classifies a bulk CSV submission and times the index lookup', async () => {
    vi.spyOn(fs, 'createWriteStream').mockReturnValueOnce(new Writable({
      write: (_chunk, _encoding, done) => done(),
    }) as fs.WriteStream);
    vi.mocked(resolveConcreteIndex).mockImplementationOnce(() => {
      clock += 2.65;
      return Promise.resolve('deces');
    });
    await api.post(`${base}/search/csv`)
      .attach('fileName', Buffer.from('firstName\nAri\n'), { filename: 'people.csv', contentType: 'text/csv' })
      .expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'bulk_csv', engine: 'es', 'engine-time-ms': 2.7 });
  });

  it('omits hits after an engine error while recording time spent', async () => {
    search.mockImplementationOnce(() => {
      clock += 1.24;
      return Promise.reject(new Error('engine unavailable'));
    });
    writeLog.mockImplementationOnce(() => { clock += 10; });
    await api.get(`${base}/search`).query({ firstName: 'Ari' }).expect(200);
    expect(loggedFields()).toEqual({ 'query-shape': 'name_only.fuzzy', engine: 'es', 'engine-time-ms': 1.2, page: 1, size: 20 });
  });

  it('omits search fields on a non-search request', async () => {
    await api.get(`${base}/healthcheck`).expect(200);
    expect(loggedFields()).toEqual({});
    expect(getClient).not.toHaveBeenCalled();
  });
});
