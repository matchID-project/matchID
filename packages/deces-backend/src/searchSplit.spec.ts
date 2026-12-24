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
  for (const name of ['SURCH_SHADOW', 'SURCH_TIMEOUT_MS', 'SURCH_SHADOW_TIMEOUT_MS']) vi.stubEnv(name, '');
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

  it.each([['es', '0'], ['surch', '100']])('keeps the %s response and logs both rankings', async (servedBy, percent) => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', percent);
    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    expect(await runSearchRequest(body, '', accessLog)).toEqual(page([`${servedBy}-1`, `${servedBy}-2`]));
    expect(await comparison()).toEqual({
      'server-date': expect.any(String),
      code: 'SEARCH_SHADOW_COMPARED',
      'correlation-id': accessLog.correlationId,
      'served-by': servedBy,
      identical: false,
      es: { ids: ['es-1', 'es-2'], total: 42, 'latency-ms': expect.any(Number) },
      surch: { ids: ['surch-1', 'surch-2'], total: 42, 'latency-ms': expect.any(Number) },
    });
    expect(splitStats().shadow).toEqual({ compared: 1, identical: 0, different: 1, failed: 0, skipped: 0, identicalRate: 0 });
    expect(JSON.stringify(writeLog.mock.calls)).not.toMatch(/pompidou/i);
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
