import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './reaper.mjs';
import { digest } from './reframe.mjs';
const T0 = 1790000000,
  expiry = T0 + 3600;
const scope = { run: digest(1), zone: 'fr-par-2', project: 'test', expiry };
const service = {
  install: () => digest(2),
  active: () => true,
  independent: () => true,
  elapses: () => expiry,
};
const arm = await m.arm(service, scope);
const now = () => expiry;
const zero = {
  run: scope.run,
  zone: scope.zone,
  project: scope.project,
  complete: true,
  pending: 0,
  at: expiry,
  volume: 0,
  server: 0,
  rule: 0,
  ip: 0,
};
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
    independent: () => zero,
  };
  const r = new m.Reaper(p, arm, { ...scope, arm: arm.id }, now);
  await m.detached(r, { until: async (t) => assert.equal(t, expiry) });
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
test('expiry is an absolute second, never an offset or milliseconds', async () => {
  let installed = 0;
  const counted = { ...service, install: () => ++installed && digest(2) };
  for (const bad of [99, 3600, 4620, expiry * 1000, expiry + 0.5, '1790003600'])
    await assert.rejects(
      m.arm({ ...counted, elapses: () => bad }, { ...scope, expiry: bad }),
      String(bad),
    );
  assert.equal(installed, 0);
  await m.arm(counted, scope);
  const calls = [];
  const timer = (at) =>
    m.systemTimer('/opt/reap', (...args) => calls.push(args) && '', at);
  for (const at of [() => expiry, () => expiry + 1, () => expiry - 86401])
    assert.throws(() => timer(at).install(scope));
  assert.equal(calls.length, 0);
  timer(() => T0).install(scope);
  assert.ok(calls[0][1].includes('--on-calendar=@' + expiry));
  assert.ok(calls[0][1].includes('--slice=system.slice'));
});
// What systemctl reports for the units that systemd-run created.
const units = () => {
  const name = 'bench-expiry-' + scope.run;
  return {
    [name + '.timer']: {
      ActiveState: 'active',
      Unit: name + '.service',
      NextElapseUSecRealtime: '@' + expiry,
      PartOf: '',
      BindsTo: '',
    },
    [name + '.service']: {
      Slice: 'system.slice',
      PartOf: '',
      BindsTo: '',
      ExecStart:
        '{ path=/opt/reap ; argv[]=/opt/reap ' +
        scope.run +
        ' ; ignore_errors=no ; pid=0 }',
    },
  };
};
const system = (state) =>
  m.systemTimer(
    '/opt/reap',
    (file, args) => {
      if (file.endsWith('systemd-run')) return '';
      const unit = state[args.at(-1)];
      return args
        .flatMap((x, i) => (args[i - 1] === '-p' ? [x] : []))
        .map((k) => k + '=' + unit[k] + '\n')
        .join('');
    },
    () => T0,
  );
test('arming proves the installed timer, its command and its isolation', async () => {
  const receipt = await m.arm(system(units()), scope);
  assert.equal(receipt.expiry, expiry);
  const name = 'bench-expiry-' + scope.run;
  for (const [unit, key, value] of [
    ['.timer', 'ActiveState', 'inactive'],
    ['.timer', 'Unit', 'other.service'],
    ['.timer', 'NextElapseUSecRealtime', '@3600'],
    ['.timer', 'NextElapseUSecRealtime', ''],
    ['.timer', 'NextElapseUSecRealtime', '@' + (expiry + 60)],
    ['.timer', 'PartOf', 'supervisor.service'],
    ['.timer', 'BindsTo', 'supervisor.service'],
    ['.service', 'PartOf', 'supervisor.service'],
    ['.service', 'BindsTo', 'supervisor.service'],
    ['.service', 'Slice', 'user-1000.slice'],
    ['.service', 'ExecStart', '{ path=/bin/true ; argv[]=/bin/true ; }'],
  ]) {
    const state = units();
    state[name + unit][key] = value;
    await assert.rejects(m.arm(system(state), scope), unit + ' ' + key);
  }
  for (const change of [
    { elapses: () => expiry + 1 },
    { elapses: undefined },
    { active: () => 'inactive' },
    { independent: () => 'unknown' },
  ])
    await assert.rejects(m.arm({ ...service, ...change }, scope));
});
test('a zero inventory counts only for this scope and this moment', async () => {
  let pauses = 0,
    incidents = [];
  const p = {
    freeze() {},
    inventory: () => ({ complete: true, pending: 0, resources: [] }),
    remove() {},
    pause: () => pauses++,
    incident: (x) => incidents.push(x),
  };
  const sweep = (change) =>
    new m.Reaper(
      { ...p, independent: () => ({ ...zero, ...change }) },
      arm,
      { ...scope, arm: arm.id },
      now,
    ).cleanup();
  assert.equal((await sweep({})).run, scope.run);
  assert.equal(incidents.length, 0);
  for (const change of [
    { run: digest(9) },
    { run: undefined },
    { zone: 'fr-par-1' },
    { project: 'other' },
    { at: undefined },
    { at: expiry - 60 },
    { at: expiry + 60 },
    { at: 0 },
  ]) {
    pauses = 0;
    await assert.rejects(sweep(change), JSON.stringify(change));
    assert.equal(pauses, 12);
  }
  assert.equal(incidents.length, 8);
});
test('release goes on after a failed remove and stops once cleanup owns it', async () => {
  const removed = [];
  let gate;
  const p = {
    record() {},
    async remove(x) {
      if (x.id === 'server') throw Error('denied');
      await gate;
      removed.push(x.id);
    },
  };
  const make = async () => {
    const r = new m.Reaper(p, arm, { ...scope, arm: arm.id }, now);
    for (const kind of ['rule', 'volume', 'server', 'ip'])
      await r.register({ ...resource, slot: 'S-A', kind, id: kind });
    await r.register({ ...resource, slot: 'S-B', id: 'other' });
    return r;
  };
  const r = await make();
  await assert.rejects(r.release('S-A'), (e) => {
    assert.deepEqual(e.survivors, ['server']);
    return true;
  });
  assert.deepEqual(removed, ['volume', 'ip', 'rule']);
  assert.deepEqual([...r.ids.keys()], ['server', 'other']);
  // Expiry owns every resource from its first instant.
  removed.length = 0;
  let open;
  gate = new Promise((resolve) => (open = resolve));
  const raced = await make(),
    release = raced.release('S-A');
  await new Promise(setImmediate);
  raced.frozen = true;
  open();
  await assert.rejects(release);
  assert.deepEqual(removed, ['volume']);
  await assert.rejects(raced.release('S-B'));
  assert.deepEqual(removed, ['volume']);
});
