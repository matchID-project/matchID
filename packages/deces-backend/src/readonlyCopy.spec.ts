import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertReadonlyStartupConfig,
  getBackendMode,
  isReadonlyCopy,
  timingSafeTokenEqual,
} from './backendMode';
import { classifyEngineError } from './engineErrors';
import { buildClientOptions, resetClient } from './elasticsearch';
import { createCopyBodyGate, createCopyGate } from './copyGate';
import { expressAuthentication } from './authentification';
import { checkRedisHealth, getRedisClient } from './redisClient';
import { sendJobUpdate, sendOTP, sendUpdateConfirmation, validateOTP } from './mail';
import { runRequest } from './runRequest';

const MANAGED_ENV = [
  'BACKEND_MODE',
  'ES_URL',
  'ES_INDEX',
  'ES_REQUEST_TIMEOUT_MS',
  'BACKEND_COPY_TOKEN',
  'BACKEND_PROXY_PATH',
] as const;
const savedEnv: Record<string, string | undefined> = Object.fromEntries(
  MANAGED_ENV.map((key) => [key, process.env[key]]),
);

const restoreEnv = (): void => {
  for (const key of MANAGED_ENV) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  try {
    resetClient();
  } catch {
    // no client was created
  }
};

afterEach(restoreEnv);

const useReadonlyCopy = (overrides: Record<string, string | undefined> = {}): void => {
  process.env.BACKEND_MODE = 'readonly_copy';
  process.env.ES_URL = 'http://127.0.0.1:9200';
  process.env.BACKEND_COPY_TOKEN = 'copy-token';
  delete process.env.ES_INDEX;
  delete process.env.ES_REQUEST_TIMEOUT_MS;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
};

describe('backendMode', () => {
  it('defaults to public and switches to readonly_copy', () => {
    delete process.env.BACKEND_MODE;
    expect(getBackendMode()).toBe('public');
    expect(isReadonlyCopy()).toBe(false);
    process.env.BACKEND_MODE = 'readonly_copy';
    expect(getBackendMode()).toBe('readonly_copy');
    expect(isReadonlyCopy()).toBe(true);
  });

  it('fails closed on an unknown BACKEND_MODE instead of defaulting to public', () => {
    for (const typo of ['readonly-copy', 'READONLY_COPY', 'readoly_copy']) {
      process.env.BACKEND_MODE = typo;
      expect(() => getBackendMode()).toThrow(/BACKEND_MODE/);
      expect(() => isReadonlyCopy()).toThrow(/BACKEND_MODE/);
    }
    process.env.BACKEND_MODE = ' readonly_copy ';
    expect(getBackendMode()).toBe('readonly_copy');
  });

  it('rejects whitespace-only ES_URL and BACKEND_COPY_TOKEN', () => {
    useReadonlyCopy({ ES_URL: '   ' });
    expect(() => assertReadonlyStartupConfig()).toThrow(/ES_URL/);
    useReadonlyCopy({ BACKEND_COPY_TOKEN: '   ' });
    expect(() => assertReadonlyStartupConfig()).toThrow(/BACKEND_COPY_TOKEN/);
  });

  it('requires ES_URL and BACKEND_COPY_TOKEN in readonly_copy mode', () => {
    useReadonlyCopy({ ES_URL: undefined });
    expect(() => assertReadonlyStartupConfig()).toThrow(/ES_URL/);
    useReadonlyCopy({ BACKEND_COPY_TOKEN: undefined });
    expect(() => assertReadonlyStartupConfig()).toThrow(/BACKEND_COPY_TOKEN/);
    useReadonlyCopy();
    expect(() => assertReadonlyStartupConfig()).not.toThrow();
  });

  it('compares tokens in constant time', () => {
    expect(timingSafeTokenEqual('abc-token', 'abc-token')).toBe(true);
    expect(timingSafeTokenEqual('abc-token', 'abd-token')).toBe(false);
    expect(timingSafeTokenEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeTokenEqual('', 'abcd')).toBe(false);
  });
});

describe('elasticsearch client options', () => {
  it('honours ES_URL with a bounded timeout and no retries in readonly_copy', () => {
    useReadonlyCopy({ ES_URL: 'http://surch.internal:9200' });
    expect(buildClientOptions()).toMatchObject({
      node: 'http://surch.internal:9200',
      requestTimeout: 650,
      maxRetries: 0,
    });
  });

  it('caps ES_REQUEST_TIMEOUT_MS at 650 ms in readonly_copy', () => {
    useReadonlyCopy({ ES_REQUEST_TIMEOUT_MS: '5000' });
    expect(buildClientOptions().requestTimeout).toBe(650);
    useReadonlyCopy({ ES_REQUEST_TIMEOUT_MS: '200' });
    expect(buildClientOptions().requestTimeout).toBe(200);
  });

  it('refuses to fall back to elasticsearch:9200 in readonly_copy without ES_URL', () => {
    useReadonlyCopy({ ES_URL: undefined });
    expect(() => buildClientOptions()).toThrow(/ES_URL/);
  });

  it('keeps public defaults but honours ES_URL when set', () => {
    delete process.env.BACKEND_MODE;
    delete process.env.ES_URL;
    expect(buildClientOptions()).toMatchObject({
      node: 'http://elasticsearch:9200',
      requestTimeout: 30000,
      maxRetries: 3,
    });
    process.env.ES_URL = 'http://elsewhere:9200';
    expect(buildClientOptions().node).toBe('http://elsewhere:9200');
  });

  it('normalizes scheme-less ES_URL values from deployment wiring', () => {
    delete process.env.BACKEND_MODE;
    // Compose interpolates ES_URL as a bare host:port with no scheme.
    process.env.ES_URL = 'elasticsearch:9200';
    expect(buildClientOptions().node).toBe('http://elasticsearch:9200');
    // An empty host interpolation (`:9200`) falls back to the public default.
    process.env.ES_URL = ':9200';
    expect(buildClientOptions().node).toBe('http://elasticsearch:9200');
  });
});

describe('classifyEngineError (R3)', () => {
  const shedError = (type: string, reason: string) => ({
    meta: { statusCode: 429, body: { error: { type, reason } } },
    message: `${type}: ${reason}`,
  });

  it('classifies queue-full motifs as queue', () => {
    for (const reason of ['queue_full', 'queue_bytes', 'queue wait limit [150] ms']) {
      const classified = classifyEngineError(shedError('es_rejected_execution_exception', reason));
      expect(classified).toMatchObject({ statusCode: 429, shed: 'queue' });
    }
  });

  it('classifies circuit-breaking motifs as memory', () => {
    const classified = classifyEngineError(
      shedError('circuit_breaking_exception', 'Data too large, memory_limit'),
    );
    expect(classified).toMatchObject({ statusCode: 429, shed: 'memory' });
  });

  it('classifies timeouts as 504 and connection failures as 503', () => {
    expect(classifyEngineError(new Error('Request timed out'))).toMatchObject({ statusCode: 504 });
    expect(classifyEngineError(new Error('connect ECONNREFUSED 127.0.0.1:9200'))).toMatchObject({ statusCode: 503 });
  });

  it('reads motifs from root_cause and from raw string bodies', () => {
    const rootOnly = {
      meta: {
        statusCode: 429,
        body: { error: { root_cause: [{ type: 'es_rejected_execution_exception', reason: 'queue_full' }] } },
      },
      message: 'rejected',
    };
    expect(classifyEngineError(rootOnly)).toMatchObject({ statusCode: 429, shed: 'queue' });

    const rawBody = {
      meta: { statusCode: 429, body: '{"error":{"type":"circuit_breaking_exception","reason":"memory_limit"}}' },
      message: 'failed',
    };
    expect(classifyEngineError(rawBody)).toMatchObject({ statusCode: 429, shed: 'memory' });
  });

  it('classifies a circuit breaker as memory even outside a 429 status', () => {
    const serverError = {
      meta: { statusCode: 500, body: { error: { type: 'circuit_breaking_exception', reason: 'memory_limit' } } },
      message: 'circuit_breaking_exception',
    };
    expect(classifyEngineError(serverError)).toMatchObject({ statusCode: 429, shed: 'memory' });
  });

  it('does not guess a shed kind for an unrecognised 429 motif', () => {
    const generic = {
      meta: { statusCode: 429, body: { error: { type: 'too_many_requests', reason: 'slow down' } } },
      message: 'too_many_requests',
    };
    const classified = classifyEngineError(generic);
    expect(classified.statusCode).toBe(429);
    expect(classified.shed).toBeUndefined();
  });

  it('recognises TimeoutError names and abort causes as 504', () => {
    const timeoutNamed = new Error('timed out');
    timeoutNamed.name = 'TimeoutError';
    expect(classifyEngineError(timeoutNamed)).toMatchObject({ statusCode: 504 });

    const causeAbort = Object.assign(new Error('request failed'), {
      cause: Object.assign(new Error('aborted'), { name: 'AbortError' }),
    });
    expect(classifyEngineError(causeAbort)).toMatchObject({ statusCode: 504 });
  });
});

class FakeResponse extends EventEmitter {
  statusCode = 200;
  body: any;
  headers: Record<string, string> = {};

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(payload: any): this {
    this.body = payload;
    return this;
  }

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
}

const fakeRequest = (overrides: Record<string, any> = {}): any => ({
  method: 'GET',
  path: '/deces/api/v1/search',
  url: '/deces/api/v1/search',
  headers: {},
  query: {},
  body: undefined,
  ip: '127.0.0.1',
  ...overrides,
});

const withToken = (req: any): any => ({
  ...req,
  headers: { ...req.headers, 'x-matchid-copy-auth': 'copy-token' },
});

describe('copyGate admission (A1)', () => {
  const makeGate = () => {
    useReadonlyCopy();
    return createCopyGate({ maxConcurrency: 2, proxyPath: '/deces/api/v1' });
  };

  it('passes probes without a token', () => {
    const gate = makeGate();
    for (const path of ['/deces/api/v1/healthcheck', '/deces/api/v1/readiness']) {
      const next = vi.fn();
      gate(fakeRequest({ path, url: path }), new FakeResponse() as any, next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('requires the internal token on business routes', () => {
    const gate = makeGate();
    const missing = new FakeResponse();
    gate(fakeRequest(), missing as any, vi.fn());
    expect(missing.statusCode).toBe(401);

    const wrong = new FakeResponse();
    gate(fakeRequest({ headers: { 'x-matchid-copy-auth': 'wrong' } }), wrong as any, vi.fn());
    expect(wrong.statusCode).toBe(401);
  });

  it('marks validated requests as internalCopy', () => {
    const gate = makeGate();
    const req = withToken(fakeRequest());
    const next = vi.fn();
    gate(req, new FakeResponse() as any, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.internalCopy).toBe(true);
  });

  it('refuses every route outside the closed set', () => {
    const gate = makeGate();
    const cases = [
      fakeRequest({ method: 'POST', path: '/deces/api/v1/id/ABCDEFGHIJKL' }),
      fakeRequest({ method: 'POST', path: '/deces/api/v1/auth' }),
      fakeRequest({ method: 'POST', path: '/deces/api/v1/register' }),
      fakeRequest({ method: 'GET', path: '/deces/api/v1/queue' }),
      fakeRequest({ method: 'POST', path: '/deces/api/v1/search/csv' }),
      fakeRequest({ method: 'POST', path: '/deces/api/v1/webhook' }),
      fakeRequest({ method: 'GET', path: '/deces/api/v1/id/too-short' }),
    ];
    for (const req of cases) {
      const res = new FakeResponse();
      gate(withToken(req), res as any, vi.fn());
      expect(res.statusCode).toBe(403);
    }
  });

  it('refuses csv, scroll and oversized page windows', () => {
    const gate = makeGate();
    const csvRes = new FakeResponse();
    gate(withToken(fakeRequest({
      method: 'POST',
      headers: { accept: 'text/csv' },
      body: { q: 'Georges' },
    })), csvRes as any, vi.fn());
    expect(csvRes.statusCode).toBe(403);

    const scrollRes = new FakeResponse();
    gate(withToken(fakeRequest({ query: { scroll: '1m' } })), scrollRes as any, vi.fn());
    expect(scrollRes.statusCode).toBe(403);

    const pageRes = new FakeResponse();
    gate(withToken(fakeRequest({ query: { size: '100', page: '200' } })), pageRes as any, vi.fn());
    expect(pageRes.statusCode).toBe(403);
  });

  it('defaults the proxy path to the tsoa prefix when BACKEND_PROXY_PATH is absent', () => {
    useReadonlyCopy({ BACKEND_PROXY_PATH: undefined });
    const gate = createCopyGate({ maxConcurrency: 2 });

    const probeNext = vi.fn();
    gate(fakeRequest({ path: '/deces/api/v1/healthcheck', url: '/deces/api/v1/healthcheck' }), new FakeResponse() as any, probeNext);
    expect(probeNext).toHaveBeenCalledTimes(1);

    const searchNext = vi.fn();
    gate(withToken(fakeRequest()), new FakeResponse() as any, searchNext);
    expect(searchNext).toHaveBeenCalledTimes(1);

    const unprefixed = new FakeResponse();
    gate(withToken(fakeRequest({ path: '/search', url: '/search' })), unprefixed as any, vi.fn());
    expect(unprefixed.statusCode).toBe(403);
  });

  it('refuses duplicated page parameters, duplicated auth headers and uppercase CSV accepts', () => {
    const gate = makeGate();

    const dupPage = new FakeResponse();
    gate(withToken(fakeRequest({ query: { size: ['50', '50'], page: '1' } })), dupPage as any, vi.fn());
    expect(dupPage.statusCode).toBe(403);

    const dupAuth = new FakeResponse();
    gate(fakeRequest({
      headers: { 'x-matchid-copy-auth': ['copy-token', 'copy-token'] },
    }), dupAuth as any, vi.fn());
    expect(dupAuth.statusCode).toBe(401);

    const upperCsv = new FakeResponse();
    gate(withToken(fakeRequest({
      method: 'POST',
      headers: { accept: 'TEXT/CSV' },
      body: { q: 'Georges' },
    })), upperCsv as any, vi.fn());
    expect(upperCsv.statusCode).toBe(403);
  });

  it('body gate refuses scroll and oversized windows from the parsed body', () => {
    useReadonlyCopy();
    const bodyGate = createCopyBodyGate({ proxyPath: '/deces/api/v1' });

    const scrollRes = new FakeResponse();
    bodyGate(fakeRequest({ method: 'POST', body: { scroll: '1m' } }), scrollRes as any, vi.fn());
    expect(scrollRes.statusCode).toBe(403);

    const pageRes = new FakeResponse();
    bodyGate(fakeRequest({ method: 'POST', body: { size: 100, page: 200 } }), pageRes as any, vi.fn());
    expect(pageRes.statusCode).toBe(403);

    const okNext = vi.fn();
    bodyGate(fakeRequest({ method: 'POST', body: { q: 'Georges', size: 10, page: 1 } }), new FakeResponse() as any, okNext);
    expect(okNext).toHaveBeenCalledTimes(1);
  });

  it('sheds the (maxConcurrency + 1)-th concurrent request as queue', () => {
    const gate = makeGate();
    const res1 = new FakeResponse();
    const res2 = new FakeResponse();
    const res3 = new FakeResponse();
    gate(withToken(fakeRequest()), res1 as any, vi.fn());
    gate(withToken(fakeRequest()), res2 as any, vi.fn());
    gate(withToken(fakeRequest()), res3 as any, vi.fn());
    expect(res3.statusCode).toBe(429);
    expect(res3.headers['x-copy-shed']).toBe('queue');

    res1.emit('finish');
    const res4 = new FakeResponse();
    const next4 = vi.fn();
    gate(withToken(fakeRequest()), res4 as any, next4);
    expect(next4).toHaveBeenCalledTimes(1);
  });
});

describe('authentification in readonly_copy mode', () => {
  it('never bans the internal caller IP (tmp trap neutralised)', async () => {
    useReadonlyCopy();
    const req: any = { headers: {}, ip: '10.0.0.9', internalCopy: true };
    for (let i = 0; i < 350; i += 1) {
      await expect(expressAuthentication(req, 'tmp', ['user'])).resolves.toEqual({ internalCopy: true });
    }
  });

  it('rejects jwt security and unmarked calls in readonly_copy', async () => {
    useReadonlyCopy();
    const marked: any = { headers: {}, ip: '10.0.0.9', internalCopy: true };
    await expect(expressAuthentication(marked, 'jwt', ['user'])).rejects.toThrow(/readonly_copy/);
    const unmarked: any = { headers: {}, ip: '10.0.0.10' };
    await expect(expressAuthentication(unmarked, 'tmp', ['user'])).rejects.toThrow(/Internal copy/);
  });

  it('keeps public tmp anonymous behaviour', async () => {
    delete process.env.BACKEND_MODE;
    const req: any = { headers: {}, ip: '198.51.100.23' };
    await expect(expressAuthentication(req, 'tmp', ['user'])).resolves.toEqual({});
  });
});

describe('write-effect guards in readonly_copy mode', () => {
  it('refuses Redis client creation and reports Redis down', async () => {
    useReadonlyCopy();
    expect(() => getRedisClient()).toThrow(/readonly_copy/);
    await expect(checkRedisHealth()).resolves.toBe(false);
  });

  it('sends no mail in readonly_copy mode', async () => {
    useReadonlyCopy();
    await expect(sendOTP('someone@example.com')).resolves.toMatchObject({ valid: false });
    await expect(validateOTP('someone@example.com', '123456')).resolves.toBe(false);
    await expect(sendJobUpdate('someone@example.com', 'done', 'job-1')).resolves.toBe(false);
    await expect(sendUpdateConfirmation('someone@example.com', 'validated', '', 'abc')).resolves.toBe(false);
  });
});

interface MockEngine {
  url: string;
  seen: string[];
  close: () => Promise<void>;
}

const startMockEngine = (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<MockEngine> =>
  new Promise((resolve) => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      handler(req, res);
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

const jsonResponder = (status: number, payload: unknown) => (_req: http.IncomingMessage, res: http.ServerResponse): void => {
  // @elastic/elasticsearch 8.x rejects responses without the product header.
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-Elastic-Product': 'Elasticsearch' });
  res.end(JSON.stringify(payload));
};

const emptySearchPayload = {
  took: 1,
  timed_out: false,
  hits: { total: { value: 0, relation: 'eq' }, max_score: 0, hits: [] },
};

const delayedResponder = (delayMs: number) => (req: http.IncomingMessage, res: http.ServerResponse): void => {
  const timer = setTimeout(() => {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Elastic-Product': 'Elasticsearch' });
      res.end(JSON.stringify(emptySearchPayload));
    } catch {
      // client already went away
    }
  }, delayMs);
  req.on('close', () => clearTimeout(timer));
};

const runAgainstMock = async (
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (engine: MockEngine) => Promise<void>,
): Promise<void> => {
  const engine = await startMockEngine(handler);
  try {
    useReadonlyCopy({ ES_URL: engine.url });
    resetClient();
    await run(engine);
  } finally {
    resetClient();
    await engine.close();
  }
};

describe('runRequest against a mock engine', () => {
  it('propagates a queue 429 with shed=queue in readonly_copy', async () => {
    await runAgainstMock(
      jsonResponder(429, { error: { type: 'es_rejected_execution_exception', reason: 'queue wait limit [150] ms' }, status: 429 }),
      async () => {
        await expect(runRequest({ query: { match_all: {} } } as any, null as any))
          .rejects.toMatchObject({ statusCode: 429, shed: 'queue' });
      },
    );
  });

  it('propagates a circuit-breaker 429 with shed=memory in readonly_copy', async () => {
    await runAgainstMock(
      jsonResponder(429, { error: { type: 'circuit_breaking_exception', reason: 'Data too large, memory_limit' }, status: 429 }),
      async () => {
        await expect(runRequest({ query: { match_all: {} } } as any, null as any))
          .rejects.toMatchObject({ statusCode: 429, shed: 'memory' });
      },
    );
  });

  it('times out as 504 instead of waiting for a slow engine in readonly_copy', async () => {
    await runAgainstMock(delayedResponder(1500), async () => {
      process.env.ES_REQUEST_TIMEOUT_MS = '100';
      resetClient();
      await expect(runRequest({ query: { match_all: {} } } as any, null as any))
        .rejects.toMatchObject({ statusCode: 504 });
    });
  });

  it('propagates an abort signal to the engine call in readonly_copy', async () => {
    await runAgainstMock(delayedResponder(1500), async () => {
      const controller = new AbortController();
      const pending = runRequest({ query: { match_all: {} } } as any, null as any, { signal: controller.signal });
      setTimeout(() => controller.abort(), 30);
      await expect(pending).rejects.toMatchObject({ statusCode: 504 });
    });
  });

  it('rejects scroll requests before any engine call in readonly_copy', async () => {
    await runAgainstMock(jsonResponder(200, emptySearchPayload), async (engine) => {
      await expect(runRequest({ query: { match_all: {} } } as any, '1m' as any))
        .rejects.toMatchObject({ statusCode: 403 });
      expect(engine.seen).toHaveLength(0);
    });
  });

  it('honours ES_INDEX through getSearchIndex()', async () => {
    await runAgainstMock(jsonResponder(200, emptySearchPayload), async (engine) => {
      process.env.ES_INDEX = 'deces-copy-test';
      const result = await runRequest({ query: { match_all: {} } } as any, null as any);
      expect(result.hits.total.value).toBe(0);
      expect(engine.seen[0]).toContain('deces-copy-test');
    });
  });

  it('keeps the legacy synthetic error object in public mode', async () => {
    const engine = await startMockEngine(
      jsonResponder(400, { error: { type: 'index_not_found_exception', reason: 'no such index' }, status: 400 }),
    );
    try {
      delete process.env.BACKEND_MODE;
      process.env.ES_URL = engine.url;
      resetClient();
      const result = await runRequest({ query: { match_all: {} } } as any, null as any);
      expect(result.error).toBe(true);
      // Public mode keeps the whitened synthetic object from origin/main:
      // status 500 and a static statusText, never the raw engine message.
      expect(result.status).toBe(500);
      expect(result.statusText).toBe('Elasticsearch request failed');
    } finally {
      resetClient();
      await engine.close();
    }
  });
});
