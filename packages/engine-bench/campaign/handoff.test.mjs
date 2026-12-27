import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './handoff.mjs';
import { digest, sha } from './reframe.mjs';
const sealed = 1790000000;
const identity = {
    host: digest(1),
    run: digest(2),
    phase: 1,
    role: 'build',
    slot: 'S-A',
  },
  rows = {
    ...Object.fromEntries(
      m.files.build.map((k) => [
        k,
        [
          { count: 1, ordinal: 1 },
          { count: 2, ordinal: 2 },
        ],
      ]),
    ),
    terminal: [{ status: 'DONE', end: sealed }],
  };
test('rollover', () => {
  // The terminal line fits alone. Two lines of any other member do not.
  let x = m.pack(identity, rows, false, 37);
  assert.equal(x.archive.parts.length, m.files.build.length * 2 + 1);
  assert.equal(x.archive.parts.at(-1).name, 'terminal.0.ndjson');
  assert.deepEqual(m.verify(x, { identity, root: x.root }), rows);
  x.archive.parts[0].name = '../bad';
  assert.throws(() => m.verify(x, { identity, root: x.root }));
});
test('missing shape', () => assert.throws(() => m.pack(identity, {})));
test('partial rejects canaries', () =>
  assert.throws(() =>
    m.pack(
      identity,
      { terminal: [{ status: 'PARTIAL', end: sealed, jwt: 'secret' }] },
      true,
    ),
  ));

import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
test('refuse leaked identity and incomplete DONE, retain surviving PARTIAL', () => {
  const terminal = [{ status: 'PARTIAL', end: sealed }];
  assert.throws(() =>
    m.pack({ ...identity, token: 'secret' }, { terminal }, true),
  );
  const x = m.pack(identity, { terminal, counts: rows.counts }, true);
  assert.ok(m.verify(x, { identity, root: x.root }).counts);
  const { counts, ...rest } = rows;
  assert.throws(() => m.pack(identity, rest));
});
test('a complete set needs its DONE marker, a partial one its PARTIAL', () => {
  const { terminal, ...rest } = rows;
  assert.throws(() => m.pack(identity, rest));
  for (const marker of [
    [],
    [{ status: 'PARTIAL', end: sealed }],
    [{ status: 'READY', end: sealed }],
    [{ status: 'DONE' }],
    [{ status: 'DONE', end: 1.5 }],
    [{ end: sealed }],
    [terminal[0], terminal[0]],
  ])
    assert.throws(
      () => m.pack(identity, { ...rest, terminal: marker }),
      JSON.stringify(marker),
    );
  assert.throws(() => m.pack(identity, { terminal }, true));
  // Truncating the archive to hide the marker cannot be repaired by resealing.
  const { archive } = m.pack(identity, rows);
  archive.parts.pop();
  archive.sums = archive.sums.replace(/.*terminal.*\n/, '');
  const root = digest(archive);
  assert.throws(() => m.verify({ archive, root }, { identity, root }));
});
test('the slot is part of the pinned identity', () => {
  const x = m.pack(identity, rows);
  assert.throws(() =>
    m.verify(x, { identity: { ...identity, slot: 'S-B' }, root: x.root }),
  );
  for (const slot of [undefined, 'S-D', 'serve', 'driver'])
    assert.throws(() => m.pack({ ...identity, slot }, rows));
  const { slot, ...bare } = identity;
  assert.throws(() => m.pack(bare, rows));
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
test('flag CLIs bind the slot and refuse stale or loose archives', (t) => {
  const dir = mkdtempSync('./.handoff-'),
    dst = dir + '/dst';
  t.after(() => {
    try {
      chmodSync(dst, 0o700);
    } catch {}
    rmSync(dir, { recursive: true });
  });
  const run = (script, ...args) =>
    spawnSync('/bin/bash', [script, ...args], {
      env: {
        BENCH_PROFILE: 'reframe',
        PATH: '',
        REFRAME_NODE: process.execPath,
      },
    }).status;
  const packed = (slot, out, ...rest) =>
    run(
      'pack.sh',
      ...['--role', 'build', '--slot', slot],
      ...['--source', dir + '/src', '--out', dir + '/' + out],
      ...rest,
    );
  writeFileSync(dir + '/src', JSON.stringify({ identity, rows }));
  assert.equal(packed('S-B', 'out'), 2);
  assert.equal(packed('S-A', 'out', '--partial'), 2);
  assert.ok(!existsSync(dir + '/out'));
  assert.equal(packed('S-A', 'out'), 0);
  const bytes = readFileSync(dir + '/out');
  assert.equal(statSync(dir + '/out').mode & 0o777, 0o600);
  assert.equal(
    readFileSync(dir + '/out.sha256', 'utf8'),
    sha(bytes) + '  out\n',
  );
  // An existing archive is never replaced, and nothing temporary stays.
  assert.equal(packed('S-A', 'out'), 2);
  assert.deepEqual(readFileSync(dir + '/out'), bytes);
  assert.deepEqual(readdirSync(dir).sort(), ['out', 'out.sha256', 'src']);
  writeFileSync(
    dir + '/src',
    JSON.stringify({
      identity,
      rows: { terminal: [{ status: 'PARTIAL', end: sealed }] },
    }),
  );
  assert.equal(packed('S-A', 'part'), 2);
  assert.equal(packed('S-A', 'part', '--partial'), 0);
  assert.equal(JSON.parse(readFileSync(dir + '/part')).archive.partial, true);

  const pin = { identity, root: JSON.parse(bytes).root };
  writeFileSync(dir + '/pin', JSON.stringify(pin));
  const collect = (slot, since, ...first) =>
    run(
      'collect.sh',
      ...first,
      ...['--role', 'build', '--slot', slot],
      ...['--source', dir + '/out', '--out', dst, '--pin', dir + '/pin'],
      ...(since === undefined ? [] : ['--since', String(since)]),
    );
  assert.equal(collect('S-B', sealed), 2);
  // A legacy positional is refused, not dropped.
  assert.equal(collect('S-A', sealed, 'j'), 2);
  assert.equal(collect('S-A'), 2);
  assert.equal(collect('S-A', 'x'), 2);
  // A fresh copy of an old archive is still old.
  utimesSync(dir + '/out', sealed + 100, sealed + 100);
  assert.equal(collect('S-A', sealed + 1), 2);
  // Conversely an old file time says nothing about a recent archive.
  utimesSync(dir + '/out', 1, 1);
  for (const sidecar of [null, sha('other') + '  out\n']) {
    rmSync(dir + '/out.sha256', { force: true });
    if (sidecar) writeFileSync(dir + '/out.sha256', sidecar);
    else assert.equal(collect('S-A', sealed), 2);
  }
  assert.equal(collect('S-A', sealed), 2);
  writeFileSync(dir + '/out.sha256', sha(bytes) + '  out\n');
  symlinkSync('out', dir + '/link');
  writeFileSync(dir + '/link.sha256', sha(bytes) + '  link\n');
  assert.throws(() => m.mirror(dir + '/link', pin, dst, sealed));
  assert.ok(!existsSync(dst));
  assert.equal(collect('S-A', sealed), 0);
  assert.throws(() => m.mirror(dir + '/out', pin, dst, sealed));
  assert.ok(!readdirSync(dir).some((k) => k.includes('.stage-')));
});
