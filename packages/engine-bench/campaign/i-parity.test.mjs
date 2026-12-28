import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { comparePosition, extractHits, familyForIndex, isTieEquivalent, isTieEquivalentV1, queryPagination, summarizeComparisons } from './i-parity.mjs';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'i-parity.mjs');
const hScript = join(here, 'h-legs.mjs');

function rec(total, relation, hits, shards = { total: 1, successful: 1, skipped: 0, failed: 0 }) {
  return {
    total: { value: total, relation },
    shards,
    hits: hits.map(([id, score]) => ({ id, score })),
  };
}

test('comparator classifies all six fixtures and applies tie_equivalent and score_max_rel_diff accurately', () => {
  // 1. equal
  const eq = comparePosition(
    rec(2, 'eq', [['a', 10], ['b', 5]]),
    rec(2, 'eq', [['a', 10], ['b', 5]]),
    { index: 0, family: 'g', from: 0, size: 10 },
  );
  assert.equal(eq.class, 'equal');
  assert.equal(eq.tie_equivalent, true);
  assert.equal(eq.tie_equivalent_v1, true);
  assert.equal(eq.boundary, undefined);
  assert.equal(eq.score_max_rel_diff, 0);
  assert.equal(eq.page_size_es, 2);
  assert.equal(eq.page_size_surch, 2);
  assert.deepEqual(eq.shards_es, { total: 1, successful: 1, skipped: 0, failed: 0 });

  // 2. total diff (value or relation differs)
  const tdVal = comparePosition(
    rec(10000, 'gte', [['a', 10], ['b', 5]]),
    rec(12345, 'eq', [['a', 10], ['b', 5]]),
    { index: 1, family: 'nested-msm', from: 0, size: 10 },
  );
  assert.equal(tdVal.class, 'total_diff');
  assert.equal(tdVal.tie_equivalent, true);
  assert.equal(tdVal.total_es, 10000);
  assert.equal(tdVal.total_surch, 12345);
  assert.equal(tdVal.relation_es, 'gte');
  assert.equal(tdVal.relation_surch, 'eq');

  const tdRel = comparePosition(
    rec(10000, 'gte', [['a', 10]]),
    rec(10000, 'eq', [['a', 10]]),
    { index: 2, family: 'fuzzy', from: 0, size: 10 },
  );
  assert.equal(tdRel.class, 'total_diff');
  assert.equal(tdRel.tie_equivalent, true);

  // 3. tie reorder (same ID set, different order, all reordered hits have equal _score on both sides)
  const tie = comparePosition(
    rec(3, 'eq', [['a', 10], ['b', 10], ['c', 5]]),
    rec(3, 'eq', [['b', 10], ['a', 10], ['c', 5]]),
    { index: 3, family: 'g', from: 0, size: 10 },
  );
  assert.equal(tie.class, 'order_tie');
  assert.equal(tie.tie_equivalent, true);
  assert.equal(tie.score_max_rel_diff, 0);

  // 4. tie reorder at the size boundary (different ID set in the last group cut by size, same size and score)
  const boundaryCut = comparePosition(
    rec(5, 'eq', [['a', 10], ['b', 5], ['c', 5]]),
    rec(5, 'eq', [['a', 10], ['b', 5], ['d', 5]]),
    { index: 4, family: 'nested-msm', from: 0, size: 3 },
  );
  assert.equal(boundaryCut.class, 'set_diff');
  assert.equal(boundaryCut.tie_equivalent, true);
  assert.equal(boundaryCut.score_max_rel_diff, 0);

  // Not cut by size (all 3 total hits fit on page of size 3) -> NOT tie_equivalent!
  const notCut = comparePosition(
    rec(3, 'eq', [['a', 10], ['b', 5], ['c', 5]]),
    rec(3, 'eq', [['a', 10], ['b', 5], ['d', 5]]),
    { index: 5, family: 'nested-msm', from: 0, size: 3 },
  );
  assert.equal(notCut.class, 'set_diff');
  assert.equal(notCut.tie_equivalent, false);

  // Different ID in non-last group even when cut by size -> NOT tie_equivalent!
  assert.equal(isTieEquivalent(
    rec(5, 'eq', [['a', 10], ['b', 10], ['c', 5]]),
    rec(5, 'eq', [['a', 10], ['x', 10], ['c', 5]]),
    { from: 0, size: 3 },
  ), false);

  // 5. score diff reorder (same ID set, different order, some _score differ)
  const scoreDiff = comparePosition(
    rec(2, 'eq', [['a', 10], ['b', 8]]),
    rec(2, 'eq', [['b', 9], ['a', 8]]),
    { index: 6, family: 'fuzzy', from: 0, size: 10 },
  );
  assert.equal(scoreDiff.class, 'order_score');
  assert.equal(scoreDiff.tie_equivalent, false);
  assert.ok(Math.abs(scoreDiff.score_max_rel_diff - 0.2) < 1e-12);

  // Swapped order with distinct scores per hit -> order_score, not order_tie
  const invertedScores = comparePosition(
    rec(2, 'eq', [['a', 10], ['b', 5]]),
    rec(2, 'eq', [['b', 5], ['a', 10]]),
    { index: 7, family: 'g', from: 0, size: 10 },
  );
  assert.equal(invertedScores.class, 'order_score');
  assert.equal(invertedScores.tie_equivalent, false);

  // 6. set diff (different ID set on the page with score difference)
  const setDiff = comparePosition(
    rec(4, 'eq', [['a', 10], ['b', 5]]),
    rec(4, 'eq', [['a', 9], ['c', 4]]),
    { index: 8, family: 'g', from: 0, size: 10 },
  );
  assert.equal(setDiff.class, 'set_diff');
  assert.equal(setDiff.tie_equivalent, false);
  assert.ok(Math.abs(setDiff.score_max_rel_diff - 0.1) < 1e-12);

  // Near-zero ES score clamping uses max(|es|, 1e-9)
  const tinyScore = comparePosition(
    rec(1, 'eq', [['a', 0]]),
    rec(1, 'eq', [['a', 1e-9]]),
    { index: 9, family: 'g', from: 0, size: 10 },
  );
  // Strict score semantics: any score gap on the same ids and order is score_diff (was equal), even at 1e-9.
  assert.equal(tinyScore.class, 'score_diff');
  assert.equal(tinyScore.score_max_rel_diff, 1);

  // 7. Run J from-boundary fixture (from > 0: first group cut by `from` on a non-size-cut end page, e.g. index 9)
  const fromBoundary = comparePosition(
    rec(188, 'eq', [['a', 8], ['b', 8], ['c', 5]]),
    rec(188, 'eq', [['a', 8], ['x', 8], ['c', 5]]),
    { index: 10, family: 'g', from: 100, size: 100 },
  );
  assert.equal(fromBoundary.class, 'set_diff');
  assert.equal(fromBoundary.tie_equivalent, true);
  assert.equal(fromBoundary.tie_equivalent_v1, false);
  assert.deepEqual(fromBoundary.boundary, {
    from: 100,
    size: 100,
    es: { first_score: 8, last_score: 5, group_sizes: [2, 1] },
    surch: { first_score: 8, last_score: 5, group_sizes: [2, 1] },
  });

  // 8. Negative fixture on from > 0 page: non-first group differs (middle or un-cut last group) -> NOT tie_equivalent
  const fromNonFirst = comparePosition(
    rec(188, 'eq', [['a', 8], ['b', 5], ['c', 5]]),
    rec(188, 'eq', [['a', 8], ['b', 5], ['d', 5]]),
    { index: 11, family: 'g', from: 100, size: 100 },
  );
  assert.equal(fromNonFirst.class, 'set_diff');
  assert.equal(fromNonFirst.tie_equivalent, false);
  assert.equal(fromNonFirst.tie_equivalent_v1, false);

  // Negative fixture: middle group differs on a from > 0 page even when both first and last groups are cut
  assert.equal(isTieEquivalent(
    rec(500, 'eq', [['a', 10], ['b', 7], ['c', 5]]),
    rec(500, 'eq', [['x', 10], ['y', 7], ['z', 5]]),
    { from: 100, size: 3 },
  ), false);
  // First + last group cut tolerated when middle group matches
  assert.equal(isTieEquivalent(
    rec(500, 'eq', [['a', 10], ['b', 7], ['c', 5]]),
    rec(500, 'eq', [['x', 10], ['b', 7], ['z', 5]]),
    { from: 100, size: 3 },
  ), true);
  assert.equal(isTieEquivalentV1(
    rec(500, 'eq', [['a', 10], ['b', 7], ['c', 5]]),
    rec(500, 'eq', [['x', 10], ['b', 7], ['z', 5]]),
    { from: 100, size: 3 },
  ), false);
});

test('summarizeComparisons aggregates counts, tie_equivalent_parity, index lists and engine metadata', () => {
  const metas = [
    { index: 0, family: familyForIndex(0), ...queryPagination({ size: 10 }) },
    { index: 1, family: familyForIndex(1), ...queryPagination({ size: 10 }) },
    { index: 88, family: familyForIndex(88), ...queryPagination({ size: 10 }) },
    { index: 89, family: familyForIndex(89), ...queryPagination({ size: 2 }) },
    { index: 90, family: familyForIndex(90), ...queryPagination({ from: 100, size: 100 }) },
    { index: 288, family: familyForIndex(288), ...queryPagination({ size: 10 }) },
    { index: 289, family: familyForIndex(289), ...queryPagination({ size: 10 }) },
    { index: 290, family: familyForIndex(290), ...queryPagination({ size: 10 }) },
  ];
  const esRecords = [
    rec(1, 'eq', [['a', 5]]),
    rec(10000, 'gte', [['a', 5]]),
    rec(2, 'eq', [['a', 5], ['b', 5]]),
    rec(5, 'eq', [['a', 5], ['b', 5]]),
    rec(188, 'eq', [['a', 8], ['b', 5]]),
    rec(2, 'eq', [['a', 10], ['b', 8]]),
    rec(3, 'eq', [['a', 10], ['b', 5]]),
    rec(3, 'eq', [['a', 10], ['b', 5]]),
  ];
  const surchRecords = [
    rec(1, 'eq', [['a', 5]]),
    rec(10500, 'eq', [['a', 5]]),
    rec(2, 'eq', [['b', 5], ['a', 5]]),
    rec(5, 'eq', [['a', 5], ['c', 5]]),
    rec(188, 'eq', [['x', 8], ['b', 5]]),
    rec(2, 'eq', [['b', 9], ['a', 8]]),
    rec(3, 'eq', [['a', 9], ['c', 4]]),
    rec(3, 'eq', [['a', 10], ['c', 5]]),
  ];
  const summary = summarizeComparisons({
    esRecords,
    surchRecords,
    metas,
    esMeta: { version: '8.6.1', number_of_shards: 1, doc_count: 28917511, cache: { valid: true } },
    surchMeta: { version: '0.1.0', doc_count: 28917511, cache: { valid: true } },
    manifest: {
      es: { image: 'es-ref', digest: 'sha256:es' },
      surch: { image: 'surch-ref', pinnedDigest: 'sha256:surch', revisionLabel: '5e240ce' },
    },
  });
  assert.deepEqual(summary.counts, {
    equal: 1,
    total_diff: 1,
    order_tie: 1,
    order_score: 1,
    score_diff: 0,
    set_diff: 4,
    incomplete: 0,
  });
  // equal (0) + order_tie (88) + size-cut (89) + from-cut (90) = 4 under extended rule, 3 under v1.
  // total_diff (1) is tie_equivalent at page level (+1) but excluded from tie_equivalent_parity.
  assert.equal(summary.tie_equivalent_page_count, 5);
  assert.equal(summary.tie_equivalent_parity, 4);
  assert.equal(summary.tie_equivalent_v1_page_count, 4);
  assert.equal(summary.tie_equivalent_v1_parity, 3);
  assert.equal(summary.by_family['nested-msm'].tie_equivalent_parity, 3);
  assert.equal(summary.by_family['nested-msm'].tie_equivalent_v1_parity, 2);
  assert.deepEqual(summary.total_diff_indices, [1]);
  assert.deepEqual(summary.order_tie_indices, [88]);
  assert.deepEqual(summary.order_score_indices, [288]);
  assert.deepEqual(summary.set_diff_indices, [89, 90, 289, 290]);
  assert.deepEqual(summary.order_score_nonzero_score_indices, [288]);
  assert.deepEqual(summary.set_diff_nonzero_score_indices, [289]);
  assert.deepEqual(summary.order_score_or_set_diff_nonzero_score_indices, [288, 289]);
  assert.equal(summary.engines.es.number_of_shards, 1);
  assert.equal(summary.engines.surch.doc_count, 28917511);
  assert.equal(summary.engines.surch.digest, 'sha256:surch');
});

test('same ids in the same order with diverging scores are score_diff, never equal', () => {
  const row = comparePosition(
    rec(2, 'eq', [['a', 10], ['b', 5]]),
    rec(2, 'eq', [['a', 10], ['b', 9]]),
    { index: 0, family: 'g', from: 0, size: 10 },
  );
  assert.equal(row.class, 'score_diff');
  assert.equal(row.tie_equivalent, false);
  assert.equal(row.tie_equivalent_v1, false);
  // |5 - 9| / |5|: the gap is relative to the ES score of the same hit.
  assert.ok(Math.abs(row.score_max_rel_diff - 0.8) < 1e-12);
  assert.equal(row.boundary.surch.last_score, 9);
});

test('summarizeComparisons lists score_diff positions as diverging', () => {
  const metas = [0, 1, 88, 288].map((index) => ({ index, family: familyForIndex(index), from: 0, size: 10 }));
  const summary = summarizeComparisons({
    metas,
    esRecords: [
      rec(2, 'eq', [['a', 10], ['b', 5]]),
      rec(2, 'eq', [['a', 10], ['b', 5]]),
      rec(1, 'eq', [['a', null]]),
      rec(1, 'eq', [['a', null]]),
    ],
    surchRecords: [
      rec(2, 'eq', [['a', 10], ['b', 5]]),
      rec(2, 'eq', [['a', 10], ['b', 9]]),
      rec(1, 'eq', [['a', null]]),
      rec(1, 'eq', [['a', 0]]),
    ],
  });
  assert.deepEqual(summary.diverging_indices, [1, 288]);
  assert.deepEqual(summary.score_diff_indices, [1, 288]);
  // Missing vs zero score differs strictly, but its relative gap is 0.
  assert.deepEqual(summary.score_diff_nonzero_score_indices, [1]);
  assert.equal(summary.counts.equal, 2);
  assert.equal(summary.counts.score_diff, 2);
  assert.equal(summary.by_family.g.score_diff, 1);
  assert.equal(summary.by_family.fuzzy.score_diff, 1);
  assert.equal(summary.tie_equivalent_parity, 2);
  // The order_score/set_diff lists keep their meaning.
  assert.deepEqual(summary.order_score_indices, []);
  assert.deepEqual(summary.order_score_or_set_diff_nonzero_score_indices, []);
});

test('Run I measure and summary enforce cache discipline, HMAC IDs, and emit zero bodies or IDs', async (t) => {
  const dir = mkdtempSync(join(here, '.i-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const g = join(dir, 'g.ndjson');
  const extra = join(dir, 'extra.ndjson');
  const paritySource = join(dir, 'parity-source.ndjson');
  const fuzzySource = join(dir, 'fuzzy-source.ndjson');
  const manifestPath = join(dir, 'manifest.json');
  const ndjson = (path, rows) => writeFileSync(path, rows.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });

  const msm = { bool: { minimum_should_match: 2, should: [{ bool: { should: [{ match_all: {} }] } }] } };
  ndjson(g, Array.from({ length: 88 }, (_, i) => ({
    kind: i < 62 ? 'median' : 'slow', share: 1, i, body: { query: { term: { NOM: `SECRET_Q_${i}` } }, size: i === 4 ? 3 : 10 },
  })));
  ndjson(paritySource, Array.from({ length: 200 }, (_, i) => ({
    body: { query: msm, size: 10, _marker: `SECRET_M_${i}` },
  })));
  ndjson(fuzzySource, Array.from({ length: 4 }, (_, i) => ({
    kind: 'low-selectivity-fuzzy', es_total: 100_000, body: { query: { fuzzy: { NOM: `SECRET_F_${i}` } }, size: 10 },
  })));
  await exec(process.execPath, [hScript, 'select', paritySource, fuzzySource, extra]);
  await exec(process.execPath, [hScript, 'key', dir]);
  writeFileSync(manifestPath, JSON.stringify({
    es: { image: 'es:8.6.1', digest: 'sha256:es123' },
    surch: { image: 'surch:5e240ce', pinnedDigest: 'sha256:surch456', revisionLabel: '5e240ce' },
  }));

  let esCacheEnabled = false;
  let esHitBump = false;
  for (const engine of ['es', 'surch']) {
    const bad = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/') {
        return res.end(JSON.stringify({ version: { number: engine === 'es' ? '8.6.1' : '0.5.0' } }));
      }
      if (url.pathname === '/deces/_count') {
        return res.end(JSON.stringify({ count: 28917511 }));
      }
      if (url.pathname === '/deces/_settings') {
        return res.end(JSON.stringify({
          deces: { settings: { 'index.queries.cache.enabled': String(esCacheEnabled), 'index.number_of_shards': '1' } },
        }));
      }
      if (url.pathname === '/deces/_stats/query_cache,request_cache') {
        return res.end(JSON.stringify({
          indices: { deces: { total: { query_cache: { hit_count: 0 }, request_cache: { hit_count: esHitBump ? 1 : 0 } } } },
        }));
      }
      if (url.pathname === '/_prometheus_metrics') {
        return res.end('surch_search_cache_hit_total 0\n');
      }
      if (req.method !== 'POST' || url.pathname !== '/deces/_search' || url.search !== '?request_cache=false') {
        bad.push(req.url);
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const q = body.query?.term?.NOM;
      let resp;
      if (q === 'SECRET_Q_1') {
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: engine === 'es' ? 10000 : 12000, relation: engine === 'es' ? 'gte' : 'eq' }, hits: [{ _id: 'SECRET_ID_1', _score: 5.0 }] } };
      } else if (q === 'SECRET_Q_2') {
        const hits = engine === 'es' ? [{ _id: 'SECRET_ID_A', _score: 4.0 }, { _id: 'SECRET_ID_B', _score: 4.0 }] : [{ _id: 'SECRET_ID_B', _score: 4.0 }, { _id: 'SECRET_ID_A', _score: 4.0 }];
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: 2, relation: 'eq' }, hits } };
      } else if (q === 'SECRET_Q_4') {
        const hits = engine === 'es'
          ? [{ _id: 'SECRET_ID_1', _score: 10 }, { _id: 'SECRET_ID_2', _score: 5 }, { _id: 'SECRET_ID_3', _score: 5 }]
          : [{ _id: 'SECRET_ID_1', _score: 10 }, { _id: 'SECRET_ID_2', _score: 5 }, { _id: 'SECRET_ID_4', _score: 5 }];
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: 5, relation: 'eq' }, hits } };
      } else if (body.query?.fuzzy?.NOM === 'SECRET_F_0') {
        const hits = engine === 'es'
          ? [{ _id: 'SECRET_ID_X', _score: 8.0 }, { _id: 'SECRET_ID_Y', _score: 6.0 }]
          : [{ _id: 'SECRET_ID_Y', _score: 7.0 }, { _id: 'SECRET_ID_X', _score: 6.0 }];
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: 2, relation: 'eq' }, hits } };
      } else if (body.query?.fuzzy?.NOM === 'SECRET_F_1') {
        const hits = engine === 'es'
          ? [{ _id: 'SECRET_ID_X', _score: 8.0 }, { _id: 'SECRET_ID_Y', _score: 6.0 }]
          : [{ _id: 'SECRET_ID_X', _score: 7.5 }, { _id: 'SECRET_ID_Z', _score: 5.0 }];
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: 2, relation: 'eq' }, hits } };
      } else {
        resp = { _shards: { total: 1, successful: 1, skipped: 0, failed: 0 }, hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: 'SECRET_ID_0', _score: 1.0 }] } };
      }
      res.end(JSON.stringify(resp));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = server.address().port;
      if (engine === 'es') {
        esCacheEnabled = true;
        await assert.rejects(exec(process.execPath, [script, 'measure', g, extra, dir, dir, engine, `http://127.0.0.1:${port}`, 'deces', '60000', '2000']));
        assert.equal(JSON.parse(readFileSync(join(dir, 'i-p1-es.json'), 'utf8')).status, 'cache_policy_invalid');
        esCacheEnabled = false;
      }
      await exec(process.execPath, [script, 'measure', g, extra, dir, dir, engine, `http://127.0.0.1:${port}`, 'deces', '60000', '2000']);
      assert.deepEqual(bad, []);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const outJson = join(dir, 'i-parity.json');
  await exec(process.execPath, [script, 'summary', g, extra, dir, dir, outJson, manifestPath]);
  const summary = JSON.parse(readFileSync(outJson, 'utf8'));
  assert.equal(summary.expected, 292);
  assert.equal(summary.compared, 292);
  assert.deepEqual(summary.counts, {
    equal: 287,
    total_diff: 1,
    order_tie: 1,
    order_score: 1,
    score_diff: 0,
    set_diff: 2,
    incomplete: 0,
  });
  assert.equal(summary.tie_equivalent_parity, 289);
  assert.equal(summary.tie_equivalent_v1_parity, 289);
  assert.equal(summary.results.find((r) => r.index === 0).boundary, undefined);
  assert.deepEqual(summary.results.find((r) => r.index === 4).boundary, {
    from: 0,
    size: 3,
    es: { first_score: 10, last_score: 5, group_sizes: [1, 2] },
    surch: { first_score: 10, last_score: 5, group_sizes: [1, 2] },
  });
  assert.deepEqual(summary.total_diff_indices, [1]);
  assert.deepEqual(summary.order_tie_indices, [2]);
  assert.deepEqual(summary.order_score_indices, [288]);
  assert.deepEqual(summary.set_diff_indices, [4, 289]);
  assert.deepEqual(summary.order_score_or_set_diff_nonzero_score_indices, [288, 289]);
  assert.equal(summary.engines.es.number_of_shards, 1);
  assert.equal(summary.engines.es.version, '8.6.1');
  assert.equal(summary.engines.surch.doc_count, 28917511);
  assert.equal(summary.engines.surch.digest, 'sha256:surch456');

  for (const file of ['i-parity.json', 'i-p1-es.json', 'i-p1-surch.json']) {
    const content = readFileSync(join(dir, file), 'utf8');
    assert.ok(!content.includes('SECRET_'));
  }

  // Verify extractHits returns null on failed shards
  assert.equal(extractHits({ _shards: { failed: 1 }, hits: { total: { value: 0, relation: 'eq' }, hits: [] } }), null);
  void esHitBump;
});
