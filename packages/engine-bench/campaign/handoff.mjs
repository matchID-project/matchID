import { encode, artifact } from './evidence.mjs';
import { check, sha, digest, hash } from './reframe.mjs';
import {
  rmSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  openSync,
  closeSync,
  fsyncSync,
  readFileSync,
  writeFileSync,
  renameSync,
  chmodSync,
  mkdtempSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
const slots = {
  build: ['S-A', 'S-B', 'S-C', 'E-new'],
  serve: ['serve'],
  driver: ['driver'],
};
const limit = 8 * 1024 * 1024;
// Every set ends with the marker of the guest that sealed it: its status and
// the Unix second of sealing. The pinned root covers both.
function terminal(rows, partial) {
  check(rows?.length === 1);
  const [marker] = rows,
    status = partial ? 'PARTIAL' : 'DONE';
  check(marker.status === status && Number.isSafeInteger(marker.end));
  artifact(status + '.json', marker);
}
export function pack(identity, rows, partial = false, max = limit) {
  check(
    Object.hasOwn(files, identity.role) &&
      Object.keys(identity).sort().join() === 'host,phase,role,run,slot' &&
      slots[identity.role].includes(identity.slot) &&
      identity.phase >= 0 &&
      typeof partial === 'boolean' &&
      hash(identity.host) &&
      hash(identity.run) &&
      Number.isSafeInteger(identity.phase) &&
      max > 0 &&
      max <= limit,
  );
  terminal(rows.terminal, partial);
  let total = 0;
  const parts = [];
  const names = [
    ...files[identity.role].filter((k) => !partial || Object.hasOwn(rows, k)),
    'terminal',
  ];
  check(Object.keys(rows).length === names.length);
  for (const name of names) {
    check(Array.isArray(rows[name]) && rows[name].length);
    let bytes = '',
      size = 0,
      n = 0;
    const close = () => {
      check(parts.length < 4096);
      parts.push({
        name: name + '.' + n++ + '.ndjson',
        sha256: sha(bytes),
        bytes,
      });
      bytes = '';
      size = 0;
    };
    for (const row of rows[name]) {
      const line = encode([row]);
      const width = Buffer.byteLength(line);
      total += width;
      check(total <= 32 * 1024 ** 2 && width <= max);
      if (size + width > max) close();
      bytes += line;
      size += width;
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
        Buffer.byteLength(p.bytes) <= limit,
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
// One descriptor for the checks and the bytes, so the file cannot be swapped.
function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1 && st.size <= 80 * 1024 ** 2);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
function sync(path) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
const sidecar = (path, bytes) => sha(bytes) + '  ' + basename(path) + '\n';
// The archive appears whole or not at all and never replaces another. Its
// sidecar comes last, so an archive without one is an interrupted upload.
export function publish(path, packed) {
  const bytes = JSON.stringify(packed);
  for (const [to, body] of [
    [path, bytes],
    [path + '.sha256', sidecar(path, bytes)],
  ]) {
    const stage = to + '.stage-' + process.pid;
    try {
      writeFileSync(stage, body, { flag: 'wx', mode: 0o600, flush: true });
      linkSync(stage, to);
    } finally {
      rmSync(stage, { force: true });
    }
    sync(dirname(to));
  }
}
// `since` is a Unix second compared with the pinned sealing time. File times
// change with every copy and are no evidence.
export function mirror(source, pin, destination, since) {
  check(Number.isSafeInteger(since) && since >= 0 && !existsSync(destination));
  const bytes = read(source);
  check(read(source + '.sha256').equals(Buffer.from(sidecar(source, bytes))));
  const doc = JSON.parse(bytes);
  check(verify(doc, pin).terminal[0].end >= since, 'stale archive');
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
    const needed = {
      pack: ['--role', '--slot', '--source', '--out'],
      collect: ['--role', '--slot', '--source', '--out', '--pin', '--since'],
    }[mode];
    check(needed);
    const opts = {};
    let partial = false;
    while (args.length) {
      const key = args.shift();
      if (mode === 'pack' && key === '--partial' && !partial) partial = true;
      else {
        check(needed.includes(key) && args.length && !opts[key]);
        opts[key] = args.shift();
      }
    }
    check(needed.every((key) => opts[key]));
    // The operator names the role and slot. Both must be the pinned ones.
    const load = (path) => {
      const x = JSON.parse(read(path));
      check(
        x.identity.role === opts['--role'] &&
          x.identity.slot === opts['--slot'],
      );
      return x;
    };
    if (mode === 'collect')
      mirror(
        opts['--source'],
        load(opts['--pin']),
        opts['--out'],
        Number(opts['--since']),
      );
    else {
      const { identity, rows } = load(opts['--source']);
      publish(opts['--out'], pack(identity, rows, partial));
    }
  } catch {
    console.error('Handoff rejected');
    process.exitCode = 2;
  }
}
