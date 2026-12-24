import { P, check, hash } from './reframe.mjs';
import { conforms } from './es-audit.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function settled(series, target = P.docs) {
  let since, last, first;
  for (const s of series) {
    check(
      Number.isFinite(s.t) &&
        s.t >= 0 &&
        s.t <= 90 &&
        (last === undefined || s.t > last),
    );
    if (s.shards !== 1 || s.writes !== 0 || s.docs !== target)
      since = undefined;
    else {
      first ??= s.t;
      if (last === undefined || s.t - last > 5.5) since = s.t;
      since ??= s.t;
    }
    last = s.t;
  }
  check(since !== undefined && last - since >= 30, 'count unstable');
  return { first, confirmed: last };
}
export function producer(r, plan) {
  const { threads, target, root } = plan;
  check(
    hash(root) &&
      r.root === root &&
      r.threads === threads &&
      [1, 8, 30].includes(threads) &&
      target > 0,
  );
  check(plan.subset === true || (threads === 30 && target === P.docs));
  for (const s of [r.submitted, r.live, r.final])
    check(s?.threads === threads && conforms({ ...s, threads: 30 }));
  check(
    r.failed === 0 &&
      r.dropped === 0 &&
      r.hard === 0 &&
      r.oom === 0 &&
      r.retries === r.recovered &&
      Number.isInteger(r.retries) &&
      r.retries >= 0,
  );
  check(
    r.distinct === target &&
      hash(r.uidProof) &&
      r.uidProof === plan.uidProof &&
      Number.isSafeInteger(r.overwrites) &&
      r.overwrites >= 0 &&
      r.actions === target + r.overwrites,
  );
  check(
    r.quiet === true && r.refreshes === 1 && r.durable === true && r.log > 0,
  );
  let end = r.trigger,
    L;
  for (const [i, p] of r.polls.entries()) {
    check(
      Number.isFinite(p.start) &&
        p.start >= end + (i ? 5 : 0) &&
        p.end >= p.start &&
        p.status === (i === r.polls.length - 1 ? 'success' : 'running'),
    );
    if (p.status === 'running') L = p.start - r.trigger;
    end = p.end;
  }
  const wall = end - r.trigger;
  check(
    r.polls.length &&
      wall > 0 &&
      wall <= (plan.subset ? P.scale[threads] : 840) &&
      r.error >= 0 &&
      Number.isFinite(r.error),
  );
  const stable = settled(r.counts, target);
  return {
    wall,
    L: L === undefined ? null : Math.max(0, L - r.error),
    U: wall + r.error,
    log: r.log,
    stable: wall + stable.confirmed,
    docs: target,
    retries: r.retries,
  };
}
export async function measure(io) {
  const trigger = io.now(),
    polls = [];
  await io.trigger();
  while (io.now() - trigger <= 840) {
    const start = io.now(),
      status = await io.status(),
      end = io.now();
    polls.push({ start, end, status });
    if (status === 'success') return { trigger, polls };
    check(status === 'running');
    await io.sleep(5);
  }
  throw Error('watchdog');
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { run, plan } = JSON.parse(readFileSync(process.argv[2]));
    console.log(JSON.stringify(producer(run, plan)));
  } catch {
    console.error('Monthly evidence rejected');
    process.exitCode = 2;
  }
}
