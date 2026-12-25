import { files, deps, root as monthlyRoot } from './audit.fixture.mjs';
import { driver, queues } from './load.fixture.mjs';
import { check, P, digest, sha } from './reframe.mjs';
import { schedule } from './wave.mjs';
import { builderDigest } from './backend-contract.mjs';
import { run } from './phase-0.mjs';
import { verify } from './phase-gate.mjs';
import { assemble } from './release-tree.mjs';
import { fresh, readiness } from './boot-check.mjs';
import { block } from './load-window.mjs';
import { plan } from './u100-plan.mjs';
import { io } from './phase-adapter.fixture.mjs';
import { pathToFileURL } from 'node:url';
import { audit, failureEvidence, monthlySettings } from './es-audit.mjs';
import { files as members, pack, verify as verifyPart } from './handoff.mjs';

// A synthetic handoff is local to this test. It never confers launch authority.
export function reference(branch) {
  const root = monthlyRoot,
    image = { platform: root, config: root };
  const trace = {
    root,
    run: 'E21',
    settings: monthlySettings,
    engine: image,
    producer: image,
    wall: 690.758,
    log: 687,
    terminal: 'success',
    startMs: 0,
    endMs: 690758,
    continuous: true,
    lost: 0,
    failed: 0,
    heap: 62000,
    xms: 62000,
    translog: 'request',
    retries: 0,
    recovered: 0,
    oom: 0,
    quiet: true,
    refreshed: true,
    counts: [1, 31].map((time) => ({ time, docs: P.docs, shards: 1 })),
    host: 'PRO2-L',
    coverage: true,
    engines: ['ES'],
    artifacts: Object.fromEntries(
      ['archive', 'manifest', 'settings', 'counts', 'logs', 'inventory'].map(
        (k) => [k, digest(k)],
      ),
    ),
  };
  const pins = {
    ...trace,
    files,
    deps,
    reviewer: digest('fixture'),
    handoff: digest(trace),
  };
  const observed = branch === 'FAIL' ? { ...trace, continuous: false } : trace;
  if (branch === 'FAIL')
    pins.failure = {
      run: 'E21',
      reason: 'corrupt',
      proof: root,
      reconciled: true,
      evidence: failureEvidence(observed, pins, 'corrupt'),
    };
  const ref = audit(observed, pins);
  check(ref.status === branch);
  return {
    audit: ref,
    snapshot: {
      root,
      run: 'E21',
      generation: root,
      inventory: root,
      count: P.docs,
      shards: 1,
      immutable: true,
      engine: image,
    },
  };
}
export function virtual(engine = 'es') {
  let t = 0,
    uploads = 0,
    panelRows = [],
    closed = 0,
    resets = 0,
    active = false;
  return {
    engine,
    index: 'deces-test',
    seed: driver,
    redis: queues,
    cache: () => ({
      request_cache_hits: 0,
      query_cache_hits: 0,
      request_cache_enabled: false,
      query_cache_enabled: false,
    }),
    now: () => t,
    until: (time) => {
      t = Math.max(t, time);
    },
    arm() {},
    warm: (path) => ({ ok: true, path }),
    direct(f, i, path) {
      panelRows.push({ ordinal: panelRows.length, form: f });
      t += 2;
      return { ok: true, cold: i === 0, path };
    },
    request(c, id) {
      if (c.form === 'scroll') check(id === 'cursor-' + c.chain);
      const start = t;
      t += 2;
      return {
        ok: true,
        start,
        end: t,
        cursor: c.open ? 'cursor-' + (c.chain ?? c.ordinal + 100) : undefined,
      };
    },
    close(ids) {
      closed += ids.length;
    },
    upload(rows, origin) {
      check(!active && rows.length === 1100);
      uploads++;
      active = true;
      return {
        wall: 99000,
        valid: 1100,
        parent: '0',
        wire: Array.from({ length: 22 }, (_, batch) => ({
          batch,
          items: 50,
          failed: 0,
          attempt: 1,
          index: 'deces-test',
          chunk: String(batch),
          start: origin + 4500 * batch,
          end: origin + 4500 * batch + 4000,
        })),
      };
    },
    drain() {
      active = false;
      return {
        upstream: 0,
        clients: 0,
        jobs: 0,
        retries: 0,
        cursors: 0,
        gaps: 0,
        errors: 0,
        misses: 0,
        reconciled: true,
        isolated: true,
      };
    },
    seal() {},
    reset() {
      resets++;
    },
    fresh: () => !active,
    cancel() {
      active = false;
    },
    panelRows,
    summary: () => ({ uploads, panel: panelRows.length, closed, resets }),
  };
}
export async function nativePair(io, pin) {
  const { restore } = await import('./native-restore.mjs');
  check(pin.engine === 'ES');
  const first = await restore(io, pin);
  await io.stop();
  const reopened = await restore(io, pin, first);
  return {
    generation: first.generation,
    restore: first.wall,
    reopen: reopened.wall,
  };
}
export async function simulate(branch, options = {}) {
  const ref = reference(branch),
    wave = schedule(ref.audit, ref.snapshot);
  const root = ref.audit.root,
    work = plan(7, root);
  const pins = {
    release: digest(wave),
    ES: root,
    surch: root,
    backend: builderDigest,
    mapping: root,
    plan: digest(work),
  };
  const receipt = await run(options.io ?? io, pins);
  const release = { pins, exclusions: [], receipt: receipt.id, ...ref };
  verify(receipt, release);
  const slots = {},
    lock = {
      images: {
        producer: { config: root, platform: root },
        engine: { config: root, platform: root },
      },
      seed: root,
      slots: {},
    };
  for (const name of [...wave.builders.map((b) => b.slot), 'serve', 'driver']) {
    const roots =
      name === 'driver'
        ? ['driver.seed']
        : name === 'serve'
          ? ['engine']
          : ['producer'];
    const userData = 'fixture-' + name;
    slots[name] = { roots, userData };
    lock.slots[name] = { roots, userData: sha(userData) };
  }
  const base = { path: 'base', bytes: 1, sha256: root };
  const tree = {
    draft: false,
    missing: [],
    slots,
    files: [base, { ...base, path: 'driver.seed' }],
    images: Object.entries(lock.images).map(([path, pin]) => ({
      ...base,
      path,
      ...pin,
      requires: ['base'],
    })),
  };
  options.mutate?.(tree);
  const roles = assemble(tree, lock);
  await fresh(
    options.list ?? (() => ({ ok: true, keys: [], truncated: false })),
    root,
  );
  for (const slot of Object.keys(roles))
    readiness({
      slot,
      credentials: true,
      heartbeat: 100,
      ready: 290,
      supervised: true,
      hostControls: false,
      disk: 'sbs_5k',
      device: 'data',
      attached: 'data',
      root: 'root',
      mount: '/srv/bench',
      iops: 5000,
      peakBytes: 18e9,
      swap: 0,
      materialized: slot === 'driver',
      ...options.boot,
    });
  check(wave.handoff[1] - wave.handoff[0] === 60);
  if (branch === 'PASS')
    check(wave.serve.find((w) => w.phase === 'reopen').end === 3000);
  const engines = [],
    legs = {};
  const panelPlan = Array.from({ length: 144 }, (_, ordinal) => ({
    ordinal,
    form: P.forms[ordinal % P.forms.length],
  }));
  for (const [phase, plan] of Object.entries({
    U: work.calls,
    B: work.csv.map((x) => ({ ...x, form: 'csv' })),
    M: work.calls,
    panel: panelPlan,
  })) {
    legs[phase] = {
      plan,
      parity: Object.fromEntries(
        [...plan, { form: 'csv' }].map((x) => [x.form, []]),
      ),
    };
    if (phase === 'B' || phase === 'M') legs[phase].business = true;
  }
  for (const { phase } of wave.serve.filter((x) =>
    ['E', 'S'].includes(x.phase),
  )) {
    const clock = virtual(phase === 'E' ? 'es' : 'surch');
    const result = await block(clock, work, receipt, release);
    const { U, B, M } = result;
    for (const [key, leg] of Object.entries(legs)) {
      const { rows = [], job, mix, cache } = result[key];
      const observed = key === 'panel' ? clock.panelRows : rows ?? [];
      const walks = observed.filter((x) => x.form === 'F7').length;
      leg[phase.toLowerCase()] = {
        rows: observed,
        cache,
        telemetry: 'PASS',
        barrier: 'PASS',
        errors: 0,
        retries: 0,
        sortCases: walks,
        walkDelta: walks,
        valid: job?.valid,
        wall: job?.wall,
        overlap: mix?.intersections,
      };
    }
    const metrics = clock.summary();
    check(
      metrics.uploads === 2 &&
        metrics.panel === 144 &&
        metrics.resets === 5 &&
        U.rows.length === 466 &&
        M.rows.length === 466 &&
        M.mix.intersections > 0,
    );
    const identity = {
      host: digest(phase),
      role: 'driver',
      slot: 'driver',
      run: root,
      phase: engines.length,
    };
    const part = pack(identity, {
      ...Object.fromEntries(
        members.driver.map((k) => [k, [{ status: 'OPEN' }]]),
      ),
      requests: U.rows.map(({ ordinal, form, route }) => ({
        ordinal,
        form,
        route,
      })),
      rows: work.csv.map(({ ordinal, batch }) => ({ ordinal, batch })),
      batches: B.job.wire.map(({ batch, items }) => ({ batch, items })),
      parity: [{ status: 'OPEN' }],
      repeat: [{ status: 'OPEN' }],
      terminal: [{ status: 'DONE', end: engines.length }],
    });
    verifyPart(part, { identity, root: part.root });
    engines.push({ phase, ...metrics });
  }
  // No engine oracle is available here. Leave parity and builds open.
  const { decision } = await import('./decision.mjs');
  const verdict = decision({
    release,
    receipt,
    builds: [],
    points: [],
    seed: 7,
    ...legs,
  });
  check(
    Object.entries(legs).every(
      ([phase, leg]) => verdict[phase]?.planned === leg.plan.length,
    ) && verdict.decision === 'OPEN',
  );
  return {
    verdict,
    branch,
    engines,
    roles: Object.keys(roles).length,
    seconds: wave.expiry,
    fixture: true,
    ordering: false,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    check(process.argv[2] === '--fixtures');
    for (const branch of ['PASS', 'FAIL'])
      console.log(JSON.stringify(await simulate(branch)));
  } catch {
    console.error('Fixture rehearsal failed');
    process.exitCode = 2;
  }
}
