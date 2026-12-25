import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './phase-gate.mjs';
import { digest } from './reframe.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
const pins = Object.fromEntries(
    ['release', 'backend', 'mapping', 'ES', 'surch', 'plan'].map((k) => [
      k,
      digest(k),
    ]),
  ),
  r = await run(io, pins),
  release = { receipt: r.id, pins, exclusions: [] };
test('eligible only', () => {
  assert.equal(m.verify(r, release).length, 22);
  assert.throws(() => m.verify(r, release, ['other']));
});
for (const key of [
  'rows',
  'decision',
  'pressure',
  'latency',
  'sorts',
  'cache',
  'exclusions',
  'pins',
])
  test('altered ' + key, () =>
    assert.throws(() => m.verify({ ...r, [key]: null }, release)),
  );
test('cache receipt rows are rechecked behind a valid digest', () => {
  const { id, ...body } = r;
  const signed = (cache) => {
    const x = { ...body, cache };
    return [
      { ...x, id: digest(x) },
      { ...release, receipt: digest(x) },
    ];
  };
  m.verify(...signed(r.cache));
  for (const cache of [
    r.cache.slice(1),
    [r.cache[1], ...r.cache.slice(1)],
    ...[
      { request: 1 },
      { request: null },
      { control: false },
      { calls: 1 },
    ].map((x) => [{ ...r.cache[0], ...x }, ...r.cache.slice(1)]),
    r.cache.map((x) => (x.engine === 'ES' ? { ...x, query: null } : x)),
  ])
    assert.throws(() => m.verify(...signed(cache)));
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
test('release demands full, finite latencies and diverse cases', () => {
  assert.throws(() => m.verify(r, { ...release, full: 'verified' }));
  for (const change of [{ distinct: 1 }, { es: Infinity }, { surch: 10 }]) {
    const { id, ...x } = structuredClone(r);
    Object.assign(x.latency[0], change);
    assert.throws(() =>
      m.verify({ ...x, id: digest(x) }, { ...release, receipt: digest(x) }),
    );
  }
});
test('basename shell dispatch, pinned work and verifier output', (t) => {
  const dir = mkdtempSync('./.gate-');
  t.after(() => rmSync(dir, { recursive: true }));
  const env = {
    PATH: '',
    BENCH_PROFILE: 'reframe',
    REFRAME_RELEASE: dir + '/release',
    REFRAME_RECEIPT: dir + '/receipt',
    REFRAME_NODE: process.execPath,
  };
  writeFileSync(env.REFRAME_RECEIPT, JSON.stringify(r));
  const save = (x) => {
    writeFileSync(env.REFRAME_RELEASE, JSON.stringify(x));
    env.REFRAME_RELEASE_SHA = digest(x);
  };
  save(release);
  assert.throws(() => m.preflight(env));
  save({ ...release, work: ['csv'] });
  for (const name of [
    'bundle.sh',
    'supervise-m.sh',
    'run-j.sh',
    'replay-run.mjs',
  ]) {
    const cmd = name.endsWith('.sh') ? '/bin/bash' : process.execPath;
    const child = spawnSync(cmd, [name, '--verify'], { env });
    assert.equal(child.status, 0, String(child.stderr));
    assert.deepEqual(JSON.parse(child.stdout), r.authorized);
  }
  env.REFRAME_RELEASE_SHA = digest(0);
  assert.throws(() => m.preflight(env));
});
