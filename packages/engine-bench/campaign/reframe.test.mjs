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

test('semantic guards run before the frozen profile check', () => {
  for (const change of [
    (p) => (p.docs = 28917511),
    (p) => (p.limits.engine = [1, 4608]),
    (p) => p.routes.GET++,
    (p) => (p.block.spare = -1),
    (p) => p.handoff.pop(),
    (p) => (p.FAIL.cost[1] = 4),
    (p) => (p.rates[0] = 7),
    (p) => p.PASS.seconds++,
    (p) => {
      p.PASS.serve.E--;
      p.PASS.serve.S++;
    },
    (p) => delete p.FAIL.serve.proof,
  ]) {
    const p = structuredClone(m.P);
    change(p);
    assert.throws(
      () => m.profile(p),
      (e) => !e.message.includes('profile drift'),
    );
  }
  const rows = m.timeline(m.P, 'PASS');
  rows[1].start--;
  assert.throws(() => m.timeline(m.P, 'PASS', rows));
});
