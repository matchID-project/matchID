import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './es-audit.mjs';
import { digest, P } from './reframe.mjs';
const h = digest(1),
  engine = { platform: h, config: h },
  t = {
    run: 'E21',
    engine,
    producer: engine,
    root: h,
    artifacts: Object.fromEntries(
      'archive manifest logs settings counts inventory'
        .split(' ')
        .map((k) => [k, h]),
    ),
    settings: m.monthlySettings,
    lost: 0,
    failed: 0,
    heap: 62000,
    wall: 690.758,
    log: 683,
    continuous: true,
    startMs: 1,
    endMs: 690759,
    terminal: 'success',
    host: 'PRO2-L',
    engines: ['ES'],
    coverage: true,
    quiet: true,
    refreshed: true,
    counts: [1, 2].map((time) => ({ time, docs: P.docs, shards: 1 })),
  };
const pins = { ...t, handoff: digest(t) };
test('recovery without poll bound', () => {
  assert.equal(m.audit(null, pins).status, 'OPEN');
  const a = m.audit(t, pins);
  assert.equal(a.status, 'PASS');
  assert.equal(a.L, null);
  assert.equal(m.generation(null, a), false);
});
for (const change of [
  { run: 'E1' },
  { run: 'E2' },
  { engines: ['ES', 'idle'] },
  { settings: null },
  { root: 'bad' },
  { engine: { tag: 'tag' } },
  { counts: [] },
  { log: null },
  { continuous: false },
])
  test('reject ' + JSON.stringify(change), () => {
    let x = { ...t, ...change };
    assert.equal(m.audit(x, { ...pins, handoff: digest(x) }).status, 'OPEN');
  });
test('complete interval only', () => {
  const x = { wall: 20, error: 1, interval: { sleep: 5 }, intervalProof: h };
  assert.equal(m.lower(x), null);
  Object.assign(x.interval, { checks: 1, stats: 1, counts: 1, scheduling: 1 });
  assert.equal(m.lower(x), 10);
});
