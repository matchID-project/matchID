import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { artifact, encode } from './evidence.mjs';
import { check, digest, sha, P } from './reframe.mjs';
import { verify } from './phase-gate.mjs';
import { batches } from './link-client.mjs';
import { materialize } from './u100-plan.mjs';
import { observe, joinQueues, uncached } from './attempts.mjs';
import { cacheReady, uncachedLeg } from './timed-search.mjs';
export function overlap(search, bulk) {
  for (const r of [...search, ...bulk])
    check(
      Number.isFinite(r.start) &&
        Number.isFinite(r.end) &&
        r.start >= 0 &&
        r.end >= r.start,
      'interval',
    );
  let intersections = 0;
  for (const s of search)
    for (const b of bulk)
      if (Math.max(s.start, b.start) < Math.min(s.end, b.end)) intersections++;
  const completed = (from, to) =>
    [search, bulk].map(
      (rows) => rows.filter((r) => r.end >= from && r.end < to).length,
    );
  const quarters = Array.from({ length: 4 }, (_, i) =>
    completed(25000 * i, 25000 * (i + 1)),
  );
  return {
    intersections,
    quarters,
    // Completions after admission stops at 100 s.
    drain: completed(100000, Infinity),
    sustained: quarters.every((q) => q.every(Boolean)),
  };
}
// Rejects as soon as the signal aborts, with the reason of the abort.
function aborted(signal) {
  const fault = new Promise((_, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  fault.catch(() => {});
  return fault;
}
export async function interactive(
  io,
  calls,
  origin,
  signal = new AbortController().signal,
) {
  let failure;
  const fault = aborted(signal);
  const pending = new Set(),
    handles = new Map(),
    rows = [],
    missed = [],
    all = new Set();
  try {
    for (const c of calls) {
      await Promise.race([io.until(origin + c.offset), fault]);
      if (failure) throw failure;
      const sent = io.now() - origin,
        prior = handles.get(c.chain);
      check(sent >= c.offset);
      // Dispatch never waits for a response. A call that cannot be issued is
      // counted, never sent, and invalidates the leg once traffic has drained.
      const reason =
        sent >= 100000
          ? 'late'
          : pending.size >= 32
            ? 'ceiling'
            : c.form !== 'scroll'
              ? null
              : !prior
                ? 'orphan'
                : sent - prior.at >= 60000
                  ? 'expired'
                  : null;
      if (reason) {
        missed.push({ ordinal: c.ordinal, reason });
        continue;
      }
      const task = (async () => {
        const r = await io.request(
          c,
          prior?.id,
          AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        );
        const complete = io.now() - origin;
        if (r.cursor) {
          all.add(r.cursor);
          if (c.chain !== undefined)
            handles.set(c.chain, { id: r.cursor, at: sent });
        }
        check(r.ok && complete - c.offset <= 10000 && complete <= 110000);
        check(
          Number.isFinite(r.start) &&
            Number.isFinite(r.end) &&
            sent <= r.start - origin &&
            r.start <= r.end &&
            r.end - origin <= complete,
          'service time',
        );
        rows.push({
          route: c.route,
          form: c.form,
          ordinal: c.ordinal,
          scheduled: c.offset,
          sent,
          complete,
          lag: sent - c.offset,
          client: complete - c.offset,
          service: r.end - r.start,
          start: r.start - origin,
          end: r.end - origin,
        });
      })();
      pending.add(task);
      task.then(
        () => pending.delete(task),
        (e) => {
          pending.delete(task);
          failure ??= e;
        },
      );
    }
    await Promise.race([Promise.all(pending), fault]);
    if (failure) throw failure;
    if (missed.length) throw Object.assign(Error('missed issue'), { missed });
    return rows.sort((a, b) => a.ordinal - b.ordinal);
  } finally {
    await Promise.allSettled(pending);
    await io.close([...all]);
  }
}
export async function barrier(io, before, finish, timing) {
  const x = await io.drain();
  for (const k of [
    'upstream',
    'clients',
    'jobs',
    'retries',
    'cursors',
    'gaps',
    'errors',
    'misses',
  ])
    check(x[k] === 0);
  check(x.reconciled && x.isolated);
  if (finish) await finish();
  const cache = uncachedLeg(io.engine, before, await io.cache());
  check(cache.valid, 'cache evidence');
  await io.seal(timing);
  await io.reset();
  check(await io.fresh());
  return { before: cache.before, after: cache.after };
}
// An observer fault aborts the phase through its controller.
async function readers(io, controller) {
  const reads = [],
    stop = new AbortController(),
    signal = AbortSignal.any([controller.signal, stop.signal]);
  await Promise.all(
    ['jobs', 'chunks'].map(
      (queue) =>
        new Promise((resolve, reject) => {
          const r = observe(io.redis(queue, signal), queue, resolve, signal);
          r.catch((e) => {
            controller.abort(e);
            reject(e);
          });
          reads.push(r);
        }),
    ),
  );
  return async (job) => {
    stop.abort();
    const [jobs, chunks] = await Promise.all(reads);
    joinQueues(jobs, chunks, job.parent, job.wire);
  };
}
export async function block(io, plan, receipt, release) {
  check(digest(plan) === release.pins.plan && typeof io.redis === 'function');
  const forms = verify(receipt, release, ['csv']);
  const { bytes, key } = await io.seed(plan);
  const data = materialize(plan, bytes, key);
  const search = uncached('/' + io.index + '/_search');
  const blocked = new Set(
    plan.calls
      .filter((c) => c.chain !== undefined && !forms.includes(c.form))
      .map((c) => c.chain),
  );
  const calls = plan.calls
    .map((c) => ({ ...c, body: data.calls[c.ordinal] }))
    .filter(
      (c) =>
        (c.form === 'version' || forms.includes(c.form)) &&
        !blocked.has(c.chain),
    );
  const base = io.now(),
    out = {};
  let offset = 0,
    controller,
    users;
  try {
    for (const phase of ['warm', 'U', 'B', 'M', 'panel']) {
      const start = base + offset;
      await io.until(start);
      const deadline = start + 1000 * P.block[phase];
      await io.arm(phase);
      const before = await io.cache();
      check(cacheReady(io.engine, before), 'cache evidence');
      controller = new AbortController();
      const finish = ['B', 'M'].includes(phase)
        ? await readers(io, controller)
        : null;
      const origin = io.now();
      let end;
      if (phase === 'warm') {
        const result = await io.warm(search);
        check(result?.ok === true && result.path === search, 'warm');
      } else if (phase === 'panel') {
        const rows = [];
        for (let i = 0; i < 8; i++)
          for (const f of P.forms.filter((x) => forms.includes(x))) {
            const start = io.now() - origin;
            check(start < 120000);
            const result = await io.direct(f, i, search);
            const end = io.now() - origin;
            check(
              result?.ok === true &&
                result.path === search &&
                result.cold === (i === 0),
              'panel',
            );
            check(end <= 120000, 'panel overrun');
            // The place in the full panel, whatever forms are excluded.
            const ordinal = i * P.forms.length + P.forms.indexOf(f);
            rows.push({ ordinal, form: f, start, end });
          }
        out[phase] = { rows };
      } else {
        const { signal } = controller;
        users = phase === 'B' ? null : interactive(io, calls, origin, signal);
        const upload = async () => io.upload(data.csv, origin, signal);
        // The first fault of either stream or of an observer ends the phase.
        const [rows, job] = await Promise.race([
          Promise.all([users, phase === 'U' ? null : upload()]),
          aborted(signal),
        ]);
        // The mixed clock stops when both streams finish. Job wall alone
        // excludes any interactive tail. Leave validation outside the clock.
        end = io.now();
        if (job) {
          job.wire = job.wire.map((b) => ({
            ...b,
            start: b.start - origin,
            end: b.end - origin,
          }));
          batches(job.wire, io.index);
          check(job.wall <= 150000 && job.valid === 1100);
        }
        const mix =
          phase === 'M'
            ? overlap(
                rows.filter((r) => ['POST', 'GET'].includes(r.route)),
                job.wire,
              )
            : null;
        if (mix) check(mix.intersections > 0);
        out[phase] = { rows, job, mix, phaseMs: end - origin };
      }
      check(io.now() <= deadline);
      const cache = await barrier(
        io,
        before,
        finish && (() => finish(out[phase].job)),
        { phase, origin, end: end ?? io.now() },
      );
      out[phase] = { ...out[phase], cache };
      offset += (P.block[phase] + 20) * 1000;
      check(io.now() <= base + offset);
    }
    return out;
  } catch (e) {
    controller?.abort(e);
    // Admission has stopped and live cursors are closed before the stack goes.
    await Promise.allSettled([users]);
    await io.cancel();
    throw e;
  }
}
// Claimed before any traffic. An empty directory is a block without evidence.
export function reserve(dir) {
  mkdirSync(dir, { mode: 0o700 });
}
// The raw rows and counter pairs the offline decision reads. Every byte goes
// through the evidence allowlist. `block.json` comes last and pins the rest.
export function persist(dir, engine, release, out) {
  const rows = ['U', 'M', 'panel'].flatMap((phase) =>
    out[phase].rows.map((r) => ({ phase, ...r })),
  );
  const wire = ['B', 'M'].flatMap((phase) =>
    out[phase].job.wire.map(
      ({ batch, items, failed, attempt, start, end }) => ({
        phase,
        batch,
        items,
        failures: failed,
        attempt,
        start,
        end,
      }),
    ),
  );
  const counters = (x) =>
    Object.fromEntries(
      Object.entries(x).filter(([k]) => /^(request|query)_cache_/.test(k)),
    );
  const name = engine === 'es' ? 'ES' : engine;
  const files = {
    'requests.ndjson': encode(rows),
    'batches.ndjson': encode(wire),
    'cache-stats.json': artifact('cache-stats.json', {
      engine: name,
      legs: Object.fromEntries(
        Object.entries(out).map(([phase, { cache }]) => [
          phase,
          { before: counters(cache.before), after: counters(cache.after) },
        ]),
      ),
    }),
  };
  const job = ({ wall, valid }) => ({ wall, valid });
  const { intersections, quarters, drain, sustained } = out.M.mix;
  files['block.json'] = artifact('block.json', {
    engine: name,
    release: digest(release),
    phaseMs: Object.fromEntries(
      ['U', 'B', 'M'].map((phase) => [phase, out[phase].phaseMs]),
    ),
    B: job(out.B.job),
    M: {
      ...job(out.M.job),
      overlap: intersections,
      quarters,
      drain,
      sustained,
    },
    files: Object.fromEntries(
      Object.entries(files).map(([k, bytes]) => [k, sha(bytes)]),
    ),
  });
  for (const [file, bytes] of Object.entries(files))
    writeFileSync(join(dir, file), bytes, {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
}
export async function proofs(io, controls, disputes, capacity) {
  const start = io.now();
  check(
    controls.length === 15 && Number.isSafeInteger(capacity) && capacity >= 15,
  );
  let resolved = 0;
  for (const item of [...controls, ...disputes].slice(0, capacity)) {
    check(io.now() - start < 210000);
    const r = await io.prove(item);
    if (resolved < 15) check(r === 'PASS');
    if (r === 'PASS') resolved++;
  }
  check(io.now() - start <= 210000);
  await io.reconcile();
  check(io.now() - start <= 240000);
  return {
    status: resolved === 15 + disputes.length ? 'PASS' : 'OPEN',
    unresolved: 15 + disputes.length - resolved,
  };
}
