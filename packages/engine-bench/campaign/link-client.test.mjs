import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './link-client.mjs';
const rows = Array.from({ length: 1100 }, (_, i) => ({
    ordinal: i + 1,
    candidates: [],
  })),
  wire = Array.from({ length: 22 }, (_, batch) => ({
    batch,
    index: 'deces-test',
    start: batch,
    end: batch + 1,
    items: 50,
    failed: 0,
    attempt: 1,
  }));
test('issuer', () => {
  const payload = JSON.parse(
    Buffer.from(m.issue(Buffer.alloc(32), 1).split('.')[1], 'base64url'),
  );
  assert.deepEqual(payload.scopes, ['user']);
  assert.equal(payload.exp, 301);
});
test('one upload and complete download', async () => {
  let calls = 0,
    id = 'a'.repeat(64);
  const opts = {
    rows,
    token: 'token',
    index: 'deces-test',
    base: 'http://127.0.0.1:1/deces/api/v1',
    expected: rows,
    wire: () => wire,
    score: (x) => x,
    sleep: async () => {},
    send: async () =>
      Response.json(
        [{ id, msg: 'started' }, { id, status: 'active' }, rows][calls++],
      ),
  };
  assert.equal((await m.link(opts)).valid, 1100);
  assert.equal(calls, 3);
  await assert.rejects(
    m.link({ ...opts, send: async () => new Response(null, { status: 429 }) }),
  );
});
for (const change of [
  { items: 49 },
  { attempt: 2 },
  { failed: 1 },
  { start: 0 },
])
  test('batch ' + JSON.stringify(change), () =>
    assert.throws(() =>
      m.batches(
        [...wire.slice(0, 21), { ...wire[21], ...change }],
        'deces-test',
      ),
    ),
  );
import { createServer } from 'node:http';
import { engine, serve } from './engine.fixture.mjs';
import { proxy, headers } from './attempts.mjs';
import { receive } from './observer-worker.mjs';
import { cacheSnapshot, repeatUncached } from './timed-search.mjs';
import { digest, sha } from './reframe.mjs';
// The backend double follows processStream.ts: one job, serial 50-row chunks
// and index-only item headers. Requests and counters cross the real proxy.
async function csvStack(t, options, header = {}) {
  const e = await engine(options),
    events = [];
  const p = await serve(
    proxy(
      new URL(e.url),
      (event) => {
        const x = receive(event);
        if (x) events.push(x);
        return true;
      },
      e.index,
    ),
  );
  const jobs = new Map();
  let uploads = 0,
    active = 0,
    peak = 0;
  const backend = await serve(
    createServer(async (req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (req.headers.authorization !== 'Bearer token') {
        res.writeHead(401);
        return res.end();
      }
      if (req.method === 'GET') {
        const id = path.split('/').at(-1);
        return res.end(
          JSON.stringify(jobs.get(id) ?? { id, status: 'active' }),
        );
      }
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const form = await new Response(Buffer.concat(chunks), {
        headers: { 'content-type': req.headers['content-type'] },
      }).formData();
      const lines = (await form.get('file').text())
        .trimEnd()
        .split('\n')
        .slice(1);
      const size = Number(form.get('chunkSize')),
        id = sha('job' + ++uploads);
      res.end(JSON.stringify({ msg: 'started', id }));
      const out = [];
      for (let i = 0; i < lines.length; i += size) {
        peak = Math.max(peak, ++active);
        const body = lines
          .slice(i, i + size)
          .map(
            (line) =>
              JSON.stringify({ index: e.index, ...header }) +
              '\n' +
              JSON.stringify({ query: line }) +
              '\n',
          )
          .join('');
        const r = await fetch(p.url + '/_msearch', { method: 'POST', body });
        if (!r.ok) {
          jobs.set(id, []);
          return;
        }
        await r.json();
        active--;
        for (let j = i; j < Math.min(i + size, lines.length); j++)
          out.push({ ordinal: j + 1, candidates: [] });
      }
      jobs.set(id, out);
    }),
  );
  t.after(async () => {
    for (const x of [backend, p, e]) await x.close();
  });
  let batch = [];
  const job = async () => {
    const from = events.length,
      first = e.state.requests.length;
    const result = await m.link({
      base: backend.url + '/deces/api/v1',
      token: 'token',
      index: e.index,
      rows,
      expected: rows,
      score: (x) => x,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      wire: () => {
        const of = (kind) => events.slice(from).filter((x) => x.kind === kind);
        batch = of('end').map((end, i) => ({
          batch: i,
          index: end.results[0].hits[0]._index,
          items: end.results.length,
          failed: end.results.filter((r) => r.failed || r.status !== 200)
            .length,
          attempt: 1,
          start: of('start').find((s) => s.sequence === end.sequence).time,
          end: end.time,
        }));
        return batch;
      },
    });
    assert.equal(result.valid, 1100);
    const wire = e.state.requests.slice(first);
    assert.equal(wire.length, 22);
    return digest(wire);
  };
  const snapshot = () =>
    cacheSnapshot(e.url, e.index, e.kind, {
      profile: 'reframe',
      lazyProved: true,
    });
  return { e, job, snapshot, stats: () => ({ uploads, peak, batch }) };
}
for (const kind of ['es', 'surch']) {
  test(
    'repeated CSV job keeps chunk bytes and zero hits on ' + kind,
    async (t) => {
      const s = await csvStack(t, { kind });
      const x = await repeatUncached(kind, s.snapshot, s.job);
      assert.equal(x.valid, true);
      assert.equal(x.request_cache_hit_delta, 0);
      assert.equal(s.stats().uploads, 2);
      assert.equal(s.stats().peak, 1);
      assert.equal(s.stats().batch.length, 22);
      for (const r of s.e.state.requests) {
        assert.equal(r.url, '/_msearch');
        headers(r.body, s.e.index);
      }
    },
  );
  test(
    'repeated CSV job served from a cache is refused on ' + kind,
    async (t) => {
      const s = await csvStack(t, { kind, cacheMsearch: true });
      const x = await repeatUncached(kind, s.snapshot, s.job);
      assert.equal(x.request_cache_hit_delta, 1100);
      assert.equal(x.valid, false);
    },
  );
}
test('cache opt-in in an item header is refused', async (t) => {
  const s = await csvStack(t, {}, { request_cache: true });
  await assert.rejects(s.job);
  assert.equal(s.e.state.requests.length, 0);
});

test('missing token fails before any upload', async () => {
  let sent = false;
  await assert.rejects(
    m.link({
      rows,
      index: 'deces-test',
      base: 'http://127.0.0.1:1/deces/api/v1',
      send: () => {
        sent = true;
        throw Error();
      },
    }),
  );
  assert.equal(sent, false);
});
test('every batch proves the concrete index', () => {
  const good = wire.map((b) => ({ ...b, index: 'deces-test' }));
  m.batches(good, 'deces-test');
  good[17].index = 'deces-stale';
  assert.throws(() => m.batches(good, 'deces-test'));
});
test('signature scope expiry and multipart fields', async () => {
  const key = Buffer.alloc(32),
    jwt = m.issue(key, 0);
  assert.ok(m.authorized(jwt, key, 1));
  assert.ok(!m.authorized(jwt, key, 300));
  assert.ok(!m.authorized(jwt, Buffer.alloc(32, 2), 1));
  const form = m.upload(
    rows.map((x) => ({ ...x, lastName: 'A"B', birthCity: 'Town' })),
  );
  assert.match(await form.get('file').text(), /"A""B".*Town/);
});
