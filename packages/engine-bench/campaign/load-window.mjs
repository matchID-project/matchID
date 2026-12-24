import { check, digest, P } from './reframe.mjs';
import { verify } from './phase-gate.mjs';
import { batches } from './link-client.mjs';
import { cacheReady, uncachedLeg } from './timed-search.mjs';
export function overlap(search, bulk) {
  let intersections = 0;
  for (const s of search)
    for (const b of bulk)
      if (Math.max(s.start, b.start) < Math.min(s.end, b.end)) intersections++;
  const quarters = Array.from({ length: 4 }, (_, i) =>
    [search, bulk].map(
      (rows) =>
        rows.filter((r) => r.end >= 25000 * i && r.end < 25000 * (i + 1))
          .length,
    ),
  );
  return {
    intersections,
    quarters,
    sustained: quarters.every((q) => q.every(Boolean)),
  };
}
export async function interactive(io, calls, origin) {
  const pending = new Set(),
    handles = new Map(),
    rows = [],
    missed = [],
    all = new Set();
  try {
    for (const c of calls) {
      await io.until(origin + c.offset);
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
        const r = await io.request(c, prior?.id, AbortSignal.timeout(10000));
        const complete = io.now() - origin;
        if (r.cursor) {
          all.add(r.cursor);
          if (c.chain !== undefined)
            handles.set(c.chain, { id: r.cursor, at: complete });
        }
        check(r.ok && complete - c.offset <= 10000 && complete <= 110000);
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
          start: r.start,
          end: r.end,
        });
      })();
      pending.add(task);
      task.then(
        () => pending.delete(task),
        () => {},
      );
    }
    await Promise.all(pending);
    if (missed.length) throw Object.assign(Error('missed issue'), { missed });
    return rows.sort((a, b) => a.ordinal - b.ordinal);
  } finally {
    await Promise.allSettled(pending);
    await io.close([...all]);
  }
}
export async function barrier(io, before) {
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
  const cache = uncachedLeg(io.engine, before, await io.cache());
  check(cache.valid, 'cache evidence');
  await io.seal();
  await io.reset();
  check(await io.fresh());
  return { before: cache.before, after: cache.after };
}
export async function block(io, plan, receipt, release) {
  check(digest(plan) === release.pins.plan);
  const forms = verify(receipt, release, ['csv']);
  const blocked = new Set(
    plan.calls
      .filter((c) => c.chain !== undefined && !forms.includes(c.form))
      .map((c) => c.chain),
  );
  const calls = plan.calls.filter(
    (c) =>
      (c.form === 'version' || forms.includes(c.form)) && !blocked.has(c.chain),
  );
  const base = io.now(),
    out = {};
  let offset = 0;
  try {
    for (const phase of ['warm', 'U', 'B', 'M', 'panel']) {
      const start = base + offset;
      await io.until(start);
      const deadline = start + 1000 * P.block[phase];
      await io.arm(phase);
      const before = await io.cache();
      check(cacheReady(io.engine, before), 'cache evidence');
      const origin = io.now();
      if (phase === 'warm') await io.warm();
      else if (phase === 'panel') {
        for (let i = 0; i < 8; i++)
          for (const f of forms.filter((x) => P.forms.includes(x))) {
            check(io.now() - origin < 120000);
            await io.direct(f, i);
          }
      } else {
        const [rows, job] = await Promise.all([
          phase === 'B' ? null : interactive(io, calls, origin),
          phase === 'U' ? null : io.upload(plan.csv, origin),
        ]);
        if (job) {
          batches(job.wire);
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
        out[phase] = { rows, job, mix };
      }
      check(io.now() <= deadline);
      const cache = await barrier(io, before);
      out[phase] = { ...out[phase], cache };
      offset += (P.block[phase] + 20) * 1000;
      check(io.now() <= base + offset);
    }
    return out;
  } catch (e) {
    await io.cancel();
    throw e;
  }
}
export async function proofs(io, controls, disputes, capacity) {
  const start = io.now();
  check(controls.length === 15 && capacity >= 15 + disputes.length);
  for (const item of [...controls, ...disputes]) {
    check(io.now() - start < 210000);
    await io.prove(item);
  }
  check(io.now() - start <= 210000);
  await io.reconcile();
  check(io.now() - start <= 240000);
}
