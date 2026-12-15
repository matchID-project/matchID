import { estypes } from '@elastic/elasticsearch';
import { performance } from 'node:perf_hooks';
import { queueBulkCapture, recordBulkEngineFailure, sampleBulkCapture, type BulkCaptureMetadata } from './bulkCapture';
import { getClient } from './elasticsearch';
import loggerStream from './logger';
import { BodyResponse, ScrolledResponse } from './models/body';
import { hitCount, recordEngineTime, SearchAccessLog } from './searchAccessLog';

const log = (json:any) => {
  loggerStream.write(JSON.stringify({
    "backend": {
      "server-date": new Date(Date.now()).toISOString(),
      ...json
    }
  }));
}

const isBodyResponse = (body: BodyResponse|ScrolledResponse): body is BodyResponse => {
  return 'query' in body;
}

export const runRequest = async (body: BodyResponse|ScrolledResponse, scroll: string, accessLog?: SearchAccessLog): Promise<any> => {
  const client = getClient();
  let operation = 'unknown';
  const startedAt = accessLog && performance.now();
  let response: estypes.SearchResponse | estypes.ScrollResponse;
  try {
    if (body.scroll_id) {
      operation = 'scroll';
      response = await client.scroll({
        scroll_id: body.scroll_id,
        scroll
      });
    } else if (scroll && isBodyResponse(body)) {
      operation = 'search_with_scroll';
      response = await client.search({
        index: 'deces',
        scroll,
        body: body as any
      });
    } else if (isBodyResponse(body)) {
      operation = 'search';
      response = await client.search({
        index: 'deces',
        body: body as any
      });
    } else {
      operation = 'invalid_body_type';
      throw new Error('Invalid request body type');
    }
  } catch (error) {
    recordEngineTime(accessLog, startedAt);
    log({
      elasticsearchError: error.toString(),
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
      status: error.statusCode || 500,
      statusText: error.message || 'Internal Server Error',
      error: true
    };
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
  bulkRequest: any, accessLog?: SearchAccessLog, csv?: true | (() => BulkCaptureMetadata), captureSelected?: boolean
): Promise<estypes.MsearchResponse> => {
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
  let response: estypes.MsearchResponse;
  try {
    response = await client.msearch(bulkRequest);
  } catch (error) {
    recordEngineTime(accessLog, startedAt);
    if (csv) {
      recordBulkEngineFailure(Boolean(sampled));
      // Engine errors may include the submitted searches.
      const message = 'Elasticsearch bulk request failed';
      log({msg: message});
      throw new Error(message);
    }
    const errorMessage = `Elasticsearch bulk request failed: ${error.message || error.toString()}`;
    log({
      elasticsearchError: error.toString(),
      msg: 'Elasticsearch bulk request failed'
    });
    throw new Error(errorMessage);
  }
  const engineMs = sampled ? performance.now() - startedAt : undefined;
  recordEngineTime(accessLog, startedAt);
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
