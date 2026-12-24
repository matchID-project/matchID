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
            prefix === 'signals' &&
            key === run + '/signals/' + slot + '/startup' &&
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
      s.heartbeat <= 180 &&
      s.ready <= 295 &&
      s.ready >= s.heartbeat &&
      s.supervised === true &&
      s.hostControls === false,
  );
  check(
    s.disk === 'sbs_5k' &&
      s.device &&
      s.device !== s.root &&
      s.device === s.attached &&
      s.mount === '/srv/bench' &&
      s.iops === 5000,
  );
  if (s.slot === 'driver')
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
  check(elapsed() <= 295);
  return data;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    check(process.argv[2] === '--check-boot');
    readiness(JSON.parse(readFileSync(process.argv[3])));
  } catch {
    console.error('Boot gated');
    process.exitCode = 2;
  }
}
