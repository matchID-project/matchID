import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './boot-check.mjs';
const ready = {
  slot: 'driver',
  credentials: true,
  heartbeat: 170,
  ready: 290,
  supervised: true,
  hostControls: false,
  disk: 'sbs_5k',
  device: 'b',
  attached: 'b',
  root: 'a',
  mount: '/srv/bench',
  iops: 5000,
  peakBytes: 10e9,
  swap: 0,
  materialized: true,
};
for (const k of [
  'credentials',
  'materialized',
  'attached',
  'mount',
  'device',
  'disk',
  'iops',
])
  test('missing ' + k, () =>
    assert.throws(() => m.readiness({ ...ready, [k]: null })),
  );
test('late or oversized', () => {
  m.readiness(ready);
  for (const x of [{ ready: 296 }, { peakBytes: 21e9 }, { root: 'b' }])
    assert.throws(() => m.readiness({ ...ready, ...x }));
});
test('second page', async () => {
  await assert.rejects(
    m.fresh(
      (prefix, token) => ({
        ok: true,
        truncated: !token,
        next: 'next',
        keys: token ? ['old'] : [],
      }),
      1,
    ),
  );
  await assert.rejects(m.fresh(() => ({ ok: false }), 1));
});
