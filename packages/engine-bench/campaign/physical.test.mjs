import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './physical.mjs';
import { digest } from './reframe.mjs';
const c = {
  id: 1,
  restarts: 0,
  oom: 0,
  saturated: false,
  quota: 'max',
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
const p = {
  engine: 'surch',
  block: 'a',
  providerBlock: 'a',
  freshBlock: true,
  volume: 1,
  freshVolume: true,
  iops: 5000,
  type: 'sbs_5k',
  occupancy: 'measured',
  free: 2,
  used: 1,
  drop: true,
  residency: 0,
  root: 'a',
  device: 'b',
  cache: [{ name: 'request_cache', enabled: false, hits: 0 }],
  quotas: { engine: 'max', producer: 'max' },
  samples: [0, 2].map((t) => ({
    inventory: digest(t),
    t,
    engines: ['surch'],
    available: 2e9,
    swap: 0,
    steal: 1,
    engine: { ...c, cpuUs: 1e6 * t },
    producer: c,
  })),
};
test('phase delta', () => assert.equal(m.physical(p).engine.cpuSeconds, 2));
for (const x of [
  { freshBlock: false },
  { occupancy: 'estimated' },
  { cache: [] },
  { iops: 1 },
  { drop: false },
  { samples: [p.samples[0], { ...p.samples[1], t: 11 }] },
  { quotas: { engine: '1' } },
])
  test('reject ' + Object.keys(x), () =>
    assert.throws(() => m.physical({ ...p, ...x })),
  );
const edit = (target, i, change) => ({
  ...target,
  samples: target.samples.map((s, n) => (n === i ? { ...s, ...change(s) } : s)),
});
const members = ['engine', 'backend', 'redis', 'proxy', 'smtp'];
const serving = {
  ...p,
  serving: true,
  quotas: Object.fromEntries(members.map((k) => [k, 'max'])),
  samples: p.samples.map(({ producer, ...s }) => ({
    ...s,
    ...Object.fromEntries(members.slice(1).map((k) => [k, { ...c, id: k }])),
  })),
};
for (const [name, value] of Object.entries({
  engine: '3.5',
  backend: '1.5',
  redis: '0.1',
  proxy: '0.25',
})) {
  serving.quotas[name] = value;
  for (const s of serving.samples) s[name] = { ...s[name], quota: value };
}
for (const [name, target, groups] of [
  ['build', p, ['engine', 'producer']],
  ['serving', serving, members],
]) {
  test(name + ' covers each cgroup', () => {
    assert.deepEqual(Object.keys(m.physical(target)), groups);
    for (const k of groups) {
      assert.throws(() =>
        m.physical(edit(target, 1, () => ({ [k]: undefined }))),
      );
      for (const change of [
        { saturated: true },
        { saturated: undefined },
        { restarts: 1 },
        { restarts: undefined },
        { oom: 1 },
        { quota: '1' },
        { id: 'restarted' },
        { cpuUs: -1 },
        { rss: undefined },
        { psi: null },
      ])
        assert.throws(
          () =>
            m.physical(
              edit(target, 1, (s) => ({ [k]: { ...s[k], ...change } })),
            ),
          name + ' ' + k + ' ' + Object.keys(change),
        );
    }
  });
}
test('cache hits differ from a missing cache leg', () => {
  const zero = { hits: 0 };
  assert.throws(() => m.physical({ ...p, cache: [zero, zero] }));
  for (const cache of [
    undefined,
    [],
    [{}],
    [{ hits: null }],
    [{ hits: 1 }],
    [zero, { hits: 1 }],
  ])
    assert.throws(() => m.physical({ ...p, cache }));
});
test('a new Docker volume on an old Block is refused', () => {
  const seen = new Set();
  m.physical(p, seen);
  assert.deepEqual([...seen], ['a']);
  assert.throws(() => m.physical({ ...p, volume: 'new' }, seen));
  m.physical({ ...p, block: 'c', providerBlock: 'c' }, seen);
  for (const change of [
    { providerBlock: 'other' },
    { freshVolume: false },
    { volume: undefined },
    { type: 'local' },
    { root: 'b' },
  ])
    assert.throws(() => m.physical({ ...p, ...change }));
});
test('a refused pass does not consume its Block', () => {
  const seen = new Set();
  assert.throws(() => m.physical({ ...p, cache: [] }, seen));
  assert.equal(seen.size, 0);
});
test('host memory, swap, inventory and engine identity', () => {
  m.physical(edit(p, 1, () => ({ available: 1073741824 })));
  for (const change of [
    { available: 1073741823 },
    { swap: 1 },
    { inventory: null },
    { engines: [] },
    { engines: ['ES'] },
    { engines: ['surch', 'ES'] },
  ])
    assert.throws(() => m.physical(edit(p, 1, () => change)));
  assert.throws(() => m.physical({ ...p, samples: p.samples.slice(1) }));
});
test('steal uses the nearest-rank p95', () => {
  const steal = (high) => ({
    ...p,
    samples: Array.from({ length: 20 }, (_, i) => ({
      ...p.samples[0],
      t: 2 * i,
      steal: i < high ? 11 : 1,
    })),
  });
  m.physical(steal(1));
  assert.throws(() => m.physical(steal(2)));
  m.physical(
    edit(
      edit(p, 0, () => ({ steal: 10 })),
      1,
      () => ({ steal: 10 }),
    ),
  );
  assert.throws(() => m.physical(edit(p, 1, () => ({ steal: 10.1 }))));
});

test('restricted build and unnamed, enabled or missing cache legs', () => {
  const x = structuredClone(p);
  x.quotas.engine = '2';
  for (const s of x.samples) s.engine.quota = '2';
  assert.throws(() => m.physical(x));
  for (const cache of [
    [{ hits: 0 }],
    [{ name: 'request_cache', hits: 0, enabled: true }],
  ])
    assert.throws(() => m.physical({ ...p, cache }));
});
test('pass manifest seals inventory and device evidence', () =>
  assert.throws(() => m.seal(p), /identity/));
import { inventory } from './inventory.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
test('sampler inventory captures live ports, RSS, cache, images and restarts', (t) => {
  const dir = mkdtempSync('./.inventory-');
  t.after(() => rmSync(dir, { recursive: true }));
  inventory(
    dir,
    0,
    (cmd, sub) =>
      cmd === 'ss'
        ? 'tcp LISTEN 0 1 *:9443'
        : cmd === 'ps'
          ? '1 0 32 proc x'
          : sub === 'ps'
            ? digest(2)
            : 'sha256:' + digest(3) + ' 2 running',
    (p) => (p.endsWith('meminfo') ? 'Cached: 12' : 'disk'),
  );
  const rows = (f) =>
    readFileSync(dir + '/' + f + '.ndjson', 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse);
  assert.equal(rows('containers')[0].restarts, 2);
  assert.deepEqual(rows('processes')[0].ports, [9443]);
  assert.equal(rows('processes')[1].rssKiB, 32);
});
