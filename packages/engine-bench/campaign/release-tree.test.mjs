import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './release-tree.mjs';
import { sha } from './reframe.mjs';
const h = sha('x'),
  file = { path: 'driver.seed', sha256: h, bytes: 1, requires: ['base'] },
  base = { path: 'base', sha256: h, bytes: 1 },
  slot = { roots: ['driver.seed'], userData: 'x' },
  pins = { slots: { driver: { ...slot, userData: h } }, seed: h };
const build = (files) =>
  m.assemble({ files, images: [], slots: { driver: slot } }, pins);
test('canonical', () =>
  assert.deepEqual(build([base, file]), build([file, base, base])));
for (const files of [
  [file],
  [file, base, { ...base, bytes: 2 }],
  [base, { ...file, sha256: sha('bad') }],
  [base, { ...file, path: '../bad' }],
])
  test('reject bad inventory', () => assert.throws(() => build(files)));
