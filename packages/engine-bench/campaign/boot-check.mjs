import { P, check, sha } from './reframe.mjs';
import { materialize } from './u100-plan.mjs';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
const slots = [...Object.keys(P.builds), 'serve', 'driver'];
const boots = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const journal = /^journal\/\d{4}-\d{8}T\d{6}Z\.log$/;
// Reads one key as a boot signal: who sent it, during which boot, which kind.
function signal(run, prefix, key) {
  if (!key.startsWith(run + '/' + prefix + '/')) return null;
  const [slot, ...rest] = key.slice(run.length + prefix.length + 2).split('/');
  if (!slots.includes(slot)) return null;
  if (prefix === 'signals')
    return rest.join('/') === 'startup' ? { slot, once: true } : null;
  const [folder, boot, ...name] = rest;
  if (prefix !== 'results' || folder !== 'signals' || !boots.test(boot))
    return null;
  if (name.join('/') === 'START.json') return { slot, boot, once: true };
  return journal.test(name.join('/')) ? { slot, boot } : null;
}
export async function fresh(list, run, slot, startup) {
  for (const prefix of ['results', 'snap', 'signals', 'sync', 'parts']) {
    const tokens = new Set();
    let token,
      own = false;
    const known =
      slot && startup?.run === run && startup.slot === slot ? startup : null;
    do {
      const page = await list(run + '/' + prefix + '/', token);
      check(
        page.ok === true &&
          typeof page.truncated === 'boolean' &&
          Array.isArray(page.keys),
      );
      for (const key of page.keys) {
        const x = signal(run, prefix, key);
        check(known && x, 'stale destination');
        // The fleet boots in parallel. A sibling answers for its own signals.
        if (x.slot !== slot) continue;
        check(
          (prefix === 'signals' || x.boot === known.runId) && !(x.once && own),
          'stale destination',
        );
        own ||= Boolean(x.once);
      }
      if (!page.truncated) break;
      token = page.next;
      check(typeof token === 'string' && token && !tokens.has(token));
      tokens.add(token);
    } while (true);
  }
}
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
  else
    check(
      ['device', 'attached', 'mount', 'iops'].every((k) => s[k] === undefined),
      'stray Block',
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
      typeof startup.runId === 'string' &&
      boots.test(startup.runId),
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
