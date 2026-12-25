import { diagnostics } from './monthly.fixture.mjs';
import { manifest } from './physical.fixture.mjs';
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
      ...diagnostics(wall),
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
const counters = (engine) => ({
  request_cache_hits: 3,
  ...(engine === 'es'
    ? {
        query_cache_hits: 1,
        request_cache_enabled: false,
        query_cache_enabled: false,
      }
    : {}),
});
// Complete evidence for one release. An excluded form is unsupported on surch
// in Phase 0 and absent from every measured row, as the runner omits it.
async function evidence({
  exclude,
  owner = root,
  walls = [650, 655, 660],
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
          polls: [{ start: wall - 1, end: wall, status: 'success' }],
          counts: x.run.counts.map((c) => ({ ...c, docs: target })),
        },
      };
    }),
  );
  data.physical = [
    ...[...data.builds, ...data.points].map(({ block }) => manifest({ block })),
    manifest({ serving: true, engine: 'ES', block: 'serve-es' }),
    manifest({ serving: true, block: 'serve-surch' }),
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
const gates = [
  'restoreE',
  'restoreS',
  'mirror',
  'cleanup',
  'offline',
];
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
test('ordered walks are required only on eligible surch cases', () => {
  for (const phase of ['U', 'M', 'panel']) {
    const set = (side, sortCases, walkDelta) => (d) =>
      Object.assign(d[phase][side], { sortCases, walkDelta });
    for (const [side, cases, delta, want] of [
      ['s', 1, 0, 'OPEN'],
      ['s', 1, undefined, 'OPEN'],
      ['s', undefined, 1, 'OPEN'],
      ['s', 0, 0, 'OPEN'],
      ['s', 0, undefined, 'OPEN'],
      ['e', complete[phase].e.sortCases, 0, 'PASS'],
    ])
      assert.equal(decide(set(side, cases, delta)).decision, want);
  }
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
      x.run.polls = [{ start: 200, end: 210, status: 'success' }];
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
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  // A proved but large uncertainty overlaps the reference bound.
  assert.deepEqual(
    status((b) => ({
      plan: { ...b.plan, clock: { error: 100, proof: root } },
      run: { ...b.run, error: 100 },
    })),
    ['PASS', 'OPEN'],
  );
});

import { readFileSync } from 'node:fs';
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
  ])
    assert.equal(
      decide((d) => Object.assign(d.points[0], patch)).scale,
      'OPEN',
    );
});
test('results directory recomputes from raw phase rows and publishes both reports', (t) => {
  const dir = mkdtempSync('./.results-');
  t.after(() => rmSync(dir, { recursive: true }));
  const data = structuredClone(complete);
  for (const phase of ['U', 'M', 'panel'])
    for (const side of ['e', 's']) {
      const x = data[phase][side];
      writeFileSync(
        join(dir, phase + '-' + side + '.ndjson'),
        x.rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      delete x.rows;
    }
  writeFileSync(join(dir, 'evidence.json'), JSON.stringify(data));
  for (const script of ['verdict.mjs', 'replay-report.mjs']) {
    const x = spawnSync(process.execPath, [script, '--results', dir], {
      env: {
        BENCH_PROFILE: 'reframe',
        REFRAME_RELEASE_SHA: digest(data.release),
      },
    });
    assert.equal(x.status, 0, String(x.stderr));
    assert.match(readFileSync(join(dir, 'decision.md'), 'utf8'), /Strict gain/);
    assert.equal(
      JSON.parse(readFileSync(join(dir, 'decision.json'))).decision,
      'PASS',
    );
  }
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
