import { estypes } from '@elastic/elasticsearch';
import { performance } from 'node:perf_hooks';
import { queueBulkCapture, recordBulkEngineFailure, sampleBulkCapture, type BulkCaptureMetadata } from './bulkCapture';
import { getClient, getSearchIndex } from './elasticsearch';
import loggerStream from './logger';
import { BodyResponse, ScrolledResponse } from './models/body';
import { hitCount, recordEngineTime, SearchAccessLog } from './searchAccessLog';
import { getEngineRequestTimeoutMs, isReadonlyCopy } from './backendMode';
import { classifyEngineError, EngineRequestError } from './engineErrors';
import { combineAbortSignals, getContextSignal } from './requestContext';

const log = (json:any) => {
  loggerStream.write(JSON.stringify({
    "backend": {
      "server-date": new Date(Date.now()).toISOString(),
      ...json
    }
  }));
}

const logError = (json:any) => {
  loggerStream.error(JSON.stringify({
    "backend": {
      "server-date": new Date(Date.now()).toISOString(),
      ...json
    }
  }));
}

const isBodyResponse = (body: BodyResponse|ScrolledResponse): body is BodyResponse => {
  return 'query' in body;
}

export interface RunRequestOptions {
  signal?: AbortSignal;
}

type SignalOption = AbortSignal | RunRequestOptions | undefined;

const resolveExplicitSignal = (options: SignalOption): AbortSignal | undefined => {
  if (!options) {
    return undefined;
  }
  return typeof AbortSignal !== 'undefined' && options instanceof AbortSignal
    ? options
    : (options as RunRequestOptions).signal;
}

const isSignalOption = (value: unknown): value is SignalOption =>
  (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal)
  || (Boolean(value) && typeof value === 'object' && 'signal' in (value as Record<string, unknown>));

export const runRequest = async (
  body: BodyResponse|ScrolledResponse, scroll: string,
  accessLogOrOptions?: SearchAccessLog | SignalOption, options?: SignalOption
): Promise<any> => {
  const readonly = isReadonlyCopy();
  if (readonly && (scroll || body.scroll_id)) {
    throw new EngineRequestError('Scroll requests are disabled in readonly_copy mode', 403);
  }
  const accessLog = isSignalOption(accessLogOrOptions) ? undefined : accessLogOrOptions;
  const explicitSignal = resolveExplicitSignal(options) ?? resolveExplicitSignal(accessLogOrOptions as SignalOption);
  const client = getClient();
  // Only pass a signal option to the client when there is one (or a copy
  // deadline): public calls keep the exact historical call shape.
  const combined = (explicitSignal || getContextSignal() || readonly)
    ? combineAbortSignals(
        [explicitSignal, getContextSignal()],
        readonly ? getEngineRequestTimeoutMs() : undefined,
      )
    : undefined;
  const signalArg = combined ? [{ signal: combined.signal }] : [];
  let operation = 'unknown';
  const startedAt = accessLog && performance.now();
  let response: estypes.SearchResponse | estypes.ScrollResponse;
  try {
    if (body.scroll_id) {
      operation = 'scroll';
      response = await client.scroll({
        scroll_id: body.scroll_id,
        scroll
      }, ...signalArg);
    } else if (scroll && isBodyResponse(body)) {
      operation = 'search_with_scroll';
      response = await client.search({
        index: getSearchIndex(),
        scroll,
        body: body as any
      }, ...signalArg);
    } else if (isBodyResponse(body)) {
      operation = 'search';
      response = await client.search({
        index: getSearchIndex(),
        body: body as any
      }, ...signalArg);
    } else {
      operation = 'invalid_body_type';
      throw new Error('Invalid request body type');
    }
  } catch (error) {
    recordEngineTime(accessLog, startedAt);
    const classified = classifyEngineError(error);
    if (readonly) {
      // Never mask an engine failure as an empty HTTP 200 in the copy:
      // propagate the classified status (429 + shed, 503, 504) to the controller
      // and log at error level so 503/504 failures are not silently dropped.
      logError({
        engineStatus: classified.statusCode,
        shed: classified.shed,
        msg: `Engine request failed during ${operation}`
      });
      throw new EngineRequestError(classified.message, classified.statusCode, classified.shed);
    }
    log({
      code: 'SEARCH_ENGINE_REQUEST_FAILED',
      msg: `Elasticsearch request failed during ${operation}`
    });

    return {
      took: 0,
      hits: {
        total: {
          value: 0
        },
        max_score: 0,
        hits: []
      },
      status: 500,
      statusText: 'Elasticsearch request failed',
      error: true
    };
  } finally {
    combined?.cleanup();
  }
  recordEngineTime(accessLog, startedAt);
  // Scroll and composite aggregation calls repeat the original hit total.
  if (accessLog && accessLog.hits !== null) {
    const hits = hitCount(response);
    if (hits === null || accessLog.hits === undefined) accessLog.hits = hits;
  }
  return response;
};

export const runBulkRequest = async (
  bulkRequest: any, accessLog?: SearchAccessLog, csv?: true | (() => BulkCaptureMetadata), captureSelected?: boolean, options?: SignalOption
): Promise<estypes.MsearchResponse> => {
  if (isReadonlyCopy()) {
    throw new EngineRequestError('Bulk requests are disabled in readonly_copy mode', 403);
  }
  const client = getClient();
  const sampled = csv && sampleBulkCapture(captureSelected);
  const startedAt = (accessLog || sampled) ? performance.now() : undefined;
  let serialized: string | undefined;
  if (sampled) {
    // Match the client's precedence for searches and body. Transport metadata
    // can contain compressed bytes or omit the body entirely.
    try {
      const key = 'searches' in bulkRequest ? 'searches' : 'body';
      const body = bulkRequest[key];
      if (typeof body === 'string') {
        serialized = body;
      } else if (Array.isArray(body)) {
        const ndjson = client.serializer.ndserialize(body);
        if (typeof ndjson === 'string') {
          bulkRequest = {...bulkRequest, [key]: ndjson};
          serialized = ndjson;
        }
      }
    } catch {
      // Leave the original request available to the engine.
    }
  }
  const explicitSignal = resolveExplicitSignal(options);
  const combined = (explicitSignal || getContextSignal())
    ? combineAbortSignals([explicitSignal, getContextSignal()])
    : undefined;
  let response: estypes.MsearchResponse;
  try {
    response = combined
      ? await client.msearch(bulkRequest, { signal: combined.signal })
      : await client.msearch(bulkRequest);
  } catch {
    recordEngineTime(accessLog, startedAt);
    const message = 'Elasticsearch bulk request failed';
    if (csv) {
      recordBulkEngineFailure(Boolean(sampled));
      log({msg: message});
    }
    throw new Error(message);
  } finally {
    combined?.cleanup();
  }
  const engineMs = recordEngineTime(accessLog, startedAt);
  if (sampled) {
    queueBulkCapture(serialized, response, typeof csv === 'function' ? csv : undefined, Date.now(), engineMs);
  }
  if (accessLog && response?.responses?.length > 0) {
    let hits = 0;
    for (const item of response.responses) {
      const total = 'hits' in item ? hitCount(item) : undefined;
      if (total == null) {
        accessLog.hits = null;
        return response;
      }
      hits += total;
    }
    accessLog.hits = hits;
  }
  return response;
};
