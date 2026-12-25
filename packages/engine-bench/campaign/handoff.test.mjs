import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './handoff.mjs';
import { digest } from './reframe.mjs';
const identity = { host: digest(1), run: digest(2), phase: 1, role: 'build' },
  rows = Object.fromEntries(
    m.files.build.map((k) => [k, [{ count: 1 }, { count: 2 }]]),
  );
test('rollover', () => {
  let x = m.pack(identity, rows, false, 15);
  assert.equal(x.archive.parts.length, Object.keys(rows).length * 2);
  assert.deepEqual(m.verify(x, { identity, root: x.root }), rows);
  x.archive.parts[0].name = '../bad';
  assert.throws(() => m.verify(x, { identity, root: x.root }));
});
test('missing shape', () => assert.throws(() => m.pack(identity, {})));
test('partial rejects canaries', () =>
  assert.throws(() =>
    m.pack(
      identity,
      { terminal: [{ status: 'PARTIAL', jwt: 'secret' }] },
      true,
    ),
  ));

import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  readdirSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
test('refuse leaked identity and incomplete DONE, retain surviving PARTIAL', () => {
  const terminal = [{ status: 'PARTIAL' }];
  assert.throws(() =>
    m.pack({ ...identity, token: 'secret' }, { terminal }, true),
  );
  const x = m.pack(identity, { terminal, counts: rows.counts }, true);
  assert.ok(m.verify(x, { identity, root: x.root }).counts);
  const { counts, ...rest } = rows;
  assert.throws(() => m.pack(identity, rest));
});
test('permutation preserves valid sets, never repeated members or forged sums', () => {
  const { archive } = m.pack(identity, rows);
  const verify = () =>
    m.verify(
      { archive, root: digest(archive) },
      { identity, root: digest(archive) },
    );
  archive.parts.reverse();
  const sums = () =>
    (archive.sums = archive.parts
      .map((p) => p.sha256 + '  ' + p.name + '\n')
      .join(''));
  sums();
  assert.deepEqual(verify(), rows);
  archive.sums = 'bad';
  assert.throws(verify);
  archive.parts.push(archive.parts[0]);
  sums();
  assert.throws(verify);
});
test('flag CLIs and durable DONE refuse stale mirrors', (t) => {
  const dir = mkdtempSync('./.handoff-'),
    dst = dir + '/dst';
  t.after(() => {
    try {
      chmodSync(dst, 0o700);
    } catch {}
    rmSync(dir, { recursive: true });
  });
  const call = (script, ...args) =>
    spawnSync(
      '/bin/bash',
      [script, '--role', 'build', '--slot', 'S-A', ...args],
      { env: { BENCH_PROFILE: 'reframe', REFRAME_NODE: process.execPath } },
    );
  writeFileSync(dir + '/src', JSON.stringify({ identity, rows }));
  assert.equal(
    call('pack.sh', '--source', dir + '/src', '--out', dir + '/out').status,
    0,
  );
  const doc = JSON.parse(readFileSync(dir + '/out')),
    pin = { identity, root: doc.root };
  writeFileSync(dir + '/pin', JSON.stringify(pin));
  assert.throws(() => m.mirror(dir + '/out', pin, dst, Date.now() + 10000));
  assert.equal(
    call(
      'collect.sh',
      '--source',
      dir + '/out',
      '--out',
      dst,
      '--pin',
      dir + '/pin',
    ).status,
    0,
  );
  assert.throws(() => m.mirror(dir + '/out', pin, dst));
  assert.ok(!readdirSync(dir).some((k) => k.includes('.stage-')));
});
