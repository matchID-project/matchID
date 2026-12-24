import { Worker } from 'node:worker_threads';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { check } from './reframe.mjs';
const limit = 16 * 1024 ** 2;
export function uncached(path) {
  const url = new URL(path, 'http://localhost');
  check(path.startsWith('/') && !path.startsWith('//') && !url.hash);
  const cache = url.searchParams.getAll('request_cache');
  if (url.pathname.endsWith('/_search')) {
    check(!cache.length || (cache.length === 1 && cache[0] === 'false'));
    if (!cache.length)
      return path + (path.includes('?') ? '&' : '?') + 'request_cache=false';
  } else if (url.pathname.endsWith('/_msearch')) check(!cache.length);
  return path;
}
export function decode(bytes, encoding) {
  check(
    bytes.length <= limit && [undefined, 'identity', 'gzip'].includes(encoding),
  );
  return (
    encoding === 'gzip' ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes
  ).toString();
}
export function headers(body, index, direct = false) {
  const lines = body.trimEnd().split('\n');
  check(lines.length === 100);
  for (let i = 0; i < 100; i += 2) {
    const h = JSON.parse(lines[i]);
    check(
      h.index === index &&
        Object.keys(h).length === (direct ? 2 : 1) &&
        (!direct || h.request_cache === false),
    );
  }
}
export function outcome(response, index, count = 1) {
  const rows = response.responses ?? [response];
  check(rows.length === count && !response.error);
  return rows.map((r) => {
    check(
      !r.error &&
        !r.timed_out &&
        (r.status ?? 200) === 200 &&
        r._shards?.failed === 0 &&
        r._shards.successful > 0 &&
        r.hits.hits.every((h) => h._index === index),
    );
    return {
      total: r.hits.total,
      hits: r.hits.hits.map(({ _id, _score, sort }) => ({ _id, _score, sort })),
      aggregations: r.aggregations,
    };
  });
}
export function reconcile(plan, attempts) {
  check(plan.length === attempts.length);
  const remaining = new Set(plan);
  for (const [i, a] of attempts.entries()) {
    const matches = [...remaining].filter(
      (x) => x.key === a.key && x.start <= a.start && x.end >= a.end,
    );
    check(
      a.sequence === i + 1 &&
        matches.length === 1 &&
        a.status === 200 &&
        a.complete === true &&
        !a.cancelled,
    );
    remaining.delete(matches[0]);
  }
}
export async function observe(redis, queue, arm, signal) {
  check(['jobs', 'chunks'].includes(queue));
  const key = 'bull:' + queue + ':events';
  const first = await redis.info(key);
  let id = first.id,
    count = 0;
  const transitions = [];
  arm();
  while (true) {
    const events = await redis.xread(key, id, 250);
    for (const e of events) {
      id = e.id;
      count++;
      if (
        ['active', 'completed', 'failed', 'stalled', 'delayed'].includes(
          e.event,
        )
      )
        transitions.push({
          event: e.event,
          job: e.jobId,
          time: e.id.split('-')[0],
        });
    }
    if (signal.aborted) {
      const last = await redis.info(key);
      check(last.added - first.added === count && last.id === id);
      return transitions;
    }
    check(count < 10000);
  }
}
// The observer owns a single mTLS stream. Backpressure invalidates the leg.
export function proxy(upstream, emit) {
  let sequence = 0,
    failed = false,
    inflight = 0;
  return http.createServer((req, res) => {
    if (req.url === '/__bench_proxy/health') return res.end('{}');
    if (failed || req.url.startsWith('/__bench_proxy')) {
      res.writeHead(403);
      return res.end();
    }
    let path;
    try {
      path = uncached(req.url);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const id = ++sequence;
    inflight++;
    const send = (kind, data = {}) => {
      try {
        check(
          emit({
            sequence: id,
            time: performance.now(),
            inflight,
            kind,
            ...data,
          }) === true,
        );
      } catch {
        failed = true;
      }
    };
    const endpoint = path.split('?')[0].split('/').at(-1);
    send('start', {
      operation: ['_search', '_msearch', 'scroll'].includes(endpoint)
        ? endpoint
        : 'control',
    });
    function tap(stream, kind) {
      stream.on('data', (chunk) => {
        if (!failed) send(kind, { data: chunk });
      });
      stream.on('error', () => {
        send('error');
        failed = true;
      });
    }
    const out = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        path,
        method: req.method,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode, r.headers);
        send('response', {
          status: r.statusCode,
          encoding: r.headers['content-encoding'],
        });
        tap(r, 'output');
        r.pipe(res);
        r.on('end', () => {
          inflight--;
          send('end');
        });
        r.on('aborted', () => res.destroy());
      },
    );
    out.on('error', () => {
      inflight--;
      send('error');
      failed = true;
      res.destroy();
    });
    req.on('aborted', () => out.destroy());
    res.on('close', () => send(res.writableFinished ? 'closed' : 'cancelled'));
    send('request', { encoding: req.headers['content-encoding'] });
    tap(req, 'input');
    req.pipe(out);
  });
}
export function listen(upstream, port) {
  const load = (name) => readFileSync('/run/tls/' + name + '.pem');
  let stream;
  https
    .createServer(
      {
        cert: load('server'),
        key: load('key'),
        ca: load('ca'),
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        if (
          stream ||
          req.method !== 'GET' ||
          req.url !== '/attempts' ||
          !process.env.REFRAME_RUN ||
          req.socket.getPeerCertificate().subject.CN !== process.env.REFRAME_RUN
        ) {
          res.writeHead(403);
          return res.end();
        }
        stream = res;
        res.setTimeout(30000, () => res.destroy());
        res.flushHeaders();
      },
    )
    .listen(9443);
  let queued = 0,
    broken = false;
  const worker = new Worker(new URL('./observer-worker.mjs', import.meta.url));
  function stop() {
    broken = true;
    stream?.destroy();
    worker.terminate();
  }
  worker.on('error', stop);
  worker.on('message', ({ result: event, ack, fault }) => {
    if (fault) return stop();
    queued -= ack;
    if (!event) return;
    const line = JSON.stringify(event) + '\n';
    if (
      !stream ||
      stream.destroyed ||
      stream.writableLength + Buffer.byteLength(line) > limit
    )
      return stop();
    stream.write(line);
  });
  proxy(new URL(upstream), (event) => {
    queued += event.data?.length ?? 0;
    if (!stream || broken || stream.destroyed || queued > limit) {
      stop();
      return false;
    }
    worker.postMessage(event);
    return true;
  }).listen(port);
}
