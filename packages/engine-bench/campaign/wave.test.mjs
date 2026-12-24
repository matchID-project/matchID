import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './wave.mjs';
import { P, digest } from './reframe.mjs';
const h = digest(1),
  ref = { run: 'E21', root: h, wall: 690.758, status: 'PASS' },
  snap = {
    run: 'E21',
    root: h,
    generation: h,
    inventory: h,
    count: P.docs,
    shards: 1,
    immutable: true,
  },
  sign = (x) => ({ ...x, id: digest(x) });
test('PASS', () => {
  let p = m.schedule(sign(ref), snap);
  assert.equal(p.expiry, 3600);
  assert.deepEqual(
    p.builders.map((x) => x.slot),
    ['S-A', 'S-B', 'S-C'],
  );
  assert.equal(p.serve.find((w) => w.phase === 'reopen').end, 3000);
});
test('closed failure only', () => {
  const p = m.schedule(
    sign({
      ...ref,
      status: 'FAIL',
      failure: { run: 'E21', reason: 'corrupt', proof: h, reconciled: true },
    }),
  );
  assert.equal(p.expiry, 4620);
  assert.equal(p.builders[1].slot, 'E-new');
  assert.equal(
    p.builders[1].windows.filter((w) => w.phase === 'scale').length,
    0,
  );
  assert.equal(p.serve[2].start, 1530);
});
for (const status of ['OPEN', 'FAIL', 'PASS'])
  test('missing evidence ' + status, () =>
    assert.throws(() => m.schedule(sign({ ...ref, status }))),
  );
