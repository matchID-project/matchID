import { P, check, hash } from './reframe.mjs';
import { conforms } from './es-audit.mjs';
import { recompute } from './clock-probe.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
// Polls sleep 5 s and then pay their own overhead. As for every sampler (§6 G0)
// only a gap above 10 s breaks the consecutive series.
const gap = 10;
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
      if (last === undefined || s.t - last > gap) since = s.t;
      since ??= s.t;
    }
    last = s.t;
  }
  check(since !== undefined && last - since >= 30, 'count unstable');
  return { first, confirmed: last };
}
// Bounds exist only for a clock record of the plan that recomputes, and that the
// run used: same campaign, same boot, and a probe at most `age` seconds before
// the trigger. Anything else leaves the strict claim OPEN, never P4, so this
// returns null and never throws. It sees one build. decision.mjs compares them.
// `run`, `boot`, `error` and `clockProof` are echoes that the run evidence must
// carry. measure() returns only the trigger and the polls: echoing them live is
// lot 14.
export function clockError(r, plan) {
  try {
    const { clock } = plan,
      error = recompute(clock);
    return error !== null &&
      r.error === error &&
      r.clockProof === clock.proof &&
      r.run === clock.run &&
      r.boot === clock.builder &&
      Number.isFinite(r.trigger) &&
      r.trigger > 0 &&
      clock.takenAt <= r.trigger &&
      r.trigger - clock.takenAt <= P.clock.age
      ? error
      : null;
  } catch {
    return null;
  }
}
// The build a plan selects and the seconds it may take. An unplanned build has
// no allowance, so it must be refused before anything is triggered.
function allowance({ threads, target, root, subset }) {
  check([1, 8, 30].includes(threads) && (subset || threads === 30), 'threads');
  check(
    hash(root) &&
      Number.isSafeInteger(target) &&
      target > 0 &&
      (subset === true || target === P.docs),
    'plan',
  );
  return subset ? P.scale[threads] : 840;
}
export function producer(r, plan) {
  const { threads, target, root } = plan,
    cap = allowance(plan);
  check(
    r.root === root &&
      r.threads === threads &&
      Number.isFinite(r.trigger) &&
      r.trigger >= 0 &&
      Number.isFinite(r.log),
  );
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
        Number.isFinite(p.end) &&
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
      wall <= cap,
  );
  check(
    typeof r.utc === 'string' &&
      r.utc.endsWith('Z') &&
      Number.isFinite(Date.parse(r.utc)),
  );
  check(
    Number.isSafeInteger(r.writers) && r.writers > 0 && r.writers <= threads,
  );
  const phases = {};
  for (const k of ['read', 'transform', 'write', 'flush']) {
    const t = r.phases?.[k];
    check(Number.isFinite(t) && t >= 0);
    phases[k] = t;
  }
  check(Array.isArray(r.bulk) && r.bulk.length);
  const bulk = r.bulk.map(({ size, count }) => {
    check(
      Number.isSafeInteger(size) &&
        size >= 1 &&
        size <= 500 &&
        Number.isSafeInteger(count) &&
        count > 0,
    );
    return { size, count };
  });
  // Every action went out in one bulk, plus at most one bulk per retry.
  const sent = bulk.reduce((n, b) => n + b.size * b.count, 0);
  check(sent >= r.actions && sent <= r.actions + 500 * r.retries, 'bulk');
  // One sample a minute, through the 90 s in which the count may settle.
  check(
    Array.isArray(r.series) &&
      r.series.length >= Math.floor(wall / 60) + 1 &&
      r.series.length <= Math.floor((wall + 90) / 60) + 1,
    'series',
  );
  const series = r.series.map(({ at, docs, cpu }, i) => {
    check(
      at === 60 * i &&
        Number.isSafeInteger(docs) &&
        docs >= 0 &&
        docs <= target &&
        Number.isFinite(cpu) &&
        cpu >= 0,
    );
    return { at, docs, cpu };
  });
  const stable = settled(r.counts, target),
    error = clockError(r, plan);
  return {
    wall,
    utc: r.utc,
    bulk,
    series,
    writers: r.writers,
    phases,
    L: L === undefined || error === null ? null : Math.max(0, L - error),
    U: error === null ? null : wall + error,
    log: r.log,
    stable: wall + stable.confirmed,
    docs: target,
    retries: r.retries,
  };
}
export async function measure(io, cap = 840) {
  const trigger = io.now(),
    polls = [];
  await io.trigger();
  while (io.now() - trigger <= cap) {
    const start = io.now(),
      status = await io.status(),
      end = io.now();
    check(end - trigger <= cap, 'watchdog');
    polls.push({ start, end, status });
    if (status === 'success') return { trigger, polls };
    check(status === 'running');
    await io.sleep(5);
  }
  throw Error('watchdog');
}
export async function execute(io, plan) {
  const cap = allowance(plan);
  check((await io.timeout()) === 10, 'timeout');
  const submitted = await io.settings('submitted');
  const valid = (s) =>
    s?.threads === plan.threads && conforms({ ...s, threads: 30 });
  check(valid(submitted), 'settings');
  let live;
  const timed = await measure(
    {
      now: () => io.now(),
      sleep: (t) => io.sleep(t),
      trigger: async () => {
        await io.trigger(submitted);
        live = await io.settings('live');
        check(valid(live), 'live');
      },
      status: () => io.status(),
    },
    cap,
  );
  const final = await io.settings('final');
  const run = { ...(await io.evidence()), ...timed, submitted, live, final };
  const summary = producer(run, plan);
  await io.seal(run, summary);
  return summary;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv[2] === '--produce') {
      const { io, release } = await (
        await import('./release-adapter.mjs')
      ).context('monthly', process.argv[3]);
      console.log(JSON.stringify(await execute(io, release.monthly)));
    } else {
      const { run, plan } = JSON.parse(readFileSync(process.argv[2]));
      console.log(JSON.stringify(producer(run, plan)));
    }
  } catch {
    console.error('Monthly evidence rejected');
    process.exitCode = 2;
  }
}
