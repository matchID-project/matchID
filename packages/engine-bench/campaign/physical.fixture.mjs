import { P, digest } from './reframe.mjs';
const megabyte = 1048576;
const cgroup = {
  id: 1,
  restarts: 0,
  oom: 0,
  saturated: false,
  quota: 'max',
  limit: 'max',
  rss: 1,
  anon: 1,
  file: 1,
  memory: 2,
  peak: 3,
  cpuUs: 2,
  throttled: 0,
  faults: 0,
  io: 1,
  psi: 1,
};
// Raw observations of one valid pass, before seal() has read them.
export function manifest({
  engine = 'surch',
  serving = false,
  block = 'a',
  wall = 2,
  snapshot = false,
  phase = serving ? 'U' : 'build',
} = {}) {
  const groups = serving
    ? ['engine', 'backend', 'redis', 'proxy', 'smtp']
    : ['engine', 'producer'];
  const container = (k, i) => ({
    ...cgroup,
    id: k,
    ...(serving && P.limits[k]
      ? {
          quota: String(P.limits[k][0]),
          limit: P.limits[k][1] * megabyte,
        }
      : {}),
    ...(k === 'engine' ? { cpuUs: 2e6 * i } : {}),
  });
  const samples = Array.from({ length: Math.ceil(wall / 10) + 1 }, (_, i) => ({
    inventory: digest(i),
    t: (serving ? 4 : 0) + Math.min(i * 10, wall),
    engines: [engine],
    available: 2e9,
    swap: 0,
    steal: 1,
    ...Object.fromEntries(
      groups.map((k) => [k, container(k, serving ? i + 1 : i)]),
    ),
  }));
  function shift(sample, t, offset) {
    const s = structuredClone(sample);
    s.t = t;
    s.engine.cpuUs += offset * 2e6;
    return s;
  }
  return {
    engine,
    serving,
    block,
    providerBlock: block,
    freshBlock: true,
    volume: 'volume-' + block,
    freshVolume: true,
    iops: 5000,
    type: 'sbs_5k',
    occupancy: 'measured',
    free: 2,
    used: 1,
    drop: true,
    residency: 0,
    root: 'root',
    device: 'data',
    cache: (engine === 'surch'
      ? ['request_cache']
      : ['request_cache', 'query_cache']
    ).map((name) => ({
      name,
      enabled: false,
      before: 3,
      after: 3,
      ...(engine === 'surch' ? { lazyProved: true } : {}),
    })),
    quotas: Object.fromEntries(groups.map((k) => [k, samples[0][k].quota])),
    samples,
    windows: {
      ...(serving
        ? {
            restore: samples.slice(0, 2).map((s, i) => shift(s, 2 * i, -1)),
            B: samples.map((s) => shift(s, s.t + wall + 2, samples.length)),
            M: samples.map((s) =>
              shift(s, s.t + 2 * (wall + 2), 2 * samples.length),
            ),
          }
        : snapshot
          ? {
              snapshot: samples
                .slice(-2)
                .map((s, i) => shift(s, wall + 2 + 2 * i, 1)),
            }
          : {}),
    },
    bootId: '11111111-2222-3333-4444-555555555555',
    zone: P.zone,
    flavor: P.roles[serving ? 'serve' : 'builder'][0],
    kernel: '6.8.0-31-generic',
    fsUuid: '11111111-2222-3333-4444-666666666666',
    mountOptions: 'rw,noatime,commit=30',
    phase,
    phaseHash: digest('phase'),
    inventoryHash: digest('inventory'),
    inodes: 10,
    latency: 0.5,
    queueDepth: 1,
    dirtyBytes: 0,
  };
}
