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
test('every continuation starts after its opener deadline', () => {
  for (let seed = 0; seed < 200; seed++) {
    const { calls } = m.plan(seed, p.root);
    assert.equal(calls.filter((c) => c.open).length, 151);
    assert.ok(calls.some((c) => c.form === 'F18'));
    assert.ok(!calls.some((c) => c.form === 'F18' && c.open));
    for (let chain = 0; chain < 10; chain++) {
      const [open, next, ...rest] = calls.filter((c) => c.chain === chain);
      assert.equal(rest.length, 0);
      assert.ok(open.open && open.form !== 'scroll');
      assert.equal(next.form, 'scroll');
      const gap = next.offset - open.offset;
      assert.ok(gap > 10000 && gap < 60000);
    }
  }
});
const record = (stratum, change = {}) => ({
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
  ...change,
});
test('a continuation outside the cursor lifetime is refused by the plan', () => {
  // The planner checks its own gaps. Two hundred lucky seeds prove no other.
  assert.equal(m.lifetime(10001), true);
  assert.equal(m.lifetime(59999), true);
  for (const gap of [10000, 60000, 60001, -1, NaN])
    assert.equal(m.lifetime(gap), false, String(gap));
});
test('a stratum holds one to 1,100 records, none dropped in silence', () => {
  const pool = (n) =>
    Array.from({ length: 6 }, (_, k) =>
      Array.from({ length: k ? 1 : n }, (_, i) =>
        record(k, { uid: k + '-' + i }),
      ),
    ).flat();
  const strata = (rows) => m.materialize(p, m.seal(p, rows, key), key).strata;
  assert.equal(strata(pool(1100))[0], 1100);
  assert.throws(() => m.seal(p, pool(1101), key));
  // One record for a whole stratum is legal on a fixture, and visible.
  assert.deepEqual(strata(pool(1)), [1, 1, 1, 1, 1, 1]);
  const full = Array.from({ length: 6 }, (_, k) =>
    Array.from({ length: 3 }, (_, i) => record(k, { uid: k + '-' + i })),
  ).flat();
  m.seal(p, full, key, { least: 3 });
  assert.throws(() => m.seal(p, full.slice(1), key, { least: 3 }));
});
test('dates are real compact dates and the plain pool is always erased', () => {
  const rows = [0, 1, 2, 3, 4, 5].map((k) => record(k));
  for (const field of ['birthDate', 'deathDate'])
    for (const value of ['1980-01-01', '19801301', '19800230', '1980010', 'x'])
      assert.throws(
        () => m.seal(p, [{ ...rows[0], [field]: value }, ...rows], key),
        field + value,
      );
  m.seal(p, [record(0, { birthDate: '19800000' }), ...rows], key);
  // An invalid key fails inside the cipher, after the pool was serialized.
  const from = Buffer.from,
    seen = [];
  Buffer.from = (x, ...rest) => {
    const b = from.call(Buffer, x, ...rest);
    if (typeof x === 'string' && x.includes('birthCity')) seen.push(b);
    return b;
  };
  try {
    assert.throws(() => m.seal(p, rows, Buffer.alloc(3)));
  } finally {
    Buffer.from = from;
  }
  assert.equal(seen.length, 1);
  assert.ok(seen[0].every((x) => x === 0));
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

test('sealed strata use multiple records and reject plan drift', () => {
  const records = Array.from({ length: 1200 }, (_, i) => ({
    stratum: i % 6,
    root: p.root,
    firstName: 'First',
    lastName: 'L' + i,
    birthDate: '19800101',
    deathDate: '20200101',
    uid: String(i),
    birthCity: 'Town',
    birthDepartment: '75',
    sex: 'M',
  }));
  assert.throws(() => m.seal({ ...p, extraction: 2 }, records, key));
  const b = m.seal(p, records, key),
    v = m.materialize(p, b, key);
  assert.ok(new Set(v.csv.map((x) => x.lastName)).size > 500);
  assert.equal(
    v.calls.filter((x) => x.scroll === '60s' && Number.isInteger(x.chain))
      .length,
    10,
  );
  assert.equal(v.csv.filter((x) => x.birthCity).length > 0, true);
  assert.throws(() => m.materialize(p, b, Buffer.alloc(32, 1)));
  b[15] ^= 1;
  assert.throws(() => m.materialize(p, b, key));
  assert.throws(() => m.seal(p, [{ ...records[0], uid: '' }, ...records], key));
  assert.throws(() =>
    m.seal(p, [{ ...records[0], uid: 'x'.repeat(2 ** 24) }, ...records], key),
  );
});
