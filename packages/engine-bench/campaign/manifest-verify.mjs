#!/usr/bin/env node
// manifest-verify.mjs — vérifie un arbre de bundle contre son manifeste.
// Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B2) et §4 (G0 :
// « digests et corpus SHA-256 = manifest »).
//
//   node manifest-verify.mjs <dossier> <manifest.json> [options]
//
//   <dossier>          racine du bundle (`bundle/` avec `inputs/` dedans, ou
//                      directement l'arbre `inputs/` déposé sur la VM)
//   --no-corpus        ne vérifie pas l'entrée `corpus` (2,09 Go, absent de la
//                      workstation mais présent sur la VM)
//   --quiet            n'affiche que le bilan
//   --json <fichier>   écrit le bilan en JSON à côté de la sortie lisible
//   --require-images=a,b  rôles dont les images sont exigées : une image
//                      absente pour un de ces rôles est un écart (revue R3 ;
//                      VM A n'embarque pas l'image du backend, VM B si)
//
// Ce que le manifeste doit contenir (écrit par bundle.sh) :
//   files[]  : { path (relatif à la racine des entrées), bytes, sha256 }
//   corpus   : { path, bytes, sha256, docs }      (facultatif mais vérifié)
//   images[] : { ref, tag, roles, file, sha256, bytes, archive:{ config_digest,
//              manifest_digest, diff_ids } }   — l'identité d'archive est
//              exigée : sans elle, la VM ne peut pas vérifier ce qu'elle
//              exécute (magasin classique ou containerd).
// Un écart n'importe où fait sortir en 1 : le banc ne démarre pas sur des
// entrées dont une seule empreinte diffère. Le dernier mot du bilan est
// « N mismatch » pour que la recette du plan soit lisible telle quelle.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
// Options qui prennent une valeur : leur valeur n'est pas un argument positionnel.
const OPTIONS_A_VALEUR = new Set(['--json']);
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (OPTIONS_A_VALEUR.has(arg)) {
    i += 1;
    continue;
  }
  if (arg.startsWith('--')) continue;
  positional.push(arg);
}
const flags = new Set(args.filter((a) => a.startsWith('--')));
const jsonOut = (() => {
  const i = args.indexOf('--json');
  return i >= 0 ? args[i + 1] : null;
})();
// Rôles dont les images sont EXIGÉES (revue R3) : `--require-images=a` sur la
// VM A, `--require-images=a,b` sur la station de travail. Une image absente
// pour un rôle demandé fait sortir en 1 ; une image absente hors rôle demandé
// est signalée sans échouer (VM A n'embarque pas le backend).
const requireImages = (() => {
  const prefixe = '--require-images=';
  const arg = args.find((a) => a.startsWith(prefixe));
  if (!arg) return [];
  return arg.slice(prefixe.length).split(',').filter(Boolean);
})();

if (positional.length !== 2) {
  process.stderr.write('usage : node manifest-verify.mjs <dossier> <manifest.json> [--no-corpus] [--quiet] [--json <fichier>] [--require-images=a,b]\n');
  process.exit(2);
}

const [dirArg, manifestArg] = positional;
const quiet = flags.has('--quiet');

async function sha256(path) {
  const hash = createHash('sha256');
  await new Promise((res, rej) => {
    const stream = createReadStream(path);
    stream.on('error', rej);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', res);
  });
  return hash.digest('hex');
}

function human(bytes) {
  const units = ['o', 'Kio', 'Mio', 'Gio', 'Tio'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

// La racine des entrées est `<dossier>` ou `<dossier>/inputs` : sur la VM, s5cmd
// dépose `inputs/*` directement dans /srv/bench/in, alors que le bundle de la
// workstation garde le sous-dossier.
async function inputsRoot(dir) {
  try {
    const info = await stat(join(dir, 'inputs'));
    if (info.isDirectory()) return join(dir, 'inputs');
  } catch {
    // pas de sous-dossier : l'arbre est déjà la racine des entrées
  }
  return dir;
}

const manifestPath = resolve(manifestArg);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const strictTree = flags.has('--strict-tree');
const root = strictTree ? resolve(dirArg) : await inputsRoot(resolve(dirArg));

const entries = (manifest.files || []).map((f) => ({ ...f, required: true, kind: 'file' }));
if (manifest.corpus && !flags.has('--no-corpus')) {
  entries.push({ ...manifest.corpus, required: true, kind: 'corpus' });
}

const mismatches = [];
let checked = 0;
let bytes = 0;

if (strictTree) {
  const allowed = new Set(['manifest.json', ...entries.map(({ path }) => path)]);
  async function inspectTree(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await inspectTree(join(dir, entry.name), relative + '/');
      else if (!entry.isFile() || !allowed.has(relative)) {
        mismatches.push({ path: relative, reason: 'unlisted or non-regular input' });
      }
    }
  }
  if (!(await lstat(root)).isDirectory() || (await lstat(manifestPath)).isSymbolicLink()) throw new Error('Invalid input root or manifest');
  await inspectTree(root, '');
}

// Charge utile d'outillage : elle vit à la racine du bundle côté workstation,
// et à la racine des entrées sur la VM (k8s livre `toolchain.tar.zst` à côté de
// bootstrap.sh). Absente (répétition avec --skip-toolchain), elle est signalée
// sans faire échouer : seules les empreintes présentes se vérifient.
if (manifest.payload && manifest.payload.sha256) {
  const candidats = [resolve(dirArg, 'toolchain.tar.zst'), join(root, 'toolchain.tar.zst')];
  let vu = null;
  for (const candidat of candidats) {
    try {
      const info = await stat(candidat);
      if (info.isFile()) {
        vu = candidat;
        break;
      }
    } catch {
      // candidat suivant
    }
  }
  if (!vu) {
    if (!quiet) process.stdout.write('ignoré    payload toolchain.tar.zst (absent de cet arbre)\n');
    manifest.payload.skipped = true;
  } else {
    entries.push({ path: vu, bytes: manifest.payload.bytes, sha256: manifest.payload.sha256, kind: 'payload', absolute: true });
  }
}

for (const entry of entries) {
  const path = entry.absolute ? entry.path : join(root, entry.path);
  checked += 1;
  let info;
  try {
    info = await (strictTree ? lstat(path) : stat(path));
  } catch {
    mismatches.push({ path: entry.path, reason: 'absent' });
    if (!quiet) process.stdout.write(`absent    ${entry.path}\n`);
    continue;
  }
  if (!info.isFile()) {
    mismatches.push({ path: entry.path, reason: 'pas un fichier' });
    if (!quiet) process.stdout.write(`type      ${entry.path} (pas un fichier)\n`);
    continue;
  }
  if (typeof entry.bytes === 'number' && info.size !== entry.bytes) {
    mismatches.push({ path: entry.path, reason: `taille ${info.size} != ${entry.bytes}` });
    if (!quiet) process.stdout.write(`taille    ${entry.path} : ${info.size} != ${entry.bytes}\n`);
  }
  const digest = await sha256(path);
  bytes += info.size;
  if (entry.sha256 && digest !== entry.sha256) {
    mismatches.push({ path: entry.path, reason: `sha256 ${digest} != ${entry.sha256}` });
    if (!quiet) process.stdout.write(`sha256    ${entry.path} : ${digest} != ${entry.sha256}\n`);
    continue;
  }
  if (!quiet) process.stdout.write(`ok        ${entry.path}\n`);
}

// ---- images : identité inscrite dans le manifeste (revue R3) ---------------
// Une entrée d'image sans digest d'archive ne permet pas la vérification
// d'identité sur la VM (magasin classique ou containerd) : c'est un écart, pas
// une métadonnée facultative. Le tarball listé doit être dans files[] avec la
// même empreinte, sinon la preuve d'image ne porte sur rien.
const parChemin = new Map((manifest.files || []).map((f) => [f.path, f]));
const bilanImages = { checked: 0, missingRequired: [], details: [], byRole: {} };
for (const image of manifest.images ?? []) {
  const roles = Array.isArray(image.roles) && image.roles.length ? image.roles : ['a', 'b'];
  for (const role of roles) {
    bilanImages.byRole[role] = (bilanImages.byRole[role] ?? 0) + 1;
  }
  const exigee = requireImages.some((role) => roles.includes(role));
  const etiquette = image.tag || image.ref || '(sans étiquette)';
  if (image.missing) {
    if (exigee) bilanImages.missingRequired.push({ tag: etiquette, roles });
    if (!quiet) {
      process.stdout.write(`absente   image ${etiquette} (${roles.join('/')})${exigee ? ' EXIGÉE' : ''}\n`);
    }
    if (exigee) {
      mismatches.push({ path: `image:${etiquette}`, reason: `image exigée absente du bundle (rôles ${roles.join('/')})` });
    }
    continue;
  }
  bilanImages.checked += 1;
  const archive = image.archive ?? {};
  const legacyRunHSurch = (manifest.runH?.draft === false || manifest.runI?.draft === false || manifest.runJ?.draft === false) &&
    (image.tag === manifest.surch?.tag || (manifest.runJ?.draft === false && ((Boolean(manifest.runM) && (image.tag === manifest.runM.baselineTag || roles.includes('j-dataprep'))) || (Array.isArray(manifest.runJ?.overlay_inputs) && manifest.runJ.overlay_inputs.includes(image.file))))) &&
    archive.layout === 'historique' && archive.platform?.os === 'linux' && archive.platform?.architecture === 'amd64';
  const manques = [];
  if (!image.tag) manques.push('tag');
  if (!image.file) manques.push('file');
  if (!archive.config_digest) manques.push('archive.config_digest');
  if (!archive.manifest_digest && !legacyRunHSurch) manques.push('archive.manifest_digest');
  if (!Array.isArray(archive.diff_ids) || archive.diff_ids.length === 0) manques.push('archive.diff_ids');
  if (manques.length) {
    mismatches.push({ path: `image:${etiquette}`, reason: `identité incomplète : ${manques.join(', ')}` });
    if (!quiet) process.stdout.write(`image     ${etiquette} : identité incomplète (${manques.join(', ')})\n`);
    continue;
  }
  const entree = parChemin.get(image.file);
  if (!entree) {
    mismatches.push({ path: `image:${etiquette}`, reason: `tarball ${image.file} absent de files[]` });
    if (!quiet) process.stdout.write(`image     ${etiquette} : ${image.file} absent de files[]\n`);
    continue;
  }
  if (image.sha256 && entree.sha256 !== image.sha256) {
    mismatches.push({ path: `image:${etiquette}`, reason: `sha256 du tarball diffère de files[]` });
    if (!quiet) process.stdout.write(`image     ${etiquette} : sha256 diffère de files[]\n`);
    continue;
  }
  bilanImages.details.push({
    tag: image.tag,
    roles,
    config_digest: archive.config_digest,
    manifest_digest: archive.manifest_digest,
    diff_ids: archive.diff_ids.length,
  });
  if (!quiet) {
    process.stdout.write(`image ok  ${etiquette} (${roles.join('/')}, ${archive.diff_ids.length} couche(s))\n`);
  }
}

const bilan = {
  root,
  manifest: manifestPath,
  checked,
  mismatches: mismatches.length,
  details: mismatches,
  bytes,
  images: bilanImages,
  checkedAt: new Date().toISOString(),
};
if (jsonOut) await writeFile(jsonOut, `${JSON.stringify(bilan, null, 2)}\n`, 'utf8');

process.stdout.write(
  `images: ${bilanImages.checked} vérifiée(s), ${bilanImages.missingRequired.length} exigée(s) absente(s)` +
    `${requireImages.length ? ` (rôles ${requireImages.join('/')})` : ''}\n`,
);
process.stdout.write(
  `bilan: ${checked} entrées vérifiées dans ${root}, ${human(bytes)}, ${mismatches.length} mismatch\n`,
);
process.exit(mismatches.length === 0 ? 0 : 1);
