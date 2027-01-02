import express from 'express';
import {
  COPY_AUTH_HEADER,
  getCopyMaxConcurrency,
  getCopyToken,
  isReadonlyCopy,
  timingSafeTokenEqual,
} from './backendMode';

export interface CopyGateOptions {
  maxConcurrency?: number;
  proxyPath?: string;
}

// tsoa registers every route under this prefix (src/tsoa.ts basePath); it is
// also the BACKEND_PROXY_PATH value of the production deployment. When the
// variable is absent the gate must still admit the prefixed routes instead
// of rejecting 100% of the traffic (probes included).
const DEFAULT_PROXY_PATH = '/deces/api/v1';

const resolveProxyPath = (options: CopyGateOptions): string => {
  const raw = options.proxyPath ?? process.env.BACKEND_PROXY_PATH ?? DEFAULT_PROXY_PATH;
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_PROXY_PATH;
};

const getCopyAuthHeader = (req: express.Request): string | undefined => {
  const headers = req.headers || {};
  const value = headers[COPY_AUTH_HEADER] ?? headers['X-MatchID-Copy-Auth'];
  // Duplicated auth headers are ambiguous: fail closed.
  if (Array.isArray(value)) {
    return value.length === 1 ? value[0] : undefined;
  }
  return value;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  (Boolean(value) && typeof value === 'object' && !Array.isArray(value))
    ? value as Record<string, unknown>
    : {};

const hasScroll = (source: Record<string, unknown>): boolean =>
  Boolean(source.scroll || source.scrollId);

// Returns true when page/size (when present) cannot be read as one finite
// number or when page * size exceeds the copy window. Duplicated query
// parameters arrive as arrays: treating them as valid would bypass the
// window (Number(['50', '50']) is NaN), so they are refused.
const exceedsPageWindow = (source: Record<string, unknown>): boolean => {
  const read = (key: string, fallback: number): number | undefined => {
    const value = source[key];
    if (value === undefined) {
      return fallback;
    }
    if (Array.isArray(value) || (Boolean(value) && typeof value === 'object')) {
      return undefined;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const size = read('size', 20);
  const page = read('page', 1);
  if (size === undefined || page === undefined) {
    return true;
  }
  return size * page > 10000;
};

const acceptForbidden = (accept: string): boolean => {
  const lower = accept.toLowerCase();
  if (lower.includes('text/csv')) {
    return true;
  }
  if (/application\/json\s*;\s*q\s*=\s*0(?:\.0+)?\b/.test(lower)) {
    return true;
  }
  return lower.includes('text/html') && !lower.includes('application/json') && !lower.includes('*/*');
};

const requestPath = (req: express.Request): string =>
  req.path || (req.url || '').split('?')[0] || '';

const splitProxyPath = (rawPath: string, proxyPath: string): string | undefined =>
  (rawPath === proxyPath || rawPath.startsWith(`${proxyPath}/`))
    ? rawPath.slice(proxyPath.length) || '/'
    : undefined;

const forbidden = (res: express.Response): void => {
  res.status(403).json({ msg: 'Forbidden in readonly_copy mode' });
};

/**
 * Upstream admission gate for the readonly copy (arbitrage A1: internal
 * network rule plus shared token, no mTLS). Mounted BEFORE express.json()
 * in readonly_copy mode only, so token, closed surface, Accept, query and
 * concurrency are decided before any unauthenticated body is buffered or
 * parsed. The body checks (scroll, page window) also run here when a body
 * is already present (unit calls) and again in createCopyBodyGate() right
 * after parsing. Allows exactly the five closed routes plus the
 * health/readiness probes; everything else is refused: 401 without a valid
 * token (checked first, so the surface is not enumerable), then 403.
 */
export const createCopyGate = (options: CopyGateOptions = {}) => {
  let inFlight = 0;
  const maxConcurrency = (): number => options.maxConcurrency ?? getCopyMaxConcurrency();

  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    if (!isReadonlyCopy()) {
      next();
      return;
    }

    const proxyPath = resolveProxyPath(options);
    const relPath = splitProxyPath(requestPath(req), proxyPath);
    if (relPath === undefined) {
      forbidden(res);
      return;
    }

    const method = req.method;
    if (method === 'GET' && (relPath === '/healthcheck' || relPath === '/readiness')) {
      next();
      return;
    }

    const expectedToken = getCopyToken();
    const providedToken = getCopyAuthHeader(req);
    if (!expectedToken || !providedToken || !timingSafeTokenEqual(providedToken, expectedToken)) {
      res.status(401).json({ msg: 'Unauthorized' });
      return;
    }

    const isIdRoute = method === 'GET' && /^\/id\/[A-Za-z0-9_-]{12}$/.test(relPath);
    const isSearchOrAgg = (method === 'GET' || method === 'POST') && (relPath === '/search' || relPath === '/agg');
    if (!isIdRoute && !isSearchOrAgg) {
      forbidden(res);
      return;
    }

    const query = asRecord((req as any).query);
    const body = asRecord((req as any).body);
    if (acceptForbidden(req.headers?.accept || '')
      || hasScroll(query) || hasScroll(body)
      || exceedsPageWindow(query) || exceedsPageWindow(body)) {
      forbidden(res);
      return;
    }

    if (inFlight >= maxConcurrency()) {
      res.setHeader('X-Copy-Shed', 'queue');
      res.status(429).json({ msg: 'Too many concurrent requests in readonly_copy mode' });
      return;
    }

    inFlight += 1;
    (req as any).internalCopy = true;
    (req as any).user = { internalCopy: true };
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        inFlight = Math.max(0, inFlight - 1);
      }
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  };
};

/**
 * Body admission checks for the readonly copy, mounted right AFTER
 * express.json()/express.urlencoded(): the upstream gate cannot see the
 * parsed body yet. A refusal here still releases the concurrency slot
 * acquired upstream through the response finish/close listeners.
 */
export const createCopyBodyGate = (options: CopyGateOptions = {}) => {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    if (!isReadonlyCopy()) {
      next();
      return;
    }

    const relPath = splitProxyPath(requestPath(req), resolveProxyPath(options));
    if (relPath === '/healthcheck' || relPath === '/readiness') {
      next();
      return;
    }

    const body = asRecord((req as any).body);
    if (hasScroll(body) || exceedsPageWindow(body)) {
      forbidden(res);
      return;
    }
    next();
  };
};
