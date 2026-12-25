import { check, hash, P, digest } from './reframe.mjs';
import { consumption, continuity } from './phase-resources.mjs';
export function physical(p, seen = new Set()) {
  check(
    p.block &&
      p.block === p.providerBlock &&
      p.freshBlock === true &&
      !seen.has(p.block) &&
      p.freshVolume === true &&
      p.volume &&
      p.iops === 5000 &&
      p.type === 'sbs_5k',
  );
  check(
    p.occupancy === 'measured' &&
      p.free > 0 &&
      p.used >= 0 &&
      p.drop === true &&
      p.residency >= 0 &&
      p.root !== p.device &&
      p.device,
  );
  check(['ES', 'es', 'surch'].includes(p.engine));
  const names =
    p.engine === 'surch' ? ['request_cache'] : ['request_cache', 'query_cache'];
  check(
    p.cache?.length === names.length &&
      names.every((name) =>
        p.cache.some(
          (c) =>
            c.name === name &&
            c.enabled === false &&
            // The pair around the phase. A running engine may start above zero.
            Number.isSafeInteger(c.before) &&
            c.before >= 0 &&
            c.after === c.before &&
            // surch registers its counter on the first hit. Without the
            // positive control an unread series looks like a zero.
            (p.engine !== 'surch' || c.lazyProved === true),
        ),
      ),
  );
  check(p.samples.length >= 2);
  const steal = [];
  const groups = ['snapshot', 'restore'].includes(p.phase)
    ? ['engine']
    : p.serving
      ? ['engine', 'backend', 'redis', 'proxy', 'smtp']
      : ['engine', 'producer'];
  const summary = {};
  for (const [i, s] of p.samples.entries()) {
    const prev = p.samples[i - 1],
      dt = s.t - prev?.t;
    check(Number.isFinite(s.t) && s.t >= 0);
    check(!i || (dt > 0 && dt <= 10));
    check(
      hash(s.inventory) &&
        s.engines?.length === 1 &&
        s.engines[0] === p.engine &&
        s.available >= 1073741824 &&
        s.swap === 0 &&
        s.steal >= 0 &&
        s.steal <= 100,
    );
    steal.push(s.steal);
    for (const k of groups) {
      const c = s[k];
      check(!(c?.oom > 0 || c?.restarts > 0), 'hard failure');
      check(
        c &&
          c.id &&
          c.restarts === 0 &&
          c.oom === 0 &&
          c.saturated === false &&
          c.quota ===
            (p.serving && P.limits[k] ? String(P.limits[k][0]) : 'max') &&
          c.quota === p.quotas[k] &&
          (p.serving && P.limits[k]
            ? c.limit === P.limits[k][1] * 1048576
            : (c.limit === 'max' || c.limit > 0) &&
              c.limit === p.samples[0][k].limit) &&
          [
            'rss',
            'anon',
            'file',
            'memory',
            'peak',
            'cpuUs',
            'throttled',
            'faults',
            'io',
            'psi',
          ].every((f) => Number.isFinite(c[f]) && c[f] >= 0),
      );
      // A release sample has one authoritative timestamp for all roles.
      check(c.at === undefined || c.at === s.t);
    }
  }
  check(steal.sort((a, b) => a - b)[Math.ceil(steal.length * 0.95) - 1] <= 10);
  for (const role of groups) summary[role] = consumption(p.samples, role);
  seen.add(p.block);
  return summary;
}

export function seal(p, seen = new Set()) {
  const keys = [
    'bootId',
    'zone',
    'flavor',
    'kernel',
    'fsUuid',
    'mountOptions',
    'phase',
    'phaseHash',
    'inventoryHash',
    'inodes',
    'latency',
    'queueDepth',
    'dirtyBytes',
  ];
  check(
    keys.every((k) => Object.hasOwn(p, k)) &&
      ['bootId', 'kernel', 'fsUuid', 'mountOptions', 'phase'].every(
        (k) => typeof p[k] === 'string' && p[k].trim(),
      ) &&
      p.zone === P.zone &&
      p.flavor === P.roles[p.serving ? 'serve' : 'builder'][0] &&
      hash(p.phaseHash) &&
      hash(p.inventoryHash),
    'identity',
  );
  for (const k of keys.slice(-4)) check(Number.isFinite(p[k]) && p[k] >= 0);
  // One Block per pass. Reuse that identity only for successive windows
  // within the pass. The API and producer need not run during storage work.
  check(!seen.has(p.block));
  const summary = physical(p);
  check(p.serving ? p.phase === 'U' : ['build', 'scale'].includes(p.phase));
  const order = p.serving
    ? ['restore', 'U', 'B', 'M']
    : [p.phase, ...(p.windows?.snapshot ? ['snapshot'] : [])];
  const windows = {};
  let last;
  for (const phase of order) {
    const primary = phase === p.phase;
    const samples = primary ? p.samples : p.windows?.[phase];
    if (!primary) windows[phase] = physical({ ...p, phase, samples });
    if (last) {
      check(samples[0].t >= last.t, 'overlapping windows');
      continuity(last.engine, samples[0].engine);
    }
    last = samples.at(-1);
  }
  check(Object.keys(p.windows ?? {}).length === order.length - 1);
  const body = {
    ...Object.fromEntries(keys.map((k) => [k, p[k]])),
    iops: p.iops,
    source: digest(p),
    summary,
    windows,
  };
  seen.add(p.block);
  return { ...body, sealed: digest(body) };
}
// Every pass of a campaign, sealed again from its raw observations: each build
// and scale point on its own Block, then one serving leg per engine.
export function gate(passes, builders, measured = []) {
  if (!Array.isArray(passes) || !passes.length) return 'OPEN';
  const seen = new Set(),
    rows = [],
    faults = passes.map((p) => {
      try {
        const { summary, windows } = seal(p, seen);
        const builder = builders.find((x) => x.block === p.block);
        if (builder?.snapshot) check(windows.snapshot);
        for (const [phase, groups] of Object.entries({
          [p.phase]: summary,
          ...windows,
        }))
          rows.push({
            phase,
            engine: p.engine,
            block: p.block,
            usage: groups.engine,
          });
        return null;
      } catch (e) {
        return e.message;
      }
    });
  if (faults.includes('hard failure')) return 'FAIL';
  const names = (rows) =>
    digest(rows.map((x) => x.engine.toLowerCase() + ' ' + x.block).sort());
  const serving = passes.filter((p) => p?.serving),
    building = passes.filter((p) => !p?.serving);
  const complete =
    faults.every((x) => x === null) &&
    names(building) === names(builders) &&
    digest(serving.map((p) => p.engine.toLowerCase()).sort()) ===
      digest(['es', 'surch']);
  if (complete) measured.push(...rows);
  return complete ? 'PASS' : 'OPEN';
}
