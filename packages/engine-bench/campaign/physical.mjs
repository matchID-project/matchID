import { check, hash } from './reframe.mjs';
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
  check(p.cache?.length > 0 && p.cache.every((c) => c.hits === 0));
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
