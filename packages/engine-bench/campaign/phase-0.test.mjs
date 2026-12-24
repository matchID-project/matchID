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
  'repeatUncached',
  'probe',
])
  test('bad ' + key, async () =>
    assert.equal(
      (await m.run({ ...io, [key]: () => false }, { release: h })).decision,
      'NO-GO',
    ),
  );
