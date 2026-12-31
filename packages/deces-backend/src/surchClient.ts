import { performance } from 'node:perf_hooks';
import { log, type BreakerConfig } from './surchConfig';

export class SurchError extends Error {}

export const errorReason = (error: unknown): string => {
  if (error instanceof SurchError) return error.message;
  const name = (error as Error)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return name === 'SyntaxError' ? 'invalid_response' : 'request_failed';
};

export const postSurch = async (
  url: string, body: string, signal: AbortSignal, contentType = 'application/json'
): Promise<any> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {'content-type': contentType, accept: 'application/json'},
    body,
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch((): void => undefined);
    throw new SurchError(`http_${response.status}`);
  }
  return response.json();
};

type BreakerState = 'closed' | 'open' | 'half-open';

// User requests and copies each have their own circuit: a failing copy must not change what serves users.
export const createBreaker = (path: 'service' | 'copy') => {
  let failures: number[] = [];
  let openUntil: number | undefined;
  let probing = false;
  let openings = 0;
  let rejections = 0;

  const state = (): BreakerState => {
    if (openUntil === undefined) return 'closed';
    return performance.now() < openUntil ? 'open' : 'half-open';
  };
  const close = () => {
    failures = [];
    openUntil = undefined;
    probing = false;
  };
  const open = (config: BreakerConfig) => {
    close();
    openUntil = performance.now() + config.breakerOpenMs;
    openings++;
    log({
      level: 'warning', code: 'SURCH_BREAKER_OPEN', path,
      msg: `surch is failing; no ${path} request to surch for ${config.breakerOpenMs} ms`,
    });
  };

  return {
    // Once the open period has elapsed, a single request probes surch; the others are refused.
    admit: (config: BreakerConfig): {probe: boolean} | undefined => {
      if (!config.breaker || openUntil === undefined) return {probe: false};
      if (state() === 'open' || probing) {
        rejections++;
        return undefined;
      }
      probing = true;
      return {probe: true};
    },
    record: (config: BreakerConfig, probe: boolean, healthy: boolean) => {
      if (!config.breaker) return;
      if (probe) {
        if (!healthy) return open(config);
        close();
        log({code: 'SURCH_BREAKER_CLOSED', path, msg: 'surch answers again'});
        return;
      }
      // Requests sent before the circuit opened can still finish: only the probe decides from then on.
      if (healthy || openUntil !== undefined) return;
      const now = performance.now();
      failures = [...failures.filter(at => now - at < config.breakerWindowMs), now];
      if (failures.length >= config.breakerThreshold) open(config);
    },
    // An abandoned probe says nothing about surch: let another request probe it.
    release: (probe: boolean) => { if (probe) probing = false; },
    stats: (config: BreakerConfig) => ({
      breakerState: config.breaker ? state() : 'disabled', breakerOpenings: openings, breakerRejections: rejections,
    }),
    reset: () => {
      close();
      openings = 0;
      rejections = 0;
    },
  };
};
