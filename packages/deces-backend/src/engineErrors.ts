/**
 * Engine (Elasticsearch / surch) error classification for the readonly copy.
 *
 * A 429 from the engine is shed either because its search queue is full
 * (`es_rejected_execution_exception`: queue_full / queue_bytes / queue wait
 * limit) or because of a circuit breaker on memory
 * (`circuit_breaking_exception` / memory_limit). The copy propagates the
 * distinction as `X-Copy-Shed: queue|memory` (R3) instead of masking the
 * failure behind an empty HTTP 200.
 */
export type ShedKind = 'queue' | 'memory';

export class EngineRequestError extends Error {
  readonly statusCode: number;
  readonly shed?: ShedKind;

  constructor(message: string, statusCode: number, shed?: ShedKind) {
    super(message);
    this.name = 'EngineRequestError';
    this.statusCode = statusCode;
    this.shed = shed;
  }
}

export interface ClassifiedEngineError {
  statusCode: number;
  shed?: ShedKind;
  message: string;
}

const engineErrorParts = (err: any): { status: number | undefined; haystack: string } => {
  const metaBody = err?.meta?.body ?? err?.body;
  const bodyError = metaBody?.error ?? metaBody;
  const type = typeof bodyError?.type === 'string' ? bodyError.type : '';
  const reason = typeof bodyError?.reason === 'string' ? bodyError.reason : '';
  // The type/reason may only be carried by error.root_cause[0], and a raw
  // string body carries them as plain text: fold both into the haystack.
  const rootCause = Array.isArray(bodyError?.root_cause) ? bodyError.root_cause[0] : undefined;
  const rootType = typeof rootCause?.type === 'string' ? rootCause.type : '';
  const rootReason = typeof rootCause?.reason === 'string' ? rootCause.reason : '';
  const rawBody = typeof metaBody === 'string' ? metaBody : '';
  const message = err instanceof Error ? err.message : String(err ?? '');
  const status = err?.meta?.statusCode ?? err?.statusCode ?? bodyError?.status ?? rootCause?.status ?? err?.status;
  return {
    status: typeof status === 'number' ? status : undefined,
    haystack: `${type} ${reason} ${rootType} ${rootReason} ${rawBody} ${message}`.toLowerCase(),
  };
};

export const classifyEngineError = (err: any): ClassifiedEngineError => {
  const { status, haystack } = engineErrorParts(err);

  const isMemoryShed = haystack.includes('circuit_breaking')
    || haystack.includes('memory_limit')
    || haystack.includes('memory limit');
  if (isMemoryShed) {
    return { statusCode: 429, shed: 'memory', message: 'Engine overloaded (memory), please retry later' };
  }

  if (status === 429 || haystack.includes('es_rejected_execution_exception')) {
    if (haystack.includes('es_rejected_execution_exception')
      || haystack.includes('queue_full')
      || haystack.includes('queue_bytes')
      || haystack.includes('queue wait')) {
      return { statusCode: 429, shed: 'queue', message: 'Engine overloaded (queue), please retry later' };
    }
    // Unrecognised 429 motif: do not guess a shed kind (Y's outage breaker
    // must still see it); propagate the bare 429.
    return { statusCode: 429, message: 'Engine overloaded, please retry later' };
  }

  const name = err instanceof Error ? err.name : '';
  const causeName = typeof err?.cause?.name === 'string' ? err.cause.name : '';
  if (
    name === 'AbortError' || name === 'TimeoutError'
    || causeName === 'AbortError' || causeName === 'TimeoutError'
    || haystack.includes('aborted') ||
    haystack.includes('request timeout') ||
    haystack.includes('timed out') ||
    haystack.includes('timeout')
  ) {
    return { statusCode: 504, message: 'Engine request timed out' };
  }

  if (
    (status !== undefined && status >= 500) ||
    haystack.includes('econnrefused') ||
    haystack.includes('enotfound') ||
    haystack.includes('econnreset') ||
    haystack.includes('connection')
  ) {
    return { statusCode: 503, message: 'Engine unavailable' };
  }

  return { statusCode: status ?? 500, message: 'Engine request failed' };
};

/**
 * Translate a classified engine error onto a tsoa controller response:
 * HTTP status plus the `X-Copy-Shed` header for shed 429s.
 * Returns false when the error is not an engine error to propagate.
 */
export const applyEngineErrorToController = (controller: any, err: any): boolean => {
  const statusCode = err?.statusCode;
  if (typeof statusCode !== 'number') {
    return false;
  }
  controller.setStatus(statusCode);
  if (err?.shed === 'queue' || err?.shed === 'memory') {
    controller.setHeader('X-Copy-Shed', err.shed);
  }
  return true;
};
