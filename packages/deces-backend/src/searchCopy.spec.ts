import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRequest } from './buildRequest';
import type { BodyResponse } from './models/body';
import { RequestInput } from './models/requestInput';
import { runBulkRequest, runRequest } from './runRequest';
import type { SearchAccessLog } from './searchAccessLog';
import { copyStats, setCopyPercent } from './searchCopy';
import { resetSplitState, runSearchRequest, splitStats } from './searchSplit';

const { search, scroll, msearch, writeLog } = vi.hoisted(() => ({
  search: vi.fn(), scroll: vi.fn(), msearch: vi.fn(), writeLog: vi.fn<(line: string) => void>(),
}));
vi.mock('./logger', () => ({ default: { write: writeLog } }));
vi.mock('./elasticsearch', () => ({ getClient: () => ({ search, scroll, msearch }) }));

type Reply = { status?: number; json?: unknown; hang?: boolean; delayMs?: number };

const page = (uids: string[], scrollId?: string, total = uids.length) => ({
  took: 1,
  _shards: { failed: 0 },
  hits: {
    total: { value: total, relation: 'eq' },
    hits: uids.map((UID, i) => ({ _id: UID, _score: 9 - i, _source: { UID, NOM: 'PrivateName' } })),
  },
  ...(scrollId ? { _scroll_id: scrollId } : {}),
});
const bodyFor = (params: Record<string, unknown>) => buildRequest(new RequestInput(params)) as BodyResponse;
const body = bodyFor({ q: 'Ari Exemplet' });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const form = (name: string) => copyStats().byForm[name];
const written = () => JSON.stringify(writeLog.mock.calls) + JSON.stringify(splitStats());
const logs = (code: string) => writeLog.mock.calls.map(([line]) => JSON.parse(line).backend).filter(line => line.code === code);
const idle = () => vi.waitFor(() => expect(copyStats()).toMatchObject({ inFlight: 0, queued: 0 }));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let server: Server;
let received: { url: string; text: string; contentType: string }[];
let aborted: number;
let reply: () => Reply;

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, text, contentType: req.headers['content-type'] });
      res.on('close', () => { if (!res.writableFinished) aborted++; });
      const { status = 200, json, hang, delayMs = 0 } = reply();
      if (hang) return;
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      }, delayMs);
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
  received = [];
  aborted = 0;
  reply = () => ({ json: page(['a', 'b']) });
  writeLog.mockReset();
  search.mockReset().mockImplementation(() => Promise.resolve(page(['a', 'b'])));
  scroll.mockReset();
  msearch.mockReset();
  for (const name of [
    'SURCH_TRAFFIC_PERCENT', 'SURCH_TIMEOUT_MS', 'SURCH_COPY_TIMEOUT_MS', 'SURCH_COPY_MAX_IN_FLIGHT', 'SURCH_COPY_MAX_QUEUED',
    'SURCH_BREAKER', 'SURCH_BREAKER_THRESHOLD', 'SURCH_BREAKER_WINDOW_MS', 'SURCH_BREAKER_OPEN_MS',
  ]) vi.stubEnv(name, '');
  vi.stubEnv('SURCH_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv('SURCH_COPY_PERCENT', '100');
});

afterEach(async () => {
  setCopyPercent(0);
  await idle();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('what is copied', () => {
  const aggs = (params: Record<string, unknown>) => bodyFor({ lastName: 'Exemplet', size: 0, ...params });
  const query = (clause: unknown) => ({ ...body, query: { bool: { must: [clause] } } }) as BodyResponse;

  it.each<[string, BodyResponse, string]>([
    ['a full-text search', body, 'name_only.fuzzy'],
    ['a sort on a field', bodyFor({ lastName: 'Exemplet', sort: '[{"lastName":"asc"}]' }), 'name_only.fuzzy.sorted'],
    ['a date sort', bodyFor({ lastName: 'Exemplet', sort: '[{"deathDate":"desc"}]' }), 'name_only.fuzzy.sorted_date'],
    ['a lookup by id', bodyFor({ id: 'abcdefghijkl' }), 'id_lookup'],
    ['a terms aggregation', aggs({ aggs: ['sex'] }), 'agg.terms'],
    ['a date histogram', aggs({ aggs: ['deathDate'] }), 'agg.date_histogram'],
    ['a composite aggregation', aggs({ aggs: ['sex', 'deathDate'] }), 'agg.cardinality+composite'],
    ['a clause outside the allowlist', query({ query_string: { query: 'x' } }), 'filtered.exact'],
    ['a script clause', query({ script: { script: 'true' } }), 'filtered.exact'],
    ['post_filter', { ...body, post_filter: { match: { SEXE: 'F' } } } as BodyResponse, 'name_only.fuzzy'],
  ])('copies %s unchanged', async (_label, request, name) => {
    const { hits } = page(['a', 'b']);
    expect(await runSearchRequest(request, '')).toMatchObject({ hits });
    await idle();
    expect(received.map(({ url, text }) => [url, JSON.parse(text)])).toEqual([['/deces/_search', plain(request)]]);
    expect(splitStats().served).toEqual({ es: 1, surch: 0 });
    expect(Object.keys(copyStats().byForm)).toEqual([name]);
    expect(form(name)).toMatchObject({ copies: 1, compared: 1, identical: 1, notCompared: {} });
  });

  it('copies the searches that do not go through the split', async () => {
    await runRequest(body, null);
    await idle();
    expect(form('name_only.fuzzy').identical).toBe(1);
  });

  it('copies a batch and compares each of its searches', async () => {
    const other = bodyFor({ lastName: 'Exemplet', sort: '[{"deathDate":"asc"}]' });
    const searches = [{ index: 'esdata_concrete' }, body, { index: 'esdata_concrete' }, other, { index: 'esdata_concrete' }, body];
    const es = { responses: [page(['a']), page(['b']), page(['c'])] };
    msearch.mockResolvedValue(es);
    reply = () => ({ json: { responses: [page(['a']), page(['x']), { error: { type: 'x' }, status: 429 }] } });
    expect(await runBulkRequest({ searches })).toBe(es);
    await idle();
    expect(received).toEqual([{
      url: '/_msearch', contentType: 'application/x-ndjson',
      text: [body, other, body].map(item => `{"index":"deces"}\n${JSON.stringify(item)}\n`).join(''),
    }]);
    expect(form('msearch')).toMatchObject({ copies: 1, compared: 0 });
    expect(form('msearch.name_only.fuzzy')).toMatchObject({ copies: 2, identical: 1, failed: { surch: 1, es: 0, both: 0 }, surchErrors: { item_429: 1 } });
    expect(form('msearch.name_only.fuzzy.sorted_date')).toMatchObject({ copies: 1, different: 1, gaps: { groupMembers: { count: 1 } } });
  });

  it('counts the batch race under each of its searches', async () => {
    const other = bodyFor({ firstName: 'Ari', lastName: 'Exemplet', birthDate: '17/04/1902' });
    msearch.mockResolvedValue({ responses: [page(['a']), page(['b'])] });
    reply = () => ({ json: { responses: [page(['a']), page(['b'])] }, delayMs: 30 });
    await runBulkRequest({ searches: [{}, body, {}, other] });
    await idle();
    for (const name of ['msearch.name_only.fuzzy', 'msearch.name_date.fuzzy']) {
      const counters = form(name);
      expect(counters.copies).toBe(1);
      expect(counters.identical).toBe(1);
      expect(counters.surchFirst + counters.esFirst).toBe(1);
      expect(counters.gapMs.count).toBe(1);
      expect(counters.gapMs.median).not.toBeNull();
    }
  });

  it('counts a failed batch request under each of its searches', async () => {
    const other = bodyFor({ firstName: 'Ari', lastName: 'Exemplet', birthDate: '17/04/1902' });
    msearch.mockResolvedValue({ responses: [page(['a']), page(['b'])] });
    reply = () => ({ status: 500, json: {} });
    await runBulkRequest({ searches: [{}, body, {}, other] });
    await idle();
    // The HTTP failure has no per-item results: it is still counted under each search of the batch.
    expect(form('msearch.name_only.fuzzy')).toMatchObject({ copies: 1, failed: { surch: 1 }, surchErrors: { http_500: 1 } });
    expect(form('msearch.name_date.fuzzy')).toMatchObject({ copies: 1, failed: { surch: 1 }, surchErrors: { http_500: 1 } });
  });

  it('names a batch it cannot list', async () => {
    msearch.mockResolvedValue({ responses: [] });
    await runBulkRequest({ searches: 'raw text' });
    expect(form('msearch')).toMatchObject({ copies: 0, notCompared: { unknownBatch: 1 } });
  });
});

describe('scroll', () => {
  const next = (id: string) => runRequest({ scroll: '1m', scroll_id: id }, '1m');

  it('continues the surch scroll opened by the copy of the first page', async () => {
    search.mockResolvedValue(page(['a', 'b'], 'es-1', 4));
    reply = () => ({ json: page(['a', 'b'], 'surch-1', 4) });
    const first = await runRequest(body, '1m');
    expect(first._scroll_id).toBe('es-1');
    await idle();
    scroll.mockResolvedValue(page(['c', 'd'], 'es-1', 4));
    reply = () => ({ json: page(['c', 'd'], 'surch-2', 4) });
    await next('es-1');
    await idle();
    await next('es-1');
    await idle();
    expect(received.map(({ url }) => url)).toEqual(['/deces/_search?scroll=1m', '/_search/scroll', '/_search/scroll']);
    expect(received.slice(1).map(({ text }) => JSON.parse(text).scroll_id)).toEqual(['surch-1', 'surch-2']);
    expect(form('name_only.fuzzy.scroll').identical).toBe(1);
    expect(form('scroll_next_page')).toMatchObject({ copies: 2, identical: 2, notCompared: {} });
  });

  it('waits for the surch scroll id without delaying the user', async () => {
    search.mockResolvedValue(page(['a'], 'es-1', 2));
    scroll.mockResolvedValue(page(['b'], 'es-1', 2));
    reply = () => received.length === 1 ? { json: page(['a'], 'surch-1', 2), delayMs: 50 } : { json: page(['b'], 'surch-1', 2) };
    await runRequest(body, '1m');
    await next('es-1');
    expect(copyStats().inFlight).toBe(2);
    await idle();
    // The copy waited for the surch cursor, but its race is still counted.
    expect(form('scroll_next_page')).toMatchObject({ identical: 1, notSimultaneous: 1 });
    expect(form('scroll_next_page').surchFirst + form('scroll_next_page').esFirst).toBe(1);
    expect(form('scroll_next_page').gapMs.count).toBe(1);
  });

  it('does not reuse the surch scroll cursor across a cut-off and reactivation', async () => {
    search.mockResolvedValue(page(['a', 'b'], 'es-1', 6));
    reply = () => ({ json: page(['a', 'b'], 'surch-1', 6) });
    await runRequest(body, '1m');
    await idle();
    scroll.mockResolvedValue(page(['c', 'd'], 'es-1', 6));
    setCopyPercent(0);
    await next('es-1');
    setCopyPercent(100);
    await next('es-1');
    await idle();
    // The page consumed while the copy was off breaks the chain: surch-1 would answer page 2 again.
    expect(received.map(({ url }) => url)).toEqual(['/deces/_search?scroll=1m']);
    expect(form('scroll_next_page')).toMatchObject({ copies: 0, notCompared: { scrollNotCopied: 1 } });
  });

  it('does not register a scroll whose first page answers after a cut-off', async () => {
    let releaseEs: (value: any) => void = () => undefined;
    search.mockImplementation(() => new Promise(resolve => { releaseEs = resolve; }));
    reply = () => ({ json: page(['a'], 'surch-1', 2) });
    const user = runRequest(body, '1m');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    setCopyPercent(0);
    setCopyPercent(100);
    // The Elasticsearch answer arrives after the cut-off: its scroll link must not be registered.
    releaseEs(page(['a'], 'es-1', 2));
    await user;
    scroll.mockResolvedValue(page(['b'], 'es-1', 2));
    await next('es-1');
    await idle();
    expect(received.map(({ url }) => url)).toEqual(['/deces/_search?scroll=1m']);
    expect(form('scroll_next_page')).toMatchObject({ copies: 0, notCompared: { scrollNotCopied: 1 } });
  });

  it('names the pages whose previous page was not copied', async () => {
    search.mockResolvedValue(page(['a'], 'es-1', 9));
    scroll.mockResolvedValue(page(['b'], 'es-1', 9));
    reply = () => ({ status: 503, json: {} });
    await runRequest(body, '1m');
    await idle();
    await next('es-1');
    await idle();
    await next('unknown');
    expect(received).toHaveLength(1);
    expect(form('scroll_next_page')).toMatchObject({ copies: 0, notCompared: { scrollNotCopied: 2 } });
  });
});

describe('departure and bounds', () => {
  it('leaves in the same tick as the Elasticsearch request, after it', async () => {
    const order: string[] = [];
    search.mockImplementation(() => { order.push('es'); return Promise.resolve(page(['a', 'b'])); });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => { order.push('surch'); return Promise.resolve(Response.json(page(['a', 'b']))); });
    const pending = runRequest(body, '');
    expect(order).toEqual(['es', 'surch']);
    await pending;
    await idle();
    fetchSpy.mockRestore();
  });

  it.each<[string, Reply]>([['a silent surch', { hang: true }], ['a failing surch', { status: 500, json: {} }]])(
    'returns the Elasticsearch response without waiting for %s', async (_label, answer) => {
      vi.stubEnv('SURCH_COPY_TIMEOUT_MS', '200');
      reply = () => answer;
      const es = page(['a', 'b']);
      search.mockResolvedValue(es);
      const startedAt = performance.now();
      expect(await runRequest(body, '')).toBe(es);
      expect(performance.now() - startedAt).toBeLessThan(100);
      await idle();
      expect(form('name_only.fuzzy')).toMatchObject({ compared: 0, failed: { surch: 1 }, surchErrors: { [answer.hang ? 'timeout' : 'http_500']: 1 } });
      expect(logs('SURCH_COPY_FAILED')).toHaveLength(1);
    });

  it('bounds the copies in flight and in the queue, and names the others', async () => {
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '2');
    vi.stubEnv('SURCH_COPY_MAX_QUEUED', '3');
    reply = () => ({ json: page(['a', 'b']), delayMs: 30 });
    await Promise.all(Array.from({ length: 9 }, () => runRequest(body, '')));
    expect(copyStats()).toMatchObject({ inFlight: 2, queued: 3 });
    await idle();
    expect(received).toHaveLength(5);
    // A queued copy is compared and its arrival counted: durations are still the engines', only the start differs.
    expect(form('name_only.fuzzy')).toMatchObject({ identical: 5, notSimultaneous: 3, notCompared: { tooManyCopies: 4 }, gapMs: { count: 5 } });
    expect(form('name_only.fuzzy').surchFirst + form('name_only.fuzzy').esFirst).toBe(5);
  });

  it('frees its place at the deadline while Elasticsearch is still answering', async () => {
    vi.stubEnv('SURCH_COPY_TIMEOUT_MS', '100');
    let releaseEs: (value: any) => void = () => undefined;
    search.mockImplementation(() => new Promise(resolve => { releaseEs = resolve; }));
    reply = () => ({ json: page(['a', 'b']) });
    const user = runRequest(body, '');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    await vi.waitFor(() => expect(copyStats().inFlight).toBe(0), { timeout: 2_000 });
    expect(form('name_only.fuzzy').notCompared).toEqual({ waitedTooLong: 1 });
    releaseEs(page(['a', 'b']));
    await user;
    search.mockImplementation(() => Promise.resolve(page(['a', 'b'])));
    await runRequest(body, '');
    await idle();
    expect(form('name_only.fuzzy').identical).toBe(1);
  });

  it('frees its place at once when cut off while waiting for Elasticsearch', async () => {
    let releaseEs: (value: any) => void = () => undefined;
    search.mockImplementation(() => new Promise(resolve => { releaseEs = resolve; }));
    reply = () => ({ json: page(['a', 'b']) });
    const user = runRequest(body, '');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    await pause(30);
    expect(copyStats().inFlight).toBe(1);
    setCopyPercent(0);
    await vi.waitFor(() => expect(copyStats()).toMatchObject({ inFlight: 0, queued: 0 }), { timeout: 2_000 });
    expect(form('name_only.fuzzy').notCompared).toEqual({ stopped: 1 });
    releaseEs(page(['a', 'b']));
    await user;
  });

  it('does not restart the copy timeout for a queued copy', async () => {
    vi.stubEnv('SURCH_COPY_TIMEOUT_MS', '300');
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '1');
    reply = () => ({ json: page(['a', 'b']), delayMs: 40 });
    search.mockImplementation(async () => { await pause(600); return page(['a', 'b']); });
    const first = runRequest(body, '');
    await pause(150);
    const second = runRequest(body, '');
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(copyStats().inFlight).toBe(0), { timeout: 2_000 });
    // One deadline from creation (300 ms): the first copy expires waiting for Elasticsearch at 300 ms,
    // the queued one starts then with 150 ms left and expires too — a fresh budget would have compared both.
    expect(received).toHaveLength(2);
    expect(form('name_only.fuzzy')).toMatchObject({ identical: 0, notCompared: { waitedTooLong: 2 } });
  });

  it('drops the copies that stay queued longer than the timeout', async () => {
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '1');
    reply = () => ({ json: page(['a', 'b']), delayMs: 30 });
    await Promise.all([runRequest(body, ''), runRequest(body, '')]);
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + 10_001);
    await idle();
    expect(received).toHaveLength(1);
    expect(form('name_only.fuzzy').notCompared).toEqual({ waitedTooLong: 1 });
  });

  it('does not turn an Elasticsearch failure into a surch one', async () => {
    search.mockRejectedValue(new Error('PrivateEngineError'));
    expect(await runRequest(body, '')).toMatchObject({ error: true });
    await idle();
    reply = () => ({ status: 503, json: {} });
    await runRequest(body, '');
    await idle();
    expect(form('name_only.fuzzy')).toMatchObject({ compared: 0, failed: { surch: 0, es: 1, both: 1 } });
    expect(written()).not.toContain('PrivateEngineError');
  });
});

describe('share and cut-off', () => {
  it('copies nothing by default', async () => {
    vi.stubEnv('SURCH_COPY_PERCENT', '');
    const accessLog: SearchAccessLog = { queryShape: 'fulltext.fuzzy', engine: 'es' };
    await runSearchRequest(body, '', accessLog);
    expect(accessLog.copy).toBe('copyOff');
    expect(copyStats()).toMatchObject({ percent: 0, percentSource: 'environment', byForm: {} });
    await pause(20);
    expect(received).toHaveLength(0);
  });

  it.each([5, 25, 100])('copies %i percent of the searches', async percent => {
    vi.stubEnv('SURCH_COPY_PERCENT', String(percent));
    let draw = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => (draw++ % 100) / 100);
    for (let i = 0; i < 100; i++) await runRequest(body, '');
    await idle();
    const { notCompared } = form('name_only.fuzzy');
    expect(received.length + (notCompared.tooManyCopies ?? 0)).toBe(percent);
    expect(copyStats().outsideShare).toBe(100 - percent);
    expect(notCompared.outsideShare ?? 0).toBe(100 - percent);
  });

  it('counts a refused batch under each of its searches', async () => {
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '1');
    vi.stubEnv('SURCH_COPY_MAX_QUEUED', '0');
    reply = () => ({ hang: true });
    await runRequest(body, '');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const other = bodyFor({ firstName: 'Ari', lastName: 'Exemplet', birthDate: '17/04/1902' });
    msearch.mockResolvedValue({ responses: [page(['a']), page(['b'])] });
    await runBulkRequest({ searches: [{}, body, {}, other] });
    setCopyPercent(0);
    await idle();
    expect(form('msearch.name_only.fuzzy')?.notCompared).toEqual({ tooManyCopies: 1 });
    expect(form('msearch.name_date.fuzzy')?.notCompared).toEqual({ tooManyCopies: 1 });
    expect(form('msearch')?.notCompared).toBeUndefined();
  });

  it('cuts off queued and running copies at once, without a restart', async () => {
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '2');
    reply = () => ({ hang: true });
    await Promise.all(Array.from({ length: 5 }, () => runRequest(body, '')));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    setCopyPercent(0);
    expect(copyStats()).toMatchObject({ percent: 0, percentSource: 'runtime', queued: 0 });
    await idle();
    await vi.waitFor(() => expect(aborted).toBe(2));
    await runRequest(body, '');
    await pause(20);
    expect(received).toHaveLength(2);
    // An abandoned copy is neither a surch failure nor a comparison.
    expect(form('name_only.fuzzy')).toMatchObject({ compared: 0, failed: { surch: 0 }, surchErrors: {}, notCompared: { stopped: 5 } });
    expect(copyStats().breakerState).toBe('closed');

    reply = () => ({ json: page(['a', 'b']) });
    setCopyPercent(100);
    await runRequest(body, '');
    await idle();
    expect(form('name_only.fuzzy').identical).toBe(1);
  });

  it('cuts off running copies when the environment setting returns to 0', async () => {
    reply = () => ({ hang: true });
    await runRequest(body, '');
    vi.stubEnv('SURCH_COPY_PERCENT', '0');
    await runRequest(body, '');
    await idle();
    expect(form('name_only.fuzzy').notCompared).toEqual({ stopped: 1 });
  });
});

describe('copy circuit breaker', () => {
  let elapsed: number;

  beforeEach(() => {
    elapsed = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
    vi.stubEnv('SURCH_BREAKER_THRESHOLD', '3');
  });
  const searches = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await runSearchRequest(body, '');
      await idle();
    }
  };

  it('opens on copy failures at 0 percent of served traffic, then recovers', async () => {
    reply = () => ({ status: 503, json: {} });
    await searches(5);
    expect(received).toHaveLength(3);
    expect(copyStats()).toMatchObject({ breakerState: 'open', breakerOpenings: 1, breakerRejections: 2 });
    expect(form('name_only.fuzzy').notCompared).toEqual({ breakerOpen: 2 });
    expect(logs('SURCH_BREAKER_OPEN')).toEqual([expect.objectContaining({ path: 'copy' })]);
    // The circuit of user requests is separate.
    expect(splitStats()).toMatchObject({ breakerState: 'closed', served: { es: 5, surch: 0 } });

    elapsed = 30_000;
    reply = () => ({ json: page(['a', 'b']) });
    await searches(2);
    expect(copyStats().breakerState).toBe('closed');
    expect(form('name_only.fuzzy').identical).toBe(2);
  });

  it('opens on timeouts and on failed searches of a batch', async () => {
    vi.stubEnv('SURCH_COPY_TIMEOUT_MS', '30');
    reply = () => ({ hang: true });
    await searches(2);
    msearch.mockResolvedValue({ responses: [page(['a'])] });
    reply = () => ({ json: { responses: [{ error: {}, status: 500 }] } });
    await runBulkRequest({ searches: [{}, body] });
    await idle();
    expect(copyStats().breakerState).toBe('open');
  });

  it('marks a search as copied only once its copy is actually sent', async () => {
    vi.stubEnv('SURCH_BREAKER_THRESHOLD', '1');
    reply = () => ({ status: 503, json: {} });
    const first: SearchAccessLog = { queryShape: 'name_only.fuzzy', engine: 'es' };
    await runSearchRequest(body, '', first);
    await idle();
    expect(first.copy).toBe('copied');
    const refused: SearchAccessLog = { queryShape: 'name_only.fuzzy', engine: 'es' };
    await runSearchRequest(body, '', refused);
    await idle();
    // The breaker refused this copy: it never reached surch, so it is not a copied user response.
    expect(refused.copy).toBe('notCopied');
    expect(form('name_only.fuzzy').notCompared).toEqual({ breakerOpen: 1 });
  });

  it('lets another copy probe surch when the probe is cut off', async () => {
    reply = () => ({ status: 503, json: {} });
    await searches(3);
    elapsed = 30_000;
    reply = () => ({ hang: true });
    await runSearchRequest(body, '');
    setCopyPercent(0);
    await idle();
    setCopyPercent(100);
    reply = () => ({ json: page(['a', 'b']) });
    await searches(1);
    expect(copyStats().breakerState).toBe('closed');
  });
});

describe('counters', () => {
  it('counts which response arrives first, and by how much', async () => {
    search.mockImplementation(async () => { await pause(60); return page(['a', 'b']); });
    await runRequest(body, '');
    await idle();
    search.mockImplementation(() => Promise.resolve(page(['a', 'b'])));
    reply = () => ({ json: page(['a', 'b']), delayMs: 60 });
    await runRequest(body, '');
    await idle();
    const { surchFirst, esFirst, gapMs, surchMinusEsMs } = form('name_only.fuzzy');
    expect({ surchFirst, esFirst }).toEqual({ surchFirst: 1, esFirst: 1 });
    expect(gapMs.count).toBe(2);
    expect(gapMs.median).toBeGreaterThan(20);
    expect(surchMinusEsMs.median).toBeLessThan(0);
    expect(surchMinusEsMs.p95).toBeGreaterThan(20);
  });

  it('credits the arrival order, not the durations, when the copy left later', async () => {
    // The only copy slot is busy, so the second search is copied from the queue, after
    // Elasticsearch answered: ES arrives 30 ms after its start, the queued copy leaves
    // at ~250 ms and surch answers at once (arrives ~253 ms). ES arrived first by
    // ~220 ms, although the surch duration (~a few ms) is shorter than the ES one (30 ms):
    // durations from different starts must not invert the published winner.
    // The server reads its reply when the request arrives, which can lag the fetch: queue
    // the delays by request order (the occupying copy first, the queued one after it).
    vi.stubEnv('SURCH_COPY_MAX_IN_FLIGHT', '1');
    let served = 0;
    reply = () => ({ json: page(['a', 'b']), delayMs: served++ === 0 ? 250 : 0 });
    await runRequest(body, '');
    search.mockImplementation(async () => { await pause(30); return page(['a', 'b']); });
    await runRequest(bodyFor({ lastName: 'Zora Exemplet', sort: '[{"lastName":"asc"}]' }), '');
    await idle();
    const counters = form('name_only.fuzzy.sorted');
    expect(counters).toMatchObject({ esFirst: 1, surchFirst: 0, notSimultaneous: 1 });
    expect(counters.gapMs.median).toBeGreaterThan(100);
    expect(counters.surchMinusEsMs.median).toBeGreaterThan(0);
  });

  it('observes the Elasticsearch response before its caller changes it', async () => {
    const aggregations = () => ({ sex: { buckets: [{ key: 'F', doc_count: 2 }, { key: 'M', doc_count: 1 }] } });
    search.mockResolvedValue({ ...page([]), aggregations: aggregations() });
    reply = () => ({ json: { ...page([]), aggregations: aggregations() }, delayMs: 20 });
    const result = await runRequest(bodyFor({ lastName: 'Exemplet', size: 0, aggs: ['sex'] }), null);
    result.aggregations.sex.buckets.splice(0, 1);
    await idle();
    expect(form('agg.terms').identical).toBe(1);
  });

  it('measures the largest relative score gap of a live score gap', async () => {
    const scored = (b: number) => ({
      took: 1, _shards: { failed: 0 },
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          { _id: 'a', _score: 10, _source: { UID: 'a' } },
          { _id: 'b', _score: b, _source: { UID: 'b' } },
        ],
      },
    });
    search.mockResolvedValue(scored(5));
    reply = () => ({ json: scored(5.01) });
    await runSearchRequest(bodyFor({ q: 'Ari Exemplet' }), '', { queryShape: 'fulltext.fuzzy', engine: 'es' });
    await idle();
    expect(form('fulltext.fuzzy').gaps.score.count).toBe(1);
    expect(form('fulltext.fuzzy').gaps.score.maxRelativeScoreGap).toBeCloseTo(0.002, 3);
  });

  it('records each live score divergence with its own example and amplitude', async () => {
    const scored = (b: number) => ({
      took: 1, _shards: { failed: 0 },
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          { _id: 'a', _score: 10, _source: { UID: 'a' } },
          { _id: 'b', _score: b, _source: { UID: 'b' } },
        ],
      },
    });
    const fulltext = { queryShape: 'fulltext.fuzzy', engine: 'es' } as SearchAccessLog;
    // First divergence: a q search, relative gap 0.003.
    search.mockResolvedValue(scored(5));
    reply = () => ({ json: scored(5.015) });
    await runSearchRequest(bodyFor({ q: 'Ari Exemplet' }), '', fulltext);
    await idle();
    // Second divergence, same form but another request and clause set, relative gap 0.002.
    reply = () => ({ json: scored(5.01) });
    await runSearchRequest(bodyFor({ lastName: 'Exemplet' }), '', fulltext);
    await idle();
    const entry = form('fulltext.fuzzy').gaps.score;
    expect(entry.count).toBe(2);
    expect(entry.divergences).toHaveLength(2);
    expect(JSON.stringify(entry.divergences[0].example)).not.toBe(JSON.stringify(entry.divergences[1].example));
    const amplitudes = entry.divergences.map(({ maxRelativeScoreGap }) => maxRelativeScoreGap).sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(amplitudes[0]).toBeCloseTo(0.002, 3);
    expect(amplitudes[1]).toBeCloseTo(0.003, 3);
  });

  it('records divergences differing only by typed text under distinct fingerprints', async () => {
    const scored = (b: number) => ({
      took: 1, _shards: { failed: 0 },
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          { _id: 'a', _score: 10, _source: { UID: 'a' } },
          { _id: 'b', _score: b, _source: { UID: 'b' } },
        ],
      },
    });
    const fulltext = { queryShape: 'fulltext.fuzzy', engine: 'es' } as SearchAccessLog;
    // Two requests of the same form and structure, differing only by the typed name:
    // their synthetic examples collapse to the same constant, so only the hashed
    // fingerprint of each real request tells the divergences apart.
    search.mockResolvedValue(scored(5));
    reply = () => ({ json: scored(5.015) });
    await runSearchRequest(bodyFor({ q: 'Ari Exemplet' }), '', fulltext);
    await idle();
    reply = () => ({ json: scored(5.01) });
    await runSearchRequest(bodyFor({ q: 'Zora Exemplet' }), '', fulltext);
    await idle();
    const entry = form('fulltext.fuzzy').gaps.score;
    expect(entry.count).toBe(2);
    expect(entry.divergences).toHaveLength(2);
    expect(JSON.stringify(entry.divergences[0].example)).toBe(JSON.stringify(entry.divergences[1].example));
    expect(entry.divergences[0].requestFingerprint).not.toBe(entry.divergences[1].requestFingerprint);
    const amplitudes = entry.divergences.map(({ maxRelativeScoreGap }) => maxRelativeScoreGap).sort((x, y) => (x ?? 0) - (y ?? 0));
    expect(amplitudes[0]).toBeCloseTo(0.002, 3);
    expect(amplitudes[1]).toBeCloseTo(0.003, 3);
  });

  it('does not cover an unmeasurable score amplitude with another divergence', async () => {
    const scored = (b: number) => ({
      took: 1, _shards: { failed: 0 },
      hits: {
        total: { value: 2, relation: 'eq' },
        hits: [
          { _id: 'a', _score: 10, _source: { UID: 'a' } },
          { _id: 'b', _score: b, _source: { UID: 'b' } },
        ],
      },
    });
    const fulltext = { queryShape: 'fulltext.fuzzy', engine: 'es' } as SearchAccessLog;
    // Measurable divergence first: relative gap 0.002 on the same request as below.
    search.mockResolvedValue(scored(5));
    reply = () => ({ json: scored(5.01) });
    await runSearchRequest(bodyFor({ q: 'Ari Exemplet' }), '', fulltext);
    await idle();
    // Then an amplitude that cannot be measured: the Elasticsearch score is 0.
    search.mockResolvedValue(scored(0));
    reply = () => ({ json: scored(0.5) });
    await runSearchRequest(bodyFor({ q: 'Ari Exemplet' }), '', fulltext);
    await idle();
    const entry = form('fulltext.fuzzy').gaps.score;
    expect(entry.count).toBe(2);
    // The aggregate maximum still comes from the measurable divergence alone...
    expect(entry.maxRelativeScoreGap).toBeCloseTo(0.002, 3);
    // ...but the divergence itself is recorded as unmeasurable, under its own example.
    expect(entry.divergences).toHaveLength(1);
    expect(entry.divergences[0].unmeasurable).toBe(1);
    expect(entry.divergences[0].maxRelativeScoreGap).toBeCloseTo(0.002, 3);
  });

  it('classifies a gap with a synthetic example, and keeps searches and people out of logs and counters', async () => {
    const request = bodyFor({ lastName: 'PrivateName', birthDate: '17/04/1902' });
    reply = () => ({ json: page(['a', 'surch-person'], undefined, 7) });
    search.mockResolvedValue(page(['a', 'es-person']));
    await runSearchRequest(request, '');
    await idle();
    const { different, gaps } = form('name_date.fuzzy');
    expect(different).toBe(1);
    expect(gaps).toMatchObject({ total: { count: 1 }, groupMembers: { count: 1 } });
    expect(JSON.stringify(gaps.total.example)).toContain('ari exemple');
    expect(logs('SURCH_COPY_DIFFERENT')).toEqual([{
      'server-date': expect.any(String), code: 'SURCH_COPY_DIFFERENT', form: 'name_date.fuzzy',
      gaps: ['total', 'groupMembers'], 'es-ms': expect.any(Number), 'surch-ms': expect.any(Number),
    }]);
    expect(written()).not.toMatch(/PrivateName|1902|-person/i);
  });

  it('names the searches answered by surch or after its failure', async () => {
    vi.stubEnv('SURCH_TRAFFIC_PERCENT', '100');
    await runSearchRequest(body, '');
    expect(form('name_only.fuzzy').notCompared).toEqual({ servedBySurch: 1 });
    reply = () => ({ status: 503, json: {} });
    await runSearchRequest(body, '');
    expect(received).toHaveLength(2);
    expect(form('name_only.fuzzy').notCompared).toEqual({ servedBySurch: 1, surchFailedFirst: 1 });
  });
});
