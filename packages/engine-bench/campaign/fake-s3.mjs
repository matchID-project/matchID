#!/usr/bin/env node
// fake-s3.mjs — a tiny S3-compatible endpoint for rehearsals and tests.
//
// Why: the wave-1 review (W1-14) showed that bootstrap.sh's network path was
// executed for the first time on the real VM, and that the test suite only
// grepped the scripts. This server lets bootstrap.sh, bundle.sh, pack.sh,
// collect.sh and the real `s5cmd` binary run end to end locally, without a
// bucket, without credentials and without network:
//
//   node fake-s3.mjs --root <dir> --port 0 [--state <file>]
//
// `--root` is the bucket root: a GET of `/<bucket>/<key>` serves
// `<root>/<key>`; a ListObjectsV2 of `/<bucket>?list-type=2&prefix=…` lists
// the files under `<root>/` that start with the prefix; a PUT writes
// `<root>/<key>` (that is where the pushed markers land). Every request line is
// appended to `--state` so a test can assert on what the scripts actually did.
//
// Signature headers are not verified: the point is the protocol shape, not
// authentication. Nothing here is a security boundary. It listens on
// 127.0.0.1 by default; `--host <ip>` (rehearsal only) binds another local
// address, e.g. the docker0 gateway so that engine containers can reach it.
//
// exec-rehearsal additions (surch snapshot/restore and s5cmd multipart go
// through it): DELETE of an object, multipart upload (POST ?uploads,
// PUT ?partNumber&uploadId, POST ?uploadId to complete, DELETE ?uploadId to
// abort), and `aws-chunked` bodies (STREAMING-* payloads) decoded before
// they are written, so the stored object is the payload, never the framing.
//
// Fault injection (silent-start rehearsal): `--hang 1` accepts every request
// and never answers; `--deny-put <regex>` answers 503 to matching PUT keys.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const root = resolve(arg('root', '.'));
const port = Number(arg('port', '0'));
const state = arg('state', '');
const host = arg('host', '127.0.0.1');
const hang = arg('hang', '') === '1';
const denyPut = arg('deny-put', '') ? new RegExp(arg('deny-put', '')) : null;
const uploads = new Map(); // uploadId -> { key, parts: Map<number, Buffer> }
let uploadSeq = 0;
mkdirSync(root, { recursive: true });
if (state) rmSync(state, { force: true });

const record = (line) => {
  if (state) appendFileSync(state, `${new Date().toISOString()} ${line}\n`);
};

// exec-rehearsal (L1) : surch vérifie chaque écriture de `index-N` par un
// HeadObject et lit son ETag (compare_and_set, repository.rs) ; sans ETag dans
// la réponse HEAD, le snapshot mourait en 500 « object disappeared right after
// S3 put ». L'ETag est le MD5 du contenu, comme S3 pour un PUT simple : stable
// pour un même objet, différent dès que le contenu change.
// run-c (bundle 18) : le corpus de 2,09 Go dépasse la taille maximale d'un
// Buffer Node (2 Gio) ; `readFileSync` levait, le HEAD/GET répondait 404 et
// l'étape inputs mourait sur « NoSuchKey ». Au-delà de ETAG_MD5_MAX, l'ETag
// est tiré de (taille, mtime, inode) : stable pour un même objet, différent
// dès qu'il est réécrit — ce que S3 garantit aussi (un ETag multipart n'est pas
// un MD5). Les petits objets (index-N de surch) gardent le MD5 du contenu.
const ETAG_MD5_MAX = Number(process.env.FAKE_S3_ETAG_MD5_MAX || 64 * 1024 * 1024);
const etagOf = (file) => {
  const st = statSync(file);
  if (st.size > ETAG_MD5_MAX) {
    return `"big-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${st.ino.toString(16)}"`;
  }
  return `"${createHash('md5').update(readFileSync(file)).digest('hex')}"`;
};

const xmlEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function listKeys(prefix) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, key);
      else if (key.startsWith(prefix)) out.push({ key, size: statSync(abs).size });
    }
  };
  walk(root, '');
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * Decodes an `aws-chunked` body: `<hex size>[;chunk-signature=…]\r\n<data>\r\n`
 * repeated, ended by a zero-size chunk and optional trailers. Exported for the
 * test; a malformed body throws (the request then gets a 400).
 */
export function decodeAwsChunked(buffer) {
  const out = [];
  let pos = 0;
  for (;;) {
    const eol = buffer.indexOf('\r\n', pos);
    if (eol < 0) throw new Error('aws-chunked: missing chunk header');
    const size = parseInt(buffer.subarray(pos, eol).toString('latin1').split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new Error('aws-chunked: bad chunk size');
    pos = eol + 2;
    if (size === 0) break;
    out.push(buffer.subarray(pos, pos + size));
    pos += size + 2;
  }
  return Buffer.concat(out);
}

const isAwsChunked = (req) =>
  /aws-chunked/i.test(String(req.headers['content-encoding'] || '')) ||
  /^STREAMING-/i.test(String(req.headers['x-amz-content-sha256'] || ''));

const readBody = (req, done) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    try {
      done(null, isAwsChunked(req) ? decodeAwsChunked(raw) : raw);
    } catch (cause) {
      done(cause);
    }
  });
};

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = decodeURIComponent(url.pathname);
  // /<bucket>/<key> — bucket is the first segment, never part of the file tree
  const parts = path.replace(/^\/+/, '').split('/');
  const bucket = parts.shift() || '';
  const key = parts.join('/');
  const query = url.searchParams;
  const xml = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);
  };

  if (hang) {
    record(`HANG ${req.method} ${bucket}/${key}`);
    req.resume();
    return;
  }
  if (denyPut && req.method === 'PUT' && denyPut.test(key)) {
    record(`DENIED PUT ${bucket}/${key}`);
    req.resume();
    xml(503, '<Error><Code>ServiceUnavailable</Code></Error>');
    return;
  }

  // Multipart upload (s5cmd above its part size, surch above its buffer size).
  if (req.method === 'POST' && query.has('uploads')) {
    const uploadId = `up-${process.pid}-${++uploadSeq}`;
    uploads.set(uploadId, { key, parts: new Map() });
    record(`MPU-CREATE ${bucket}/${key} ${uploadId}`);
    xml(200, `<InitiateMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
    return;
  }
  if (req.method === 'PUT' && query.has('uploadId') && query.has('partNumber')) {
    const upload = uploads.get(query.get('uploadId'));
    readBody(req, (err, body) => {
      if (err || !upload) {
        record(`MPU-PART ${bucket}/${key} refused`);
        xml(err ? 400 : 404, '<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      const n = Number(query.get('partNumber'));
      upload.parts.set(n, body);
      record(`MPU-PART ${bucket}/${key} #${n} ${body.length}`);
      res.writeHead(200, { ETag: `"part-${n}"` });
      res.end();
    });
    return;
  }
  if (req.method === 'POST' && query.has('uploadId')) {
    const id = query.get('uploadId');
    const upload = uploads.get(id);
    readBody(req, () => {
      if (!upload) {
        xml(404, '<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      const ordered = [...upload.parts.keys()].sort((a, b) => a - b).map((n) => upload.parts.get(n));
      const target = join(root, upload.key);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.concat(ordered));
      uploads.delete(id);
      record(`MPU-COMPLETE ${bucket}/${upload.key} ${statSync(target).size} parts=${ordered.length}`);
      xml(200, `<CompleteMultipartUploadResult><Bucket>${xmlEscape(bucket)}</Bucket><Key>${xmlEscape(upload.key)}</Key><ETag>"fake-${ordered.length}"</ETag></CompleteMultipartUploadResult>`);
    });
    return;
  }
  if (req.method === 'DELETE' && query.has('uploadId')) {
    uploads.delete(query.get('uploadId'));
    record(`MPU-ABORT ${bucket}/${key}`);
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'DELETE') {
    // S3 answers 204 whether the key existed or not.
    rmSync(join(root, key), { force: true });
    record(`DELETE ${bucket}/${key}`);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'PUT') {
    readBody(req, (err, body) => {
      if (err) {
        record(`PUT ${bucket}/${key} refused (${err.message})`);
        xml(400, '<Error><Code>IncompleteBody</Code></Error>');
        return;
      }
      const target = join(root, key);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
      record(`PUT ${bucket}/${key} ${statSync(target).size}`);
      res.writeHead(200, { ETag: etagOf(target) });
      res.end();
    });
    return;
  }

  if (req.method === 'HEAD') {
    try {
      const st = statSync(join(root, key));
      record(`HEAD ${bucket}/${key} ${st.size}`);
      res.writeHead(200, { 'content-length': st.size, ETag: etagOf(join(root, key)), 'last-modified': st.mtime.toUTCString() });
    } catch {
      record(`HEAD ${bucket}/${key} 404`);
      res.writeHead(404);
    }
    res.end();
    return;
  }

  if (req.method === 'GET' && query.get('list-type') === '2') {
    const prefix = query.get('prefix') || '';
    const all = listKeys(prefix).sort((a,b)=>a.key.localeCompare(b.key));
    // Include XML and URL metacharacters. A lost + or double encoding must fail.
    const next = (n) => 'page é+/=&%' + n;
    const continuation = query.get('continuation-token');
    const start = continuation === null ? 0 :
      Number(continuation.match(/^page é\+\/=&%(\d+)$/)?.[1] ?? NaN);
    const size = Math.min(1000, Number(query.get('max-keys') ?? 1000));
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(size) || size < 1) {
      res.writeHead(400); res.end(); return;
    }
    const keys = all.slice(start, start + size);
    const more = start + size < all.length;
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      `<Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
      `<KeyCount>${keys.length}</KeyCount><MaxKeys>${size}</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? "<NextContinuationToken>" + xmlEscape(next(start + size)) + "</NextContinuationToken>" : ""}` +
      keys
        .map(
          (k) =>
            `<Contents><Key>${xmlEscape(k.key)}</Key>` +
            '<LastModified>2026-12-06T00:00:00.000Z</LastModified>' +
            `<ETag>"fake"</ETag><Size>${k.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
        )
        .join('') +
      '</ListBucketResult>';
    record(`LIST ${bucket} prefix=${prefix} n=${keys.length}`);
    res.writeHead(200, { 'content-type': 'application/xml' });
    res.end(body);
    return;
  }

  if (req.method === 'GET') {
    if (!key) {
      // HeadBucket-ish: the bucket exists.
      record(`HEADBUCKET ${bucket}`);
      res.writeHead(200);
      res.end();
      return;
    }
    try {
      const abs = join(root, key);
      const st = statSync(abs);
      // bundle 17 : s5cmd télécharge un objet de plus de 50 Mio par plages
      // (`Range: bytes=a-b`, GET concurrents). Sans réponse 206, chaque plage
      // recevait l'objet entier et s5cmd sortait en « EOF » : le premier objet
      // de cette taille servi en répétition (refs/communes.json, 57 Mio) faisait
      // échouer l'étape inputs. Le vrai bucket sert les plages (VM B : 685 Mio).
      const plage = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (plage && st.size > 0 && (plage[1] !== '' || plage[2] !== '')) {
        let debut;
        let fin;
        if (plage[1] === '') {
          debut = Math.max(0, st.size - Number(plage[2]));
          fin = st.size - 1;
        } else {
          debut = Number(plage[1]);
          fin = plage[2] === '' ? st.size - 1 : Math.min(Number(plage[2]), st.size - 1);
        }
        if (debut > fin || debut >= st.size) {
          record(`GET ${bucket}/${key} range=${req.headers.range} 416`);
          res.writeHead(416, { 'content-range': `bytes */${st.size}` });
          res.end();
          return;
        }
        record(`GET ${bucket}/${key} range=${debut}-${fin}/${st.size}`);
        res.writeHead(206, {
          'content-length': fin - debut + 1,
          'content-range': `bytes ${debut}-${fin}/${st.size}`,
          'accept-ranges': 'bytes',
          'content-type': 'application/octet-stream',
          ETag: etagOf(abs),
        });
        createReadStream(abs, { start: debut, end: fin }).pipe(res);
        return;
      }
      record(`GET ${bucket}/${key} ${st.size}`);
      res.writeHead(200, { 'content-length': st.size, 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', ETag: etagOf(abs) });
      createReadStream(abs).pipe(res);
    } catch {
      record(`GET ${bucket}/${key} 404`);
      res.writeHead(404, { 'content-type': 'application/xml' });
      res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>');
    }
    return;
  }

  record(`OTHER ${req.method} ${path}`);
  res.writeHead(405);
  res.end();
});

server.listen(port, host, () => {
  const actual = server.address().port;
  // The port is what the caller needs; everything else is narrative.
  process.stdout.write(`fake-s3 ${actual} root=${root}\n`);
  record(`START ${actual}`);
});
