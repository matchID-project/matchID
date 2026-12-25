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
  m.assemble(
    { draft: false, missing: [], files, images: [], slots: { driver: slot } },
    pins,
  );
test('canonical', () =>
  assert.deepEqual(build([base, file]), build([file, base, base])));
for (const files of [
  [file],
  [file, base, { ...base, bytes: 2 }],
  [base, { ...file, sha256: sha('bad') }],
  [base, { ...file, path: '../bad' }],
])
  test('reject bad inventory', () => assert.throws(() => build(files)));
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { image as archive } from './oci.fixture.mjs';
// Beside this file, whatever the working directory of the runner is.
const scratch = () =>
  mkdtempSync(fileURLToPath(new URL('./.tree-', import.meta.url)));
// One complete release. Each negative changes one input.
function release() {
  const images = Object.fromEntries(
      ['producer', 'es'].map((k) => [
        k,
        { config: sha(k + ' config'), platform: sha(k + ' platform') },
      ]),
    ),
    slots = {
      driver: { roots: ['driver.seed'], userData: 'driver' },
      serve: { roots: ['es'], userData: 'serve' },
      'S-A': { roots: ['producer'], userData: 'S-A' },
    };
  return {
    tree: {
      draft: false,
      missing: [],
      files: [base, file],
      images: Object.entries(images).map(([path, pin]) => ({
        path,
        sha256: h,
        bytes: 1,
        requires: ['base'],
        ...pin,
      })),
      slots,
    },
    pins: {
      seed: h,
      images: structuredClone(images),
      slots: Object.fromEntries(
        Object.entries(slots).map(([k, v]) => [
          k,
          { roots: [...v.roots], userData: sha(v.userData) },
        ]),
      ),
    },
  };
}
const paths = (role) => role.files.map((f) => f.path);
test('seed and images reach only their roles', () => {
  const { tree, pins } = release(),
    roles = m.assemble(tree, pins);
  assert.deepEqual(paths(roles.driver), ['base', 'driver.seed']);
  assert.deepEqual(paths(roles.serve), ['base', 'es']);
  assert.deepEqual(paths(roles['S-A']), ['base', 'producer']);
  assert.equal(roles['S-A'].files[1].config, pins.images.producer.config);
  assert.equal(roles.driver.userData, sha('driver'));
});
const setRoots = (slot, roots) => (r) => {
  r.tree.slots[slot].roots = roots;
  r.pins.slots[slot].roots = roots;
};
const image = (key, value) => (r) => (r.tree.images[0][key] = value);
for (const [name, change] of Object.entries({
  'seed in a builder closure': setRoots('S-A', ['producer', 'driver.seed']),
  'seed reached transitively by serving': (r) =>
    r.tree.images[1].requires.push('driver.seed'),
  'driver without its seed': setRoots('driver', ['base']),
  'unpinned seed digest': (r) => (r.pins.seed = sha('other')),
  'oversized seed': (r) => (r.tree.files[1] = { ...file, bytes: 16777217 }),
  'altered user-data': (r) => (r.tree.slots.serve.userData += '\n'),
  'unpinned roots': (r) => r.tree.slots.serve.roots.push('base'),
  'missing slot': (r) => delete r.tree.slots.serve,
  'extra slot': (r) => (r.tree.slots['S-B'] = r.tree.slots['S-A']),
  'wrong image config': image('config', sha('other')),
  'wrong image platform': image('platform', sha('other')),
  'image without config': image('config', undefined),
  'image without platform': (r) => {
    delete r.tree.images[0].platform;
    delete r.pins.images.producer.platform;
  },
  'unpinned image': (r) => delete r.pins.images.producer,
  'builder without producer': setRoots('S-A', ['es']),
  'serving without an engine image': setRoots('serve', ['base']),
  'serving with the producer alone': setRoots('serve', ['producer']),
  'unused image pin': (r) =>
    (r.pins.images.stale = { config: sha('a'), platform: sha('b') }),
  'conflicting image duplicate': (r) =>
    r.tree.images.push({ ...r.tree.images[0], bytes: 2 }),
}))
  test('refuse ' + name, () => {
    const r = release();
    m.assemble(r.tree, r.pins);
    change(r);
    assert.throws(() => m.assemble(r.tree, r.pins));
  });
test('oversized seed is refused at the byte boundary', () => {
  const r = release();
  r.tree.files[1] = { ...file, bytes: 16777216 };
  m.assemble(r.tree, r.pins);
});
test('validate rehashes every member of the role', (t) => {
  const root = mkdtempSync(
    fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
  );
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, 'sub'));
  const reset = () => {
    rmSync(join(root, 'sub/a'), { force: true, recursive: true });
    writeFileSync(join(root, 'sub/a'), 'data');
  };
  const role = {
    files: [{ path: 'sub/a', bytes: 4, sha256: sha('data') }],
  };
  reset();
  m.validate(root, role);
  for (const change of [
    () => {},
    () => writeFileSync(join(root, 'sub/a'), 'atad'),
    () => writeFileSync(join(root, 'sub/a'), 'data+'),
    () => mkdirSync(join(root, 'sub/a')),
    () => {
      writeFileSync(join(root, 'real'), 'data');
      symlinkSync(join(root, 'real'), join(root, 'sub/a'));
    },
  ]) {
    rmSync(join(root, 'sub/a'), { force: true, recursive: true });
    change();
    assert.throws(() => m.validate(root, role));
    reset();
  }
  assert.throws(() =>
    m.validate(root, { files: [{ ...role.files[0], bytes: 5 }] }),
  );
  rmSync(join(root, 'real'));
  symlinkSync(join(root, 'sub'), join(root, 'link'));
  assert.throws(() =>
    m.validate(root, { files: [{ ...role.files[0], path: 'link/a' }] }),
  );
});

test('files and pinned images merge roles without accepting drafts', () => {
  const { tree, pins } = release();
  tree.files.push({ path: 'producer', bytes: 1, sha256: h, roles: ['build'] });
  tree.images[0].roles = ['replacement'];
  const p = m.assemble(tree, pins)['S-A'].files.at(-1);
  assert.deepEqual(p.roles, ['build', 'replacement']);
  for (const change of [{ draft: true }, { missing: ['base'] }])
    assert.throws(() => m.assemble({ ...tree, ...change }, pins));
});
test('strict staged role checks unexpected members', (t) => {
  const root = scratch();
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'base'), 'x');
  writeFileSync(join(root, 'unexpected'), 'x');
  assert.throws(() => m.validate(root, { files: [base] }));
});
test('bundle renders user data and validates disk bytes', async (t) => {
  const root = scratch();
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'base'), 'x');
  writeFileSync(join(root, 'driver.seed'), 'x');
  const tree = {
    draft: false,
    missing: [],
    files: [base, file],
    images: [],
    slots: { driver: slot },
  };
  await m.bundle(tree, pins, root, root + '/out');
  writeFileSync(root + '/out/driver/user-data', 'bad');
  assert.throws(() => m.validateRelease(root + '/out', m.assemble(tree, pins)));
});
// Real archive bytes for both images. The pins are read from the archives.
function archived(change = {}) {
  const root = scratch(),
    good = { producer: archive(), es: archive({ diff_ids: ['sha256:' + h] }) };
  const { tree, pins } = release();
  writeFileSync(join(root, 'base'), 'x');
  writeFileSync(join(root, 'driver.seed'), 'x');
  for (const image of tree.images) {
    const wrong = image.path === 'es' ? change : {};
    const { bytes, config, platform } = {
      ...good[image.path],
      ...(wrong.archive ? archive(wrong.archive) : {}),
      ...wrong.pin,
    };
    writeFileSync(join(root, image.path), bytes);
    const pin = { config, platform };
    Object.assign(image, pin, { bytes: bytes.length, sha256: sha(bytes) });
    pins.images[image.path] = pin;
  }
  return { root, tree, pins, out: join(root, 'out') };
}
test('bundle reads the identity of each image inside its archive', async (t) => {
  const { root, tree, pins, out } = archived();
  t.after(() => rmSync(root, { recursive: true }));
  const roles = await m.bundle(tree, pins, root, out);
  assert.deepEqual(roles, m.assemble(tree, pins));
  m.validateRelease(out, roles);
});
for (const [name, change] of Object.entries({
  config: { pin: { config: sha('other') } },
  platform: { pin: { platform: sha('other') } },
  os: { archive: { os: 'windows' } },
  architecture: { archive: { architecture: 'arm64' } },
  'empty layer list': { archive: { diff_ids: [] } },
  'altered configuration': {
    archive: {
      stored: JSON.stringify({
        os: 'linux',
        architecture: 'amd64',
        rootfs: { diff_ids: ['sha256:' + '4'.repeat(64)] },
      }),
    },
  },
  'archive that is no image': { pin: { bytes: Buffer.from('not a tar') } },
}))
  test('bundle refuses an image with a wrong ' + name, async (t) => {
    const { root, tree, pins, out } = archived(change);
    t.after(() => rmSync(root, { recursive: true }));
    // The inventory agrees with its pins. Only the archive disagrees.
    m.assemble(tree, pins);
    await assert.rejects(m.bundle(tree, pins, root, out));
    assert.throws(() => m.validateRelease(out, m.assemble(tree, pins)));
  });
test('a release holds its slots and nothing beside them', async (t) => {
  const { root, tree, pins, out } = archived();
  t.after(() => rmSync(root, { recursive: true }));
  const roles = await m.bundle(tree, pins, root, out);
  const refused = (make, undo) => {
    make();
    assert.throws(() => m.validateRelease(out, roles));
    undo();
    m.validateRelease(out, roles);
  };
  for (const dir of [out, join(out, 'serve')]) {
    const extra = join(dir, 'extra');
    refused(
      () => writeFileSync(extra, 'x'),
      () => rmSync(extra),
    );
    refused(
      () => mkdirSync(extra),
      () => rmSync(extra, { recursive: true }),
    );
  }
  // The same bytes behind a link are not the release directory.
  for (const path of [out, join(out, 'serve'), join(out, 'serve/files')])
    refused(
      () => {
        renameSync(path, root + '/moved');
        symlinkSync(root + '/moved', path);
      },
      () => {
        rmSync(path);
        renameSync(root + '/moved', path);
      },
    );
  // A guest root also holds the operator's own files, never inside a slot.
  writeFileSync(join(out, 'receipt'), 'x');
  assert.throws(() => m.validateRelease(out, roles));
  m.validateRelease(out, roles, { exact: false });
  writeFileSync(join(out, 'serve/receipt'), 'x');
  assert.throws(() => m.validateRelease(out, roles, { exact: false }));
});
