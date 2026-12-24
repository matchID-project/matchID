import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest } from './buildRequest';
import type { BodyResponse } from './models/body';
import { RequestInput } from './models/requestInput';
import type { SearchAccessLog } from './searchAccessLog';
import { chooseBackend, readSplitConfig, resetSplitState, runSearchRequest, searchBucket, splitStats } from './searchSplit';

const { search, scroll, writeLog } = vi.hoisted(() => ({
  search: vi.fn(), scroll: vi.fn(), writeLog: vi.fn<(line: string) => void>(),
}));
vi.mock('./logger', () => ({ default: { write: writeLog } }));
vi.mock('./elasticsearch', () => ({ getClient: () => ({ search, scroll }) }));

type Reply = {status?: number; json?: unknown; text?: string; hang?: boolean};

const page = (uids: string[], scrollId?: string) => ({
  took: 1,
  _shards: { failed: 0 },
  hits: { total: { value: 42, relation: 'eq' }, max_score: 1, hits: uids.map(UID => ({ _id: UID, _score: 1, _source: { UID } })) },
  ...(scrollId ? { _scroll_id: scrollId } : {}),
});
const bodyFor = (params: Record<string, unknown>) => buildRequest(new RequestInput(params)) as BodyResponse;
const body = bodyFor({ q: 'Georges Pompidou' });
// Full-text search ignores words without letters, so names must differ by their letters.
const fullName = (i: number) => `jean ${[i, i / 26, i / 676].map(n => String.fromCharCode(97 + Math.floor(n) % 26)).join('')}`;
const ids = (result: any) => result.hits.hits.map((hit: any) => hit._source.UID);
const logs = (code: string) => writeLog.mock.calls.map(([line]) => JSON.parse(line).backend).filter(line => line.code === code);

let server: Server;
let surchRequests: {url: string; body: any}[];
let reply: () => Reply;

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      surchRequests.push({ url: req.url, body: JSON.parse(data) });
      const { status = 200, json, text, hang } = reply();
      if (hang) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text ?? JSON.stringify(json));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  resetSplitState();
  surchRequests = [];
  reply = () => ({ json: page(['surch-1', 'surch-2']) });
  writeLog.mockReset();
  search.mockReset().mockImplementation(() => Promise.resolve(page(['es-1', 'es-2'])));
  scroll.mockReset();
  for (const name of [
    'SURCH_SHADOW', 'SURCH_TIMEOUT_MS', 'SURCH_SHADOW_TIMEOUT_MS', 'SURCH_SHADOW_LOG_IDS',
    'SURCH_BREAKER', 'SURCH_BREAKER_THRESHOLD', 'SURCH_BREAKER_WINDOW_MS', 'SURCH_BREAKER_OPEN_MS',
  ]) vi.stubEnv(name, '');
  vi.stubEnv('SURCH_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  vi.stubEnv('SURCH_TRAFFIC_PERCENT', '100');
});

afterEach(() => vi.unstubAllEnvs());

describe('routing', () => {
  const queries = Array.from({ length: 2000 }, (_, i) => bodyFor({ q: fullName(i) }).query);

  it('sends the same normalized query to the same backend', () => {
    const bucket = searchBucket(body.query);
    expect(searchBucket(bodyFor({ q: '  GEORGES   pompidou ' }).query)).toBe(bucket);
    expect(searchBucket(bodyFor({ q: 'Géorges Pompidou' }).query)).toBe(bucket);
    expect(searchBucket(bodyFor({ q: 'Georges Pompidou', page: 3, size: 50, sort: '[{"deathDate":"asc"}]' }).query)).toBe(bucket);
    const choices = Array.from({ length: 20 }, () => chooseBackend(body.query, 50));
    expect(new Set(choices).size).toBe(1);
  });

  it('uses only Elasticsearch at 0 and only surch at 100', () => {
    expect(queries.every(query => chooseBackend(query, 0) === 'es')).toBe(true);
    expect(queries.every(query => chooseBackend(query, 100) === 'surch')).toBe(true);
  });

  it.each([1, 10, 50])('assigns about %i percent of queries to surch, and keeps them there at a higher percentage', percent => {
    const selected = queries.filter(query => chooseBackend(query, percent) === 'surch');
    expect(Math.abs(selected.length / queries.length * 100 - percent)).toBeLessThan(5);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every(query => chooseBackend(query, percent + 10) === 'surch')).toBe(true);
  });

  it('serves each query from the backend selected for it', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '50');
    const bodies = Array.from({ length: 20 }, (_, i) => bodyFor({ q: fullName(i) }));
    for (const item of bodies) {
      const expected = chooseBackend(item.query, 50);
      for (let i = 0; i < 2; i++) expect(ids(await runSearchRequest(item, ''))[0]).toBe(`${expected}-1`);
    }
    const { served } = splitStats();
    expect(served.es + served.surch).toBe(40);
    expect(served.surch).toBeGreaterThan(0);
    expect(served.es).toBeGreaterThan(0);
  });

  it('applies a return to 0 on the next request', async () => {
    expect(ids(await runSearchRequest(body, ''))).toEqual(['surch-1', 'surch-2']);
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    expect(ids(await runSearchRequest(body, ''))).toEqual(['es-1', 'es-2']);
    expect(surchRequests).toHaveLength(1);
  });

  it('sends the unchanged query to surch and labels the access log', async () => {
    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    await runSearchRequest(body, '', accessLog);
    expect(surchRequests).toEqual([{ url: '/deces/_search', body: JSON.parse(JSON.stringify(body)) }]);
    expect(accessLog).toMatchObject({ engine: 'surch', hits: 42, correlationId: expect.any(String), engineTimeMs: expect.any(Number) });
    expect(search).not.toHaveBeenCalled();
  });
});

describe('configuration', () => {
  it.each([
    ['SURCH_TRAFFIC_PERCENT', '101'], ['SURCH_TRAFFIC_PERCENT', '-1'], ['SURCH_TRAFFIC_PERCENT', '12.5'],
    ['SURCH_TRAFFIC_PERCENT', 'half'], ['SURCH_BASE_URL', ''], ['SURCH_BASE_URL', 'surch:9200'],
    ['SURCH_BASE_URL', 'http://user:PrivateValue@surch:9200'], ['SURCH_SHADOW', 'yes'], ['SURCH_TIMEOUT_MS', '0'],
    ['SURCH_SHADOW_LOG_IDS', 'yes'], ['SURCH_BREAKER', 'off'], ['SURCH_BREAKER_THRESHOLD', '0'],
    ['SURCH_BREAKER_WINDOW_MS', '1m'], ['SURCH_BREAKER_OPEN_MS', '-1'],
  ])('uses only Elasticsearch and warns once when %s is "%s"', async (name, value) => {
    vi.stubEnv(name, value);
    for (let i = 0; i < 3; i++) expect(ids(await runSearchRequest(body, ''))).toEqual(['es-1', 'es-2']);
    expect(surchRequests).toHaveLength(0);
    const warnings = logs('SURCH_SPLIT_CONFIG_INVALID');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: 'warning', msg: expect.stringContaining(name) });
    expect(JSON.stringify(writeLog.mock.calls)).not.toContain('PrivateValue');
  });

  it('is disabled without a warning by default', () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', undefined);
    vi.stubEnv('SURCH_BASE_URL', undefined);
    expect(readSplitConfig()).toMatchObject({ baseUrl: '', percent: 0, shadow: false });
    expect(writeLog).not.toHaveBeenCalled();
    expect(splitStats().breakerState).toBe('disabled');
  });

  it('enables the circuit breaker and omits person ids by default', () => {
    expect(readSplitConfig()).toMatchObject({
      breaker: true, breakerThreshold: 10, breakerWindowMs: 60000, breakerOpenMs: 30000, shadowLogIds: false,
    });
  });
});

describe('fallback to Elasticsearch', () => {
  it.each<[string, Reply]>([
    ['http_503', { status: 503, json: {} }],
    ['http_429', { status: 429, json: {} }],
    ['invalid_response', { text: 'not json' }],
    ['invalid_response', { json: { hits: { total: 3, hits: [] } } }],
    ['invalid_response', { json: { hits: { total: { value: 1 }, hits: [{ _id: 'a' }] } } }],
    ['partial_response', { json: { ...page(['a']), _shards: { failed: 1 } } }],
    ['partial_response', { json: { ...page(['a']), timed_out: true } }],
    ['timeout', { hang: true }],
  ])('answers after a surch failure (%s)', async (reason, failure) => {
    vi.stubEnv('SURCH_TIMEOUT_MS', '100');
    reply = () => failure;
    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    const result = await runSearchRequest(body, '', accessLog);
    expect(result).toEqual(page(['es-1', 'es-2']));
    expect(accessLog.engine).toBe('es');
    expect(logs('SURCH_FALLBACK')).toEqual([expect.objectContaining({ reason, 'correlation-id': accessLog.correlationId })]);
    expect(splitStats()).toMatchObject({
      served: { es: 1, surch: 0 }, fallbacks: 1, errors: { es: 0, surch: 1 }, errorRate: { es: 0, surch: 1 },
    });
  });

  it('answers when surch refuses the connection', async () => {
    vi.stubEnv('SURCH_BASE_URL', 'http://127.0.0.1:1');
    expect(ids(await runSearchRequest(body, ''))).toEqual(['es-1', 'es-2']);
    expect(splitStats().fallbacks).toBe(1);
  });
});

describe('circuit breaker', () => {
  const failure: Reply = { status: 503, json: {} };
  const success: Reply = { json: page(['surch-1', 'surch-2']) };
  let elapsed: number;

  const searches = async (count: number) => {
    for (let i = 0; i < count; i++) await runSearchRequest(body, '');
  };
  const open = async () => {
    reply = () => failure;
    await searches(3);
    expect(splitStats()).toMatchObject({ breakerState: 'open', breakerOpenings: 1 });
  };

  beforeEach(() => {
    elapsed = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
    vi.stubEnv('SURCH_BREAKER_THRESHOLD', '3');
  });
  afterEach(() => vi.restoreAllMocks());

  it('opens at the threshold, then answers from Elasticsearch without calling surch', async () => {
    reply = () => failure;
    await searches(2);
    expect(splitStats()).toMatchObject({ breakerState: 'closed', breakerOpenings: 0, breakerRejections: 0 });
    await searches(1);
    expect(splitStats()).toMatchObject({ breakerState: 'open', breakerOpenings: 1, breakerRejections: 0 });

    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    expect(ids(await runSearchRequest(body, '', accessLog))).toEqual(['es-1', 'es-2']);
    expect(accessLog.engine).toBe('es');
    expect(surchRequests).toHaveLength(3);
    expect(splitStats()).toMatchObject({
      served: { es: 4, surch: 0 }, breakerRejections: 1, fallbacks: 3, errors: { surch: 3 },
    });
    expect(logs('SURCH_BREAKER_OPEN')).toHaveLength(1);
  });

  // surch refuses a search over its memory limit with this 429. The fallback itself is also covered above (http_429).
  it('counts a search refused as too large (HTTP 429) as a failure, while Elasticsearch answers', async () => {
    reply = () => ({ status: 429, json: { error: { type: 'circuit_breaking_exception' }, status: 429 } });
    for (let refused = 1; refused <= 3; refused++) {
      expect(await runSearchRequest(body, '')).toEqual(page(['es-1', 'es-2']));
      expect(splitStats()).toMatchObject({
        served: { es: refused, surch: 0 }, fallbacks: refused, errors: { es: 0, surch: refused },
        breakerState: refused < 3 ? 'closed' : 'open',
      });
    }
    expect(surchRequests.map(({ url }) => url)).toEqual(Array(3).fill('/deces/_search'));
    expect(logs('SURCH_FALLBACK').map(({ reason }) => reason)).toEqual(Array(3).fill('http_429'));
    expect(splitStats().breakerOpenings).toBe(1);
  });

  it('stays closed when the errors do not fit in the window', async () => {
    reply = () => failure;
    await searches(2);
    elapsed = 60_000;
    await searches(2);
    expect(splitStats()).toMatchObject({ breakerState: 'closed', breakerOpenings: 0 });
    expect(surchRequests).toHaveLength(4);
  });

  it('closes when the probe succeeds', async () => {
    await open();
    reply = () => success;
    elapsed = 29_000;
    await searches(1);
    expect(surchRequests).toHaveLength(3);
    elapsed = 30_000;
    expect(splitStats().breakerState).toBe('half-open');
    expect(ids(await runSearchRequest(body, ''))).toEqual(['surch-1', 'surch-2']);
    expect(splitStats()).toMatchObject({ breakerState: 'closed', breakerOpenings: 1, breakerRejections: 1 });
    // Errors from before the opening are forgotten.
    reply = () => failure;
    await searches(2);
    expect(splitStats().breakerState).toBe('closed');
  });

  it('opens again for a full period when the probe fails', async () => {
    await open();
    elapsed = 30_000;
    expect(ids(await runSearchRequest(body, ''))).toEqual(['es-1', 'es-2']);
    expect(splitStats()).toMatchObject({ breakerState: 'open', breakerOpenings: 2, fallbacks: 4 });
    elapsed = 59_000;
    await searches(1);
    expect(surchRequests).toHaveLength(4);
    elapsed = 61_000;
    expect(splitStats().breakerState).toBe('half-open');
  });

  it('sends a single probe at a time', async () => {
    await open();
    reply = () => success;
    elapsed = 30_000;
    const results = await Promise.all(Array.from({ length: 5 }, () => runSearchRequest(body, '')));
    expect(results.map(result => ids(result)[0])).toEqual(['surch-1', 'es-1', 'es-1', 'es-1', 'es-1']);
    expect(surchRequests).toHaveLength(4);
    expect(splitStats()).toMatchObject({ breakerState: 'closed', breakerRejections: 4 });
  });

  it('keeps calling surch when disabled', async () => {
    vi.stubEnv('SURCH_BREAKER', '0');
    reply = () => failure;
    await searches(6);
    expect(surchRequests).toHaveLength(6);
    expect(splitStats()).toMatchObject({
      breakerState: 'disabled', breakerOpenings: 0, breakerRejections: 0, fallbacks: 6,
    });
  });

  it('moves an open surch scroll to Elasticsearch', async () => {
    reply = () => ({ json: page(['surch-1'], 'raw:1') });
    const first = await runSearchRequest(body, '1m');
    await open();
    search.mockResolvedValueOnce(page(['es-page-1'], 'es-a'));
    scroll.mockResolvedValueOnce(page(['es-page-2'], 'es-b'));
    const second = await runSearchRequest({ scroll: '1m', scroll_id: first._scroll_id }, '1m');
    expect(ids(second)).toEqual(['es-page-2']);
    expect(surchRequests).toHaveLength(4);
    expect(splitStats().breakerRejections).toBe(1);
  });

  it.each([[404, 'closed'], [400, 'closed'], [503, 'open']])('after scroll errors %i, is %s', async (status, state) => {
    reply = () => ({ status, json: {} });
    scroll.mockRejectedValue(new Error('cannot parse scroll id'));
    for (let i = 0; i < 4; i++) await runSearchRequest({ scroll: '1m', scroll_id: 'surch:1:x' }, '1m', undefined, () => body);
    expect(surchRequests.length).toBeGreaterThan(0);
    expect(splitStats().breakerState).toBe(state);
  });

  it('is not opened by comparison errors', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    vi.stubEnv('SURCH_SHADOW', '1');
    reply = () => failure;
    await searches(4);
    await vi.waitFor(() => expect(splitStats().shadow.failed).toBe(4));
    expect(splitStats()).toMatchObject({ breakerState: 'closed', errors: { surch: 4 } });
  });

  it('does not compare a query refused by the open circuit', async () => {
    await open();
    vi.stubEnv('SURCH_SHADOW', '1');
    await searches(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(splitStats().shadow).toMatchObject({ skipped: 1, compared: 0, failed: 0 });
    expect(surchRequests).toHaveLength(3);
  });
});

describe('dates and request shapes', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  const withQuery = (clause: unknown): BodyResponse => ({ ...body, query: { bool: { must: [clause] } } });
  const withSort = (sort: unknown) => ({ ...body, sort }) as BodyResponse;
  const byName = { match: { NOM: 'Pompidou' } };
  const dateFields = [['DATE_NAISSANCE_NORM', 'dateNaissance'], ['DATE_DECES_NORM', 'dateDeces']];

  // The comparison starts in a setImmediate callback: let it run before checking that surch was not called.
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const expectSurch = async (request: BodyResponse, byShape: Record<string, number>) => {
    expect(ids(await runSearchRequest(request, ''))).toEqual(['surch-1', 'surch-2']);
    await vi.waitFor(() => expect(splitStats().shadow).toMatchObject({ compared: 1, skipped: 0 }));
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(surchRequests).toEqual([{ url: '/deces/_search', body: JSON.parse(JSON.stringify(request)) }]);
    expect(splitStats()).toMatchObject({ served: { es: 0, surch: 1 }, fallbacks: 0 });
    expect(splitStats().byShape).toEqual({ dateNaissance: 0, dateDeces: 0, noDate: 0, ...byShape });
  };
  const expectEsOnly = async (request: BodyResponse, byShape: Record<string, number>) => {
    expect(ids(await runSearchRequest(request, ''))).toEqual(['es-1', 'es-2']);
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledOnce();
    expect(splitStats()).toMatchObject({
      served: { es: 1, surch: 0 }, requests: { es: 1, surch: 0 }, fallbacks: 0, breakerRejections: 0,
      shadow: { skipped: 1, compared: 0, failed: 0 },
    });
    expect(splitStats().byShape).toEqual({ dateNaissance: 0, dateDeces: 0, noDate: 0, ...byShape });
  };

  beforeEach(() => {
    vi.stubEnv('SURCH_SHADOW', '1');
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  // A failed test can leave its comparison pending: do not let it reach the next test.
  afterEach(async () => {
    await settle();
    fetchSpy.mockRestore();
  });

  describe.each(dateFields)('on %s', (field, shape) => {
    it.each<[string, unknown]>([
      ['exact match', { match: { [field]: '19110705' } }],
      ['exact term', { term: { [field]: '19110705' } }],
      ['fuzzy match', { match: { [field]: { query: '19110705', fuzziness: 'auto' } } }],
      ['fuzzy', { fuzzy: { [field]: '19110705' } }],
      ['range', { range: { [field]: { gte: '19110101', lte: '19111231' } } }],
      ['year prefix', { prefix: { [field]: '1911' } }],
      ['should clause', { bool: { must: [byName], should: [{ match: { [field]: '19110705' } }] } }],
      ['filter object', { bool: { must: [byName], filter: { range: { [field]: { gte: '19110101' } } } } }],
      ['must_not clause', { bool: { must: [byName], must_not: [{ prefix: { [field]: '1911' } }] } }],
      ['exists', { exists: { field } }],
      ['nested function_score', { function_score: { query: { bool: { must: [byName, { bool: { should: [{ prefix: { [field]: '1911' } }] } }] } } } }],
    ])('allows %s on surch', (_label, clause) => expectSurch(withQuery(clause), { [shape]: 1 }));

    it.each<[string, unknown]>([
      ['function_score filter', { function_score: { query: byName, functions: [{ filter: { term: { [field]: '19110705' } }, weight: 2 }] } }],
      ['multi_match', { multi_match: { query: '19110705', fields: ['NOM', `${field}^2`] } }],
      ['query_string', { query_string: { query: '1911*', fields: [field] } }],
      ['terms', { terms: { [field]: ['19110705'] } }],
      ['a term that also names another field', { term: { [field]: '19110705', NOM: 'Pompidou' } }],
    ])('keeps an unknown clause on Elasticsearch (%s)', (_label, clause) => expectEsOnly(withQuery(clause), { [shape]: 1 }));

    it.each<[string, unknown]>([
      ['order', [{ [field]: 'asc' }]], ['options', [{ _score: 'desc' }, { [field]: { order: 'asc' } }]],
      ['single object', { [field]: 'asc' }], ['name', [field]],
    ])('keeps a sort given as %s on Elasticsearch', (_label, sort) => expectEsOnly(withSort(sort), { [shape]: 1 }));

    it('keeps a date search sorted by date on Elasticsearch', () =>
      expectEsOnly({ ...withQuery({ match: { [field]: '19110705' } }), sort: [{ [field]: 'asc' }] } as BodyResponse, { [shape]: 1 }));

    it('never compares a date sort when Elasticsearch serves everything', () => {
      vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
      return expectEsOnly(withSort([{ [field]: 'asc' }]), { [shape]: 1 });
    });

    it.each(['aggs', 'aggregations', 'post_filter'])('keeps a date search with %s on Elasticsearch', key =>
      expectEsOnly({ ...withQuery({ match: { [field]: '19110705' } }), [key]: { byAge: { terms: { field: 'AGE_DECES' } } } }, { [shape]: 1 }));
  });

  // The API filters on DATE_NAISSANCE and DATE_DECES, without the _NORM suffix.
  it.each<[string, Record<string, unknown>, Record<string, number>]>([
    ['exact birth date', { birthDate: '05/07/1911' }, { dateNaissance: 1 }],
    ['fuzzy birth date', { lastName: 'Pompidou', birthDate: '05/07/1911', fuzzy: 'true' }, { dateNaissance: 1 }],
    ['birth date range', { birthDate: '01/01/1911-31/12/1911' }, { dateNaissance: 1 }],
    ['birth year', { lastName: 'Pompidou', birthDate: '1911' }, { dateNaissance: 1 }],
    ['death date', { deathDate: '02/04/1974' }, { dateDeces: 1 }],
    ['last seen alive date', { lastName: 'Pompidou', lastSeenAliveDate: '01/01/1970' }, { dateDeces: 1 }],
    ['full text with a date', { q: 'Georges Pompidou 05/07/1911' }, { dateNaissance: 1, dateDeces: 1 }],
  ])('allows an API search by %s on surch', (_label, params, byShape) => expectSurch(bodyFor(params), byShape));

  it.each<[string, Record<string, unknown>, Record<string, number>]>([
    ['birth date sort', { q: 'Georges Pompidou', sort: '[{"birthDate":"asc"}]' }, { dateNaissance: 1 }],
    ['death date sort', { q: 'Georges Pompidou', sort: '[{"deathDate":"desc"}]' }, { dateDeces: 1 }],
  ])('keeps an API search by %s on Elasticsearch', (_label, params, byShape) => expectEsOnly(bodyFor(params), byShape));

  it.each<[string, BodyResponse]>([
    ['date fields in _source', { ...body, _source: ['NOM', 'DATE_NAISSANCE_NORM', 'DATE_DECES_NORM'] }],
    ['a field name as search text', withQuery({ match: { NOM: 'DATE_NAISSANCE_NORM' } })],
    ['full text', bodyFor({ q: 'Georges Pompidou' })],
    ['names, places and age', bodyFor({
      firstName: 'Georges', lastName: 'Pompidou', sex: 'M', birthCity: 'Montboudif', deathAge: '60-65', fuzzy: 'false',
      birthGeoPoint: { latitude: 45.3, longitude: 2.7, distance: '5km' }, sort: '[{"lastName":"asc"}]',
    })],
  ])('allows %s on surch', (_label, request) => expectSurch(request, { noDate: 1 }));

  it.each<[string, BodyResponse]>([
    ['query_string', withQuery({ query_string: { query: 'DATE_NAISSANCE_NORM:1911*' } })],
    ['script', withQuery({ script: { script: "doc['DATE_NAISSANCE_NORM'].size() > 0" } })],
    ['term on another field', withQuery({ term: { NOM: 'Pompidou' } })],
    ['fuzzy on another field', withQuery({ fuzzy: { NOM: 'Pompidou' } })],
    ['exists on another field', withQuery({ exists: { field: 'NOM' } })],
    ['exists without a field', withQuery({ exists: {} })],
    ['empty clause', withQuery({})],
    ['null clause', withQuery(null)],
    ['missing query', { ...body, query: undefined }],
    ['script sort', withSort([{ _script: { type: 'number', script: '1' } }])],
    ['aggregation', { ...body, aggs: { byAge: { terms: { field: 'AGE_DECES' } } } }],
    ['date aggregation', { ...body, aggs: { byDate: { date_histogram: { field: 'DATE_DECES_NORM' } } } }],
    ['post_filter', { ...body, post_filter: { match: { SEXE: 'M' } } } as BodyResponse],
  ])('keeps an unknown shape on Elasticsearch (%s)', (_label, request) => expectEsOnly(request, { noDate: 1 }));

  it.each<[string, BodyResponse | undefined]>([
    ['a date sort', bodyFor({ birthDate: '05/07/1911', sort: '[{"birthDate":"asc"}]' })], ['an unknown search', undefined],
  ])('does not continue on surch the scroll of %s', async (_label, request) => {
    search.mockResolvedValue(page(['es-page-1'], 'es-a'));
    scroll.mockResolvedValue(page(['es-page-2'], 'es-b'));
    const next = { scroll: '1m', scroll_id: 'surch:1:raw' };
    expect(ids(await runSearchRequest(next, '1m', undefined, request && (() => request)))).toEqual(['es-page-2']);
    expect(search).toHaveBeenCalledTimes(request ? 1 : 0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('continues on surch the scroll of a date search', async () => {
    const next = { scroll: '1m', scroll_id: 'surch:1:raw' };
    const result = await runSearchRequest(next, '1m', undefined, () => bodyFor({ birthDate: '05/07/1911' }));
    expect(ids(result)).toEqual(['surch-1', 'surch-2']);
    expect(surchRequests).toEqual([{ url: '/_search/scroll', body: { scroll: '1m', scroll_id: 'raw' } }]);
    expect(search).not.toHaveBeenCalled();
  });

  it('counts shapes while the split is off', async () => {
    for (const name of ['SURCH_BASE_URL', 'SURCH_TRAFFIC_PERCENT', 'SURCH_SHADOW']) vi.stubEnv(name, '');
    await runSearchRequest(body, '');
    await runSearchRequest(bodyFor({ birthDate: '05/07/1911' }), '');
    expect(splitStats()).toMatchObject({ byShape: { dateNaissance: 1, dateDeces: 0, noDate: 1 }, served: { es: 0, surch: 0 } });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(writeLog).not.toHaveBeenCalled();
  });
});

describe('scroll', () => {
  const firstPage = async () => {
    reply = () => ({ json: page(['surch-1'], 'raw:1') });
    return (await runSearchRequest(body, '1m'))._scroll_id as string;
  };
  const nextPage = (scrollId: string, rebuild?: () => BodyResponse) =>
    runSearchRequest({ scroll: '1m', scroll_id: scrollId }, '1m', undefined, rebuild);
  const mockEsPages = () => {
    search.mockImplementation(() => Promise.resolve(page(['es-page-1'], 'es-a')));
    scroll.mockResolvedValueOnce(page(['es-page-2'], 'es-b')).mockResolvedValueOnce(page(['es-page-3'], 'es-c'));
  };

  it('continues on the backend that opened the scroll', async () => {
    const scrollId = await firstPage();
    expect(scrollId).toBe('surch:1:raw:1');
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '1');
    reply = () => ({ json: page(['surch-2'], 'raw:2') });
    const second = await nextPage(scrollId);
    expect(second._scroll_id).toBe('surch:2:raw:2');
    expect(surchRequests.map(({ url }) => url)).toEqual(['/deces/_search?scroll=1m', '/_search/scroll']);
    expect(surchRequests[1].body).toEqual({ scroll: '1m', scroll_id: 'raw:1' });

    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '100');
    scroll.mockResolvedValueOnce(page(['es-2'], 'native'));
    expect((await nextPage('native'))._scroll_id).toBe('native');
    expect(surchRequests).toHaveLength(2);
  });

  it('resumes at the right page on Elasticsearch when surch fails', async () => {
    const scrollId = await firstPage();
    reply = () => ({ json: page(['surch-2'], 'raw:2') });
    const second = await nextPage(scrollId);
    reply = () => ({ status: 404, json: {} });
    mockEsPages();
    const third = await nextPage(second._scroll_id);
    expect(ids(third)).toEqual(['es-page-3']);
    expect(third._scroll_id).toBe('es-c');
  });

  it('resumes after a restart at 0 percent using the criteria sent with the scroll id', async () => {
    const scrollId = await firstPage();
    resetSplitState();
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    mockEsPages();
    const second = await nextPage(scrollId, () => body);
    expect(ids(second)).toEqual(['es-page-2']);
    expect(surchRequests).toHaveLength(1);
  });

  it('bounds the pages replayed for a client-supplied scroll id', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    scroll.mockRejectedValue(new Error('cannot parse scroll id'));
    expect((await nextPage('surch:999999:x', () => body)).error).toBe(true);
    expect(search).not.toHaveBeenCalled();
    expect(scroll).toHaveBeenCalledOnce();
  });
});

describe('shadow comparison', () => {
  const comparison = async () => {
    await vi.waitFor(() => expect(logs('SEARCH_SHADOW_COMPARED')).toHaveLength(1));
    return logs('SEARCH_SHADOW_COMPARED')[0];
  };

  beforeEach(() => vi.stubEnv('SURCH_SHADOW', '1'));

  it.each([
    ['es', '0', '', false], ['surch', '100', '0', false], ['es', '0', '1', true], ['surch', '100', '1', true],
  ])('keeps the %s response (percent %s) and with log ids "%s" logs person ids: %s', async (servedBy, percent, logIds, hasIds) => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', percent);
    vi.stubEnv('SURCH_SHADOW_LOG_IDS', logIds);
    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    expect(await runSearchRequest(body, '', accessLog)).toEqual(page([`${servedBy}-1`, `${servedBy}-2`]));
    expect(await comparison()).toEqual({
      'server-date': expect.any(String),
      code: 'SEARCH_SHADOW_COMPARED',
      'correlation-id': accessLog.correlationId,
      'served-by': servedBy,
      identical: false,
      es: { ...(hasIds && { ids: ['es-1', 'es-2'] }), total: 42, 'latency-ms': expect.any(Number) },
      surch: { ...(hasIds && { ids: ['surch-1', 'surch-2'] }), total: 42, 'latency-ms': expect.any(Number) },
    });
    expect(splitStats().shadow).toEqual({ compared: 1, identical: 0, different: 1, failed: 0, skipped: 0, identicalRate: 0 });
    const written = JSON.stringify(writeLog.mock.calls);
    expect(written).not.toMatch(/pompidou/i);
    if (!hasIds) expect(written).not.toMatch(/(es|surch)-[12]/);
  });

  it.each([[['a', 'b'], true], [['b', 'a'], false]])('compares the order of ids (%j)', async (surchIds, identical) => {
    search.mockImplementation(() => Promise.resolve(page(['a', 'b'])));
    reply = () => ({ json: page(surchIds) });
    await runSearchRequest(body, '');
    expect((await comparison()).identical).toBe(identical);
  });

  it('answers before a slow surch and counts its timeout', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    vi.stubEnv('SURCH_SHADOW_TIMEOUT_MS', '100');
    reply = () => ({ hang: true });
    expect(ids(await runSearchRequest(body, ''))).toEqual(['es-1', 'es-2']);
    expect(logs('SEARCH_SHADOW_COMPARED')).toHaveLength(0);
    expect(await comparison()).toMatchObject({ identical: null, surch: { error: 'timeout' } });
    expect(splitStats()).toMatchObject({ errors: { es: 0, surch: 1 }, fallbacks: 0, shadow: { compared: 0, failed: 1 } });
  });

  it('swallows and counts an Elasticsearch shadow error', async () => {
    search.mockRejectedValue(new Error('PrivateEngineError'));
    expect(ids(await runSearchRequest(body, ''))).toEqual(['surch-1', 'surch-2']);
    expect(await comparison()).toMatchObject({ identical: null, es: { error: 'request_failed' } });
    expect(splitStats()).toMatchObject({ errors: { es: 1, surch: 0 }, shadow: { failed: 1 } });
    expect(JSON.stringify(writeLog.mock.calls)).not.toContain('PrivateEngineError');
  });

  it('records a fallback without querying surch twice', async () => {
    reply = () => ({ status: 503, json: {} });
    await runSearchRequest(body, '');
    expect(await comparison()).toMatchObject({ 'served-by': 'es', identical: null, surch: { error: 'http_503' } });
    expect(surchRequests).toHaveLength(1);
  });

  it('limits concurrent comparisons', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '0');
    vi.stubEnv('SURCH_SHADOW_TIMEOUT_MS', '100');
    reply = () => ({ hang: true });
    await Promise.all(Array.from({ length: 15 }, () => runSearchRequest(body, '')));
    await vi.waitFor(() => expect(splitStats().shadow).toMatchObject({ failed: 10, skipped: 5 }));
  });
});
