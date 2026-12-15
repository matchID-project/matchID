// fake-s3.test.mjs — the rehearsal S3 endpoint speaks enough S3 for surch's
// snapshot repository (aws-sdk-s3: PUT/GET/HEAD/LIST/DELETE, multipart above
// the buffer size) and for s5cmd's multipart uploads (exec-rehearsal).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));

function demarrer(racine, etat) {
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

test('aws-chunked, multipart, DELETE et s5cmd multipart', async () => {
  const dossier = dossierTemporaire('fake-s3-');
  const racine = join(dossier, 'root');
  const etat = join(dossier, 'state.log');
  const { enfant, base } = await demarrer(racine, etat);
  try {
    // 1. aws-chunked : l'objet stocké est la charge utile, pas le cadrage.
    const charge = 'bonjour surch';
    const cadre = `5;chunk-signature=aa\r\n${charge.slice(0, 5)}\r\n${(charge.length - 5).toString(16)};chunk-signature=bb\r\n${charge.slice(5)}\r\n0;chunk-signature=cc\r\n\r\n`;
    let r = await fetch(`${base}/b/snap/chunked.bin`, {
      method: 'PUT',
      body: cadre,
      headers: { 'content-encoding': 'aws-chunked', 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' },
    });
    assert.equal(r.status, 200);
    r = await fetch(`${base}/b/snap/chunked.bin`);
    assert.equal(await r.text(), charge);

    // 2. multipart, parties envoyées dans le désordre.
    r = await fetch(`${base}/b/snap/mpu.bin?uploads`, { method: 'POST' });
    assert.equal(r.status, 200);
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await r.text())[1];
    assert.equal((await fetch(`${base}/b/snap/mpu.bin?partNumber=2&uploadId=${id}`, { method: 'PUT', body: 'DEUX' })).status, 200);
    assert.equal((await fetch(`${base}/b/snap/mpu.bin?partNumber=1&uploadId=${id}`, { method: 'PUT', body: 'UN-' })).status, 200);
    r = await fetch(`${base}/b/snap/mpu.bin?uploadId=${id}`, { method: 'POST', body: '<CompleteMultipartUpload/>' });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /CompleteMultipartUploadResult/);
    assert.equal(await (await fetch(`${base}/b/snap/mpu.bin`)).text(), 'UN-DEUX');

    // 3. DELETE puis GET 404 ; la liste ne contient plus la clé.
    assert.equal((await fetch(`${base}/b/snap/mpu.bin`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/b/snap/mpu.bin`)).status, 404);
    const liste = await (await fetch(`${base}/b?list-type=2&prefix=snap/`)).text();
    assert.match(liste, /snap\/chunked\.bin/);
    assert.doesNotMatch(liste, /snap\/mpu\.bin/);

    // 3b. exec-rehearsal (L1) : HEAD rend l'ETag du PUT (MD5 du contenu) ; un
    // nouveau contenu change l'ETag. surch (compare_and_set) en a besoin.
    r = await fetch(`${base}/b/snap/index-0`, { method: 'PUT', body: 'v1' });
    const etagPut = r.headers.get('etag');
    assert.equal(etagPut, '"6654c734ccab8f440ff0825eb443dc7f"');
    r = await fetch(`${base}/b/snap/index-0`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('etag'), etagPut);
    assert.ok(r.headers.get('last-modified'));
    await fetch(`${base}/b/snap/index-0`, { method: 'PUT', body: 'v2' });
    assert.notEqual((await fetch(`${base}/b/snap/index-0`, { method: 'HEAD' })).headers.get('etag'), etagPut);
    assert.equal((await fetch(`${base}/b/snap/absent`, { method: 'HEAD' })).status, 404);

    // 4. s5cmd réel en multipart (12 Mio, parties de 5 Mio), s'il est installé.
    const s5 = spawnSync('s5cmd', ['version'], { encoding: 'utf8' });
    if (s5.status === 0) {
      const gros = join(dossier, 'gros.bin');
      const contenu = Buffer.alloc(12 * 1024 * 1024);
      for (let i = 0; i < contenu.length; i += 4096) contenu[i] = i % 251;
      writeFileSync(gros, contenu);
      const env = { ...process.env, AWS_ACCESS_KEY_ID: 'rehearsal', AWS_SECRET_ACCESS_KEY: 'rehearsal-only', AWS_REGION: 'fr-par' };
      const cp = spawnSync('s5cmd', ['--endpoint-url', base, 'cp', '-p', '5', gros, 's3://b/inputs/gros.bin'], { env, encoding: 'utf8' });
      assert.equal(cp.status, 0, cp.stderr);
      assert.deepEqual(readFileSync(join(racine, 'inputs', 'gros.bin')), contenu);
      assert.match(readFileSync(etat, 'utf8'), /MPU-COMPLETE b\/inputs\/gros\.bin 12582912 parts=3/);

      // 4b. bundle 17 : téléchargement par plages (s5cmd au-delà de --part-size).
      // Sans réponse 206, chaque plage recevait l'objet entier : « EOF ».
      const retour = join(dossier, 'retour.bin');
      const get = spawnSync('s5cmd', ['--endpoint-url', base, 'cp', '-p', '5', 's3://b/inputs/gros.bin', retour], { env, encoding: 'utf8' });
      assert.equal(get.status, 0, get.stderr);
      assert.deepEqual(readFileSync(retour), contenu);
      assert.match(readFileSync(etat, 'utf8'), /GET b\/inputs\/gros\.bin range=0-5242879\/12582912/);
    }

    // 5. bundle 17 : plages HTTP (206, Content-Range, suffixe, hors bornes 416).
    await fetch(`${base}/b/inputs/plage.bin`, { method: 'PUT', body: '0123456789' });
    r = await fetch(`${base}/b/inputs/plage.bin`, { headers: { range: 'bytes=2-5' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await r.text(), '2345');
    r = await fetch(`${base}/b/inputs/plage.bin`, { headers: { range: 'bytes=7-' } });
    assert.equal(await r.text(), '789');
    r = await fetch(`${base}/b/inputs/plage.bin`, { headers: { range: 'bytes=-3' } });
    assert.equal(await r.text(), '789');
    r = await fetch(`${base}/b/inputs/plage.bin`, { headers: { range: 'bytes=20-30' } });
    assert.equal(r.status, 416);
    r = await fetch(`${base}/b/inputs/plage.bin`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '0123456789');
  } finally {
    enfant.kill();
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run D (sonde S3) : HEAD rend Content-Length ; plages contiguës concurrentes reconstituent l’objet ; fin bornée à la taille', async () => {
  const dossier = dossierTemporaire('fake-s3-plages-');
  const racine = join(dossier, 'root');
  const etat = join(dossier, 'state.log');
  const { enfant, base } = await demarrer(racine, etat);
  try {
    const contenu = Buffer.alloc(1024 * 1024 + 3);
    for (let i = 0; i < contenu.length; i += 1) contenu[i] = (i * 7) % 256;
    writeFileSync(join(racine, 'objet.bin'), contenu);
    let r = await fetch(`${base}/b/objet.bin`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), String(contenu.length));
    // Quatre plages lues en même temps, comme la sonde de débit (s3probe.mjs).
    const quart = Math.ceil(contenu.length / 4);
    const plages = [0, 1, 2, 3].map((i) => [i * quart, Math.min((i + 1) * quart, contenu.length) - 1]);
    const morceaux = await Promise.all(
      plages.map(async ([a, b]) => {
        const reponse = await fetch(`${base}/b/objet.bin`, { headers: { range: `bytes=${a}-${b}` } });
        assert.equal(reponse.status, 206);
        assert.equal(reponse.headers.get('content-range'), `bytes ${a}-${b}/${contenu.length}`);
        assert.equal(reponse.headers.get('content-length'), String(b - a + 1));
        return Buffer.from(await reponse.arrayBuffer());
      }),
    );
    assert.deepEqual(Buffer.concat(morceaux), contenu);
    // Fin au-delà de la taille : bornée au dernier octet (comme S3).
    r = await fetch(`${base}/b/objet.bin`, { headers: { range: `bytes=${contenu.length - 2}-${contenu.length + 100}` } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes ${contenu.length - 2}-${contenu.length - 1}/${contenu.length}`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), contenu.subarray(contenu.length - 2));
    // Début après la fin : 416 avec la taille.
    r = await fetch(`${base}/b/objet.bin`, { headers: { range: 'bytes=5-2' } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), `bytes */${contenu.length}`);
    assert.equal((readFileSync(etat, 'utf8').match(/GET b\/objet\.bin range=/g) || []).length, 6, '4 plages, 1 bornée, 1 refusée (416)');
  } finally {
    enfant.kill();
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c : objet au-delà du seuil MD5 (corpus de 2,09 Go > 2 Gio) servi par HEAD, GET et plages', async () => {
  const dossier = dossierTemporaire('fake-s3-gros-');
  const racine = join(dossier, 'root');
  const etat = join(dossier, 'state.log');
  // Seuil abaissé à 16 octets : même chemin de code que le corpus réel, sans
  // écrire 2 Gio sur la station.
  const ancien = process.env.FAKE_S3_ETAG_MD5_MAX;
  process.env.FAKE_S3_ETAG_MD5_MAX = '16';
  const { enfant, base } = await demarrer(racine, etat);
  if (ancien === undefined) delete process.env.FAKE_S3_ETAG_MD5_MAX; else process.env.FAKE_S3_ETAG_MD5_MAX = ancien;
  try {
    await fetch(`${base}/b/corpus/gros.zst`, { method: 'PUT', body: 'a'.repeat(100) });
    await fetch(`${base}/b/snap/index-1`, { method: 'PUT', body: 'petit' });
    let r = await fetch(`${base}/b/corpus/gros.zst`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    const etag = r.headers.get('etag');
    assert.match(etag, /^"big-64-/);
    r = await fetch(`${base}/b/corpus/gros.zst`, { method: 'HEAD' });
    assert.equal(r.headers.get('etag'), etag, 'ETag stable pour un même objet');
    r = await fetch(`${base}/b/corpus/gros.zst`, { headers: { range: 'bytes=0-9' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'a'.repeat(10));
    r = await fetch(`${base}/b/corpus/gros.zst`);
    assert.equal(r.status, 200);
    assert.equal((await r.text()).length, 100);
    r = await fetch(`${base}/b/snap/index-1`, { method: 'HEAD' });
    assert.match(r.headers.get('etag'), /^"[0-9a-f]{32}"$/);
    assert.doesNotMatch(readFileSync(etat, 'utf8'), /corpus\/gros\.zst 404/);
  } finally {
    enfant.kill();
    rmSync(dossier, { recursive: true, force: true });
  }
});
