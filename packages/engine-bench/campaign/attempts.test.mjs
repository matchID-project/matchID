import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './attempts.mjs';
import { timedSearchUrl } from './timed-search.mjs';
test('cache overrides', () => {
  for (let engine of ['es', 'surch'])
    assert.equal(
      timedSearchUrl('http://x', 'i', '_msearch', engine, 'reframe'),
      'http://x/i/_msearch',
    );
  assert.equal(
    m.uncached('/_search?scroll=60s'),
    '/_search?scroll=60s&request_cache=false',
  );
  for (const p of [
    '/_msearch?request_cache=false',
    '/_search?request_cache=true',
    '/_search?request_cache=false&request_cache=false',
  ])
    assert.throws(() => m.uncached(p));
});
for (const status of [404, 429, 500])
  test('hidden ' + status, () =>
    assert.throws(() => m.outcome({ responses: [{ status }] }, 'i')),
  );
test('event gap', async () => {
  let n = 0;
  await assert.rejects(
    m.observe(
      { info: () => ({ id: '0', added: n++ }), xread: () => [] },
      'jobs',
      () => {},
      { aborted: true },
    ),
  );
});
test('ambiguous', () =>
  assert.throws(() =>
    m.reconcile([{ key: 1 }, { key: 1 }], [{ sequence: 1 }, { sequence: 2 }]),
  ));
