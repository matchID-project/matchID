import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, summarize, encode } from './csv-shapes.mjs';
import {
  partition,
  pathCounters,
  pathDelta,
  compareProbe,
  csvReplyFingerprint,
  csvPhases,
} from './csv-probe.mjs';
import { contrast } from './csv-report.mjs';

const leaf = { match_all: {} };
const head = { index: 'deces-rehearsal' };
const zero = { bool: { minimum_should_match: 0, should: [leaf] } };
const peer = { bool: { should: [] } };
const block = { bool: { minimum_should_match: 1, should: [zero, leaf] } };
const body = {
  query: {
    bool: {
      must: [{ function_score: { query: { bool: { must: [block, peer] } } } }],
    },
  },
  sort: [{ _score: 'desc' }],
};
const ordinary = { query: leaf };

test('scale CSV counts raw reply differences independently by field', () => {
  const total = { value: 3, relation: 'eq' };
  const hits = [
    { _id: 'invented-a', _score: 1, sort: [1] },
    { _id: 'invented-b', _score: 2 },
    { _id: 'invented-c', _score: 3, sort: [3] },
  ];
  const fingerprint = (total, hits) => csvReplyFingerprint(total, hits, true);
  const baseline = fingerprint(total, hits);
  const replies = [
    fingerprint({ value: 4, relation: 'gte' }, hits),
    fingerprint(total, [hits[1], hits[0], hits[2]]),
    fingerprint(total, [hits[0], hits[1], { ...hits[2], _id: 'invented-d' }]),
    fingerprint(total, [{ ...hits[0], _score: 1.0000001 }, hits[1], hits[2]]),
    fingerprint(total, [hits[0], { ...hits[1], sort: null }, hits[2]]),
    fingerprint({ relation: 'eq', value: 3 }, hits),
    baseline,
  ];
  const comparison = (replies) => ({ batchHash: 'invented-wire', fingerprints: { csvAll: replies } });
  const fields = {}, scoreRows = [];
  assert.deepEqual(compareProbe(comparison(replies.map(() => baseline)), comparison(replies), fields, scoreRows),
    { csvAll: 6 });
  assert.deepEqual(fields, { csvAll: {
    total: 1, relation: 1, members: 1, order: 1, scores: 1, sort: 1, representation: 1,
  } });
  assert.doesNotMatch(JSON.stringify(fields), /invented/);
  assert.deepEqual(scoreRows, [{ ordinal: 4, deltas: [1.0000001 - 1] }]);
  assert.doesNotMatch(JSON.stringify(scoreRows), /invented/);
});

test('zero means an explicit local zero and a nonempty should with no required local clauses', () => {
  const c = classify(body);
  assert.ok(c.zero && c.emptyPeer && c.literal && c.single && c.scoreSort);
  assert.ok(!c.either);
  for (const bool of [
    { should: [leaf] },
    { ...zero.bool, should: [] },
    { ...zero.bool, must: leaf },
    { ...zero.bool, filter: [leaf] },
    { ...zero.bool, minimum_should_match: 1 },
  ])
    assert.equal(classify({ query: { bool } }).zero, false);
  const alt = classify({
    query: {
      bool: { ...zero.bool, minimum_should_match: '0', must: [], filter: [] },
    },
  });
  assert.ok(alt.zero && !alt.emptyPeer && !alt.literal);
  for (const changed of [
    { aggs: {} },
    { aggregations: {} },
    { sort: ['_doc'] },
    { sort: { _script: {} } },
  ]) {
    assert.equal(classify({ ...ordinary, ...changed }).either, true);
  }
});

test('one count per item, unchanged inputs and order, exactly one changed threshold per control', () => {
  const batch = [head, ordinary, head, body, head, ordinary, head, body];
  const before = encode(batch);
  const p = partition(batch);
  assert.deepEqual(p.indices, [1, 3]);
  assert.deepEqual(p.csvZero, [head, body, head, body]);
  assert.deepEqual(p.csvOther, [head, ordinary, head, ordinary]);
  assert.equal(encode(p.csvAll), before);
  assert.equal(
    encode(p.csvOne),
    encode(p.csvZero).replaceAll(
      '"minimum_should_match":0',
      '"minimum_should_match":1',
    ),
  );
  assert.throws(() =>
    partition([head, { query: { bool: { should: [zero, zero] } } }]),
  );
  const batches = Array.from({ length: 22 }, () =>
    Array.from({ length: 50 }, (_, i) => [
      head,
      i % 2 ? body : ordinary,
    ]).flat(),
  );
  const shape = summarize(batches);
  assert.equal(shape.zero, 550);
  assert.equal(
    shape.decodedBytes,
    Buffer.byteLength(batches.map(encode).join('')),
  );
  assert.ok(Object.values(shape).flat().every(Number.isSafeInteger));
  assert.throws(() => summarize(batches.slice(1)));
});

test('the path count is distinct from the fallback count and an absent series stays unknown', () => {
  const metrics = (n) =>
    pathCounters(
      [
        'surch_search_path_total{path="general"} ' + n,
        'surch_search_path_total{path="topk_exact_bool"} 3',
        'surch_search_path_total{path="other"} 1',
        'surch_dbg_full_scan_fallback_total{query_type="bool"} 0',
      ].join('\n'),
    );
  assert.deepEqual(pathDelta(metrics(1), metrics(8)), {
    paths: 7,
    general: 7,
    topkExactBool: 0,
    fullScanFallback: 0,
  });
  assert.equal(pathDelta(pathCounters(''), metrics(8)).general, null);
  assert.equal(pathDelta(metrics(8), metrics(1)).paths, null);
});

test('a different request set cannot support a cross-engine comparison', () => {
  const a = {
    batchHash: 1,
    fingerprints: Object.fromEntries(csvPhases.map((p) => [p, [1, 2]])),
  };
  const b = structuredClone(a);
  b.fingerprints.csvOne.reverse();
  assert.equal(compareProbe(a, b).csvOne, 2);
  assert.throws(() => compareProbe(a, { ...b, batchHash: 2 }));
});

test('attribute absolute CPU excess and keep the split residual and threshold effect separate', () => {
  const leg = { items: 10, changed: 0 };
  const es = {
    shape: {},
    offlineMatch: 1,
    cacheHits: { query: 0, request: 0 },
    legs: Object.fromEntries(csvPhases.map((p) => [p, leg])),
  };
  const surch = {
    ...structuredClone(es),
    differences: Object.fromEntries(csvPhases.map((p) => [p, 0])),
  };
  const rows = (engine, values) =>
    Object.entries(values).map(([phase, cpuSeconds]) => ({
      engine,
      phase,
      groups: { engine: { cpuSeconds } },
    }));
  const measure = () =>
    contrast(
      'es',
      { es, surch },
      [
        ...rows('es', { csvAll: 3, csvZero: 1, csvOther: 2, csvOne: 1 }),
        ...rows('surch', { csvAll: 16, csvZero: 12, csvOther: 5, csvOne: 3 }),
      ],
      [...rows('es', { B: 4 }), ...rows('surch', { B: 20 })],
    );
  assert.equal(measure().dominantGroup, 'csvZero');
  assert.equal(measure().splitResidualSeconds, 1);
  assert.equal(measure().zeroMinusOneSeconds, 9);
  surch.cacheHits.request = 1;
  assert.equal(measure().dominantGroup, 'inconclusive');
  surch.cacheHits.request = null;
  surch.legs.csvOther.changed = 1;
  assert.equal(measure().dominantGroup, 'inconclusive');
  surch.legs.csvOther.changed = 0;
  es.offlineMatch = surch.offlineMatch = 0;
  assert.equal(measure().dominantGroup, 'inconclusive');
});
