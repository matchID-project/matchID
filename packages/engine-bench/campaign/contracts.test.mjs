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
