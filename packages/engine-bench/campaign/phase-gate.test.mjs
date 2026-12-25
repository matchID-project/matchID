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
// Signs an altered receipt again, so that only the field check can refuse it.
const signed = (change, base = r, gate = release) => {
  const { id, ...x } = structuredClone(base);
  change(x);
  return [
    { ...x, id: digest(x) },
    { ...gate, receipt: digest(x), pins: x.pins, exclusions: x.exclusions },
  ];
};
test('an unsigned change is refused by the digest', () => {
  m.verify(...signed(() => {}));
  assert.throws(() => m.verify({ ...r, pressure: false }, release));
});
for (const [name, change] of [
  ['decision', (x) => (x.decision = 'NO-GO')],
  ['pressure', (x) => (x.pressure = undefined)],
  ['full', (x) => (x.full = 'assumed')],
  ['pin', (x) => (x.pins.surch = 'tag')],
  ['missing row', (x) => x.rows.pop()],
  ['repeated row', (x) => (x.rows[1] = x.rows[0])],
  ['open row', (x) => (x.rows[0].status = 'OPEN')],
  ['row errors', (x) => x.rows[0].errors.push(500)],
  ['row completed', (x) => x.rows[0].completed--],
  ['row compared', (x) => x.rows[0].compared--],
  ['row planned', (x) => x.rows[0].planned++],
  ['missing matrix entry', (x) => x.matrix.pop()],
  ['repeated matrix entry', (x) => (x.matrix[1] = x.matrix[0])],
  ['unmatched entry', (x) => (x.matrix[0].matched = false)],
  ['missing sort', (x) => x.sorts.pop()],
  ['sort without its direction', (x) => (x.sorts[0][0].direction = 'desc')],
  ['sort walk without eligibility', (x) => (x.sorts[0][0].eligible = false)],
  ['no walk on SEXE', (x) => (x.sorts[0][0].walk = false)],
  ['missing negative control', (x) => x.negatives.pop()],
  ['repeated negative control', (x) => (x.negatives[1] = x.negatives[0])],
  ['missing latency', (x) => x.latency.pop()],
  ['one latency case', (x) => (x.latency[0].distinct = 1)],
  ['latency sample', (x) => (x.latency[0].n = 199)],
  ['latency percentile', (x) => (x.latency[0].p = 0.95)],
  ['latency null', (x) => (x.latency[0].es = null)],
  ['latency zero', (x) => (x.latency[0].surch = 0)],
  ['latency regression', (x) => (x.latency[0].surch = 10)],
  ['authorized form', (x) => x.authorized.pop()],
])
  test('a signed receipt with a bad ' + name + ' is refused', () =>
    assert.throws(() => m.verify(...signed(change))),
  );
test('an excluded form may throw, an eligible one may not', async () => {
  const exclusion = {
    form: 'F5',
    feature: 'dates',
    reason: 'socket',
    release: pins.release,
    owner: digest('owner'),
  };
  const throwing = (extra = () => false) => ({
    ...io,
    probe(x) {
      if ((x.engine === 'surch' && x.form === 'F5') || extra(x)) throw Error();
      return io.probe(x);
    },
  });
  const receipt = await run(throwing(), pins, [exclusion]);
  const gate = { pins, exclusions: [exclusion], receipt: receipt.id };
  assert.equal(receipt.decision, 'GO');
  const forms = m.verify(receipt, gate);
  assert.equal(forms.length, 21);
  assert.ok(!forms.includes('F5'));
  // The throw belongs to this form, not to any other one.
  for (const change of [
    (x) => (x.matrix.find((e) => e.form === 'F4').matched = false),
    (x) =>
      Object.assign(
        x.matrix.find((e) => e.form === 'F4'),
        { matched: false, threw: true },
      ),
    (x) => delete x.matrix.find((e) => e.threw).threw,
    (x) => (x.matrix.find((e) => e.threw).matched = true),
    (x) => (x.exclusions = []),
  ])
    assert.throws(() => m.verify(...signed(change, receipt, gate)));
  const other = await run(
    throwing((x) => x.engine === 'ES' && x.form === 'F4'),
    pins,
    [exclusion],
  );
  assert.throws(() =>
    m.verify(other, { ...gate, receipt: other.id }),
  );
});
test('cache receipt rows are rechecked behind a valid digest', () => {
  const { id, ...body } = r;
  const altered = (cache) => {
    const x = { ...body, cache };
    return [
      { ...x, id: digest(x) },
      { ...release, receipt: digest(x) },
    ];
  };
  m.verify(...altered(r.cache));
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
    assert.throws(() => m.verify(...altered(cache)));
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
test('release demands full, finite latencies and diverse cases', () => {
  assert.throws(() => m.verify(r, { ...release, full: 'verified' }));
  // In memory a non-finite value signs exactly like null, and is refused too.
  for (const es of [Infinity, NaN, '2'])
    assert.throws(() => m.verify(...signed((x) => (x.latency[0].es = es))));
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
