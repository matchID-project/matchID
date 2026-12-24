import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './link-client.mjs';
const rows = Array.from({ length: 1100 }, (_, i) => ({
    ordinal: i + 1,
    candidates: [],
  })),
  wire = Array.from({ length: 22 }, (_, batch) => ({
    batch,
    start: batch,
    end: batch + 1,
    items: 50,
    failed: 0,
    attempt: 1,
  }));
test('issuer', () => {
  const payload = JSON.parse(
    Buffer.from(m.issue(Buffer.alloc(32), 1).split('.')[1], 'base64url'),
  );
  assert.deepEqual(payload.scopes, ['user']);
  assert.equal(payload.exp, 301);
});
test('one upload and complete download', async () => {
  let calls = 0,
    id = 'a'.repeat(64);
  const opts = {
    rows,
    base: 'http://127.0.0.1:1/deces/api/v1',
    expected: rows,
    wire: () => wire,
    score: (x) => x,
    sleep: async () => {},
    send: async () =>
      Response.json(
        [{ id, msg: 'started' }, { id, status: 'active' }, rows][calls++],
      ),
  };
  assert.equal((await m.link(opts)).valid, 1100);
  assert.equal(calls, 3);
  await assert.rejects(
    m.link({ ...opts, send: async () => new Response(null, { status: 429 }) }),
  );
});
for (const change of [
  { items: 49 },
  { attempt: 2 },
  { failed: 1 },
  { start: 0 },
])
  test('batch ' + JSON.stringify(change), () =>
    assert.throws(() =>
      m.batches([...wire.slice(0, 21), { ...wire[21], ...change }]),
    ),
  );
