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
  check(
    !/[%\\]/.test(path.split('?')[0]) &&
      !/\/_(?:m?search)\/$/i.test(url.pathname) &&
      !(
        /\/_m?search$/i.test(url.pathname) && !/\/_m?search$/.test(url.pathname)
      ),
  );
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
  check(
    index &&
      body.endsWith('\n') &&
      (direct
        ? lines.length > 0 && lines.length % 2 === 0
        : lines.length === 100),
  );
  for (let i = 0; i < lines.length; i += 2) {
    const h = JSON.parse(lines[i]);
    check(
      direct
        ? h.request_cache === false &&
            (h.index === undefined || h.index === index) &&
            Object.keys(h).every((k) => ['index', 'request_cache'].includes(k))
        : h.index === index && Object.keys(h).length === 1,
    );
    check(JSON.parse(lines[i + 1])?.constructor === Object);
  }
}
export function redisReader(client) {
  return {
    async info(key) {
      try {
        const data = await client.xinfo('STREAM', key);
        const field = (k) => data[data.indexOf(k) + 1];
        check(
          data.includes('entries-added') && data.includes('last-generated-id'),
        );
        return {
          id: field('last-generated-id'),
          added: Number(field('entries-added')),
        };
      } catch (e) {
        if (/no such key/.test(e.message)) return { id: '0-0', added: 0 };
        throw e;
      }
    },
    async xread(key, id, ms) {
      const data = await client.xread('BLOCK', ms, 'STREAMS', key, id);
      return (data?.[0][1] ?? []).map(([id, fields]) => ({
        id,
        event: fields[fields.indexOf('event') + 1],
        jobId: fields[fields.indexOf('jobId') + 1],
      }));
    },
  };
}
export function joinQueues(jobs, chunks, parent, wire) {
  check(
    parent &&
      wire.length === 22 &&
      new Set(wire.map((x) => x.chunk)).size === 22,
  );
  for (const [events, ids] of [
    [jobs, [parent]],
    [chunks, wire.map((x) => x.chunk)],
  ]) {
    check(events.length === ids.length * 2);
    ids.forEach((id, i) =>
      check(
        id &&
          ['active', 'completed'].every(
            (event, j) =>
              events[2 * i + j].event === event && events[2 * i + j].job === id,
          ),
      ),
    );
  }
}
function clean(headers) {
  const h = { ...headers };
  for (const k of [
    'host',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'te',
    'trailer',
    'proxy-authorization',
    'proxy-authenticate',
    'accept-encoding',
    ...(h.connection ?? '').toLowerCase().split(/,\s*/),
  ])
    delete h[k];
  return h;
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
export function proxy(
  upstream,
  emit,
  index = process.env.EXT_INDEX,
  admitted = () => true,
) {
  let sequence = 0,
    failed = false,
    inflight = 0;
  return http.createServer(async (req, res) => {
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
    if (/\/(?:_m?search|scroll)$/.test(path.split('?')[0]) && !admitted()) {
      res.writeHead(503);
      return res.end();
    }
    let batch;
    if (path.split('?')[0].endsWith('/_msearch')) {
      try {
        const target = path.split('?')[0].split('/').at(-2);
        check(!target || !index || target === index);
        const chunks = [];
        let size = 0;
        for await (const b of req) {
          size += b.length;
          check(size <= limit);
          chunks.push(b);
        }
        batch = Buffer.concat(chunks);
        const body = decode(batch, req.headers['content-encoding']);
        headers(
          body,
          index || target,
          Boolean(
            target &&
              Object.hasOwn(JSON.parse(body.split('\n')[0]), 'request_cache'),
          ),
        );
      } catch {
        res.writeHead(400);
        return res.end();
      }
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
    let finished = false;
    function finish(kind) {
      if (finished) return;
      finished = true;
      inflight--;
      send(kind);
    }
    function tap(stream, kind) {
      stream.on('data', (chunk) => {
        if (!failed) send(kind, { data: chunk });
      });
      stream.on('error', () => {
        finish('error');
      });
    }
    const out = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        path,
        method: req.method,
        headers: {
          ...clean(req.headers),
          host: upstream.host,
          'accept-encoding': 'identity',
        },
      },
      (r) => {
        res.writeHead(r.statusCode, clean(r.headers));
        send('response', {
          status: r.statusCode,
          encoding: r.headers['content-encoding'],
        });
        tap(r, 'output');
        r.pipe(res);
        r.on('end', () => {
          finish('end');
        });
        r.on('aborted', () => {
          finish('error');
          res.destroy();
        });
      },
    );
    out.on('error', () => {
      finish('error');
      res.destroy();
    });
    req.on('aborted', () => out.destroy());
    res.on('close', () =>
      res.writableFinished
        ? send('closed')
        : (finish('cancelled'), out.destroy()),
    );
    send('request', { encoding: req.headers['content-encoding'] });
    if (batch) {
      send('input', { data: batch });
      out.end(batch);
    } else {
      tap(req, 'input');
      req.pipe(out);
    }
  });
}
export function listen(
  upstream,
  port,
  {
    dir = '/run/tls',
    port: tlsPort = 9443,
    run = process.env.REFRAME_RUN,
    host,
  } = {},
) {
  const load = (name) => readFileSync(dir + '/' + name + '.pem');
  let stream;
  const tls = https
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
          !run ||
          req.socket.getPeerCertificate().subject.CN !== run
        ) {
          res.writeHead(403);
          return res.end();
        }
        stream = res;
        res.setTimeout(0);
        res.on('close', stop);
        res.flushHeaders();
      },
    )
    .listen(tlsPort, host);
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
  const server = proxy(
    new URL(upstream),
    (event) => {
      if (!stream && !broken) return true;
      queued += event.data?.length ?? 0;
      if (!stream || broken || stream.destroyed || queued > limit) {
        stop();
        return false;
      }
      worker.postMessage(event);
      return true;
    },
    process.env.EXT_INDEX,
    () => Boolean(stream && !stream.destroyed && !broken),
  ).listen(port, host, () =>
    console.log(JSON.stringify({ proxy: 'listening', port })),
  );
  function close() {
    for (const sig of ['SIGTERM', 'SIGINT']) process.off(sig, close);
    stop();
    server.close();
    tls.close();
    server.closeAllConnections();
    tls.closeAllConnections();
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, close);
  return { server, tls, close };
}
