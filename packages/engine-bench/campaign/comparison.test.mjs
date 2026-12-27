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
const key = (lastName) => ({ lastName, firstName: 'X' });
const walk = (cardinality) => ({
  format: 'csv',
  pages: [
    {
      buckets: ['A', 'B'].map((k) => ({ key: key(k), doc_count: 1 })),
      siblings: true,
      after_key: key('B'),
    },
    { buckets: [], after: key('B'), siblings: false },
  ],
  cardinality,
});
test('cardinality has two percent of slack and none from zero', () => {
  // The pages are valid, so only the cardinality can decide.
  for (const [e, s, want] of [
    [100, 100, true],
    [100, 102, true],
    [100, 98, true],
    [100, 103, false],
    [0, 0, true],
    [0, 1, false],
    [1, 0, false],
  ])
    assert.equal(m.buckets(walk({ n: e }), walk({ n: s })), want, e + ' ' + s);
  assert.equal(m.buckets(walk({ n: 1 }), walk({ other: 1 })), false);
});
test('a composite cursor is the last bucket key and formats agree', () => {
  const x = walk({ n: 2 });
  assert.equal(m.buckets(x, x), true);
  assert.equal(m.buckets(x, { ...x, format: 'json' }), false);
  assert.equal(m.buckets({ ...x, format: 'json' }, x), false);
  assert.equal(m.buckets(x, { ...x, format: undefined }), false);
  // The same wrong cursor on both sides still progresses and still matches.
  for (const wrong of [key('A'), key('C')]) {
    const y = structuredClone(x);
    y.pages[0].after_key = y.pages[1].after = wrong;
    assert.equal(m.buckets(y, y), false);
  }
});
const month = (y, m, doc_count) => ({
  key: Date.UTC(y, m - 1, 1),
  key_as_string: String(y) + String(m).padStart(2, '0') + '01',
  doc_count,
});
test('F6 compares monthly histogram buckets', () => {
  const x = {
    buckets: [month(1969, 12, 2), month(1970, 1, 0), month(1970, 2, 3)],
  };
  assert.equal(m.buckets(x, structuredClone(x), 'F6'), true);
  assert.equal(m.buckets({ buckets: [] }, { buckets: [] }, 'F6'), true);
  for (const change of [
    (y) => y.buckets.pop(),
    (y) => y.buckets[0].doc_count++,
    (y) => (y.buckets[2].key_as_string = '19700202'),
  ]) {
    const y = structuredClone(x);
    change(y);
    assert.equal(m.buckets(x, y, 'F6'), false);
  }
  // Both sides agree on evidence that is no monthly histogram.
  for (const change of [
    (y) => y.buckets.reverse(),
    (y) => (y.buckets[1] = y.buckets[0]),
    (y) => (y.buckets[0].doc_count = 1.5),
    (y) => (y.buckets[0].key_as_string = '19691101'),
    (y) => (y.buckets[0].key += 864e5),
    (y) => (y.buckets = null),
  ]) {
    const y = structuredClone(x);
    change(y);
    assert.equal(m.buckets(y, y, 'F6'), false);
  }
});
test('F16 compares terms by count, key and remainder', () => {
  for (const keys of [
    ['75', '13', '69'],
    [80, 70, 90],
  ]) {
    const [a, b, c] = keys;
    const x = {
      buckets: [
        { key: a, doc_count: 3 },
        { key: b, doc_count: 2 },
        { key: c, doc_count: 2 },
      ],
      sum_other_doc_count: 4,
      doc_count_error_upper_bound: 0,
    };
    assert.equal(m.buckets(x, structuredClone(x), 'F16'), true);
    for (const change of [
      (y) => y.buckets.pop(),
      (y) => y.buckets[2].doc_count--,
      (y) => (y.buckets[2].key = typeof c === 'string' ? '70' : 91),
      (y) => y.sum_other_doc_count++,
      (y) => delete y.sum_other_doc_count,
    ]) {
      const y = structuredClone(x);
      change(y);
      assert.equal(m.buckets(x, y, 'F16'), false);
    }
    for (const change of [
      (y) => y.buckets.reverse(),
      (y) => ([y.buckets[1], y.buckets[2]] = [y.buckets[2], y.buckets[1]]),
      (y) => (y.buckets[2].key = b),
      (y) => (y.buckets[2].doc_count = 0),
      (y) => (y.buckets[2].key = null),
      (y) => (y.doc_count_error_upper_bound = 1),
    ]) {
      const y = structuredClone(x);
      change(y);
      assert.equal(m.buckets(y, y, 'F16'), false);
    }
  }
});
test('bucket evidence of one form never passes as another', () => {
  const x = walk({ n: 2 }),
    y = { buckets: [month(1970, 1, 1)] };
  assert.equal(m.buckets(x, x, 'F6'), false);
  assert.equal(m.buckets(x, x, 'F16'), false);
  assert.equal(m.buckets(y, y), false);
  assert.equal(m.buckets(y, y, 'F1'), false);
});
test('R1 refuses an invalid offset and duplicate reference hits', () => {
  for (const from of [-1, 1.5, NaN, Infinity, '1', null])
    assert.equal(m.r1(e, e, { repeat: e, from }), 'OPEN', String(from));
  // Equal ranks make a repeated ID look stable against itself.
  const twice = page('aa');
  assert.equal(m.r1(twice, twice, { repeat: twice }), 'OPEN');
  assert.equal(m.r1(twice, e, { repeat: twice }), 'OPEN');
  assert.equal(m.r1(e, e, { repeat: twice }), 'OPEN');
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
  assert.ok(m.buckets(x, x));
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
  assert.equal(m.r1(e, e, { repeat: e, policy: 'all' }), 'OPEN');
  const x = { ...e, total: null };
  assert.equal(
    m.r1(x, { ...x, total: undefined }, { repeat: x, policy: 'disabled' }),
    'PASS',
  );
  assert.equal(
    m.r1(e, { ...e, _shards: { failed: 1 } }, { repeat: e }),
    'OPEN',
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
