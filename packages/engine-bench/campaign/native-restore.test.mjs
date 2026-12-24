import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './native-restore.mjs';
import { P, digest } from './reframe.mjs';
const h = digest(1),
  g = {
    slot: 'S-A',
    engine: 'surch',
    prefix: 'p',
    codec: 'v1',
    success: true,
    shards: 1,
    failed: 0,
    docs: P.docs,
    alias: 'deces',
    generation: h,
    root: h,
    image: h,
    recipe: h,
    inventory: h,
  };
test('no global state', () => {
  assert.equal(m.restoreBody('deces-test').include_global_state, false);
  assert.throws(() => m.restoreBody('deces'));
  m.snapshot(g, g);
});
for (const patch of [
  { slot: 'S-B' },
  { codec: 'v2' },
  { shards: 0 },
  { failed: 1 },
  { prefix: 'q' },
  { docs: 1 },
  { root: null },
])
  test('reject ' + Object.keys(patch), () =>
    assert.throws(() => m.snapshot({ ...g, ...patch }, g)),
  );
test('absent generation never builds', () =>
  assert.rejects(m.restore({ now: () => 1, generation: () => null }, g)));
