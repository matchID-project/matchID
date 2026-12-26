import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifierClause } from './rehearsal-observer.mjs';
import { receive } from './observer-worker.mjs';
import { driverDiagnosis, httpErrorType } from './phase-diagnosis.mjs';

test('identifier detection follows query fields regardless of bool structure or clause order', () => {
  const match = { match: { UID: 'synthetic' } };
  for (const query of [
    match,
    { bool: { must: [{ bool: { must: [match] } }] } },
    {
      bool: {
        filter: [
          { exists: { field: 'x' } },
          { term: { UID: { value: 'synthetic' } } },
        ],
      },
    },
    { constant_score: { filter: { terms: { 'UID.keyword': ['synthetic'] } } } },
    { ids: { values: ['synthetic'] } },
    { bool: { should: [{ term: { _id: 'synthetic' } }] } },
  ])
    assert.equal(identifierClause(query), true);
  for (const query of [
    undefined,
    { match_all: {} },
    { match: { other: 'UID' } },
    { bool: { filter: [{ term: { other: '_id' } }] } },
  ])
    assert.equal(identifierClause(query), false);
});

test('engine and backend 429 evidence retains only the status and approved error type', () => {
  const engineText = JSON.stringify({
    error: { type: 'es_rejected_execution_exception', reason: 'invented private request' }, status: 429,
  });
  receive({ kind: 'start', sequence: 1, operation: '_search' });
  receive({ kind: 'response', sequence: 1, status: 429 });
  receive({ kind: 'output', sequence: 1, data: Buffer.from(engineText) });
  const response = receive({ kind: 'end', sequence: 1 }, httpErrorType);
  assert.deepEqual(response, {
    kind: 'end', sequence: 1, failed: true, status: 429, errorType: 'es_rejected_execution_exception',
  });
  const engine = driverDiagnosis('scale failure - HTTP 429 engine ' + response.errorType + ' via HTTP 403');
  const backend = driverDiagnosis('scale failure - HTTP 429 backend ' +
    httpErrorType('{"msg":"There is already 4 running or waiting jobs"}', 'backend'));
  assert.equal(engine.httpStatus, backend.httpStatus);
  assert.equal(engine.origin, 'engine');
  assert.equal(engine.apiHttpStatus, 403);
  assert.equal(backend.origin, 'backend');
  assert.equal(backend.errorType, 'backend_job_limit');
  assert.equal(httpErrorType('{"error":{"type":"invented_private_value"}}', 'engine'), 'unclassified');
});

test('a 429 msearch item retains a nested breaker type under HTTP 200', () => {
  const sequence = 2;
  const emit = (event) => receive({ sequence, ...event }, httpErrorType);
  emit({ kind: 'start', operation: '_msearch' });
  emit({ kind: 'input', data: Buffer.from('{}\n{}\n') });
  emit({ kind: 'response', status: 200 });
  emit({ kind: 'output', data: Buffer.from(JSON.stringify({ responses: [{
    status: 429,
    error: { type: 'search_phase_execution_exception', failed_shards: [{
      reason: { type: 'circuit_breaking_exception', reason: 'invented sensitive text' },
    }] },
  }] })) });
  const observed = emit({ kind: 'end' });
  assert.equal(observed.errorType, 'circuit_breaking_exception');
  assert.equal(observed.results[0].status, 429);
  assert.doesNotMatch(JSON.stringify(observed), /invented sensitive text/);
});
