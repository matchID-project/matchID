import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';

const API = '/deces/api/v1';
const COPY_TOKEN = 'test-copy-token';
const savedEnv = { ...process.env };

const restoreEnv = (): void => {
  for (const key of ['BACKEND_MODE', 'ES_URL', 'BACKEND_COPY_TOKEN', 'BACKEND_PROXY_PATH']) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
};

type EngineMode = 'ok' | 'queue429' | 'memory429' | 'engine500' | 'slow';
let engineMode: EngineMode = 'ok';

interface MockEngine {
  url: string;
  seen: string[];
  close: () => Promise<void>;
}

// Header mandated by the @elastic/elasticsearch 8.x product check.
const PRODUCT_HEADERS = { 'X-Elastic-Product': 'Elasticsearch' } as const;

const searchPayload = {
  took: 1,
  timed_out: false,
  hits: { total: { value: 0, relation: 'eq' }, max_score: 0, hits: [] },
};

const aggregationsFor = (aggs: any): any => {
  if (aggs?.bucketResults) {
    const sources = aggs.bucketResults.composite?.sources ?? [];
    const counts: any = {};
    const key: any = {};
    for (const source of sources) {
      const name = Object.keys(source)[0];
      counts[`${name}_count`] = { value: 1 };
      key[name] = 'M';
    }
    return { bucketResults: { buckets: [{ key, doc_count: 1 }], after_key: key }, ...counts };
  }
  const aggregations: any = {};
  for (const name of Object.keys(aggs ?? {})) {
    aggregations[name] = { buckets: [{ key: 'M', doc_count: 1 }] };
    aggregations[`${name}_count`] = { value: 1 };
  }
  return aggregations;
};

const startEngine = () => new Promise<MockEngine>((resolve) => {
  const seen: string[] = [];
  const respond = (req: http.IncomingMessage, res: http.ServerResponse, body: string): void => {
    seen.push(`${req.method} ${req.url}`);
    const url = req.url || '';
    if (engineMode === 'engine500') {
      res.writeHead(500, { 'Content-Type': 'application/json', ...PRODUCT_HEADERS });
      res.end(JSON.stringify({ error: { type: 'internal_error', reason: 'boom' }, status: 500 }));
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, PRODUCT_HEADERS);
      res.end();
      return;
    }
    if (req.method === 'GET' && url.includes('/_alias/')) {
      res.writeHead(200, { 'Content-Type': 'application/json', ...PRODUCT_HEADERS });
      res.end(JSON.stringify({ deces: { aliases: {} } }));
      return;
    }
    if (engineMode === 'queue429' || engineMode === 'memory429') {
      const error = engineMode === 'queue429'
        ? { type: 'es_rejected_execution_exception', reason: 'queue wait limit [150] ms' }
        : { type: 'circuit_breaking_exception', reason: 'Data too large, memory_limit' };
      res.writeHead(429, { 'Content-Type': 'application/json', ...PRODUCT_HEADERS });
      res.end(JSON.stringify({ error, status: 429 }));
      return;
    }
    const sendSearch = (): void => {
      let parsed: any;
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        parsed = {};
      }
      const payload = parsed?.aggs
        ? { ...searchPayload, aggregations: aggregationsFor(parsed.aggs) }
        : searchPayload;
      res.writeHead(200, { 'Content-Type': 'application/json', ...PRODUCT_HEADERS });
      res.end(JSON.stringify(payload));
    };
    if (engineMode === 'slow') {
      const timer = setTimeout(sendSearch, 1500);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    sendSearch();
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => respond(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      url: `http://127.0.0.1:${port}`,
      seen,
      close: () => new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
    });
  });
});

describe('readonly_copy startup validation', () => {
  it('fails fast without ES_URL (no fallback)', async () => {
    process.env.BACKEND_MODE = 'readonly_copy';
    delete process.env.ES_URL;
    process.env.BACKEND_COPY_TOKEN = COPY_TOKEN;
    vi.resetModules();
    await expect(import('./server')).rejects.toThrow(/ES_URL/);
    restoreEnv();
    vi.resetModules();
  });

  it('fails fast without BACKEND_COPY_TOKEN', async () => {
    process.env.BACKEND_MODE = 'readonly_copy';
    process.env.ES_URL = 'http://127.0.0.1:9200';
    delete process.env.BACKEND_COPY_TOKEN;
    vi.resetModules();
    await expect(import('./server')).rejects.toThrow(/BACKEND_COPY_TOKEN/);
    restoreEnv();
    vi.resetModules();
  });

  it('fails fast on a BACKEND_MODE typo instead of starting public', async () => {
    process.env.BACKEND_MODE = 'readonly-copy';
    process.env.ES_URL = 'http://127.0.0.1:9200';
    process.env.BACKEND_COPY_TOKEN = COPY_TOKEN;
    vi.resetModules();
    await expect(import('./server')).rejects.toThrow(/BACKEND_MODE/);
    restoreEnv();
    vi.resetModules();
  });
});

describe('readonly_copy HTTP admission gate', () => {
  let request: ReturnType<typeof supertest>;
  let engine: MockEngine;

  const searchCalls = (): number => engine.seen.filter((line) => line.includes('_search')).length;

  const withMode = async (mode: EngineMode, run: () => Promise<void>): Promise<void> => {
    engineMode = mode;
    try {
      await run();
    } finally {
      engineMode = 'ok';
    }
  };

  beforeAll(async () => {
    engine = await startEngine();
    process.env.BACKEND_MODE = 'readonly_copy';
    process.env.ES_URL = engine.url;
    process.env.BACKEND_COPY_TOKEN = COPY_TOKEN;
    process.env.BACKEND_PROXY_PATH = API;
    vi.resetModules();
    const { app } = await import('./server');
    request = supertest(app);
  });

  afterAll(async () => {
    await engine.close();
    restoreEnv();
    vi.resetModules();
  });

  it('serves healthcheck and readiness without a token or Redis', async () => {
    const health = await request.get(`${API}/healthcheck`);
    expect(health.status).toBe(200);
    expect(health.body.msg).toBe('OK');

    const readiness = await request.get(`${API}/readiness`);
    expect(readiness.status).toBe(200);
    expect(readiness.body.mode).toBe('readonly_copy');
    expect(readiness.body.dependencies.engine).toBe(true);
    expect(readiness.body.dependencies.indexGeneration).toBe('deces');
    expect(readiness.body.dependencies).not.toHaveProperty('redis');
  });

  it('reports readiness 503 when the engine is down', async () => {
    await withMode('engine500', async () => {
      const readiness = await request.get(`${API}/readiness`);
      expect(readiness.status).toBe(503);
      expect(readiness.body.mode).toBe('readonly_copy');
    });
  });

  it('rejects business routes without the internal token', async () => {
    const missing = await request.get(`${API}/search`).query({ q: 'Georges' });
    expect(missing.status).toBe(401);

    const wrong = await request.get(`${API}/search`)
      .query({ q: 'Georges' })
      .set('X-MatchID-Copy-Auth', 'wrong-token');
    expect(wrong.status).toBe(401);
  });

  it('serves the allowed search route with the internal token', async () => {
    const res = await request.get(`${API}/search`)
      .query({ q: 'Georges' })
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.response.total).toBe(0);
    expect(engine.seen.some((line) => line.includes('/deces/_search'))).toBe(true);
  });

  it('serves POST /search with a valid JSON body and token', async () => {
    const res = await request.post(`${API}/search`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ q: 'Georges' });
    expect(res.status).toBe(200);
    expect(res.body.response.total).toBe(0);
  });

  it('serves GET /agg and POST /agg single non-date aggregations', async () => {
    const getAgg = await request.get(`${API}/agg`)
      .query({ firstName: 'Harry', aggs: 'sex' })
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(getAgg.status).toBe(200);
    expect(getAgg.body.response.aggregations).toHaveLength(1);

    const postAgg = await request.post(`${API}/agg`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ aggs: ['sex'] });
    expect(postAgg.status).toBe(200);
    expect(postAgg.body.response.aggregations).toHaveLength(1);
  });

  it('serves GET /id/{id} with the internal token', async () => {
    const res = await request.get(`${API}/id/VhfumwT3QnUq`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.response.total).toBe(0);
  });

  it('refuses write and admin routes even with the internal token', async () => {
    const auth = await request.post(`${API}/auth`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ user: 'user1@gmail.com', password: 'magicPass' });
    expect(auth.status).toBe(403);

    const update = await request.post(`${API}/id/ABCDEFGHIJKL`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ lastName: 'X' });
    expect(update.status).toBe(403);

    const queue = await request.get(`${API}/queue`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(queue.status).toBe(403);

    const version = await request.get(`${API}/version`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(version.status).toBe(403);
  });

  it('refuses scroll and csv exports in the copy', async () => {
    const scroll = await request.get(`${API}/search`)
      .query({ q: 'Georges', scroll: '1m' })
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(scroll.status).toBe(403);

    const csv = await request.post(`${API}/search`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .set('Accept', 'text/csv')
      .send({ q: 'Georges' });
    expect(csv.status).toBe(403);
  });

  it('refuses composite and date aggregations before any engine call', async () => {
    const before = searchCalls();

    const composite = await request.post(`${API}/agg`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ aggs: ['sex', 'deathAge'] });
    expect(composite.status).toBe(403);
    expect(composite.body.msg).toContain('single-dimension');

    const dates = await request.post(`${API}/agg`)
      .set('X-MatchID-Copy-Auth', COPY_TOKEN)
      .send({ aggs: ['birthDate'] });
    expect(dates.status).toBe(403);

    expect(searchCalls()).toBe(before);
  });

  it('propagates a queue 429 with X-Copy-Shed on /search', async () => {
    await withMode('queue429', async () => {
      const res = await request.get(`${API}/search`)
        .query({ q: 'Georges' })
        .set('X-MatchID-Copy-Auth', COPY_TOKEN);
      expect(res.status).toBe(429);
      expect(res.headers['x-copy-shed']).toBe('queue');
      expect(typeof res.body.msg).toBe('string');
      expect(res.body.msg.length).toBeGreaterThan(0);
    });
  });

  it('propagates a memory 429 with X-Copy-Shed on /agg', async () => {
    await withMode('memory429', async () => {
      const res = await request.post(`${API}/agg`)
        .set('X-MatchID-Copy-Auth', COPY_TOKEN)
        .send({ aggs: ['sex'] });
      expect(res.status).toBe(429);
      expect(res.headers['x-copy-shed']).toBe('memory');
      expect(typeof res.body.msg).toBe('string');
      expect(res.body.msg.length).toBeGreaterThan(0);
    });
  });

  it('propagates a slow engine as 504 on POST /search', async () => {
    await withMode('slow', async () => {
      const res = await request.post(`${API}/search`)
        .set('X-MatchID-Copy-Auth', COPY_TOKEN)
        .send({ q: 'Georges' });
      expect(res.status).toBe(504);
      expect(typeof res.body.msg).toBe('string');
    });
  });

  it('propagates an engine 500 as 503 on /search', async () => {
    await withMode('engine500', async () => {
      const res = await request.get(`${API}/search`)
        .query({ q: 'Georges' })
        .set('X-MatchID-Copy-Auth', COPY_TOKEN);
      expect(res.status).toBe(503);
      expect(typeof res.body.msg).toBe('string');
      expect(res.body.msg.length).toBeGreaterThan(0);
    });
  });
});

describe('readonly_copy without BACKEND_PROXY_PATH', () => {
  let request: ReturnType<typeof supertest>;
  let engine: MockEngine;

  beforeAll(async () => {
    engine = await startEngine();
    process.env.BACKEND_MODE = 'readonly_copy';
    process.env.ES_URL = engine.url;
    process.env.BACKEND_COPY_TOKEN = COPY_TOKEN;
    delete process.env.BACKEND_PROXY_PATH;
    vi.resetModules();
    const { app } = await import('./server');
    request = supertest(app);
  });

  afterAll(async () => {
    await engine.close();
    restoreEnv();
    vi.resetModules();
  });

  it('still serves probes and closed routes under the tsoa prefix', async () => {
    const health = await request.get(`${API}/healthcheck`);
    expect(health.status).toBe(200);

    const readiness = await request.get(`${API}/readiness`);
    expect(readiness.status).toBe(200);

    const search = await request.get(`${API}/search`)
      .query({ q: 'Georges' })
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(search.status).toBe(200);
  });

  it('refuses unprefixed paths instead of treating them as relative routes', async () => {
    const res = await request.get('/search')
      .query({ q: 'Georges' })
      .set('X-MatchID-Copy-Auth', COPY_TOKEN);
    expect(res.status).toBe(403);
  });
});

