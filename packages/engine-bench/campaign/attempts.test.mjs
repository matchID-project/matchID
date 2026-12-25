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
  const { snapshot } = await setup(t, { kind: 'surch' });
  const unproved = await snapshot({ lazyProved: false });
  assert.equal(unproved.request_cache_hits, null);
  assert.equal(uncachedLeg('surch', unproved, unproved).valid, false);
  assert.equal((await snapshot()).request_cache_hits, 0);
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
