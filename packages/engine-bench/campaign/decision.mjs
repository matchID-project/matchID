import { verifiedReference } from './es-audit.mjs';
import { artifact } from './evidence.mjs';
import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { plan as generate } from './u100-plan.mjs';
import { P, check, digest, hash } from './reframe.mjs';
import { verify } from './phase-gate.mjs';
import { producer } from './monthly.mjs';
import { coverage } from './comparison.mjs';
import { uncachedLeg } from './timed-search.mjs';
import { gate as physicalGate } from './physical.mjs';
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => sorted(xs)[1];
const status = (ok) => (ok ? 'PASS' : 'FAIL');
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
    audit.status === 'FAIL' &&
    audit.failure?.reconciled &&
    hash(audit.failure.proof) &&
    audit.failure.run === 'E21' &&
    ['corrupt', 'lost', 'incompatible'].includes(audit.failure.reason) &&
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
            s.every((x) => x.U !== null && x.U < e.L)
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
        full.some((x) => x?.block === p.block),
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
  check(x.every((t) => Number.isFinite(t) && t >= 0));
  return [50, 95, 99].map((p) => x[Math.ceil((p * x.length) / 100) - 1]);
}
export function latency(plan, e, s) {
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
export function decision(d) {
  const result = { decision: 'OPEN', P3: 'OPEN' };
  try {
    const forms = verify(d.receipt, d.release);
    result.forms = forms;
    result.excluded = d.receipt.exclusions;
    result.index = indexing(d.release.audit, d.builds, d.reference);
    result.scale = scaling(d.points, [...d.builds, d.reference]);
    const schedule = generate(d.seed, d.release.audit.root);
    check(digest(schedule) === d.release.pins.plan);
    const gates = [result.index.P4, result.scale];
    if (!forms.includes('csv')) return result;
    for (const phase of ['U', 'B', 'M', 'panel']) {
      const { e, s, plan } = d[phase];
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
          (r.form === 'version' || forms.includes(r.form)) &&
          !blocked.has(r.chain),
      );
      const out = (result[phase] = {
        planned: rows.length,
        omitted: plan.length - rows.length,
      });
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
              y?.request_cache_enabled === true ||
              y?.query_cache_enabled === true,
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
        result.decision = 'FAIL';
        return result;
      }
      for (const [engine, side] of [
        ['es', e],
        ['surch', s],
      ]) {
        // Recomputed from the counter pair. A declared verdict is no evidence.
        check(
          uncachedLeg(engine, side.cache?.before, side.cache?.after).valid &&
            side.telemetry === 'PASS' &&
            side.barrier === 'PASS',
        );
        check(side.errors === 0 && side.retries === 0);
      }
      if (phase === 'panel' || phase === 'U' || phase === 'M') {
        for (const side of [e, s]) {
          const actual = new Map(side.rows.map((x) => [x.ordinal, x.form]));
          check(
            actual.size === rows.length &&
              side.rows.length === rows.length &&
              rows.every((x) => actual.get(x.ordinal) === x.form),
          );
          const walks = side.rows.filter((r) => r.form === 'F7').length;
          check(side.sortCases === walks);
          check(Number.isSafeInteger(walks) && walks >= 0);
          if (side === s && walks) check(side.walkDelta > 0);
        }
      }
      if (phase === 'M') check(e.overlap > 0 && s.overlap > 0);
      for (const form of new Set(rows.map((x) => x.form))) {
        const n = rows.filter((r) => r.form === form).length;
        const cases = d[phase].parity[form];
        gates.push(
          ['F6', 'F16', 'F17'].includes(form) && cases.includes('FAIL')
            ? 'FAIL'
            : coverage(n, cases),
        );
      }
      if (['U', 'M'].includes(phase)) {
        Object.assign(out, latency(rows, e.rows, s.rows));
        gates.push(out.P1);
      }
      if (['B', 'M'].includes(phase)) {
        check(
          e.valid === 1100 &&
            s.valid === 1100 &&
            e.wall > 0 &&
            s.wall > 0 &&
            e.wall <= 150000 &&
            s.wall <= 150000,
        );
        gates.push(coverage(1100, d[phase].parity.csv));
        out.P2 = status(s.wall <= e.wall && d[phase].business === true);
        gates.push(out.P2);
      }
    }
    // Sealed again from the raw manifests. A declared status is no evidence.
    gates.push(
      physicalGate(d.physical, [
        ...[...d.builds, ...d.points].map(({ block }) => ({
          block,
          engine: 'surch',
        })),
        ...(d.reference ? [{ block: d.reference.block, engine: 'ES' }] : []),
      ]),
    );
    for (const k of [
      'restoreE',
      'restoreS',
      'mirror',
      'cleanup',
      'offline',
    ])
      gates.push(d[k]);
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

export function report(path) {
  try {
    const dir = path === '--results' ? process.argv[3] : null;
    const evidence = JSON.parse(
      readFileSync(dir ? join(dir, 'evidence.json') : path),
    );
    if (dir)
      for (const phase of ['U', 'M', 'panel'])
        for (const side of ['e', 's']) {
          const raw = readFileSync(
            join(dir, phase + '-' + side + '.ndjson'),
            'utf8',
          );
          evidence[phase][side].rows = raw
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line));
        }
    check(
      hash(process.env.REFRAME_RELEASE_SHA) &&
        digest(evidence.release) === process.env.REFRAME_RELEASE_SHA,
    );
    const result = decision(evidence);
    if (dir) {
      const table = [
        '# Benchmark decision',
        '',
        '| Gate | Result |',
        '|---|---|',
        ...Object.entries({
          Decision: result.decision,
          P4: result.index?.P4,
          'Strict gain (informational)': result.index?.strict,
          Scaling: result.scale,
          P3: result.P3,
          'U P1': result.U?.P1,
          'M P1': result.M?.P1,
          'B P2': result.B?.P2,
          'M P2': result.M?.P2,
        }).map(([k, v]) => '| ' + k + ' | ' + (v ?? 'OPEN') + ' |'),
        '',
      ];
      writeFileSync(
        join(dir, 'decision.json'),
        artifact('decision.json', result) + '\n',
        { mode: 0o600 },
      );
      writeFileSync(join(dir, 'decision.md'), table.join('\n'), {
        mode: 0o600,
      });
    }
    console.log(JSON.stringify(result));
    return result.decision === 'PASS' ? 0 : result.decision === 'FAIL' ? 1 : 3;
  } catch {
    console.error('Unverified evidence');
    return 2;
  }
}
