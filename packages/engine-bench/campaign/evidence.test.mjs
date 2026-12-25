import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './evidence.mjs';
for (const k of 'profil.json identite top_ids different_values not_compared_values error url bodySha caseSha sample dsl cursor seed redis jwt'.split(
  ' ',
))
  test('deny ' + k, () => {
    for (const status of ['PASS', 'FAIL', 'PARTIAL', 'READY'])
      assert.throws(() => m.encode([{ status, [k]: 'canary' }]));
  });
test('key disposal after failure', async () => {
  let saved;
  await assert.rejects(
    m.driver(async (x) => {
      saved = x;
      const s = m.encode([{ candidate: x.token('id', 'canary') }]);
      assert.ok(!s.includes('canary'));
      throw Error();
    }),
  );
  assert.throws(() => saved.token('id', 1));
});

import { statSync, rmSync, mkdtempSync } from 'node:fs';
test('token domains, invalid JSON values and disposal', async () => {
  let saved;
  await m.driver((x) => {
    saved = x;
    x.joins.set('a', 2);
    for (const v of [NaN, null, undefined, Infinity])
      assert.throws(() => x.token('id', v));
    assert.throws(() => x.token('', 2));
    assert.notEqual(x.token('id', 2), x.token('rank', 2));
  });
  assert.equal(saved.joins.size, 0);
  assert.throws(() => saved.token('id', 2));
});
test('serialized artifacts and early signals', () => {
  for (const raw of [
    'https://example.invalid',
    'eyJabc.def.ghi',
    'different_values',
    'invalid date',
    'profil.json',
  ])
    assert.throws(() =>
      m.artifact('READY.json', { status: 'READY', extra: raw }),
    );
  assert.throws(() => m.artifact('profil.json', {}));
  assert.throws(() => m.encode([{ ordinal: 1.2 }]));
});
test('exclusive private publication', (t) => {
  const dir = mkdtempSync('./.evidence-'),
    p = dir + '/a.ndjson';
  t.after(() => rmSync(dir, { recursive: true }));
  const rows = [{ status: 'N/A', fault: 'cursor' }];
  m.publish(p, rows);
  assert.equal(statSync(p).mode & 511, 384);
  assert.throws(() => m.publish(p, rows));
  assert.throws(() => m.encode([]));
});
