import { files, deps, root as monthlyRoot } from './audit.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './es-audit.mjs';
import { digest, P } from './reframe.mjs';
const h = digest(1),
  engine = { platform: digest('platform'), config: digest('config') },
  t = {
    run: 'E21',
    engine,
    producer: { platform: digest('producer'), config: digest('image') },
    root: monthlyRoot,
    artifacts: Object.fromEntries(
      'archive manifest logs settings counts inventory'
        .split(' ')
        .map((k) => [k, digest(k)]),
    ),
    settings: m.monthlySettings,
    lost: 0,
    failed: 0,
    heap: 62000,
    xms: 62000,
    translog: 'request',
    retries: 0,
    recovered: 0,
    oom: 0,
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
    counts: [1, 31].map((time) => ({ time, docs: P.docs, shards: 1 })),
  };
const pins = { ...t, files, deps, reviewer: h, handoff: digest(t) };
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

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
test('optional lower bound uses only proved costs', () => {
  for (const lastNegative of [null, false, '']) {
    const x = { lastNegative, error: 0, wall: 100 };
    assert.equal(m.lower(x), null);
    assert.equal(
      m.lower({
        ...x,
        intervalProof: h,
        interval: {
          checks: 1,
          sleep: 5,
          stats: 1,
          counts: 2,
          scheduling: 3,
          note: 'x',
        },
      }),
      88,
    );
  }
});
test('short counts, recipe failures and swapped artifacts', () => {
  for (const change of [
    { counts: [t.counts[0], { ...t.counts[1], time: 2 }] },
    { engines: 'ES' },
    { oom: 1 },
    { artifacts: { ...t.artifacts, logs: t.artifacts.archive } },
  ]) {
    const x = { ...t, ...change };
    assert.equal(m.audit(x, { ...pins, handoff: digest(x) }).status, 'OPEN');
  }
});
test('closed failure permits one bound E-new audit', (ctx) => {
  const dir = mkdtempSync('./.audit-');
  ctx.after(() => rmSync(dir, { recursive: true }));
  const failure = { run: 'E21', reason: 'lost', proof: h, reconciled: true };
  assert.throws(() => m.claim({ status: 'FAIL', failure }, dir + '/forged'));
  const ref = m.audit(null, { ...pins, failure });
  const next = m.claim(ref, dir + '/first', dir);
  assert.throws(() => m.claim(ref, dir + '/second', dir));
  const x = { ...t, run: 'E-new', wall: 700, endMs: 700001, claim: next.id };
  const receipt = m.audit(x, {
    ...pins,
    run: 'E-new',
    prior: ref,
    claim: next,
    handoff: digest(x),
  });
  assert.ok(m.verifiedReference(receipt));
  const g = {
    run: x.run,
    root: x.root,
    inventory: h,
    generation: h,
    count: P.docs,
    shards: 1,
    immutable: true,
  };
  assert.ok(m.generation(g, receipt));
  assert.ok(!m.generation({ ...g, root: digest(9) }, receipt));
});
test('bad trace still produces OPEN', (ctx) => {
  const dir = mkdtempSync('./.audit-');
  ctx.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(dir + '/trace', '{');
  writeFileSync(dir + '/pins', JSON.stringify(pins));
  const child = spawnSync(process.execPath, [
    'es-audit.mjs',
    dir + '/trace',
    dir + '/pins',
    dir + '/out',
  ]);
  assert.equal(child.status, 0);
  assert.equal(JSON.parse(readFileSync(dir + '/out')).status, 'OPEN');
});
