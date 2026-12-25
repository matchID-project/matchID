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
test('second page', async () => {
  await assert.rejects(
    m.fresh(
      (prefix, token) => ({
        ok: true,
        truncated: !token,
        next: 'next',
        keys: token ? ['old'] : [],
      }),
      1,
    ),
  );
  await assert.rejects(m.fresh(() => ({ ok: false }), 1));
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
    ['S-B', { run: 'r', slot: 'S-B' }, [[key]]],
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
});
test('the real START key and stage deadline', async () => {
  await m.fresh(
    store({ 'r/results/': [['r/results/S-A/signals/x/START.json']] }).list,
    'r',
    'S-A',
    { ...own, runId: 'x' },
  );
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
