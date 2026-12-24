import { encode } from './evidence.mjs';
import { check, sha, digest, hash } from './reframe.mjs';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  chmodSync,
  mkdtempSync,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const files = {
  build: ['indexing', 'counts', 'sampler', 'attempts'],
  serve: ['restore', 'counts', 'sampler', 'attempts', 'cache'],
  driver: ['requests', 'rows', 'batches', 'parity', 'repeat'],
};
const limit = 8 * 1024 * 1024;
export function pack(identity, rows, partial = false, max = limit) {
  check(
    files[identity.role] &&
      hash(identity.host) &&
      hash(identity.run) &&
      Number.isSafeInteger(identity.phase) &&
      max > 0 &&
      max <= limit,
  );
  const parts = [];
  const names = partial ? ['terminal'] : files[identity.role];
  check(Object.keys(rows).length === names.length);
  for (const name of names) {
    check(Array.isArray(rows[name]) && rows[name].length);
    let bytes = '',
      n = 0;
    const close = () => {
      parts.push({
        name: name + '.' + n++ + '.ndjson',
        sha256: sha(bytes),
        bytes,
      });
      bytes = '';
    };
    for (const row of rows[name]) {
      const line = encode([row]);
      check(line.length <= max);
      if (bytes.length + line.length > max) close();
      bytes += line;
    }
    close();
  }
  const sums = parts.map((p) => p.sha256 + '  ' + p.name + '\n').join('');
  const archive = { identity, partial, parts, sums };
  return { archive, root: digest(archive) };
}
export function verify({ archive, root }, pin) {
  check(
    root === pin.root &&
      digest(archive) === root &&
      digest(archive.identity) === digest(pin.identity),
  );
  const rows = {},
    seen = new Set();
  for (const p of archive.parts) {
    check(
      /^[a-z]+\.\d+\.ndjson$/.test(p.name) &&
        !seen.has(p.name) &&
        sha(p.bytes) === p.sha256 &&
        p.bytes.length <= limit,
    );
    seen.add(p.name);
    const name = p.name.split('.')[0];
    const decoded = p.bytes
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    check(encode(decoded) === p.bytes);
    (rows[name] ??= []).push(...decoded);
  }
  check(
    archive.sums ===
      archive.parts.map((p) => p.sha256 + '  ' + p.name + '\n').join(''),
  );
  check(
    Object.keys(rows).join() ===
      (archive.partial ? ['terminal'] : files[pin.identity.role]).join(),
  );
  return rows;
}
export function mirror(source, pin, destination) {
  check(lstatSync(source).isFile() && lstatSync(source).nlink === 1);
  const doc = JSON.parse(readFileSync(source));
  verify(doc, pin);
  const dir = mkdtempSync(destination + '.stage-');
  for (const p of doc.archive.parts)
    writeFileSync(join(dir, p.name), p.bytes, { mode: 0o444, flag: 'wx' });
  writeFileSync(join(dir, 'SHA256SUMS'), doc.archive.sums, {
    mode: 0o444,
    flag: 'wx',
  });
  chmodSync(dir, 0o555);
  renameSync(dir, destination);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const [mode, path, pin, dest] = process.argv.slice(2);
    const read = (f) => JSON.parse(readFileSync(f));
    if (mode === 'collect') mirror(path, read(pin), dest);
    else {
      check(mode === 'pack');
      const { identity, rows, partial } = read(path);
      writeFileSync(pin, JSON.stringify(pack(identity, rows, partial)), {
        flag: 'wx',
        mode: 0o600,
      });
    }
  } catch {
    console.error('Handoff rejected');
    process.exitCode = 2;
  }
}
