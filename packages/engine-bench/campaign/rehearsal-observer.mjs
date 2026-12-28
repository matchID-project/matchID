// Keep proxy I/O, decompression and JSON parsing away from the load scheduler.
// With the sample CSV probe enabled the private driver can also retrieve
// already-parsed requests once, after measurement. No payload leaves it.
import { workerData } from 'node:worker_threads';
import { proxy } from './attempts.mjs';
import { receive } from './observer-worker.mjs';
import { check } from './reframe.mjs';
import { httpErrorType } from './phase-diagnosis.mjs';

export function identifierClause(query) {
  if (!query || typeof query !== 'object') return false;
  return Object.entries(query).some(
    ([field, value]) =>
      /^(?:UID(?:\.keyword)?|_id|ids)$/.test(field) || identifierClause(value),
  );
}
if (workerData?.port) wire(workerData);
function wire({ port, index, engine, csvProbe, csvBatches = 44, scale = false }) {
  const batches = csvProbe ? [] : null;
  const open = new Map(),
    records = [];
  let fault = false, engine429;
  const server = proxy(
    new URL(engine),
    (e) => {
      try {
        const event = receive(e, scale ? httpErrorType : undefined, scale && csvProbe);
        if (e.kind === 'start')
          open.set(e.sequence, { op: e.operation, start: e.time });
        const r = open.get(e.sequence);
        if (e.kind === 'response') {
          r.status = e.status;
          if (scale && r.status === 429) engine429 ??= 'unclassified';
        }
        if (e.kind === 'end') {
          if (event.errorType && (!engine429 || engine429 === 'unclassified' ||
            event.errorType === 'circuit_breaking_exception')) engine429 = event.errorType;
          r.end = e.time;
          if (r.status !== 200 || event.failed)
            console.error('wire status', r.op, r.status);
          check(r.status === 200 && !event.failed);
          if (r.op !== 'control') {
            const count = r.op === '_msearch' ? 50 : 1;
            check(
              event.results?.length === count &&
                event.results.every(
                  (x) =>
                    !x.failed &&
                    x.shards > 0 &&
                    (x.status ?? 200) === 200 &&
                    x.hits.every((h) => h._index === index),
                ),
            );
            if (r.op === '_msearch') {
              r.items = count;
              if (batches) {
                check(
                  batches.length < csvBatches && event.request.length === 2 * count,
                );
                batches.push(scale ? { request: event.request, replies: event.results } : event.request);
              }
            }
            if (r.op === '_search') {
              const { query, aggs } = event.request;
              r.id = identifierClause(query);
              r.interactive = Boolean(query && !aggs && !r.id);
            }
            if (r.op === 'scroll') r.interactive = true;
          }
        }
        if (e.kind === 'closed') {
          check(r.end);
          records.push(r);
          open.delete(e.sequence);
        }
        check(!['cancelled', 'error'].includes(e.kind));
        return true;
      } catch {
        fault = true;
        return false;
      }
    },
    index,
  );

  server.listen(9200, () => port.postMessage({ ready: true }));
  port.on('message', (op) => {
    if (scale && op === 'http429')
      return port.postMessage({ diagnosis: { engine: engine429,
        complete: !fault && [...open.values()].every((request) => request.end != null) } });
    if (op === 'csv' && !fault && !open.size && batches?.length === csvBatches)
      return port.postMessage({ batches: batches.splice(0) });
    if (fault || (op === 'drain' && open.size))
      return port.postMessage({ fault: true });
    port.postMessage({
      rows:
        op === 'drain'
          ? records.splice(0)
          : records.filter((r) => r.op === '_msearch'),
    });
  });
}
