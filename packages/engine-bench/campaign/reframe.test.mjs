import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './reframe.mjs';
test('locked schedules', () => {
  for (const s of ['PASS', 'FAIL'])
    assert.equal(m.timeline(m.P, s).at(-1).end, m.P[s].seconds);
});
for (const key of Object.keys(m.P))
  test('reject drift ' + key, () =>
    assert.throws(() => m.profile({ ...m.P, [key]: null })),
  );
