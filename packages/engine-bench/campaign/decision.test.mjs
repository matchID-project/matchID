import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controls } from './contracts.mjs';
import { artifact } from './evidence.mjs';
import { persist, reserve } from './load-window.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
import { diagnostics } from './monthly.fixture.mjs';
import { manifest } from './physical.fixture.mjs';
import { reference } from './rehearsal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './decision.mjs';
import { P, digest } from './reframe.mjs';
import { monthlySettings as s } from './es-audit.mjs';
import { record } from './clock-probe.mjs';
import { plan } from './u100-plan.mjs';
const root = reference('PASS').audit.root,
  pin = {
    root,
    threads: 30,
    target: P.docs,
    uidProof: root,
  },
  { id, ...audit } = reference('PASS').audit;
function compare(w, L = null) {
  const ref = { ...audit, L };
  return m.indexing({ ...ref, id: digest(ref) }, builds(w));
}
// The record of builder `i`. Its bound is 0.721 s unless `ms` are added.
const clock = (i, { ms = 0, ...change } = {}) =>
  record({
    run: digest('campaign'),
    builder: digest('boot ' + i),
    reference: digest('driver'),
    takenAt: 0.5,
    samples: [...Array(31).fill([0, 0, 0, 0]), [0, ms, ms, 0]],
    ...change,
  });
// The same build with another record, echoed by its run.
const timed = (b, clock) => ({
  ...b,
  plan: { ...b.plan, clock },
  run: {
    ...b.run,
    run: clock.run,
    boot: clock.builder,
    error: clock.error,
    clockProof: clock.proof,
  },
});
// The trigger is at 1 s. The walls stay exact, as both ends share one binade.
function builds(w) {
  return w.map((wall, i) =>
    timed(
      {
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
          ...diagnostics(wall),
          log: 500,
          trigger: 1,
          polls: [{ start: wall, end: wall + 1, status: 'success' }],
          counts: Array.from({ length: 7 }, (_, i) => ({
            docs: P.docs,
            shards: 1,
            writes: 0,
            t: i * 5,
          })),
        },
      },
      clock(i),
    ),
  );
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
const counters = (engine) => ({
  request_cache_hits: 3,
  ...(engine === 'es'
    ? {
        query_cache_hits: 1,
        request_cache_enabled: false,
        query_cache_enabled: false,
      }
    : { query_cache_hits: null }),
});
// Complete evidence for one release. An excluded form is unsupported on surch
// in Phase 0 and absent from every measured row, as the runner omits it.
async function evidence({
  exclude,
  owner = root,
  walls = [650, 655, 660],
  adapter = {},
} = {}) {
  const work = plan(7, root);
  const pins = {
    release: root,
    backend: root,
    mapping: root,
    ES: root,
    surch: root,
    plan: digest(work),
  };
  const exclusions = exclude
    ? [{ form: exclude, feature: 'f', reason: 'r', release: root, owner }]
    : [];
  const receipt = await run(
    {
      ...io,
      probe: (x) =>
        x.engine === 'surch' && x.form === exclude
          ? { ...io.probe(x), http: 429, errors: 1, result: undefined }
          : io.probe(x),
      restart: io.restart,
      ...adapter,
    },
    pins,
    exclusions,
  );
  const release = {
    ...reference('PASS'),
    pins,
    receipt: receipt.id,
    exclusions,
  };
  const data = {
    receipt,
    release,
    seed: 7,
    builds: builds(walls),
    ...Object.fromEntries(gates.map((k) => [k, 'PASS'])),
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
          ...diagnostics(wall, threads, target),
          log: wall - 4,
          polls: [{ start: wall, end: wall + 1, status: 'success' }],
          counts: x.run.counts.map((c) => ({ ...c, docs: target })),
        },
      };
    }),
  );
  data.physical = [
    ...[...data.builds, ...data.points].map(({ block, slot, plan, run }) =>
      manifest({
        block,
        wall: run.polls.at(-1).end - run.trigger,
        snapshot: slot === 'S-A' && !plan.subset,
      }),
    ),
    manifest({ serving: true, engine: 'ES', block: 'serve-es', wall: 100 }),
    manifest({ serving: true, block: 'serve-surch', wall: 100 }),
  ];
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
    const blocked = new Set(
      plan
        .filter((r) => r.form === exclude && r.chain !== undefined)
        .map((r) => r.chain),
    );
    const rows = plan.filter(
      (r) => r.form !== exclude && !blocked.has(r.chain),
    );
    const side = (engine) => ({
      rows: rows.map((r) => ({ ...r, client: 2, service: 1, complete: 100 })),
      valid: 1100,
      wall: 100000,
      phaseMs: 100000,
      cache: { before: counters(engine), after: counters(engine) },
      telemetry: 'PASS',
      barrier: 'PASS',
      errors: 0,
      retries: 0,
      sortCases: rows.filter((x) => x.form === 'F7').length,
      walkDelta: 1,
      overlap: 1,
    });
    const parity = {};
    for (const { form } of rows) (parity[form] ??= []).push('PASS');
    if (phase === 'M') parity.csv = Array(1100).fill('PASS');
    data[phase] = {
      plan,
      e: side('es'),
      s: side('surch'),
      business: true,
      parity,
    };
  }
  return data;
}
const gates = ['restoreE', 'restoreS', 'mirror', 'cleanup', 'offline'];
const complete = await evidence();
const decide = (change = () => {}, data = complete) => {
  const d = structuredClone(data);
  change(d);
  return m.decision(d);
};
test('complete evidence passes with strict gain and P3 separate', () => {
  const x = decide();
  assert.equal(x.decision, 'PASS');
  assert.equal(x.index.P4, 'PASS');
  assert.equal(x.index.strict, 'OPEN');
  assert.equal(x.P3, 'OPEN');
  assert.equal(x.scale, 'PASS');
  assert.equal(x.forms.length, 22);
  for (const phase of ['U', 'M']) {
    assert.equal(x[phase].planned, 466);
    assert.equal(x[phase].omitted, 0);
    assert.equal(x[phase].P1, 'PASS');
  }
  for (const phase of ['B', 'M']) assert.equal(x[phase].P2, 'PASS');
});
for (const k of gates)
  test('gate ' + k, () => {
    for (const value of [undefined, null, 'OPEN', true])
      assert.equal(decide((d) => (d[k] = value)).decision, 'OPEN');
    assert.equal(decide((d) => (d[k] = 'FAIL')).decision, 'FAIL');
  });
test('physical controls are recomputed from the pass manifests', () => {
  const report = decide();
  assert.deepEqual(
    report.resources
      .filter((r) => r.engine === 'ES')
      .map((r) => r.phase)
      .sort(),
    ['B', 'M', 'U', 'restore'],
  );
  assert.equal(
    report.resources.find((r) => r.phase === 'M').perSecond.rows,
    11,
  );
  assert.equal(
    report.resources.find((r) => r.phase === 'U').perSecond.requests,
    4.66,
  );
  assert.equal(decide((d) => delete d.M.e.phaseMs).gates.physical, 'OPEN');
  assert.equal(decide((d) => (d.M.s.phaseMs = 90000)).gates.physical, 'OPEN');
  assert.equal(decide((d) => (d.B.s.wall = 120000)).gates.physical, 'OPEN');
  assert.equal(
    report.resources.find((r) => r.phase === 'indexing').perSecond.docs,
    P.docs / 650,
  );
  assert.deepEqual(
    report.resources.filter((r) => r.phase === 'indexing').map((r) => r.slot),
    ['S-A', 'S-B', 'S-C'],
  );
  assert.deepEqual(
    [
      ...new Set(
        report.resources
          .filter((r) => r.phase === 'scale')
          .map((r) => r.writers),
      ),
    ].sort((a, b) => a - b),
    [1, 8, 30],
  );
  for (const key of ['restore', 'B', 'M']) {
    assert.equal(
      decide((d) => delete d.physical.at(-1).windows[key]).gates.physical,
      'OPEN',
    );
  }
  assert.equal(
    decide((d) => delete d.physical[0].windows.snapshot).gates.physical,
    'OPEN',
  );
  assert.equal(
    decide((d) => d.physical[0].samples.pop()).gates.physical,
    'OPEN',
  );
  for (const value of ['PASS', 'FAIL', undefined, null, true, []])
    assert.equal(decide((d) => (d.physical = value)).decision, 'OPEN');
  assert.equal(decide((d) => d.physical.pop()).decision, 'OPEN');
  assert.equal(
    decide((d) => (d.physical.at(-1).samples[0].engine.limit = 1)).decision,
    'OPEN',
  );
  assert.equal(
    decide((d) => (d.physical[0].cache[0].lazyProved = false)).decision,
    'OPEN',
  );
  // A manifest of another Block says nothing about this build.
  assert.equal(
    decide((d) => (d.physical[0] = manifest({ block: 'elsewhere' }))).decision,
    'OPEN',
  );
  assert.equal(
    decide((d) => (d.physical.at(-1).samples[1].engine.oom = 1)).decision,
    'FAIL',
  );
});
test('scoped exclusion reduces both denominators and shows no speed', async () => {
  for (const form of ['F5', 'scroll']) {
    const data = await evidence({ exclude: form }),
      x = decide(undefined, data);
    assert.equal(x.decision, 'PASS');
    assert.ok(!x.forms.includes(form));
    assert.deepEqual(x.excluded, data.release.exclusions);
    for (const phase of ['U', 'M']) {
      const { planned, omitted, report } = x[phase];
      assert.ok(omitted > 0 && planned + omitted === 466);
      assert.equal(report[form], undefined);
      assert.equal(report.search.e.n, report.search.s.n);
      assert.ok(report.search.e.n < 213);
    }
    // A chain loses both its opener and its continuation.
    if (form === 'scroll') assert.equal(x.U.omitted, 20);
    else assert.equal(x.panel.omitted, 8);
    // Rows of an excluded form cannot come back into the denominator.
    assert.equal(
      decide((d) => (d.U = structuredClone(complete.U)), data).decision,
      'OPEN',
    );
  }
});
test('an exclusion needs an owner and the same release', async () => {
  assert.equal(
    decide(undefined, await evidence({ exclude: 'F5', owner: 'me' })).decision,
    'OPEN',
  );
  const data = await evidence({ exclude: 'F5' });
  assert.equal(
    decide((d) => (d.release.exclusions = []), data).decision,
    'OPEN',
  );
});
test('no CSV support means no bulk speed and no decision', async () => {
  const x = decide(undefined, await evidence({ exclude: 'csv' }));
  assert.equal(x.decision, 'OPEN');
  assert.equal(x.B, undefined);
  assert.equal(x.U, undefined);
});
test('missing, duplicate or unplanned rows stay OPEN', () => {
  for (const phase of ['U', 'M', 'panel'])
    for (const side of ['e', 's'])
      for (const change of [
        (r) => r.pop(),
        (r) => (r[1] = r[0]),
        (r) => r.push({ ...r[0], ordinal: 999 }),
        (r) => (r[0].form = 'other'),
      ])
        assert.equal(
          decide((d) => change(d[phase][side].rows)).decision,
          'OPEN',
        );
  assert.equal(decide((d) => d.U.plan.pop()).decision, 'OPEN');
  assert.equal(decide((d) => d.B.plan.pop()).decision, 'OPEN');
  assert.equal(decide((d) => d.panel.plan.pop()).decision, 'OPEN');
  assert.equal(decide((d) => (d.seed = 8)).decision, 'OPEN');
});
test('a consistent run of another plan stays OPEN', () => {
  const x = decide((d) => {
    d.seed = 8;
    for (const phase of ['U', 'M']) {
      const { calls } = plan(8, root),
        parity = {};
      for (const { form } of calls) (parity[form] ??= []).push('PASS');
      d[phase].plan = calls;
      d[phase].parity = { ...parity, csv: d[phase].parity.csv };
      for (const side of ['e', 's'])
        d[phase][side].rows = calls.map((r) => ({
          ...r,
          client: 2,
          service: 1,
          complete: 100,
        }));
    }
  });
  assert.equal(x.decision, 'OPEN');
});
test('cache evidence is recomputed on each leg', () => {
  for (const phase of ['U', 'B', 'M', 'panel'])
    for (const [side, keys] of [
      ['e', ['request_cache_hits', 'query_cache_hits']],
      ['s', ['request_cache_hits']],
    ]) {
      for (const key of keys)
        for (const value of [undefined, null, 0, 9])
          assert.equal(
            decide((d) => (d[phase][side].cache.after[key] = value)).decision,
            value === 9 ? 'FAIL' : 'OPEN',
          );
      for (const value of ['PASS', undefined, {}])
        assert.equal(
          decide((d) => (d[phase][side].cache = value)).decision,
          'OPEN',
        );
    }
  for (const key of ['request_cache_enabled', 'query_cache_enabled'])
    for (const value of [true, undefined])
      assert.equal(
        decide((d) => (d.U.e.cache.after[key] = value)).decision,
        value ? 'FAIL' : 'OPEN',
      );
});
test('telemetry or barrier gaps stay OPEN', () => {
  for (const phase of ['U', 'B', 'M', 'panel'])
    for (const side of ['e', 's'])
      for (const key of ['telemetry', 'barrier'])
        for (const value of [undefined, 'FAIL'])
          assert.notEqual(
            decide((d) => (d[phase][side][key] = value)).decision,
            'PASS',
          );
});
test('masked errors and retries fail the leg and suppress its speeds', () => {
  for (const phase of ['U', 'B', 'M', 'panel'])
    for (const side of ['e', 's'])
      for (const key of ['errors', 'retries']) {
        const x = decide((d) => (d[phase][side][key] = 1));
        assert.equal(x.decision, 'FAIL');
        assert.equal(x[phase].C3, 'FAIL');
        for (const k of ['P1', 'P2', 'report'])
          assert.equal(x[phase][k], undefined);
      }
});
test('ordered walks follow the controls proved in Phase 0', async () => {
  const proved = (field) =>
    evidence({
      adapter: {
        controls: () =>
          controls.map((x) => ({
            ...x,
            eligible: x.field !== field,
            delta: Number(x.field !== field),
          })),
      },
    });
  const data = await proved('DATE_NAISSANCE_NORM');
  // An ineligible date sort has no walk to show, and may claim none.
  for (const [cases, delta, want] of [
    [0, 0, 'PASS'],
    [0, undefined, 'PASS'],
    [data.U.s.sortCases, 1, 'OPEN'],
  ])
    assert.equal(
      decide((d) => {
        for (const phase of ['U', 'M', 'panel'])
          for (const side of ['e', 's'])
            Object.assign(d[phase][side], {
              sortCases: cases,
              walkDelta: delta,
            });
      }, data).decision,
      want,
    );
});
test('ordered walks are required only on eligible surch cases', () => {
  for (const phase of ['U', 'M', 'panel']) {
    const set = (side, sortCases, walkDelta) => (d) =>
      Object.assign(d[phase][side], { sortCases, walkDelta });
    for (const [side, cases, delta, want] of [
      ['s', 1, 0, 'OPEN'],
      ['s', 1, undefined, 'OPEN'],
      ...[Infinity, NaN, 1.5, -1, '1'].map((delta) => [
        's',
        complete[phase].s.sortCases,
        delta,
        'OPEN',
      ]),
      ['s', undefined, 1, 'OPEN'],
      ['s', 0, 0, 'OPEN'],
      ['s', 0, undefined, 'OPEN'],
      ['e', complete[phase].e.sortCases, 0, 'PASS'],
    ])
      assert.equal(decide(set(side, cases, delta)).decision, want);
  }
});
test('a failure in one phase never hides another', () => {
  const x = decide((d) => {
    d.U.s.errors = 1;
    d.B.s.wall = 100001;
    d.M.e.retries = 1;
    d.panel.parity.F16[0] = 'FAIL';
    d.physical.at(-1).samples[1].engine.oom = 1;
    d.restoreS = 'FAIL';
  });
  assert.equal(x.decision, 'FAIL');
  assert.deepEqual([x.U.C3, x.U.fault], ['FAIL', 'surch']);
  assert.deepEqual([x.B.C3, x.B.P2], ['PASS', 'FAIL']);
  assert.deepEqual([x.M.C3, x.M.fault], ['FAIL', 'es']);
  assert.equal(x.panel.C3, 'PASS');
  assert.deepEqual(x.panel.parity.F16, { n: 8, status: 'FAIL' });
  assert.equal(x.gates.physical, 'FAIL');
  assert.equal(x.gates.restoreS, 'FAIL');
  assert.equal(x.gates.restoreE, 'PASS');
  // Unreadable evidence leaves its phase OPEN and the other failure visible.
  const y = decide((d) => {
    d.U.s.rows = null;
    d.M.s.errors = 1;
  });
  assert.equal(y.decision, 'FAIL');
  assert.equal(y.M.C3, 'FAIL');
  assert.equal(y.U.P1, undefined);
  assert.equal(
    decide((d) => {
      d.points[0].run = null;
      d.M.s.errors = 1;
    }).M.C3,
    'FAIL',
  );
  assert.equal(decide((d) => (d.points[0].run = null)).decision, 'OPEN');
  assert.equal(decide((d) => (d.B = null)).decision, 'OPEN');
});
test('a response after the drain deadline voids the latency', () => {
  for (const complete of [110000.5, -1, NaN, undefined])
    for (const side of ['e', 's']) {
      const x = decide((d) => (d.U[side].rows[0].complete = complete));
      assert.equal(x.decision, 'OPEN');
      assert.equal(x.U.P1, undefined);
    }
});
test('an empty route is absent, never a missing percentile', () => {
  const only = complete.U.plan.filter((r) => r.route !== 'agg');
  const rows = complete.U.e.rows.filter((r) => r.route !== 'agg');
  const { P1, report } = m.latency(only, rows, rows);
  assert.equal(P1, 'PASS');
  assert.equal(report.agg, undefined);
  for (const { e, s } of Object.values(report))
    for (const x of [e, s])
      assert.ok([...x.client, ...x.service].every(Number.isFinite));
});
test('P1 and P2 gate each phase separately', () => {
  for (const phase of ['U', 'M']) {
    for (const key of ['client', 'service']) {
      const x = decide((d) => d[phase].s.rows.forEach((r) => (r[key] *= 1.06)));
      assert.equal(x.decision, 'FAIL');
      assert.equal(x[phase].P1, 'FAIL');
      assert.equal(
        decide((d) => d[phase].s.rows.forEach((r) => (r[key] *= 1.05)))
          .decision,
        'PASS',
      );
    }
    const slow = decide(
      (d) =>
        (d[phase].s.rows.findLast((r) => r.route === 'POST').complete = 100001),
    );
    assert.equal(slow[phase].P1, 'FAIL');
  }
  for (const phase of ['B', 'M']) {
    for (const change of [
      (d) => (d[phase].s.wall = 100001),
      (d) => (d[phase].business = false),
    ]) {
      const x = decide(change);
      assert.equal(x.decision, 'FAIL');
      assert.equal(x[phase].P2, 'FAIL');
    }
    for (const change of [
      (d) => (d[phase].s.valid = 1099),
      (d) => (d[phase].e.wall = d[phase].s.wall = 150001),
    ])
      assert.equal(decide(change).decision, 'OPEN');
  }
  for (const side of ['e', 's'])
    assert.equal(decide((d) => (d.M[side].overlap = 0)).decision, 'OPEN');
});
test('parity by form, with no tolerance on buckets or missing pages', () => {
  for (const [phase, form] of [
    ['U', 'F6'],
    ['panel', 'F16'],
    ['panel', 'F1'],
    ['B', 'csv'],
    ['M', 'csv'],
  ]) {
    const all = complete[phase].parity[form].length;
    const change = (n, value) => (d) => d[phase].parity[form].fill(value, 0, n);
    assert.equal(decide(change(all > 200 ? 6 : 1, 'FAIL')).decision, 'FAIL');
    assert.equal(decide(change(1, 'OPEN')).decision, 'OPEN');
    assert.equal(decide((d) => d[phase].parity[form].pop()).decision, 'OPEN');
  }
  assert.equal(
    decide((d) => d.B.parity.csv.fill('FAIL', 0, 5)).decision,
    'PASS',
  );
});
test('indexing and scaling gate the decision without the strict claim', async () => {
  const loss = decide(undefined, await evidence({ walls: [600, 691, 700] }));
  assert.equal(loss.index.P4, 'FAIL');
  assert.equal(loss.decision, 'FAIL');
  const equal = decide(
    undefined,
    await evidence({ walls: [600, 690.758, 700] }),
  );
  assert.equal(equal.index.P4, 'PASS');
  assert.equal(equal.index.strict, 'OPEN');
  assert.equal(equal.decision, 'PASS');
  assert.equal(decide((d) => d.points.pop()).decision, 'OPEN');
  assert.equal(decide((d) => d.builds.pop()).decision, 'OPEN');
  const plateau = decide((d) => {
    for (const x of d.points.filter((x) => x.plan.threads === 8))
      x.run.polls = [{ start: 201, end: 211, status: 'success' }];
  });
  assert.equal(plateau.scale, 'FAIL');
  assert.equal(plateau.decision, 'FAIL');
});
test('the Lot 11 verifier runs first', () => {
  for (const change of [
    (d) => (d.receipt.decision = 'NO-GO'),
    (d) => (d.receipt.rows[0].status = 'OPEN'),
    (d) => (d.release.receipt = root),
    (d) => (d.release.pins.surch = digest('other')),
    (d) => delete d.receipt,
  ]) {
    const x = decide(change);
    assert.equal(x.decision, 'OPEN');
    assert.equal(x.index, undefined);
    assert.equal(x.U, undefined);
  }
});
for (const script of ['replay-report.mjs', 'verdict.mjs'])
  test(script + ' delegates the reframe profile to decision()', async (t) => {
    const module = await import('./' + script);
    assert.deepEqual(await module.reframeDecision(complete), decide());
    const dir = mkdtempSync(
      fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
    );
    t.after(() => rmSync(dir, { recursive: true }));
    const cli = (change, pin) => {
      const data = structuredClone(complete),
        file = join(dir, 'evidence.json');
      change(data);
      writeFileSync(file, JSON.stringify(data));
      return spawnSync(
        process.execPath,
        [fileURLToPath(new URL(script, import.meta.url)), file],
        {
          env: {
            BENCH_PROFILE: 'reframe',
            PATH: '',
            REFRAME_RELEASE_SHA: pin ?? digest(data.release),
          },
          encoding: 'utf8',
          timeout: 20000,
        },
      );
    };
    for (const [change, code, want] of [
      [() => {}, 0, 'PASS'],
      [(d) => (d.M.s.errors = 1), 1, 'FAIL'],
      [(d) => delete d.mirror, 3, 'OPEN'],
      [(d) => (d.receipt.pressure = false), 3, 'OPEN'],
    ]) {
      const x = cli(change);
      assert.equal(x.status, code);
      assert.equal(JSON.parse(x.stdout).decision, want);
    }
    for (const pin of ['', digest('other')]) {
      const x = cli(() => {}, pin);
      assert.equal(x.status, 2);
      assert.equal(x.stdout, '');
    }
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
  assert.deepEqual(
    status(() => ({})),
    ['PASS', 'PASS'],
  );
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
  // A proved but large uncertainty overlaps the reference bound. One that only
  // reaches it does too.
  const shifted = (ms) =>
    m.indexing(
      ref,
      builds([600, 601, 602]).map((b, i) => timed(b, clock(i, { ms }))),
    );
  for (const [ms, strict] of [
    [99279, 'OPEN'],
    [77279, 'OPEN'],
    [77278, 'PASS'],
  ]) {
    const x = shifted(ms);
    assert.deepEqual([x.P4, x.strict], ['PASS', strict], String(ms));
  }
});
test('strict gain needs one campaign, one driver and one boot per builder', () => {
  const { id: _, ...body } = { ...reference('PASS').audit, L: 680 };
  const E21 = { ...body, id: digest(body) },
    { audit: closed } = reference('FAIL'),
    three = builds([600, 601, 602]);
  // E-new proves its own lower bound, on a fourth boot.
  const [e] = builds([690]),
    fresh = {
      ...timed(e, clock(3)),
      audit: closed.id,
      slot: 'E-new',
      block: 'fresh',
      host: 'new',
    };
  fresh.run.polls = [
    { start: 682, end: 683, status: 'running' },
    { start: 690, end: 691, status: 'success' },
  ];
  const verdict = (...args) => {
    const { P4, strict } = m.indexing(...args);
    return [P4, strict];
  };
  const other = digest('other');
  const cases = {
    'own clocks': [{}, 'PASS'],
    'another campaign': [{ 2: clock(2, { run: other }) }, 'OPEN'],
    'another driver': [{ 2: clock(2, { reference: other }) }, 'OPEN'],
    'a copied record': [{ 2: clock(0) }, 'OPEN'],
    'a copied boot, probed again': [{ 2: clock(0, { takenAt: 0.75 }) }, 'OPEN'],
    // Slot 1 would then have vouched for itself.
    'a builder as the driver': [
      Object.fromEntries(
        [0, 1, 2].map((i) => [i, clock(i, { reference: digest('boot 1') })]),
      ),
      'OPEN',
    ],
    'a builder as the driver of the others': [
      Object.fromEntries(
        [0, 2].map((i) => [i, clock(i, { reference: digest('boot 1') })]),
      ),
      'OPEN',
    ],
  };
  for (const [name, [change, want]] of Object.entries(cases)) {
    const all = three.map((b, i) => (change[i] ? timed(b, change[i]) : b));
    assert.deepEqual(verdict(E21, all), ['PASS', want], name);
    assert.deepEqual(verdict(closed, all, fresh), ['PASS', want], name);
  }
  // The same comparisons with E-new as the odd one out.
  for (const [name, x] of [
    ['another campaign', clock(3, { run: other })],
    ['another driver', clock(3, { reference: other })],
    ['a copied record', clock(1)],
    ['a builder as the driver', clock(3, { reference: digest('boot 1') })],
  ])
    assert.deepEqual(
      verdict(closed, three, timed(fresh, x)),
      ['PASS', 'OPEN'],
      'E-new, ' + name,
    );
  // No clock at all, or a malformed one, on any side.
  for (const x of [undefined, null, 42, [], { error: 0.721 }]) {
    const bare = (b) => ({ ...b, plan: { ...b.plan, clock: x } });
    assert.deepEqual(verdict(E21, three.map(bare)), ['PASS', 'OPEN']);
    assert.deepEqual(verdict(E21, [bare(three[0]), ...three.slice(1)]), [
      'PASS',
      'OPEN',
    ]);
    assert.deepEqual(verdict(closed, three, bare(fresh)), ['PASS', 'OPEN']);
  }
});
test('hard failures attribute both sides, metadata drain does not change search goodput', () => {
  for (const key of ['telemetry', 'barrier', 'cache']) {
    const x = decide((d) => {
      d.U.s[key] = d.U.e[key] = 'FAIL';
    });
    assert.equal(x.decision, 'FAIL');
    assert.equal(x.U.fault, 'shared');
  }
  assert.equal(
    decide((d) => {
      d.M.s.rows.find((r) => r.route === 'version').complete = 105000;
      d.M.s.phaseMs = 105000;
      const samples = d.physical.at(-1).windows.M;
      samples.push({
        ...structuredClone(samples.at(-1)),
        t: samples.at(-1).t + 5,
      });
    }).decision,
    'PASS',
  );
  assert.equal(
    decide((d) => {
      d.U.s.sortCases = 0;
    }).decision,
    'OPEN',
  );
});
test('scale cannot reuse full block or a different flavor', () => {
  for (const patch of [
    { flavor: 'other' },
    { comparable: false },
    { block: complete.builds[0].block },
    { host: 'elsewhere' },
    { host: complete.builds[1].host },
    { host: undefined },
  ])
    assert.equal(
      decide((d) => Object.assign(d.points[0], patch)).scale,
      'OPEN',
    );
  // Every point still carries one common root here: that of the full input.
  assert.equal(
    decide((d) => {
      for (const p of d.points) p.plan.root = p.run.root = root;
    }).scale,
    'OPEN',
  );
});
// What `replay-run.mjs --block` leaves for one engine, from the same evidence.
function block(data, side, change = () => {}) {
  const wire = Array.from({ length: 22 }, (_, batch) => ({
    batch,
    items: 50,
    failed: 0,
    attempt: 1,
    start: 4500 * batch,
    end: 4500 * batch + 4000,
  }));
  const out = {};
  for (const phase of ['warm', 'U', 'B', 'M', 'panel']) {
    const { rows, cache } = (data[phase] ?? data.U)[side];
    out[phase] = {
      cache: structuredClone(cache),
      phaseMs: 100000,
      ...(['warm', 'B'].includes(phase)
        ? {}
        : {
            rows: rows.map(({ ordinal, form, route, ...r }) => ({
              ordinal,
              form,
              ...(route ? { route, client: r.client, service: r.service } : {}),
              complete: r.complete,
              start: 98,
              end: 100,
            })),
          }),
      ...(['B', 'M'].includes(phase)
        ? { job: { wall: 100000, valid: 1100, wire: structuredClone(wire) } }
        : {}),
    };
  }
  out.M.mix = {
    intersections: 1,
    quarters: [],
    drain: [],
    sustained: false,
  };
  change(out);
  return out;
}
test('results are recomputed from the raw files of both blocks', async (t) => {
  const home = mkdtempSync(
    fileURLToPath(new URL('./.results-', import.meta.url)),
  );
  t.after(() => rmSync(home, { recursive: true }));
  let n = 0;
  const { report } = m;
  const results = (change, tamper = () => {}) => {
    const dir = join(home, String(n++));
    reserve(dir);
    const data = structuredClone(complete);
    for (const [side, engine] of [
      ['e', 'es'],
      ['s', 'surch'],
    ]) {
      reserve(join(dir, engine));
      persist(
        join(dir, engine),
        engine,
        data.release,
        block(data, side, side === 's' ? change : undefined),
      );
    }
    // Declared summaries are no evidence once the raw files are there.
    for (const phase of ['U', 'B', 'M', 'panel'])
      for (const side of ['e', 's'])
        for (const key of ['rows', 'cache', 'valid', 'wall', 'overlap'])
          delete data[phase][side][key];
    writeFileSync(join(dir, 'evidence.json'), JSON.stringify(data));
    tamper(dir);
    return dir;
  };
  const cli = (script, dir) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL(script, import.meta.url)), '--results', dir],
      {
        env: {
          BENCH_PROFILE: 'reframe',
          REFRAME_RELEASE_SHA: digest(complete.release),
        },
        encoding: 'utf8',
      },
    );
  const good = results();
  for (const script of ['verdict.mjs', 'replay-report.mjs']) {
    const x = cli(script, good);
    assert.equal(x.status, 0, x.stderr);
    assert.deepEqual(readdirSync(good).sort(), [
      'decision.json',
      'decision.md',
      'es',
      'evidence.json',
      'surch',
    ]);
  }
  for (const file of ['decision.json', 'decision.md'])
    assert.equal(statSync(join(good, file)).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(join(good, 'decision.json')));
  assert.equal(saved.decision, 'PASS');
  assert.equal(saved.M.report.search.e.n, 213);
  const text = readFileSync(join(good, 'decision.md'), 'utf8');
  assert.match(text, /Throttled s .*Phase max MiB .*Lifetime peak MiB/);
  assert.equal(
    saved.resources.find((r) => r.phase === 'restore').units.docs,
    P.docs,
  );
  for (const want of [
    /\| Strict gain \(informational\) \| OPEN \|/,
    /\| P4 \| PASS \|/,
    /\| physical \| PASS \|/,
    /\| cleanup \| PASS \|/,
    /\| M C3 \| PASS \|/,
    /\| M P2 \| PASS \|/,
    /\| U \| search \| 213 \| 2 \| 2 \|/,
    /\| panel \| F18 \| 8 \|/,
    /Excluded forms: none/,
  ])
    assert.match(text, want);

  // The directory is an argument, not something read from the command line.
  const pinned = process.env.REFRAME_RELEASE_SHA;
  process.env.REFRAME_RELEASE_SHA = digest(complete.release);
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    for (const [change, code, check] of [
      [(o) => {}, 0, (r) => r.decision === 'PASS'],
      [(o) => (o.B.job.wall = 100001), 1, (r) => r.B.P2 === 'FAIL'],
      [
        (o) => (o.M.cache.after.request_cache_hits = 9),
        1,
        (r) => r.M.C3 === 'FAIL',
      ],
      [
        (o) => o.U.rows.forEach((r) => (r.service *= 2)),
        1,
        (r) => r.U.P1 === 'FAIL',
      ],
      [(o) => o.panel.rows.pop(), 3, (r) => r.decision === 'OPEN'],
      // The counted overlap comes from the rows, whatever the block declares.
      [
        (o) => o.M.rows.forEach((r) => (r.start = r.end = 109999)),
        3,
        (r) => r.decision === 'OPEN',
      ],
      // A job cannot end before its last batch.
      [(o) => (o.B.job.wall = 90000), 3, (r) => r.decision === 'OPEN'],
      [(o) => o.B.job.wire.pop(), 3, (r) => r.decision === 'OPEN'],
    ]) {
      const dir = results(change);
      assert.equal(report('--results', dir), code, String(change));
      assert.ok(
        check(JSON.parse(readFileSync(join(dir, 'decision.json')))),
        String(change),
      );
    }
    for (const tamper of [
      (dir) => rmSync(join(dir, 'surch/block.json')),
      (dir) => rmSync(join(dir, 'es/cache-stats.json')),
      (dir) =>
        writeFileSync(
          join(dir, 'es/requests.ndjson'),
          readFileSync(join(dir, 'es/requests.ndjson'), 'utf8').replace(
            '"service":1',
            '"service":9',
          ),
        ),
      // Two directories of one engine are no comparison.
      (dir) => {
        for (const file of readdirSync(join(dir, 'es')))
          writeFileSync(
            join(dir, 'surch', file),
            readFileSync(join(dir, 'es', file)),
          );
      },
    ]) {
      const dir = results(undefined, tamper);
      assert.equal(report('--results', dir), 2, String(tamper));
      assert.ok(!readdirSync(dir).includes('decision.json'));
    }
    assert.equal(report('--results'), 2);
  } finally {
    Object.assign(console, { log, error });
    if (pinned === undefined) delete process.env.REFRAME_RELEASE_SHA;
    else process.env.REFRAME_RELEASE_SHA = pinned;
  }
});
test('every decision fits its published schema', async () => {
  for (const x of [
    decide(),
    decide((d) => (d.U.s.errors = 1)),
    decide((d) => delete d.receipt),
    decide((d) => (d.points = null)),
    decide(undefined, await evidence({ exclude: 'F5' })),
    decide(undefined, await evidence({ exclude: 'csv' })),
  ])
    assert.deepEqual(
      JSON.parse(artifact('decision.json', x)),
      JSON.parse(JSON.stringify(x)),
    );
});
test('closed failure requires an independent comparable E-new', () => {
  const { audit } = reference('FAIL'),
    all = builds([600, 601, 602]);
  const ref = {
    ...builds([690])[0],
    audit: audit.id,
    slot: 'E-new',
    block: 'fresh',
    host: 'new',
  };
  assert.equal(m.indexing(audit, all, ref).P4, 'PASS');
  // An unsigned or unproved failure opens no replacement.
  for (const change of [
    { reviewer: null },
    { failure: { ...audit.failure, evidence: undefined } },
  ]) {
    const { id: _, ...body } = { ...audit, ...change };
    const open = { ...body, id: digest(body) };
    assert.equal(
      m.indexing(open, all, { ...ref, audit: open.id }).P4,
      'OPEN',
      JSON.stringify(change),
    );
  }
  for (const change of [
    { flavor: 'small' },
    { comparable: false },
    { block: 'b0' },
    { host: 'h2' },
  ])
    assert.equal(m.indexing(audit, all, { ...ref, ...change }).P4, 'OPEN');
});
test('sparse routes stay visible without a speed gate', () => {
  const { plan, e, s } = complete.U;
  const result = m.latency(
    plan,
    e.rows,
    s.rows.map((r) => (r.route === 'agg' ? { ...r, service: 500 } : r)),
  );
  assert.equal(result.P1, 'PASS');
  for (const [route, n] of [
    ['GET', 48],
    ['id', 21],
    ['agg', 11],
  ]) {
    const row = result.report[route];
    assert.equal(row.status, 'N/A');
    assert.equal(row.s.n, n);
  }
});
