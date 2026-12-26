import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  buckets,
  compare,
  controls,
  parity,
  difference,
  histograms,
  normalize,
  observe,
  scan,
} from './f16-projection.mjs';
import { digest } from './reframe.mjs';

const field = 'COMMUNE_NAISSANCE';
const mapping = (changes = {}) => ({
  'deces-rehearsal': {
    mappings: {
      properties: {
        [field]: {
          fields: { raw: { type: 'keyword', normalizer: 'norm', ...changes } },
        },
      },
    },
  },
});
const payload = (rows, other = {}) => ({
  _shards: { failed: 0 },
  timed_out: false,
  aggregations: {
    termsTest: {
      buckets: rows.map(([key, doc_count]) => ({ key, doc_count })),
      ...other,
    },
  },
});
const fold = (text) => ({
  tokens: text.map((v, position) => ({ position, token: v.toLowerCase() })),
});

test('mapping normalizer batches distinct scalars, with no synthetic cutoff', async () => {
  const values = Array.from({ length: 258 }, (_, i) => 'Q' + i);
  values.push('Q'.repeat(257));
  const lengths = [];
  const map = await normalize(
    async (path, body) => {
      if (path.endsWith('/_mapping')) return mapping();
      assert.equal(path, '/deces-rehearsal/_analyze');
      assert.equal(body.normalizer, 'norm');
      lengths.push(body.text.length);
      // Deliberately unlike a JS fold, so ignoring the tokens would fail.
      return {
        tokens: body.text.map((v, position) => ({ position, token: '!' + v })),
      };
    },
    [values, values],
  );
  assert.deepEqual(lengths, [256, 3]);
  assert.ok(values.every((v) => map.get(v) === digest('!' + v)));
  for (const change of [
    { normalizer: 'wrong' },
    { ignore_above: 256 },
    { null_value: '' },
  ])
    await assert.rejects(normalize(async () => mapping(change), [values]));
  for (const tokens of [
    [],
    [
      { position: 1, token: '' },
      { position: 0, token: '' },
    ],
  ])
    await assert.rejects(
      normalize(
        async (path) => (path.endsWith('/_mapping') ? mapping() : { tokens }),
        [values.slice(0, 2)],
      ),
    );
});

test('distinct per record, first and last in source order, including a final repeat or empty token', () => {
  const records = [['Q0', 'Q1', 'q0'], ['Q0', 'q0'], ['Q1', ''], [], ['']];
  const model = histograms(
    records,
    new Map(records.flat().map((v) => [v, digest(v.toLowerCase())])),
  );
  assert.deepEqual(
    [model.multiple, model.repeated, model.empty, model.noValue],
    [2, 2, 2, 1],
  );
  const counts = (key) =>
    ['q0', 'q1', ''].map((v) => new Map(model[key]).get(digest(v)) ?? 0);
  assert.deepEqual(counts('all'), [2, 2, 2]);
  assert.deepEqual(counts('first'), [2, 1, 1]);
  assert.deepEqual(counts('last'), [2, 0, 2]);
  assert.deepEqual(counts('lastNonempty'), [2, 1, 0]);
  assert.throws(() => histograms(records, new Map()));
});

test('reject a partial panel, duplicate keys, shard errors and bad counts', () => {
  const rows = [['0', 1]];
  for (const response of [
    payload([]),
    payload([...rows, ...rows]),
    payload([['0', 0]]),
    payload([['0', 5]]),
    payload(rows, { sum_other_doc_count: 1 }),
    payload(rows, { doc_count_error_upper_bound: 1 }),
    { ...payload(rows), timed_out: true },
    { ...payload(rows), _shards: { failed: 1 } },
    payload(Array(10000).fill(rows[0])),
  ])
    assert.throws(() => buckets(response, 4));
});

test('failed and duplicate source scans still release the latest scroll', async () => {
  for (const duplicate of [true, false]) {
    let cleared = false,
      n = 0;
    const request = async (path, body, method) => {
      if (method === 'DELETE') {
        cleared = body.scroll_id.length === 1 && body.scroll_id[0] === '2';
        return;
      }
      n++;
      return {
        _scroll_id: String(n),
        hits: { hits: n === 1 || duplicate ? [{ _source: { UID: '0' } }] : [] },
      };
    };
    await assert.rejects(scan(request, 2));
    assert.ok(cleared);
  }
});

// In-memory response doubles. Generate the full page count without loading
// any sample, opening a socket, or using real queries or documents.
function mock(side, scale = false) {
  const es = side === 'es';
  const examples = [
    ['Q0', 'Q1', 'Q0'],
    ['Q2', 'Q1'],
    'Q1',
    ['Q0', 'q0'],
    [null, ['Q3', 'Q0']],
  ];
  const calls = { pages: 0, cleared: 0, analysis: 0 };
  const request = async (path, body, method) => {
    if (path.endsWith('/_mapping')) {
      assert.ok(es);
      return mapping();
    }
    if (path.endsWith('/_analyze')) {
      assert.ok(es);
      calls.analysis++;
      return fold(body.text);
    }
    if (path === '/deces/_search?request_cache=false') {
      if (body.aggs.termsTest.terms.field !== field + '.raw') {
        assert.ok(
          Object.values(controls).includes(body.aggs.termsTest.terms.field),
        );
        return payload([
          ['0', 1],
          ['1', 1],
        ]);
      }
      assert.deepEqual(body, {
        size: 0,
        aggs: { termsTest: { terms: { field: field + '.raw', size: scale ? 65536 : 10000 } } },
      });
      return payload(
        es
          ? [
              ['q0', 3],
              ['q1', 3],
              ['q2', 1],
              ['q3', 1],
            ]
          : [
              ['q0', 3],
              ['q1', 2],
            ],
      );
    }
    if (method === 'DELETE') {
      calls.cleared++;
      return;
    }
    if (calls.pages) assert.equal(body.scroll_id, String(calls.pages));
    else
      assert.deepEqual(body._source, [
        'UID',
        field,
        ...Object.values(controls).map((s) => s.split('.')[0]),
      ]);
    const offset = 1000 * calls.pages++;
    const hits = Array.from(
      { length: Math.min(1000, (scale ? 1201 : 27005) - offset) },
      (_, i) => {
        const index = offset + i;
        const x = { UID: scale ? String(index).padStart(4, '0') : String(index) };
        if (!index)
          for (const name of Object.values(controls))
            x[name.split('.')[0]] = ['0', '1'];
        if (index < examples.length) x[field] = examples[index];
        return { _source: x };
      },
    );
    return {
      _scroll_id: String(calls.pages),
      hits: { hits: es || scale ? hits : hits.reverse() },
    };
  };
  return { request, calls };
}

test('scale F16 streams sorted sources and retains only comparison counts', async () => {
  const es = await observe(mock('es', true).request, 'es', 1201, true);
  const surch = await observe(mock('surch', true).request, 'surch', 1201, true);
  assert.equal(es.source.uids, surch.source.uids);
  assert.equal(es.source.cities, surch.source.cities);
  const receipt = compare(es, surch);
  assert.equal(receipt.records, 1201);
  assert.equal(receipt.supportsLast, 1);
  assert.equal(receipt.esVsSurch.mismatches, 3);
  surch.source.cities = 'changed';
  const changed = compare(es, surch);
  assert.equal(changed.sourceCityChanged, null);
  assert.equal(changed.supportsLast, 0);
});
const source = (side) => ({
  side,
  source: [[digest(0), digest(1)]],
  other: Object.fromEntries(
    Object.keys(controls).map((k) => [
      k,
      { hash: digest(2), multiple: 1, rows: [[digest(3), 1]] },
    ]),
  ),
});
function pair() {
  const map = new Map(['0', '1'].map((v) => [v, digest(v)]));
  const models = histograms([['0', '1']], map);
  return [
    { ...source('es'), models, actual: models.all },
    { ...source('surch'), actual: models.last },
  ];
}

test('full sample page count, both orders, numeric-only receipt and live shell checks', async () => {
  const observations = [];
  for (const side of ['es', 'surch']) {
    const { request, calls } = mock(side);
    const state = await observe(request, side, 27005);
    assert.deepEqual(calls, {
      pages: 28,
      cleared: 1,
      analysis: side === 'es' ? 1 : 0,
    });
    // The first side crosses a JSON boundary on the driver's tmpfs.
    observations.push(JSON.parse(JSON.stringify(state)));
  }
  const report = compare(...observations);
  assert.deepEqual(report, compare(observations[1], observations[0]));
  assert.equal(report.multiple, 3);
  assert.ok(
    Object.values(report.other).every(
      (c) => c.multiple === 1 && c.matchesEs === 1,
    ),
  );
  assert.deepEqual(report.keys, {
    all: 4,
    last: 2,
    first: 4,
    lastNonempty: 2,
    es: 4,
    surch: 2,
  });
  assert.equal(report.supportsLast, 1);
  assert.equal(report.refutesLast, 0);
  assert.equal(report.lastVsSurch.mismatches, 0);
  assert.equal(report.allVsEs.mismatches, 0);
  assert.equal(report.firstVsSurch.mismatches, 4);
  assert.deepEqual(report.esVsSurch, {
    missing: 2,
    extra: 0,
    changed: 1,
    lower: 1,
    higher: 0,
    mismatches: 3,
  });
  assert.equal(report.lastVsEs.changed, 1);
  const numeric = (x) =>
    (Number.isSafeInteger(x) && x >= 0) ||
    (x !== null &&
      typeof x === 'object' &&
      !Array.isArray(x) &&
      Object.values(x).every(numeric));
  assert.ok(numeric(report));
  for (const [file, pattern] of [
    ['live-rehearsal.sh', /jq -se '(length==1 and [^']+)'/],
    ['rehearse-pair.test.sh', /jq -e '(\.records==27005[^']+)'/],
  ]) {
    const script = readFileSync(new URL(file, import.meta.url), 'utf8');
    const expression = script.match(pattern)[1];
    const run = (data) =>
      execFileSync('jq', [file.startsWith('live') ? '-se' : '-e', expression], {
        input: JSON.stringify(data),
        stdio: 'pipe',
      });
    run(report);
    assert.throws(() => run({ ...report, records: 0 }));
    assert.throws(() => run({ ...report, leak: '!' }));
  }
});

test('a first-only engine or a count permutation refutes last even at equal cardinality', () => {
  const [es, s] = pair();
  s.actual = es.models.first;
  const r = compare(es, s);
  assert.equal(r.keys.last, r.keys.surch);
  assert.equal(r.firstVsSurch.mismatches, 0);
  assert.equal(r.lastVsSurch.mismatches, 2);
  assert.equal(r.supportsLast, 0);
  assert.equal(r.refutesLast, 1);
  assert.deepEqual(
    difference(
      new Map([
        [0, 2],
        [1, 3],
      ]),
      new Map([
        [0, 3],
        [1, 2],
      ]),
    ),
    { missing: 0, extra: 0, changed: 2, higher: 1, lower: 1, mismatches: 2 },
  );
});

test('changed source order, missing UIDs or failed ES oracle leave attribution open', () => {
  for (const mutate of [
    (_, s) => (s.source[0][1] = digest(2)),
    (_, s) => (s.source[0][0] = digest(2)),
    (es) => (es.actual = es.models.first),
  ]) {
    const [es, s] = pair();
    mutate(es, s);
    const r = compare(es, s);
    assert.deepEqual([r.supportsLast, r.refutesLast], [0, 0]);
  }
});

test('matching both orderings or only the nonempty variant is inconclusive', () => {
  for (const values of [
    ['0', '1', '0'],
    ['0', ''],
  ]) {
    const [es, s] = pair();
    es.models = histograms(
      [values],
      new Map(values.map((v) => [v, digest(v)])),
    );
    es.actual = es.models.all;
    s.actual = es.models.lastNonempty;
    const result = compare(es, s);
    assert.deepEqual([result.supportsLast, result.refutesLast], [0, 0]);
  }
});

test('parity separates the wide panel, API order, timed requests and other multivalued fields', () => {
  const [es, s] = pair();
  s.actual = es.models.all;
  s.other.birthPostal.rows[0][1] = 2;
  s.other.deathCity.hash = digest(99);
  es.other.birthHistory.multiple = 0;
  es.other.deathHistory.rows = null;
  const f = compare(es, s);
  assert.equal(f.matchesEs, 1);
  f.records = 27005;
  const terms = Object.fromEntries(
    [
      'birthCity',
      'birthDepartment',
      'sex',
      'deathAge',
      'firstName',
      'lastName',
    ].map((k) => [
      k,
      {
        ordered: true,
        buckets: 1,
        sameOrder: true,
        missing: 0,
        extra: 0,
        changed: 0,
      },
    ]),
  );
  const second = {
    terms,
    U: { unitary: { differences: {} } },
    M: { unitary: { differences: {} } },
  };
  const result = () => parity(f, { terms }, second);
  assert.equal(result().F16, 'MATCH');
  assert.equal(result().multivalued.birthPostal, 'DIFFER');
  assert.equal(result().multivalued.deathCity, 'INCONCLUSIVE');
  assert.equal(result().multivalued.birthHistory, 'NO_MULTI');
  assert.equal(result().multivalued.deathHistory, 'INCONCLUSIVE');
  assert.equal(result().multivalued.deathPostal, 'MATCH');
  second.M.unitary.differences['F16-birthCity-counts'] = 1;
  assert.equal(result().F16, 'DIFFER');
  second.M.unitary.differences = {};
  terms.firstName.sameOrder = false;
  assert.equal(result().F16, 'DIFFER');
  terms.firstName.sameOrder = true;
  f.esVsSurch.mismatches = 1;
  assert.equal(result().F16, 'DIFFER');
  f.sourceCityChanged = 1;
  assert.equal(result().F16, 'INCONCLUSIVE');
});
