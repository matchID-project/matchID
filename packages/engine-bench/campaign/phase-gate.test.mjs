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
  'exclusions',
  'pins',
])
  test('altered ' + key, () =>
    assert.throws(() => m.verify({ ...r, [key]: null }, release)),
  );
