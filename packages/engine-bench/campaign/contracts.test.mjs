import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './contracts.mjs';
import { P } from './reframe.mjs';
for (const f of P.forms) test(f, () => assert.ok(Object.keys(m.api(f)).length));
test('mapping', () => {
  assert.equal(
    m.aggregation(m.api('F6')).birthDate.date_histogram.field,
    'DATE_NAISSANCE_NORM',
  );
  assert.equal(
    m.aggregation(m.api('F16')).birthDepartment.terms.field,
    'DEPARTEMENT_NAISSANCE',
  );
  assert.notDeepEqual(m.api('F18'), m.api('F18', 1));
  assert.ok(!m.eligible('NOM.raw', { type: 'keyword', certified: true }));
  assert.equal([...m.fixture('oracle')].length, 3200);
});
for (const format of ['csv', 'json'])
  for (const n of [0, 1, 2, 999, 1000, 1001, 1500, 2000])
    test(format + n, () => {
      let list = [],
        after;
      for (let i = 0; i < Math.ceil(n / 1000); i++) {
        let after_key = { lastName: String(i), firstName: 'x' };
        list.push({
          size: Math.min(1000, n - i * 1000),
          siblings: i === 0,
          after,
          after_key,
        });
        after = after_key;
      }
      if (n !== 1 || format !== 'json')
        list.push({ size: 0, after, siblings: !n });
      m.pages(list, n, format);
      list.at(-1).after_key = null;
      assert.throws(() => m.pages(list, n, format));
    });

import { backend } from './backend-contract.mjs';
test('every form crosses the pinned builder, positive and empty', () => {
  const none = {
    lastName: 'NoSuchFixture',
    firstName: 'NoSuchFixture',
    birthDate: '18790101',
    deathDate: '18790101',
  };
  for (const f of P.forms)
    for (const person of [{}, none])
      for (let i = 0; i < 6; i++) {
        const body = m.request(f, i, person, backend);
        assert.equal(body.track_total_hits, true, f);
        const input = m.api(f, i, person);
        if (['F6', 'F16', 'F17'].includes(f)) {
          assert.equal(body.size, 0, f);
          assert.deepEqual(body.aggs, m.aggregation(input), f);
        } else {
          assert.ok(!body.aggs, f);
          assert.ok(body.query && body.size > 0, f);
        }
        if (f === 'F7') assert.ok(JSON.stringify(body.sort).includes('DATE_'));
        if (f === 'F18') assert.equal(body.from, (input.page - 1) * 10);
      }
  // The three aggregation bodies are the designed ones, not a self-match.
  assert.deepEqual(m.request('F16', 3, {}, backend).aggs, {
    lastName: { terms: { field: 'NOM.raw', size: 15 } },
  });
  assert.deepEqual(
    m.request('F17', 0, {}, backend, 'interactive', {
      lastName: 'A',
      firstName: 'B',
    }).aggs,
    {
      bucketResults: {
        composite: {
          size: 1000,
          sources: [
            { lastName: { terms: { field: 'NOM.raw' } } },
            { firstName: { terms: { field: 'PRENOM.raw' } } },
          ],
          after: { lastName: 'A', firstName: 'B' },
        },
      },
    },
  );
});
test('aggregation sizes are the designed three', () => {
  for (const aggsSize of [15, 250, 10000, undefined])
    m.aggregation({ aggs: ['sex'], aggsSize });
  for (const aggsSize of [0, -1, 1, 10001, 2 ** 40, 1.5, '250', null])
    assert.throws(() => m.aggregation({ aggs: ['sex'], aggsSize }));
});
test('real builder modes, types and sort restrictions', () => {
  assert.throws(() => m.request('F8', 0, {}, backend, 'block'));
  for (const mode of ['interactive', 'blocked', 'direct'])
    for (const f of ['F1', 'F2', 'F3', 'F4', 'F5'])
      assert.ok(m.request(f, 0, {}, backend, mode).query);
  assert.equal(m.controls.length, 4);
  assert.throws(() => m.mapped({ x: { type: 'text' } }, 'x', 'date'));
  for (const extra of [{ normalizer: 'x' }, { ignore_above: 1 }])
    assert.equal(
      m.eligible('x', { type: 'date', certified: true, ...extra }),
      false,
    );
});
test('cursor is structural and format is explicit', () => {
  assert.throws(() => m.pages([{ size: 0, siblings: true }], 0, 'jsonl'));
  const first = {
    size: 1,
    siblings: true,
    after_key: { firstName: 'A', lastName: 'B' },
  };
  m.pages(
    [
      first,
      { size: 0, siblings: false, after: { lastName: 'B', firstName: 'A' } },
    ],
    1,
    'csv',
  );
  assert.throws(() => m.pages([{ ...first, after_key: undefined }], 1, 'json'));
});
test('diverse fixture and frozen composite oracle', () => {
  const rows = [...m.fixture('oracle')];
  for (const k of ['COMMUNE_NAISSANCE', 'DATE_DECES', 'AGE_DECES'])
    assert.ok(new Set(rows.map((r) => r[k])).size > 5);
  const pages = m.oracle('75');
  assert.ok(Object.isFrozen(pages));
  assert.deepEqual(
    pages.map((p) => p.length),
    [1000, 517, 0],
  );
  assert.deepEqual(m.oracle('none'), [[]]);
  // 'A B' sorts after 'A' as a surname, whatever its first name.
  const row = (NOM, PRENOM) => ({ NOM, PRENOM, DEPARTEMENT_NAISSANCE: '1' });
  assert.deepEqual(
    m
      .oracle('1', [
        row('A B', 'C'),
        row('A', 'Z'),
        row('A!', 'B'),
        row('A', 'B C'),
        row('A', 'Z'),
      ])
      .map((p) => p.map((b) => [b.key.lastName, b.key.firstName, b.doc_count])),
    [
      [
        ['A', 'B C', 1],
        ['A', 'Z', 2],
        ['A B', 'C', 1],
        ['A!', 'B', 1],
      ],
      [],
    ],
  );
});
