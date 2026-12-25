import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './reaper.mjs';
import { digest } from './reframe.mjs';
const scope = { run: digest(1), zone: 'fr-par-2', project: 'test', expiry: 99 };
const arm = await m.arm(
  { install: () => digest(2), active: () => true, independent: () => true },
  scope,
);
const resource = { ...scope, kind: 'volume', id: 'late', temporary: true };
test('late orphan and unrelated resource', async () => {
  let round = 0,
    deleted = [];
  const p = {
    freeze() {},
    inventory: () => ({
      complete: true,
      pending: round === 0 ? 1 : 0,
      resources: [
        { ...resource, run: 'other' },
        ...(++round === 2 ? [resource] : []),
      ],
    }),
    remove: (x) => deleted.push(x.id),
    pause() {},
    independent: () => ({
      complete: true,
      pending: 0,
      at: 99,
      volume: 0,
      server: 0,
      rule: 0,
      ip: 0,
    }),
  };
  const r = new m.Reaper(p, arm, { ...scope, arm: arm.id });
  await m.detached(r, { until: async () => {} });
  await r.cleanup();
  assert.deepEqual(deleted, ['late']);
  p.independent = () => ({});
  await assert.rejects(r.cleanup());
});
test('unarmed', () => assert.throws(() => m.validateArm({}, scope)));

test('invalid scope never installs and scope zone must match', async () => {
  let called = false;
  await assert.rejects(
    m.arm(
      {
        install() {
          called = true;
        },
      },
      { ...scope, zone: 'other' },
    ),
  );
  assert.equal(called, false);
  assert.throws(() =>
    m.validateArm(arm, { ...scope, arm: arm.id, zone: 'other' }),
  );
});
test('release order, concurrent expiry and same-run anomaly', async () => {
  let list = [],
    deleted = [],
    freeze = 0;
  const p = {
    record: (x) => list.push(x),
    remove: (x) => {
      deleted.push(x.id);
      list = list.filter((y) => x !== y);
    },
    inventory: () => ({ complete: true, resources: list, pending: 0 }),
    freeze() {
      freeze++;
    },
    pause() {},
  };
  const r = new m.Reaper(p, arm, { ...scope, arm: arm.id });
  for (const kind of ['volume', 'server'])
    await r.register({ ...resource, slot: 'S-A', kind, id: kind });
  await r.release('S-A');
  assert.deepEqual(deleted, ['server', 'volume']);
  assert.equal(r.ids.size, 0);
  list = [resource, { ...resource, id: 'foreign', temporary: false }];
  const results = await Promise.allSettled([r.cleanup(), r.cleanup()]);
  assert.equal(freeze, 1);
  assert.deepEqual(deleted, ['server', 'volume', 'late']);
  assert.deepEqual(results[0].reason.survivors, ['foreign']);
  await assert.rejects(r.register(resource));
});
