import { spawnSync } from 'node:child_process';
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

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { artifact } from './evidence.mjs';
import { sha } from './reframe.mjs';
const closed = (trace, reason, base = pins) => ({
  run: 'E21',
  reason,
  proof: h,
  reconciled: true,
  evidence: m.failureEvidence(trace, base, reason),
});
test('six artifacts need six distinct digests', () => {
  // The trace and its pins agree on the repeated digest.
  const artifacts = { ...t.artifacts, logs: t.artifacts.archive },
    x = { ...t, artifacts };
  const a = m.audit(x, { ...pins, artifacts, handoff: digest(x) });
  assert.equal(a.status, 'OPEN');
  assert.equal(a.checks.logs, false);
});
test('a failure closes only on the evidence it reconciled', () => {
  const status = (x, base, failure) =>
    m.audit(x, { ...base, failure }).status;
  const torn = { ...t, continuous: false },
    base = { ...pins, handoff: digest(torn) };
  assert.equal(status(torn, base, closed(torn, 'corrupt', base)), 'FAIL');
  assert.equal(status(null, pins, closed(null, 'lost')), 'FAIL');
  const foreign = { ...t, settings: { ...t.settings, threads: 8 } },
    other = { ...pins, handoff: digest(foreign) };
  assert.equal(
    status(foreign, other, closed(foreign, 'incompatible', other)),
    'FAIL',
  );
  // Nothing is lost here, and nothing is corrupt in a missing trace.
  assert.equal(status(torn, base, closed(torn, 'lost', base)), 'OPEN');
  assert.equal(status(null, pins, closed(null, 'corrupt')), 'OPEN');
  assert.equal(status(null, pins, closed(null, 'incompatible')), 'OPEN');
  // A populated failure says nothing about another state of the evidence.
  const stale = closed(torn, 'corrupt', base);
  assert.equal(status(foreign, other, stale), 'OPEN');
  assert.equal(status({ ...torn, log: null }, base, stale), 'OPEN');
  assert.equal(status(null, pins, { ...stale, evidence: undefined }), 'OPEN');
  // A wrong handoff digest or pin set is an incomplete audit, not a bad trace.
  const lacking = { ...pins, handoff: h };
  for (const reason of ['lost', 'corrupt', 'incompatible'])
    assert.equal(status(t, lacking, closed(t, reason, lacking)), 'OPEN');
  const unpinned = { ...pins, files: [] };
  for (const reason of ['lost', 'corrupt', 'incompatible'])
    assert.equal(status(t, unpinned, closed(t, reason, unpinned)), 'OPEN');
  assert.equal(status(t, pins, closed(t, 'corrupt')), 'PASS');
});
test('a claim that cannot be written out stays available', (ctx) => {
  const dir = mkdtempSync('./.audit-');
  ctx.after(() => rmSync(dir, { recursive: true }));
  const ref = m.audit(null, { ...pins, failure: closed(null, 'lost') });
  assert.throws(() => m.claim(ref, dir + '/absent/out', dir));
  writeFileSync(dir + '/taken', 'kept');
  assert.throws(() => m.claim(ref, dir + '/taken', dir));
  assert.equal(readFileSync(dir + '/taken', 'utf8'), 'kept');
  assert.throws(() => m.claim(ref, dir + '/first', dir + '/absent'));
  assert.deepEqual(readdirSync(dir), ['taken']);
  const claim = m.claim(ref, dir + '/first', dir);
  const read = (f) => JSON.parse(readFileSync(join(dir, f)));
  assert.deepEqual(read('first'), claim);
  assert.deepEqual(read(ref.id + '.claim'), claim);
  // The second caller leaves neither a receipt nor a changed ledger.
  assert.throws(() => m.claim(ref, dir + '/second', dir));
  assert.deepEqual(readdirSync(dir).sort(), [
    ref.id + '.claim',
    'first',
    'taken',
  ].sort());
});
test('the CLI hashes six files on disk', (ctx) => {
  const dir = mkdtempSync('./.audit-');
  ctx.after(() => rmSync(dir, { recursive: true }));
  const paths = {},
    artifacts = {};
  for (const k of Object.keys(t.artifacts)) {
    paths[k] = join(dir, k);
    writeFileSync(paths[k], 'export of ' + k);
    artifacts[k] = sha('export of ' + k);
  }
  const trace = { ...t, artifacts };
  let n = 0;
  const cli = (change = {}, file = 'trace') => {
    const out = join(dir, 'out-' + n++);
    writeFileSync(dir + '/trace', JSON.stringify(trace));
    writeFileSync(
      dir + '/pins',
      JSON.stringify({
        ...pins,
        artifacts,
        paths,
        handoff: digest(trace),
        ...change,
      }),
    );
    const child = spawnSync(
      process.execPath,
      ['es-audit.mjs', join(dir, file), dir + '/pins', out],
      { encoding: 'utf8' },
    );
    return {
      code: child.status,
      stderr: child.stderr,
      receipt: existsSync(out) ? JSON.parse(readFileSync(out)) : null,
    };
  };
  assert.equal(cli().receipt.status, 'PASS');
  // An unreadable trace is no missing trace. Nothing is published.
  const unread = cli({}, '.');
  assert.equal(unread.code, 2);
  assert.equal(unread.receipt, null);
  assert.ok(!unread.stderr.includes(dir));
  writeFileSync(paths.logs, 'tampered');
  const tampered = { ...trace, artifacts: { ...artifacts, logs: sha('tampered') } };
  const { receipt } = cli();
  assert.equal(receipt.status, 'OPEN');
  assert.equal(receipt.checks.logs, false);
  assert.equal(receipt.checks.archive, true);
  assert.equal(
    cli({
      failure: closed(tampered, 'corrupt', { ...pins, artifacts }),
    }).receipt.status,
    'FAIL',
  );
  rmSync(paths.logs);
  assert.equal(cli().receipt.checks.logs, false);
});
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
    { log: t.wall + 1 },
  ]) {
    const x = { ...t, ...change };
    assert.equal(m.audit(x, { ...pins, handoff: digest(x) }).status, 'OPEN');
  }
});
test('closed failure permits one bound E-new audit', (ctx) => {
  const dir = mkdtempSync('./.audit-');
  ctx.after(() => rmSync(dir, { recursive: true }));
  const failure = closed(null, 'lost');
  assert.throws(() => m.claim({ status: 'FAIL', failure }, dir + '/forged'));
  const ref = m.audit(null, { ...pins, failure });
  assert.equal(ref.status, 'FAIL');
  const next = m.claim(ref, dir + '/first', dir);
  assert.throws(() => m.claim(ref, dir + '/second', dir));
  const x = { ...t, run: 'E-new', wall: 700, endMs: 700001, claim: next.id };
  const renewed = {
    ...pins,
    run: 'E-new',
    prior: ref,
    claim: next,
    handoff: digest(x),
  };
  const receipt = m.audit(x, renewed, dir);
  assert.equal(receipt.status, 'PASS');
  assert.ok(m.verifiedReference(receipt));
  m.verifiedReference(JSON.parse(artifact('es-audit.json', receipt)));
  // The claim in memory proves nothing without its line in the ledger.
  const empty = mkdtempSync(dir + '/empty-');
  for (const ledger of [undefined, empty, dir + '/absent'])
    assert.equal(m.audit(x, renewed, ledger).status, 'OPEN');
  for (const other of ['{', '{}', JSON.stringify({ ...next, root: h })]) {
    writeFileSync(join(empty, ref.id + '.claim'), other);
    assert.equal(m.audit(x, renewed, empty).status, 'OPEN');
  }
  const g = {
    run: x.run,
    root: x.root,
    inventory: h,
    generation: h,
    count: P.docs,
    shards: 1,
    immutable: true,
    engine,
  };
  assert.ok(m.generation(g, receipt));
  for (const other of [
    undefined,
    { platform: engine.platform },
    { ...engine, platform: digest('other') },
    { ...engine, config: digest('other') },
  ])
    assert.ok(!m.generation({ ...g, engine: other }, receipt));
  for (const other of [null, { ...engine, config: 'tag' }]) {
    const { id, ...body } = { ...receipt, engine: other };
    assert.ok(!m.verifiedReference({ ...body, id: digest(body) }));
  }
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
