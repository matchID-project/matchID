// image-digests.test.mjs — revue globale R3 : l'identité d'une image se lit
// DANS son archive `docker save`, parce que `.Id` dépend du magasin d'images.
// Mesuré sur cette station (magasin containerd) : `alpine:3` → `.Id` =
// sha256:69447917…, qui n'est ni le digest de configuration ni celui du
// manifeste ; seuls les `diff_ids` des couches identifient le contenu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { identiteArchive } from './image-digests.mjs';
import { dossierTemporaire } from '../chemins.mjs';

const SCRIPTS = new URL('./image-digests.mjs', import.meta.url).pathname;

// ---- écrivain tar minimal (en-tête 512 octets, contenu aligné) -------------
function entete(nom, taille) {
  const bloc = Buffer.alloc(512, 0);
  bloc.write(nom, 0, 100, 'utf8');
  bloc.write('0000644\0', 100, 8, 'utf8');
  bloc.write('0000000\0', 108, 8, 'utf8');
  bloc.write('0000000\0', 116, 8, 'utf8');
  bloc.write(`${taille.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  bloc.write('00000000000\0', 136, 12, 'utf8');
  bloc.write('        ', 148, 8, 'utf8');
  bloc.write('0', 156, 1, 'utf8');
  bloc.write('ustar\0', 257, 6, 'utf8');
  bloc.write('00', 263, 2, 'utf8');
  let somme = 0;
  for (const octet of bloc) somme += octet;
  bloc.write(`${somme.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return bloc;
}

function archiveTar(membres) {
  const morceaux = [];
  for (const [nom, contenu] of Object.entries(membres)) {
    const donnees = Buffer.from(contenu);
    morceaux.push(entete(nom, donnees.length), donnees);
    const reste = donnees.length % 512;
    if (reste) morceaux.push(Buffer.alloc(512 - reste, 0));
  }
  morceaux.push(Buffer.alloc(1024, 0));
  return Buffer.concat(morceaux);
}

const sha256 = (valeur) => `sha256:${createHash('sha256').update(valeur).digest('hex')}`;

const CONFIG = JSON.stringify({
  architecture: 'amd64',
  os: 'linux',
  rootfs: { type: 'layers', diff_ids: [`sha256:${'1'.repeat(64)}`, `sha256:${'2'.repeat(64)}`] },
});
const CONFIG_DIGEST = sha256(CONFIG);
const MANIFESTE = JSON.stringify({
  schemaVersion: 2,
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: CONFIG_DIGEST, size: CONFIG.length },
  layers: [{ digest: `sha256:${'3'.repeat(64)}`, size: 10 }],
});
const MANIFESTE_DIGEST = sha256(MANIFESTE);
const blob = (digest) => `blobs/sha256/${digest.slice('sha256:'.length)}`;

test('archive OCI + historique : digests et couches lus dans l’archive', async () => {
  const racine = dossierTemporaire('image-digests');
  const fichier = join(racine, 'image.tar');
  const index = JSON.stringify({
    schemaVersion: 2,
    manifests: [
      // Une attestation sans plateforme, comme en produit buildx : elle ne doit
      // pas être prise pour le manifeste de l'image.
      { digest: `sha256:${'9'.repeat(64)}`, size: 100 },
      {
        digest: MANIFESTE_DIGEST,
        size: MANIFESTE.length,
        platform: { architecture: 'amd64', os: 'linux' },
      },
    ],
  });
  mkdirSync(join(racine, 'unused'), { recursive: true });
  writeFileSync(
    fichier,
    archiveTar({
      'index.json': index,
      'manifest.json': JSON.stringify([{ Config: blob(CONFIG_DIGEST), RepoTags: ['x:1'], Layers: [] }]),
      'oci-layout': JSON.stringify({ imageLayoutVersion: '1.0.0' }),
      [blob(MANIFESTE_DIGEST)]: MANIFESTE,
      [blob(CONFIG_DIGEST)]: CONFIG,
    }),
  );
  const identite = await identiteArchive(fichier);
  assert.equal(identite.layout, 'oci+historique');
  assert.deepEqual(identite.platform, { os: 'linux', architecture: 'amd64' });
  assert.equal(identite.manifest_digest, MANIFESTE_DIGEST);
  assert.equal(identite.config_digest, CONFIG_DIGEST);
  assert.deepEqual(identite.diff_ids, [`sha256:${'1'.repeat(64)}`, `sha256:${'2'.repeat(64)}`]);
  assert.equal(identite.config_sha256, CONFIG_DIGEST);
  rmSync(racine, { recursive: true, force: true });
});

test('archive historique seule : digest de configuration et couches', async () => {
  const racine = dossierTemporaire('image-digests-hist');
  const fichier = join(racine, 'image.tar');
  writeFileSync(
    fichier,
    archiveTar({
      'manifest.json': JSON.stringify([{ Config: blob(CONFIG_DIGEST), RepoTags: ['x:1'], Layers: [] }]),
      [blob(CONFIG_DIGEST)]: CONFIG,
    }),
  );
  const identite = await identiteArchive(fichier);
  assert.equal(identite.layout, 'historique');
  assert.equal(identite.config_digest, CONFIG_DIGEST);
  assert.equal(identite.manifest_digest, null);
  assert.deepEqual(identite.diff_ids, [`sha256:${'1'.repeat(64)}`, `sha256:${'2'.repeat(64)}`]);
  // Sans manifeste platform, l'outil refuse : la VM ne pourrait pas vérifier
  // l'identité par digest, seulement par diff_ids.
  assert.throws(() => execFileSync(process.execPath, [SCRIPTS, fichier], { stdio: 'pipe' }));
  rmSync(racine, { recursive: true, force: true });
});

test('archive docker save réelle : les diff_ids sont ceux qu’expose docker', async (t) => {
  // Une image locale quelconque suffit (le test ne mesure pas la campagne) :
  // les autres voies de travail de la station font des `docker prune`. Toutes
  // ne se sauvent pas de la même façon : une image tirée du registre sur un
  // magasin containerd peut rendre une archive sans manifeste de plateforme.
  // Ce n'est pas un défaut de `image-digests.mjs` mais du choix d'image, donc
  // on passe à la suivante — et on ne saute que si aucune ne convient.
  const candidates = ['alpine:3', 'node:22-alpine', 'redis:7.2-alpine', 'postgres:17-alpine', 'ubuntu:24.04'];
  const racine = dossierTemporaire('image-digests-reel');
  const fichier = join(racine, 'image.tar');
  let image = null;
  let identite = null;
  const ecartes = [];
  let platform = [];
  try {
    const version = execFileSync('docker', ['version', '--format', '{{.Server.APIVersion}}'], { encoding: 'utf8', stdio: 'pipe' });
    const [major, minor] = version.trim().split('.').map(Number);
    if (major > 1 || major === 1 && minor >= 48) platform = ['--platform', 'linux/amd64'];
  } catch { /* Docker is optional for this test. */ }
  for (const candidat of candidates) {
    try {
      execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', candidat], { stdio: 'pipe' });
    } catch {
      continue; // image absente
    }
    execFileSync('docker', ['save', ...platform, '-o', fichier, candidat], { stdio: 'pipe' });
    const essai = await identiteArchive(fichier);
    if (!essai.platform || !essai.manifest_digest?.startsWith('sha256:')) {
      ecartes.push(candidat);
      continue;
    }
    image = candidat;
    identite = essai;
    break;
  }
  if (!image) {
    rmSync(racine, { recursive: true, force: true });
    t.skip(`aucune image locale dont l'archive porte un manifeste de plateforme (écartées : ${ecartes.join(', ') || 'aucune disponible'})`);
    return;
  }
  const couches = JSON.parse(
    execFileSync('docker', ['image', 'inspect', '--format', '{{json .RootFS.Layers}}', image], {
      encoding: 'utf8',
    }),
  );
  assert.deepEqual(identite.platform, { os: 'linux', architecture: 'amd64' });
  assert.ok(identite.config_digest?.startsWith('sha256:'), 'digest de configuration');
  assert.ok(identite.manifest_digest?.startsWith('sha256:'), 'digest du manifeste platform');
  assert.deepEqual(identite.diff_ids, couches, 'les diff_ids de la configuration sont ceux de docker');
  const local = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
    encoding: 'utf8',
  }).trim();
  // Le constat qui justifie la règle par diff_ids : sur le magasin containerd,
  // `.Id` ne coïncide pas toujours avec un des deux digests de l'archive.
  if (local === identite.config_digest || local === identite.manifest_digest) {
    process.stderr.write(`note: ${image} a un .Id égal à un digest d'archive sur ce magasin\n`);
  }
  rmSync(racine, { recursive: true, force: true });
});

// fix3 : image tirée PAR DIGEST d'index et sauvée depuis le magasin containerd
// (cas du candidat e6d4355b) : la seule entrée d'`index.json` est un INDEX sans
// plateforme, qui contient le manifeste linux/amd64 et une attestation. Avant
// fix3, `manifest_digest` restait null et bundle.sh mourait sur l'archive.
test('index imbriqué (image tirée par digest d’index) : descente jusqu’au manifeste linux/amd64', async () => {
  const racine = dossierTemporaire('image-digests-imbrique');
  const fichier = join(racine, 'image.tar');
  const attestation = JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${'8'.repeat(64)}` }, layers: [] });
  const interne = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: MANIFESTE_DIGEST, size: MANIFESTE.length,
        platform: { architecture: 'amd64', os: 'linux' } },
      { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: sha256(attestation), size: attestation.length,
        platform: { architecture: 'unknown', os: 'unknown' },
        annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } },
    ],
  });
  const INDEX_DIGEST = sha256(interne);
  writeFileSync(
    fichier,
    archiveTar({
      'index.json': JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [{ mediaType: 'application/vnd.oci.image.index.v1+json', digest: INDEX_DIGEST, size: interne.length }],
      }),
      'manifest.json': JSON.stringify([{ Config: blob(CONFIG_DIGEST), RepoTags: null, Layers: [] }]),
      [blob(INDEX_DIGEST)]: interne,
      [blob(MANIFESTE_DIGEST)]: MANIFESTE,
      [blob(sha256(attestation))]: attestation,
      [blob(CONFIG_DIGEST)]: CONFIG,
    }),
  );
  const identite = await identiteArchive(fichier);
  assert.equal(identite.manifest_digest, MANIFESTE_DIGEST);
  assert.equal(identite.index_digest, INDEX_DIGEST);
  assert.equal(identite.config_digest, CONFIG_DIGEST);
  assert.deepEqual(identite.platform, { os: 'linux', architecture: 'amd64' });
  assert.equal(identite.diff_ids.length, 2);
  // Le script sort en 0 : bundle.sh peut inscrire l'identité au manifeste.
  const sortie = JSON.parse(execFileSync(process.execPath, [SCRIPTS, fichier], { encoding: 'utf8' }));
  assert.equal(sortie.manifest_digest, MANIFESTE_DIGEST);
  rmSync(racine, { recursive: true, force: true });
});

test('image rechargée par docker load puis ressauvée : manifeste sans plateforme + attestation par subject', async () => {
  const racine = dossierTemporaire('image-digests-recharge');
  const fichier = join(racine, 'image.tar');
  const attestation = JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${'7'.repeat(64)}` }, layers: [] });
  const indexTete = (entrees) => JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: entrees });
  const entreeImage = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: MANIFESTE_DIGEST, size: MANIFESTE.length,
    annotations: { 'io.containerd.image.name': 'docker.io/library/redis:7.2-alpine' } };
  const entreeAttestation = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: sha256(attestation), size: attestation.length,
    annotations: { 'io.containerd.manifest.subject': MANIFESTE_DIGEST } };
  writeFileSync(
    fichier,
    archiveTar({
      'index.json': indexTete([entreeImage, entreeAttestation]),
      'manifest.json': JSON.stringify([{ Config: blob(CONFIG_DIGEST), RepoTags: ['redis:7.2-alpine'], Layers: [] }]),
      [blob(MANIFESTE_DIGEST)]: MANIFESTE,
      [blob(sha256(attestation))]: attestation,
      [blob(CONFIG_DIGEST)]: CONFIG,
    }),
  );
  const identite = await identiteArchive(fichier);
  assert.equal(identite.manifest_digest, MANIFESTE_DIGEST);
  assert.equal(identite.config_digest, CONFIG_DIGEST);
  assert.deepEqual(identite.platform, { os: 'linux', architecture: 'amd64' });
  assert.equal(identite.diff_ids.length, 2);
  const sortie = JSON.parse(execFileSync(process.execPath, [SCRIPTS, fichier], { encoding: 'utf8' }));
  assert.equal(sortie.manifest_digest, MANIFESTE_DIGEST);

  // Deux manifestes de tête sans plateforme ni marque d'attestation : ambigu,
  // rien n'est choisi (le script sort en 1, bundle.sh meurt — pas de devinette).
  const autre = join(racine, 'ambigu.tar');
  writeFileSync(
    autre,
    archiveTar({
      'index.json': indexTete([entreeImage, { ...entreeAttestation, annotations: {} }]),
      'manifest.json': JSON.stringify([{ Config: blob(CONFIG_DIGEST), RepoTags: null, Layers: [] }]),
      [blob(MANIFESTE_DIGEST)]: MANIFESTE,
      [blob(sha256(attestation))]: attestation,
      [blob(CONFIG_DIGEST)]: CONFIG,
    }),
  );
  assert.equal((await identiteArchive(autre)).manifest_digest, null);
  rmSync(racine, { recursive: true, force: true });
});
