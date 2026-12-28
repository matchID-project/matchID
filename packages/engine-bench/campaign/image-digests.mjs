#!/usr/bin/env node
// image-digests.mjs — identité d'une image lue DANS son archive `docker save`.
// Référence : revue globale R3 (identité des images sur la VM).
//
//   node image-digests.mjs <archive.tar> [--json <fichier>] [--allow-legacy]
//
// Pourquoi lire l'archive et pas `docker image inspect` : l'identifiant rendu
// par le magasin d'images dépend du magasin. Avec le magasin containerd,
// `.Id` est le digest d'index pour une image tirée par digest, et un digest de
// manifeste recalculé localement pour une image tirée par étiquette (mesuré :
// `alpine:3` → `sha256:69447917…`, qui n'est ni le digest de configuration ni
// celui du manifeste). L'archive, elle, porte les mêmes octets partout :
//   - `index.json` (mise en page OCI, magasin containerd) : le digest du
//     manifeste platform et son architecture ;
//   - `manifest.json` (mise en page historique) : le digest de configuration ;
//   - le blob de configuration : `rootfs.diff_ids`, la liste des couches
//     dépaquetées, qui identifie le contenu indépendamment du magasin.
//
// Sortie JSON : layout, platform, config_digest, manifest_digest, diff_ids,
// bytes. C'est ce que bundle.sh inscrit au manifeste et ce que bootstrap.sh
// compare après `docker load` (règle « digest » ou, à défaut, « diff_ids »).
//
// Aucune dépendance : lecture de l'en-tête tar 512 octets, saut des données.
import { createHash } from 'node:crypto';
import { open, writeFile } from 'node:fs/promises';

const BLOCK = 512;

function champ(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function tailleOctets(buf) {
  // Champ taille : octal sur 12 octets, ou base-256 (bit de poids fort) pour
  // les fichiers de plus de 8 Gio.
  if (buf[124] & 0x80) {
    let valeur = 0n;
    for (let i = 125; i < 136; i += 1) valeur = (valeur << 8n) | BigInt(buf[i]);
    return Number(valeur);
  }
  const texte = champ(buf, 124, 12).trim();
  return texte ? parseInt(texte, 8) : 0;
}

function nomDuMembre(buf) {
  const nom = champ(buf, 0, 100);
  const prefixe = champ(buf, 345, 155);
  return prefixe ? `${prefixe}/${nom}` : nom;
}

/**
 * Lit les membres demandés d'une archive tar, en flux : jamais l'archive
 * entière en mémoire (les images de la campagne font plus d'un gigaoctet).
 * @param {string} chemin
 * @param {(nom: string) => boolean} interessant
 * @returns {Promise<Map<string, Buffer>>}
 */
export async function lireMembres(chemin, interessant) {
  const fh = await open(chemin, 'r');
  const trouves = new Map();
  try {
    const entete = Buffer.alloc(BLOCK);
    let position = 0;
    for (;;) {
      const { bytesRead } = await fh.read(entete, 0, BLOCK, position);
      if (bytesRead < BLOCK) break;
      if (entete.every((octet) => octet === 0)) break; // bloc de fin
      const nom = nomDuMembre(entete);
      const typeflag = String.fromCharCode(entete[156] || 0x30);
      const taille = tailleOctets(entete);
      position += BLOCK;
      if (interessant(nom) && (typeflag === '0' || typeflag === '\0')) {
        const contenu = Buffer.alloc(taille);
        await fh.read(contenu, 0, taille, position);
        trouves.set(nom, contenu);
      }
      position += Math.ceil(taille / BLOCK) * BLOCK;
    }
  } finally {
    await fh.close();
  }
  return trouves;
}

function json(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

const sha256 = (buf) => `sha256:${createHash('sha256').update(buf).digest('hex')}`;

/**
 * Titre, digests et couches d'une archive `docker save`.
 * @param {string} chemin
 */
export async function identiteArchive(chemin) {
  // 1. les deux index, lus en une passe
  const index = await lireMembres(chemin, (nom) => nom === 'index.json' || nom === 'manifest.json');
  const indexOci = index.has('index.json') ? json(index.get('index.json')) : null;
  const manifesteHistorique = index.has('manifest.json') ? json(index.get('manifest.json')) : null;

  // 2. le manifeste platform et le blob de configuration
  //
  // fix3 : une image tirée PAR DIGEST d'index (cas du candidat
  // `ghcr.io/rhanka/surch@sha256:e6d4355b…`, index multi-manifestes avec une
  // attestation) sauvée depuis le magasin containerd donne un `index.json` dont
  // la seule entrée est elle-même un INDEX (`…image.index.v1+json`, sans
  // `platform`). La lecture à un seul niveau ne trouvait aucun manifeste
  // linux/amd64 : `manifest_digest` null, image-digests sortait en 1 et
  // `bundle.sh` mourait sur « identité illisible ». On descend donc les index
  // imbriqués (profondeur bornée) ; le digest de l'index de tête, celui qu'on
  // épingle, est gardé dans `index_digest`.
  const nomBlob = (digest) => `blobs/sha256/${String(digest).replace(/^sha256:/, '')}`;
  const estIndex = (entree) => /image\.index\.v1\+json|manifest\.list\.v2\+json/.test(entree?.mediaType ?? '');
  let manifestDigest = null;
  let manifestePlatform = null;
  let indexDigest = null;
  let niveau = indexOci?.manifests ?? [];
  for (let profondeur = 0; profondeur < 4 && niveau.length > 0 && !manifestDigest; profondeur += 1) {
    const sousIndex = [];
    for (const entree of niveau) {
      const plateforme = entree.platform ?? {};
      if (!estIndex(entree) && plateforme.os === 'linux' && plateforme.architecture === 'amd64') {
        manifestDigest = entree.digest ?? null;
        manifestePlatform = entree;
        break;
      }
      if (estIndex(entree) && entree.digest) sousIndex.push(entree.digest);
    }
    if (manifestDigest || sousIndex.length === 0) break;
    if (profondeur === 0 && sousIndex.length === 1) indexDigest = sousIndex[0];
    const lus = await lireMembres(chemin, (nom) => sousIndex.some((digest) => nom === nomBlob(digest)));
    niveau = sousIndex.flatMap((digest) => json(lus.get(nomBlob(digest)) ?? Buffer.from('null'))?.manifests ?? []);
  }
  // exec-rehearsal : une image CHARGÉE par `docker load` d'une archive OCI
  // (magasin containerd), puis ressauvée, donne un `index.json` dont les
  // entrées n'ont PAS de champ `platform` : le manifeste de l'image, plus un
  // manifeste d'attestation rattaché par l'annotation
  // `io.containerd.manifest.subject`. Constaté en répétition après la
  // recharge des images depuis le bundle (redis:7.2-alpine, a2c8f9d7…) :
  // `manifest_digest` null et bundle.sh mourait sur « identité illisible ».
  // Repli : s'il reste exactement UN manifeste de tête sans plateforme et sans
  // marque d'attestation, on le lit et on exige que sa config soit linux/amd64.
  if (!manifestDigest) {
    const attestation = (entree) => {
      const notes = entree?.annotations ?? {};
      return Boolean(notes['io.containerd.manifest.subject'] || notes['vnd.docker.reference.type']);
    };
    const candidats = (indexOci?.manifests ?? []).filter((entree) => !estIndex(entree) && !entree.platform && !attestation(entree) && entree.digest);
    if (candidats.length === 1) {
      const lusManifeste = await lireMembres(chemin, (nom) => nom === nomBlob(candidats[0].digest));
      const manifeste = json(lusManifeste.get(nomBlob(candidats[0].digest)) ?? Buffer.from('null'));
      const digestConfig = manifeste?.config?.digest;
      if (digestConfig) {
        const lusConfig = await lireMembres(chemin, (nom) => nom === nomBlob(digestConfig));
        const configCandidat = json(lusConfig.get(nomBlob(digestConfig)) ?? Buffer.from('null'));
        if (configCandidat?.os === 'linux' && configCandidat?.architecture === 'amd64') {
          manifestDigest = candidats[0].digest;
          manifestePlatform = { ...candidats[0], platform: { os: 'linux', architecture: 'amd64' } };
        }
      }
    }
  }
  const aLire = new Set();
  if (manifestDigest) aLire.add(nomBlob(manifestDigest));
  const configHistorique = manifesteHistorique?.[0]?.Config ?? null;
  if (configHistorique) aLire.add(configHistorique.startsWith('blobs/') ? configHistorique : nomBlob(configHistorique.replace(/\.json$/, '')));
  const blobs = await lireMembres(chemin, (nom) => aLire.has(nom));

  // 3. digest de configuration : du manifeste platform, sinon de l'historique
  let configDigest = null;
  const manifesteBlob = manifestDigest ? json(blobs.get(nomBlob(manifestDigest))) : null;
  if (manifesteBlob?.config?.digest) configDigest = manifesteBlob.config.digest;
  if (!configDigest && configHistorique) {
    const nom = configHistorique.startsWith('blobs/') ? configHistorique : nomBlob(configHistorique.replace(/\.json$/, ''));
    configDigest = nom.startsWith('blobs/sha256/') ? `sha256:${nom.slice('blobs/sha256/'.length)}` : null;
  }
  const config = configDigest ? json(blobs.get(nomBlob(configDigest))) : null;

  return {
    path: chemin,
    layout: indexOci ? (manifesteHistorique ? 'oci+historique' : 'oci') : 'historique',
    platform: {
      os: manifestePlatform?.platform?.os ?? config?.os ?? null,
      architecture: manifestePlatform?.platform?.architecture ?? config?.architecture ?? null,
    },
    manifest_digest: manifestDigest,
    index_digest: indexDigest,
    config_digest: configDigest,
    diff_ids: config?.rootfs?.diff_ids ?? [],
    config_sha256: configDigest && blobs.has(nomBlob(configDigest)) ? sha256(blobs.get(nomBlob(configDigest))) : null,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const chemin = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--json');
  if (!chemin) {
    process.stderr.write('usage : node image-digests.mjs <archive.tar> [--json <fichier>]\n');
    process.exit(2);
  }
  const identite = await identiteArchive(chemin);
  const sortie = `${JSON.stringify(identite, null, 2)}\n`;
  const i = args.indexOf('--json');
  if (i >= 0 && args[i + 1]) await writeFile(args[i + 1], sortie, 'utf8');
  process.stdout.write(sortie);
  const manquants = [];
  if (!identite.config_digest) manquants.push('config_digest');
  if (!identite.manifest_digest && !(args.includes('--allow-legacy') && identite.layout === 'historique')) {
    manquants.push('manifest_digest');
  }
  if (!identite.diff_ids.length) manquants.push('diff_ids');
  if (manquants.length) {
    process.stderr.write(`image-digests: champs introuvables dans ${chemin} : ${manquants.join(', ')}\n`);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((erreur) => {
    process.stderr.write(`image-digests: ${erreur.stack || erreur}\n`);
    process.exit(1);
  });
}
