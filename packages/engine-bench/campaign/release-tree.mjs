import { check, hash, digest, sha } from './reframe.mjs';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflight } from './phase-gate.mjs';
export function assemble({ files, images, slots }, pins) {
  const entries = new Map();
  for (const f of [...files, ...images]) {
    check(
      /^[\w.-]+(?:\/[\w.-]+)*$/.test(f.path) &&
        !f.path.split('/').some((p) => p === '.' || p === '..') &&
        hash(f.sha256) &&
        Number.isSafeInteger(f.bytes) &&
        f.bytes > 0,
    );
    const item = {
      path: f.path,
      sha256: f.sha256,
      bytes: f.bytes,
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
    check(
      !entries.has(f.path) || digest(entries.get(f.path)) === digest(item),
      'conflicting member',
    );
    entries.set(f.path, item);
  }
  const roles = {};
  check(
    digest(Object.keys(slots).sort()) ===
      digest(Object.keys(pins.slots).sort()),
  );
  for (const role of Object.keys(slots).sort()) {
    const { roots, userData } = slots[role];
    check(
      sha(userData) === pins.slots[role].userData &&
        digest(roots) === digest(pins.slots[role].roots),
    );
    const seen = new Set();
    function visit(path) {
      if (seen.has(path)) return;
      const f = entries.get(path);
      check(f, 'missing base');
      seen.add(path);
      f.requires.forEach(visit);
    }
    roots.forEach(visit);
    check(seen.has('driver.seed') === (role === 'driver'));
    if (role === 'driver')
      check(
        entries.get('driver.seed').sha256 === pins.seed &&
          entries.get('driver.seed').bytes <= 16777216,
      );
    if (/^S-|^E-new$/.test(role))
      check(seen.has('producer') && entries.get('producer').config);
    roles[role] = {
      userData: sha(userData),
      files: [...seen].sort().map((k) => entries.get(k)),
    };
  }
  return roles;
}
export function validate(root, role) {
  for (const f of role.files) {
    const file = join(realpathSync(root), f.path);
    check(lstatSync(file).isFile() && realpathSync(file) === file);
    const bytes = readFileSync(file);
    check(bytes.length === f.bytes && sha(bytes) === f.sha256);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    preflight();
    const release = JSON.parse(readFileSync(process.env.REFRAME_RELEASE));
    const roles = assemble(
      JSON.parse(readFileSync(process.argv[2])),
      release.inventory,
    );
    for (const r of Object.values(roles)) validate(process.argv[3], r);
    console.log(JSON.stringify(roles));
  } catch {
    console.error('Release verification failed');
    process.exitCode = 2;
  }
}
