import { P, check, digest, hash, timeline } from './reframe.mjs';
import { validateArm } from './reaper.mjs';
import { generation } from './es-audit.mjs';
import { preflight, verify } from './phase-gate.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function schedule(audit, snapshot) {
  const { id, ...body } = audit;
  check(digest(body) === id && audit.run === 'E21' && hash(audit.root));
  const state = audit.status;
  if (state === 'PASS') check(generation(snapshot, audit));
  else
    check(
      state === 'FAIL' &&
        audit.failure?.reconciled === true &&
        hash(audit.failure.proof) &&
        audit.failure.run === 'E21' &&
        ['lost', 'corrupt', 'incompatible'].includes(audit.failure.reason),
    );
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
export async function wave(io, release, receipt, reaper) {
  verify(receipt, release, release.work);
  const plan = schedule(release.audit, release.snapshot);
  validateArm(reaper.receipt ?? release.arm, reaper.scope);
  check(
    ['run', 'project', 'zone'].every((k) => release[k] === reaper.scope[k]) &&
      release.zone === P.zone &&
      reaper.scope.expiry === release.t0 + plan.expiry &&
      release.rehearsed === digest(plan) &&
      !reaper.frozen,
  );
  if (plan.state === 'FAIL') await io.claimOnce(release.audit.id);
  const controller = new AbortController();
  const snapshots = new Map();
  const run = async (slot, w) => {
    await io.until(w.start, controller.signal);
    check(!controller.signal.aborted && io.now() <= w.end);
    if (slot === 'control') check(snapshots.has('S-A'));
    const r = await io.run(slot, w, controller.signal);
    check(r.ok && io.now() <= w.end);
    if (w.phase === 'snapshot') {
      check(hash(r.snapshot));
      snapshots.set(slot, r.snapshot);
    }
  };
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
    check((await io.ready(slots, 180, 295)) && io.now() <= 295);
    await Promise.all([
      ...plan.builders.map(async (b) => {
        for (const w of b.windows) {
          if (w.phase === 'full') {
            await io.until(w.start - 5, controller.signal);
            check(io.now() >= w.start - 5 && io.now() <= w.start);
            await run(b.slot, { ...w, start: io.now(), end: io.now() + 840 });
          } else {
            const start = io.now();
            await run(b.slot, {
              ...w,
              start,
              end: Math.min(w.end, start + (w.end - w.start)),
            });
          }
        }
        await reaper.release(b.slot);
      }),
      run('control', { phase: 'handoff', start: 1470, end: 1530 }),
      (async () => {
        for (const w of plan.serve.filter(
          (x) => !['boot', 'wait', 'reap'].includes(x.phase),
        )) {
          await io.until(w.start, controller.signal);
          if (w.phase === 'restoreS' || w.phase === 'restoreE') {
            const generation =
              w.phase === 'restoreS'
                ? snapshots.get('S-A')
                : plan.state === 'FAIL'
                  ? snapshots.get('E-new')
                  : release.snapshot.generation;
            check(hash(generation) && (await io.handoff(w.phase, generation)));
          }
          await run('serve', w);
        }
      })(),
    ]);
  } finally {
    controller.abort();
    await reaper.cleanup();
  }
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
