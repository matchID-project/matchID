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
import { audit, monthlySettings } from './es-audit.mjs';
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
  if (branch === 'FAIL')
    pins.failure = {
      run: 'E21',
      reason: 'corrupt',
      proof: root,
      reconciled: true,
    };
  const ref = audit(
    branch === 'FAIL' ? { ...trace, continuous: false } : trace,
    pins,
  );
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
    },
  };
}
export function virtual(engine = 'es') {
  let t = 0,
    uploads = 0,
    panel = 0,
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
    warm() {},
    direct(f, i, path) {
      panel++;
      t += 2;
      return { ok: true, cold: i === 0, path };
    },
    request(c, id) {
      if (c.form === 'scroll') check(id === 'cursor-' + c.chain);
      const start = t;
      return {
        ok: true,
        start,
        end: start + 2,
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
    summary: () => ({ uploads, panel, closed, resets }),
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
      images: { producer: { config: root, platform: root } },
      seed: root,
      slots: {},
    };
  for (const name of [...wave.builders.map((b) => b.slot), 'serve', 'driver']) {
    const roots =
      name === 'driver'
        ? ['driver.seed']
        : name === 'serve'
          ? ['base']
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
    images: [
      {
        ...base,
        path: 'producer',
        ...lock.images.producer,
        requires: ['base'],
      },
    ],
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
  const engines = [];
  for (const { phase } of wave.serve.filter((x) =>
    ['E', 'S'].includes(x.phase),
  )) {
    const clock = virtual(phase === 'E' ? 'es' : 'surch');
    const { U, B, M } = await block(clock, work, receipt, release);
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
    });
    verifyPart(part, { identity, root: part.root });
    engines.push({ phase, ...metrics });
  }
  return {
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
