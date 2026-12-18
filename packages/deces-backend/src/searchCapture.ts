import type { Client } from '@elastic/elasticsearch';
import type { DiagnosticResult } from '@elastic/transport';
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

// The configured client sends uncompressed strings. Observe the final serialized
// parameters without changing serialization or retaining headers or response hits.
export const observeSearch = (client: Client): void => {
  if (!searchCaptureEnabled) return;
  const active = new WeakMap<object, {route: string; start: number}>();
  const finish = (result: DiagnosticResult) => {
    const request = result?.meta?.request;
    const attempt = active.get(request);
    if (!attempt) return;
    active.delete(request);
    recordSearch(() => {
      const {method, path, querystring, body} = request.params;
      if (body != null && typeof body !== 'string') throw new Error();
      return {
        route: attempt.route, method, endpoint: querystring ? `${path}?${querystring}` : path,
        body: typeof body === 'string' ? body : '', engineMs: performance.now() - attempt.start,
        status: result.statusCode ?? 0, hits: totalHits(result.body),
      };
    });
  };
  client.diagnostic.on('request', (error, result) => {
    const route = (result?.meta?.context as {captureRoute?: string})?.captureRoute;
    if (error || !route) return;
    // Transport retries reuse the request object and emit only one final response.
    finish(result);
    active.set(result.meta.request, {route, start: performance.now()});
  });
  client.diagnostic.on('response', (_, result) => finish(result));
};
