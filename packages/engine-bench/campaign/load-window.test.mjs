import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './load-window.mjs';
test('open loop and remapping', async () => {
  let now = 0;
  const io = {
    now: () => now,
    until: (x) => {
      now = x;
    },
    request: (c, id) => {
      if (c.ordinal) assert.equal(id, 'fresh');
      return { ok: true, cursor: 'fresh', start: now, end: now };
    },
    close: (ids) => assert.deepEqual(ids, ['fresh']),
  };
  const rows = await m.interactive(
    io,
    [
      { offset: 0, chain: 0, ordinal: 0 },
      { offset: 500, chain: 0, ordinal: 1, form: 'scroll' },
    ],
    0,
  );
  assert.equal(rows.length, 2);
});
test('genuine overlap', () => {
  for (const end of [1, 2])
    assert.equal(
      m.overlap([{ start: 0, end }], [{ start: 1, end: 3 }]).intersections,
      end - 1,
    );
});
test('no reset with retries', async () => {
  let reset = false;
  await assert.rejects(
    m.barrier({
      drain: () => ({ retries: 1 }),
      reset() {
        reset = true;
      },
    }),
  );
  assert.ok(!reset);
});
test('proof budget', () =>
  assert.rejects(m.proofs({ now: () => 1 }, Array(15), [1], 15)));
