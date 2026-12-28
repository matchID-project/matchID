// s3probe.test.mjs — sonde de débit S3 (run D) : signature V4 contre le vecteur
// officiel AWS, découpage en plages, lecture de bout en bout contre fake-s3.mjs
// et contre un petit serveur local qui vérifie la signature reçue, délai.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import { signV4, splitRanges, summarizeRun, summarize, encodeS3Path, EMPTY_SHA256 } from './s3probe.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const CLES = { AWS_ACCESS_KEY_ID: 'TESTKEY', AWS_SECRET_ACCESS_KEY: 'test-secret-only' };

function lancer(args, env = {}) {
  return new Promise((resolve) => {
    const enfant = spawn(process.execPath, [join(ICI, 's3probe.mjs'), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, ...env },
    });
    let sortie = '';
    let erreurs = '';
    enfant.stdout.on('data', (m) => (sortie += m));
    enfant.stderr.on('data', (m) => (erreurs += m));
    enfant.on('exit', (code) => resolve({ code, sortie, erreurs }));
  });
}

function demarrerFakeS3(racine, etat) {
  return new Promise((resolve, reject) => {
    const enfant = spawn(process.execPath, [join(ICI, 'fake-s3.mjs'), '--root', racine, '--port', '0', '--state', etat], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let sortie = '';
    enfant.stdout.on('data', (morceau) => {
      sortie += morceau;
      const port = /^fake-s3 (\d+)/.exec(sortie);
      if (port) resolve({ enfant, base: `http://127.0.0.1:${port[1]}` });
    });
    enfant.on('exit', (code) => reject(new Error(`fake-s3 sorti (${code})`)));
  });
}

test('SigV4 : vecteur officiel AWS « GET Object » (plage bytes=0-9)', () => {
  const r = signV4({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    uri: '/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: EMPTY_SHA256,
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    amzDate: '20130524T000000Z',
  });
  assert.equal(r.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
  assert.equal(r.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(
    r.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
  assert.equal(r.headers.range, 'bytes=0-9');
  assert.equal(r.headers['x-amz-date'], '20130524T000000Z');
});

test('encodeS3Path : non réservés gardés, « / » gardé, le reste encodé', () => {
  assert.equal(encodeS3Path('corpus/deces-28M.ndjson.zst'), 'corpus/deces-28M.ndjson.zst');
  assert.equal(encodeS3Path("a b/c!d'(e)*~_."), "a%20b/c%21d%27%28e%29%2A~_.");
});

test('splitRanges : [0, total) couvert exactement, sans recouvrement ; n > total ; total nul', () => {
  for (const [total, n] of [[10, 1], [10, 3], [2190220059, 16], [7, 7], [5, 9], [1, 4]]) {
    const plages = splitRanges(total, n);
    assert.equal(plages.length, Math.min(n, total));
    assert.equal(plages[0][0], 0);
    assert.equal(plages.at(-1)[1], total - 1);
    for (let i = 1; i < plages.length; i += 1) assert.equal(plages[i][0], plages[i - 1][1] + 1);
    const tailles = plages.map(([a, b]) => b - a + 1);
    assert.equal(tailles.reduce((s, t) => s + t, 0), total);
    assert.ok(Math.max(...tailles) - Math.min(...tailles) <= 1);
  }
  assert.deepEqual(splitRanges(0, 4), []);
});

test('summarizeRun / summarize : statuts, débits par flux et agrégé, référence de démarrage à froid', () => {
  const ok = summarizeRun(2, [
    { i: 0, range: [0, 999999], bytes: 1000000, ms: 1000, mb_s: 1, status: 'ok' },
    { i: 1, range: [1000000, 2999999], bytes: 2000000, ms: 1000, mb_s: 2, status: 'ok' },
  ], 1000);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.mb_s, 3);
  assert.deepEqual(ok.per_stream_mb_s, { min: 1, median: 1.5, max: 2 });
  const partiel = summarizeRun(2, [
    { i: 0, range: [0, 9], bytes: 10, ms: 10, mb_s: 0, status: 'ok' },
    { i: 1, range: [10, 19], bytes: 3, ms: 10, mb_s: 0, status: 'timeout', error: 'timeout' },
  ], 10);
  assert.equal(partiel.status, 'partial');
  assert.equal(partiel.errors, 1);
  const rapport = summarize({
    endpointHost: 's3.example', bucket: 'b', key: 'k', region: 'fr-par', objectBytes: 3000000, readBytes: 3000000,
    timeoutS: 300, runs: [ok, partiel], reference: { restoreWallS: 99.6, snapshotBytes: 9614875508, source: 'run C restore-timing.json' },
  });
  assert.equal(rapport.schema, 'campaign-v1/s3-probe');
  assert.equal(rapport.best_aggregate_mb_s, 3);
  assert.equal(rapport.best_streams, 2);
  assert.equal(rapport.configurations_ok, 1);
  assert.equal(rapport.cold_start_reference.effective_mb_s, 96.53);
});

test('bout en bout contre fake-s3.mjs : flux 1 et 3, octets lus = taille de l’objet, rapport sans secret', async () => {
  const dossier = dossierTemporaire('s3probe-');
  const racine = join(dossier, 'root');
  const etat = join(dossier, 'state.log');
  const { enfant, base } = await demarrerFakeS3(racine, etat);
  try {
    const contenu = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < contenu.length; i += 1) contenu[i] = i % 251;
    mkdirSync(join(racine, 'campaign-v1', 'corpus'), { recursive: true });
    writeFileSync(join(racine, 'campaign-v1', 'corpus', 'deces-28M.ndjson.zst'), contenu);
    const sortieJson = join(dossier, 'out', 's3-probe.json');
    const r = await lancer(
      ['--endpoint', base, '--bucket', 'bench', '--key', 'campaign-v1/corpus/deces-28M.ndjson.zst', '--streams', '1,3', '--out', sortieJson,
        '--ref-restore-s', '99.6', '--ref-snapshot-bytes', '9614875508', '--ref-source', 'run C restore-timing.json'],
      CLES,
    );
    assert.equal(r.code, 0, r.erreurs);
    const rapport = JSON.parse(readFileSync(sortieJson, 'utf8'));
    assert.equal(rapport.object_bytes, contenu.length);
    assert.equal(rapport.read_bytes, contenu.length);
    assert.deepEqual(rapport.runs.map((x) => [x.streams, x.status, x.bytes]), [[1, 'ok', contenu.length], [3, 'ok', contenu.length]]);
    assert.equal(rapport.runs[1].streams_detail.length, 3);
    assert.ok(rapport.best_aggregate_mb_s > 0);
    assert.equal(rapport.cold_start_reference.restore_wall_s, 99.6);
    const journalS3 = readFileSync(etat, 'utf8');
    assert.match(journalS3, /HEAD bench\/campaign-v1\/corpus\/deces-28M\.ndjson\.zst \d+/);
    assert.equal((journalS3.match(/GET bench\/campaign-v1\/corpus\/deces-28M\.ndjson\.zst range=/g) || []).length, 4);
    const brut = readFileSync(sortieJson, 'utf8') + r.erreurs + r.sortie;
    assert.doesNotMatch(brut, /test-secret-only/);
    assert.doesNotMatch(brut, /TESTKEY/);
    // --max-bytes : seuls les premiers octets sont lus.
    const r2 = await lancer(['--endpoint', base, '--bucket', 'bench', '--key', 'campaign-v1/corpus/deces-28M.ndjson.zst', '--streams', '2', '--max-bytes', '1000', '--out', sortieJson], CLES);
    assert.equal(r2.code, 0, r2.erreurs);
    const rapport2 = JSON.parse(readFileSync(sortieJson, 'utf8'));
    assert.equal(rapport2.read_bytes, 1000);
    assert.deepEqual(rapport2.runs[0].streams_detail.map((f) => f.range), [[0, 499], [500, 999]]);
    // Objet absent : HEAD 404, sortie 1, rapport écrit quand même.
    const r3 = await lancer(['--endpoint', base, '--bucket', 'bench', '--key', 'absent', '--streams', '1', '--out', sortieJson], CLES);
    assert.equal(r3.code, 1);
    assert.equal(JSON.parse(readFileSync(sortieJson, 'utf8')).head_error, 'http_404');
  } finally {
    enfant.kill();
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('signature reçue par le serveur : recalculée à l’identique ; délai par configuration', async () => {
  const recus = [];
  const objet = Buffer.alloc(4096, 7);
  let retenir = false;
  const serveur = createServer((req, res) => {
    recus.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': objet.length });
      res.end();
      return;
    }
    if (retenir) return; // ne répond jamais : le délai doit couper
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const tranche = objet.subarray(Number(a), Number(b) + 1);
    res.writeHead(206, { 'content-length': tranche.length, 'content-range': `bytes ${a}-${b}/${objet.length}` });
    res.end(tranche);
  });
  await new Promise((r) => serveur.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${serveur.address().port}`;
  const dossier = dossierTemporaire('s3probe-sig-');
  try {
    const sortieJson = join(dossier, 's3-probe.json');
    const r = await lancer(['--endpoint', base, '--bucket', 'bench', '--key', 'dir/objet un.bin', '--region', 'fr-par', '--streams', '2', '--out', sortieJson], CLES);
    assert.equal(r.code, 0, r.erreurs);
    const get = recus.find((x) => x.method === 'GET');
    assert.equal(get.url, '/bench/dir/objet%20un.bin');
    const auth = get.headers.authorization;
    assert.match(auth, /^AWS4-HMAC-SHA256 Credential=TESTKEY\/\d{8}\/fr-par\/s3\/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(get.headers['x-amz-content-sha256'], EMPTY_SHA256);
    const attendu = signV4({
      method: 'GET',
      host: get.headers.host,
      uri: get.url,
      headers: { range: get.headers.range },
      accessKey: 'TESTKEY',
      secretKey: 'test-secret-only',
      region: 'fr-par',
      amzDate: get.headers['x-amz-date'],
    });
    assert.equal(auth, attendu.authorization);
    // Délai : le serveur ne répond plus aux GET ; la configuration échoue en
    // « timeout », sans bloquer la suivante ni la sortie (code 1, rapport écrit).
    retenir = true;
    const t0 = Date.now();
    const r2 = await lancer(['--endpoint', base, '--bucket', 'bench', '--key', 'k', '--streams', '1,2', '--timeout-s', '1', '--out', sortieJson], CLES);
    assert.equal(r2.code, 1);
    assert.ok(Date.now() - t0 < 10000);
    const rapport = JSON.parse(readFileSync(sortieJson, 'utf8'));
    assert.deepEqual(rapport.runs.map((x) => x.status), ['failed', 'failed']);
    assert.ok(rapport.runs.every((x) => x.streams_detail.every((f) => f.error === 'timeout')));
    assert.equal(rapport.best_aggregate_mb_s, null);
  } finally {
    serveur.closeAllConnections?.();
    serveur.close();
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('arguments et identifiants : sortie 2, seuls les NOMS des variables sont cités', async () => {
  const dossier = dossierTemporaire('s3probe-args-');
  try {
    const out = join(dossier, 'x.json');
    let r = await lancer(['--endpoint', 'http://127.0.0.1:9', '--bucket', 'b', '--key', 'k', '--out', out], {});
    assert.equal(r.code, 2);
    assert.match(r.erreurs, /AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY/);
    r = await lancer(['--endpoint', 'http://127.0.0.1:9', '--bucket', 'b', '--key', 'k', '--out', out], { AWS_ACCESS_KEY_ID: 'TESTKEY' });
    assert.equal(r.code, 2);
    assert.match(r.erreurs, /AWS_SECRET_ACCESS_KEY/);
    assert.doesNotMatch(r.erreurs, /TESTKEY/);
    r = await lancer(['--endpoint', 'http://127.0.0.1:9', '--bucket', 'b', '--key', 'k', '--out', out, '--streams', '0'], CLES);
    assert.equal(r.code, 2);
    r = await lancer(['--endpoint', 'ftp://x', '--bucket', 'b', '--key', 'k', '--out', out], CLES);
    assert.equal(r.code, 2);
    r = await lancer(['--bucket', 'b', '--key', 'k', '--out', out], CLES);
    assert.equal(r.code, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
