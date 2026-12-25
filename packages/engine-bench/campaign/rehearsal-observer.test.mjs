import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifierClause } from './rehearsal-observer.mjs';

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
