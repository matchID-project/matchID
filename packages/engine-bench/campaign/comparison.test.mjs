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
