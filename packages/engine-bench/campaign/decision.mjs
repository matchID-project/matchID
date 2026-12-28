import { closedFailure, verifiedReference } from './es-audit.mjs';
import { artifact } from './evidence.mjs';
import { overlap } from './load-window.mjs';
import { join } from 'node:path';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { plan as generate } from './u100-plan.mjs';
import { P, check, digest, hash, sha } from './reframe.mjs';
import { verify } from './phase-gate.mjs';
import { producer } from './monthly.mjs';
import { coverage } from './comparison.mjs';
import { uncachedLeg } from './timed-search.mjs';
import { gate as physicalGate } from './physical.mjs';
import { rates, resourceTable } from './phase-resources.mjs';
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => sorted(xs)[1];
const status = (ok) => (ok ? 'PASS' : 'FAIL');
const attempt = (work, fallback) => {
  try {
    return work();
  } catch {
    return fallback;
  }
};
// clockError() reads one build at a time. Only this comparison refuses a record
// copied from one slot to another, or builders measured against two drivers.
function clocks(builders) {
  const values = (k) => new Set(builders.map((b) => b.plan.clock?.[k])),
    boots = values('builder'),
    references = values('reference');
  return (
    values('run').size === 1 &&
    boots.size === builders.length &&
    references.size === 1 &&
    !boots.has([...references][0])
  );
}
export function indexing(audit, builds, reference) {
  const open = { P4: 'OPEN', strict: 'OPEN', dispersion: 'not measured' };
  const { id, ...body } = audit;
  if (
    audit.run !== 'E21' ||
    id !== digest(body) ||
    !hash(audit.root) ||
    builds.length !== 3
  )
    return open;
  let e;
  if (verifiedReference(audit)) e = audit;
  else if (
    closedFailure(audit) &&
    reference?.slot === 'E-new' &&
    reference.audit === id &&
    reference.comparable === true &&
    reference.flavor === 'PRO2-L' &&
    reference.block &&
    reference.host &&
    builds.every(
      (x) => x.host !== reference.host && x.block !== reference.block,
    ) &&
    !reference.plan.subset &&
    reference.plan.root === audit.root
  )
    e = producer(reference.run, reference.plan);
  else return open;
  if (
    !['S-A', 'S-B', 'S-C'].every((slot) =>
      builds.some((b) => b.slot === slot),
    ) ||
    ['host', 'block'].some(
      (k) => new Set(builds.map((b) => b[k]).filter(Boolean)).size !== 3,
    )
  )
    return open;
  if (
    builds.some(
      (b) =>
        b.plan.root !== audit.root ||
        b.plan.subset ||
        b.comparable !== true ||
        b.flavor !== 'PRO2-L',
    )
  )
    return open;
  const s = builds.map((b) => producer(b.run, b.plan)),
    walls = s.map((b) => b.wall),
    rates = walls.map((w) => P.docs / w),
    mean = walls.reduce((a, b) => a + b) / 3;
  const range = Math.max(...walls) - Math.min(...walls),
    sd = Math.sqrt(walls.reduce((a, b) => a + (b - mean) ** 2, 0) / 2),
    spread = range / median(walls);
  const ratio = median(rates) / (P.docs / e.wall);
  return {
    ...open,
    P4: status(ratio >= 1),
    strict:
      ratio < 1
        ? 'FAIL'
        : ratio > 1 &&
            spread <= 0.05 &&
            e.L > 0 &&
            e.L <= e.wall &&
            s.every((x) => x.U !== null && x.U < e.L) &&
            // E-new is a fourth builder when its own run gives the bound.
            clocks(e === audit ? builds : [...builds, reference])
          ? 'PASS'
          : 'OPEN',
    ratio,
    ratios: walls.map((w) => e.wall / w),
    es: { n: 1, wall: e.wall, rate: P.docs / e.wall },
    surch: {
      n: 3,
      walls,
      rates,
      mean,
      median: median(walls),
      range,
      sd,
      cv: sd / mean,
      spread,
    },
  };
}
export function scaling(points, full = []) {
  if (
    points.length !== 9 ||
    points.some(
      (p) =>
        p.flavor !== 'PRO2-L' ||
        p.comparable !== true ||
        !p.host ||
        // The same host as the full build of this slot, on another Block and
        // with another input.
        full.find((x) => x?.slot === p.slot)?.host !== p.host ||
        full.some(
          (x) => x && (x.block === p.block || x.plan.root === p.plan.root),
        ),
    ) ||
    new Set(points.map((x) => x.block)).size !== 9 ||
    new Set(points.map((x) => x.plan.root)).size !== 1 ||
    new Set(points.map((x) => x.plan.target)).size !== 1
  )
    return 'OPEN';
  const rates = [1, 8, 30].map((w) =>
    ['S-A', 'S-B', 'S-C'].map((slot) => {
      const x = points.find((p) => p.slot === slot && p.plan.threads === w);
      check(x?.plan.subset && x.block && x.run.log > 0);
      return x.plan.target / producer(x.run, x.plan).wall;
    }),
  );
  return status(
    median(rates[0]) <= median(rates[1]) &&
      median(rates[1]) <= median(rates[2]),
  );
}
function distribution(rows, key) {
  const x = sorted(rows.map((r) => r[key]));
  check(x.length && x.every((t) => Number.isFinite(t) && t >= 0));
  return [50, 95, 99].map((p) => x[Math.ceil((p * x.length) / 100) - 1]);
}
export function latency(plan, e, s) {
  // The runner's own deadline, checked again on the raw rows.
  check(
    [...e, ...s].every(
      (r) =>
        Number.isFinite(r.complete) && r.complete >= 0 && r.complete <= 110000,
    ),
  );
  const search = (x) => ['GET', 'POST'].includes(x.route);
  const rows = plan.filter(search);
  const classes = { search };
  for (const route of ['POST', 'GET', 'id', 'agg'])
    classes[route] = (x) => x.route === route;
  for (const f of new Set(rows.map((r) => r.form)))
    classes[f] = (x) => search(x) && x.form === f;
  const report = {};
  for (const [name, filter] of Object.entries(classes)) {
    const expected = plan.filter(filter),
      n = expected.length;
    const gate = ['search', 'POST'].includes(name) || n >= 100;
    if (gate && n < 100) return { P1: 'OPEN' };
    // An exclusion can empty a sparse route. It then has no percentile.
    if (!n) continue;
    const [a, b] = [e, s].map((side) => {
      const actual = side.filter(filter);
      check(
        actual.length === n &&
          expected.every((x) =>
            actual.some(
              (y) =>
                x.ordinal === y.ordinal &&
                x.route === y.route &&
                x.form === y.form,
            ),
          ),
      );
      return {
        client: distribution(actual, 'client'),
        service: distribution(actual, 'service'),
        n,
      };
    });
    report[name] = {
      e: a,
      s: b,
      status: gate
        ? status(['client', 'service'].every((k) => b[k][1] <= 1.05 * a[k][1]))
        : 'N/A',
    };
  }
  const wall = (side) =>
    Math.max(100000, ...side.filter(search).map((r) => r.complete));
  return {
    P1: status(
      wall(s) <= wall(e) &&
        Object.values(report).every((r) => r.status !== 'FAIL'),
    ),
    report,
  };
}
const lifecycle = ['restoreE', 'restoreS', 'mirror', 'cleanup', 'offline'];
// One leg of the serving block. Returns its gates and fills `out` as it goes.
function leg(phase, { e, s, plan, parity, business }, context, out) {
  const { forms, schedule, walked } = context,
    gates = [];
  if (phase === 'U' || phase === 'M')
    check(digest(plan) === digest(schedule.calls));
  if (phase === 'B')
    check(
      plan.length === 1100 &&
        plan.every((r, i) => r.form === 'csv' && r.ordinal === i + 1),
    );
  if (phase === 'panel')
    check(
      plan.length === 144 &&
        P.forms.every((f) => plan.filter((r) => r.form === f).length === 8),
    );
  const blocked = new Set(
    plan
      .filter((c) => c.chain !== undefined && !forms.includes(c.form))
      .map((c) => c.chain),
  );
  const rows = plan.filter(
    (r) =>
      (r.form === 'version' || forms.includes(r.form)) && !blocked.has(r.chain),
  );
  out.planned = rows.length;
  out.omitted = plan.length - rows.length;
  const legs = [
    ['es', e],
    ['surch', s],
  ];
  const failures = legs.filter(([engine, x]) => {
    const { before, after } = x.cache ?? {};
    return (
      [x.telemetry, x.cache, x.barrier].includes('FAIL') ||
      x.errors > 0 ||
      x.retries > 0 ||
      [before, after].some(
        (y) =>
          y?.request_cache_enabled === true || y?.query_cache_enabled === true,
      ) ||
      [
        'request_cache_hits',
        ...(engine === 'es' ? ['query_cache_hits'] : []),
      ].some(
        (k) =>
          Number.isSafeInteger(before?.[k]) &&
          Number.isSafeInteger(after?.[k]) &&
          after[k] > before[k],
      )
    );
  });
  if (failures.length) {
    out.fault = failures.length === 2 ? 'shared' : failures[0][0];
    out.C3 = 'FAIL';
    // No speed or parity is read from a failed leg.
    return ['FAIL'];
  }
  for (const [engine, side] of legs) {
    // Recomputed from the counter pair. A declared verdict is no evidence.
    check(
      uncachedLeg(engine, side.cache?.before, side.cache?.after).valid &&
        side.telemetry === 'PASS' &&
        side.barrier === 'PASS',
    );
    check(side.errors === 0 && side.retries === 0);
  }
  if (phase !== 'B')
    for (const side of [e, s]) {
      const actual = new Map(side.rows.map((x) => [x.ordinal, x.form]));
      check(
        actual.size === rows.length &&
          side.rows.length === rows.length &&
          rows.every((x) => actual.get(x.ordinal) === x.form),
      );
      // F7 sorts by date. Phase 0 says whether that is a proved walk case.
      const walks = walked
        ? side.rows.filter((r) => r.form === 'F7').length
        : 0;
      check(side.sortCases === walks);
      if (side === s && walks)
        check(Number.isSafeInteger(side.walkDelta) && side.walkDelta > 0);
    }
  if (phase === 'M') check(e.overlap > 0 && s.overlap > 0);
  out.C3 = 'PASS';
  out.parity = {};
  const compare = (form, n) => {
    const cases = parity[form];
    const result =
      ['F6', 'F16', 'F17'].includes(form) && cases.includes('FAIL')
        ? 'FAIL'
        : coverage(n, cases);
    out.parity[form] = { n, status: result };
    gates.push(result);
  };
  for (const form of new Set(rows.map((x) => x.form)))
    compare(form, rows.filter((r) => r.form === form).length);
  if (phase === 'M') compare('csv', 1100);
  if (['U', 'M'].includes(phase)) {
    Object.assign(out, latency(rows, e.rows, s.rows));
    gates.push(out.P1);
  }
  if (['B', 'M'].includes(phase)) {
    check(
      [e, s].every((x) => x.valid === 1100 && x.wall > 0 && x.wall <= 150000),
    );
    out.P2 = status(s.wall <= e.wall && business === true);
    gates.push(out.P2);
  }
  return gates;
}
// A phase time series is not a count of completed work. Join the verified
// workload receipts, including any exclusions, before publishing rates.
function resources(d, result, measured) {
  const builders = [
    ...d.builds,
    ...d.points,
    ...(d.reference ? [d.reference] : []),
  ];
  const rows = [];
  for (const { phase, engine, block, usage } of measured) {
    let name = phase,
      wallSeconds = usage.elapsedSeconds;
    const units = {};
    const build = builders.find((x) => x.block === block);
    let jobRowsPerSecond;
    if (phase === 'build' || phase === 'scale') {
      const run = producer(build.run, build.plan);
      name = build.plan.subset ? 'scale' : 'indexing';
      units.docs = run.docs;
      wallSeconds = run.wall;
      check(
        Math.abs(wallSeconds - usage.elapsedSeconds) <= 1,
        'builder clock mismatch',
      );
    } else if (phase === 'snapshot' || phase === 'restore') {
      units.docs = P.docs;
    } else {
      const leg = result[phase];
      if (leg?.C3 !== 'PASS') continue;
      const side = d[phase][engine === 'surch' ? 's' : 'e'];
      wallSeconds = side.phaseMs / 1000;
      check(
        wallSeconds > 0 && Math.abs(wallSeconds - usage.elapsedSeconds) <= 1,
        'serving clock mismatch',
      );
      if (phase !== 'B') {
        check(side.rows.every((r) => r.complete <= side.phaseMs + 1));
        units.requests = leg.planned;
        units.searches = leg.report.search.e.n;
      }
      if (phase !== 'U') {
        check(
          side.valid === 1100 && side.wall > 0 && side.wall <= side.phaseMs + 1,
        );
        units.rows = side.valid;
        jobRowsPerSecond = (side.valid * 1000) / side.wall;
      }
    }
    rows.push({
      engine,
      phase: name,
      ...(['S-A', 'S-B', 'S-C', 'E-new'].includes(build?.slot) && {
        slot: build.slot,
      }),
      ...(units.docs &&
        build &&
        phase !== 'snapshot' && { writers: build.plan.threads }),
      wallSeconds,
      usage,
      ...(jobRowsPerSecond && { jobRowsPerSecond }),
      ...rates(wallSeconds, units, usage.cpuSeconds),
    });
  }
  return rows;
}

export function decision(d) {
  const result = { decision: 'OPEN', P3: 'OPEN' };
  try {
    const forms = verify(d.receipt, d.release);
    result.forms = forms;
    result.excluded = d.receipt.exclusions;
    result.index = attempt(
      () => indexing(d.release.audit, d.builds, d.reference),
      { P4: 'OPEN', strict: 'OPEN', dispersion: 'not measured' },
    );
    result.scale = attempt(
      () => scaling(d.points, [...d.builds, d.reference]),
      'OPEN',
    );
    const schedule = generate(d.seed, d.release.audit.root);
    check(digest(schedule) === d.release.pins.plan);
    if (!forms.includes('csv')) return result;
    const walked = d.receipt.sorts
      .flat()
      .some((c) => c.field === 'DATE_NAISSANCE_NORM' && c.eligible && c.walk);
    const gates = [result.index.P4, result.scale];
    // Every phase is judged. One failure or gap never hides another.
    for (const phase of ['U', 'B', 'M', 'panel']) {
      const out = {};
      gates.push(
        ...attempt(
          () => leg(phase, d[phase], { forms, schedule, walked }, out),
          ['OPEN'],
        ),
      );
      if (out.planned !== undefined) result[phase] = out;
    }
    const measured = [];
    result.gates = {
      // Sealed again from the raw manifests. A declared status is no evidence.
      physical: attempt(
        () =>
          physicalGate(
            d.physical,
            [
              ...[...d.builds, ...d.points].map(({ block, slot, plan }) => ({
                block,
                engine: 'surch',
                snapshot: slot === 'S-A' && !plan.subset,
              })),
              ...(d.reference
                ? [{ block: d.reference.block, engine: 'ES', snapshot: true }]
                : []),
            ],
            measured,
          ),
        'OPEN',
      ),
      ...Object.fromEntries(
        lifecycle.map((k) => [
          k,
          ['PASS', 'FAIL'].includes(d[k]) ? d[k] : 'OPEN',
        ]),
      ),
    };
    if (result.gates.physical === 'PASS') {
      const rows = attempt(() => resources(d, result, measured), null);
      if (rows) result.resources = rows;
      else result.gates.physical = 'OPEN';
    }
    gates.push(...Object.values(result.gates));
    result.decision = gates.includes('FAIL')
      ? 'FAIL'
      : gates.every((g) => g === 'PASS')
        ? 'PASS'
        : 'OPEN';
  } catch {
    result.decision = 'OPEN';
  }
  return result;
}
// The files of one `replay-run.mjs --block` run, bound to this release.
function raw(dir, engine, release) {
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  const rows = (name) => read(name).trimEnd().split('\n').map(JSON.parse);
  const block = JSON.parse(read('block.json')),
    name = engine === 'es' ? 'ES' : engine;
  check(
    block.engine === name &&
      block.release === digest(release) &&
      Object.keys(block.files).sort().join() ===
        'batches.ndjson,cache-stats.json,requests.ndjson' &&
      Object.entries(block.files).every(([k, pin]) => sha(read(k)) === pin),
  );
  const requests = rows('requests.ndjson'),
    batches = rows('batches.ndjson'),
    stats = JSON.parse(read('cache-stats.json'));
  check(stats.engine === name);
  return (phase) => {
    const mine = requests.filter((r) => r.phase === phase),
      wire = batches.filter((r) => r.phase === phase),
      out = { cache: stats.legs[phase] };
    if (phase !== 'panel') out.phaseMs = block.phaseMs?.[phase];
    if (phase !== 'B') out.rows = mine;
    if (wire.length) {
      out.valid = wire.reduce((n, b) => n + b.items - b.failures, 0);
      // The job cannot be shorter than the batches it sent.
      out.wall =
        block[phase].wall >= Math.max(...wire.map((b) => b.end))
          ? block[phase].wall
          : null;
    }
    if (phase === 'M')
      out.overlap = overlap(
        mine.filter((r) => ['POST', 'GET'].includes(r.route)),
        wire,
      ).intersections;
    return out;
  };
}
function markdown(result) {
  const table = (head, rows) => [
    '| ' + head.join(' | ') + ' |',
    '|' + head.map(() => '---|').join(''),
    ...rows.map((r) => '| ' + r.map((x) => x ?? 'OPEN').join(' | ') + ' |'),
    '',
  ];
  const phases = ['U', 'B', 'M', 'panel'].filter((k) => result[k]);
  const { es, surch } = result.index ?? {};
  return [
    '# Benchmark decision',
    '',
    ...table(
      ['Gate', 'Result'],
      [
        ['Decision', result.decision],
        ['P4', result.index?.P4],
        ['Strict gain (informational)', result.index?.strict],
        ['Scaling', result.scale],
        ['P3', result.P3],
        ...['U', 'B', 'M', 'panel'].map((k) => [k + ' C3', result[k]?.C3]),
        ...['U', 'M'].map((k) => [k + ' P1', result[k]?.P1]),
        ...['B', 'M'].map((k) => [k + ' P2', result[k]?.P2]),
        ...['physical', ...lifecycle].map((k) => [k, result.gates?.[k]]),
      ],
    ),
    'Excluded forms: ' +
      (result.excluded
        ? result.excluded.map((x) => x.form + ' (' + x.reason + ')').join() ||
          'none'
        : 'OPEN'),
    '',
    ...(surch
      ? table(
          ['Index wall (s)', 'ES', 'S median', 'S range', 'S/E rate'],
          [['full', es.wall, surch.median, surch.range, result.index.ratio]],
        )
      : []),
    ...(result.resources ? [resourceTable(result.resources)] : []),
    '## Forms and routes',
    '',
    'Times are the p95 in ms. A dash has no speed to report.',
    '',
    ...table(
      [
        'Phase',
        'Class',
        'n',
        'ES client',
        'S client',
        'ES service',
        'S service',
        'Speed',
        'Parity',
      ],
      phases.flatMap((k) => {
        const { report = {}, parity = {}, fault } = result[k];
        const names = new Set([...Object.keys(report), ...Object.keys(parity)]);
        if (!names.size)
          return [
            [
              k,
              'all',
              result[k].planned,
              ...Array(5).fill('-'),
              fault ? 'fault on ' + fault : 'OPEN',
            ],
          ];
        return [...names].map((name) => {
          const r = report[name];
          return [
            k,
            name,
            r?.e.n ?? parity[name].n,
            ...['client', 'service'].flatMap((t) =>
              ['e', 's'].map((side) => (r ? r[side][t][1] : '-')),
            ),
            r?.status ?? '-',
            parity[name]?.status ?? '-',
          ];
        });
      }),
    ),
  ].join('\n');
}
// Readers see the previous report or the whole new one.
function replace(file, body) {
  const stage = file + '.stage-' + process.pid;
  try {
    writeFileSync(stage, body, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(stage, file);
  } finally {
    rmSync(stage, { force: true });
  }
}
// `report(FILE)` or `report('--results', DIR)`. DIR holds evidence.json and
// the `es` and `surch` output directories of the two serving blocks.
export function report(path, results) {
  try {
    const dir = path === '--results' ? results : null;
    check(path !== '--results' || (typeof dir === 'string' && dir));
    const evidence = JSON.parse(
      readFileSync(dir ? join(dir, 'evidence.json') : path),
    );
    check(
      hash(process.env.REFRAME_RELEASE_SHA) &&
        digest(evidence.release) === process.env.REFRAME_RELEASE_SHA,
    );
    if (dir)
      for (const [side, engine] of [
        ['e', 'es'],
        ['s', 'surch'],
      ]) {
        const measured = raw(join(dir, engine), engine, evidence.release);
        for (const phase of ['U', 'B', 'M', 'panel'])
          Object.assign(evidence[phase][side], measured(phase));
      }
    const result = decision(evidence);
    if (dir) {
      const saved = artifact('decision.json', result) + '\n';
      replace(join(dir, 'decision.md'), markdown(result));
      replace(join(dir, 'decision.json'), saved);
    }
    console.log(JSON.stringify(result));
    return result.decision === 'PASS' ? 0 : result.decision === 'FAIL' ? 1 : 3;
  } catch {
    console.error('Unverified evidence');
    return 2;
  }
}
