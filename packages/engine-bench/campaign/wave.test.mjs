import { reference } from './rehearsal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './wave.mjs';
import { P, digest } from './reframe.mjs';
import * as es from './es-audit.mjs';
const h = digest(1),
  ref = { run: 'E21', root: h, wall: 690.758, status: 'PASS' },
  sign = (x) => ({ ...x, id: digest(x) });
test('PASS', () => {
  let p = m.schedule(reference('PASS').audit, reference('PASS').snapshot);
  assert.equal(p.expiry, 3600);
  assert.deepEqual(
    p.builders.map((x) => x.slot),
    ['S-A', 'S-B', 'S-C'],
  );
  assert.equal(p.serve.find((w) => w.phase === 'reopen').end, 3000);
});
const closed = {
  ...ref,
  status: 'FAIL',
  reviewer: h,
  failure: {
    run: 'E21',
    reason: 'corrupt',
    proof: h,
    reconciled: true,
    evidence: h,
  },
};
test('a failure needs its reviewer and its evidence to be closed', () => {
  for (const change of [
    { reviewer: null },
    { reviewer: undefined },
    { reviewer: 'name' },
    { failure: null },
    { failure: { ...closed.failure, evidence: undefined } },
    { failure: { ...closed.failure, reconciled: 1 } },
    { failure: { ...closed.failure, reason: 'other' } },
  ])
    assert.throws(
      () => m.schedule(sign({ ...closed, ...change })),
      JSON.stringify(change),
    );
});
test('closed failure only', () => {
  const p = m.schedule(sign(closed));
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
import { arm, Reaper } from './reaper.mjs';
import { run } from './phase-0.mjs';
import { io as adapter } from './phase-adapter.fixture.mjs';
import { clock } from './clock.fixture.mjs';
const pins = Object.fromEntries(
    ['release', 'ES', 'surch', 'backend', 'mapping', 'plan'].map((k) => [
      k,
      digest(k),
    ]),
  ),
  receipt = await run(adapter, pins);
const T0 = 1790000000;
// The E-new audit that a closed E21 failure allows, and its sealed snapshot.
function renewed(prior, change = {}, sealed = {}) {
  const { id, ...body } = reference('PASS').audit;
  const audit = sign({
    ...body,
    run: 'E-new',
    claim: es.replacementClaim(prior),
    wall: 700,
    ...change,
  });
  return {
    audit,
    snapshot: {
      ...reference('PASS').snapshot,
      run: 'E-new',
      generation: digest('E-new'),
      ...sealed,
    },
  };
}
// One fake provider and one discrete clock in seconds from T0.
async function campaign(branch, patch = {}) {
  const ref = reference(branch),
    plan = m.schedule(ref.audit, ref.snapshot);
  const scope = {
    project: 'fixture',
    run: digest(7),
    zone: P.zone,
    expiry: T0 + plan.expiry,
  };
  const armed = await arm(
    {
      install: () => h,
      active: () => true,
      independent: () => true,
      elapses: () => scope.expiry,
    },
    scope,
  );
  scope.arm = armed.id;
  const release = {
    ...ref,
    t0: T0,
    run: scope.run,
    zone: scope.zone,
    project: scope.project,
    receipt: receipt.id,
    pins,
    exclusions: [],
    rehearsed: digest(plan),
  };
  // The host clock is a Unix clock. The log keeps seconds from T0.
  const c = clock(T0),
    log = {
      list: [],
      push([name, slot, t, ...rest]) {
        return log.list.push([name, slot, t - T0, ...rest]);
      },
    },
    claims = [];
  let resources = [];
  const provider = {
    record: (x) => log.push(['register', x.slot, c.now()]),
    freeze: () => log.push(['freeze', null, c.now()]),
    inventory: () => ({ complete: true, pending: 0, resources }),
    remove(x) {
      log.push(['remove', x.slot, c.now()]);
      resources = resources.filter((y) => y.id !== x.id);
    },
    pause() {},
    independent: ({ run, zone, project }) => ({
      ...{ run, zone, project },
      complete: true,
      pending: 0,
      at: c.now(),
      ...Object.fromEntries(
        ['server', 'volume', 'ip', 'rule'].map((k) => [
          k,
          resources.filter((r) => r.kind === k).length,
        ]),
      ),
    }),
  };
  const io = {
    ...c,
    create(slot) {
      log.push(['create', slot, c.now()]);
      const made = ['server', 'volume'].map((kind) => ({
        ...scope,
        id: slot + '-' + kind,
        temporary: true,
        kind,
        slot,
      }));
      resources.push(...made);
      return made;
    },
    async ready(slots, from, to) {
      assert.deepEqual([from, to], [T0 + 180, T0 + 295]);
      await c.until(T0 + 290);
      return true;
    },
    // Every phase consumes its whole window unless a test overrides it.
    async run(slot, w) {
      log.push(['run ' + w.phase, slot, c.now(), w.threads]);
      await c.until(w.end);
      return { ok: true, snapshot: digest(slot) };
    },
    audit: (slot) => log.push(['audit', slot, c.now()]) && renewed(ref.audit),
    handoff: (phase) => log.push(['handoff ' + phase, 'serve', c.now()]) > 0,
    claimOnce: (id) => claims.push(id),
    ...patch,
  };
  const reaper = new Reaper(provider, armed, scope, c.now);
  const of = (kind, slot) =>
    log.list.filter(([k, s]) => k.startsWith(kind) && (!slot || s === slot));
  return {
    io,
    release,
    reaper,
    scope,
    log: log.list,
    push: log.push,
    provider,
    claims,
    of,
    left: () => resources,
    start: (r = release, x = reaper) => c.drive(m.wave(io, r, receipt, x)),
  };
}
const timeline = (x, slot) =>
  x.of('run', slot).map(([k, , t, threads]) => [k.slice(4), t, threads]);
for (const branch of ['PASS', 'FAIL'])
  test(
    branch + ' wave follows the frozen schedule through cleanup',
    async () => {
      const x = await campaign(branch);
      await x.start();
      const plan = m.schedule(x.release.audit, x.release.snapshot);
      // The reaper is armed first, then every role is ordered once at T0.
      const slots = [...plan.builders.map((b) => b.slot), 'serve', 'driver'];
      assert.deepEqual(
        x.of('create'),
        slots.map((s) => ['create', s, 0]),
      );
      assert.equal(x.of('register').length, 2 * slots.length);
      assert.equal(x.claims.length, branch === 'FAIL' ? 1 : 0);
      assert.equal(slots.includes('E-new'), branch === 'FAIL');
      for (const b of plan.builders)
        assert.deepEqual(
          timeline(x, b.slot).map(([phase, , threads]) => [phase, threads]),
          b.windows.map((w) => [w.phase, w.threads]),
        );
      for (const { slot, trigger, windows } of plan.builders) {
        assert.equal(timeline(x, slot)[0][1], trigger - 5);
        // Released on its own handoff, well before the global cleanup.
        const [, , at] = x.of('remove', slot)[0];
        assert.ok(at <= windows.at(-1).end && at <= 3420);
      }
      const serving = plan.serve.filter(
        (w) => !['boot', 'wait', 'reap'].includes(w.phase),
      );
      assert.deepEqual(
        timeline(x, 'serve').map(([phase, t]) => [phase, t]),
        serving.map((w) => [w.phase, w.start]),
      );
      assert.deepEqual(timeline(x, 'control'), [['handoff', 1470, undefined]]);
      assert.deepEqual(
        x.of('handoff').map(([k, , t]) => [k.slice(8), t]),
        branch === 'PASS'
          ? [
              ['restoreE', 300],
              ['restoreS', 1740],
            ]
          : [
              ['restoreS', 1530],
              ['restoreE', 2670],
            ],
      );
      assert.equal(x.left().length, 0);
      assert.ok(x.of('freeze')[0][2] <= plan.expiry);
      // The replacement is audited once, before its restore is handed off.
      assert.deepEqual(
        x.of('audit'),
        branch === 'FAIL' ? [['audit', 'E-new', 2670]] : [],
      );
    },
  );
test('scale rotations are frozen per host and ES runs no subset', async () => {
  const x = await campaign('FAIL');
  await x.start();
  const scale = (slot) =>
    timeline(x, slot)
      .filter(([phase]) => phase === 'scale')
      .map(([, , threads]) => threads);
  assert.deepEqual(['S-A', 'S-B', 'S-C', 'E-new'].map(scale), [
    [1, 8, 30],
    [8, 30, 1],
    [30, 1, 8],
    [],
  ]);
  assert.equal(
    timeline(x, 'E-new').filter(([phase]) => phase === 'full').length,
    1,
  );
});
const refused = async (x, r, reaper) => {
  await assert.rejects(x.start(r, reaper));
  assert.equal(x.log.length, 0);
  assert.equal(x.claims.length, 0);
};
test('nothing is ordered without an armed, matching reaper', async () => {
  const x = await campaign('PASS');
  await refused(x, x.release, { scope: x.scope });
  await refused(x, x.release, { scope: x.scope, receipt: { id: h } });
  await refused(
    x,
    x.release,
    Object.assign(Object.create(x.reaper), {
      scope: { ...x.scope, expiry: T0 + 3601 },
    }),
  );
  await refused(
    x,
    x.release,
    Object.assign(Object.create(x.reaper), { frozen: true }),
  );
});
test('nothing is ordered on OPEN, an unrehearsed plan or ineligible work', async () => {
  const x = await campaign('PASS'),
    { id, ...body } = x.release.audit;
  for (const change of [
    { audit: sign({ ...body, status: 'OPEN' }) },
    { rehearsed: digest('other') },
    { t0: T0 + 1 },
    { t0: 0 },
    { work: ['other'] },
    { snapshot: undefined },
  ])
    await refused(x, { ...x.release, ...change });
});
test('a consumed E-new claim blocks every order', async () => {
  const x = await campaign('FAIL', {
    claimOnce() {
      throw Error('EEXIST');
    },
  });
  await refused(x);
});
// Each failure freezes orders, removes everything and is never retried.
const stop = async (branch, patch, last) => {
  const x = await campaign(branch, typeof patch === 'function' ? {} : patch);
  if (typeof patch === 'function') patch(x);
  await assert.rejects(x.start());
  assert.equal(x.left().length, 0);
  assert.equal(x.of('freeze').length, 1);
  assert.equal(
    new Set(x.of('create').map(([, s]) => s)).size,
    x.of('create').length,
  );
  // Phases already in flight end, but no lane starts another one.
  const started = x.of('run').length;
  await x.io.drive(x.io.sleep(9999));
  assert.equal(x.of('run').length, started);
  if (last) assert.ok(!x.of('run').some(([k]) => k === 'run ' + last));
  return x;
};
test('late boot stops before any trigger', async () => {
  for (const [time, result] of [
    [296, true],
    [200, false],
  ]) {
    const x = await stop('PASS', (x) => {
      x.io.ready = async () => {
        await x.io.until(T0 + time);
        return result;
      };
    });
    assert.equal(x.of('run').length, 0);
  }
});
// Replaces the duration of one phase for one slot.
const slow = (slot, phase, duration) => (x) => {
  const { run } = x.io;
  x.io.run = async (s, w, signal) => {
    if (s !== slot || w.phase !== phase) return run(s, w, signal);
    x.push(['run ' + phase, s, x.io.now(), w.threads]);
    await x.io.sleep(duration);
    return { ok: true, snapshot: digest(slot) };
  };
};
for (const [name, branch, slot, phase, limit, next] of [
  ['handoff past 60 s', 'FAIL', 'control', 'handoff', 60, 'restoreS'],
  ['ES reopen past 120 s', 'PASS', 'serve', 'reopen', 120, 'proof'],
  ['S-A snapshot past 240 s', 'PASS', 'S-A', 'snapshot', 240, null],
  ['full recipe past 840 s', 'PASS', 'S-B', 'full', 840, null],
])
  test(name + ' stops dependent work', async () => {
    const x = await campaign(branch);
    slow(slot, phase, limit)(x);
    await x.start();
    const y = await stop(branch, slow(slot, phase, limit + 1), next);
    const [, , started] = y.of('run ' + phase, slot).at(-1);
    assert.equal(y.of('freeze')[0][2], started + limit + 1);
  });
test('a phase cannot start after its window', async () => {
  const x = await stop('PASS', (x) => {
    const { until } = x.io;
    x.io.until = (t) => until(t === T0 + 1740 ? T0 + 2101 : t);
  });
  assert.ok(!x.of('run', 'serve').some(([k]) => k === 'run restoreS'));
});
test('an early full build cannot start before the five-second window', async () => {
  const x = await stop('PASS', (x) => {
    x.io.until = async () => {};
  });
  assert.equal(x.of('run full').length, 0);
});
test('a missing handoff receipt blocks the dependent restore', async () => {
  for (const [branch, phase] of [
    ['PASS', 'restoreS'],
    ['FAIL', 'restoreE'],
  ])
    await stop(branch, { handoff: (p) => p !== phase }, phase);
});
test('a failed phase is not retried', async () => {
  const x = await stop('PASS', (x) => {
    const { run } = x.io;
    x.io.run = async (s, w, signal) => {
      const r = await run(s, w, signal);
      return s === 'S-B' && w.phase === 'full' ? { ok: false } : r;
    };
  });
  assert.equal(x.of('run full', 'S-B').length, 1);
  assert.equal(x.of('run stable', 'S-B').length, 0);
});
test('partial stock and an answer without server reap the wave', async () => {
  for (const made of [
    () => {
      throw Error('stock');
    },
    () => [],
  ]) {
    const x = await stop('PASS', (x) => {
      const { create } = x.io;
      x.io.create = (slot) => (slot === 'S-C' ? made() : create(slot));
    });
    assert.equal(x.of('run').length, 0);
  }
});

test('late provisioning registers before final inventory and receives abort', async () => {
  const x = await campaign('PASS'),
    create = x.io.create;
  let signal;
  x.io.create = async (slot, s) => {
    if (slot === 'S-C') throw Error('stock');
    if (slot === 'S-A') {
      signal = s;
      await x.io.until(T0 + 10);
    }
    return create(slot);
  };
  await assert.rejects(x.start());
  assert.ok(signal?.aborted);
  assert.equal(x.of('register', 'S-A').length, 2);
  assert.equal(x.left().length, 0);
});
test('scope mismatch and unverified snapshots stop the wave', async () => {
  const x = await campaign('PASS');
  await assert.rejects(x.start({ ...x.release, project: 'other' }));
  assert.equal(x.of('create').length, 0);
  const y = await campaign('FAIL'),
    run = y.io.run;
  y.io.run = async (s, w) => {
    const r = await run(s, w);
    return w.phase === 'snapshot' ? { ok: true } : r;
  };
  await assert.rejects(y.start());
});
test('a refused handoff on the last second never starts restoreS', async () => {
  const x = await stop(
    'FAIL',
    (x) => {
      const { run } = x.io;
      x.io.run = async (slot, w, signal) => {
        const r = await run(slot, w, signal);
        return slot === 'control' ? { ok: false } : r;
      };
    },
    'restoreS',
  );
  assert.equal(x.of('handoff restoreS').length, 0);
  assert.equal(x.of('freeze')[0][2], 1530);
});
test('phase windows reach the host as Unix seconds', async () => {
  const x = await campaign('PASS'),
    { run } = x.io;
  x.io.run = (slot, w, signal) => {
    assert.ok(w.start >= T0 && w.end > w.start && w.end <= x.scope.expiry);
    return run(slot, w, signal);
  };
  await x.start();
});
test('a release used away from its T0 orders nothing', async () => {
  for (const late of [6, 86400]) {
    const x = await campaign('PASS');
    await x.io.drive(x.io.until(T0 + late));
    await refused(x);
  }
  // Started early, it waits for T0.
  const x = await campaign('PASS', {});
  const early = clock(T0 - 100);
  Object.assign(x.io, early, {
    create(slot) {
      assert.equal(early.now(), T0);
      throw Error('stock');
    },
  });
  await assert.rejects(early.drive(m.wave(x.io, x.release, receipt, x.reaper)));
});
test('restoreE waits for the verified audit of this E-new', async () => {
  const prior = reference('FAIL').audit;
  const { id, ...body } = renewed(prior).audit;
  for (const audit of [
    () => undefined,
    () => ({}),
    () => ({ ...renewed(prior), audit: reference('PASS').audit }),
    () => renewed(prior, { status: 'OPEN' }),
    () => renewed(prior, { reviewer: null }),
    () => renewed(prior, { claim: digest('other claim') }),
    () => renewed(prior, { root: digest('other') }, { root: digest('other') }),
    () => renewed(prior, {}, { generation: digest('other') }),
    () => renewed(prior, {}, { count: 1 }),
    () => ({ ...renewed(prior), audit: { ...body, id: h } }),
  ]) {
    const x = await stop('FAIL', { audit }, 'restoreE');
    assert.equal(x.of('handoff restoreE').length, 0);
  }
});
test('a failed cleanup never hides what stopped the wave', async () => {
  const x = await campaign('PASS', {
    create() {
      throw Error('stock');
    },
  });
  x.provider.inventory = () => ({ complete: false });
  await assert.rejects(x.start(), (e) => {
    assert.equal(e.message, 'stock');
    assert.ok(e.cleanup instanceof Error);
    return true;
  });
  // Without a first fault the cleanup failure is the result.
  const y = await campaign('PASS');
  y.provider.independent = () => ({});
  await assert.rejects(y.start(), /cleanup unverified/);
});
