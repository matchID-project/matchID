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
