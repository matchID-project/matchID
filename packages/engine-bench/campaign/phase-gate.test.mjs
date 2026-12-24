import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './phase-gate.mjs';
import { digest } from './reframe.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
const pins = Object.fromEntries(
    ['release', 'backend', 'mapping', 'ES', 'surch', 'plan'].map((k) => [
      k,
      digest(k),
    ]),
  ),
  r = await run(io, pins),
  release = { receipt: r.id, pins, exclusions: [] };
test('eligible only', () => {
  assert.equal(m.verify(r, release).length, 22);
  assert.throws(() => m.verify(r, release, ['other']));
});
for (const key of [
  'rows',
  'decision',
  'pressure',
  'latency',
  'sorts',
  'cache',
  'exclusions',
  'pins',
])
  test('altered ' + key, () =>
    assert.throws(() => m.verify({ ...r, [key]: null }, release)),
  );
test('cache receipt rows are rechecked behind a valid digest', () => {
  const { id, ...body } = r;
  const signed = (cache) => {
    const x = { ...body, cache };
    return [{ ...x, id: digest(x) }, { ...release, receipt: digest(x) }];
  };
  m.verify(...signed(r.cache));
  for (const cache of [
    r.cache.slice(1),
    [r.cache[1], ...r.cache.slice(1)],
    ...[{ request: 1 }, { request: null }, { control: false }, { calls: 1 }].map(
      (x) => [{ ...r.cache[0], ...x }, ...r.cache.slice(1)],
    ),
    r.cache.map((x) => (x.engine === 'ES' ? { ...x, query: null } : x)),
  ])
    assert.throws(() => m.verify(...signed(cache)));
});
