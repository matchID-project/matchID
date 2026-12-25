import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './comparison.mjs';
const page = (ids) => ({
    hits: [...ids].map((_id) => ({ _id, _score: 1 })),
    total: { value: 3, relation: 'eq' },
  }),
  e = page('ab');
for (const [ids, proof, result] of [
  ['ba', null, 'PASS'],
  ['ac', null, 'OPEN'],
  ['ac', 2, 'FAIL'],
  ['ac', 1, 'PASS'],
  ['aa', 1, 'FAIL'],
])
  test(ids + result, () =>
    assert.equal(
      m.r1(e, page(ids), {
        repeat: e,
        proof: proof && new Map([['c', proof]]),
      }),
      result,
    ),
  );
test('ES stability', () =>
  assert.equal(m.r1(e, e, { repeat: page('bc') }), 'OPEN'));
test('threshold', () => {
  const list = Array(199).fill('PASS').concat('FAIL');
  assert.equal(m.coverage(200, list), 'PASS');
  list[0] = 'FAIL';
  assert.equal(m.coverage(200, list), 'FAIL');
});
test('ordinals', () => {
  let x = { ordinal: 1, candidates: [] };
  assert.ok(!m.business([x], [x, x]) && !m.business([x], []));
});
test('cardinality', () => {
  let x = { pages: [[]], cardinality: { n: 0 } };
  assert.ok(!m.buckets(x, { ...x, cardinality: { n: 1 } }));
});

test('broken composite even on both sides and nonnumeric cardinality', () => {
  const key = { lastName: 'A', firstName: 'X' },
    x = {
      pages: [
        { buckets: [{ key, doc_count: 1 }], siblings: true, after_key: key },
        { buckets: [], after: key, siblings: false },
      ],
      cardinality: { n: 100 },
    };
  assert.ok(!m.buckets({ pages: [[]] }, { pages: [[]] }));
  assert.ok(m.buckets(x, { ...x, cardinality: { n: 102 } }));
  for (const s of [
    null,
    { ...x, cardinality: { n: '100' } },
    { ...x, cardinality: { n: 103 } },
  ])
    assert.ok(!m.buckets(x, s));
  x.pages.pop();
  assert.ok(!m.buckets(x, x));
});
test('stable ties, sort cuts and totals policies', () => {
  assert.equal(m.r1(e, e, { repeat: { ...page('ba'), took: 9 } }), 'PASS');
  assert.notEqual(m.r1(e, e, { repeat: e, policy: 'all' }), 'PASS');
  const x = { ...e, total: null };
  assert.equal(
    m.r1(x, { ...x, total: undefined }, { repeat: x, policy: 'disabled' }),
    'PASS',
  );
  assert.notEqual(
    m.r1(e, { ...e, _shards: { failed: 1 } }, { repeat: e }),
    'PASS',
  );
  const y = { ...e, total: { value: 3, relation: 'gte' } };
  assert.equal(m.r1(y, y, { repeat: y, policy: 'default' }), 'PASS');
  assert.equal(m.r1(y, y, { repeat: y }), 'FAIL');
  assert.equal(
    m.r1(e, page('cb'), { repeat: e, from: 1, proof: new Map([['c', 1]]) }),
    'PASS',
  );
});
test('tie proof and bad ledgers', () => {
  assert.throws(() => m.tieQuery({}, []));
  const q = m.tieQuery({ scroll: 1, scroll_id: 1, aggs: {} }, ['a']);
  assert.deepEqual(Object.keys(q).sort(), ['from', 'query', 'size']);
  assert.equal(m.coverage(8, null), 'OPEN');
  assert.equal(m.coverage(8, Array(7).fill('PASS').concat('FAIL')), 'FAIL');
  assert.ok(!m.business([null], [null]));
  const r = { ordinal: 1, candidates: [] };
  assert.ok(!m.business([r, r], [r, r]));
});
