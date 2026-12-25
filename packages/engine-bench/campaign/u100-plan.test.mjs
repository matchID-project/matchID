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
