import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './boot-check.mjs';
const ready = {
  slot: 'driver',
  credentials: true,
  heartbeat: 170,
  ready: 290,
  supervised: true,
  hostControls: false,
  disk: 'sbs_5k',
  device: 'b',
  attached: 'b',
  root: 'a',
  mount: '/srv/bench',
  iops: 5000,
  peakBytes: 10e9,
  swap: 0,
  materialized: true,
};
for (const k of [
  'credentials',
  'materialized',
  'attached',
  'mount',
  'device',
  'disk',
  'iops',
])
  test('missing ' + k, () =>
    assert.throws(() => m.readiness({ ...ready, [k]: null })),
  );
test('late or oversized', () => {
  m.readiness(ready);
  for (const x of [{ ready: 296 }, { peakBytes: 21e9 }, { root: 'b' }])
    assert.throws(() => m.readiness({ ...ready, ...x }));
});
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
test('an absent or unknown slot blocks readiness', () => {
  const unseeded = { materialized: false, swap: 999, peakBytes: 0 };
  for (const slot of [undefined, null, '', 'Driver', 'other'])
    for (const evidence of [ready, { ...ready, ...unseeded }])
      assert.throws(() => m.readiness({ ...evidence, slot }));
  for (const [k, v] of Object.entries(unseeded))
    assert.throws(() => m.readiness({ ...ready, [k]: v }));
  for (const slot of ['S-A', 'S-B', 'S-C', 'E-new', 'serve'])
    m.readiness({ ...ready, ...unseeded, slot, swap: 0 });
});
test('boot entry point fails closed without a slot', (t) => {
  const dir = mkdtempSync(
    fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
  );
  t.after(() => rmSync(dir, { recursive: true }));
  const boot = (evidence) => {
    const file = join(dir, 'boot.json');
    writeFileSync(file, JSON.stringify(evidence));
    return spawnSync(
      '/bin/bash',
      [
        fileURLToPath(new URL('bootstrap.sh', import.meta.url)),
        '--check-boot',
        file,
      ],
      {
        env: {
          BENCH_PROFILE: 'reframe',
          PATH: '',
          REFRAME_NODE: process.execPath,
        },
        timeout: 5000,
      },
    ).status;
  };
  assert.equal(boot(ready), 0);
  assert.equal(boot({ ...ready, slot: undefined }), 2);
  assert.equal(boot({ ...ready, materialized: false }), 2);
});
// Each prefix is a list of pages. Tokens are page numbers.
const store = (pages = {}) => {
  const seen = [];
  return {
    seen,
    list(prefix, token) {
      seen.push(prefix + (token ?? ''));
      const all = pages[prefix] ?? [[]],
        n = Number(token ?? 0);
      return {
        ok: true,
        keys: all[n],
        truncated: n + 1 < all.length,
        next: String(n + 1),
      };
    },
  };
};
const own = { run: 'r', slot: 'S-A' },
  key = 'r/signals/S-A/startup';
test('fresh accepts empty trees and its own startup signal', async () => {
  const empty = store({ 'r/results/': [[], [], []] });
  await m.fresh(empty.list, 'r', 'S-A', own);
  assert.deepEqual(empty.seen, [
    'r/results/',
    'r/results/1',
    'r/results/2',
    'r/snap/',
    'r/signals/',
    'r/sync/',
    'r/parts/',
  ]);
  for (const pages of [[[key]], [[], [key]]])
    await m.fresh(store({ 'r/signals/': pages }).list, 'r', 'S-A', own);
});
test('fresh refuses any object it does not own', async () => {
  for (const prefix of ['results', 'snap', 'signals', 'sync', 'parts'])
    for (const pages of [[['old']], [[], [], ['old']]])
      await assert.rejects(
        m.fresh(store({ ['r/' + prefix + '/']: pages }).list, 'r', 'S-A', own),
        /stale destination/,
      );
  for (const [slot, startup, pages] of [
    ['S-A', { run: 'other', slot: 'S-A' }, [[key]]],
    ['S-A', { run: 'r', slot: 'S-B' }, [[key]]],
    ['S-A', undefined, [[key]]],
    [undefined, own, [[key]]],
    ['S-A', own, [[key, key]]],
    ['S-A', own, [[key], [key]]],
    ['S-A', own, [['q/signals/S-A/startup']]],
  ])
    await assert.rejects(
      m.fresh(store({ 'r/signals/': pages }).list, 'r', slot, startup),
      /stale destination/,
    );
  await assert.rejects(
    m.fresh(store({ 'r/results/': [[key]] }).list, 'r', 'S-A', own),
  );
});
const started = { ...own, runId: 'x' },
  start = 'r/results/S-A/signals/x/START.json';
test('slots that boot together do not refuse each other', async () => {
  const signals = [
      ['r/signals/driver/startup'],
      [key, 'r/signals/S-B/startup'],
      ['r/signals/S-C/startup', 'r/signals/serve/startup'],
    ],
    results = [
      [start, 'r/results/S-B/signals/y/START.json'],
      ['r/results/serve/signals/20261224-1/journal/0001-20261224T101500Z.log'],
      ['r/results/S-A/signals/x/journal/0000-20261224T101500Z.log'],
      ['r/results/S-A/signals/x/journal/0001-20261224T101600Z.log'],
    ];
  const pages = { 'r/signals/': signals, 'r/results/': results };
  await m.fresh(store(pages).list, 'r', 'S-A', started);
  const sibling = { run: 'r', slot: 'S-B', runId: 'y' };
  await m.fresh(store(pages).list, 'r', 'S-B', sibling);
  // A sibling only signals. Any other object of any slot is stale.
  for (const [prefix, stale] of [
    ['signals', 'r/signals/startup'],
    ['signals', 'r/signals/S-D/startup'],
    ['signals', 'r/signals/S-B/startup/x'],
    ['signals', 'r/signals/S-B/ready'],
    ['signals', 'q/signals/S-B/startup'],
    ['results', 'r/results/S-B/START.json'],
    ['results', 'r/results/S-B/DONE.json'],
    ['results', 'r/results/S-B/indexing.0.ndjson'],
    ['results', 'r/results/S-B/signals/y/DONE.json'],
    ['results', 'r/results/S-B/signals/../START.json'],
    ['results', 'r/results/S-D/signals/y/START.json'],
    ['snap', 'r/snap/S-B/signals/y/START.json'],
    ['sync', 'r/signals/S-B/startup'],
    ['results', 'r/results/S-B/signals/y/journal/passwd'],
    // A journal of its own slot under another boot is a former attempt.
    ['results', 'r/results/S-A/signals/w/journal/0001-20261224T101500Z.log'],
  ])
    await assert.rejects(
      m.fresh(
        store({ ...pages, ['r/' + prefix + '/']: [[stale]] }).list,
        'r',
        'S-A',
        started,
      ),
      /stale destination/,
      stale,
    );
});
test('START.json belongs to this run, slot and boot, once', async () => {
  const check = (pages, startup = started, prefix = 'results') =>
    m.fresh(store({ ['r/' + prefix + '/']: pages }).list, 'r', 'S-A', startup);
  await check([[start]]);
  await check([[], [start]]);
  for (const [pages, startup, prefix] of [
    [[['r/results/S-A/signals/old/START.json']]],
    [[[start, start]]],
    [[[start], [start]]],
    [[[start]], started, 'signals'],
    [[[start]], started, 'snap'],
    [[['q/results/S-A/signals/x/START.json']]],
    [[[start]], own],
    [[[start]], { ...started, run: 'q' }],
    [[[start]], { ...started, slot: 'S-B' }],
    [[[start]], null],
  ])
    await assert.rejects(
      check(pages, startup, prefix),
      /stale destination/,
      JSON.stringify([pages, startup, prefix]),
    );
});
test('fresh refuses denied, partial or looping listings', async () => {
  const page = { ok: true, keys: [], truncated: false };
  for (const bad of [
    { ...page, ok: undefined },
    { ...page, keys: undefined },
    { ...page, truncated: undefined },
    { ...page, truncated: true },
    { ...page, truncated: true, next: '' },
    { ...page, truncated: true, next: 'same' },
  ])
    await assert.rejects(m.fresh(() => bad, 'r', 'S-A', own));
  await assert.rejects(
    m.fresh(
      () => {
        throw Error('denied');
      },
      'r',
      'S-A',
      own,
    ),
  );
});

import { driver } from './load.fixture.mjs';
import { sha } from './reframe.mjs';
import { plan } from './u100-plan.mjs';
test('root-only driver, finite clocks and no seed on builders', () => {
  const { disk, device, attached, mount, iops, ...root } = ready;
  m.readiness(root);
  for (const heartbeat of [null, -1, Infinity])
    assert.throws(() => m.readiness({ ...root, heartbeat }));
  assert.throws(() => m.readiness({ ...ready, slot: 'S-A' }));
  const builder = { ...ready, slot: 'S-A', materialized: false };
  m.readiness(builder);
  assert.throws(() => m.readiness({ ...builder, seed: 'driver.seed' }));
  assert.throws(() => m.readiness({ ...builder, materialized: true }));
  for (const evidence of [root, builder]) {
    // Ready before the first heartbeat, or at no usable time.
    for (const t of [null, undefined, NaN, Infinity, '290', -1, 169, 295.1])
      assert.throws(() => m.readiness({ ...evidence, ready: t }), String(t));
    m.readiness({ ...evidence, ready: 295 });
  }
  // A driver without a Block shows no trace of one.
  for (const stray of [{ device }, { attached }, { mount }, { iops }])
    assert.throws(() => m.readiness({ ...root, ...stray }));
});
test('stage deadline', async () => {
  const p = plan(42, sha('x')),
    { bytes, key } = driver(p);
  for (const t of [null, -1, 296])
    assert.throws(() => m.stage(p, bytes, key, sha(bytes), () => t));
  assert.equal(m.stage(p, bytes, key, sha(bytes), () => 295).csv.length, 1100);
});
test('boot enforces sentinel before any listing or publication', async () => {
  let listed = false;
  await assert.rejects(
    m.boot(
      {
        sentinel: () => false,
        list: () => {
          listed = true;
        },
      },
      {},
    ),
  );
  assert.ok(!listed);
});
import { mkdirSync } from 'node:fs';
// One staged slot on disk and a host that records each step.
function guest(t, slot = 'S-A', change = {}) {
  const root = mkdtempSync(
    fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
  );
  t.after(() => rmSync(root, { recursive: true }));
  const work = plan(42, sha('x')),
    { bytes, key: secret } = driver(work);
  const pin = { config: sha('config'), platform: sha('platform') },
    path = slot === 'driver' ? 'driver.seed' : 'producer',
    data = slot === 'driver' ? bytes : Buffer.from('image');
  const member = { path, bytes: data.length, sha256: sha(data) };
  const tree = {
    draft: false,
    missing: [],
    files: slot === 'driver' ? [member] : [],
    images: slot === 'driver' ? [] : [{ ...member, ...pin }],
    slots: { [slot]: { roots: [path], userData: 'x' } },
  };
  const inventory = {
    seed: sha(bytes),
    images: slot === 'driver' ? {} : { producer: pin },
    slots: { [slot]: { roots: [path], userData: sha('x') } },
  };
  const role = assemble(tree, inventory)[slot];
  mkdirSync(join(root, slot, 'files'), { recursive: true });
  writeFileSync(join(root, slot, 'files', path), data);
  writeFileSync(join(root, slot, 'manifest.json'), JSON.stringify(role));
  writeFileSync(join(root, slot, 'user-data'), 'x');
  const steps = [];
  const pages = store({ 'r/signals/': [['r/signals/' + slot + '/startup']] });
  const facts = { ...ready, slot, materialized: undefined, seed: undefined };
  const io = { root };
  for (const [name, value] of Object.entries({
    sentinel: () => ({ run: 'r', slot, runId: 'x' }),
    timer: () => true,
    guard: () => true,
    credentials: () => true,
    manifest: () => tree,
    list: pages.list,
    seed: () => ({ key: secret, plan: work }),
    elapsed: () => 200,
    inspect: () => facts,
    ready: (x) => (x ? x.csv.length : 'ready'),
    ...change,
  }))
    io[name] = (...args) => {
      if (steps.at(-1) !== name) steps.push(name);
      return value(...args);
    };
  return { io, steps, root, release: { run: 'r', inventory }, facts };
}
test('boot runs every step in order and publishes last', async (t) => {
  const builder = guest(t);
  assert.equal(await m.boot(builder.io, builder.release), 'ready');
  assert.deepEqual(builder.steps, [
    'sentinel',
    'timer',
    'guard',
    'credentials',
    'manifest',
    'list',
    'inspect',
    'ready',
  ]);
  const x = guest(t, 'driver');
  assert.equal(await m.boot(x.io, x.release), 1100);
  assert.deepEqual(x.steps.slice(-5), [
    'list',
    'seed',
    'elapsed',
    'inspect',
    'ready',
  ]);
});
for (const [name, change, last] of [
  ['another run', { sentinel: () => ({ run: 'q', slot: 'S-A', runId: 'x' }) }, 'sentinel'],
  ['an unknown slot', { sentinel: () => ({ run: 'r', slot: 'S-D', runId: 'x' }) }, 'sentinel'],
  ['no run ID', { sentinel: () => ({ run: 'r', slot: 'S-A' }) }, 'sentinel'],
  ['a run ID that walks up', { sentinel: () => ({ run: 'r', slot: 'S-A', runId: '../S-B' }) }, 'sentinel'],
  ['a dot run ID', { sentinel: () => ({ run: 'r', slot: 'S-A', runId: '..' }) }, 'sentinel'],
  ['a slot absent from the release', { sentinel: () => ({ run: 'r', slot: 'S-B', runId: 'x' }) }, 'manifest'],
  ['no timer', { timer: () => 'yes' }, 'timer'],
  ['no guard', { guard: () => false }, 'guard'],
  ['no credentials', { credentials: () => undefined }, 'credentials'],
  ['a draft manifest', { manifest: () => ({ draft: true, missing: [], files: [], images: [], slots: {} }) }, 'manifest'],
  ['a stale store', { list: () => ({ ok: true, truncated: false, keys: ['r/results/S-A/DONE.json'] }) }, 'list'],
  ['facts of another slot', { inspect: () => ({ ...ready, slot: 'S-B', materialized: undefined }) }, 'inspect'],
  ['a late host', { inspect: () => ({ ...ready, slot: 'S-A', materialized: undefined, ready: 296 }) }, 'inspect'],
])
  test('boot stops at the step that shows ' + name, async (t) => {
    const x = guest(t, 'S-A', change);
    await assert.rejects(m.boot(x.io, x.release));
    assert.equal(x.steps.at(-1), last);
  });
test('boot rehashes the staged bytes before any listing', async (t) => {
  const x = guest(t);
  writeFileSync(join(x.root, 'S-A/files/producer'), 'imagE');
  await assert.rejects(m.boot(x.io, x.release), /member digest/);
  assert.equal(x.steps.at(-1), 'manifest');
});
import { assemble } from './release-tree.mjs';
