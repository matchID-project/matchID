import type { Client } from '@elastic/elasticsearch';
import { UndiciConnection, type ConnectionRequestOptions, type ConnectionRequestOptionsAsStream,
  type ConnectionRequestParams, type ConnectionRequestResponse, type ConnectionRequestResponseAsStream } from '@elastic/transport';
import { performance } from 'node:perf_hooks';
import { recordSearch, searchCaptureActive, trackScroll } from './bulkCapture';

// Only pass a matched Express template to the client, never the URL or request.
export const searchOptions = (route?: string): [{context: {captureRoute: string}}] | [] =>
  searchCaptureActive() && /^(GET|POST|HEAD) \/deces\/api\/v1\/(search|id\/:id|agg|updated|version)$/.test(route)
    ? [{context: {captureRoute: route}}] : [];

const totalHits = (result: any): number | undefined => {
  if (Array.isArray(result?.responses)) {
    let sum = 0;
    for (const item of result.responses) {
      const itemTotal = item?.hits?.total;
      const value = typeof itemTotal === 'number' ? itemTotal : itemTotal?.value;
      if (!Number.isSafeInteger(value)) return;
      sum += value;
    }
    return sum;
  }
  if (typeof result?.found === 'boolean') return Number(result.found);
  const total = result?.hits?.total ?? result?.count;
  return typeof total === 'number' ? total : total?.value;
};

const maxProjectionBytes = 1024 * 1024;
interface Attempt {
  at: number;
  route: string;
  engineMs: number;
  status: number;
  large: boolean;
}

// The transport supplies the same per-request params to the connection and
// the decoded response event. Keep only scalar timing data between the two.
const successful = new WeakMap<ConnectionRequestParams, Attempt>();
const project = (params: ConnectionRequestParams, attempt: Attempt, result: any) => {
  recordSearch(() => {
    const {method, path, querystring, body} = params;
    if (body != null && typeof body !== 'string') throw new Error();
    const {route, engineMs, status, large} = attempt;
    return {
      route, method, endpoint: querystring ? `${path}?${querystring}` : path,
      body: typeof body === 'string' ? body : '', engineMs, status,
      hits: large ? null : totalHits(result), issuedCursor: result?._scroll_id,
    };
  }, attempt.at);
};

export const observeSearchResponses = (client: Client): void => {
  client.diagnostic.on('response', (error, result) => {
    const params = result?.meta?.request?.params;
    const attempt = successful.get(params);
    if (!attempt) return;
    successful.delete(params);
    project(params, attempt, error ? undefined : result.body);
  });
};

// The transport reuses diagnostic results and can sleep between retries.
// Each connection call owns its timing and response, including rejections.
class CaptureConnection extends UndiciConnection {
  request(params: ConnectionRequestParams, options: ConnectionRequestOptions): Promise<ConnectionRequestResponse>;
  request(params: ConnectionRequestParams, options: ConnectionRequestOptionsAsStream): Promise<ConnectionRequestResponseAsStream>;
  async request(params: ConnectionRequestParams, options: ConnectionRequestOptions): Promise<ConnectionRequestResponse | ConnectionRequestResponseAsStream> {
    const route = options.context?.captureRoute;
    if (!route || 'asStream' in options || !searchCaptureActive()) return super.request(params, options);
    const finishScroll = params.path === '/_search/scroll' ? trackScroll(params.body) : undefined;
    const start = performance.now();
    let response: ConnectionRequestResponse;
    try {
      response = await super.request(params, options);
      return response;
    } finally {
      finishScroll?.();
      if (searchCaptureActive()) settle(params, route, performance.now() - start, response);
    }
  }
}

const settle = (params: ConnectionRequestParams, route: string, engineMs: number, response?: ConnectionRequestResponse) => {
  const at = Date.now();
  const status = response?.statusCode ?? 0;
  const body = response?.body;
  const large = body != null && Buffer.byteLength(body) > maxProjectionBytes;
  const attempt = {at, route, engineMs, status, large};
  if (status >= 200 && status < 300) {
    successful.set(params, attempt);
  } else {
    // Retryable failures may never emit a response event. Settle here,
    // before backoff, with a bounded best-effort projection.
    let result: unknown;
    if (body && !large) {
      try {
        result = JSON.parse(body.toString());
      } catch {
        // A malformed response does not invalidate the request.
      }
    }
    project(params, attempt, result);
  }
};

export const searchConnection = () => searchCaptureActive() ? {Connection: CaptureConnection} : {};
