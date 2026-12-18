import { UndiciConnection, type ConnectionRequestOptions, type ConnectionRequestOptionsAsStream,
  type ConnectionRequestParams, type ConnectionRequestResponse, type ConnectionRequestResponseAsStream } from '@elastic/transport';
import { performance } from 'node:perf_hooks';
import { recordSearch, searchCaptureEnabled } from './bulkCapture';

// Only pass a matched Express template to the client, never the URL or request.
export const searchOptions = (route?: string): [{context: {captureRoute: string}}] | [] =>
  searchCaptureEnabled && /^(GET|POST|HEAD) \/deces\/api\/v1\/(search|id\/:id|agg|updated|version)$/.test(route)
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

// The transport reuses diagnostic results and can sleep between retries.
// Each connection call owns its timing and response, including rejections.
class CaptureConnection extends UndiciConnection {
  request(params: ConnectionRequestParams, options: ConnectionRequestOptions): Promise<ConnectionRequestResponse>;
  request(params: ConnectionRequestParams, options: ConnectionRequestOptionsAsStream): Promise<ConnectionRequestResponseAsStream>;
  async request(params: ConnectionRequestParams, options: ConnectionRequestOptions): Promise<ConnectionRequestResponse | ConnectionRequestResponseAsStream> {
    const route = options.context?.captureRoute;
    if (!route) return super.request(params, options);
    const start = performance.now();
    let response: ConnectionRequestResponse;
    try {
      response = await super.request(params, options);
      return response;
    } finally {
      const engineMs = performance.now() - start;
      recordSearch(() => {
        const {method, path, querystring, body} = params;
        if (body != null && typeof body !== 'string') throw new Error();
        let hits: number | undefined;
        // Hit totals are optional. An undecodable response still has a replayable request.
        if (response?.body) {
          try {
            hits = totalHits(JSON.parse(response.body.toString()));
          } catch {
            hits = undefined;
          }
        }
        return {
          route, method, endpoint: querystring ? `${path}?${querystring}` : path,
          body: typeof body === 'string' ? body : '', engineMs, status: response?.statusCode ?? 0, hits,
        };
      });
    }
  }
}

export const searchConnection = searchCaptureEnabled ? {Connection: CaptureConnection} : {};
