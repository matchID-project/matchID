import crypto from 'crypto';

/**
 * Run-mode selection for the single deces-backend image.
 *
 * - `public` (default): the historical backend A, unchanged behaviour.
 * - `readonly_copy`: the read-only copy B serving only the closed set of
 *   search/aggregation routes behind the internal Y -> B gate (arbitrage A1).
 *   No Redis, no BullMQ workers, no SMTP, no disk writes in this mode.
 */
export type BackendMode = 'public' | 'readonly_copy';

export const getBackendMode = (): BackendMode => {
  const raw = process.env.BACKEND_MODE;
  const mode = raw === undefined ? '' : raw.trim();
  if (mode === '' || mode === 'public') {
    return 'public';
  }
  if (mode === 'readonly_copy') {
    return 'readonly_copy';
  }
  // Fail closed: a typo must never silently start the public backend (with
  // its workers, writes and Redis) on a pod meant to be the readonly copy.
  throw new Error(`Invalid BACKEND_MODE "${raw}": expected "public" or "readonly_copy"`);
};

export const isReadonlyCopy = (): boolean => getBackendMode() === 'readonly_copy';

/** Exact copy budget towards the engine (surch), in milliseconds. */
export const COPY_ENGINE_TIMEOUT_MS = 650;

export const getEngineRequestTimeoutMs = (): number => {
  if (!isReadonlyCopy()) {
    return 30000;
  }
  const requested = Number(process.env.ES_REQUEST_TIMEOUT_MS || COPY_ENGINE_TIMEOUT_MS);
  const bounded = Number.isFinite(requested) && requested > 0 ? requested : COPY_ENGINE_TIMEOUT_MS;
  return Math.min(bounded, COPY_ENGINE_TIMEOUT_MS);
};

/** Internal Y -> B authentication header (arbitrage A1, shared token). */
export const COPY_AUTH_HEADER = 'x-matchid-copy-auth';

export const getCopyToken = (): string => (process.env.BACKEND_COPY_TOKEN || '').trim();

export const getCopyMaxConcurrency = (): number => {
  const parsed = Number(process.env.BACKEND_COPY_MAX_CONCURRENCY || 8);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 8;
};

/** Constant-time token comparison (lengths are not secret). */
export const timingSafeTokenEqual = (provided: string, expected: string): boolean => {
  if (!provided || !expected) {
    return false;
  }
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) {
    // Keep a comparison on the path so timing does not leak length early.
    crypto.timingSafeEqual(expectedBuffer, expectedBuffer);
    return false;
  }
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
};

/**
 * Fail-fast startup validation for the readonly copy: ES_URL and the internal
 * copy token are mandatory, with no silent fallback.
 */
/**
 * Normalize an engine URL coming from the environment. Deployment wiring
 * provides ES_URL as a bare `host:port` (compose interpolation
 * `${ES_HOST}:${ES_PORT}`) with no scheme, which the Elasticsearch client
 * rejects. Scheme-less values gain `http://`; values already carrying a
 * scheme are returned unchanged. Throws when the result has no host.
 */
export const normalizeEngineUrl = (raw: string): string => {
  const value = raw.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) ? value : `http://${value}`;
  const url = new URL(withScheme);
  if (!url.hostname) {
    throw new Error('ES_URL has no host');
  }
  return withScheme;
};

export const assertReadonlyStartupConfig = (): void => {
  if (!isReadonlyCopy()) {
    return;
  }
  if (!(process.env.ES_URL || '').trim()) {
    throw new Error('ES_URL is required in readonly_copy mode (no fallback to http://elasticsearch:9200)');
  }
  try {
    normalizeEngineUrl(process.env.ES_URL);
  } catch {
    throw new Error('Invalid ES_URL in readonly_copy mode: expected a reachable engine URL such as http://host:9200');
  }
  if (!(process.env.BACKEND_COPY_TOKEN || '').trim()) {
    throw new Error('BACKEND_COPY_TOKEN is required in readonly_copy mode');
  }
};
