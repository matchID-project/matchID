import { P, check, sha } from './reframe.mjs';
import { materialize } from './u100-plan.mjs';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
export async function fresh(list, run, slot, startup) {
  for (const prefix of ['results', 'snap', 'signals', 'sync', 'parts']) {
    const tokens = new Set();
    let token,
      own = false;
    do {
      const page = await list(run + '/' + prefix + '/', token);
      check(
        page.ok === true &&
          typeof page.truncated === 'boolean' &&
          Array.isArray(page.keys),
      );
      for (const key of page.keys) {
        check(
          slot &&
            !own &&
            ((prefix === 'signals' &&
              key === run + '/signals/' + slot + '/startup') ||
              (prefix === 'results' &&
                startup?.runId &&
                key ===
                  run +
                    '/results/' +
                    slot +
                    '/signals/' +
                    startup.runId +
                    '/START.json')) &&
            startup?.run === run &&
            startup.slot === slot,
          'stale destination',
        );
        own = true;
      }
      if (!page.truncated) break;
      token = page.next;
      check(typeof token === 'string' && token && !tokens.has(token));
      tokens.add(token);
    } while (true);
  }
}
const slots = [...Object.keys(P.builds), 'serve', 'driver'];
export function readiness(s) {
  // An unnamed role would skip the driver checks below.
  check(slots.includes(s.slot), 'unknown slot');
  check(
    s.credentials === true &&
      Number.isFinite(s.heartbeat) &&
      s.heartbeat >= 0 &&
      Number.isFinite(s.ready) &&
      s.heartbeat <= 180 &&
      s.ready <= 295 &&
      s.ready >= s.heartbeat &&
      s.supervised === true &&
      s.hostControls === false,
  );
  check(s.swap === 0);
  if (s.slot !== 'driver' || s.disk !== undefined)
    check(
      s.disk === 'sbs_5k' &&
        s.device &&
        s.device !== s.root &&
        s.device === s.attached &&
        s.mount === '/srv/bench' &&
        s.iops === 5000,
    );
  if (s.slot !== 'driver') check(!s.materialized && !s.seed);
  else
    check(
      s.peakBytes > 0 &&
        s.peakBytes <= 20e9 &&
        s.swap === 0 &&
        s.materialized === true,
    );
}
export function stage(plan, bytes, key, pin, elapsed) {
  check(sha(bytes) === pin);
  const data = materialize(plan, bytes, key);
  const t = elapsed();
  check(Number.isFinite(t) && t >= 0 && t <= 295);
  return data;
}
export async function boot(io, release) {
  const startup = await io.sentinel();
  check(
    startup?.run &&
      startup.run === release.run &&
      slots.includes(startup.slot) &&
      startup.runId,
  );
  check(
    (await io.timer()) === true &&
      (await io.guard()) === true &&
      (await io.credentials()) === true,
  );
  const { assemble, validateRelease } = await import('./release-tree.mjs');
  const roles = assemble(await io.manifest(), release.inventory);
  validateRelease(
    io.root,
    { [startup.slot]: roles[startup.slot] },
    { exact: false },
  );
  await fresh(io.list, release.run, startup.slot, startup);
  let data;
  if (startup.slot === 'driver') {
    const { key, plan } = await io.seed();
    data = stage(
      plan,
      readFileSync(io.root + '/driver/files/driver.seed'),
      key,
      release.inventory.seed,
      io.elapsed,
    );
  }
  const facts = await io.inspect();
  check(facts.slot === startup.slot);
  readiness({ ...facts, materialized: !!data });
  return io.ready(data);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv[2] === '--check-boot')
      readiness(JSON.parse(readFileSync(process.argv[3])));
    else {
      check(process.argv[2] === '--boot');
      const { io, release } = await (
        await import('./release-adapter.mjs')
      ).context('boot', process.argv[3]);
      await boot(io, release);
    }
  } catch {
    console.error('Boot gated');
    process.exitCode = 2;
  }
}
