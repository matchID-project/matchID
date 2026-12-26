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
