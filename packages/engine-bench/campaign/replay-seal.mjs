#!/usr/bin/env node
// replay-seal.mjs — AES-256-GCM encryption/decryption for replay packs using
// node:crypto and node:zlib only.
//
//   node replay-seal.mjs seal --pack <dir> --out <file> --key-out <keyfile>
//   node replay-seal.mjs open --in <file> --key <keyfile> --out <dir>
//
// Wire format:
//   [8 bytes magic "MRPLM001"][12 bytes IV][AES-256-GCM(gzip(framed files))][16 bytes authTag]
//   AAD = magic ("MRPLM001").
// Framed plaintext entries:
//   repeated: [uint32be nameLen][utf8 name][uint32be sizeHi][uint32be sizeLo][bytes]
//   sentinel: [uint32be 0]
//
// Security properties:
//   - Random 32-byte key written to a separate mode-0600 file, never inside the pack.
//   - Output files are mode 0600, output directories mode 0700.
//   - On open, files are written into a private staging dir and only published
//     after GCM authTag verification and meta.json sha256 verification succeed.
//   - Never prints key material or file contents.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip } from 'node:zlib';

const MAGIC = Buffer.from('MRPLM001', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = MAGIC.length + IV_BYTES;
const ALLOWED_FILES = ['bulk.ndjson', 'interactive.ndjson', 'meta.json'];
const KEY_HEX_RE = /^[0-9a-f]{64}$/i;

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

export function parseJsonSafe(text, context = 'JSON input') {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${context}`);
    }
    throw new Error(`Failed to parse ${context}`);
  }
}

function formatCliError(err) {
  if (!err) return 'failed';
  if (err instanceof SyntaxError) return 'Invalid JSON input';
  const msg = typeof err.message === 'string' ? err.message : 'failed';
  return msg.replace(/[\r\n]+/g, ' ').slice(0, 240);
}

function isInsideDir(candidate, dir) {
  const rel = relative(resolve(dir), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && rel !== '..');
}

function uint64Be(n) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(n), 0);
  return buf;
}

async function encodeFramedStream(packDir, writable) {
  const writeChunk = (chunk) =>
    new Promise((res, rej) => {
      const ok = writable.write(chunk, (err) => {
        if (err) rej(err);
      });
      if (ok) res();
      else writable.once('drain', res);
    });

  for (const name of ALLOWED_FILES) {
    const filePath = join(packDir, name);
    const st = await lstat(filePath);
    if (!st.isFile()) throw new Error(`Missing or invalid pack file: ${name}`);
    const nameBuf = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(4 + nameBuf.length + 8);
    header.writeUInt32BE(nameBuf.length, 0);
    nameBuf.copy(header, 4);
    uint64Be(st.size).copy(header, 4 + nameBuf.length);
    await writeChunk(header);

    await new Promise((res, rej) => {
      const rs = createReadStream(filePath);
      rs.on('error', rej);
      rs.on('data', (chunk) => {
        if (!writable.write(chunk)) {
          rs.pause();
          writable.once('drain', () => rs.resume());
        }
      });
      rs.on('end', res);
    });
  }

  const end = Buffer.alloc(4);
  end.writeUInt32BE(0, 0);
  await writeChunk(end);
  await new Promise((res, rej) => {
    writable.once('error', rej);
    writable.end(res);
  });
}

async function decodeFramedBufferStream(readable, stageDir) {
  // Streaming state machine parser that enforces exact allowlisted names
  // and mode 0600 on every written file.
  let buf = Buffer.alloc(0);
  let state = 'nameLen'; // nameLen | name | size | data | done
  let need = 4;
  let currentName = '';
  let remaining = 0n;
  let currentFd = null;
  const seen = new Set();

  const closeCurrent = async () => {
    if (currentFd !== null) {
      await currentFd.close();
      currentFd = null;
    }
  };

  try {
    for await (const chunk of readable) {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (state !== 'done') {
        if (state === 'data') {
          if (buf.length === 0) break;
          const take = remaining > BigInt(buf.length) ? buf.length : Number(remaining);
          await currentFd.write(buf.subarray(0, take));
          buf = buf.subarray(take);
          remaining -= BigInt(take);
          if (remaining === 0n) {
            await closeCurrent();
            state = 'nameLen';
            need = 4;
          }
          continue;
        }
        if (buf.length < need) break;
        if (state === 'nameLen') {
          const nameLen = buf.readUInt32BE(0);
          buf = buf.subarray(4);
          if (nameLen === 0) {
            state = 'done';
            break;
          }
          if (nameLen > 128) throw new Error('Invalid entry name length');
          state = 'name';
          need = nameLen;
        } else if (state === 'name') {
          currentName = buf.subarray(0, need).toString('utf8');
          buf = buf.subarray(need);
          if (!ALLOWED_FILES.includes(currentName) || seen.has(currentName)) {
            throw new Error('Unexpected or duplicate file in sealed pack');
          }
          seen.add(currentName);
          state = 'size';
          need = 8;
        } else if (state === 'size') {
          remaining = buf.readBigUInt64BE(0);
          buf = buf.subarray(8);
          const target = join(stageDir, currentName);
          currentFd = await open(target, 'w', 0o600);
          await chmod(target, 0o600);
          if (remaining === 0n) {
            await closeCurrent();
            state = 'nameLen';
            need = 4;
          } else {
            state = 'data';
          }
        }
      }
      if (state === 'done' && buf.length > 0) {
        throw new Error('Trailing bytes after end-of-pack sentinel');
      }
    }
    if (state !== 'done' || buf.length !== 0) {
      throw new Error('Truncated framed pack stream');
    }
    for (const required of ALLOWED_FILES) {
      if (!seen.has(required)) {
        throw new Error(`Sealed pack missing required file: ${required}`);
      }
    }
  } finally {
    await closeCurrent();
  }
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((res, rej) => {
    const rs = createReadStream(filePath);
    rs.on('error', rej);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', res);
  });
  return hash.digest('hex');
}

export async function sealPack({ packDir, outFile, keyOutFile }) {
  const absPack = resolve(packDir);
  const absOut = resolve(outFile);
  const absKeyOut = resolve(keyOutFile);

  if (isInsideDir(absKeyOut, absPack)) {
    throw new Error('Key file must never be written inside the pack directory');
  }
  if (isInsideDir(absOut, absPack)) {
    throw new Error('Sealed output file must not be written inside the pack directory');
  }

  for (const name of ALLOWED_FILES) {
    const st = await lstat(join(absPack, name));
    if (!st.isFile()) throw new Error(`Missing required pack file: ${name}`);
  }

  const key = randomBytes(KEY_BYTES);
  const iv = randomBytes(IV_BYTES);

  await mkdir(dirname(absOut), { recursive: true, mode: 0o700 });
  await mkdir(dirname(absKeyOut), { recursive: true, mode: 0o700 });

  const stageOut = `${absOut}.part-${randomBytes(6).toString('hex')}`;
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);

  const gzip = createGzip({ level: 6 });
  const ws = createWriteStream(stageOut, { mode: 0o600 });

  try {
    ws.write(MAGIC);
    ws.write(iv);

    const pipeDone = new Promise((res, rej) => {
      ws.on('error', rej);
      cipher.on('error', rej);
      gzip.on('error', rej);
      cipher.on('end', () => {
        try {
          const tag = cipher.getAuthTag();
          ws.end(tag, res);
        } catch (e) {
          rej(e);
        }
      });
    });

    gzip.pipe(cipher);
    cipher.pipe(ws, { end: false });

    await encodeFramedStream(absPack, gzip);
    await pipeDone;
    await chmod(stageOut, 0o600);
    await rename(stageOut, absOut);
    await chmod(absOut, 0o600);
  } catch (err) {
    await rm(stageOut, { force: true }).catch(() => {});
    throw err;
  }

  await writeFile(absKeyOut, `${key.toString('hex')}\n`, { mode: 0o600 });
  await chmod(absKeyOut, 0o600);
  key.fill(0);

  const outStat = await stat(absOut);
  const sealedSha256 = await sha256File(absOut);
  return {
    ok: true,
    bytes: outStat.size,
    sha256: sealedSha256,
    keyBytes: KEY_BYTES,
  };
}

export async function openPack({ inFile, keyFile, outDir }) {
  const absIn = resolve(inFile);
  const absKey = resolve(keyFile);
  const absOut = resolve(outDir);

  const keyText = (await readFile(absKey, 'utf8')).trim();
  if (!KEY_HEX_RE.test(keyText)) {
    throw new Error('Key file must contain exactly 64 hex characters');
  }
  const key = Buffer.from(keyText, 'hex');

  const st = await stat(absIn);
  if (!st.isFile() || st.size < HEADER_BYTES + TAG_BYTES + 1) {
    throw new Error('Sealed pack file is missing or truncated');
  }

  const fd = await open(absIn, 'r');
  let headerBuf;
  let tagBuf;
  try {
    headerBuf = Buffer.alloc(HEADER_BYTES);
    const hr = await fd.read(headerBuf, 0, HEADER_BYTES, 0);
    if (hr.bytesRead !== HEADER_BYTES) throw new Error('Truncated header');
    if (!headerBuf.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('Invalid sealed pack magic header');
    }
    tagBuf = Buffer.alloc(TAG_BYTES);
    const tr = await fd.read(tagBuf, 0, TAG_BYTES, st.size - TAG_BYTES);
    if (tr.bytesRead !== TAG_BYTES) throw new Error('Truncated auth tag');
  } finally {
    await fd.close();
  }

  const iv = headerBuf.subarray(MAGIC.length, HEADER_BYTES);
  const ciphertextEnd = st.size - TAG_BYTES - 1;

  await mkdir(dirname(absOut), { recursive: true, mode: 0o700 });
  const stageDir = `${absOut}.open-${randomBytes(6).toString('hex')}`;
  await mkdir(stageDir, { mode: 0o700 });
  await chmod(stageDir, 0o700);

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tagBuf);
  const gunzip = createGunzip();

  try {
    const rs = createReadStream(absIn, { start: HEADER_BYTES, end: ciphertextEnd });
    const decryptError = [];
    rs.on('error', (e) => decryptError.push(e));
    decipher.on('error', (e) => decryptError.push(e));
    gunzip.on('error', (e) => decryptError.push(e));

    // Propagate errors cleanly into gunzip consumer loop.
    rs.pipe(decipher).pipe(gunzip);
    decipher.on('error', (e) => gunzip.destroy(e));
    rs.on('error', (e) => gunzip.destroy(e));

    await decodeFramedBufferStream(gunzip, stageDir);
    if (decryptError.length > 0) throw decryptError[0];

    // Verify meta.json integrity hashes against extracted files.
    const meta = parseJsonSafe(await readFile(join(stageDir, 'meta.json'), 'utf8'), 'meta.json');
    if (!meta || typeof meta !== 'object' || !meta.files) {
      throw new Error('Invalid meta.json in sealed pack');
    }
    for (const name of ['bulk.ndjson', 'interactive.ndjson']) {
      const expected = meta.files[name]?.sha256;
      if (typeof expected !== 'string' || !KEY_HEX_RE.test(expected)) {
        throw new Error(`Missing sha256 in meta.json for ${name}`);
      }
      const actual = await sha256File(join(stageDir, name));
      if (actual !== expected) {
        throw new Error(`Integrity mismatch for ${name}`);
      }
    }

    // Publish authenticated files into target outDir (mode 0700, files 0600).
    await mkdir(absOut, { recursive: true, mode: 0o700 });
    await chmod(absOut, 0o700);
    for (const name of ALLOWED_FILES) {
      const dst = join(absOut, name);
      await rename(join(stageDir, name), dst);
      await chmod(dst, 0o600);
    }
    await rm(stageDir, { recursive: true, force: true });

    return { ok: true, files: ALLOWED_FILES, bulkBatches: meta.bulk?.batches ?? null };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    key.fill(0);
  }
}

function parseCli(argv) {
  const cmd = argv[0];
  const args = { cmd };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pack' && argv[i + 1]) args.packDir = argv[++i];
    else if (a.startsWith('--pack=')) args.packDir = a.slice(7);
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a.startsWith('--out=')) args.out = a.slice(6);
    else if (a === '--key-out' && argv[i + 1]) args.keyOutFile = argv[++i];
    else if (a.startsWith('--key-out=')) args.keyOutFile = a.slice(10);
    else if (a === '--in' && argv[i + 1]) args.inFile = argv[++i];
    else if (a.startsWith('--in=')) args.inFile = a.slice(5);
    else if (a === '--key' && argv[i + 1]) args.keyFile = argv[++i];
    else if (a.startsWith('--key=')) args.keyFile = a.slice(6);
    else throw new Error('Unknown argument');
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCli(process.argv.slice(2));
    if (cli.cmd === 'seal') {
      const res = await sealPack({
        packDir: cli.packDir,
        outFile: cli.out,
        keyOutFile: cli.keyOutFile,
      });
      process.stdout.write(JSON.stringify(res) + '\n');
    } else if (cli.cmd === 'open') {
      const res = await openPack({
        inFile: cli.inFile,
        keyFile: cli.keyFile,
        outDir: cli.out,
      });
      process.stdout.write(JSON.stringify(res) + '\n');
    } else {
      throw new Error('Usage: replay-seal.mjs <seal|open> ...');
    }
  } catch (err) {
    process.stderr.write(`replay-seal: ${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}
