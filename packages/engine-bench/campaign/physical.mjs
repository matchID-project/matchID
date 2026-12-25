import { check, hash, P, digest } from './reframe.mjs';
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
            c.hits === 0 &&
            (!c.lazy || c.lazyProved === true),
        ),
      ),
  );
  check(p.samples.length >= 2);
  const steal = [];
  const groups = p.serving
    ? ['engine', 'backend', 'redis', 'proxy', 'smtp']
    : ['engine', 'producer'];
  const summary = {};
  for (const [i, s] of p.samples.entries()) {
    const prev = p.samples[i - 1],
      dt = s.t - prev?.t;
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
      check(
        c &&
          c.id &&
          c.restarts === 0 &&
          c.oom === 0 &&
          c.saturated === false &&
          c.quota ===
            (p.serving && P.limits[k] ? String(P.limits[k][0]) : 'max') &&
          c.quota === p.quotas[k] &&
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
      const row = (summary[k] ??= {
        cores: [],
        cpuSeconds: 0,
        maxRss: 0,
        maxMemory: 0,
      });
      row.maxRss = Math.max(row.maxRss, c.rss);
      row.maxMemory = Math.max(row.maxMemory, c.memory);
      if (i) {
        const delta = (c.cpuUs - prev[k].cpuUs) / 1e6;
        check(delta >= 0 && c.id === prev[k].id);
        row.cpuSeconds += delta;
        row.cores.push(delta / dt);
      }
    }
  }
  check(steal.sort((a, b) => a - b)[Math.ceil(steal.length * 0.95) - 1] <= 10);
  seen.add(p.block);
  return summary;
}

export function seal(p, seen) {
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
      p.zone === P.zone &&
      p.flavor === P.roles[p.serving ? 'serve' : 'builder'][0] &&
      hash(p.phaseHash) &&
      hash(p.inventoryHash),
    'identity',
  );
  for (const k of keys.slice(-4)) check(Number.isFinite(p[k]) && p[k] >= 0);
  const summary = physical(p, seen);
  const body = {
    ...Object.fromEntries(keys.map((k) => [k, p[k]])),
    iops: p.iops,
    source: digest(p),
    summary,
  };
  return { ...body, sealed: digest(body) };
}
