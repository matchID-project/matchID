import { diagnostics } from './monthly.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './monthly.mjs';
import { P, digest } from './reframe.mjs';
import { monthlySettings as s } from './es-audit.mjs';
import { record } from './clock-probe.mjs';
// Exactly 2 s: 1.28 s from the last row and 0.72 s of reserve.
const probed = {
    run: digest('run'),
    builder: digest('builder'),
    reference: digest('driver'),
    takenAt: 940,
    samples: [...Array(31).fill([0, 0, 0, 0]), [0, 1279, 1279, 0]],
  },
  clock = record(probed),
  plan = {
    root: digest(1),
    threads: 30,
    target: P.docs,
    uidProof: digest(2),
    clock,
  },
  run = {
    ...plan,
    ...diagnostics(605, 30, 29516953),
    live: s,
    submitted: s,
    final: s,
    failed: 0,
    dropped: 0,
    hard: 0,
    oom: 0,
    retries: 1,
    recovered: 1,
    distinct: P.docs,
    overwrites: 159812,
    actions: 29516953,
    quiet: true,
    refreshes: 1,
    durable: true,
    log: 600,
    run: clock.run,
    boot: clock.builder,
    error: 2,
    clockProof: clock.proof,
    trigger: 1000,
    polls: [
      { start: 1592, end: 1593, status: 'running' },
      { start: 1602, end: 1605, status: 'success' },
    ],
    counts: Array.from({ length: 8 }, (_, i) => ({
      docs: i ? P.docs : 1,
      shards: 1,
      writes: 0,
      t: i * 5,
    })),
  };
test('recovered retry and overhead', () => {
  const x = m.producer(run, plan);
  assert.equal(x.writers, 30);
  assert.equal(x.L, 590);
  assert.equal(x.U, 607);
  assert.equal(x.wall, 605);
  assert.equal(x.stable, 640);
});
for (const patch of [
  { live: null },
  { live: { ...s, refresh: -1 } },
  { live: { ...s, loader: 'manual' } },
  { live: { ...s, timeout: 11 } },
  { uidProof: null },
  { overwrites: 0 },
  { dropped: 1 },
  { counts: run.counts.slice(1, 5) },
])
  test('refuse ' + Object.keys(patch), () =>
    assert.throws(() => m.producer({ ...run, ...patch }, plan)),
  );
test('unproved clock error gives no bound and keeps the wall', () => {
  for (const [change, clock] of [
    [{ error: 0 }],
    [{ error: 100 }],
    [{ error: undefined }],
    [{ error: NaN }],
    [{ clockProof: undefined }],
    [{ clockProof: digest(4) }],
    [{}, undefined],
    [{}, { error: 2 }],
    [{ clockProof: undefined }, { error: 2 }],
    [{ error: -1 }, { ...plan.clock, error: -1 }],
    // The form accepted before the samples were part of the plan.
    [{}, { error: 2, proof: plan.clock.proof }],
  ].map(([c, k], i) => [c, i < 6 ? plan.clock : k])) {
    const x = m.producer({ ...run, ...change }, { ...plan, clock });
    assert.equal(x.L, null);
    assert.equal(x.U, null);
    assert.equal(x.wall, 605);
  }
});
// Bounds of the same run with another record. The run echoes that record.
const bounds = (record, change = {}) => {
  const { L, U, wall } = m.producer(
    { ...run, error: record?.error, clockProof: record?.proof, ...change },
    { ...plan, clock: record },
  );
  // P4 reads the wall, whatever the clock.
  assert.equal(wall, 605);
  return [L, U];
};
const proved = [590, 607],
  open = [null, null];
test('a clock record is fresh for 300 s before the trigger', () => {
  for (const [takenAt, want] of [
    [1000, proved],
    [940, proved],
    [700, proved],
    [1000.001, open],
    [699.999, open],
    [-1, open],
  ])
    assert.deepEqual(bounds(record({ ...probed, takenAt })), want, takenAt);
});
test('the run and the plan name one campaign, boot and record', () => {
  assert.deepEqual(bounds(clock), proved);
  const other = digest('other');
  for (const change of [
    { run: other },
    { boot: other },
    { boot: clock.reference },
    { error: 1.999 },
    { clockProof: other },
    ...['run', 'boot', 'error', 'clockProof'].map((k) => ({ [k]: undefined })),
  ])
    assert.deepEqual(bounds(clock, change), open, JSON.stringify(change));
  // Signed again, so that only the comparison can refuse it.
  assert.deepEqual(bounds(record({ ...probed, run: other })), open);
  assert.deepEqual(bounds(record({ ...probed, builder: other })), open);
  assert.deepEqual(
    bounds(record({ ...probed, run: other }), { run: other }),
    proved,
  );
  // Absent on both sides is no equality.
  assert.deepEqual(
    bounds(record({ ...probed, run: undefined }), { run: undefined }),
    open,
  );
  assert.deepEqual(
    bounds(record({ ...probed, builder: undefined }), { boot: undefined }),
    open,
  );
  // A probe of the builder by itself, as phase 0 does.
  assert.deepEqual(bounds(record({ ...probed, reference: probed.builder })), open);
});
test('the lower bound stops at zero', () => {
  const samples = [...Array(31).fill([0, 0, 0, 0]), [0, 599279, 599279, 0]];
  assert.deepEqual(bounds(record({ ...probed, samples })), [0, 1205]);
});
test('a malformed clock gives no bound and never costs the wall', () => {
  const loop = {};
  loop.self = loop;
  const { samples } = clock;
  for (const x of [
    null,
    42,
    'x',
    [],
    {},
    loop,
    { ...clock, samples: [7, ...samples.slice(1)] },
    { ...clock, samples: Array(32) },
    { ...clock, samples: Array(10000).fill(samples[0]) },
    { ...clock, samples: [[0n, 0n, 0n, 0n], ...samples.slice(1)] },
    { ...clock, samples: [[-1, 0, 0, 0], ...samples.slice(1)] },
    { ...clock, takenAt: -1 },
    { ...clock, takenAt: 940n },
    { ...clock, run: clock.run.toUpperCase() },
    { ...clock, samples: loop },
  ])
    assert.deepEqual(bounds(x), open);
});
test('a trigger that is no positive number is no reference for the age', () => {
  const { polls: _, ...echo } = run;
  const at = (trigger, takenAt = 0) => {
    const x = record({ ...probed, takenAt });
    return m.clockError({ ...echo, clockProof: x.proof, trigger }, { clock: x });
  };
  assert.equal(at(1), 2);
  for (const trigger of [0, -1, NaN, Infinity, undefined, null, '1', 1n])
    assert.equal(at(trigger), null, String(trigger));
  assert.equal(m.clockError(null, { clock }), null);
  assert.equal(m.clockError(run, null), null);
});
test('no nonterminal poll leaves only the lower bound missing', () => {
  const x = m.producer({ ...run, polls: run.polls.slice(1) }, plan);
  assert.equal(x.L, null);
  assert.equal(x.U, 607);
});
const series = (times, change = {}) =>
  times.map((t, i) => ({
    t,
    docs: P.docs,
    shards: 1,
    writes: 0,
    ...change[i],
  }));
const every = (step, to = 90) =>
  Array.from({ length: Math.floor(to / step) + 1 }, (_, i) => i * step);
test('variable poll overhead settles', () => {
  for (const step of [5, 5.6, 6, 7.5, 10])
    assert.ok(m.settled(series(every(step))).confirmed >= 30);
  assert.deepEqual(m.settled(series([0, 5, 14, 20, 29, 36])), {
    first: 0,
    confirmed: 36,
  });
});
test('missed polls, drift and short series stay unstable', () => {
  for (const s of [
    series([0, 30]),
    series([0, 5, 10, 21, 26, 31, 36]),
    series(every(11)),
    series([0, 6, 12, 18, 24, 29]),
    series([0, 6, 12, 18, 24, 30], { 3: { docs: P.docs - 1 } }),
    series([0, 6, 12, 18, 24, 30], { 3: { shards: 0 } }),
    series([0, 6, 12, 18, 24, 30], { 3: { writes: 1 } }),
  ])
    assert.throws(() => m.settled(s), /count unstable/);
  assert.throws(() => m.settled(series([0, 10, 20, 30, 91])));
  assert.throws(() => m.settled(series([0, 10, 10, 20, 30])));
  assert.throws(() => m.settled([]));
});
test('lag converges inside the budget and permanent deficit does not', () => {
  const lag = Object.fromEntries([0, 1, 2].map((i) => [i, { docs: 1 }]));
  assert.deepEqual(m.settled(series(every(6), lag)), {
    first: 18,
    confirmed: 90,
  });
  assert.throws(() =>
    m.settled(series(every(6)).map((s) => ({ ...s, docs: P.docs - 1 }))),
  );
});
test('finite diagnostics and watcher finish under the selected cap', async () => {
  for (const change of [
    { trigger: null },
    { log: Infinity },
    { series: [] },
    { writers: 31 },
    { utc: null },
    { phases: null },
  ])
    assert.throws(() => m.producer({ ...run, ...change }, plan));
  let t = 0;
  await assert.rejects(
    m.measure(
      {
        now: () => t,
        trigger() {},
        status() {
          t = 241;
          return 'success';
        },
      },
      240,
    ),
    /watchdog/,
  );
});
// A recipe that succeeds `wall` seconds after its trigger, on a fake clock.
function recipe(plan, change = {}, wall = 605) {
  let t = 1000;
  const steps = [],
    sealed = [];
  const settings = { ...s, threads: plan.threads };
  const io = {
    timeout: () => 10,
    settings: (phase) => {
      steps.push(phase);
      return { ...settings, ...change[phase] };
    },
    trigger: (submitted) => {
      steps.push('trigger');
      assert.equal(submitted.threads, plan.threads);
    },
    now: () => t,
    sleep: (dt) => {
      t += dt;
    },
    status: () => {
      steps.at(-1) === 'poll' || steps.push('poll');
      t += 1;
      return t - 1000 >= wall ? 'success' : 'running';
    },
    evidence: () => ({
      ...run,
      ...plan,
      ...diagnostics(wall, plan.threads, plan.target),
      submitted: undefined,
      live: undefined,
      final: undefined,
      overwrites: 0,
      distinct: plan.target,
      actions: plan.target,
      counts: run.counts.map((c, i) => ({ ...c, docs: i ? plan.target : 1 })),
    }),
    seal: (...args) => {
      steps.push('seal');
      sealed.push(args);
    },
    ...change.io,
  };
  return { io, steps, sealed, elapsed: () => t - 1000 };
}
test('execute checks timeout and submitted settings before the trigger', async () => {
  const good = recipe(plan);
  const summary = await m.execute(good.io, plan);
  assert.deepEqual(good.steps, [
    'submitted',
    'trigger',
    'live',
    'poll',
    'final',
    'seal',
  ]);
  const [[sealedRun, sealedSummary]] = good.sealed;
  assert.deepEqual(sealedSummary, summary);
  assert.equal(sealedRun.submitted.threads, 30);
  assert.equal(summary.wall, sealedRun.polls.at(-1).end - 1000);
  for (const timeout of [9, 11, '10', undefined]) {
    const x = recipe(plan, { io: { timeout: () => timeout } });
    await assert.rejects(m.execute(x.io, plan), /^Error: timeout$/);
    assert.deepEqual(x.steps, []);
  }
  for (const submitted of [
    { threads: 8 },
    { bulk: 1000 },
    { refresh: '-1' },
    { quota: true },
    { loader: undefined },
  ]) {
    const x = recipe(plan, { submitted });
    await assert.rejects(m.execute(x.io, plan), /^Error: settings$/);
    assert.deepEqual(x.steps, ['submitted']);
  }
});
test('execute stops on wrong live or final settings and seals nothing', async () => {
  for (const wrong of [{ threads: 8 }, { refresh: '-1' }, { timeout: 60 }]) {
    const live = recipe(plan, { live: wrong });
    await assert.rejects(m.execute(live.io, plan), /^Error: live$/);
    // No poll was spent on a build that is already invalid.
    assert.deepEqual(live.steps, ['submitted', 'trigger', 'live']);
    const final = recipe(plan, { final: wrong });
    await assert.rejects(m.execute(final.io, plan));
    assert.equal(final.steps.at(-1), 'final');
  }
});
const subset = (threads) => ({
  ...plan,
  subset: true,
  target: 2000000,
  threads,
});
test('the watchdog is the allowance of the selected build', async () => {
  for (const [p, cap] of [
    [plan, 840],
    [subset(1), 660],
    [subset(8), 300],
    [subset(30), 240],
  ]) {
    const name = p.subset ? 'subset ' + p.threads : 'full';
    const inside = recipe(p, {}, cap - 10);
    assert.ok((await m.execute(inside.io, p)).wall <= cap, name);
    const late = recipe(p, {}, Infinity);
    await assert.rejects(m.execute(late.io, p), /^Error: watchdog$/, name);
    // It fires at its own cap, not at the 840 s of the full build.
    assert.ok(late.elapsed() >= cap && late.elapsed() < cap + 7, name);
    assert.ok(!late.steps.includes('seal'));
  }
});
test('an unplanned worker count never triggers a build', async () => {
  for (const threads of [0, 2, 31, '30', undefined, null, 'toString', '__proto__'])
    for (const p of [subset(threads), { ...plan, threads }]) {
      const x = recipe(p);
      await assert.rejects(m.execute(x.io, p), /^Error: threads$/);
      assert.ok(!x.steps.includes('trigger'));
    }
  // Eight workers are planned on a subset only.
  const x = recipe({ ...plan, threads: 8 });
  await assert.rejects(m.execute(x.io, { ...plan, threads: 8 }), /threads/);
  assert.ok(!x.steps.includes('trigger'));
});
test('bulk sizes and progress stay within what was indexed', () => {
  const bulk = (n) => [{ size: 500, count: n }];
  assert.throws(() => m.producer({ ...run, bulk: bulk(100) }, plan));
  assert.throws(() => m.producer({ ...run, bulk: bulk(59035) }, plan));
  // A recovered retry sends at most one more bulk of 500.
  const [full, rest] = run.bulk;
  m.producer({ ...run, bulk: [{ ...full, count: full.count + 1 }, rest] }, plan);
  assert.throws(() =>
    m.producer(
      { ...run, bulk: [{ ...full, count: full.count + 2 }, rest] },
      plan,
    ),
  );
  assert.throws(() => m.producer({ ...run, bulk: [full] }, plan));
  for (const series of [
    [...run.series.slice(0, -1), { at: 600, docs: P.docs + 1, cpu: 2 }],
    [
      ...run.series,
      ...[660, 720, 780].map((at) => ({ at, docs: P.docs, cpu: 2 })),
    ],
  ])
    assert.throws(() => m.producer({ ...run, series }, plan));
  m.producer(
    { ...run, series: [...run.series, { at: 660, docs: P.docs, cpu: 1 }] },
    plan,
  );
});
