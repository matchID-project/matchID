import { parentPort } from 'node:worker_threads';
import { check } from './reframe.mjs';
import { decode } from './attempts.mjs';

// Bound retained wire bytes across concurrent responses. Never export a source,
// error body, path, authorization header, or a raw response.
const streams = new Map();
const limit = 16 * 1024 ** 2;
let retained = 0;
// Cancelled calls whose last events may still be in flight. Oldest leaves first.
const cancelled = new Set();
function project(r, captureCsv) {
  return {
    status: r.status,
    failed: Boolean(r.error || r.timed_out || r._shards?.failed),
    shards: r._shards?.successful,
    total: r.hits?.total,
    hits: r.hits?.hits?.map(({ _index, _id, _score, sort, _source }) => ({
      _index,
      _id,
      _score,
      sort,
      ...(captureCsv && { _source }),
    })),
    buckets: Object.entries(r.aggregations ?? {}).map(([name, a]) => ({
      name,
      value: a.value,
      after: a.after_key,
      keys: a.buckets?.map(({ key, doc_count }) => [key, doc_count]),
    })),
  };
}
export function receive(event, classifyError, captureCsv = false) {
  const { sequence, kind } = event;
  if (kind === 'start') {
    check(streams.size < 128 && !streams.has(sequence));
    streams.set(sequence, {
      operation: event.operation,
      input: [],
      output: [],
      bytes: 0,
    });
  }
  const stream = streams.get(sequence);
  if (kind === 'closed' || kind === 'cancelled') {
    if (stream) {
      streams.delete(sequence);
      retained -= stream.bytes;
    }
    if (kind === 'cancelled') {
      cancelled.add(sequence);
      if (cancelled.size > 128) cancelled.delete(cancelled.values().next().value);
    }
    return event;
  }
  if (!stream && cancelled.has(sequence)) return;
  check(stream);
  if (kind === 'response') stream.status = event.status;
  if (kind === 'request' || kind === 'response') stream[kind] = event.encoding;
  if (kind === 'input' || kind === 'output') {
    const b = Buffer.from(event.data);
    stream.bytes += b.length;
    retained += b.length;
    check(retained <= limit);
    stream[kind].push(b);
    return;
  }
  if (kind === 'end' || kind === 'error') {
    streams.delete(sequence);
    retained -= stream.bytes;
    if (kind === 'end' && classifyError && stream.status === 429) {
      let errorType = 'unclassified';
      try {
        errorType = classifyError(decode(Buffer.concat(stream.output), stream.response), 'engine');
      } catch {
        // A malformed error body cannot obscure the observed HTTP status.
      }
      return { ...event, failed: true, status: 429, errorType };
    }
    if (kind === 'end' && stream.operation !== 'control') {
      event.status = stream.status;
      if (stream.status !== 200) return { ...event, failed: true };
      try {
        const body = decode(Buffer.concat(stream.input), stream.request);
        const response = JSON.parse(
          decode(Buffer.concat(stream.output), stream.response),
        );
        // Only the authenticated volatile join sees the canonical engine request.
        event.request =
          stream.operation === '_msearch'
            ? body
                .trim()
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line))
            : body
              ? JSON.parse(body)
              : null;
        const replies = response.responses ?? [response];
        if (classifyError) {
          for (const reply of replies) {
            if (reply.status !== 429) continue;
            const type = classifyError(JSON.stringify(reply), 'engine');
            if (!event.errorType || event.errorType === 'unclassified' || type === 'circuit_breaking_exception')
              event.errorType = type;
          }
        }
        event.results = replies.map((r) => project(r, captureCsv && stream.operation === '_msearch'));
      } catch {
        return { ...event, failed: true };
      }
    }
  }
  return event;
}
parentPort?.on('message', (event) => {
  try {
    parentPort.postMessage({
      result: receive(event),
      ack: event.data?.length ?? 0,
    });
  } catch {
    parentPort.postMessage({ fault: true });
  }
});
