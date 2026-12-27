import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './attempts.mjs';
import { timedSearchUrl } from './timed-search.mjs';
test('cache overrides', () => {
  for (let engine of ['es', 'surch'])
    assert.equal(
      timedSearchUrl('http://x', 'i', '_msearch', engine, 'reframe'),
      'http://x/i/_msearch',
    );
  assert.equal(
    m.uncached('/_search?scroll=60s'),
    '/_search?scroll=60s&request_cache=false',
  );
  for (const p of [
    '/_msearch?request_cache=false',
    '/_search?request_cache=true',
    '/_search?request_cache=false&request_cache=false',
  ])
    assert.throws(() => m.uncached(p));
});
for (const status of [404, 429, 500])
  test('hidden ' + status, () =>
    assert.throws(() => m.outcome({ responses: [{ status }] }, 'i')),
  );
test('event gap', async () => {
  let n = 0;
  await assert.rejects(
    m.observe(
      { info: () => ({ id: '0', added: n++ }), xread: () => [] },
      'jobs',
      () => {},
      { aborted: true },
    ),
  );
});
test('ambiguous', () =>
  assert.throws(() =>
    m.reconcile([{ key: 1 }, { key: 1 }], [{ sequence: 1 }, { sequence: 2 }]),
  ));
import { digest } from './reframe.mjs';
import { engine, serve } from './engine.fixture.mjs';
import {
  cacheDetected,
  cacheSnapshot,
  repeatUncached,
  uncachedLeg,
} from './timed-search.mjs';
const agg = JSON.stringify({ size: 0, aggs: { SEXE: { terms: {} } } });
const batch = '{"index":"deces-fixture"}\n{"query":{}}\n'.repeat(50);
async function setup(t, options) {
  const e = await engine(options),
    p = await serve(m.proxy(new URL(e.url), () => true));
  t.after(async () => {
    await p.close();
    await e.close();
  });
  const snapshot = (extra) =>
    cacheSnapshot(e.url, e.index, e.kind, {
      profile: 'reframe',
      lazyProved: true,
      ...extra,
    });
  const post = (base, path, body) => async () => {
    const r = await fetch(base + '/' + e.index + path, {
      method: 'POST',
      body,
    });
    assert.equal(r.status, 200);
    await r.text();
    return digest(e.state.requests.at(-1));
  };
  return { e, p, snapshot, post };
}
for (const kind of ['es', 'surch']) {
  test('repeated size 0 and CSV bytes have zero hits on ' + kind, async (t) => {
    const { e, p, snapshot, post } = await setup(t, { kind });
    for (const [path, body, want] of [
      ['/_search', agg, '/_search?request_cache=false'],
      ['/_msearch', batch, '/_msearch'],
    ]) {
      const x = await repeatUncached(kind, snapshot, post(p.url, path, body));
      assert.equal(x.valid, true);
      assert.equal(x.request_cache_hit_delta, 0);
      for (const r of e.state.requests.slice(-2))
        assert.deepEqual(r, { url: '/' + e.index + want, body });
    }
    m.headers(e.state.requests.at(-1).body, e.index);
  });
  test('detects a deliberately enabled cache on ' + kind, async (t) => {
    const { e, snapshot, post } = await setup(t, { kind });
    e.state.settings['index.requests.cache.enable'] = true;
    const send = post(e.url, '/_search', agg),
      before = await snapshot();
    await send();
    await send();
    const after = await snapshot();
    assert.equal(after.request_cache_hits, 1);
    assert.equal(cacheDetected(kind, before, after), true);
    assert.equal(cacheDetected(kind, before, before), false);
  });
  test('detects cached CSV items on ' + kind, async (t) => {
    const { p, snapshot, post } = await setup(t, { kind, cacheMsearch: true });
    const x = await repeatUncached(
      kind,
      snapshot,
      post(p.url, '/_msearch', batch),
    );
    assert.ok(x.request_cache_hit_delta > 0);
    assert.equal(x.valid, false);
  });
  test(
    'missing, reset or unrepeated evidence is invalid on ' + kind,
    async (t) => {
      const { e, p, snapshot, post } = await setup(t, { kind });
      const send = post(p.url, '/_search', agg);
      let n = 0;
      const varied = () =>
        post(p.url, '/_search', JSON.stringify({ n: n++ }))();
      assert.equal((await repeatUncached(kind, snapshot, varied)).valid, false);
      assert.equal(
        (await repeatUncached(kind, snapshot, send, 1)).valid,
        false,
      );
      const good = await snapshot();
      assert.equal(
        uncachedLeg(kind, { ...good, request_cache_hits: 3 }, good).valid,
        false,
      );
      e.state.scrape = false;
      assert.equal((await repeatUncached(kind, snapshot, send)).valid, false);
    },
  );
}
test('ES policies must be read back on both sides', async (t) => {
  const { e, snapshot } = await setup(t, {});
  const good = await snapshot();
  assert.equal(uncachedLeg('es', good, good).valid, true);
  for (const key of ['request_cache_enabled', 'query_cache_enabled'])
    for (const value of [true, null, undefined])
      for (const pair of [
        [{ ...good, [key]: value }, good],
        [good, { ...good, [key]: value }],
      ])
        assert.equal(uncachedLeg('es', ...pair).valid, false);
  e.state.queryHits = 1;
  assert.equal(uncachedLeg('es', good, await snapshot()).valid, false);
  assert.throws(() => uncachedLeg('ES', good, good));
});
test('absent surch series needs the positive control', async (t) => {
  const { e, snapshot } = await setup(t, { kind: 'surch' });
  const unproved = await snapshot({ lazyProved: false });
  assert.equal(unproved.request_cache_hits, null);
  assert.equal(unproved.request_cache_series, 'absent');
  assert.equal(uncachedLeg('surch', unproved, unproved).valid, false);
  assert.equal((await snapshot()).request_cache_hits, 0);
  e.state.scrape = false;
  const unread = await snapshot({ lazyProved: false });
  assert.equal(unread.request_cache_hits, null);
  assert.equal(unread.request_cache_series, undefined);
});

import { receive } from './observer-worker.mjs';
import { cacheReady, cacheEvidence } from './timed-search.mjs';
test('N2 labeled counters and malformed samples never become lazy zeros', async (t) => {
  for (const [v, n] of [
    ['{a="b"} 12.0', 12],
    [' 1.2e1', 12],
    [' NaN', null],
  ]) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response('# TYPE up gauge\nsurch_search_cache_hit_total' + v),
    );
    assert.equal(
      (
        await cacheSnapshot('x', 'i', 'surch', {
          profile: 'reframe',
          lazyProved: true,
        })
      ).request_cache_hits,
      n,
    );
    mock.mock.restore();
  }
});
test('scroll and ambiguous paths', () => {
  assert.equal(
    timedSearchUrl('http://x', 'i', '_search/scroll', 'es', 'reframe'),
    'http://x/i/_search/scroll',
  );
  for (const p of ['/i/_search/', '/i/%5Fsearch', '/i/_SEARCH'])
    assert.throws(() => m.uncached(p));
});
test('unknown policies and string counters are invalid', () => {
  const x = {
    query_cache_enabled: false,
    query_cache_hits: 0,
    request_cache_hits: 0,
  };
  assert.equal(cacheReady('es', x), false);
  assert.equal(cacheEvidence('es', x, x).valid, false);
  assert.equal(cacheReady('surch', { request_cache_hits: '0' }), false);
});
test('proxy rejects opt-in and cross-index before forwarding', async (t) => {
  const { e, p } = await setup(t, {});
  for (const h of [{ index: e.index, request_cache: true }, { index: 'other' }])
    assert.equal(
      (
        await fetch(p.url + '/' + e.index + '/_msearch', {
          method: 'POST',
          body: JSON.stringify(h) + '\n{}\n',
        })
      ).status,
      400,
    );
  assert.equal(e.state.requests.length, 0);
  m.headers('{"request_cache":false}\n{}\n', e.index, true);
});
test('cancel releases worker state and HTML faults retain status', () => {
  for (let sequence = 1; sequence < 140; sequence++)
    for (const kind of ['start', 'cancelled']) receive({ sequence, kind });
  let event;
  for (const kind of ['start', 'response', 'output', 'end'])
    event = receive({
      kind,
      sequence: 200,
      operation: '_search',
      status: 502,
      data: Buffer.from('html'),
    });
  assert.equal(event.status, 502);
  assert.equal(event.failed, true);
});
test('stream joins require every chunk and wire attempt', () => {
  const events = (job) =>
    ['active', 'completed'].map((event) => ({ event, job }));
  const wire = Array.from({ length: 22 }, (_, i) => ({ chunk: String(i) }));
  const chunks = wire.flatMap((x) => events(x.chunk));
  m.joinQueues(events('a'), chunks, 'a', wire);
  assert.throws(() => m.joinQueues(events('a'), chunks.slice(1), 'a', wire));
});
test('unreadable ES settings are unknown, a missing key is the enabled default', async (t) => {
  const { e, snapshot } = await setup(t, {});
  const index = e.index;
  for (const [settings, want] of [
    [{}, null],
    [{ other: { settings: {} } }, null],
    [{ [index]: { settings: {} } }, true],
    [{ [index]: { settings: { 'index.requests.cache.enable': 'true' } } }, true],
    [
      { [index]: { settings: { 'index.requests.cache.enable': 'false' } } },
      false,
    ],
  ]) {
    const mock = t.mock.method(globalThis, 'fetch', async (url) =>
      Response.json(String(url).includes('_settings') ? settings : {}),
    );
    assert.equal((await snapshot()).request_cache_enabled, want);
    mock.mock.restore();
  }
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('unreachable');
  });
  assert.equal((await snapshot()).request_cache_enabled, null);
  mock.mock.restore();
});
test('a control without its first scrape detects nothing', () => {
  const after = { request_cache_hits: 1 };
  assert.equal(cacheDetected('surch', undefined, after), false);
  assert.equal(cacheDetected('surch', { request_cache_hits: null }, after), false);
  assert.equal(cacheDetected('surch', { request_cache_hits: 0 }, after), true);
  // A healthy scrape without the lazy series is the one legitimate start.
  const absent = { request_cache_hits: null, request_cache_series: 'absent' };
  assert.equal(cacheDetected('surch', absent, after), true);
  assert.equal(uncachedLeg('surch', absent, { request_cache_hits: 0 }).valid, false);
});
test('late chunks of a cancelled call are dropped, unknown ones fault', () => {
  const data = Buffer.from('x');
  receive({ kind: 'start', sequence: 300, operation: '_search' });
  receive({ kind: 'cancelled', sequence: 300 });
  for (const kind of ['response', 'output', 'input', 'end', 'error'])
    assert.equal(receive({ kind, sequence: 300, data }), undefined, kind);
  assert.throws(() => receive({ kind: 'output', sequence: 301, data }));
  receive({ kind: 'start', sequence: 302, operation: '_search' });
  receive({ kind: 'error', sequence: 302 });
  assert.throws(() => receive({ kind: 'output', sequence: 302, data }));
});
import http from 'node:http';
test('a client abort ends its event sequence', async (t) => {
  const events = [];
  let cut;
  const upstream = await serve(
    http.createServer(async (req, res) => {
      res.writeHead(200);
      // Chunks keep coming after the client has gone.
      while (!res.destroyed) {
        res.write('x'.repeat(65536));
        await new Promise((r) => setImmediate(r));
      }
    }),
  );
  const server = m.proxy(new URL(upstream.url), (e) => {
    events.push(e.kind);
    if (e.kind === 'output' && cut) {
      const end = cut;
      cut = null;
      end();
    }
    return true;
  });
  const p = await serve(server);
  t.after(async () => {
    await p.close();
    await upstream.close();
  });
  // Close the response inside the first chunk, as a socket error would.
  server.prependListener('request', (req, res) => {
    cut = () => res.emit('close');
  });
  await assert.rejects(async () => (await fetch(p.url + '/i/_search')).text());
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(events.filter((k) => k === 'cancelled').length, 1);
  assert.equal(events.at(-1), 'cancelled');
});
test('queue events are read as pairs and never by position alone', async () => {
  const read = async (fields) =>
    (
      await m
        .redisReader({ xread: () => [['k', [['1-0', fields]]]] })
        .xread('k', '0', 1)
    )[0];
  assert.deepEqual(await read(['jobId', 'event', 'event', 'active']), {
    id: '1-0',
    event: 'active',
    jobId: 'event',
  });
  assert.equal((await read(['event', 'drained'])).jobId, undefined);
  await assert.rejects(read(['jobId', '7']));
  await assert.rejects(read([]));
  await assert.rejects(read(['event']));
  // A transition without a job cannot be joined to a chunk.
  await assert.rejects(
    m.observe(
      {
        info: () => ({ id: '0', added: 0 }),
        xread: () => [{ id: '1-0', event: 'active' }],
      },
      'jobs',
      () => {},
      { aborted: false },
    ),
  );
});
test('an abort reads what the stream already holds, and only that', async () => {
  const events = [1, 2, 3].map((i) => ({
    id: i + '-0',
    event: 'active',
    jobId: String(i),
  }));
  const redis = (pending) => {
    let added = 0;
    return {
      info: () => {
        const x = { id: added ? added + '-0' : '0', added };
        added = 3;
        return x;
      },
      xread: () => pending.splice(0, 1),
    };
  };
  const seen = await m.observe(redis([...events]), 'jobs', () => {}, {
    aborted: true,
  });
  assert.deepEqual(
    seen.map((e) => e.job),
    ['1', '2', '3'],
  );
  await assert.rejects(
    m.observe(redis(events.slice(0, 2)), 'jobs', () => {}, { aborted: true }),
  );
});
test('no data route passes before the observer is admitted', async (t) => {
  const e = await engine({});
  let admitted = false,
    n = 0;
  const upstream = await serve(
    http.createServer((req, res) => {
      n++;
      res.end('{}');
    }),
  );
  const p = await serve(
    m.proxy(new URL(upstream.url), () => true, e.index, () => admitted),
  );
  t.after(async () => {
    await p.close();
    await upstream.close();
    await e.close();
  });
  const call = async (method, path) =>
    (await fetch(p.url + path, { method })).status;
  const data = [
    ['GET', '/i/_doc/1'],
    ['HEAD', '/i/_doc/1'],
    ['POST', '/i/_search'],
    ['POST', '/i/_count'],
    ['DELETE', '/_search/scroll'],
    ['POST', '/i/_doc'],
    ['POST', '/_mget'],
    ['PUT', '/i/_settings'],
    ['DELETE', '/i'],
    ['GET', '/i/_settings'],
    ['POST', '/'],
  ];
  for (const [method, path] of data)
    assert.equal(await call(method, path), 503, method + path);
  assert.equal(n, 0);
  for (const [method, path] of [
    ['HEAD', '/'],
    ['GET', '/'],
    ['GET', '/_alias/deces'],
    ['GET', '/_cluster/health?wait_for_status=yellow'],
  ])
    assert.equal(await call(method, path), 200, method + path);
  admitted = true;
  for (const [method, path] of data)
    assert.equal(await call(method, path), 200, method + path);
});
test('repeated slashes never reach the cache rule', () => {
  for (const p of ['/i/_search//', '/i//_search', '/i/_msearch//', '/i/_search///?a=1'])
    assert.throws(() => m.uncached(p), p);
  assert.equal(m.uncached('/i/_doc/1?x=a//b'), '/i/_doc/1?x=a//b');
});
test('an answer before the end of the upload ends its event sequence', async (t) => {
  const events = [];
  const upstream = await serve(
    http.createServer((req, res) => {
      req.resume();
      res.end('{}');
    }),
  );
  const p = await serve(
    m.proxy(new URL(upstream.url), (e) => {
      events.push(e.kind);
      return true;
    }),
  );
  t.after(async () => {
    await p.close();
    await upstream.close();
  });
  await new Promise((resolve, reject) => {
    const req = http.request(p.url + '/i/_search', { method: 'POST' }, (res) => {
      res.resume();
      res.on('end', () => {
        // The answer is complete. The rest of the body follows.
        req.write('late');
        setTimeout(() => {
          req.end();
          resolve();
        }, 50);
      });
    });
    req.on('error', reject);
    req.write('early');
  });
  assert.ok(events.includes('end'));
  assert.ok(!events.slice(events.indexOf('end')).includes('input'), events.join());
});
