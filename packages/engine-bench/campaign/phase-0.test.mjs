import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './phase-0.mjs';
import { P, digest } from './reframe.mjs';
import { controls } from './contracts.mjs';
const h = digest(1);
export const io = {
  context: 'kiri',
  restore: (engine, size) => ({
    docs: size === 'oracle' ? 3200 : 2000000,
    source: h,
    snapshot: h,
    clean: true,
    limits: P.limits,
  }),
  controls: () => controls.map((x) => ({ ...x, eligible: true, delta: 1 })),
  probe: () => ({
    http: 200,
    errors: 0,
    result: 'PASS',
    fixture: true,
    expected: {},
    observed: {},
  }),
  repeatUncached: () => true,
  stop() {},
  pressure: (kind, n) => ({
    limit: n * 1048576,
    cgroup: 10737418240,
    rejections: +(kind === 'fault'),
    correct: true,
    retries: 0,
  }),
  warm: (engine, f, i) => ({ case: i, ms: 2, errors: 0, retries: 0 }),
};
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
