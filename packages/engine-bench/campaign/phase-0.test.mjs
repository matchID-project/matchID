import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './phase-0.mjs';
import { P, digest } from './reframe.mjs';
import { io } from './phase-adapter.fixture.mjs';
const h = digest(1);
test('complete local gate', async () => {
  const r = await m.run(io, { release: h });
  assert.equal(r.decision, 'GO');
  assert.equal(r.rows.length, 88);
  assert.equal(r.latency.length, 7);
});
for (const key of [
  'restore',
  'controls',
  'pressure',
  'warm',
  'cacheControl',
  'cacheSnapshot',
  'repeat',
  'probe',
])
  test('bad ' + key, async () =>
    assert.equal(
      (await m.run({ ...io, [key]: () => false }, { release: h })).decision,
      'NO-GO',
    ),
  );
const decide = async (patch) =>
  (await m.run({ ...io, ...patch }, { release: h })).decision;
test('receipt records a controlled zero-hit pair for every route', async () => {
  const { cache } = await m.run(io, { release: h });
  assert.equal(cache.length, 16);
  for (const engine of ['ES', 'surch'])
    for (const route of ['F6', 'F16', 'F17', 'csv'])
      for (const size of m.sizes)
        assert.deepEqual(
          cache.filter(
            (x) => x.engine === engine && x.route === route && x.size === size,
          ),
          [
            {
              size,
              engine,
              route,
              control: true,
              calls: 2,
              request: 0,
              query: engine === 'ES' ? 0 : null,
            },
          ],
        );
});
for (const engine of ['ES', 'surch'])
  for (const route of ['F6', 'F16', 'F17', 'csv'])
    test(
      'NO-GO when ' + route + ' repeats hit a cache on ' + engine,
      async () => {
        let extra = 0;
        const patch = {
          cacheSnapshot(e, size) {
            const x = io.cacheSnapshot(e, size);
            return e === engine
              ? { ...x, request_cache_hits: x.request_cache_hits + extra }
              : x;
          },
          repeat(x) {
            if (x.engine === engine && x.form === route) extra++;
            return io.repeat(x);
          },
        };
        assert.equal(await decide(patch), 'NO-GO');
      },
    );
test('NO-GO without a working positive control or readable counters', async () => {
  assert.equal(
    await decide({
      cacheControl: (e) => ({
        before: io.cacheSnapshot(e),
        after: io.cacheSnapshot(e),
      }),
    }),
    'NO-GO',
  );
  for (const key of ['request_cache_hits', 'query_cache_hits'])
    assert.equal(
      await decide({
        cacheSnapshot: (e) => ({
          ...io.cacheSnapshot(e),
          ...(key === 'request_cache_hits' || e === 'ES'
            ? { [key]: null }
            : {}),
        }),
      }),
      'NO-GO',
    );
});

test('fault is rejected, dirty reset and repeated singleton cannot pass', async () => {
  // The unchanged adapter reaches GO, so each change below is the only cause.
  assert.equal(await decide({}), 'GO');
  for (const [at, change] of [
    ['fault', { http: 200 }],
    ['fault', { rejections: 0 }],
    ['fault', { retries: 1 }],
    ['negative', { correct: false }],
    ['pressure', { rejections: 1 }],
    ['pressure', { limit: 1 }],
    ['recovery', { correct: false }],
    ['recovery', { cgroup: 1 }],
  ])
    assert.equal(
      await decide({
        pressure: (k, n) => ({
          ...io.pressure(k, n),
          ...(k === at ? change : {}),
        }),
      }),
      'NO-GO',
      at + ' ' + Object.keys(change),
    );
  assert.equal(await decide({ restart: () => ({ clean: false }) }), 'NO-GO');
  assert.equal(await decide({ warm: () => io.warm('ES', 'F2', 1) }), 'NO-GO');
});
test('separate request contract from response ties', () => {
  const row = {
    http: 200,
    errors: 0,
    fixture: true,
    result: 'PASS',
    expected: [1, 2],
    observed: [2, 1],
    request: { expected: { size: 2 }, observed: { size: 2 } },
  };
  assert.equal(m.classify('F2', [row]).status, 'SUPPORTED');
  row.request.observed.size = 3;
  assert.equal(m.classify('F2', [row]).status, 'OPEN');
});
test('negative controls, matrix, diagnostics and distinct latency cases', async () => {
  const r = await m.run({ ...io, negative: () => false }, { release: h });
  assert.equal(r.decision, 'NO-GO');
  assert.ok(r.fault);
  const full = await m.run({ ...io, full: true }, { release: h });
  assert.equal(full.full, 'verified');
  assert.ok(full.rows.find((x) => x.form === 'F17').planned >= 5);
});
test('a throwing probe leaves one unmatched matrix entry', async () => {
  let calls = 0;
  const r = await m.run(
    {
      ...io,
      probe(x) {
        calls++;
        if (x.engine === 'surch' && x.form === 'F5') throw Error('socket');
        // A bad ledger is caught after the answer was received.
        if (x.engine === 'ES' && x.form === 'F17' && x.mode === 'json-multi')
          return { ...io.probe(x), pagination: { ledger: [], n: 1517, format: 'json' } };
        return io.probe(x);
      },
    },
    { release: h },
  );
  assert.equal(r.matrix.length, calls);
  assert.equal(
    r.matrix.length,
    r.rows.reduce((n, x) => n + x.attempted, 0),
  );
  const threw = r.matrix.filter((x) => x.threw);
  assert.ok(threw.length > 0);
  for (const x of r.matrix) assert.equal(x.matched, !x.threw);
  assert.deepEqual(
    [...new Set(threw.map((x) => x.engine + x.form + x.mode))].sort(),
    ['ESF17json-multi', 'surchF5standard'],
  );
  const pins = Object.fromEntries(
    ['release', 'backend', 'mapping', 'ES', 'surch', 'plan'].map((k) => [k, h]),
  );
  assert.ok(artifact('phase-0.json', { ...r, pins }).includes('"threw":true'));
});
test('the runner reads each negative control itself', async () => {
  const r = await m.run(io, { release: h });
  assert.equal(r.negatives.length, 16);
  for (const control of m.negatives)
    assert.equal(r.negatives.filter((x) => x.control === control).length, 4);
  const sound = pagination('json');
  for (const [control, answer] of [
    // An adapter's own verdict is no evidence.
    ...m.negatives.map((k) => [k, true]),
    ...m.negatives.map((k) => [k, undefined]),
    // A valid walk, or one broken in another way, proves nothing.
    ['missing-key', sound],
    ['nonadvancing-key', sound],
    ['missing-terminal', sound],
    ['missing-key', io.negative('ES', 'oracle', 'missing-terminal')],
    ['missing-terminal', io.negative('ES', 'oracle', 'nonadvancing-key')],
    ['nonadvancing-key', io.negative('ES', 'oracle', 'missing-key')],
    ['unmapped-department', { http: 429, errors: 1, buckets: [] }],
    ['unmapped-department', { http: 200, errors: 1, buckets: [] }],
    ['unmapped-department', { http: 200, errors: 0, buckets: [{ key: '75' }] }],
    ['unmapped-department', { http: 200, errors: 0 }],
  ])
    assert.equal(
      await decide({
        negative: (e, s, k) => (k === control ? answer : io.negative(e, s, k)),
      }),
      'NO-GO',
      control + JSON.stringify(answer)?.slice(0, 60),
    );
});
import { artifact } from './evidence.mjs';
import { pagination } from './phase-adapter.fixture.mjs';
