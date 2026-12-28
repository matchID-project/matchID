import { P, check, digest, hash, timeline } from './reframe.mjs';
import { epoch, validateArm } from './reaper.mjs';
import { closedFailure, generation, replacementClaim } from './es-audit.mjs';
import { preflight, verify } from './phase-gate.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function schedule(audit, snapshot) {
  const { id, ...body } = audit;
  check(digest(body) === id && audit.run === 'E21' && hash(audit.root));
  const state = audit.status;
  if (state === 'PASS') check(generation(snapshot, audit));
  else check(closedFailure(audit));
  const builders = Object.entries(P.builds)
    .filter(([slot]) => slot !== 'E-new' || state === 'FAIL')
    .map(([slot, [trigger, ...rotation]]) => {
      const windows = [];
      let end = trigger;
      function add(phase, seconds, threads) {
        windows.push({ phase, start: end, end: (end += seconds), threads });
      }
      add('full', 840, 30);
      add('stable', 90);
      if (slot === 'S-A' || slot === 'E-new')
        add('snapshot', slot === 'S-A' ? 240 : 540);
      for (const threads of rotation)
        add('scale', 180 + P.scale[threads], threads);
      add('archive', 210);
      check(end <= 3420);
      return {
        slot,
        trigger,
        windows,
        role: rotation.length ? 'builder' : 'replacement',
      };
    })
    .sort((a, b) => a.trigger - b.trigger);
  return {
    state,
    builders,
    serve: timeline(P, state),
    handoff: P.handoff,
    expiry: P[state].seconds,
    cost: P[state].cost,
  };
}
// The schedule counts seconds from T0. The release, the reaper, its timer and
// the host clock all use Unix seconds. This is the only place that converts.
function from(t0, io) {
  return {
    now: () => io.now() - t0,
    until: (t, signal) => io.until(t0 + t, signal),
    window: (w) => ({ ...w, start: t0 + w.start, end: t0 + w.end }),
    ready: (slots, start, end) => io.ready(slots, t0 + start, t0 + end),
  };
}
// The sealed E-new snapshot, only with the complete audit of its own claim.
function renewed(x, release, sealed) {
  check(
    x?.audit?.run === 'E-new' &&
      x.audit.claim === replacementClaim(release.audit) &&
      x.audit.root === release.audit.root &&
      generation(x.snapshot, x.audit) &&
      x.snapshot.generation === sealed,
    'E-new audit',
  );
  return sealed;
}
export async function wave(io, release, receipt, reaper) {
  verify(receipt, release, release.work);
  const plan = schedule(release.audit, release.snapshot);
  validateArm(reaper.receipt ?? release.arm, reaper.scope);
  check(
    ['run', 'project', 'zone'].every((k) => release[k] === reaper.scope[k]) &&
      release.zone === P.zone &&
      epoch(release.t0) &&
      reaper.scope.expiry === release.t0 + plan.expiry &&
      release.rehearsed === digest(plan) &&
      !reaper.frozen,
  );
  const t = from(release.t0, io);
  // Triggers and expiry are bound to T0. A late start would shift neither.
  check(t.now() <= 5, 'T0');
  await t.until(0);
  if (plan.state === 'FAIL') await io.claimOnce(release.audit.id);
  const controller = new AbortController();
  const snapshots = new Map();
  const run = async (slot, w) => {
    await t.until(w.start, controller.signal);
    check(!controller.signal.aborted && t.now() <= w.end);
    if (slot === 'control') check(snapshots.has('S-A'));
    const r = await io.run(slot, t.window(w), controller.signal);
    check(r.ok && t.now() <= w.end);
    if (w.phase === 'snapshot') {
      check(hash(r.snapshot));
      snapshots.set(slot, r.snapshot);
    }
  };
  let failure;
  try {
    const slots = [...plan.builders.map((b) => b.slot), 'serve', 'driver'];
    const created = await Promise.allSettled(
      slots.map(async (slot) => {
        try {
          const resources = await io.create(slot, controller.signal);
          for (const x of resources) await reaper.register(x);
          check(resources.some((x) => x.kind === 'server'));
        } catch (e) {
          controller.abort();
          throw e;
        }
      }),
    );
    const failed = created.find((x) => x.status === 'rejected');
    if (failed) throw failed.reason;
    check((await t.ready(slots, 180, 295)) && t.now() <= 295);
    const control = run('control', {
      phase: 'handoff',
      start: P.handoff[0],
      end: P.handoff[1],
    });
    await Promise.all([
      control,
      ...plan.builders.map(async (b) => {
        for (const w of b.windows) {
          if (w.phase === 'full') {
            await t.until(w.start - 5, controller.signal);
            const start = t.now();
            check(start >= w.start - 5 && start <= w.start);
            await run(b.slot, { ...w, start, end: start + 840 });
          } else {
            const start = t.now();
            await run(b.slot, {
              ...w,
              start,
              end: Math.min(w.end, start + (w.end - w.start)),
            });
          }
        }
        await reaper.release(b.slot);
      }),
      (async () => {
        for (const w of plan.serve.filter(
          (x) => !['boot', 'wait', 'reap'].includes(x.phase),
        )) {
          await t.until(w.start, controller.signal);
          if (w.phase === 'restoreS' || w.phase === 'restoreE') {
            let sealed;
            if (w.phase === 'restoreS') {
              // The window opens when the handoff ends, not when it should.
              await control;
              sealed = snapshots.get('S-A');
            } else if (plan.state === 'FAIL')
              sealed = renewed(
                await io.audit('E-new'),
                release,
                snapshots.get('E-new'),
              );
            else sealed = release.snapshot.generation;
            check(hash(sealed) && (await io.handoff(w.phase, sealed)));
          }
          await run('serve', w);
        }
      })(),
    ]);
  } catch (e) {
    failure = e ?? Error('wave');
  }
  controller.abort();
  try {
    await reaper.cleanup();
  } catch (e) {
    if (!failure) throw e;
    failure.cleanup = e;
  }
  if (failure) throw failure;
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    preflight();
    if (process.argv[2] === '--wave') {
      const { io, release, receipt } = await (
        await import('./release-adapter.mjs')
      ).context('wave', process.argv[3]);
      const { Reaper } = await import('./reaper.mjs');
      await wave(
        io,
        release,
        receipt,
        new Reaper(io.provider, release.arm, release.scope),
      );
    } else {
      const r = JSON.parse(readFileSync(process.env.REFRAME_RELEASE));
      console.log(JSON.stringify(schedule(r.audit, r.snapshot)));
    }
  } catch {
    console.error('Schedule gated');
    process.exitCode = 2;
  }
}
