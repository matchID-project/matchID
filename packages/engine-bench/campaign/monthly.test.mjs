import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './monthly.mjs';
import { P, digest } from './reframe.mjs';
import { monthlySettings as s } from './es-audit.mjs';
const plan = {
    root: digest(1),
    threads: 30,
    target: P.docs,
    uidProof: digest(2),
  },
  run = {
    ...plan,
    live: s,
    submitted: s,
    final: s,
    failed: 0,
    dropped: 0,
    hard: 0,
    oom: 0,
    retries: 1,
    recovered: 1,
    distinct: P.docs,
    overwrites: 159812,
    actions: 29516953,
    quiet: true,
    refreshes: 1,
    durable: true,
    log: 600,
    error: 0,
    trigger: 0,
    polls: [
      { start: 592, end: 593, status: 'running' },
      { start: 602, end: 605, status: 'success' },
    ],
    counts: Array.from({ length: 8 }, (_, i) => ({
      docs: i ? P.docs : 1,
      shards: 1,
      writes: 0,
      t: i * 5,
    })),
  };
test('recovered retry and overhead', () => {
  const x = m.producer(run, plan);
  assert.equal(x.L, 592);
  assert.equal(x.wall, 605);
  assert.equal(x.stable, 640);
});
for (const patch of [
  { live: null },
  { live: { ...s, refresh: -1 } },
  { live: { ...s, loader: 'manual' } },
  { live: { ...s, timeout: 11 } },
  { uidProof: null },
  { overwrites: 0 },
  { dropped: 1 },
  { counts: run.counts.slice(1, 5) },
])
  test('refuse ' + Object.keys(patch), () =>
    assert.throws(() => m.producer({ ...run, ...patch }, plan)),
  );
