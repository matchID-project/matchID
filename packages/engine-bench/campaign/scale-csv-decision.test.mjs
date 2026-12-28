import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCsvDecisions, inspectCsvRows } from './scale-csv-decision.mjs';

test('CSV diagnostics report membership, threshold margins and tie decisions by ordinal', () => {
  const hit = (id, beforePenalty, afterPenalty = beforePenalty) => ({
    _id: id, _score: 12, _source: { UID: id, beforePenalty, afterPenalty },
  });
  const rows = Array.from({ length: 1100 }, () => [null]);
  const inputs = rows.map((_, i) => ({ ordinal: i + 1, lastName: 'invented-input' }));
  const fields = ['lastName', 'firstName', 'birthDate', 'deathDate', 'birthDepartment', 'birthCity', 'sex'];
  const mapping = Object.fromEntries(fields.map((field) => [field, field]));
  const score = (input, hits, trace) => {
    assert.equal(input.lastName, 'invented-input');
    return hits.flatMap(({ _id, _source }) => {
      const { beforePenalty, afterPenalty } = _source;
      trace('beforePenalty', { id: _id, score: beforePenalty }, 0.3);
      if (beforePenalty < 0.3) return [];
      trace('afterPenalty', { id: _id, score: afterPenalty }, 0.3);
      return afterPenalty < 0.3 ? [] : [{ id: _id, score: afterPenalty }];
    }).slice(0, 3);
  };
  const inspect = (firstRows, hits) => {
    const replies = rows.map((_, i) => ({ hits: hits[i] ?? [] }));
    const batches = Array.from({ length: 22 }, (_, i) => ({
      request: [],
      replies: replies.slice(i * 50, i * 50 + 50),
    }));
    return inspectCsvRows(batches, { inputs, mapping, rows: [...firstRows, ...rows.slice(firstRows.length)] }, score);
  };
  const a = 'invented-id-a', b = 'invented-id-b', c = 'invented-id-c';
  const es = inspect([[null], [[a, 0.6], [b, 0.6]], [[a, 0.8]]],
    [[hit(a, 0.29)], [hit(a, 0.6), hit(b, 0.6)], [hit(a, 0.8)]]);
  const surch = inspect([[[a, 0.31]], [[b, 0.6], [a, 0.6]], [[c, 0.8]]],
    [[hit(a, 0.5, 0.31)], [hit(b, 0.6), hit(a, 0.6)], [hit(c, 0.8)]]);
  const receipt = compareCsvDecisions(es, surch);
  assert.equal(receipt.compared, 1100);
  assert.equal(receipt.sameRequests, true);
  assert.equal(receipt.unreproduced, 0);
  const [threshold, tie, members] = receipt.rows;
  assert.deepEqual(threshold, {
    ordinal: 1, changed: ['match', 'members'], searchChanged: [], selected: { es: 0, surch: 1 },
    candidates: { es: 1, surch: 1, shared: 1, sameMembers: true, sameSharedOrder: true, sharedEngineScoresChanged: 0 },
    decision: ['backend threshold'], gapHundredths: { es: -1, surch: 1 },
  });
  assert.deepEqual(tie.changed, ['order']);
  assert.deepEqual(tie.decision, ['backend score tie']);
  assert.equal(tie.candidates.sameSharedOrder, false);
  assert.deepEqual(members.decision, ['candidate membership']);
  assert.equal(members.candidates.sameMembers, false);
  assert.doesNotMatch(JSON.stringify(receipt), /invented|[0-9a-f]{64}|0\.31|0\.29/);
});

test('a selected UID missing from an empty or unrelated peer reply is a membership difference', () => {
  const row = (selected, candidates) => ({ selected, candidates, reproduced: true });
  const rejected = { batchHash: 'fixture', rows: [
    row([], []), row([], [['unrelated', { beforePenalty: 0.2, eligible: false }]]),
  ] };
  const matched = { batchHash: 'fixture', rows: Array.from({ length: 2 }, () =>
    row([['selected', 0.6]], [['selected', { beforePenalty: 0.6, afterPenalty: 0.6, eligible: true }]])),
  };
  for (const [es, surch] of [[rejected, matched], [matched, rejected]]) {
    assert.deepEqual(compareCsvDecisions(es, surch).rows.map(({ decision }) => decision),
      [['candidate membership'], ['candidate membership']]);
  }
});

test('equal scores after penalties do not make a pre-penalty rank change a tie', () => {
  const row = (first, second) => ({
    selected: [[first, 0.5], [second, 0.5]],
    candidates: [
      [first, { beforePenalty: 0.8, afterPenalty: 0.5, eligible: true }],
      [second, { beforePenalty: 0.7, afterPenalty: 0.5, eligible: true }],
    ],
    reproduced: true,
  });
  const es = { rows: [row('first', 'second')] };
  const surch = { rows: [row('second', 'first')] };
  assert.deepEqual(compareCsvDecisions(es, surch).rows[0].decision, ['backend score order']);
});

test('CSV diagnostic with a mismatched scoring replay makes the row gap unavailable', () => {
  const base = { batchHash: 'fixture', rows: [{ selected: [], candidates: [], reproduced: false, gap: -1 }] };
  const peer = {
    batchHash: 'fixture', rows: [{ selected: [['fixture-id', 0.31]], candidates: [],
      reproduced: true, gap: 1 }],
  };
  const result = compareCsvDecisions(base, peer);
  assert.equal(result.unreproduced, 1);
  assert.deepEqual(result.rows[0].decision, ['backend replay disagreed']);
  assert.deepEqual(result.rows[0].gapHundredths, { es: null, surch: 1 });
});

test('CSV replay keeps optional fields, missing dates, short replies and repeated candidates', () => {
  const uid = 'invented-candidate';
  const input = { lastName: 'Invented', birthDate: '', ordinal: '1' };
  const mapping = { lastName: 'lastName', birthDate: 'birthDate' };
  const hit = (score, source) => ({ _id: uid, _score: score, _source: source });
  const replies = [
    { total: { value: 49 }, hits: [hit(7, { UID: uid, COMMUNE_DECES: ['Invented City'] }),
      hit(8, { UID: uid, DATE_NAISSANCE: null })] },
    { total: { value: 1 }, hits: [hit(null, {})] },
    { total: { value: 20 }, hits: [] },
  ];
  const output = {
    mapping,
    inputs: Array.from({ length: 1100 }, (_, i) => ({ ...input, ordinal: String(i + 1) })),
    rows: [[[uid, 0.6], null, [uid, 0.5]], [null], ...Array.from({ length: 1098 }, () => [null])],
  };
  const batches = Array.from({ length: 22 }, (_, batch) => ({
    request: [],
    replies: Array.from({ length: 50 }, (_, row) => replies[batch * 50 + row] ?? { hits: [] }),
  }));
  const inspect = () => inspectCsvRows(batches, output, (source, hits, trace) => {
    assert.equal(source.birthDate, '');
    if (!hits.length || hits[0]._score === null) return [];
    assert.deepEqual(hits[0]._source.COMMUNE_DECES, ['Invented City']);
    assert.equal(hits[0]._source.DATE_NAISSANCE, undefined);
    assert.equal(hits[1]._source.DATE_NAISSANCE, null);
    trace('beforePenalty', { id: uid, score: 0.6 }, 0.3, 0);
    trace('beforePenalty', { id: uid, score: 0.5 }, 0.3, 1);
    trace('afterPenalty', { id: uid, score: 0.6 }, 0.3, 0);
    trace('afterPenalty', { id: uid, score: 0.5 }, 0.3, 1);
    return [{ id: uid, score: 0.6 }, { id: uid, score: 0.5 }];
  });
  const es = inspect();
  assert.equal(es.rows[0].reproduced, true);
  assert.equal(es.rows[0].candidates.length, 2);
  assert.equal(es.rows[1].reproduced, true);
  assert.equal(es.rows[2].reproduced, true);

  replies[0].hits[0]._score = 8;
  const surch = inspect();
  assert.deepEqual(compareCsvDecisions(es, surch).rows[0].engineScoreDeltas, [1]);
  assert.deepEqual(compareCsvDecisions(es, surch).rows[0].changed, []);

  batches[0].replies[3] = { hits: 'secret-unusable-reply' };
  const partial = inspect();
  assert.equal(partial.rows[3].issue.ordinal, 4);
  assert.match(partial.rows[3].issue.at, /^scale-csv-decision\.mjs:\d+$/);
  assert.doesNotMatch(JSON.stringify(partial.rows[3].issue), /secret/);
  assert.equal(partial.rows.filter((row) => row.reproduced).length, 1099);
});

test('CSV scoring follows the archived gates for nonfinite intermediate scores and engine-score fallback', () => {
  const uid = 'invented-candidate';
  const hit = (_score, date) => ({ _id: uid, _score, _source: { UID: uid, DATE_NAISSANCE: date } });
  const rows = Array.from({ length: 1100 }, (_, i) => i === 1 ? [[uid, 0.5]] : [null]);
  const inputs = rows.map((_, i) => ({ ordinal: i + 1, inventedDateHeader: '19001231' }));
  const mapping = { inventedDateHeader: 'birthDate' };
  const inspect = (rawScore) => {
    const batches = Array.from({ length: 22 }, (_, b) => ({
      request: [],
      replies: Array.from({ length: 50 }, (_, i) => ({
        hits: b === 0 && i < 2 ? [hit(i ? rawScore : 5, i ? 19001231 : undefined)] : [],
      })),
    }));
    const output = { inputs, mapping, rows: rawScore ? rows : rows.map(() => [null]) };
    return inspectCsvRows(batches, output, (input, [item], trace) => {
      assert.equal(input.birthDate, '19001231');
      if (!item._score) return [];
      const date = item._source.DATE_NAISSANCE;
      if (typeof date === 'number') trace('fallback', { id: uid, score: item._score }, 0.3, 0);
      const score = typeof date === 'number' ? item._score * 0.005 : NaN;
      trace('beforePenalty', { id: uid, score }, 0.3, 0);
      if (!(score >= 0.3)) return [];
      trace('afterPenalty', { id: uid, score }, 0.3, 0);
      return [{ id: uid, score }];
    });
  };
  const result = compareCsvDecisions(inspect(0), inspect(100));
  assert.equal(result.unreproduced, 0);
  assert.deepEqual(result.matched, { es: 0, surch: 1 });
  assert.equal(result.rows[0].ordinal, 2);
  assert.deepEqual(result.rows[0].engineScoreDeltas, [100]);
  assert.deepEqual(result.rows[0].decision, ['backend engine score fallback', 'engine score gate']);
});

test('CSV replay distinguishes a nonfinite backend score from a threshold miss', () => {
  const uid = 'invented-candidate';
  const batches = Array.from({ length: 22 }, (_, batch) => ({ request: [],
    replies: Array.from({ length: 50 }, (_, row) => ({ hits: batch === 0 && row === 0 ?
      [{ _id: uid, _score: 5, _source: { UID: uid } }] : [] })),
  }));
  const inspect = (score) => inspectCsvRows(batches, {
    inputs: Array.from({ length: 1100 }, (_, i) => ({ ordinal: i + 1 })), mapping: {},
    rows: Array.from({ length: 1100 }, (_, i) => i === 0 && Number.isFinite(score) ? [[uid, score]] : [null]),
  }, (_input, _hits, trace) => {
    trace('beforePenalty', { score }, 0.3, 0);
    if (!Number.isFinite(score)) return [];
    trace('afterPenalty', { score }, 0.3, 0);
    return [{ id: uid, score }];
  });
  assert.deepEqual(compareCsvDecisions(inspect(NaN), inspect(0.5)).rows[0].decision, ['nonfinite backend score']);
});
