import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './handoff.mjs';
import { digest } from './reframe.mjs';
const identity = { host: digest(1), run: digest(2), phase: 1, role: 'build' },
  rows = Object.fromEntries(
    ['indexing', 'counts', 'sampler', 'attempts'].map((k) => [
      k,
      [{ count: 1 }, { count: 2 }],
    ]),
  );
test('rollover', () => {
  let x = m.pack(identity, rows, false, 15);
  assert.equal(x.archive.parts.length, 8);
  assert.deepEqual(m.verify(x, { identity, root: x.root }), rows);
  x.archive.parts[0].name = '../bad';
  assert.throws(() => m.verify(x, { identity, root: x.root }));
});
test('missing shape', () => assert.throws(() => m.pack(identity, {})));
test('partial rejects canaries', () =>
  assert.throws(() =>
    m.pack(
      identity,
      { terminal: [{ status: 'PARTIAL', jwt: 'secret' }] },
      true,
    ),
  ));
