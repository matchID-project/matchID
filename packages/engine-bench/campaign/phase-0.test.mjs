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
            (x) =>
              x.engine === engine && x.route === route && x.size === size,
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
    test('NO-GO when ' + route + ' repeats hit a cache on ' + engine, async () => {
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
    });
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
          ...(key === 'request_cache_hits' || e === 'ES' ? { [key]: null } : {}),
        }),
      }),
      'NO-GO',
    );
});
