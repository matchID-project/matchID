import { reference } from './rehearsal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './decision.mjs';
import { P, digest } from './reframe.mjs';
import { monthlySettings as s } from './es-audit.mjs';
import { plan } from './u100-plan.mjs';
const root = reference('PASS').audit.root,
  pin = {
    root,
    threads: 30,
    target: P.docs,
    uidProof: root,
    clock: { error: 0, proof: root },
  },
  { id, ...audit } = reference('PASS').audit;
function compare(w, L = null) {
  const ref = { ...audit, L };
  return m.indexing({ ...ref, id: digest(ref) }, builds(w));
}
function builds(w) {
  return w.map((wall, i) => ({
    slot: ['S-A', 'S-B', 'S-C'][i],
    host: 'h' + i,
    block: 'b' + i,
    flavor: 'PRO2-L',
    comparable: true,
    plan: pin,
    run: {
      ...pin,
      live: s,
      submitted: s,
      final: s,
      failed: 0,
      dropped: 0,
      hard: 0,
      oom: 0,
      retries: 0,
      recovered: 0,
      distinct: P.docs,
      overwrites: 0,
      actions: P.docs,
      quiet: true,
      refreshes: 1,
      durable: true,
      log: 500,
      error: 0,
      clockProof: root,
      trigger: 0,
      polls: [{ start: wall - 1, end: wall, status: 'success' }],
      counts: Array.from({ length: 7 }, (_, i) => ({
        docs: P.docs,
        shards: 1,
        writes: 0,
        t: i * 5,
      })),
    },
  }));
}
for (const [walls, L, p4, strict] of [
  [[690, 690.758, 691], null, 'PASS', 'OPEN'],
  [[690, 690.759, 700], null, 'FAIL', 'FAIL'],
  [[600, 601, 602], 680, 'PASS', 'PASS'],
  [[547, 702, 705], 680, 'FAIL', 'FAIL'],
  [[550, 620, 630], 680, 'PASS', 'OPEN'],
  [[600, 601, 602], 600, 'PASS', 'OPEN'],
  [[500], null, 'OPEN', 'OPEN'],
])
  test(walls.join(), () => {
    let x = compare(walls, L);
    assert.equal(x.P4, p4);
    assert.equal(x.strict, strict);
  });
test('P1 populations', () => {
  const rows = plan(1, root).calls.map((x) => ({
    ...x,
    client: 1,
    service: 1,
    complete: 100,
  }));
  const r = m.latency(rows, rows, rows);
  assert.equal(r.report.search.e.n, 213);
  assert.equal(r.report.POST.e.n, 165);
  assert.equal(r.P1, 'PASS');
  assert.equal(
    m.latency(
      rows,
      rows,
      rows.map((x) => ({ ...x, service: 2 })),
    ).P1,
    'FAIL',
  );
});
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
test('offline decision excludes failed speed and requires nine points, verified handoff and cleanup', async () => {
  const work = plan(7, root);
  const pins = {
    release: root,
    backend: root,
    mapping: root,
    ES: root,
    surch: root,
    plan: digest(work),
  };
  const receipt = await run(io, pins);
  const release = {
    ...reference('PASS'),
    pins,
    receipt: receipt.id,
    exclusions: [],
  };
  const data = {
    receipt,
    release,
    seed: 7,
    builds: builds([650, 655, 660]),
    restoreS: 'PASS',
    restoreE: 'PASS',
    cleanup: 'PASS',
    mirror: 'PASS',
    offline: 'PASS',
    physical: 'PASS',
  };
  data.points = data.builds.flatMap((x) =>
    P.builds[x.slot].slice(1).map((threads) => {
      const target = 2000000,
        wall = { 1: 600, 8: 250, 30: 220 }[threads];
      const plan = {
        ...pin,
        threads,
        subset: true,
        target,
        root: digest('subset'),
      };
      const settings = { ...s, threads };
      return {
        ...x,
        block: x.block + '-' + threads,
        plan,
        run: {
          ...x.run,
          ...plan,
          submitted: settings,
          live: settings,
          final: settings,
          distinct: target,
          actions: target,
          log: wall - 4,
          polls: [{ start: wall - 1, end: wall, status: 'success' }],
          counts: x.run.counts.map((c) => ({ ...c, docs: target })),
        },
      };
    }),
  );
  for (const phase of ['U', 'M', 'B', 'panel']) {
    const plan =
      phase === 'panel'
        ? Array.from({ length: 144 }, (_, ordinal) => ({
            ordinal,
            form: P.forms[ordinal % 18],
          }))
        : phase === 'B'
          ? work.csv.map((r) => ({ ...r, form: 'csv' }))
          : work.calls;
    const side = {
      rows: plan.map((r) => ({ ...r, client: 2, service: 1, complete: 100 })),
      valid: 1100,
      wall: 100000,
      cache: 'PASS',
      telemetry: 'PASS',
      barrier: 'PASS',
      errors: 0,
      retries: 0,
      sortCases: 1,
      walkDelta: 1,
      overlap: 1,
    };
    const parity = {};
    for (const { form } of plan) (parity[form] ??= []).push('PASS');
    if (phase === 'M') parity.csv = Array(1100).fill('PASS');
    data[phase] = {
      plan,
      e: side,
      s: structuredClone(side),
      business: true,
      parity,
    };
  }
  assert.equal(m.decision(data).decision, 'PASS');
  assert.equal(m.decision(data).index.strict, 'OPEN');
  for (const k of ['mirror', 'cleanup', 'offline'])
    assert.equal(m.decision({ ...data, [k]: undefined }).decision, 'OPEN');
  assert.equal(
    m.decision({ ...data, points: data.points.slice(1) }).decision,
    'OPEN',
  );
  data.M.s.walkDelta = 0;
  assert.equal(m.decision(data).decision, 'OPEN');
  data.M.s.walkDelta = 1;
  data.M.s.errors = 1;
  const blocked = m.decision(data);
  assert.equal(blocked.decision, 'FAIL');
  assert.equal(blocked.M.P1, undefined);
});
test('strict gain ignores a self-reported clock error and P4 stands', () => {
  const { id: _, ...body } = { ...reference('PASS').audit, L: 680 };
  const ref = { ...body, id: digest(body) };
  const status = (change) => {
    const { P4, strict } = m.indexing(
      ref,
      builds([600, 601, 602]).map((b) => ({ ...b, ...change(b) })),
    );
    return [P4, strict];
  };
  assert.deepEqual(status(() => ({})), ['PASS', 'PASS']);
  for (const error of [0, 1, 100])
    for (const clockProof of [undefined, digest('claimed')])
      assert.deepEqual(
        status((b) => ({ run: { ...b.run, error, clockProof } })),
        ['PASS', 'OPEN'],
      );
  assert.deepEqual(
    status((b) => ({ plan: { ...b.plan, clock: undefined } })),
    ['PASS', 'OPEN'],
  );
  // A proved but large uncertainty overlaps the reference bound.
  assert.deepEqual(
    status((b) => ({
      plan: { ...b.plan, clock: { error: 100, proof: root } },
      run: { ...b.run, error: 100 },
    })),
    ['PASS', 'OPEN'],
  );
});
