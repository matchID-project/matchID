import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './u100-plan.mjs';
import { P, digest } from './reframe.mjs';
const p = m.plan(17, digest(1)),
  key = Buffer.alloc(32);
test('rates and chains', () => {
  assert.deepEqual(p, m.plan(17, p.root));
  for (const [r, n] of Object.entries(P.routes))
    assert.equal(p.calls.filter((x) => x.route === r).length, n);
  assert.equal(p.calls.filter((x) => x.open).length, 151);
  assert.equal(p.calls.filter((x) => x.form === 'scroll').length, 10);
  assert.equal(p.csv.length, 1100);
});
test('pool authentication', () => {
  const rows = Array.from({ length: 6 }, (_, stratum) => ({
    stratum,
    root: p.root,
    firstName: 'A',
    lastName: 'B',
    birthDate: '19800101',
    deathDate: '20200101',
    uid: '1',
    birthCity: 'Town',
    birthDepartment: '75',
    sex: 'M',
  }));
  const bytes = m.seal(p, rows, key);
  assert.deepEqual(m.materialize(p, bytes, key), m.materialize(p, bytes, key));
  assert.throws(() => m.seal(p, rows.slice(1), key));
  for (const change of [{ version: 2 }, { root: digest(2) }, { seed: 2 }])
    assert.throws(() => m.materialize({ ...p, ...change }, bytes, key));
  assert.throws(() => m.materialize(p, Buffer.alloc(16777217), key));
});
