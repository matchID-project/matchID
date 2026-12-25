import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './physical.mjs';
import { manifest } from './physical.fixture.mjs';
import { P, digest } from './reframe.mjs';
const p = manifest();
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
const serving = manifest({ serving: true });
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
        { io: null },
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
const legs = (engine, change = {}) =>
  manifest({ engine }).cache.map((c, i) => ({ ...c, ...change[i] }));
for (const [engine, n] of [
  ['surch', 1],
  ['ES', 2],
])
  test(engine + ' cache legs are named, disabled and move by nothing', () => {
    const p = manifest({ engine });
    const with_ = (cache) => () => m.physical({ ...p, cache });
    // The counters of a running engine need not start at zero.
    with_(legs(engine))();
    for (let i = 0; i < n; i++)
      for (const change of [
        // A valid name and policy, so that only the hit can refuse the leg.
        { after: 4 },
        { before: 4 },
        { before: undefined },
        { after: null },
        { before: '3', after: '3' },
        { before: -1, after: -1 },
        { enabled: true },
        { enabled: undefined },
        { name: 'other' },
      ])
        assert.throws(
          with_(legs(engine, { [i]: change })),
          engine + i + JSON.stringify(change),
        );
    // An absolute zero without its pair is the former evidence.
    const former = legs(engine).map(({ name }) => ({
      name,
      enabled: false,
      hits: 0,
    }));
    for (const cache of [undefined, [], [{}], former, legs(engine).slice(1)])
      assert.throws(with_(cache));
    assert.throws(with_([legs(engine)[0], legs(engine)[0]]));
  });
test('surch always proves its lazy counter, ES has none', () => {
  for (const change of [
    { lazyProved: undefined },
    { lazyProved: false },
    { lazyProved: undefined, lazy: false },
    { lazyProved: 'yes', lazy: true },
  ])
    assert.throws(() =>
      m.physical({ ...p, cache: legs('surch', { 0: change }) }),
    );
  m.physical(manifest({ engine: 'ES' }));
});
test('serving memory limits are the frozen ones', () => {
  for (const k of ['engine', 'backend', 'redis', 'proxy']) {
    assert.equal(serving.samples[0][k].limit, P.limits[k][1] * 1048576);
    for (const limit of [
      'max',
      undefined,
      P.limits[k][1],
      P.limits[k][1] * 1048576 - 1,
      String(P.limits[k][1] * 1048576),
    ])
      assert.throws(
        () =>
          m.physical(edit(serving, 1, (s) => ({ [k]: { ...s[k], limit } }))),
        k + ' ' + limit,
      );
  }
  // A limit that moves during a build is quota drift.
  assert.throws(() =>
    m.physical(edit(p, 1, (s) => ({ engine: { ...s.engine, limit: 1e9 } }))),
  );
});
test('the first sample has a usable time', () => {
  for (const t of [undefined, null, NaN, -1, '0'])
    assert.throws(() => m.physical(edit(p, 0, () => ({ t }))), String(t));
});
test('an OOM or a restart is a breach, not a gap', () => {
  for (const change of [{ oom: 1 }, { restarts: 1 }])
    assert.throws(
      () =>
        m.physical(edit(p, 1, (s) => ({ engine: { ...s.engine, ...change } }))),
      { message: 'hard failure' },
    );
  assert.throws(() => m.physical({ ...p, drop: false }), {
    message: 'invalid evidence',
  });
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
    { root: 'data' },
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

test('a restricted build is refused', () => {
  const x = structuredClone(p);
  x.quotas.engine = '2';
  for (const s of x.samples) s.engine.quota = '2';
  assert.throws(() => m.physical(x));
});
test('adjacent windows must have distinct boundary timestamps', () => {
  const x = structuredClone(serving);
  x.windows.B[0].t = x.samples.at(-1).t;
  assert.throws(() => m.seal(x), /overlapping windows/);
});
test('a sealed pass manifest binds identity, observations and summary', () => {
  for (const x of [p, serving, manifest({ engine: 'ES' })]) {
    const seen = new Set(),
      { sealed, ...body } = m.seal(x, seen);
    assert.equal(sealed, digest(body));
    assert.equal(body.source, digest(x));
    assert.deepEqual(body.summary, m.physical(x));
    assert.equal(body.iops, 5000);
    for (const k of ['bootId', 'zone', 'flavor', 'kernel', 'fsUuid', 'phase'])
      assert.equal(body[k], x[k]);
    assert.deepEqual([...seen], ['a']);
    // The allowlist publishes exactly what was sealed.
    assert.deepEqual(
      JSON.parse(artifact('pass-manifest.json', { ...body, sealed })),
      { ...body, sealed },
    );
    assert.throws(() => m.seal(x, seen));
  }
  assert.notEqual(m.seal(p).sealed, m.seal({ ...p, used: 2 }).sealed);
});
test('seal refuses a wrong place, empty identity or non-finite measure', () => {
  for (const change of [
    { zone: 'fr-par-1' },
    { flavor: 'PRO2-M' },
    { flavor: P.roles.serve[0] },
    { phaseHash: 'x' },
    { inventoryHash: undefined },
  ])
    assert.throws(() => m.seal({ ...p, ...change }), { message: 'identity' });
  assert.throws(() => m.seal({ ...serving, flavor: 'PRO2-L' }), {
    message: 'identity',
  });
  for (const k of ['bootId', 'kernel', 'fsUuid', 'mountOptions', 'phase']) {
    for (const value of ['', '  ', null, undefined, 0, 1, true, {}])
      assert.throws(
        () => m.seal({ ...p, [k]: value }),
        { message: 'identity' },
        k + ' ' + value,
      );
    const { [k]: _, ...rest } = p;
    assert.throws(() => m.seal(rest), { message: 'identity' });
  }
  for (const k of ['inodes', 'latency', 'queueDepth', 'dirtyBytes'])
    for (const value of [NaN, Infinity, -1, null, '1'])
      assert.throws(() => m.seal({ ...p, [k]: value }), k + ' ' + value);
  // A refused seal leaves the Block available to the corrected manifest.
  const seen = new Set();
  assert.throws(() => m.seal({ ...p, kernel: '' }, seen));
  m.seal(p, seen);
});
test('the CLI publishes a sealed manifest through the allowlist', (t) => {
  const dir = scratch(t, '.manifest-');
  const seal = (x) => {
    rmSync(dir + '/pass-manifest.json', { force: true });
    writeFileSync(dir + '/in', JSON.stringify(x));
    return spawnSync(process.execPath, [memoire, dir + '/in', dir], {
      env: { BENCH_PROFILE: 'reframe', PATH: '' },
    }).status;
  };
  assert.equal(seal({ ...p, priorBlocks: ['b'] }), 0);
  const out = JSON.parse(readFileSync(dir + '/pass-manifest.json'));
  assert.equal(out.bootId, p.bootId);
  assert.equal(seal({ ...p, priorBlocks: ['a'] }), 2);
  // An unknown phase is now rejected before publication as well.
  assert.throws(() => m.seal({ ...p, phase: 'canary' }));
  assert.equal(seal({ ...p, phase: 'canary', priorBlocks: [] }), 2);
  // Non-empty, sealed, and still not publishable.
  for (const change of [
    { mountOptions: 'rw,user=Dupont Marie' },
    { kernel: 'https://example.invalid' },
  ]) {
    m.seal({ ...p, ...change });
    assert.equal(seal({ ...p, ...change, priorBlocks: [] }), 2);
    assert.ok(!existsSync(dir + '/pass-manifest.json'));
  }
});
import { artifact } from './evidence.mjs';
import { inventory } from './inventory.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
const beside = (name) => fileURLToPath(new URL(name, import.meta.url));
const memoire = beside('./memoire.mjs');
function scratch(t, prefix) {
  const dir = mkdtempSync(beside('./' + prefix));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}
test('sampler inventory captures live ports, RSS, cache, images and restarts', (t) => {
  const dir = scratch(t, '.inventory-');
  inventory(
    dir,
    0,
    (cmd, sub) =>
      cmd === 'ss'
        ? 'tcp LISTEN 0 1 *:9443'
        : cmd === 'ps'
          ? '1 0 32 canary-comm canary/cgroup'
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
  assert.deepEqual(rows('processes'), [
    { time: 0, ports: [9443], io: digest('disk'), cacheKiB: 12 },
    {
      time: 0,
      pid: 1,
      parent: 0,
      rssKiB: 32,
      identity: digest(['canary-comm', 'canary/cgroup']),
    },
  ]);
  assert.deepEqual(rows('containers'), [
    {
      time: 0,
      id: digest(2),
      image: 'sha256:' + digest(3),
      restarts: 2,
      state: 'running',
    },
  ]);
  for (const f of ['processes', 'containers'])
    assert.doesNotMatch(
      readFileSync(dir + '/' + f + '.ndjson', 'utf8'),
      /canary/,
    );
});
test('the inventory CLI runs only as the main module', (t) => {
  const dir = scratch(t, '.inventory-');
  // An empty PATH stops it at its first command, which proves that it started.
  const cli = (file) =>
    spawnSync(process.execPath, [file, dir, '0'], { env: { PATH: '' } }).status;
  assert.equal(cli(beside('./inventory.mjs')), 1);
  // Another module of that name imports it without running it.
  writeFileSync(
    dir + '/inventory.mjs',
    'import ' + JSON.stringify(beside('./inventory.mjs')) + ';\n',
  );
  assert.equal(cli(dir + '/inventory.mjs'), 0);
});
test('the campaign gate reseals every expected pass', () => {
  const builders = ['x', 'y'].map((block) => ({ block, engine: 'surch' }));
  const passes = [
    manifest({ block: 'x' }),
    manifest({ block: 'y' }),
    manifest({ serving: true, engine: 'ES', block: 'e' }),
    manifest({ serving: true, block: 's' }),
  ];
  const gate = (change = () => {}) => {
    const x = structuredClone(passes);
    return m.gate(change(x) ?? x, builders);
  };
  assert.equal(gate(), 'PASS');
  for (const said of ['PASS', 'FAIL', true, undefined, null, {}, []])
    assert.equal(m.gate(said, builders), 'OPEN');
  for (const change of [
    (x) => x.slice(1),
    (x) => x.slice(0, 3),
    (x) => [...x, manifest({ block: 'z' })],
    (x) => [...x, x[0]],
    (x) => void (x[0].block = x[0].providerBlock = 'z'),
    (x) => void (x[2].block = x[2].providerBlock = 's'),
    (x) => void (x[2] = manifest({ serving: true, block: 'e' })),
    (x) => void (x[0] = manifest({ engine: 'ES', block: 'x' })),
    (x) => void (x[3].cache[0].after = 9),
    (x) => void (x[1].zone = 'nl-ams-1'),
    (x) => void delete x[2].windows.B,
    (x) => void delete x[3].windows.M,
    (x) => void delete x[3].windows.restore,
    (x) => void (x[2].windows.B = x[2].samples),
    (x) => void (x[3].windows.M[1].engine.throttled = -1),
    (x) => void (x[3].windows.M[0].engine.throttled = 1),
    (x) => void (x[2].windows.restore[0].engine.peak = 20),
  ])
    assert.equal(gate(change), 'OPEN', String(change));
  const crash = (x) => void (x[3].samples[1].engine.oom = 1);
  assert.equal(gate(crash), 'FAIL');
  // The crash is reported whatever else is missing.
  assert.equal(
    gate((x) => {
      crash(x);
      return x.slice(1);
    }),
    'FAIL',
  );
});
