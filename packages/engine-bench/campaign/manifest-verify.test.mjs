// manifest-verify.test.mjs — revue globale R3 : l'identité des images doit être
// dans le manifeste, et une image exigée absente doit faire échouer.
//
// Avant la revue, `images[]` ne portait que `{ref, id, digest, file}` : rien ne
// permettait à la VM de vérifier ce qu'elle exécute, et une image absente
// (`imagesMissing`) ne faisait échouer personne. Ces tests construisent des
// manifestes minimalistes et vérifient le verdict du vérificateur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dossierTemporaire } from '../chemins.mjs';

const VERIFIER = new URL('./manifest-verify.mjs', import.meta.url).pathname;

const sha256 = (valeur) => createHash('sha256').update(valeur).digest('hex');

function arbre({ images, fichiers }) {
  // Un arbre minimal : les fichiers listés et leurs empreintes, le manifeste.
  const racine = dossierTemporaire('manifest-verify');
  const bundler = join(racine, 'bundle');
  mkdirSync(join(bundler, 'inputs'), { recursive: true });
  const entrees = [];
  for (const [chemin, contenu] of Object.entries(fichiers ?? {})) {
    const complet = join(bundler, 'inputs', chemin);
    mkdirSync(join(complet, '..'), { recursive: true });
    writeFileSync(complet, contenu);
    entrees.push({ path: chemin, bytes: Buffer.byteLength(contenu), sha256: sha256(contenu) });
  }
  const manifeste = join(bundler, 'manifest.json');
  writeFileSync(manifeste, `${JSON.stringify({ campaign: 'campaign-v1', files: entrees, images }, null, 2)}\n`);
  return { racine, bundler, manifeste };
}

function verifier({ bundler, manifeste }, ...options) {
  try {
    const sortie = execFileSync(process.execPath, [VERIFIER, bundler, manifeste, ...options], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, sortie };
  } catch (erreur) {
    return { code: erreur.status ?? 1, sortie: `${erreur.stdout ?? ''}${erreur.stderr ?? ''}` };
  }
}

const IMAGE_COMPLETE = {
  ref: 'campaign-v1/surch:sha-27f8adc',
  tag: 'campaign-v1/surch:sha-27f8adc',
  roles: ['a', 'b'],
  file: 'images/surch.tar',
  sha256: 'a'.repeat(64),
  archive: {
    layout: 'oci+historique',
    platform: { os: 'linux', architecture: 'amd64' },
    config_digest: `sha256:${'b'.repeat(64)}`,
    manifest_digest: `sha256:${'c'.repeat(64)}`,
    diff_ids: [`sha256:${'d'.repeat(64)}`],
  },
};

test('une image sans identité d’archive est un écart (R3)', () => {
  const contenu = 'tar factice';
  const image = {
    ...IMAGE_COMPLETE,
    sha256: sha256(contenu),
    archive: { layout: 'historique', config_digest: null, manifest_digest: null, diff_ids: [] },
  };
  const arbreTest = arbre({ images: [image], fichiers: { 'images/surch.tar': contenu } });
  const { code, sortie } = verifier(arbreTest);
  assert.equal(code, 1, sortie);
  assert.match(sortie, /identité incomplète/);
  assert.match(sortie, /archive\.config_digest/);
  rmSync(arbreTest.racine, { recursive: true, force: true });
});

test('une image complète et son tarball listé passent', () => {
  const contenu = 'tar factice';
  const image = { ...IMAGE_COMPLETE, sha256: sha256(contenu) };
  const arbreTest = arbre({ images: [image], fichiers: { 'images/surch.tar': contenu } });
  const { code, sortie } = verifier(arbreTest);
  assert.equal(code, 0, sortie);
  assert.match(sortie, /0 mismatch/);
  assert.match(sortie, /images: 1 vérifiée/);
  rmSync(arbreTest.racine, { recursive: true, force: true });
});

test('un tarball absent de files[] est un écart', () => {
  const arbreTest = arbre({ images: [IMAGE_COMPLETE], fichiers: {} });
  const { code, sortie } = verifier(arbreTest);
  assert.equal(code, 1, sortie);
  assert.match(sortie, /absent de files\[\]/);
  rmSync(arbreTest.racine, { recursive: true, force: true });
});

test('une image absente est tolérée hors rôle demandé et exigée dans le rôle (R3)', () => {
  const images = [{ ref: 'matchid/deces-backend:engine-bench-ref10k', tag: null, roles: ['b'], missing: true }];
  const arbreTest = arbre({ images, fichiers: {} });
  const sansRequire = verifier(arbreTest);
  assert.equal(sansRequire.code, 0, sansRequire.sortie);
  const vmB = verifier(arbreTest, '--require-images=b');
  assert.equal(vmB.code, 1, vmB.sortie);
  assert.match(vmB.sortie, /1 exigée\(s\) absente\(s\)/);
  const vmA = verifier(arbreTest, '--require-images=a');
  assert.equal(vmA.code, 0, vmA.sortie);
  rmSync(arbreTest.racine, { recursive: true, force: true });
});

test('Run M baseline surch legacy archive passes without manifest_digest while unrelated legacy image fails', () => {
  const contenu = 'tar factice baseline';
  const baseImg = {
    ref: 'ghcr.io/rhanka/surch:sha-6f21b85@sha256:b5aacb78363de4e66c949b3e6f1591d7b91b16e9751134f16f3f5715b5bb14d9',
    tag: 'campaign-v1/surch:sha-6f21b85',
    roles: ['j'],
    file: 'images/baseline.tar',
    sha256: sha256(contenu),
    archive: {
      layout: 'historique',
      platform: { os: 'linux', architecture: 'amd64' },
      config_digest: `sha256:${'b'.repeat(64)}`,
      manifest_digest: null,
      diff_ids: [`sha256:${'d'.repeat(64)}`],
    },
  };
  const arbreTest = arbre({ images: [baseImg], fichiers: { 'images/baseline.tar': contenu } });
  const m = {
    campaign: 'campaign-v1',
    surch: { tag: 'campaign-v1/surch:sha-30c85e8' },
    runJ: { draft: false, missing: [] },
    runM: { baselineTag: 'campaign-v1/surch:sha-6f21b85' },
    files: [{ path: 'images/baseline.tar', bytes: Buffer.byteLength(contenu), sha256: sha256(contenu) }],
    images: [baseImg],
  };
  writeFileSync(arbreTest.manifeste, `${JSON.stringify(m, null, 2)}\n`);
  const okRes = verifier(arbreTest, '--require-images=j');
  assert.equal(okRes.code, 0, okRes.sortie);

  m.runM.baselineTag = 'campaign-v1/surch:other';
  writeFileSync(arbreTest.manifeste, `${JSON.stringify(m, null, 2)}\n`);
  const badRes = verifier(arbreTest, '--require-images=j');
  assert.equal(badRes.code, 1, badRes.sortie);
  assert.match(badRes.sortie, /manifest_digest/);
  rmSync(arbreTest.racine, { recursive: true, force: true });
});
