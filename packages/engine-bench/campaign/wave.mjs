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
    reaper.scope.expiry === release.t0 + plan.expiry &&
      release.rehearsed === digest(plan) &&
      !reaper.frozen,
  );
  if (plan.state === 'FAIL') await io.claimOnce(release.audit.id);
  const controller = new AbortController();
  const run = async (slot, w) => {
    await io.until(w.start, controller.signal);
    check(!controller.signal.aborted && io.now() <= w.end);
    const r = await io.run(slot, w, controller.signal);
    check(r.ok && io.now() <= w.end);
  };
  try {
    const slots = [...plan.builders.map((b) => b.slot), 'serve', 'driver'];
    await Promise.all(
      slots.map(async (slot) => {
        const resources = await io.create(slot);
        check(resources.some((x) => x.kind === 'server'));
        for (const x of resources) await reaper.register(x);
      }),
    );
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
          if (w.phase === 'restoreS' || w.phase === 'restoreE')
            check(await io.handoff(w.phase));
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
    const r = JSON.parse(readFileSync(process.env.REFRAME_RELEASE));
    console.log(JSON.stringify(schedule(r.audit, r.snapshot)));
  } catch {
    console.error('Schedule gated');
    process.exitCode = 2;
  }
}
