import { encode, artifact } from './evidence.mjs';
import { check, sha, digest, hash } from './reframe.mjs';
import {
  rmSync,
  existsSync,
  openSync,
  closeSync,
  fsyncSync,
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
const common = [
  'pass-manifest',
  'identity',
  'image-identity',
  'mounts',
  'caps',
  'phases',
  'processes',
  'containers',
  'events',
  'settings',
];
export const files = {
  build: [
    ...common,
    'recipe-events',
    'dataprep-summary',
    'indexing',
    'counts',
    'sampler',
    'attempts',
  ],
  serve: [
    ...common,
    'telemetry',
    'barriers',
    'restore',
    'counts',
    'sampler',
    'attempts',
    'cache',
  ],
  driver: [
    ...common,
    'tie-proofs',
    'buckets',
    'telemetry',
    'barriers',
    'overlap',
    'requests',
    'rows',
    'batches',
    'parity',
    'repeat',
  ],
};
const limit = 8 * 1024 * 1024;
export function pack(identity, rows, partial = false, max = limit) {
  check(
    Object.hasOwn(files, identity.role) &&
      Object.keys(identity).sort().join() === 'host,phase,role,run' &&
      identity.phase >= 0 &&
      typeof partial === 'boolean' &&
      hash(identity.host) &&
      hash(identity.run) &&
      Number.isSafeInteger(identity.phase) &&
      max > 0 &&
      max <= limit,
  );
  if (partial) artifact('PARTIAL.json', rows.terminal?.[0]);
  let total = 0;
  const parts = [];
  const names = partial
    ? [
        'terminal',
        ...files[identity.role].filter((k) => Object.hasOwn(rows, k)),
      ]
    : files[identity.role];
  check(Object.keys(rows).length === names.length);
  for (const name of names) {
    check(Array.isArray(rows[name]) && rows[name].length);
    let bytes = '',
      n = 0;
    const close = () => {
      check(parts.length < 4096);
      parts.push({
        name: name + '.' + n++ + '.ndjson',
        sha256: sha(bytes),
        bytes,
      });
      bytes = '';
    };
    for (const row of rows[name]) {
      const line = encode([row]);
      total += Buffer.byteLength(line);
      check(total <= 32 * 1024 ** 2 && line.length <= max);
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
    Object.keys(archive).sort().join() === 'identity,partial,parts,sums' &&
      archive.parts.length <= 4096 &&
      root === pin.root &&
      digest(archive) === root &&
      digest(archive.identity) === digest(pin.identity),
  );
  const rows = Object.create(null),
    seen = new Set();
  for (const p of [...archive.parts].sort((a, b) =>
    a.name.localeCompare(b.name, 'en', { numeric: true }),
  )) {
    check(
      Object.keys(p).sort().join() === 'bytes,name,sha256' &&
        /^[a-z-]+\.\d+\.ndjson$/.test(p.name) &&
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
  pack(archive.identity, rows, archive.partial);
  const indexes = new Map();
  for (const { name } of [...archive.parts].sort((a, b) =>
    a.name.localeCompare(b.name, 'en', { numeric: true }),
  )) {
    const [part, i] = name.split('.');
    check(i === String(indexes.get(part) ?? 0));
    indexes.set(part, Number(i) + 1);
  }
  return { ...rows };
}
export function mirror(source, pin, destination, since = 0) {
  const st = lstatSync(source);
  check(
    st.size <= 80 * 1024 ** 2 &&
      st.mtimeMs >= since &&
      !existsSync(destination),
  );
  check(lstatSync(source).isFile() && lstatSync(source).nlink === 1);
  const doc = JSON.parse(readFileSync(source));
  verify(doc, pin);
  const dir = mkdtempSync(destination + '.stage-');
  try {
    for (const p of doc.archive.parts)
      writeFileSync(join(dir, p.name), p.bytes, {
        flush: true,
        mode: 0o400,
        flag: 'wx',
      });
    writeFileSync(join(dir, 'SHA256SUMS'), doc.archive.sums, {
      flush: true,
      mode: 0o400,
      flag: 'wx',
    });
    const sync = (path) => {
      const fd = openSync(path, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    };
    sync(dir);
    chmodSync(dir, 0o500);
    renameSync(dir, destination);
    sync(join(destination, '..'));
  } catch (e) {
    if (existsSync(dir)) {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true });
    }
    throw e;
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    const opts = {};
    if (args.includes('--source')) {
      if (!args[0].startsWith('--')) args.shift();
      while (args.length) {
        const key = args.shift();
        check(
          [
            '--role',
            '--source',
            '--out',
            '--slot',
            '--since',
            '--pin',
          ].includes(key) &&
            args.length &&
            !opts[key],
        );
        opts[key] = args.shift();
      }
    }
    const [path, pin, dest] = opts['--source']
      ? [
          opts['--source'],
          mode === 'pack' ? opts['--out'] : opts['--pin'],
          opts['--out'],
        ]
      : args;
    const read = (f) => {
      check(lstatSync(f).size <= 80 * 1024 ** 2);
      const x = JSON.parse(readFileSync(f));
      if (opts['--role']) check(x.identity.role === opts['--role']);
      if (opts['--slot'])
        check(
          (x.identity.role === 'build'
            ? ['S-A', 'S-B', 'S-C', 'E-new']
            : [x.identity.role]
          ).includes(opts['--slot']),
        );
      return x;
    };
    if (mode === 'collect')
      mirror(path, read(pin), dest, Number(opts['--since'] ?? 0));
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
