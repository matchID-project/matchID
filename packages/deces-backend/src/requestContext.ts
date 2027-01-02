import { AsyncLocalStorage } from 'node:async_hooks';
import express from 'express';

/**
 * Per-request AbortSignal propagation.
 *
 * The signal middleware creates one AbortController per HTTP request and
 * aborts it when the response closes (client disconnect). The signal is
 * carried both on the express request (`requestSignal`) and in an
 * AsyncLocalStorage store, so controllers without a `@Request()` parameter
 * (GET /search, GET /id/{id}) still propagate cancellation to the engine
 * through `runRequest`.
 */
interface RequestSignalContext {
  signal: AbortSignal;
}

const storage = new AsyncLocalStorage<RequestSignalContext>();

export const getContextSignal = (): AbortSignal | undefined => storage.getStore()?.signal;

export const getRequestSignal = (req: express.Request): AbortSignal | undefined =>
  (req as any)?.requestSignal ?? getContextSignal();

export const requestSignalMiddleware = (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void => {
  const controller = new AbortController();
  (req as any).requestSignal = controller.signal;
  res.once('close', () => controller.abort());
  storage.run({ signal: controller.signal }, () => next());
};

interface CombinedSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

/**
 * Combine caller/context signals with an optional deadline.
 * The returned cleanup must be called once the engine call settles.
 */
export const combineAbortSignals = (
  signals: (AbortSignal | undefined)[],
  timeoutMs?: number,
): CombinedSignal => {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  const abort = (): void => controller.abort();

  for (const signal of signals) {
    if (!signal) {
      continue;
    }
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', abort));
    }
  }

  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(abort, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
      }
      cleanups.forEach((cleanup) => cleanup());
    },
  };
};
