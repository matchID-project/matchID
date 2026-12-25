import { check, hash, digest, sha } from './reframe.mjs';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { readdirSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflight } from './phase-gate.mjs';
export function assemble({ files, images, slots, draft, missing }, pins) {
  check(draft === false && Array.isArray(missing) && !missing.length, 'draft');
  check(!images.length || pins.images, 'image pins');
  // Every pin names an image of this release. A leftover pin hides a gap.
  check(
    Object.keys(pins.images ?? {}).every((k) =>
      images.some((x) => x.path === k),
    ),
    'unused image pin',
  );
  const entries = new Map();
  for (const f of [...files, ...images]) {
    check(
      /^[\w.@-]+(?:\/[\w.@-]+)*$/.test(f.path) &&
        !f.path.split('/').some((p) => p === '.' || p === '..') &&
        hash(f.sha256) &&
        Number.isSafeInteger(f.bytes) &&
        f.bytes >= 0,
    );
    const item = {
      path: f.path,
      sha256: f.sha256,
      bytes: f.bytes,
      roles: [...new Set(f.roles ?? [])].sort(),
      requires: [...new Set(f.requires ?? [])].sort(),
    };
    if (images.includes(f)) {
      check(
        hash(f.config) &&
          hash(f.platform) &&
          pins.images[f.path]?.config === f.config &&
          pins.images[f.path].platform === f.platform,
      );
      Object.assign(item, { config: f.config, platform: f.platform });
    }
    const prior = entries.get(f.path);
    if (prior) {
      check(
        prior.bytes === item.bytes &&
          prior.sha256 === item.sha256 &&
          (!prior.config ||
            !item.config ||
            (prior.config === item.config && prior.platform === item.platform)),
        'conflicting member',
      );
      for (const key of ['requires', 'roles'])
        item[key] = [...new Set([...prior[key], ...item[key]])].sort();
    }
    entries.set(f.path, { ...prior, ...item });
  }
  const roles = {};
  check(
    digest(Object.keys(slots).sort()) ===
      digest(Object.keys(pins.slots).sort()),
  );
  for (const role of Object.keys(slots).sort()) {
    check(/^(S-[ABC]|E-new|serve|driver)$/.test(role));
    const { roots, userData } = slots[role];
    check(sha(userData) === pins.slots[role].userData, 'user-data digest');
    check(digest(roots) === digest(pins.slots[role].roots), 'slot roots');
    const seen = new Set();
    function visit(path) {
      if (seen.has(path)) return;
      const f = entries.get(path);
      check(f, 'missing base');
      seen.add(path);
      f.requires.forEach(visit);
    }
    roots.forEach(visit);
    check(seen.has('driver.seed') === (role === 'driver'), 'seed role');
    if (role === 'driver') {
      check(entries.get('driver.seed').bytes <= 16777216, 'seed size');
      check(entries.get('driver.seed').sha256 === pins.seed, 'seed digest');
    }
    if (/^S-|^E-new$/.test(role))
      check(
        seen.has('producer') && entries.get('producer').config,
        'producer image',
      );
    if (role === 'serve')
      check(
        [...seen].some((k) => k !== 'producer' && entries.get(k).config),
        'engine image',
      );
    roles[role] = {
      userData: sha(userData),
      files: [...seen].sort().map((k) => entries.get(k)),
    };
  }
  return roles;
}
export function validate(root, role) {
  // lstat does not follow a link, so a linked directory is refused here.
  check(lstatSync(root).isDirectory(), 'linked directory');
  const names = new Set(role.files.map((x) => x.path));
  for (const path of readdirSync(root, { recursive: true })) {
    const s = lstatSync(join(root, path));
    check(
      s.isDirectory()
        ? [...names].some((k) => k.startsWith(path + '/'))
        : s.isFile() && names.has(path),
    );
  }
  for (const f of role.files) {
    const file = join(realpathSync(root), f.path);
    check(lstatSync(file).isFile() && realpathSync(file) === file);
    const bytes = readFileSync(file);
    check(bytes.length === f.bytes && sha(bytes) === f.sha256, 'member digest');
  }
}
// A guest root also holds the operator's files beside its one slot. Everywhere
// else the release directory is exactly its slots.
export function validateRelease(out, roles, { exact = true } = {}) {
  const only = (dir, names) => {
    check(lstatSync(dir).isDirectory(), 'linked directory');
    check(
      digest(readdirSync(dir).sort()) === digest([...names].sort()),
      'unexpected member',
    );
  };
  if (exact) only(out, Object.keys(roles));
  else check(lstatSync(out).isDirectory(), 'linked directory');
  for (const [slot, role] of Object.entries(roles)) {
    const dir = join(out, slot);
    only(dir, ['files', 'manifest.json', 'user-data']);
    validate(join(dir, 'files'), role);
    for (const [name, pin] of [
      ['user-data', role.userData],
      ['manifest.json', sha(JSON.stringify(role))],
    ]) {
      const f = join(dir, name);
      check(lstatSync(f).isFile() && sha(readFileSync(f)) === pin);
    }
  }
}
export async function bundle(tree, pins, src, out) {
  const roles = assemble(tree, pins);
  for (const image of tree.images) {
    const { identiteArchive } = await import('./image-digests.mjs');
    const x = await identiteArchive(join(src, image.path));
    check(
      x.platform.os === 'linux' &&
        x.platform.architecture === 'amd64' &&
        x.config_sha256 === x.config_digest &&
        x.config_digest === 'sha256:' + image.config &&
        x.manifest_digest === 'sha256:' + image.platform &&
        x.diff_ids.length > 0,
      'image identity',
    );
  }
  mkdirSync(out);
  for (const [slot, role] of Object.entries(roles)) {
    const dir = join(out, slot);
    for (const f of role.files) {
      const path = join(dir, 'files', f.path);
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(join(src, f.path), path);
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(role));
    writeFileSync(join(dir, 'user-data'), tree.slots[slot].userData, {
      mode: 0o700,
    });
  }
  validateRelease(out, roles);
  return roles;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    preflight();
    const release = JSON.parse(readFileSync(process.env.REFRAME_RELEASE));
    const build = process.argv[2] === '--assemble';
    const [spec, dir, out] = process.argv.slice(build ? 3 : 2);
    const tree = JSON.parse(readFileSync(spec));
    const roles = build
      ? await bundle(tree, release.inventory, dir, out)
      : assemble(tree, release.inventory);
    if (!build) validateRelease(dir, roles);
    console.log(JSON.stringify(roles));
  } catch {
    console.error('Release verification failed');
    process.exitCode = 2;
  }
}
