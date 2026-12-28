#!/usr/bin/env node
// Verdict des portes de la campagne (tâche B11 du plan `global-campaign-v1.md`).
//
//   node campaign/verdict.mjs --results tmp/studies/es-to-rust/campaign-v1/results \
//     [--criteres campaign/criteres.json] [--out <répertoire>]
//
// Lit les arbres de résultats des trois exécutions — `results/a/` (VM A),
// `results/b/` (VM B) et `results/l3/` (pleine échelle locale) — et calcule G0,
// C1–C4, P1–P3 et I1–I5 contre `criteres.json` (§0 du plan). Écrit
// `verdict.json` et `decision.md` (§9 du plan, en anglais comme demandé).
//
// Contrat d'arbre, par exécution (`results/<vm>/`) ; tout fichier absent rend la
// porte OPEN, jamais PASS (règle §0 : « une preuve manquante laisse une porte
// ouverte ») :
//
//   memoire.json                  agrégat du sampler (memoire.mjs, bench.memoire.v1)
//   counts.json                   {checks:[{engine, when|leg, index?, count, expected}]} — _count avant/après charge
//                                 (un relevé sans compte ou sans attendu numérique : OPEN)
//   manifest-check.json           sortie de manifest-verify --json {ok?, mismatches, details} (bootstrap)
//   surch-image.json              image mesurée = candidat gelé, bascules absentes (G0 image_frozen, F8),
//                                 env validé complet dans chaque conteneur surch (G0 surch_env_complete, F10b)
//   phases.ndjson, dmesg-oom.txt  fenêtres de phase et kills horodatés (C1 : étouffement rapporté, F2)
//   fair-ab/<engine>.json         ingestion SÉRIE de VM A (vm-surch-ci.sh / fair-ab.sh)
//   bulk-<engine>.json            ingestion concurrente 30 × 500 (bulk.mjs, bench.bulk.v1)
//   load-<engine>.json            charge de service (deces-backend-load.ts) ; `-restored` pour l'index restauré
//   load-surch-restored.json      charge sur l'index restauré (C4, P3)
//   oracle-*.json                 b1_oracle --strict-hits (17/17)
//   api-full/{parite,stabilite}.json + capture.json   rejeu HTTP, catalogue complet
//   api-restored/compare.json + capture.json          parité sur l'index restauré
//   restore-timing.json           {count, expected, wall_s, first_query_ms, total_s}
//   snapshot-timing.json          {bytes, wall_s} — informatif (I3)
//   squeeze-es.json, squeeze-surch.json   {floor_mib, steps[{cap_mib, status}], stopped_by} — P3 (plancher
//                                 encadré, F3) et informatif (I4) ; l'ancien {paliers[{mib, ok}]} reste lu
//
// Sorties nominaux (T1) : EXIT_GO = 0 (GO), EXIT_NO_GO = 1 (NO-GO, verdict
// non conforme), EXIT_READ_PARSE = 2 (usage, lecture/parse/écriture),
// EXIT_INCONCLUSIVE = 3 (INCONCLUSIVE). Un échec inattendu de lecture ou
// d'écriture sort en 2, jamais en 1 : 1 est réservé au verdict rendu.
// Une porte non mesurée reste OPEN et compte comme telle ; elle n'est jamais
// présentée comme un accord.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { killsDmesg } from './memoire.mjs';
import { delaiClientDepasse } from '../compare.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const MIB = 1024 * 1024;

const PASS = 'PASS';
const FAIL = 'FAIL';
const OPEN = 'OPEN';
const NON_MESURE = 'NON_MESURE';
const SANS_OBJET = 'SANS_OBJET';
// Rapporté, jamais décisif : l'owner du 05/12 ne veut pas qu'un OOM d'ingestion
// — qui tourne sous le cap de service — pèse sur la cible d'indexation.
const RAPPORTE = 'RAPPORTE';

/** Codes de sortie nominaux (T1) — voir l'en-tête. */
export const EXIT_GO = 0;
export const EXIT_NO_GO = 1;
export const EXIT_READ_PARSE = 2;
export const EXIT_INCONCLUSIVE = 3;

/**
 * NDJSON strict (T1) : chaque ligne non vide doit être un objet JSON, sinon
 * erreur localisée `fichier:ligne N`. Le contenu de la ligne n'est jamais
 * repris dans le message.
 */
export function parseNdjsonStrict(texte, fichier) {
  const objets = [];
  String(texte).split('\n').forEach((ligne, index) => {
    if (!ligne.trim()) return;
    let objet;
    try {
      objet = JSON.parse(ligne);
    } catch {
      throw new Error(`${fichier}: ligne ${index + 1} illisible`);
    }
    if (!objet || typeof objet !== 'object' || Array.isArray(objet)) {
      throw new Error(`${fichier}: ligne ${index + 1} illisible (objet attendu)`);
    }
    objets.push(objet);
  });
  return objets;
}

/** Vocabulaire cache fermé (T3) : le mot nu est interdit dans le verdict. */
export function contientColdNu(texte) {
  return /\bcold\b/i.test(String(texte ?? ''));
}

/** Sous-contrôle : `statut` parmi PASS, FAIL, OPEN, NON_MESURE, SANS_OBJET, RAPPORTE. */
const sous = (nom, statut, champs = {}) => ({ nom, statut, ...champs });

const compare = (nom, obtenu, seuil, sens, preuve) => {
  if (obtenu === null || obtenu === undefined || Number.isNaN(obtenu)) {
    return sous(nom, OPEN, { valeur: null, seuil, preuve, raison: `valeur absente (${preuve})` });
  }
  const bon = sens === 'max' ? obtenu <= seuil : obtenu >= seuil;
  return sous(nom, bon ? PASS : FAIL, { valeur: obtenu, seuil, preuve, sens });
};

/**
 * Statut d'une porte : FAIL dès un sous-contrôle en échec, OPEN dès une preuve
 * manquante. Un sous-contrôle RAPPORTE ne bloque pas : il est cité, il ne
 * décide pas.
 */
function combiner(id, libelle, controles) {
  const a = (statut) => controles.some((controle) => controle.statut === statut);
  let statut;
  if (a(FAIL)) statut = FAIL;
  else if (a(OPEN)) statut = OPEN;
  else if (controles.every((controle) => controle.statut === SANS_OBJET || controle.statut === RAPPORTE)) statut = SANS_OBJET;
  else statut = PASS;
  return { id, libelle, statut, controles };
}

function lire(chemin) {
  try {
    return JSON.parse(readFileSync(chemin, 'utf8'));
  } catch {
    return null;
  }
}

/** Texte brut, ou `null` si le fichier est absent : l'absence n'est jamais un PASS. */
function lireTexte(chemin) {
  try {
    return readFileSync(chemin, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Le collecteur de charge écrit les totaux à la racine de `search` et `link`
 * (`surch.bench.deces_backend_load.v1`). Les portes parlent d'un agrégat `all` :
 * on le synthétise ici pour que les deux formes de rapport se lisent pareil.
 */
export function normaliserCharge(rapportCharge) {
  if (!rapportCharge || typeof rapportCharge !== 'object') return rapportCharge;
  for (const bloc of ['search', 'link']) {
    const valeurs = rapportCharge[bloc];
    if (!valeurs || typeof valeurs !== 'object' || valeurs.all) continue;
    valeurs.all = {
      count: valeurs.count ?? null,
      errors: valeurs.errors ?? null,
      p95_ms: valeurs.p95_ms ?? null,
      qps: valeurs.qps ?? null,
      wall_ms: valeurs.wall_ms ?? null,
    };
  }
  return rapportCharge;
}

/**
 * exec-rehearsal (L1) : collect.sh dépaquette l'archive dans
 * `results/<vm>/<run-id>/` (à côté de DONE.json / PARTIAL.json et du tarball),
 * alors que le verdict lisait `results/<vm>/*.json` : sur une vraie collecte,
 * toutes les portes sortaient OPEN « absent ». Le marqueur désigne l'archive
 * (`archive.file`, sinon `runId`) ; si son dossier dépaqueté existe, c'est
 * l'arbre de l'exécution. Sinon (arbre posé à plat, recettes) : le dossier lui-même.
 */
export function resoudreArbre(dossier) {
  if (!existsSync(dossier)) return dossier;
  for (const marqueur of ['DONE.json', 'PARTIAL.json']) {
    const contenu = lire(join(dossier, marqueur));
    if (!contenu) continue;
    const nom = String(contenu.archive?.file ?? '').replace(/\.tar\.zst$/, '') || String(contenu.runId ?? '');
    if (nom && !nom.includes('/') && existsSync(join(dossier, nom)) && statSync(join(dossier, nom)).isDirectory()) {
      return join(dossier, nom);
    }
  }
  return dossier;
}

/** Charge une exécution : rapports racine, sous-arbre `fair-ab/`, sous-arbres `api-*`. */
export function chargerExecution(dossierDonne) {
  const dossier = resoudreArbre(dossierDonne);
  const execution = { dossier, present: existsSync(dossier) && statSync(dossier).isDirectory(), rapports: {}, captures: {} };
  if (!execution.present) return execution;
  for (const nom of readdirSync(dossier).sort()) {
    if (!nom.endsWith('.json')) continue;
    const contenu = lire(join(dossier, nom));
    if (contenu === null) continue;
    execution.rapports[nom] = /^load-.*\.json$/.test(nom) ? normaliserCharge(contenu) : contenu;
  }
  execution.fairAb = {
    es: lire(join(dossier, 'fair-ab', 'es.json')),
    surch: lire(join(dossier, 'fair-ab', 'surch.json')),
  };
  execution.apiFull = {
    parite: lire(join(dossier, 'api-full', 'parite.json')),
    stabilite: lire(join(dossier, 'api-full', 'stabilite.json')),
    resume: lire(join(dossier, 'api-full', 'resume.json')),
  };
  execution.apiRestored = {
    compare: lire(join(dossier, 'api-restored', 'compare.json')),
  };
  for (const [cle, chemin] of Object.entries({
    'api-full-es-1': join(dossier, 'api-full', 'es-1', 'capture.json'),
    'api-full-surch': join(dossier, 'api-full', 'surch', 'capture.json'),
    'api-restored': join(dossier, 'api-restored', 'capture.json'),
  })) {
    const capture = lire(chemin);
    if (capture) execution.captures[cle] = capture;
  }
  return execution;
}

const rapport = (execution, ...noms) => {
  for (const nom of noms) if (execution.rapports[nom]) return execution.rapports[nom];
  return null;
};

/**
 * Cherche `oracle-*.json` (le nom porte l'échelle : `oracle-29M.json`).
 * `oracle-ties.json` (départage des ex aequo) et `oracle-aborted.json` (oracle
 * interrompu, classe T) sont des rapports d'accompagnement, jamais le rapport
 * d'oracle lui-même.
 */
const oracle = (execution) => {
  const nom = Object.keys(execution.rapports)
    .filter((cle) => /^oracle.*\.json$/.test(cle))
    .find((cle) => cle !== 'oracle-ties.json' && cle !== 'oracle-aborted.json');
  return nom ? execution.rapports[nom] : null;
};

/**
 * R16 : empreinte du corpus de charge, telle que G0 la vérifie déjà pour sa
 * présence. Deux jambes qui n'ont pas joué le MÊME fichier ne mesurent pas la
 * même charge : P1, P3 et P4 cessent d'être comparables.
 */
export function empreinteCorpus(execution) {
  const provenance = rapport(execution, 'load-corpus-provenance.json') ?? rapport(execution, 'load-corpus.json');
  const empreinte = provenance?.sha256 ?? provenance?.corpus_sha256 ?? null;
  return typeof empreinte === 'string' && empreinte.length >= 32 ? empreinte : null;
}

/** Conteneur du sampler dont le nom correspond à la clé du fichier de critères. */
export function conteneur(memoire, criteres, cle) {
  if (!memoire || !memoire.conteneurs) return null;
  const noms = criteres.conteneurs[cle] || [cle];
  for (const nom of noms) if (memoire.conteneurs[nom]) return { nom, ...memoire.conteneurs[nom] };
  // Repli : plus long nom configuré d'abord, pour que `surch-restored` ne soit
  // jamais pris pour `surch`.
  for (const candidat of [...noms].sort((a, b) => b.length - a.length)) {
    for (const [nom, entree] of Object.entries(memoire.conteneurs)) {
      if (nom.includes(candidat)) return { nom, ...entree };
    }
  }
  return null;
}

/** `anon_max` de la première phase disponible parmi `phases`. */
export function anonPhase(conteneurSampler, phases) {
  if (!conteneurSampler || !conteneurSampler.phases) return { valeur: null, phase: null };
  for (const phase of phases || []) {
    const entree = conteneurSampler.phases[phase];
    if (entree && typeof entree.anon_max === 'number') return { valeur: entree.anon_max, phase };
  }
  return { valeur: null, phase: null };
}

const statutsDans = (capture) =>
  Array.isArray(capture?.cases) ? capture.cases.map((cas) => cas.status) : [];

/**
 * HTTP 5xx imputables à surch (§0 C3 « surch: … 0 HTTP 5xx ») : comptés sur les
 * captures surch (`api-full/surch`, `api-restored`) ; un cas en 5xx aussi côté
 * ES (`api-full/es-1`, même `id`) est vu des deux côtés et n'est pas imputé
 * (owner 05/12, règle 4). Un 5xx d'ES seul est rapporté, jamais imputé.
 * `null` si aucune capture surch.
 */
export function cinqCentDetail(execution) {
  const cinq = (capture) => (Array.isArray(capture?.cases) ? capture.cases.filter((cas) => typeof cas?.status === 'number' && cas.status >= 500) : []);
  const surch = ['api-full-surch', 'api-restored'].map((cle) => execution.captures[cle]).filter((capture) => statutsDans(capture).length > 0);
  const es = execution.captures['api-full-es-1'];
  const idsEs = new Set(cinq(es).map((cas) => cas.id));
  if (surch.length === 0) return { imputes: null, partages: 0, es: es ? cinq(es).length : null };
  const casSurch = surch.flatMap(cinq);
  const partages = casSurch.filter((cas) => cas.id !== undefined && idsEs.has(cas.id)).length;
  return { imputes: casSurch.length - partages, partages, es: es ? idsEs.size : null };
}

function cinqCent(execution) {
  return cinqCentDetail(execution).imputes;
}

const erreursCharge = (rapportCharge) => {
  const recherche = rapportCharge?.search?.all?.errors ?? null;
  const lien = rapportCharge?.link?.all?.errors ?? null;
  return typeof recherche === 'number' && typeof lien === 'number' ? recherche + lien : null;
};

/** Ingestion surch : `bulk-surch.json` (B, L3) sinon `fair-ab/surch.json` (A). */
function ingestionSurch(execution) {
  const bulk = rapport(execution, 'bulk-surch.json');
  if (bulk && bulk.schema === 'bench.bulk.v1') {
    return {
      source: 'bulk-surch.json',
      docs: bulk.docs ?? null,
      item_errors: bulk.item_errors ?? null,
      hard_failures: bulk.hard_failures ?? null,
      count: bulk.count?.value ?? null,
      expected: bulk.count?.expected ?? null,
      docs_per_s: bulk.docs_per_s ?? null,
      mode: 'concurrent 30 x 500',
    };
  }
  const fairAb = execution.fairAb?.surch;
  if (fairAb) {
    return {
      source: 'fair-ab/surch.json',
      docs: fairAb.indexed ?? null,
      item_errors: fairAb.item_errors ?? null,
      hard_failures: fairAb.bulk_failed ? 1 : 0,
      count: fairAb.count ?? null,
      expected: fairAb.expected ?? null,
      docs_per_s: fairAb.index_doc_s ?? null,
      mode: 'série 10k',
    };
  }
  return null;
}

/**
 * G0 `digests_corpus` — review-fix3 F1 : `manifest-check.json` est la sortie de
 * `manifest-verify.mjs --json` (`{ok?, mismatches:<nombre>, details}`). L'ancien
 * code ne lisait que `mismatch` (singulier) : un `mismatches: 0` tombait en FAIL.
 * Un fichier au schéma `campaign-v1/manifest-check` sans ok ni mismatch(es) est
 * l'ancien relevé d'identité des images écrit par bootstrap.sh (désormais
 * `image-identity.json`) : ce n'est pas un résultat de vérification, donc OPEN,
 * jamais FAIL.
 */
export function controleManifeste(manifest) {
  if (!manifest) return sous('digests_corpus', OPEN, { preuve: 'manifest-check.json absent' });
  const nombre = (valeurBrute) => (typeof valeurBrute === 'number' && Number.isFinite(valeurBrute) ? valeurBrute : null);
  const ecarts = nombre(manifest.mismatches) ?? nombre(manifest.mismatch);
  if (manifest.ok === true && (ecarts === null || ecarts === 0)) {
    return sous('digests_corpus', PASS, { preuve: 'manifest-check.json', valeur: ecarts ?? 0, seuil: 0 });
  }
  if (ecarts === 0 && manifest.ok !== false) {
    return sous('digests_corpus', PASS, { preuve: 'manifest-check.json', valeur: 0, seuil: 0 });
  }
  if ((ecarts !== null && ecarts > 0) || manifest.ok === false) {
    return sous('digests_corpus', FAIL, {
      preuve: 'manifest-check.json',
      valeur: ecarts,
      seuil: 0,
      raison: 'digest ou sha256 différent du manifeste',
      details: Array.isArray(manifest.details) ? manifest.details.slice(0, 10) : undefined,
    });
  }
  return sous('digests_corpus', OPEN, {
    preuve: 'manifest-check.json',
    raison:
      manifest.schema === 'campaign-v1/manifest-check'
        ? 'identity record, not a manifest-verify result (ni ok ni mismatches)'
        : 'manifest-check.json sans ok ni mismatches : vérification non démontrée',
  });
}

/**
 * G0 `counts` — review-fix3 F1 : deux formes de relevé, `{engine, when, count,
 * expected}` (run-b) et `{engine, index, leg, count, expected}` (run-a). Un relevé
 * sans compte ou sans attendu numérique ne prouve rien : OPEN (jamais un FAIL qui
 * comparerait `null`, jamais un PASS). Deux nombres différents : FAIL.
 */
export function controleComptes(counts) {
  if (!counts || !Array.isArray(counts.checks) || counts.checks.length === 0) {
    return sous('counts', OPEN, { preuve: 'counts.json absent' });
  }
  // _count exact (T1) : un compte est un entier sûr positif ou nul. Un flottant
  // (1,5), un négatif ou une chaîne numérique ne prouvent rien : OPEN, jamais
  // une égalité approchée ni un PASS sur deux nombres non entiers égaux.
  const estCompteExact = (valeurBrute) => Number.isSafeInteger(valeurBrute) && valeurBrute >= 0;
  const incomplets = counts.checks.filter((releve) => !estCompteExact(releve?.count) || !estCompteExact(releve?.expected));
  const mauvais = counts.checks.filter((releve) => estCompteExact(releve?.count) && estCompteExact(releve?.expected) && releve.count !== releve.expected);
  if (mauvais.length > 0) {
    return sous('counts', FAIL, {
      preuve: `counts.json (${counts.checks.length} relevés)`,
      valeur: mauvais.length,
      seuil: 0,
      details: mauvais.slice(0, 10),
    });
  }
  if (incomplets.length > 0) {
    return sous('counts', OPEN, {
      preuve: `counts.json (${counts.checks.length} relevés)`,
      valeur: incomplets.length,
      raison: `${incomplets.length} relevé(s) sans compte ou sans attendu numérique : exactitude non démontrable`,
      details: incomplets.slice(0, 10),
    });
  }
  return sous('counts', PASS, { preuve: `counts.json (${counts.checks.length} relevés)`, valeur: 0, seuil: 0 });
}

/**
 * G0 `image_frozen` — review-fix3 F8 : l'image mesurée est-elle le candidat gelé
 * (sha256:e6d4355b…, commit 4a578ce), sans bascule SURCH_FUZZY_UNION* /
 * SURCH_ORDERED_SORT* dans aucun conteneur ? Lu dans `surch-image.json`.
 *
 * Deux preuves d'identité, l'une OU l'autre suffit :
 *   - `id_matches_archive_config` : sur le magasin classique (overlay2) d'Ubuntu,
 *     `.Id` est le digest de config, comparé à celui lu dans l'archive du bundle ;
 *   - `id_or_repo_digest_matches_pin` : sur le magasin containerd, `.Id` est le
 *     digest d'index (celui qu'on épingle). Sur overlay2 après `docker save` /
 *     `docker load`, il n'y a aucun RepoDigest : ce champ y vaut `false` par
 *     construction et n'est qu'informatif.
 * PASS : une identité prouvée + révision OCI = commit + conteneurs propres.
 * FAIL : révision ≠ commit, bascule présente, ou les deux identités à `false`.
 * Sinon OPEN (fichier absent compris).
 */
export function controleImageGelee(image) {
  if (!image) return sous('image_frozen', OPEN, { preuve: 'surch-image.json absent' });
  const identite = image.identity || {};
  const config = identite.id_matches_archive_config ?? null;
  const epingle = identite.id_or_repo_digest_matches_pin ?? null;
  // exec-rehearsal : magasin containerd après `docker load` de l'archive du
  // bundle — `.Id` = digest du manifeste de l'archive.
  const manifeste = identite.id_matches_archive_manifest ?? null;
  const revision = identite.revision_matches_commit ?? null;
  const propres = image.toggles?.all_containers_clean ?? null;
  const valeur = { id_matches_archive_config: config, id_or_repo_digest_matches_pin: epingle, id_matches_archive_manifest: manifeste, revision_matches_commit: revision, all_containers_clean: propres };
  const preuve = 'surch-image.json';
  const aucuneIdentite = config === false && epingle === false && manifeste !== true;
  if (revision === false || propres === false || aucuneIdentite) {
    const raisons = [];
    if (revision === false) raisons.push('révision OCI ≠ commit du candidat');
    if (propres === false) raisons.push('bascule SURCH_FUZZY_UNION*/SURCH_ORDERED_SORT* présente dans un conteneur');
    if (aucuneIdentite) raisons.push('ni le digest de config, ni le digest épinglé, ni le manifeste de l’archive ne correspondent');
    return sous('image_frozen', FAIL, { valeur, preuve, raison: raisons.join(' ; ') });
  }
  if ((config === true || epingle === true || manifeste === true) && revision === true && propres === true) {
    return sous('image_frozen', PASS, { valeur, preuve });
  }
  return sous('image_frozen', OPEN, { valeur, preuve, raison: 'identité, révision ou propreté des conteneurs non relevée' });
}

/**
 * G0 `image_digests` (T1) — vérification des digests d'images RAPPORTÉS dans
 * `surch-image.json`, pas seulement des booléens du runner (`image_frozen`) :
 * forme `sha256:<64 hex>` de chaque digest présent (sentinelle producteur
 * « absent » écartée comme non rapportée), cohérence du suffixe de
 * `pinned.ref` avec `pinned.digest`, et cohérence des booléens d'identité
 * revendiqués (`id_or_repo_digest_matches_pin`, `id_matches_archive_config`)
 * avec les chaînes rapportées. Aucun digest rapporté : OPEN.
 */
export function controleDigestsImages(image) {
  if (!image) return sous('image_digests', OPEN, { preuve: 'surch-image.json absent' });
  const rapporte = (valeurBrute) =>
    (typeof valeurBrute === 'string' && valeurBrute.trim() !== '' && valeurBrute.trim() !== 'absent' ? valeurBrute.trim() : null);
  const pinned = rapporte(image.pinned?.digest);
  const imageId = rapporte(image.image_id);
  const configDigest = rapporte(image.pinned?.archive_config_digest);
  const repoDigests = (Array.isArray(image.repo_digests) ? image.repo_digests : []).map(rapporte).filter(Boolean);
  const valeur = {
    pinned: pinned ? `${pinned.slice(0, 19)}…` : null,
    image_id: imageId ? `${imageId.slice(0, 19)}…` : null,
    archive_config_digest: configDigest ? `${configDigest.slice(0, 19)}…` : null,
    repo_digests: repoDigests.length,
  };
  const preuve = 'surch-image.json';
  const presents = [pinned, imageId, configDigest, ...repoDigests.map((d) => d.split('@').pop())].filter(Boolean);
  if (presents.length === 0) {
    return sous('image_digests', OPEN, { valeur, preuve, raison: 'aucun digest d’image rapporté (pinned, image_id, repo_digests)' });
  }
  const forme = /^sha256:[0-9a-f]{64}$/;
  const raisons = [];
  const malformes = [...new Set(presents.filter((digest) => !forme.test(digest)))];
  if (malformes.length > 0) raisons.push(`digest(s) malformé(s) : ${malformes.join(', ')}`);
  const refDigest = rapporte(image.pinned?.ref)?.match(/@([^\s]+)$/)?.[1] ?? null;
  if (refDigest && pinned && refDigest !== pinned) {
    raisons.push('pinned.ref ne se termine pas par pinned.digest');
  }
  const identite = image.identity || {};
  if (identite.id_or_repo_digest_matches_pin === true && pinned && imageId && imageId !== pinned &&
      !repoDigests.some((digest) => digest.endsWith(`@${pinned}`))) {
    raisons.push('id_or_repo_digest_matches_pin affirmé mais image_id et repo_digests ne portent pas pinned.digest');
  }
  if (identite.id_matches_archive_config === true && configDigest && imageId && imageId !== configDigest) {
    raisons.push('id_matches_archive_config affirmé mais image_id ≠ pinned.archive_config_digest');
  }
  if (raisons.length > 0) return sous('image_digests', FAIL, { valeur, preuve, raison: raisons.join(' ; ') });
  return sous('image_digests', PASS, { valeur, preuve });
}

/**
 * G0 `surch_env_complete` — review-fix3 F10(b) : chaque conteneur surch
 * (indexant, paliers d'étranglement, restauré) porte l'env validé de
 * l'addendum, budgets d'indexation compris. Les runners relisent les NOMS de
 * variables dans chaque conteneur (`surch-image.json`, `env`) : un nom
 * manquant est FAIL (le restauré mesuré hors des conditions de l'addendum),
 * un relevé absent est OPEN.
 */
export function controleEnvSurch(image) {
  const env = image?.env;
  if (!env || typeof env.all_containers_complete !== 'boolean') {
    return sous('surch_env_complete', OPEN, { preuve: 'surch-image.json', raison: 'env des conteneurs surch non relevé' });
  }
  const manque = Array.isArray(env.missing_per_container) ? env.missing_per_container : [];
  const valeur = { required: env.required ?? null, missing_per_container: manque };
  if (env.all_containers_complete) return sous('surch_env_complete', PASS, { valeur, preuve: 'surch-image.json' });
  return sous('surch_env_complete', FAIL, {
    valeur,
    preuve: 'surch-image.json',
    raison: `env validé incomplet : ${manque.map((m) => `${m.container} sans ${(m.missing || []).join(',')}`).join(' ; ') || 'conteneur non précisé'}`,
  });
}

/**
 * Nombre de CPU d'une liste cgroup (`cpuset.cpus.effective`) : « 31 » → 1,
 * « 0-31 » → 32, « 0,2-3 » → 3. exec-rehearsal (R22) : le contrôle comptait
 * les virgules, si bien qu'un conteneur SANS cpuset (« 0-31 ») passait pour
 * 1 CPU. Entrée illisible → null (jamais égal au cap attendu).
 */
export function compterCpus(liste) {
  if (typeof liste !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(liste.trim())) return null;
  const cpus = new Set();
  for (const morceau of liste.trim().split(',')) {
    const [debut, fin = debut] = morceau.split('-').map(Number);
    if (fin < debut) return null;
    for (let cpu = debut; cpu <= fin; cpu += 1) cpus.add(cpu);
  }
  return cpus.size;
}

/**
 * Valeur de `memory.swap.max` : nombre, ou « max » (swap illimité — un défaut
 * de cap, jamais une valeur illisible écartée) ; `null` si illisible.
 */
const valeurSwap = (brute) => {
  if (brute === null || brute === undefined || brute === '') return null;
  if (String(brute).trim() === 'max') return 'max';
  const nombre = Number(brute);
  return Number.isFinite(nombre) ? nombre : null;
};

/**
 * analysis-a/b, défaut « swap NON_MESURE » : le sampler n'écrit pas
 * `memory.swap.max`, mais les runners relisent les caps de chaque conteneur
 * dans `caps.json` (`memory_swap_max`, « 0 » = aucun swap). Source retenue :
 * le sampler s'il l'a échantillonné, sinon `caps.json` pour les conteneurs du
 * moteur (`criteres.conteneurs[cle]`). « 0 » se lit 0 (mesuré), jamais absent.
 */
export function swapsDe(execution, conteneurSampler, criteres, cles) {
  const echantillonnes = (conteneurSampler?.total?.swap_max || []).map(valeurSwap).filter((valeurBrute) => valeurBrute !== null);
  if (echantillonnes.length > 0) return { valeurs: echantillonnes, preuve: 'memory.swap.max (sampler)' };
  const caps = rapport(execution, 'caps.json');
  const noms = new Set(cles.flatMap((cle) => criteres.conteneurs?.[cle] || [cle]));
  const releves = (Array.isArray(caps?.containers) ? caps.containers : []).filter((entree) => noms.has(String(entree?.container ?? '')));
  const valeurs = releves.map((entree) => valeurSwap(entree.memory_swap_max)).filter((valeurBrute) => valeurBrute !== null);
  if (valeurs.length === 0) return { valeurs: [], preuve: caps ? `caps.json sans memory_swap_max pour ${[...noms].join('/')}` : 'memory.swap.max non échantillonné ; caps.json absent' };
  return { valeurs: [...new Set(valeurs)], preuve: `caps.json, memory_swap_max (${releves.map((entree) => entree.label ?? entree.container).join(', ')})` };
}

const controleSwap = (nom, { valeurs, preuve }, seuil) =>
  valeurs.length === 0
    ? sous(nom, NON_MESURE, { preuve, seuil })
    : sous(nom, valeurs.every((valeurBrute) => valeurBrute === seuil) ? PASS : FAIL, { valeur: valeurs, seuil, preuve });

/**
 * Entrées `caps.json` (relecture cgroup directe par les runners, pack.sh)
 * des conteneurs d'une clé moteur (`criteres.conteneurs[cle]`), comme
 * `swapsDe`. Valeurs brutes conservées (« max », « unknown » compris).
 */
export function capsJsonDe(execution, criteres, cle) {
  const caps = rapport(execution, 'caps.json');
  const noms = new Set(criteres.conteneurs?.[cle] || [cle]);
  return (Array.isArray(caps?.containers) ? caps.containers : [])
    .filter((entree) => noms.has(String(entree?.container ?? '')));
}

const capsLisible = (valeurBrute) => {
  if (valeurBrute === null || valeurBrute === undefined) return null;
  const texte = String(valeurBrute).trim();
  return texte === '' || texte === 'unknown' ? null : texte;
};

/**
 * Confrontation des plafonds relus dans `caps.json` aux critères G0 (T1) :
 * `memory.max` et `cpuset.cpus.effective` par conteneur du moteur, plus le
 * quota `cpu.max` quand il est numérique (« max » = pas de quota, le cpuset
 * porte la limite). Sans entrée lisible : `null` (aucun contrôle émis, le
 * sampler reste la preuve). Un quota ou un cap différent : FAIL.
 */
export function controleCapsJson(execution, criteres, cle) {
  const entrees = capsJsonDe(execution, criteres, cle);
  if (entrees.length === 0) return null;
  const maxima = capsLus(entrees.map((entree) => capsLisible(entree.memory_max)).filter(Boolean));
  const cpusets = [...new Set(entrees.map((entree) => capsLisible(entree.cpuset_cpus_effective)).filter(Boolean))].sort();
  const quotas = entrees.map((entree) => capsLisible(entree.cpu_max)).filter(Boolean);
  const quotaCpus = quotas.map((quota) => {
    const [declare, periode] = quota.split(/\s+/);
    if (declare === 'max') return null;
    const q = Number(declare);
    const p = Number(periode);
    return Number.isFinite(q) && Number.isFinite(p) && p > 0 ? q / p : 'illisible';
  }).filter((valeurBrute) => valeurBrute !== null);
  if (maxima.length === 0 && cpusets.length === 0 && quotaCpus.length === 0) return null;
  const conforme =
    maxima.every((valeurBrute) => valeurBrute === criteres.g0.memory_max_bytes) &&
    cpusets.every((cpuset) => compterCpus(cpuset) === criteres.g0.cpus) &&
    quotaCpus.every((valeurBrute) => valeurBrute === criteres.g0.cpus);
  return sous(`caps_${cle}_json`, conforme ? PASS : FAIL, {
    valeur: { memory_max: maxima, cpuset_cpus_effective: cpusets, cpu_max: quotas },
    seuil: { memory_max_bytes: criteres.g0.memory_max_bytes, cpus: criteres.g0.cpus },
    preuve: `caps.json (${entrees.map((entree) => entree.container).join(', ')})`,
    raison: conforme ? undefined : 'plafond(s) relu(s) dans caps.json différents des critères G0',
  });
}

/**
 * analysis-d (F-a) : palier de RÉFÉRENCE d'une échelle P3 — phase
 * `ref-<moteur>-<mib>` (run-d.sh, `from: "reference"` dans squeeze-<moteur>.json).
 * Il tourne par construction à un cap AU-DESSUS du cap de service (10240 MiB sur
 * la VM D) : son `memory.max` n'est pas le cap de service. Il n'est reconnu que
 * si ce cap figure dans la grille du moteur pour la VM
 * (`p3.grilles_par_vm[vm][moteur]`) et n'est pas sous le cap de service ; sinon
 * la phase reste une phase de service, jugée au cap de service. Rend
 * `{ moteur, mib }`, ou `null`.
 */
export function phaseReference(phase, criteres, nomVm) {
  const trouve = /^ref-(es|surch)-(\d+)$/.exec(String(phase ?? '').toLowerCase());
  if (!trouve) return null;
  const moteur = trouve[1];
  const mib = Number(trouve[2]);
  const grille = criteres?.p3?.grilles_par_vm?.[nomVm]?.[moteur];
  if (!Array.isArray(grille) || !grille.includes(mib)) return null;
  const capService = criteres?.g0?.memory_max_bytes;
  if (typeof capService === 'number' && mib * MIB < capService) return null;
  return { moteur, mib };
}

/** Valeurs de `memory.max` lisibles (« max » gardé comme valeur, jamais écarté). */
const capsLus = (valeurs) => [
  ...new Set(
    (valeurs || [])
      .map((valeurBrute) => (String(valeurBrute).trim() === 'max' ? 'max' : Number(valeurBrute)))
      .filter((valeurBrute) => valeurBrute === 'max' || valeurBrute > 0),
  ),
];

/**
 * Delta `app_cache` d'une jambe `cache-stats.json` (T3), lu par les sources
 * déjà utilisées — jamais un nouveau canal : delta explicite porté par la
 * jambe, sinon hits des rounds mesurés (sonde du pilote : _stats ES /
 * Prometheus surch), sinon différence des compteurs cumulés avant/après
 * (forme scalaire des runners, ou objets timed-search). Compteur reculé ou
 * absent : `null` (non démontrable), jamais un delta inventé.
 */
export function deltaAppCacheLeg(jambe) {
  if (!jambe || typeof jambe !== 'object') return null;
  const entier = (valeurBrute) => (Number.isSafeInteger(valeurBrute) && valeurBrute >= 0 ? valeurBrute : null);
  for (const champ of ['app_cache_hit_delta', 'request_cache_hit_delta', 'measured_rounds_cache_hits', 'request_cache_hits']) {
    const delta = entier(jambe[champ]);
    if (delta !== null) return delta;
  }
  const parPaire = (avant, apres) => {
    const b = entier(avant);
    const a = entier(apres);
    return b === null || a === null ? null : a >= b ? a - b : null;
  };
  const scalaire = parPaire(jambe.before, jambe.after);
  if (scalaire !== null) return scalaire;
  let pire = null;
  for (const champ of ['query_cache_hits', 'request_cache_hits', 'es_request_cache_hits', 'surch_search_cache_hit_total', 'search_cache_hit_total']) {
    const delta = parPaire(jambe.before?.[champ], jambe.after?.[champ]);
    if (delta === null && entier(jambe.before?.[champ]) !== null && entier(jambe.after?.[champ]) !== null) return null;
    if (delta !== null) pire = pire === null ? delta : Math.max(pire, delta);
  }
  return pire;
}

/**
 * G0 `app_cache` (T3) : delta = 0 sur les rounds mesurés, contre
 * `g0.cache_hits_max` (0 dans les critères). L'alias `caches` garde l'ancien
 * nom pour les consommateurs existants (ctl de run-a.test.sh) : même statut,
 * même valeur, même preuve.
 */
export function controleAppCache(caches, criteres) {
  const seuil = criteres?.g0?.cache_hits_max ?? 0;
  const lesDeux = (statut, champs) => ({
    controle: sous('app_cache', statut, champs),
    alias: sous('caches', statut, { valeur: champs.valeur ?? null, seuil, preuve: champs.preuve }),
  });
  if (!caches || !Array.isArray(caches.legs)) {
    return lesDeux(OPEN, { preuve: 'cache-stats.json absent' });
  }
  const mesures = caches.legs.filter((jambe) => jambe?.measured === true);
  const evaluables = mesures
    .map((jambe) => ({ leg: jambe.leg ?? jambe.engine ?? '?', delta: deltaAppCacheLeg(jambe), source: jambe.source ?? null }))
    .filter((entree) => entree.delta !== null);
  if (mesures.length === 0 || evaluables.length === 0) {
    return lesDeux(OPEN, { preuve: 'cache-stats.json : aucun round mesuré avec delta app_cache lisible' });
  }
  const pire = Math.max(...evaluables.map((entree) => entree.delta));
  const statut = pire <= seuil ? PASS : FAIL;
  const details = evaluables.filter((entree) => entree.delta > seuil);
  return lesDeux(statut, {
    valeur: pire,
    seuil,
    app_cache_delta_max: pire,
    preuve: `cache-stats.json (${evaluables.length} jambe(s) mesurée(s), delta app_cache)`,
    ...(details.length > 0 ? { details } : {}),
  });
}

/**
 * G0 `os_page_cache` (T3) — vocabulaire fermé avec `app_cache`. Protocoles
 * existants réutilisés, aucun nouveau canal : le protocole d'étouffement
 * `p3.plancher_valide[vm]` (vidage du cache de pages vérifié par palier,
 * `protocoleEtouffement`) quand la VM l'exige, sinon un champ explicite
 * porté par les jambes `cache-stats.json`. Sans exigence ni champ : relevé
 * absent, donc RAPPORTE (jamais déduit, jamais un PASS sur rien) — les
 * arbres antérieurs au protocole gardent leur G0.
 */
export function controleCacheOs(execution, criteres, nomVm = null) {
  const preuve = 'protocoles existants (p3.plancher_valide, cache-stats.json)';
  const exigenceVm = nomVm ? criteres?.p3?.plancher_valide?.[nomVm] : null;
  if (exigenceVm) {
    const manques = [];
    const invalides = [];
    const prouves = [];
    for (const moteur of ['es', 'surch']) {
      const exigence = exigenceVm[moteur];
      if (!exigence) continue;
      const nom = `squeeze-${moteur}.json`;
      const brut = rapport(execution, nom);
      if (!brut) {
        manques.push(`${nom} absent`);
        continue;
      }
      const protocole = protocoleEtouffement(brut, exigence);
      prouves.push(`${moteur}:${protocole?.protocoleId ?? 'sans protocole'}`);
      if (protocole && !protocole.ok) invalides.push(`${moteur} (${protocole.raison})`);
    }
    if (invalides.length > 0) {
      return sous('os_page_cache', FAIL, { preuve, valeur: prouves, seuil: true, raison: invalides.join(' ; ') });
    }
    if (manques.length > 0) {
      return sous('os_page_cache', OPEN, { preuve, valeur: prouves, raison: manques.join(' ; ') });
    }
    return sous('os_page_cache', PASS, { preuve, valeur: prouves, seuil: true });
  }
  const legs = rapport(execution, 'cache-stats.json')?.legs;
  const booleens = (Array.isArray(legs) ? legs : []).flatMap((jambe) => {
    const valeurs = [jambe?.os_page_cache, jambe?.os_page_cache_dropped, jambe?.drop_caches_applied]
      .filter((valeurBrute) => typeof valeurBrute === 'boolean');
    return valeurs.length > 0 ? [{ leg: jambe.leg ?? '?', applique: valeurs.every(Boolean) }] : [];
  });
  if (booleens.length > 0) {
    const ok = booleens.every((entree) => entree.applique);
    return sous('os_page_cache', ok ? PASS : FAIL, {
      preuve: 'cache-stats.json, champ os_page_cache',
      valeur: booleens,
      seuil: true,
      raison: ok ? undefined : 'vidage du cache de pages non appliqué sur une jambe mesurée',
    });
  }
  return sous('os_page_cache', RAPPORTE, {
    preuve,
    valeur: null,
    raison: 'os_page_cache non relevé sur cette VM (aucun protocole exigé, aucun champ porté) : rapporté, jamais déduit',
  });
}

function gatesG0(execution, criteres, memoire, nomVm = null) {
  const controles = [];
  controles.push(controleManifeste(rapport(execution, 'manifest-check.json')));
  controles.push(controleComptes(rapport(execution, 'counts.json')));
  controles.push(controleImageGelee(rapport(execution, 'surch-image.json')));
  controles.push(controleDigestsImages(rapport(execution, 'surch-image.json')));
  controles.push(controleEnvSurch(rapport(execution, 'surch-image.json')));

  for (const cle of ['es', 'surch']) {
    const conteneurSampler = conteneur(memoire, criteres, cle);
    if (!conteneurSampler) {
      // T1 : sans échantillon du sampler, les plafonds relus directement dans
      // le cgroup (`caps.json`, pack.sh) prouvent encore les caps — ou non.
      const entreesCaps = capsJsonDe(execution, criteres, cle);
      const cpusetsCaps = [...new Set(entreesCaps.map((entree) => capsLisible(entree.cpuset_cpus_effective)).filter(Boolean))].sort();
      const maximaCaps = capsLus(entreesCaps.map((entree) => capsLisible(entree.memory_max)).filter(Boolean));
      if (cpusetsCaps.length === 0 && maximaCaps.length === 0) {
        controles.push(sous(`caps_${cle}`, OPEN, { preuve: `conteneur ${cle} absent de memoire.json ; caps.json sans plafond lisible` }));
        continue;
      }
      const preuveCaps = `caps.json (${entreesCaps.map((entree) => entree.container).join(', ')})`;
      controles.push(
        cpusetsCaps.length === 0
          ? sous(`caps_${cle}_cpu`, OPEN, { seuil: `${criteres.g0.cpus} CPU`, preuve: `${preuveCaps} : cpuset illisible` })
          : sous(`caps_${cle}_cpu`, cpusetsCaps.length === 1 && compterCpus(cpusetsCaps[0]) === criteres.g0.cpus ? PASS : FAIL, {
              valeur: cpusetsCaps.join(','),
              seuil: `${criteres.g0.cpus} CPU`,
              preuve: preuveCaps,
            }),
      );
      controles.push(
        maximaCaps.length === 0
          ? sous(`caps_${cle}_memory`, OPEN, { preuve: `${preuveCaps} : memory.max illisible` })
          : sous(`caps_${cle}_memory`, maximaCaps.every((valeurBrute) => valeurBrute === criteres.g0.memory_max_bytes) ? PASS : FAIL, {
              valeur: maximaCaps,
              seuil: criteres.g0.memory_max_bytes,
              preuve: preuveCaps,
            }),
      );
      controles.push(controleSwap(`caps_${cle}_swap`, swapsDe(execution, null, criteres, [cle]), criteres.g0.swap_bytes));
      continue;
    }
    const total = conteneurSampler.total || {};
    // Le cap de SERVICE se lit hors des paliers d'étouffement : ceux-ci
    // abaissent `memory.max` par construction (4096 … 1024 MiB), et le total
    // du conteneur les contient. Phases `<moteur>-squeeze-<cap>` (A),
    // `squeeze-<moteur>-<cap>` (B) : exclues par les motifs rapportés de C1.
    const estEtouffement = (phase) => correspondPhase(phase, criteres.c1.oom_kill_phases_rapportees) || /squeeze/i.test(phase);
    const phasesConteneur = Object.entries(conteneurSampler.phases || {}).filter(([phase]) => phase !== 'total');
    const phasesService = phasesConteneur.filter(([phase]) => !estEtouffement(phase));
    // exec-rehearsal (L2 attempt 6, R22) : même règle pour le cpuset. Chaque
    // palier d'étouffement REDÉMARRE le conteneur ; un échantillon pris pendant
    // le redémarrage (anon 0, file 0, memory.max du palier d'avant) a lu
    // `cpuset.cpus.effective` = "0" au lieu de "31" : G0 FAIL sur VM B sans
    // aucun écart de cap en service. Le cpuset de SERVICE décide ; celui des
    // paliers est rapporté s'il diffère.
    // exec-rehearsal §8 (L2 attempt 7) : memoire.mjs range à part
    // (`cpuset_transition`, `memory_max_transition`) les échantillons pris
    // pendant une transition déclarée par le runner (conteneur recréé, arrêté,
    // relancé) : `cpuset` et `memory_max` d'une phase sont ceux du SERVICE.
    const cpusetsDe = (entrees, champ = 'cpuset') => [...new Set(entrees.flatMap(([, valeurs]) => valeurs?.[champ] || []))].sort();
    const cpusets = phasesConteneur.length === 0 ? [...(total.cpuset || [])] : cpusetsDe(phasesService);
    const cpus = cpusets.join(',');
    const cpusOk = cpusets.length === 1 && compterCpus(cpusets[0]) === criteres.g0.cpus;
    const preuveCpu = phasesConteneur.length === 0 ? 'cpuset.cpus.effective (total du conteneur)' : 'cpuset.cpus.effective des phases hors étouffement, échantillons hors transition';
    controles.push(
      cpusets.length === 0
        ? sous(`caps_${cle}_cpu`, OPEN, { seuil: `${criteres.g0.cpus} CPU`, preuve: `${preuveCpu} : aucun échantillon de service` })
        : sous(`caps_${cle}_cpu`, cpusOk ? PASS : FAIL, {
            valeur: cpus || null,
            seuil: `${criteres.g0.cpus} CPU`,
            preuve: preuveCpu,
          }),
    );
    const cpusetsPaliers = cpusetsDe(phasesConteneur.filter(([phase]) => estEtouffement(phase)));
    if (cpusetsPaliers.some((cpuset) => !cpusets.includes(cpuset))) {
      controles.push(
        sous(`caps_${cle}_cpu_etouffement`, RAPPORTE, {
          valeur: cpusetsPaliers.join(','),
          preuve: 'cpuset.cpus.effective des paliers d’étouffement (redémarrage du conteneur à chaque palier)',
        }),
      );
    }
    const cpusetsTransition = cpusetsDe(phasesService, 'cpuset_transition');
    if (cpusetsTransition.some((cpuset) => !cpusets.includes(cpuset))) {
      controles.push(
        sous(`caps_${cle}_cpu_transition`, RAPPORTE, {
          valeur: cpusetsTransition.join(','),
          preuve: 'cpuset.cpus.effective des échantillons pris pendant une transition déclarée (conteneur recréé, arrêté ou relancé)',
        }),
      );
    }
    // analysis-d (F-a) : le palier de RÉFÉRENCE du moteur (`ref-<moteur>-<mib>`,
    // cap de la grille P3 de la VM) est jugé contre SON cap déclaré, pas contre
    // le cap de service. Il reste dans le contrôle du cpuset (1 CPU exigé
    // aussi au palier de référence). Une phase `ref-*` non reconnue reste une
    // phase de service.
    const referenceDe = (phase) => {
      const reference = phaseReference(phase, criteres, nomVm);
      return reference && reference.moteur === cle ? reference : null;
    };
    const phasesReference = phasesService.filter(([phase]) => referenceDe(phase));
    const phasesServiceMemoire = phasesService.filter(([phase]) => !referenceDe(phase));
    const sourceCaps =
      phasesConteneur.length === 0
        ? { valeurs: total.memory_max || [], preuve: 'memory.max (total du conteneur)' }
        : {
            valeurs: phasesServiceMemoire.flatMap(([, valeurs]) => valeurs?.memory_max || []),
            preuve: `memory.max des phases hors étouffement${phasesReference.length ? ' et hors palier de référence' : ''}, échantillons hors transition (${phasesServiceMemoire.map(([phase]) => phase).join(', ') || 'aucune'})`,
          };
    // « max » (conteneur sans cap, exec-rehearsal §8) reste une valeur : un
    // défaut de cap, jamais une valeur illisible écartée.
    const maxima = capsLus(sourceCaps.valeurs);
    const memOk = maxima.length > 0 && maxima.every((valeurBrute) => valeurBrute === criteres.g0.memory_max_bytes);
    controles.push(
      maxima.length === 0
        ? sous(`caps_${cle}_memory`, OPEN, { preuve: phasesConteneur.length > 0 && phasesServiceMemoire.length === 0 ? 'aucune phase de service hors étouffement' : 'memory.max absent du sampler' })
        : sous(`caps_${cle}_memory`, memOk ? PASS : FAIL, {
            valeur: maxima,
            seuil: criteres.g0.memory_max_bytes,
            preuve: sourceCaps.preuve,
          }),
    );
    if (phasesReference.length > 0) {
      const releves = phasesReference.map(([phase, valeurs]) => {
        const { mib } = referenceDe(phase);
        const lus = capsLus(valeurs?.memory_max);
        return { phase, cap_mib: mib, memory_max: lus, ok: lus.every((valeurBrute) => valeurBrute === mib * MIB) };
      });
      const faux = releves.filter((releve) => !releve.ok);
      // Un palier sans échantillon de memory.max ne prouve rien : rapporté.
      const sansReleve = releves.every((releve) => releve.memory_max.length === 0);
      controles.push(
        sous(`caps_${cle}_memory_reference`, faux.length > 0 ? FAIL : sansReleve ? RAPPORTE : PASS, {
          valeur: releves.map(({ phase, cap_mib, memory_max }) => ({ phase, cap_mib, memory_max })),
          seuil: `cap du palier = cap déclaré de la grille p3.grilles_par_vm.${nomVm}.${cle}`,
          preuve: `memory.max des paliers de référence P3 (${releves.map((releve) => releve.phase).join(', ')}), échantillons hors transition`,
          raison:
            faux.length > 0
              ? `palier(s) de référence à un cap différent de leur cap déclaré : ${faux.map((releve) => `${releve.phase} lu ${releve.memory_max.join('/') || 'absent'}`).join(' ; ')}`
              : 'palier de référence P3 au cap déclaré, au-dessus du cap de service (analysis-d F-a) : hors contrôle du cap de service',
        }),
      );
    }
    controles.push(controleSwap(`caps_${cle}_swap`, swapsDe(execution, conteneurSampler, criteres, [cle]), criteres.g0.swap_bytes));
    // T1 : confrontation des plafonds relus dans caps.json (preuve directe
    // cgroup) aux mêmes critères ; émise seulement si une valeur est lisible.
    const capsJsonCtl = controleCapsJson(execution, criteres, cle);
    if (capsJsonCtl) controles.push(capsJsonCtl);
  }

  const hote = memoire?.hote || {};
  const phasesHote = Object.keys(hote);
  if (phasesHote.length === 0) controles.push(sous('steal', OPEN, { preuve: 'aucune ligne d’hôte dans memoire.json' }));
  // analysis-b (VM B') : le plan (§0) borne le steal « in every measured
  // phase ». Un seul échantillon à 18,5 % pris pendant `alias-isolation` (phase
  // de contrôle, 0 s, non mesurée) invalidait toute la VM. Une phase non
  // déclarée mesurée (`g0.steal_phases_mesurees`), ou mesurée mais avec moins de
  // `g0.steal_echantillons_min` échantillons (pas de p95), est RAPPORTÉE avec
  // un avertissement, jamais passée sous silence ; elle ne fait pas échouer G0.
  const motifsMesures = Array.isArray(criteres.g0.steal_phases_mesurees) ? criteres.g0.steal_phases_mesurees.map((motif) => new RegExp(motif, 'i')) : null;
  const echantillonsMin = criteres.g0.steal_echantillons_min ?? 1;
  const estMesuree = (phase) => (motifsMesures === null ? true : motifsMesures.some((motif) => motif.test(phase)));
  let phasesStealJugees = 0;
  for (const phase of phasesHote) {
    const mesuree = estMesuree(phase);
    const echantillons = hote[phase].echantillons ?? null;
    const tropPeu = typeof echantillons === 'number' && echantillons < echantillonsMin;
    const controleSteal = compare(`steal_${phase}`, hote[phase].steal_p95, criteres.g0.steal_p95_max_pct, 'max', `hôte, phase ${phase}`);
    if (mesuree && !tropPeu) {
      phasesStealJugees += 1;
      controles.push(controleSteal);
    } else if (controleSteal.statut === FAIL) {
      const motif = !mesuree ? 'phase non déclarée mesurée' : `${echantillons} échantillon(s) < ${echantillonsMin} : pas de p95`;
      controles.push(
        sous(`steal_${phase}`, RAPPORTE, {
          valeur: controleSteal.valeur,
          seuil: controleSteal.seuil,
          echantillons,
          mesuree,
          avertissement: true,
          preuve: `hôte, phase ${phase}`,
          raison: `steal p95 ${controleSteal.valeur} % > ${controleSteal.seuil} % hors phase jugée (${motif}) : rapporté, ne fait pas échouer G0`,
        }),
      );
    } else {
      controles.push({ ...controleSteal, mesuree, echantillons, ...(controleSteal.statut === OPEN ? { statut: RAPPORTE } : {}) });
    }
  }
  if (phasesHote.length > 0 && phasesStealJugees === 0) {
    controles.push(sous('steal', OPEN, { preuve: 'aucune phase d’hôte déclarée mesurée (g0.steal_phases_mesurees) avec assez d’échantillons' }));
  }
  for (const phase of phasesHote) {
    const dispo = hote[phase].mem_disponible_min;
    controles.push(
      // `memoire.mjs` écrit cette valeur en octets (unité d'entrée dite par
      // `--mem-disponible-unite`).
      compare(`mem_disponible_${phase}`, dispo === null || dispo === undefined ? null : dispo, criteres.g0.mem_available_min_bytes, 'min', `hôte, phase ${phase}`),
    );
  }

  // exec-rehearsal §8 : un écart d'échantillonnage pendant une transition
  // déclarée (palier d'étouffement, conteneur recréé ou relancé) est rapporté,
  // il ne fait pas échouer G0 ; hors transition, le seuil s'applique. Un
  // memoire.json antérieur (sans classement) garde l'ancienne règle : tout
  // écart compte.
  const classe = Boolean(memoire) && Object.prototype.hasOwnProperty.call(memoire, 'ecart_max_hors_transition_s');
  const ecart = classe ? memoire.ecart_max_hors_transition_s : memoire?.ecart_max_observe_s;
  controles.push(
    compare(
      'ecarts_echantillonnage',
      ecart ?? null,
      criteres.g0.sampler_gap_max_s,
      'max',
      classe ? 'memoire.json (écarts hors transition déclarée)' : 'memoire.json (écart maximal, sans classement des transitions)',
    ),
  );
  const transitionsLongues = (memoire?.ecarts_longs || []).filter((entree) => entree?.transition);
  if (classe && transitionsLongues.length > 0) {
    controles.push(
      sous('ecarts_echantillonnage_transition', RAPPORTE, {
        valeur: memoire.ecart_max_transition_s ?? Math.max(...transitionsLongues.map((entree) => entree.ecart_s)),
        seuil: criteres.g0.sampler_gap_max_s,
        preuve: transitionsLongues
          .slice(0, 6)
          .map((entree) => `${entree.serie} ${entree.ecart_s} s à ${entree.debut} : ${entree.transition}`)
          .join(' ; '),
      }),
    );
  }

  // R16 : le corpus de charge est livré avec sa provenance, sinon la charge
  // n'est pas reproductible et G0 n'est pas démontrée.
  const provenance = rapport(execution, 'load-corpus-provenance.json') ?? rapport(execution, 'load-corpus.json');
  if (!provenance) {
    controles.push(sous('corpus_charge', OPEN, { preuve: 'load-corpus-provenance.json absent' }));
  } else {
    const jeux = provenance.sets ?? provenance.nb_jeux ?? null;
    const empreinte = provenance.sha256 ?? provenance.corpus_sha256 ?? null;
    const ok = typeof jeux === 'number' && Number.isFinite(jeux) && jeux > 0 && typeof empreinte === 'string' && empreinte.length >= 32;
    controles.push(
      sous('corpus_charge', ok ? PASS : OPEN, {
        valeur: { sets: jeux, sha256: typeof empreinte === 'string' ? `${empreinte.slice(0, 12)}…` : null },
        preuve: 'load-corpus-provenance.json',
        raison: ok ? undefined : 'provenance du corpus de charge incomplète (jeux ou sha256 manquant)',
      }),
    );
  }

  // R20 + T3 : `app_cache` (delta = 0 sur les rounds MESURÉS, sources _stats
  // ES / Prometheus surch déjà utilisées par les runners) et `os_page_cache`
  // (protocoles existants) — vocabulaire fermé, alias `caches` conservé.
  const appCache = controleAppCache(rapport(execution, 'cache-stats.json'), criteres);
  controles.push(appCache.controle, appCache.alias);
  controles.push(controleCacheOs(execution, criteres, nomVm));

  controles.push(...controlesGardesRunC(execution));
  return combiner('G0', 'Run validity', controles);
}

/**
 * Bundle 19 (VM C, image M3 508ff2a) : gardes de run-c.sh, RAPPORTÉES dans G0
 * (jamais décisives) — un écart sort dans « Warnings (reported, not gating) ».
 * Absentes (VM A, B) : aucun contrôle.
 *   - `surch_index_reopen`  ligne « index reopened … prefix_postings_on_disk=true
 *                           id_maps_on_disk=true » sur chaque conteneur rouvert ;
 *   - `read_only_after_restore` snapshot avant la restauration, volume inchangé
 *                           par les jambes de lecture, proxy sans écriture ;
 *   - `date_prefix_guard`   corpus rejoués (garde d'avant course) et préfixes
 *                           vus par les proxies dans les bornes 4 à 6.
 */
export function controlesGardesRunC(execution) {
  const controles = [];
  const rapporte = (nom, ok, preuve, raison, valeur) =>
    sous(nom, RAPPORTE, { valeur, preuve, ...(ok ? {} : { avertissement: true, raison }) });
  const reouverture = rapport(execution, 'surch-index-reopen.json');
  if (reouverture) {
    const ok = reouverture.status === 'ok';
    controles.push(
      rapporte(
        'surch_index_reopen',
        ok,
        'surch-index-reopen.json',
        `statut ${reouverture.status} : jambe(s) ${(reouverture.flagged_legs || []).join(', ') || 'aucune'} sans ligne « index reopened » à prefix_postings_on_disk=true id_maps_on_disk=true`,
        `${reouverture.legs_ok ?? 0}/${reouverture.legs_checked ?? 0} jambe(s)`,
      ),
    );
  }
  const lecture = rapport(execution, 'surch-readonly.json');
  if (lecture) {
    controles.push(
      rapporte(
        'read_only_after_restore',
        lecture.status === 'ok',
        'surch-readonly.json',
        `statut ${lecture.status} : ${(lecture.flagged || []).join('; ') || 'aucune jambe relevée'}`,
        `${lecture.volume_legs_ok ?? 0}/${(lecture.volume_legs || []).length} volume(s) inchangé(s)`,
      ),
    );
  }
  const garde = rapport(execution, 'corpus-guard.json');
  const vus = rapport(execution, 'corpus-guard-observed.json');
  if (garde || vus) {
    const gardeOk = garde ? garde.ok === true : false;
    const vusOk = vus ? vus.status === 'ok' : false;
    const raisons = [];
    if (!garde) raisons.push('corpus-guard.json absent');
    else if (!gardeOk) raisons.push('corpus rejoué hors bornes ou non lecture (corpus-guard.json)');
    if (!vus) raisons.push('corpus-guard-observed.json absent');
    else if (!vusOk) raisons.push(`préfixes vus par les proxies : ${vus.status}${(vus.out_of_bounds || []).length ? ` (${vus.out_of_bounds.map((item) => `${item.source} ${item.field} ${item.length} car. × ${item.n}`).join(', ')})` : ''}`);
    controles.push(
      rapporte('date_prefix_guard', gardeOk && vusOk, ['corpus-guard.json', 'corpus-guard-observed.json'].join(', '), raisons.join('; '), gardeOk && vusOk ? 'dans les bornes' : 'écart'),
    );
  }
  return controles;
}

/**
 * Répartit les `oom_kill` du conteneur surch entre ingestion et service
 * (owner du 05/12 : l'ingestion tourne sous le cap de service, son OOM est
 * rapporté). Une phase non reconnue est comptée en service : le doute profite
 * à la porte, pas au moteur.
 */
export function repartirOomKill(conteneurSurch, criteres, nomVm = null) {
  const phases = conteneurSurch?.phases || {};
  const estIngestion = (phase) => correspondPhase(phase, criteres.c1.oom_kill_phases_ingestion);
  // review-fix3 F2 : un palier d'étouffement descend jusqu'à l'OOM par
  // construction (critère owner 2) ; son OOM fixe le plancher P3, il n'est
  // jamais un OOM de service.
  const estRapportee = (phase) => correspondPhase(phase, criteres.c1.oom_kill_phases_rapportees);
  // analysis-d (F-a) : palier de RÉFÉRENCE surch (cap de la grille de la VM, au-
  // dessus du cap de service). Compté à part — ce n'est pas une phase de
  // service — mais jamais excusé : un moteur tué avec PLUS de mémoire que le cap
  // de service ne sert pas la charge (gatesC1 le juge bloquant).
  const estReference = (phase) => phaseReference(phase, criteres, nomVm)?.moteur === 'surch';
  let service = 0;
  let pendantIngestion = 0;
  let etouffement = 0;
  let reference = 0;
  let attribue = false;
  const parGroupe = { service: [], ingestion: [], etouffement: [], reference: [] };
  for (const [phase, valeurs] of Object.entries(phases)) {
    if (phase === 'total') continue;
    const delta = valeurs?.oom_kill_delta;
    if (typeof delta !== 'number') continue;
    attribue = true;
    if (estRapportee(phase)) {
      etouffement += delta;
      parGroupe.etouffement.push(phase);
    } else if (estReference(phase)) {
      reference += delta;
      parGroupe.reference.push(phase);
    } else if (estIngestion(phase)) {
      pendantIngestion += delta;
      parGroupe.ingestion.push(phase);
    } else {
      service += delta;
      parGroupe.service.push(phase);
    }
  }
  const total = conteneurSurch?.total?.oom_kill_delta;
  if (typeof total !== 'number') return { service: null, ingestion: null, etouffement: null, reference: null, phases: [], phases_par_groupe: null };
  if (!attribue) {
    // Aucun delta par phase : on ne peut pas séparer, on charge le service.
    return { service: total, ingestion: null, etouffement: null, reference: null, phases: [], phases_par_groupe: null };
  }
  return { service, ingestion: pendantIngestion, etouffement, reference, phases: Object.keys(phases).filter((phase) => phase !== 'total'), phases_par_groupe: parGroupe };
}

/** Vrai si `phase` contient (sans casse) l'un des motifs. */
export function correspondPhase(phase, motifs) {
  const bas = String(phase ?? '').toLowerCase();
  if (!bas) return false;
  return (motifs || []).map((motif) => String(motif).toLowerCase()).some((motif) => motif && (bas === motif || bas.includes(motif)));
}

/**
 * Horodatage ISO-8601 en tête d'une ligne de `dmesg --time-format=iso`
 * (`2026-12-07T18:40:01,123456+00:00 …`) ; `null` si la ligne n'en porte pas.
 */
export function horodatageDmesg(ligne) {
  const trouve = /^\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:?\d{2})?/.exec(String(ligne ?? ''));
  if (!trouve) return null;
  const fraction = trouve[2] ? `.${trouve[2].slice(0, 3).padEnd(3, '0')}` : '';
  let zone = trouve[3] || 'Z';
  if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${trouve[1]}${fraction}${zone}`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Marqueurs de phase `phases.ndjson` triés : `[{t: <ms>, phase}]`, plus les
 * lignes illisibles localisées (`fichier:ligne N`) — NDJSON strict (T1) :
 * une ligne malformée ou sans `t`/`phase` lisibles est rapportée, jamais
 * absorbée en silence. Fichier absent : `{ marqueurs: null, erreurs: [] }`.
 */
export function lirePhasesAvecErreurs(dossier) {
  const chemin = join(dossier, 'phases.ndjson');
  const brut = lireTexte(chemin);
  if (brut === null) return { marqueurs: null, erreurs: [] };
  const marqueurs = [];
  const erreurs = [];
  brut.split('\n').forEach((ligne, index) => {
    if (!ligne.trim()) return;
    let entree;
    try {
      entree = JSON.parse(ligne);
    } catch {
      erreurs.push(`${chemin}: ligne ${index + 1} illisible`);
      return;
    }
    const t = entree && typeof entree === 'object' ? Date.parse(entree.t) : NaN;
    if (Number.isFinite(t) && typeof entree.phase === 'string') {
      marqueurs.push({ t, phase: entree.phase });
    } else {
      erreurs.push(`${chemin}: ligne ${index + 1} illisible (t/phase)`);
    }
  });
  return { marqueurs: marqueurs.sort((a, b) => a.t - b.t), erreurs };
}

/** Marqueurs de phase `phases.ndjson` triés : `[{t: <ms>, phase}]`. */
export function lirePhases(dossier) {
  return lirePhasesAvecErreurs(dossier).marqueurs;
}

/** Phase active à l'instant `ms` (dernier marqueur ≤ ms), ou `null`. */
export function phaseA(marqueurs, ms) {
  if (!Array.isArray(marqueurs) || ms === null) return null;
  let active = null;
  for (const marqueur of marqueurs) {
    if (marqueur.t <= ms) active = marqueur.phase;
    else break;
  }
  return active;
}

/**
 * R18 — les preuves d'OOM qui ne passent pas par l'échantillonneur.
 *
 * Un conteneur recréé sous le même nom repart d'un compteur d'événements neuf :
 * un delta d'`oom_kill` par nom peut donc manquer un kill. `oom.jsonl`
 * (`docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}'`) le rattrape,
 * et `dmesg-oom.txt` corrobore. Seules les lignes attribuables à un moteur de
 * `criteres.conteneurs` comptent : un hôte partagé tue aussi des processus qui
 * ne sont pas mesurés, et un kill anonyme ne prouve rien sur un moteur.
 */
export function sourcesOom(execution, criteres) {
  const moteurs = new Map();
  for (const cle of ['es', 'surch', 'surch_restaure']) {
    for (const nom of criteres.conteneurs?.[cle] || []) moteurs.set(nom, cle);
  }
  const nomsTries = [...moteurs.entries()].sort((gauche, droite) => droite[0].length - gauche[0].length);
  const moteurDe = (texte) => {
    const valeur = String(texte ?? '');
    if (!valeur) return null;
    if (moteurs.has(valeur)) return valeur;
    for (const [nom] of nomsTries) if (valeur.includes(nom)) return nom;
    return null;
  };
  const estIngestion = (phase) => correspondPhase(phase, criteres.c1.oom_kill_phases_ingestion);
  // review-fix3 F2 : un kill pendant un palier d'étouffement est rapporté.
  const estRapportee = (phase) => correspondPhase(phase, criteres.c1.oom_kill_phases_rapportees);

  const inspect = [];
  const erreursNdjson = [];
  const cheminInspect = join(execution.dossier, 'oom.jsonl');
  const brutInspect = lireTexte(cheminInspect);
  (brutInspect ?? '').split('\n').forEach((ligne, index) => {
    if (!ligne.trim()) return;
    let entree;
    try {
      entree = JSON.parse(ligne);
    } catch {
      erreursNdjson.push(`${cheminInspect}: ligne ${index + 1} illisible`);
      return;
    }
    if (!entree || typeof entree !== 'object' || Array.isArray(entree)) {
      erreursNdjson.push(`${cheminInspect}: ligne ${index + 1} illisible (objet attendu)`);
      return;
    }
    const conteneur = moteurDe(entree.container);
    const tue = entree.oom_killed === true || Number(entree.exit_code) === 137;
    if (!conteneur || !tue) return;
    const rapportee = estRapportee(entree.phase);
    inspect.push({
      conteneur,
      moteur: moteurs.get(conteneur),
      phase: entree.phase ?? null,
      ingestion: !rapportee && estIngestion(entree.phase),
      etouffement: rapportee,
    });
  });

  // review-fix3 F2 : `dmesg --time-format=iso` horodate chaque ligne ; avec les
  // marqueurs de `phases.ndjson`, une ligne tombée dans une fenêtre
  // d'étouffement est rapportée, pas imputée au service. Une ligne sans
  // horodatage lisible garde la règle d'avant (imputée si elle nomme un moteur).
  const phases = lirePhasesAvecErreurs(execution.dossier);
  erreursNdjson.push(...phases.erreurs);
  const marqueurs = phases.marqueurs;
  const texteDmesg = lireTexte(join(execution.dossier, 'dmesg-oom.txt'));
  const dmesg = { present: texteDmesg !== null, attribuees: [], rapportees: [], ingestion: [], anonymes: 0, kills: 0, lignes: 0 };
  // analysis-a, défaut 3 : le noyau écrit trois lignes par kill ; on compte
  // les KILLS (`killsDmesg`), pas les lignes. Un kill est attribué par le nom
  // d'un conteneur mesuré dans ses lignes, sinon par son processus
  // (`criteres.processus` : `java` → ES, `surch-api` → surch).
  const processus = criteres.processus || { es: ['java'], surch: ['surch-api'] };
  const moteurDuProcessus = (nom) => {
    if (!nom) return null;
    for (const [cle, noms] of Object.entries(processus)) {
      if (Array.isArray(noms) && noms.some((candidat) => String(candidat).toLowerCase() === String(nom).toLowerCase())) return cle;
    }
    return null;
  };
  for (const kill of killsDmesg(texteDmesg ?? '')) {
    dmesg.kills += 1;
    dmesg.lignes += kill.lignes.length;
    const texte = kill.lignes.join('\n');
    const cleProcessus = moteurDuProcessus(kill.processus) ?? (/\bjava\b/.test(texte) ? 'es' : null);
    const conteneur = moteurDe(texte) || (cleProcessus ? (criteres.conteneurs?.[cleProcessus] || [])[0] || cleProcessus : null);
    if (!conteneur) {
      dmesg.anonymes += 1;
      continue;
    }
    const phase = phaseA(marqueurs, kill.t ?? horodatageDmesg(kill.lignes[0]));
    const extrait = { conteneur, moteur: moteurs.get(conteneur) ?? cleProcessus, processus: kill.processus, phase, lignes: kill.lignes.length, extrait: kill.lignes[kill.lignes.length - 1].slice(0, 200) };
    if (phase !== null && estRapportee(phase)) dmesg.rapportees.push(extrait);
    // Owner 05/12 (règle 4) : un OOM pendant l'ingestion est rapporté.
    else if (phase !== null && estIngestion(phase)) dmesg.ingestion.push(extrait);
    else dmesg.attribuees.push(extrait);
  }
  return { inspect, dmesg, inspect_present: brutInspect !== null, erreurs_ndjson: erreursNdjson };
}

function gatesC1(execution, criteres, memoire, nomVm = null) {
  const ingestion = ingestionSurch(execution);
  const controles = [];
  if (!ingestion) {
    // analysis-d (F-b) : un index surch RESTAURÉ (snap-source.json) n'a pas été
    // ingéré ici ; `rattacherIngestionRestauree` juge ce contrôle contre
    // l'exécution qui a pris le snapshot. Sans elle, il reste OPEN.
    controles.push(sous('ingestion', OPEN, { preuve: 'ni bulk-surch.json ni fair-ab/surch.json' }));
  } else {
    controles.push(
      sous('item_errors', (ingestion.item_errors ?? null) === criteres.c1.item_errors_max ? PASS : FAIL, {
        valeur: ingestion.item_errors,
        seuil: criteres.c1.item_errors_max,
        preuve: ingestion.source,
      }),
    );
    controles.push(
      sous('echecs_durs', (ingestion.hard_failures ?? null) === criteres.c1.hard_failures_max ? PASS : FAIL, {
        valeur: ingestion.hard_failures,
        seuil: criteres.c1.hard_failures_max,
        preuve: ingestion.source,
      }),
    );
    controles.push(
      sous('count', ingestion.count === ingestion.expected && ingestion.count !== null ? PASS : FAIL, {
        valeur: ingestion.count,
        seuil: ingestion.expected,
        preuve: ingestion.source,
      }),
    );
  }
  const surch = conteneur(memoire, criteres, 'surch');
  const oom = repartirOomKill(surch, criteres, nomVm);
  const phasesService = oom.phases_par_groupe ? oom.phases_par_groupe.service : oom.phases;
  controles.push(
    oom.service === null
      ? sous('oom_kill', OPEN, { preuve: 'oom_kill absent du sampler (conteneur surch)' })
      : sous('oom_kill', oom.service <= criteres.c1.oom_kill_delta_max ? PASS : FAIL, {
          valeur: oom.service,
          seuil: criteres.c1.oom_kill_delta_max,
          preuve: `memoire.json, conteneur surch, phases de service (${phasesService.join(', ') || 'aucune phase'})`,
        }),
  );
  // analysis-d (F-a) : palier de référence P3 (cap au-dessus du service),
  // étiqueté à part et toujours bloquant — même effet qu'avant la séparation.
  if (oom.phases_par_groupe && oom.phases_par_groupe.reference.length > 0) {
    controles.push(
      sous('oom_kill_reference', oom.reference <= criteres.c1.oom_kill_delta_max ? PASS : FAIL, {
        valeur: oom.reference,
        seuil: criteres.c1.oom_kill_delta_max,
        preuve: `memoire.json, conteneur surch, palier(s) de référence P3 (${oom.phases_par_groupe.reference.join(', ')})`,
        raison:
          oom.reference > criteres.c1.oom_kill_delta_max
            ? 'OOM au palier de référence, cap au-dessus du cap de service : bloquant comme un OOM de service (le moteur ne sert pas la charge avec plus de mémoire)'
            : undefined,
      }),
    );
  }
  // Ingestion sous le cap de service : rapporté, jamais décisif.
  controles.push(
    sous('oom_kill_ingestion', oom.ingestion === null ? NON_MESURE : RAPPORTE, {
      valeur: oom.ingestion,
      seuil: criteres.c1.oom_kill_delta_max,
      bloquant: criteres.c1.oom_kill_ingestion_bloquant === true,
      preuve: `memoire.json, phases ${(criteres.c1.oom_kill_phases_ingestion || []).join(', ')}`,
    }),
  );
  // review-fix3 F2 : paliers d'étouffement — attendus par construction, ils
  // fixent le plancher P3 ; rapportés, jamais imputés au service.
  if (typeof oom.etouffement === 'number' && oom.etouffement > 0) {
    controles.push(
      sous('oom_kill_etouffement', RAPPORTE, {
        valeur: oom.etouffement,
        preuve: `memoire.json, phases ${(criteres.c1.oom_kill_phases_rapportees || []).join(', ')}`,
        raison: 'OOM sur un palier d’étouffement : preuve du plancher P3, pas un OOM de service',
      }),
    );
  }
  // R18 : les autres sources d'OOM. Chacune n'est jugée que si elle existe —
  // l'échantillonneur reste la preuve principale, et un kill relevé ailleurs la
  // complète sans jamais la contredire. Un kill de service est bloquant, un kill
  // d'ingestion suit la règle owner (rapporté).
  const autres = sourcesOom(execution, criteres);
  // C1 porte sur surch (§0 « surch: oom_kill delta 0 ») : un kill d'ES est
  // rapporté, jamais imputé à surch (owner 05/12, règle 4).
  const estSurch = (entree) => entree.moteur !== 'es';
  if (autres.inspect_present) {
    const service = autres.inspect.filter((entree) => !entree.ingestion && !entree.etouffement && estSurch(entree));
    controles.push(
      sous('oom_kill_inspect', service.length > 0 ? FAIL : autres.inspect.length > 0 ? RAPPORTE : PASS, {
        valeur: autres.inspect,
        seuil: criteres.c1.oom_kill_delta_max,
        preuve: 'oom.jsonl (docker inspect .State.OOMKilled / exit 137)',
        raison:
          service.length > 0
            ? 'conteneur tué pendant une phase de service'
            : autres.inspect.length > 0
              ? 'kill(s) pendant l’ingestion, un palier d’étouffement, ou d’ES : rapporté(s), jamais imputé(s) au service surch'
              : undefined,
      }),
    );
  }
  if (autres.dmesg.present) {
    const rapportees = autres.dmesg.rapportees.length;
    const imputees = autres.dmesg.attribuees.filter(estSurch);
    const es = autres.dmesg.attribuees.filter((entree) => !estSurch(entree));
    const ingestion = autres.dmesg.ingestion.length;
    const rapporte = rapportees > 0 || ingestion > 0 || es.length > 0 || autres.dmesg.anonymes > 0;
    controles.push(
      sous('oom_dmesg', imputees.length > 0 ? FAIL : rapporte ? RAPPORTE : PASS, {
        valeur: imputees,
        rapportees: autres.dmesg.rapportees,
        ingestion: autres.dmesg.ingestion,
        es,
        kills: autres.dmesg.kills,
        lignes: autres.dmesg.lignes,
        seuil: 0,
        preuve: `dmesg-oom.txt (${autres.dmesg.kills} kill(s) sur ${autres.dmesg.lignes} ligne(s))`,
        raison:
          imputees.length > 0
            ? 'dmesg nomme un moteur surch mesuré, hors étouffement et hors ingestion'
            : rapporte
              ? [
                  rapportees > 0 ? `${rapportees} kill(s) horodaté(s) dans une fenêtre d’étouffement : rapporté(s)` : null,
                  ingestion > 0 ? `${ingestion} kill(s) pendant l’ingestion : rapporté(s) (owner 05/12)` : null,
                  es.length > 0 ? `${es.length} kill(s) d’ES : rapporté(s), jamais imputé(s) à surch` : null,
                  autres.dmesg.anonymes > 0 ? `${autres.dmesg.anonymes} kill(s) non attribuable(s) à un moteur : rapporté, jamais imputé` : null,
                ]
                  .filter(Boolean)
                  .join(' ; ')
              : undefined,
      }),
    );
  }
  // NDJSON strict (T1) : une ligne illisible dans phases.ndjson/oom.jsonl
  // laisse la preuve indécidable (OPEN), localisée fichier:ligne — jamais
  // absorbée en silence comme avant.
  if ((autres.erreurs_ndjson || []).length > 0) {
    controles.push(
      sous('preuves_ndjson', OPEN, {
        preuve: 'phases.ndjson, oom.jsonl',
        raison: autres.erreurs_ndjson.join(' ; '),
        details: autres.erreurs_ndjson.slice(0, 10),
      }),
    );
  }
  controles.push(controleSwap('swap', swapsDe(execution, surch, criteres, ['surch', 'surch_restaure']), criteres.c1.swap_max));
  return combiner('C1', 'Ingestion and scale (surch)', controles);
}

/**
 * Divergences de l'oracle lues contre le départage `oracle-ties.json`.
 *
 * analysis-b (VM B') : 50 divergences, dont 11 d'ordre top-level
 * (`hits.hits[*]._id`, départagées : ex aequo) et 39 sur des axes que
 * `oracle-ties.mjs` n'examine pas par construction (37 ordres `_msearch`
 * `responses[N].hits.hits[*]._id`, 1 bit de score, 1 cardinalité
 * d'agrégation). Comparer 11 requêtes à 50 divergences rendait C2 FAIL sans
 * qu'aucune preuve ne charge surch. Règle :
 *   - axe du départage (`criteres.c2.axes_oracle_ties`) départagé `ok` : couvert ;
 *   - axe du départage départagé en échec, ou absent du départage alors que
 *     l'axe est le sien : FAIL (un vrai désordre, ou un départage incomplet
 *     dans son propre périmètre — exec-rehearsal L2) ;
 *   - autre axe : NON EXAMINÉ par oracle-ties → OPEN (ni accord, ni échec).
 * Un rapport d'oracle sans liste détaillée garde l'ancienne lecture (compte).
 */
export function controleDivergencesOracle(rapportOracle, departage, criteres) {
  const divergences = rapportOracle.divergence_count;
  const seuil = criteres.c2.oracle_divergences_max;
  const axesDepartage = criteres.c2.axes_oracle_ties || ['hits.hits[*]._id'];
  const requetes = Array.isArray(departage.requetes) ? departage.requetes : [];
  const liste = Array.isArray(rapportOracle.divergences) ? rapportOracle.divergences : null;
  if (!liste || liste.length !== divergences) {
    // Lecture par compte (rapport sans détail) : règle exec-rehearsal (L2).
    const couvertes = requetes.length;
    const couverture = departage.ok === true && couvertes >= divergences;
    return sous('oracle_divergences', couverture ? PASS : FAIL, {
      valeur: divergences,
      seuil,
      preuve: `oracle-ties.json (${couvertes} requête(s) rejouée(s))`,
      exaquo: departage.exaquo ?? null,
      raison: couverture
        ? 'divergences d’ordre couvertes par un ex aequo'
        : departage.ok === true
          ? `${divergences - couvertes} divergence(s) non départagée(s) par oracle-ties.json (${couvertes}/${divergences})`
          : (departage.raison ?? 'départage en échec'),
      details: requetes.filter((requete) => requete.ok !== true).slice(0, 10),
    });
  }
  const nomRequete = (requete) => requete?.request ?? requete?.request_name ?? requete?.requete ?? null;
  const parNom = new Map(requetes.map((requete) => [nomRequete(requete), requete]));
  const couvertes = [];
  const enEchec = [];
  const nonExaminees = [];
  for (const divergence of liste) {
    const nom = divergence?.request_name ?? null;
    if (!axesDepartage.includes(divergence?.axis)) {
      nonExaminees.push(divergence);
      continue;
    }
    const requete = parNom.get(nom);
    if (requete && requete.ok === true) couvertes.push(divergence);
    else enEchec.push({ divergence, requete: requete ?? null });
  }
  // Ventilation des divergences non examinées par famille d'axe.
  const famille = (axe) => (/^responses\[\d+\]/.test(axe) ? 'msearch_ordre' : /score/i.test(axe) ? 'score' : /^aggregations\./.test(axe) ? 'agregation' : 'autre');
  const parFamille = nonExaminees.reduce((compte, divergence) => ({ ...compte, [famille(String(divergence.axis))]: (compte[famille(String(divergence.axis))] || 0) + 1 }), {});
  const ecartRelatif = (divergence) => {
    const [es, surch] = [Number(divergence.es_value), Number(divergence.surch_value)];
    return Number.isFinite(es) && Number.isFinite(surch) && es !== 0 ? Math.round(((surch - es) / es) * 10000) / 100 : null;
  };
  const details = {
    couvertes: couvertes.length,
    en_echec: enEchec.map(({ divergence, requete }) => ({ request_name: divergence.request_name, axis: divergence.axis, raison: requete ? (requete.raison ?? 'départage en échec') : 'absente du départage' })).slice(0, 10),
    non_examinees: parFamille,
    exemples_non_examines: nonExaminees.slice(0, 5).map((divergence) => ({
      request_name: divergence.request_name,
      axis: divergence.axis,
      ...(ecartRelatif(divergence) === null ? {} : { es: divergence.es_value, surch: divergence.surch_value, ecart_relatif_pct: ecartRelatif(divergence) }),
    })),
  };
  const preuve = `oracle-*.json (${divergences} divergence(s)) + oracle-ties.json (${requetes.length} requête(s) rejouée(s))`;
  if (enEchec.length > 0) {
    return sous('oracle_divergences', FAIL, {
      valeur: divergences,
      seuil,
      preuve,
      exaquo: departage.exaquo ?? null,
      raison:
        `${enEchec.length} divergence(s) non départagée(s) par oracle-ties.json (${couvertes.length}/${couvertes.length + enEchec.length}) sur l’axe ${axesDepartage.join(', ')}` +
        (nonExaminees.length ? ` ; ${nonExaminees.length} autre(s) hors de son périmètre, non examinée(s)` : ''),
      details,
    });
  }
  if (nonExaminees.length > 0) {
    return sous('oracle_divergences', OPEN, {
      valeur: divergences,
      seuil,
      preuve,
      exaquo: departage.exaquo ?? null,
      raison:
        `${nonExaminees.length} divergence(s) sur des axes que oracle-ties n’examine pas (${Object.entries(parFamille).map(([cle, n]) => `${cle} ${n}`).join(', ')}) : ` +
        `ni accord ni échec démontré ; ${couvertes.length} divergence(s) d’ordre couverte(s) par un ex aequo`,
      details,
    });
  }
  return sous('oracle_divergences', PASS, {
    valeur: divergences,
    seuil,
    preuve,
    exaquo: departage.exaquo ?? null,
    raison: 'divergences d’ordre couvertes par un ex aequo',
    details,
  });
}

/**
 * Écarts de parité ES → surch imputables à surch. `api-full/resume.json`
 * (`causes`, replay.mjs) classe chaque écart sur pièce : `defautIdentique` et
 * `coherenceIdentique` sont le même défaut des deux côtés (non imputé, owner
 * 05/12 règle 4), `ecartEsSurch` et `coherenceDivergente` sont des écarts. Sans
 * ce classement : un flux de RÉFÉRENCE tronqué, ou un cas qui diverge déjà
 * entre ES et ES′ (stabilite.json), n'est pas imputé à surch.
 */
export function ecartsParite(parite, resume, stabilite, captures = null) {
  const echecs = Array.isArray(parite?.failures) ? parite.failures : [];
  const causes = resume?.causes;
  const enLatence = (echec) => latenceDe(echec, captures);
  if (causes && typeof causes === 'object') {
    const imputesBruts = [...(causes.ecartEsSurch || []), ...(causes.coherenceDivergente || [])];
    const nonImputes = [...(causes.defautIdentique || []), ...(causes.coherenceIdentique || [])];
    const classes = new Set([...imputesBruts, ...nonImputes].map((entree) => entree.id));
    // Un écart que le classement ne cite pas reste imputé (le doute profite à la porte).
    const oublies = echecs.filter((echec) => !classes.has(echec.id));
    const candidats = [...imputesBruts, ...oublies];
    // analysis-d (F-c) : un délai client dépassé côté surch n'est pas un écart de
    // contenu ; il sort des imputés vers `latence` (jamais un accord). Le détail
    // (durée, délai) se lit sur l'écart de parite.json, plus complet que `causes`.
    const parId = new Map(echecs.map((echec) => [echec.id, echec]));
    const latence = candidats.map((entree) => enLatence(parId.get(entree.id) ?? entree)).filter(Boolean);
    const idsLatence = new Set(latence.map((entree) => entree.id));
    return { imputes: candidats.filter((entree) => !idsLatence.has(entree.id)), non_imputes: nonImputes, latence, source: 'api-full/resume.json (causes)' };
  }
  const instables = new Set((Array.isArray(stabilite?.failures) ? stabilite.failures : []).map((echec) => echec.id));
  const imputes = [];
  const nonImputes = [];
  const latence = [];
  for (const echec of echecs) {
    const referenceTronquee = echec.category === 'flux.tronque' && /référence/.test(String(echec.message ?? ''));
    const lent = referenceTronquee ? null : enLatence(echec);
    if (referenceTronquee || instables.has(echec.id)) nonImputes.push(echec);
    else if (lent) latence.push(lent);
    else imputes.push(echec);
  }
  return { imputes, non_imputes: nonImputes, latence, source: 'api-full/parite.json + stabilite.json' };
}

/**
 * analysis-d (F-c) : un écart de parité est-il un délai client dépassé côté surch
 * alors que la référence a répondu ? Deux preuves, l'une suffit :
 *   - la catégorie `latence` posée par compare.mjs (rapports produits après le
 *     correctif) ;
 *   - un `flux.tronque` côté surch (« flux surch tronqué », rapports antérieurs)
 *     dont la capture surch est un délai dépassé (statut 0, durée ≥ délai du cas,
 *     `timeoutMs` explicite s'il est posé) et dont la capture de référence est une
 *     réponse complète.
 * Une référence coupée garde sa règle (non imputée, OPEN) : rien ne change pour
 * les rapports de la VM C. Rend `{id, category: 'latence', ms, timeout_ms,
 * delai_explicite, reference_status, reference_ms, reclasse_depuis?}` ou `null`.
 */
export function latenceDe(echec, captures = null) {
  if (!echec || typeof echec !== 'object') return null;
  if (echec.category === 'latence') {
    const detail = echec.latence || {};
    return { id: echec.id, category: 'latence', message: echec.message ?? null, ms: detail.ms ?? null, timeout_ms: detail.timeout_ms ?? null, delai_explicite: detail.delai_explicite ?? null, reference_status: detail.reference_status ?? null, reference_ms: detail.reference_ms ?? null };
  }
  if (echec.category !== 'flux.tronque' || /référence/.test(String(echec.message ?? ''))) return null;
  const casDe = (capture) => (Array.isArray(capture?.cases) ? capture.cases.find((cas) => cas?.id === echec.id) : null);
  const surch = casDe(captures?.surch);
  const reference = casDe(captures?.reference);
  const delai = delaiClientDepasse(surch);
  if (delai === null || !reference || reference.truncated === true || !(typeof reference.status === 'number' && reference.status > 0)) return null;
  return {
    id: echec.id,
    category: 'latence',
    message: `délai client dépassé côté surch : ${surch.ms} ms ≥ ${delai} ms ; référence ${reference.status} en ${reference.ms ?? '?'} ms — contenu non comparé`,
    ms: surch.ms,
    timeout_ms: delai,
    delai_explicite: Number.isFinite(surch.timeoutMs) && surch.timeoutMs > 0,
    reference_status: reference.status,
    reference_ms: typeof reference.ms === 'number' ? reference.ms : null,
    reclasse_depuis: 'flux.tronque',
  };
}

/**
 * C4, parité restaurée (run-d, analysis-c F3) : même règle de non-imputation
 * que la voie de repli de C2 (`ecartsParite` sans `causes`). Un flux de
 * RÉFÉRENCE tronqué (es-1 coupé par le délai client) ne dit rien de l'index
 * restauré : l'écart n'est pas imputé à la restauration. Tout autre écart
 * l'est. Sans écart imputé, la parité restaurée reste OPEN (non démontrée),
 * jamais PASS.
 */
export function ecartsRestaure(compare) {
  const echecs = Array.isArray(compare?.failures) ? compare.failures : [];
  const imputes = [];
  const nonImputes = [];
  const latence = [];
  for (const echec of echecs) {
    const referenceTronquee = echec?.category === 'flux.tronque' && /référence/.test(String(echec?.message ?? ''));
    // analysis-d (F-c) : la catégorie `latence` de compare.mjs (délai client
    // dépassé côté surch, référence complète) n'est pas un écart de contenu de
    // l'index restauré : rapportée à part, la porte reste OPEN (jamais PASS).
    // Un ancien « flux surch tronqué » reste imputé (aucune capture relue ici).
    const lent = echec?.category === 'latence' ? latenceDe(echec) : null;
    if (referenceTronquee) nonImputes.push(echec);
    else if (lent) latence.push(lent);
    else imputes.push(echec);
  }
  return { imputes, non_imputes: nonImputes, latence };
}

/** Contrôle `latence` (C2, C4) : constat rapporté, porte OPEN, jamais PASS. */
const controleLatence = (latence, preuve) =>
  sous('latence', OPEN, {
    valeur: latence.length,
    seuil: 0,
    preuve,
    details: latence.slice(0, 10).map(({ id, ms, timeout_ms, delai_explicite, reference_status, reference_ms, reclasse_depuis }) => ({ id, ms, timeout_ms, delai_explicite, reference_status, reference_ms, ...(reclasse_depuis ? { reclasse_depuis } : {}) })),
    raison:
      `${latence.length} cas sans réponse surch dans le délai client (statut 0, durée ≥ délai${latence.some((entree) => entree.delai_explicite) ? ' du cas' : ' par défaut du rejeu'}) alors que la référence a répondu : ` +
      `${latence.map((entree) => `${entree.id} ${entree.ms ?? '?'} ms ≥ ${entree.timeout_ms ?? '?'} ms (référence ${entree.reference_ms ?? '?'} ms)`).join(', ')} — ` +
      'constat de latence (analysis-d F-c), distinct d’un écart de contenu ; parité de ce(s) cas non démontrée',
  });

/**
 * Barrière des journaux backend (C2 « 0 unexpected backend log error ») : une
 * erreur du backend branché sur ES n'est pas imputée à surch (owner 05/12,
 * règle 4 ; analysis-b : 14 jobs bulk ES en « Request timed out » pendant la
 * passe es-2). `details` est tronqué (8 entrées) par journaux.mjs : une erreur
 * vue côté surch suffit à FAIL ; des erreurs vues côté ES seul laissent C2
 * OPEN (le reste des erreurs n'est pas attribué, jamais PASS).
 */
export function controleJournaux(resume, criteres) {
  if (!resume) return sous('journaux', OPEN, { preuve: 'api-full/resume.json absent' });
  const journaux = resume.journaux;
  if (!journaux) return sous('journaux', OPEN, { preuve: 'barrière des journaux non exercée (resume.journaux = null)' });
  if (journaux.ok === true) return sous('journaux', PASS, { valeur: true, seuil: true, preuve: 'api-full/resume.json' });
  const regles = criteres.c2.journaux_conteneurs || { surch: ['surch'], es: ['es-backend'] };
  const cote = (nom) => {
    const bas = String(nom ?? '').toLowerCase();
    if ((regles.surch || []).some((motif) => bas.includes(String(motif).toLowerCase()))) return 'surch';
    if ((regles.es || []).some((motif) => bas.includes(String(motif).toLowerCase()))) return 'es';
    return 'inconnu';
  };
  const details = Array.isArray(journaux.details) ? journaux.details : [];
  const parCote = details.reduce((compte, detail) => ({ ...compte, [cote(detail.conteneur)]: (compte[cote(detail.conteneur)] || 0) + 1 }), {});
  const collecte = Array.isArray(journaux.collecte) ? journaux.collecte : [];
  const valeur = { ok: false, erreurs: journaux.autres ?? null, transport: journaux.transport ?? null, details_vus: details.length, par_cote: parCote, collecte: collecte.length };
  // Le doute profite à la porte : une erreur d'un conteneur non reconnu, ou
  // des erreurs sans aucun détail pour les attribuer, sont imputées.
  const sansDetail = details.length === 0 && ((journaux.autres ?? 0) > 0 || (journaux.transport ?? 0) > 0);
  if ((parCote.surch || 0) > 0 || (parCote.inconnu || 0) > 0 || sansDetail) {
    return sous('journaux', FAIL, { valeur, seuil: true, preuve: 'api-full/resume.json', raison: 'erreur(s) du backend surch, d’un conteneur non attribuable, ou sans détail dans les journaux' });
  }
  return sous('journaux', OPEN, {
    valeur,
    seuil: true,
    preuve: 'api-full/resume.json',
    raison:
      collecte.length > 0 && details.length === 0
        ? 'collecte des journaux en échec : barrière non franchie, rien d’imputable à surch'
        : `erreurs vues côté ES seul (${parCote.es || 0} sur ${details.length} détail(s) relevé(s), ${journaux.autres ?? '?'} erreur(s) au total) : non imputées à surch, barrière non démontrée`,
  });
}

function gatesC2(execution, criteres) {
  const controles = [];
  const rapportOracle = oracle(execution);
  const interrompu = rapport(execution, 'oracle-aborted.json');
  const departage = rapport(execution, 'oracle-ties.json');
  if (interrompu) {
    // R9 : un oracle interrompu (classe T) ne prouve rien et ne condamne rien.
    controles.push(
      sous('oracle', OPEN, {
        preuve: 'oracle-aborted.json — classe T, oracle interrompu (relance à faire)',
        valeur: interrompu.rc ?? null,
        essais: interrompu.essais ?? null,
        raison: interrompu.raison ?? null,
      }),
    );
  } else if (!rapportOracle) {
    controles.push(sous('oracle', OPEN, { preuve: 'oracle-*.json absent' }));
  } else {
    controles.push(
      sous('oracle_requetes', rapportOracle.total_requests === criteres.c2.oracle_total_requests ? PASS : FAIL, {
        valeur: rapportOracle.total_requests,
        seuil: criteres.c2.oracle_total_requests,
        preuve: 'oracle-*.json',
      }),
    );
    controles.push(
      sous('oracle_ignorees', rapportOracle.skipped_count === criteres.c2.oracle_skipped_max ? PASS : FAIL, {
        valeur: rapportOracle.skipped_count,
        seuil: criteres.c2.oracle_skipped_max,
        preuve: 'oracle-*.json',
      }),
    );
    const divergences = rapportOracle.divergence_count ?? null;
    if (divergences === null) {
      controles.push(sous('oracle_divergences', OPEN, { preuve: 'divergence_count absent de oracle-*.json' }));
    } else if (divergences <= criteres.c2.oracle_divergences_max) {
      controles.push(sous('oracle_divergences', PASS, { valeur: divergences, seuil: criteres.c2.oracle_divergences_max, preuve: 'oracle-*.json' }));
    } else if (!departage) {
      // R1 : `b1_oracle` ne rend que des `_id`, sans score. Une divergence
      // d'ordre ne peut pas être tranchée ici : elle reste ouverte jusqu'au
      // départage d'`oracle-ties.mjs`.
      controles.push(
        sous('oracle_divergences', OPEN, {
          valeur: divergences,
          seuil: criteres.c2.oracle_divergences_max,
          preuve: 'oracle-*.json',
          raison: 'divergences à départager par oracle-ties.json (ex aequo, R1)',
          details: (rapportOracle.divergences || []).slice(0, 10),
        }),
      );
    } else {
      controles.push(controleDivergencesOracle(rapportOracle, departage, criteres));
    }
  }

  const stabilite = execution.apiFull?.stabilite;
  // R1 : ES contre lui-même (deux exécutions identiques) peut diverger sur
  // l'ordre d'un ex aequo. Ce n'est pas une preuve contre surch : OPEN, classe T.
  controles.push(
    stabilite
      ? sous('es_vs_es', stabilite.ok === true ? PASS : OPEN, {
          valeur: stabilite.failures?.length ?? null,
          seuil: 0,
          classe: stabilite.ok === true ? null : 'T',
          preuve: 'api-full/stabilite.json',
          raison: stabilite.ok === true ? null : 'ES contre ES′ diverge seul : instabilité, pas un écart de parité',
        })
      : sous('es_vs_es', OPEN, { preuve: 'api-full/stabilite.json absent' }),
  );
  const parite = execution.apiFull?.parite;
  const resume = execution.apiFull?.resume;
  if (!parite) controles.push(sous('es_vs_surch', OPEN, { preuve: 'api-full/parite.json absent' }));
  else if (parite.ok === true) controles.push(sous('es_vs_surch', PASS, { valeur: parite.failures?.length ?? 0, seuil: 0, preuve: 'api-full/parite.json' }));
  else {
    // analysis-b : `agg_post_sex_lastname` > 120 s sur ES, ES′ ET surch (flux de
    // référence tronqué) faisait échouer C2 ; c'est un défaut des deux moteurs.
    // analysis-d (F-c) : un délai client dépassé côté surch seul (référence
    // complète) est une latence, pas un écart de contenu : contrôle `latence`.
    const ecarts = ecartsParite(parite, resume, stabilite, { reference: execution.captures['api-full-es-1'], surch: execution.captures['api-full-surch'] });
    const latence = ecarts.latence || [];
    const raisonOuverte = [
      ecarts.non_imputes.length > 0
        ? `${ecarts.non_imputes.length} écart(s) vu(s) côté ES seul ou sur les deux moteurs (${ecarts.non_imputes.map((entree) => entree.id).join(', ')}) : non imputé(s) à surch, parité de ce(s) cas non démontrée`
        : null,
      latence.length > 0 ? `${latence.length} cas en latence (${latence.map((entree) => entree.id).join(', ')}) : contenu non comparé, voir le contrôle « latence »` : null,
    ]
      .filter(Boolean)
      .join(' ; ');
    controles.push(
      sous('es_vs_surch', ecarts.imputes.length > 0 ? FAIL : OPEN, {
        valeur: ecarts.imputes.length,
        non_imputes: ecarts.non_imputes.map((entree) => ({ id: entree.id, category: entree.category, message: entree.message })),
        seuil: 0,
        preuve: `api-full/parite.json, classés par ${ecarts.source}`,
        raison:
          ecarts.imputes.length > 0
            ? `${ecarts.imputes.length} écart(s) ES/surch imputable(s) à surch : ${ecarts.imputes.slice(0, 5).map((entree) => entree.id).join(', ')}`
            : raisonOuverte || 'parite.json en échec sans écart listé : parité non démontrée',
      }),
    );
    if (latence.length > 0) controles.push(controleLatence(latence, `api-full/parite.json + captures api-full/{es-1,surch} (${ecarts.source})`));
  }
  controles.push(controleJournaux(resume, criteres));

  const cinq = cinqCentDetail(execution);
  controles.push(
    cinq.imputes === null
      ? sous('http_5xx', OPEN, { preuve: 'aucune capture HTTP surch' })
      : sous('http_5xx', cinq.imputes <= criteres.c3.http_5xx_max ? PASS : FAIL, { valeur: cinq.imputes, partages: cinq.partages, es: cinq.es, seuil: criteres.c3.http_5xx_max, preuve: 'captures HTTP surch (5xx vus aussi côté ES non imputés)' }),
  );
  return combiner('C2', 'Parity at full scale', controles);
}

function gatesC3(execution, criteres) {
  const controles = [];
  const charges = ['load-es.json', 'load-surch.json', 'load-surch-restored.json']
    .map((nom) => ({ nom, rapport: rapport(execution, nom) }))
    .filter((entree) => entree.rapport);
  if (charges.length === 0) controles.push(sous('charges', OPEN, { preuve: 'aucun load-*.json' }));
  // Owner du 05/12 : une erreur vue des DEUX côtés n'est pas imputée à surch.
  // La charge ES de la même exécution sert de base ; sans elle, la porte est
  // ouverte plutôt que de charger surch d'erreurs qui ne sont pas les siennes.
  const base = rapport(execution, 'load-es.json');
  const baseRecherche = base?.search?.all?.errors ?? null;
  const baseLien = base?.link?.all?.errors ?? null;
  // analysis-b (VM B') : la charge ES a été tuée par T_LOAD (pas de
  // load-es.json) et C3 restait OPEN alors que surch avait 0 erreur. Avec 0
  // erreur brute côté surch, l'imputé max(0, surch − ES) vaut 0 quelle que soit
  // la base : PASS, avec la base manquante signalée. Une erreur brute > 0 sans
  // base reste OPEN (on ne sait pas si ES l'aurait vue aussi).
  const impute = (brut, reference) => {
    if (typeof brut !== 'number') return null;
    if (brut === 0) return 0;
    if (typeof reference !== 'number') return null;
    return Math.max(0, brut - reference);
  };
  const avertissements = [];
  for (const { nom, rapport: charge } of charges) {
    const brutRecherche = charge.search?.all?.errors ?? null;
    const brutLien = charge.link?.all?.errors ?? null;
    const recherche = nom === 'load-es.json' ? 0 : impute(brutRecherche, baseRecherche);
    const lien = nom === 'load-es.json' ? 0 : impute(brutLien, baseLien);
    const sansBase = (reference, valeurImputee) => nom !== 'load-es.json' && typeof reference !== 'number' && valeurImputee === 0;
    for (const [type, valeurImputee, brut, reference, seuil] of [
      ['recherche', recherche, brutRecherche, baseRecherche, criteres.c3.search_errors_max],
      ['lien', lien, brutLien, baseLien, criteres.c3.link_errors_max],
    ]) {
      const baseManquante = sansBase(reference, valeurImputee);
      if (baseManquante) avertissements.push(`${nom} ${type} : base ES absente, 0 erreur surch (imputé 0)`);
      controles.push(
        sous(`${type}_${nom}`, valeurImputee === null ? OPEN : valeurImputee <= seuil ? PASS : FAIL, {
          valeur: valeurImputee,
          brut_surch: brut,
          brut_es: nom === 'load-es.json' ? 0 : reference,
          seuil,
          preuve: nom,
          ...(baseManquante ? { base_es_absente: true, avertissement: true } : {}),
          raison:
            valeurImputee === null
              ? `base ES absente : ${brut} erreur(s) brute(s) dans ${nom}, imputation impossible`
              : baseManquante
                ? `base ES absente (load-es.json) : 0 erreur surch, imputé max(0, 0 − ES) = 0`
                : undefined,
        }),
      );
    }
  }
  const cinq = cinqCentDetail(execution);
  controles.push(
    cinq.imputes === null
      ? sous('http_5xx', SANS_OBJET, { preuve: 'aucune capture HTTP surch sur cette exécution' })
      : sous('http_5xx', cinq.imputes <= criteres.c3.http_5xx_max ? PASS : FAIL, { valeur: cinq.imputes, partages: cinq.partages, es: cinq.es, seuil: criteres.c3.http_5xx_max, preuve: 'captures HTTP surch (5xx vus aussi côté ES non imputés)' }),
  );
  const porte = combiner('C3', 'Errors under load', controles);
  if (avertissements.length) porte.avertissements = avertissements;
  return porte;
}

/**
 * Normalise les deux schémas de délai de restauration (R12) : le
 * `bench.restore.v1` de run-b.sh et l'ancien de run-a.sh
 * (`restored_count` / `restore_ms` / `restore_to_first_query_ms`). Tout champ
 * non fini reste `null` : jamais une comparaison `undefined === undefined` qui
 * se lirait PASS.
 */
export function normaliserRestauration(brut) {
  if (!brut || typeof brut !== 'object') return null;
  const fini = (valeurBrute) => (typeof valeurBrute === 'number' && Number.isFinite(valeurBrute) ? valeurBrute : null);
  const count = fini(brut.count) ?? fini(brut.restored_count);
  const expected = fini(brut.expected) ?? fini(brut.expected_count);
  const wall = fini(brut.wall_s) ?? (fini(brut.restore_ms) === null ? null : fini(brut.restore_ms) / 1000);
  const premiere = fini(brut.first_query_ms) ?? fini(brut.restore_to_first_query_ms);
  const totalBrut = fini(brut.total_s);
  const total =
    totalBrut ??
    (wall === null ? null : premiere === null ? wall : Math.round((wall + premiere / 1000) * 1000) / 1000);
  const schema = typeof brut.schema === 'string' ? brut.schema : brut.restore_ms !== undefined ? 'run-a.sh (legacy)' : null;
  return { schema, count, expected, wall_s: wall, first_query_ms: premiere, total_s: total };
}

function gatesC4(execution, criteres, nom = null) {
  const controles = [];
  const restauration = normaliserRestauration(rapport(execution, 'restore-timing.json'));
  if (!restauration) {
    controles.push(sous('restauration', OPEN, { preuve: 'restore-timing.json absent' }));
  } else {
    // Le compte n'est exigé exact que si l'attendu est connu : sinon OPEN.
    controles.push(
      restauration.count === null || restauration.expected === null
        ? sous('count_restaure', OPEN, {
            valeur: restauration.count,
            seuil: restauration.expected,
            preuve: 'restore-timing.json',
            raison: restauration.count === null ? 'compte restauré absent' : 'compte attendu absent : exactitude non démontrable',
          })
        : sous('count_restaure', restauration.count === restauration.expected ? PASS : FAIL, {
            valeur: restauration.count,
            seuil: restauration.expected,
            preuve: 'restore-timing.json',
          }),
    );
    controles.push(
      compare('delai', restauration.total_s, criteres.c4.restore_wall_plus_first_query_max_s, 'max', 'restore-timing.json (restauration + première requête)'),
    );
  }
  const charge = rapport(execution, 'load-surch-restored.json');
  controles.push(
    charge
      ? sous('erreurs_sous_charge', erreursCharge(charge) === criteres.c4.erreurs_sous_charge_max ? PASS : FAIL, {
          valeur: erreursCharge(charge),
          seuil: criteres.c4.erreurs_sous_charge_max,
          preuve: 'load-surch-restored.json',
        })
      : sous('erreurs_sous_charge', OPEN, { preuve: 'load-surch-restored.json absent' }),
  );
  const compareRestaure = execution.apiRestored?.compare;
  if (nom === 'a') {
    // review-fix3 F1 (4) : VM A ne rejoue pas le catalogue HTTP (même raison que
    // C2) ; la parité sur l'index restauré est prouvée sur VM B.
    controles.push(
      sous('parite_restaure', SANS_OBJET, {
        preuve: 'VM A ne rejoue pas le catalogue HTTP (§4) : parité restaurée prouvée sur VM B',
        valeur: compareRestaure ? (compareRestaure.ok === true) : null,
      }),
    );
  } else {
    if (!compareRestaure) controles.push(sous('parite_restaure', OPEN, { preuve: 'api-restored/compare.json absent' }));
    else if (compareRestaure.ok === true) controles.push(sous('parite_restaure', PASS, { valeur: compareRestaure.failures?.length ?? 0, seuil: 0, preuve: 'api-restored/compare.json' }));
    else {
      // run-d (analysis-c F3) : un flux de référence tronqué n'est pas imputé à
      // la restauration (même règle que C2) ; il laisse la porte OPEN.
      const ecarts = ecartsRestaure(compareRestaure);
      const raisonOuverte = [
        ecarts.non_imputes.length > 0
          ? `${ecarts.non_imputes.length} flux de référence tronqué(s) (${ecarts.non_imputes.map((entree) => entree.id).join(', ')}) : non imputé(s) à la restauration, parité de ce(s) cas non démontrée`
          : null,
        ecarts.latence.length > 0 ? `${ecarts.latence.length} cas en latence (${ecarts.latence.map((entree) => entree.id).join(', ')}) : contenu non comparé, voir le contrôle « latence »` : null,
      ]
        .filter(Boolean)
        .join(' ; ');
      controles.push(
        sous('parite_restaure', ecarts.imputes.length > 0 ? FAIL : OPEN, {
          valeur: ecarts.imputes.length,
          non_imputes: ecarts.non_imputes.map((entree) => ({ id: entree.id, category: entree.category, message: entree.message })),
          seuil: 0,
          preuve: 'api-restored/compare.json',
          raison:
            ecarts.imputes.length > 0
              ? `${ecarts.imputes.length} écart(s) imputable(s) à l'index restauré : ${ecarts.imputes.slice(0, 5).map((entree) => entree.id).join(', ')}`
              : raisonOuverte || 'compare.json en échec sans écart listé : parité restaurée non démontrée',
        }),
      );
      if (ecarts.latence.length > 0) controles.push(controleLatence(ecarts.latence, 'api-restored/compare.json (catégorie latence)'));
    }
  }
  return combiner('C4', 'S3 snapshot and restore', controles);
}

function gatesP1(execution, criteres) {
  const es = rapport(execution, 'load-es.json');
  const surch = rapport(execution, 'load-surch.json');
  const controles = [];
  const p95Es = es?.search?.all?.p95_ms ?? null;
  const p95Surch = surch?.search?.all?.p95_ms ?? null;
  const ratio = p95Es && p95Surch ? Math.round((p95Surch / p95Es) * 1000) / 1000 : null;
  controles.push(compare('ratio_toutes_formes', ratio, criteres.p1.ratio_toutes_formes_max, 'max', 'load-{es,surch}.json, search.all.p95_ms'));

  const formesEs = es?.search?.forms || {};
  const formesSurch = surch?.search?.forms || {};
  const comparables = Object.keys(formesEs).filter(
    (forme) =>
      formesSurch[forme] &&
      (formesEs[forme].count ?? 0) >= criteres.p1.formes_min_echantillons &&
      (formesSurch[forme].count ?? 0) >= criteres.p1.formes_min_echantillons,
  );
  if (comparables.length === 0) {
    // analysis-d (F-d) : le seuil reste `p1.formes_min_echantillons` ; criteres.json
    // ne porte aucune alternative par VM ou par rôle. La raison dit combien
    // d'échantillons chaque forme avait, sans rien relâcher.
    const communes = Object.keys(formesEs).filter((forme) => formesSurch[forme]);
    const echantillons = communes.map((forme) => Math.min(formesEs[forme].count ?? 0, formesSurch[forme].count ?? 0));
    const plusHaut = echantillons.length ? Math.max(...echantillons) : null;
    controles.push(
      sous('ratio_par_forme', OPEN, {
        preuve: `aucune forme avec ≥ ${criteres.p1.formes_min_echantillons} échantillons des deux côtés`,
        valeur: { formes_communes: communes.length, echantillons_max_par_forme: plusHaut },
        seuil: criteres.p1.formes_min_echantillons,
        raison: communes.length
          ? `${communes.length} forme(s) commune(s), au plus ${plusHaut} échantillon(s) par forme (< ${criteres.p1.formes_min_echantillons}) : ratio par forme non démontré ; criteres.json (p1) ne prévoit aucune alternative par VM`
          : 'aucune forme commune aux deux charges',
      }),
    );
  } else {
    const pires = comparables
      .map((forme) => ({ forme, ratio: Math.round((formesSurch[forme].p95_ms / formesEs[forme].p95_ms) * 1000) / 1000 }))
      .sort((a, b) => b.ratio - a.ratio);
    const hors = pires.filter((entree) => entree.ratio > criteres.p1.ratio_forme_max);
    controles.push(
      sous('ratio_par_forme', hors.length === 0 ? PASS : FAIL, {
        valeur: pires[0].ratio,
        seuil: criteres.p1.ratio_forme_max,
        preuve: `${comparables.length} formes ≥ ${criteres.p1.formes_min_echantillons} échantillons, pire : ${pires[0].forme}`,
        details: hors.slice(0, 10),
      }),
    );
  }
  const triOrdonne = controleTriOrdonne(execution, surch);
  controles.push(triOrdonne);
  const porteP1 = combiner('P1', 'Search latency, engine level', controles);
  // fix3 (addendum 2026-12-07, « Measurement conditions confirmed by surch ») :
  // un tri mono-champ retombé sur le chemin `_source` fausse la mesure (p95 vers
  // 3 s) sans aucune erreur. Le p95 mesuré n'est alors pas celui du candidat : P1
  // est OPEN, quel que soit le ratio — ni un PASS, ni un FAIL imputable à surch.
  if (triOrdonne.statut !== PASS) {
    porteP1.statut = OPEN;
    porteP1.raison = `tri ordonné non démontré (${triOrdonne.raison || triOrdonne.preuve}) : P1 OPEN, quel que soit le ratio`;
  }
  return porteP1;
}

/**
 * fix3, tâche 4 : `surch_field_sort_ordered_terms_total` doit avoir GRANDI pendant
 * la jambe surch mesurée. Deux sources, chacune suffisante, toutes deux exigées
 * quand elles sont présentes :
 *   - `ordered-sort.json` (runner) : relevé avant/après chaque jambe ;
 *   - `load-surch.json` → `driver_patch.ordered_sort.passes[]` (pilote) : relevé
 *     avant/après chaque passe ; chaque passe de RECHERCHE MESURÉE doit grandir.
 * Aucune source, ou une source qui ne grandit pas : OPEN.
 */
export function controleTriOrdonne(execution, chargeSurch) {
  const preuves = [];
  const defauts = [];
  const releve = rapport(execution, 'ordered-sort.json');
  if (releve && Array.isArray(releve.legs)) {
    const jambe = releve.legs.find((entree) => entree.leg === 'surch-load');
    if (!jambe) defauts.push('ordered-sort.json sans jambe surch-load');
    else if (jambe.grew !== true) {
      defauts.push(`ordered-sort.json : surch-load ${jambe.before ?? 'null'} → ${jambe.after ?? 'null'} (n'a pas grandi)`);
    } else preuves.push(`ordered-sort.json surch-load +${jambe.delta ?? jambe.after - jambe.before}`);
  }
  const passes = chargeSurch?.driver_patch?.ordered_sort?.passes;
  if (Array.isArray(passes)) {
    const mesurees = passes.filter((passe) => passe.kind === 'search' && passe.measured === true);
    if (mesurees.length === 0) defauts.push('load-surch.json : aucune passe de recherche mesurée relevée');
    else {
      const plates = mesurees.filter((passe) => passe.grew !== true);
      if (plates.length > 0) defauts.push(`load-surch.json : ${plates.length}/${mesurees.length} passe(s) mesurée(s) sans hausse du compteur`);
      else preuves.push(`load-surch.json : ${mesurees.length} passe(s) mesurée(s) en hausse`);
    }
  }
  if (preuves.length === 0 && defauts.length === 0) {
    return sous('tri_ordonne', OPEN, {
      preuve: 'ordered-sort.json et driver_patch.ordered_sort absents',
      raison: 'surch_field_sort_ordered_terms_total non relevé : le tri ordonné n’est pas démontré',
    });
  }
  if (defauts.length > 0) {
    return sous('tri_ordonne', OPEN, { preuve: [...preuves, ...defauts].join(' ; '), raison: defauts.join(' ; ') });
  }
  return sous('tri_ordonne', PASS, { preuve: preuves.join(' ; ') });
}

function gatesP2(execution, criteres) {
  const es = rapport(execution, 'load-es.json');
  const surch = rapport(execution, 'load-surch.json');
  const liensEs = es?.link?.rows_per_s ?? null;
  const liensSurch = surch?.link?.rows_per_s ?? null;
  const ratio = liensEs && liensSurch ? Math.round((liensSurch / liensEs) * 1000) / 1000 : null;
  return combiner('P2', 'Bulk-link throughput', [
    compare('ratio_lien', ratio, criteres.p2.ratio_min, 'min', 'load-{es,surch}.json, link.rows_per_s'),
  ]);
}

/**
 * P3 « besoin contre besoin » (owner du 05/12) : le plus petit cap avec lequel
 * chaque moteur sert la charge SANS erreur, mesuré par étouffement des deux
 * moteurs. Le palier 4 608 MiB est le cap de service lui-même ; les suivants
 * viennent des jambes d'étouffement. Un plancher non démontré n'est pas un
 * plancher : la porte reste OPEN.
 */
/**
 * review-fix3 F3 : normalise les deux schémas d'étouffement.
 *   - runners (run-a, run-b) : `{schema:"campaign-v1/squeeze", steps:[{cap_mib,
 *     status}], floor_mib, stopped_by}` ;
 *   - ancien `bench.squeeze.v1` : `{paliers:[{mib, ok}], floor_mib}` (statut =
 *     ok ? pass : fail), SANS cause d'arrêt — donc jamais un plancher encadré.
 * Rend `{paliers:[{mib, statut}], plancher, arret}`.
 */
export function normaliserEtouffement(brut) {
  if (!brut || typeof brut !== 'object') return null;
  const fini = (valeurBrute) => (typeof valeurBrute === 'number' && Number.isFinite(valeurBrute) ? valeurBrute : null);
  let paliers = [];
  if (Array.isArray(brut.steps)) {
    paliers = brut.steps
      .map((palier) => ({ mib: fini(palier?.cap_mib ?? palier?.mib), statut: typeof palier?.status === 'string' ? palier.status : null, from: palier?.from ?? null }))
      .filter((palier) => palier.mib !== null);
  } else if (Array.isArray(brut.paliers)) {
    paliers = brut.paliers
      .map((palier) => ({
        mib: fini(palier?.mib ?? palier?.cap_mib),
        statut: typeof palier?.status === 'string' ? palier.status : palier?.ok === true ? 'pass' : 'fail',
        from: palier?.from ?? null,
      }))
      .filter((palier) => palier.mib !== null);
  }
  return {
    schema: typeof brut.schema === 'string' ? brut.schema : null,
    paliers,
    plancher: fini(brut.floor_mib),
    arret: typeof brut.stopped_by === 'string' ? brut.stopped_by : null,
  };
}

/**
 * review-fix3 F3 : un plancher n'est démontré que s'il est ENCADRÉ. La descente
 * doit s'être arrêtée sur un échec (`fail`, ou `slow` : le palier n'a pas servi
 * la charge dans le délai) ou en bas de grille, et le palier immédiatement
 * inférieur de la grille doit exister en échec — sauf si le plancher est le bas
 * de la grille. Une échelle coupée (hold, échéance, palier invalide ou avorté)
 * ne donne qu'un majorant : OPEN. Sinon une échelle ES tronquée par sa fenêtre
 * de hold sous-estimerait le ratio surch/ES, au bénéfice de surch.
 */
export function plancherEncadre(etouffement, criteres, grilleMoteur = null) {
  // run-c : la grille peut être propre au moteur et à la VM (p3.grilles_par_vm).
  const grille = [...(grilleMoteur || criteres.p3.paliers_mib || [])].sort((a, b) => b - a);
  const regle = criteres.p3.plancher_encadre || {};
  const arretsConcluants = regle.arrets_concluants || ['fail', 'slow', 'grid_end'];
  const echecsDessous = regle.statuts_echec_dessous || ['fail', 'slow'];
  const { plancher, arret, paliers } = etouffement;
  if (plancher === null || plancher <= 0) return { ok: false, raison: 'floor_mib absent ou nul' };
  const palierPlancher = paliers.find((palier) => palier.mib === plancher);
  if (!palierPlancher || palierPlancher.statut !== 'pass') {
    return { ok: false, raison: `floor_mib ${plancher} MiB ne correspond à aucun palier « pass »` };
  }
  if (!arret || !arretsConcluants.includes(arret)) {
    return { ok: false, raison: `upper bound only (stopped_by=${arret ?? 'absent'})` };
  }
  const bas = grille.length > 0 ? grille[grille.length - 1] : null;
  if (bas !== null && plancher === bas) return { ok: true, raison: null };
  const index = grille.indexOf(plancher);
  const dessous = index >= 0 && index + 1 < grille.length ? grille[index + 1] : null;
  if (dessous === null) return { ok: false, raison: `upper bound only (stopped_by=${arret}, aucun palier de grille sous ${plancher} MiB)` };
  const palierDessous = paliers.find((palier) => palier.mib === dessous);
  if (!palierDessous) return { ok: false, raison: `upper bound only (stopped_by=${arret}, palier ${dessous} MiB non testé)` };
  if (!echecsDessous.includes(palierDessous.statut)) {
    return { ok: false, raison: `upper bound only (stopped_by=${arret}, palier ${dessous} MiB en « ${palierDessous.statut ?? 'inconnu'} », pas un échec)` };
  }
  return { ok: true, raison: null };
}

/**
 * analysis-a, défaut 1 : borne du ratio P3 dans la lecture la plus favorable à
 * surch. `minorant_surch_mib` : plus haut cap surch en échec (fail/slow) sous
 * son plus bas cap servi — le besoin surch est strictement au-dessus.
 * `majorant_es_mib` : plus HAUT cap où ES a servi la charge (pass ; à défaut,
 * le cap de service si `load-es.json` existe sans erreur) — le besoin ES est au
 * plus là, sans rien croire des paliers ES plus bas. `depasse` : le ratio vrai
 * (> minorant / majorant) dépasse alors forcément le seuil. `null` partout
 * quand une borne manque (ES qui n'a servi nulle part, surch sans échec).
 */
export function borneFavorable(es, surch, criteres, execution = null) {
  const echecs = criteres.p3.plancher_encadre?.statuts_echec_dessous || ['fail', 'slow'];
  const servis = (entree) => (entree.paliers || []).filter((palier) => palier.statut === 'pass').map((palier) => palier.mib);
  const servisSurch = servis(surch);
  const plusBasServiSurch = servisSurch.length ? Math.min(...servisSurch) : Infinity;
  const echecsSurch = (surch.paliers || []).filter((palier) => echecs.includes(palier.statut) && palier.mib < plusBasServiSurch).map((palier) => palier.mib);
  const minorant = echecsSurch.length ? Math.max(...echecsSurch) : null;
  const servisEs = servis(es);
  let majorant = servisEs.length ? Math.max(...servisEs) : null;
  let sourceEs = majorant === null ? null : `plus haut cap ES servi ${majorant} MiB (${es.nom})`;
  // run-c : quand l'échelle ES suit le protocole exigé (p3.plancher_valide : cache
  // vidé et compté au conteneur neuf à chaque palier), chaque « pass » est une
  // preuve : le besoin ES est au plus le PLUS BAS cap servi.
  if (es.protocoleValide === true && servisEs.length) {
    majorant = Math.min(...servisEs);
    sourceEs = `plus bas cap ES servi ${majorant} MiB, cache compté à chaque palier (${es.nom}, ${es.protocoleId})`;
  }
  if (majorant === null && execution) {
    const chargeEs = rapport(execution, 'load-es.json');
    const erreursEs = erreursCharge(chargeEs);
    const capService = Math.round((criteres.g0.memory_max_bytes ?? 0) / MIB) || null;
    if (chargeEs && erreursEs === 0 && capService) {
      majorant = capService;
      sourceEs = `cap de service ${capService} MiB servi par ES sans erreur (load-es.json)`;
    }
  }
  if (minorant === null || majorant === null) {
    return {
      ratio: null,
      depasse: false,
      minorant_surch_mib: minorant,
      majorant_es_mib: majorant,
      preuve: minorant === null ? 'aucun palier surch en échec : pas de minorant du besoin surch' : 'ES n’a servi la charge sur aucun cap mesuré : pas de majorant du besoin ES',
    };
  }
  const brut = minorant / majorant;
  return {
    ratio: Math.round(brut * 1000) / 1000,
    depasse: brut >= criteres.p3.ratio_max,
    minorant_surch_mib: minorant,
    majorant_es_mib: majorant,
    preuve: `besoin surch > ${minorant} MiB (échec à ${minorant}, ${surch.nom}) ; besoin ES ≤ ${majorant} MiB (${sourceEs}) ⇒ R_mem > ${Math.round(brut * 1000) / 1000}`,
  };
}

/**
 * run-c : exigence de protocole sur une échelle (p3.plancher_valide[vm][moteur]).
 * Rend `null` sans exigence, sinon `{ ok, raison, protocoleId }`.
 */
export function protocoleEtouffement(brut, exigence) {
  if (!exigence) return null;
  const protocoleId = typeof brut?.protocol_id === 'string' ? brut.protocol_id : null;
  const cache = brut?.cache_protocol || {};
  const manques = [];
  if (exigence.protocol_id && protocoleId !== exigence.protocol_id) manques.push(`protocol_id ${protocoleId ?? 'absent'} ≠ ${exigence.protocol_id}`);
  if (exigence.drop_applied_all && cache.drop_applied_all !== true) manques.push('drop_caches non appliqué à chaque palier');
  // Répétition (DROP_CACHES_DRY=1) : le vidage a suivi le chemin du runner sans
  // toucher /proc ; un tel plancher n'est jamais une mesure.
  if (exigence.drop_applied_all && Number(cache.steps_drop_simulated || 0) > 0) manques.push(`drop_caches simulé sur ${cache.steps_drop_simulated} palier(s) (répétition)`);
  if (exigence.aucun_moteur_au_vidage && cache.steps_with_engine_running_at_drop !== 0) manques.push('moteur en marche au vidage');
  return { ok: manques.length === 0, raison: manques.length ? `floor not valid (${manques.join(' ; ')}) : page cache not charged to the stepped container` : null, protocoleId };
}

function gatesP3(execution, criteres, nomVm = null) {
  const controles = [];
  const grilleDe = (moteur) => criteres.p3.grilles_par_vm?.[nomVm]?.[moteur] || criteres.p3.paliers_mib || [];
  const litPlancher = (moteur) => {
    const nom = `squeeze-${moteur}.json`;
    const grille = grilleDe(moteur);
    const brut = rapport(execution, nom);
    const etouffement = normaliserEtouffement(brut);
    if (!etouffement) return { nom, grille, plancher: null, paliers: [], raison: `${nom} absent : plancher ${moteur} non démontré` };
    const { plancher, paliers } = etouffement;
    const protocole = protocoleEtouffement(brut, criteres.p3.plancher_valide?.[nomVm]?.[moteur]);
    const base = { nom, grille, paliers, protocoleValide: protocole ? protocole.ok : null, protocoleId: protocole?.protocoleId ?? null };
    if (plancher === null || plancher <= 0) {
      return { ...base, plancher: null, raison: `${nom} : floor_mib absent ou nul` };
    }
    if (grille.length > 0 && !grille.includes(plancher)) {
      return { ...base, plancher: null, raison: `${plancher} MiB hors grille d'étouffement (${grille.join(', ')})` };
    }
    if (protocole && !protocole.ok) return { ...base, plancher: null, majorant: plancher, arret: etouffement.arret, raison: `${nom} : ${protocole.raison}` };
    const encadre = plancherEncadre(etouffement, criteres, grille);
    if (!encadre.ok) return { ...base, plancher: null, majorant: plancher, arret: etouffement.arret, raison: `${nom} : ${encadre.raison}` };
    return { ...base, plancher, arret: etouffement.arret, raison: null };
  };
  const es = litPlancher('es');
  const surch = litPlancher('surch');
  for (const [moteur, entree] of [
    ['es', es],
    ['surch', surch],
  ]) {
    controles.push(
      entree.plancher === null
        ? sous(`plancher_${moteur}`, OPEN, { preuve: entree.nom, raison: entree.raison, majorant_mib: entree.majorant ?? null, stopped_by: entree.arret ?? null })
        : sous(`plancher_${moteur}`, PASS, { valeur: entree.plancher, unite: 'MiB', preuve: entree.nom, stopped_by: entree.arret ?? null }),
    );
  }
  const ratio = es.plancher !== null && surch.plancher !== null ? Math.round((surch.plancher / es.plancher) * 1000) / 1000 : null;
  // exec-rehearsal (L1, 10k) : un plancher au bas de la grille (`grid_end`)
  // n'a aucun palier en échec dessous ; c'est un majorant du besoin réel.
  // Côté ES, il SOUS-estime le ratio surch/ES au bénéfice de surch : le
  // ratio n'est pas décidé (OPEN). Côté surch, il le SUR-estime : un PASS
  // reste prudent, un FAIL ne l'est pas (OPEN). À 10k, les deux moteurs
  // tenaient 1024 MiB : ratio 1 → FAIL, sans rien mesurer.
  const basDe = (entree) => (entree.grille.length > 0 ? Math.min(...entree.grille) : null);
  const basGrilleEs = basDe(es);
  const basGrilleSurch = basDe(surch);
  const preuveRatio = 'floor_mib surch / floor_mib ES (besoin contre besoin)';
  const ratioControle = compare('ratio_planchers', ratio, criteres.p3.ratio_max, 'max', preuveRatio);
  // analysis-a, défaut 1 : quand le ratio mesuré n'est pas décidable (plancher
  // ES au bas de la grille, plancher non encadré, ES non étouffé), la lecture
  // la plus FAVORABLE à surch borne déjà le ratio par en dessous :
  //   besoin surch > plus haut cap surch en échec (fail/slow) — minorant ;
  //   besoin ES ≤ plus haut cap où ES a servi la charge (le cap de service
  //   4608 MiB prouvé par la jambe de charge) — majorant le plus large, qui ne
  //   fait aucune confiance aux paliers ES plus bas (A : l'étouffement ES n'a
  //   jamais stressé ES, cache de pages non chargé au nouveau cgroup).
  // Si minorant surch / majorant ES dépasse déjà le seuil, aucun plancher ES
  // compatible avec les mesures ne fait passer P3 : FAIL, pas OPEN.
  const bornes = borneFavorable(es, surch, criteres, execution);
  if (ratio !== null && basGrilleEs !== null && es.plancher === basGrilleEs) {
    controles.push(
      bornes.depasse
        ? sous('ratio_planchers', FAIL, { valeur: bornes.ratio, ratio_mesure: ratio, seuil: criteres.p3.ratio_max, preuve: bornes.preuve, bornes, raison: `plancher ES au bas de la grille (${basGrilleEs} MiB) mais lecture la plus favorable à surch déjà > ${criteres.p3.ratio_max} : ${bornes.preuve}` })
        : sous('ratio_planchers', OPEN, { valeur: ratio, seuil: criteres.p3.ratio_max, preuve: preuveRatio, bornes, raison: `plancher ES au bas de la grille (${basGrilleEs} MiB, aucun palier en échec dessous) : majorant seulement, le ratio favoriserait surch` }),
    );
  } else if (ratio !== null && basGrilleSurch !== null && surch.plancher === basGrilleSurch && ratioControle.statut === FAIL) {
    controles.push(sous('ratio_planchers', OPEN, { valeur: ratio, seuil: criteres.p3.ratio_max, preuve: preuveRatio, raison: `plancher surch au bas de la grille (${basGrilleSurch} MiB) : besoin réel inconnu sous ce palier, ratio ${ratio} n'est qu'un majorant` }));
  } else if (ratio === null && bornes.depasse) {
    // Un plancher non démontré (OPEN plus haut, laissé tel quel) ne retient
    // pas un FAIL déjà acquis dans la lecture favorable : FAIL l'emporte.
    controles.push(sous('ratio_planchers', FAIL, { valeur: bornes.ratio, seuil: criteres.p3.ratio_max, preuve: bornes.preuve, bornes, raison: `plancher(s) non démontré(s), mais lecture la plus favorable à surch déjà > ${criteres.p3.ratio_max} : ${bornes.preuve}` }));
  } else {
    controles.push(ratioControle);
  }
  // Les paliers mesurés doivent être ceux de la grille : un cap inventé ne
  // prouve pas le besoin.
  for (const entree of [es, surch]) {
    const paliers = (entree.paliers || []).map((palier) => palier.mib).filter((mib) => typeof mib === 'number');
    if (paliers.length === 0) continue;
    const hors = paliers.filter((mib) => !entree.grille.includes(mib));
    controles.push(
      sous(`grille_${entree.nom}`, hors.length === 0 ? PASS : FAIL, {
        valeur: paliers,
        seuil: entree.grille,
        preuve: entree.nom,
        raison: hors.length === 0 ? undefined : `paliers hors grille : ${hors.join(', ')}`,
      }),
    );
  }
  const porte = combiner('P3', 'Owner target: 2x less memory (need against need)', controles);
  porte.valeurs = {
    plancher_es_mib: es.plancher,
    plancher_surch_mib: surch.plancher,
    r_mem: ratio,
    // Lecture la plus favorable à surch (R_mem > r_mem_minorant).
    r_mem_minorant: bornes.ratio,
    // Vrai quand le FAIL de P3 vient de la borne (ratio mesuré indécidable).
    borne_decisive: controles.some((controle) => controle.nom === 'ratio_planchers' && controle.statut === FAIL && controle.bornes !== undefined),
    minorant_surch_mib: bornes.minorant_surch_mib,
    majorant_es_mib: bornes.majorant_es_mib,
    protocole_es: es.protocoleValide === null ? null : { valide: es.protocoleValide, protocol_id: es.protocoleId },
  };
  return porte;
}

/**
 * P4 (owner du 05/12) : surch doit indexer au moins aussi vite qu'ES au profil
 * client de production — 30 requêtes en vol × 500 docs, un seul moteur à la
 * fois. Ni mode parallèle, ni lot réduit côté ES ne valent preuve.
 */
function gatesP4(execution, criteres, nom = null) {
  const controles = [];
  if (nom === 'a') {
    // review-fix3 F1 (4) : le chargeur de fair-ab (série, lots de 10 000) n'est
    // pas le profil client de production 30 × 500 exigé par l'owner (critère 3).
    // P4 se décide sur VM B ; les débits série de A sont cités, pas jugés.
    const serieEs = execution.fairAb?.es?.index_doc_s ?? null;
    const serieSurch = execution.fairAb?.surch?.index_doc_s ?? null;
    const porte = combiner('P4', 'Indexing throughput (production client profile)', [
      sous('profil_production', SANS_OBJET, {
        preuve: 'VM A : ingestion série fair-ab (10k docs par _bulk), hors profil 30 × 500 — P4 décidé sur VM B',
        valeur: { index_doc_s_es: serieEs, index_doc_s_surch: serieSurch },
        informatif: true,
      }),
    ]);
    porte.valeurs = { docs_per_s_es: null, docs_per_s_surch: null, ratio: null, serie_index_doc_s_es: serieEs, serie_index_doc_s_surch: serieSurch };
    return porte;
  }
  const es = rapport(execution, 'bulk-es.json');
  const surch = rapport(execution, 'bulk-surch.json');
  const attenduMode = criteres.p4.mode_ingestion || 'sequential';
  for (const [moteur, entree] of [
    ['es', es],
    ['surch', surch],
  ]) {
    if (!entree) {
      controles.push(sous(`ingestion_${moteur}`, OPEN, { preuve: `bulk-${moteur}.json absent` }));
      continue;
    }
    controles.push(
      sous(`mode_${moteur}`, entree.ingest_mode === attenduMode ? PASS : FAIL, {
        valeur: entree.ingest_mode ?? null,
        seuil: attenduMode,
        preuve: `bulk-${moteur}.json, ingest_mode`,
        raison: entree.ingest_mode === attenduMode ? undefined : `ingestion « ${entree.ingest_mode ?? 'non déclarée'} » au lieu de « ${attenduMode} » : un seul moteur doit ingérer à la fois`,
      }),
    );
    const profil = entree.concurrency === criteres.p4.concurrency && entree.docs_per_request === criteres.p4.docs;
    controles.push(
      sous(`profil_${moteur}`, profil ? PASS : FAIL, {
        valeur: { concurrency: entree.concurrency ?? null, docs_per_request: entree.docs_per_request ?? null },
        seuil: { concurrency: criteres.p4.concurrency, docs_per_request: criteres.p4.docs },
        preuve: `bulk-${moteur}.json`,
        raison: profil ? undefined : 'hors profil de production 30 × 500 : le débit ne prouve rien',
      }),
    );
    // Deux débits ne se comparent que si les deux moteurs ont réellement reçu
    // tous les documents : `parity_valid` (R14) est une condition, pas un bonus.
    const parite = entree.parity_valid;
    controles.push(
      parite === null || parite === undefined
        ? sous(`parite_${moteur}`, OPEN, { preuve: `bulk-${moteur}.json, parity_valid absent` })
        : sous(`parite_${moteur}`, parite === true ? PASS : FAIL, {
            valeur: parite,
            seuil: true,
            docs_deleted: entree.docs_deleted ?? null,
            retries: entree.retries ?? null,
            preuve: `bulk-${moteur}.json, parity_valid`,
            raison: parite === true ? undefined : 'ingestion non paritaire (documents supprimés ou lot rejoué) : débit non comparable',
          }),
    );
  }
  const debitEs = es?.docs_per_s ?? null;
  const debitSurch = surch?.docs_per_s ?? null;
  const ratio = debitEs && debitSurch ? Math.round((debitSurch / debitEs) * 1000) / 1000 : null;
  controles.push(
    compare('ratio_indexation', ratio, criteres.p4.ratio_min, 'min', 'bulk-surch.json / bulk-es.json, docs_per_s'),
  );
  const porte = combiner('P4', 'Indexing throughput (production client profile)', controles);
  porte.valeurs = { docs_per_s_es: debitEs, docs_per_s_surch: debitSurch, ratio };
  return porte;
}

const nombreFini = (valeurBrute) => {
  if (valeurBrute === null || valeurBrute === undefined || valeurBrute === '') return null;
  const nombre = Number(valeurBrute);
  return Number.isFinite(nombre) ? nombre : null;
};

/**
 * I2 (analysis-a, défaut 3) : l'octet disque de surch est celui de `du`
 * (`disk_mib`, écrit en texte par fair-ab), pas la ventilation par fichier
 * (`disk_bytes_total` = 17,3 Go sur A, déclarée invalide par fair-ab lui-même :
 * `disk_ventilation_valid=false`, écart 6 904 MiB). La ventilation n'est citée
 * que si fair-ab la déclare valide ; sinon sa raison est rapportée.
 */
export function disqueIndex(fairAbEs, fairAbSurch) {
  const esMib = nombreFini(fairAbEs?.disk_mib);
  const surchMib = nombreFini(fairAbSurch?.disk_mib);
  const ventilationValide = fairAbSurch?.disk_ventilation_valid === true;
  return {
    source: 'du (fair-ab disk_mib)',
    es_disk_mib: esMib,
    surch_disk_mib: surchMib,
    es_disk_bytes: esMib === null ? null : esMib * MIB,
    surch_disk_bytes: surchMib === null ? null : surchMib * MIB,
    surch_ventilation: fairAbSurch
      ? {
          valide: fairAbSurch.disk_ventilation_valid ?? null,
          total_bytes: ventilationValide ? (nombreFini(fairAbSurch.disk_bytes_total)) : null,
          raison: ventilationValide ? null : (fairAbSurch.disk_ventilation_reason ?? 'ventilation non déclarée valide'),
        }
      : null,
  };
}

/**
 * I3 (analysis-a, défaut 3) : octets du snapshot lus dans `snapshot.json`
 * (réponse `_snapshot` de surch : `snapshot.surch.bytes_uploaded` +
 * `bytes_reused`, durée = fin − début), `snapshot-timing.json` ne portant que
 * la durée (A) ou étant vide (B', bogue jq du harnais).
 */
export function snapshotInformatif(execution) {
  const minutage = rapport(execution, 'snapshot-timing.json');
  const brut = rapport(execution, 'snapshot.json');
  const snapshot = brut?.snapshot ?? brut;
  const surch = snapshot?.surch ?? {};
  const envoyes = nombreFini(surch.bytes_uploaded);
  const reutilises = nombreFini(surch.bytes_reused);
  // run-c (répétition L2) : `bytes` de snapshot-timing.json vient de
  // `stats.total.size_in_bytes`, que le GET `_snapshot` de surch ne rend pas :
  // 0 masquait les 7,4 Mo réellement envoyés. 0 n'est retenu que si surch ne
  // rapporte rien d'autre.
  const minute = nombreFini(minutage?.bytes);
  const rapporte = envoyes === null ? null : envoyes + (reutilises ?? 0);
  const octets = minute !== null && (minute > 0 || rapporte === null) ? minute : rapporte;
  const debut = nombreFini(snapshot?.start_time_in_millis);
  const fin = nombreFini(snapshot?.end_time_in_millis);
  const wallS = nombreFini(minutage?.wall_s) ?? (nombreFini(minutage?.snapshot_ms) === null ? null : nombreFini(minutage.snapshot_ms) / 1000) ?? (debut !== null && fin !== null ? Math.round(fin - debut) / 1000 : null);
  if (!minutage && !brut) return null;
  return {
    bytes: octets,
    wall_s: wallS,
    state: snapshot?.state ?? null,
    name: snapshot?.snapshot ?? minutage?.name ?? null,
    source: [octets !== null && octets === minute ? 'snapshot-timing.json' : envoyes !== null ? 'snapshot.json (surch.bytes_uploaded + bytes_reused)' : null, minutage ? 'snapshot-timing.json (durée)' : null].filter(Boolean).join(', ') || null,
  };
}

/**
 * I5 — `memory.peak` d'un conteneur. analysis-d (F-a) : quand le conteneur a
 * tourné un palier de RÉFÉRENCE P3 (cap 10240 MiB sur D), le pic du total est
 * celui de ce palier (cache de pages compris) et se comparerait à un pic ES pris
 * au cap de service. Le pic est alors lu sur les phases hors palier de référence
 * et hors étouffement, et la source est dite. Sans palier de référence : le
 * total, comme avant.
 */
export function picMemoire(conteneurSampler, criteres, nomVm, moteur) {
  if (!conteneurSampler) return { valeur: null, source: null };
  const phases = Object.entries(conteneurSampler.phases || {}).filter(([phase]) => phase !== 'total');
  const estReference = (phase) => phaseReference(phase, criteres, nomVm)?.moteur === moteur;
  if (!phases.some(([phase]) => estReference(phase))) return { valeur: conteneurSampler.total?.peak_max ?? null, source: 'total' };
  const estEtouffement = (phase) => correspondPhase(phase, criteres.c1?.oom_kill_phases_rapportees) || /squeeze/i.test(phase);
  const pics = phases.filter(([phase]) => !estReference(phase) && !estEtouffement(phase)).map(([, valeurs]) => valeurs?.peak_max).filter((valeurBrute) => typeof valeurBrute === 'number');
  return { valeur: pics.length ? Math.max(...pics) : null, source: 'phases hors palier de référence et hors étouffement' };
}

/** I1–I5 : informatifs, jamais décisifs. */
function informatifs(execution, memoire, criteres, nomVm = null) {
  const ingestion = ingestionSurch(execution);
  const fairAbEs = execution.fairAb?.es;
  const fairAbSurch = execution.fairAb?.surch;
  const surch = conteneur(memoire, criteres, 'surch');
  const restaure = conteneur(memoire, criteres, 'surch_restaure');
  const picEs = picMemoire(conteneur(memoire, criteres, 'es'), criteres, nomVm, 'es');
  const picSurch = picMemoire(surch, criteres, nomVm, 'surch');
  const capture = execution.captures['api-full-surch'] || execution.captures['api-full-es-1'];
  const cas = Array.isArray(capture?.cases) ? capture.cases.length : null;
  return {
    I1_indexation_docs_s: {
      serie_es: fairAbEs?.index_doc_s ?? null,
      surch: ingestion ? ingestion.docs_per_s : null,
      mode: ingestion ? ingestion.mode : null,
    },
    I2_index_octets: disqueIndex(fairAbEs, fairAbSurch),
    I3_snapshot: snapshotInformatif(execution),
    // R1/P3 : l'étouffement se lit par moteur (`squeeze-es.json`,
    // `squeeze-surch.json`) ; un seul fichier ne dirait rien du rapport.
    I4_squeeze: {
      es: rapport(execution, 'squeeze-es.json'),
      surch: rapport(execution, 'squeeze-surch.json'),
    },
    I5_memory_peak: {
      es_peak: picEs.valeur,
      surch_peak: picSurch.valeur,
      ...(picEs.source !== 'total' || picSurch.source !== 'total' ? { source_pics: { es: picEs.source, surch: picSurch.source } } : {}),
      surch_restaure_peak: restaure?.total?.peak_max ?? null,
      cas_http: cas,
    },
  };
}

/**
 * Valeurs chiffrées consolidées d'une exécution : c'est ce que `decision.md`
 * cite. Chaque valeur est `null` si sa preuve manque — jamais zéro par défaut.
 */
function mesures(execution, memoire, criteres) {
  const chargeEs = rapport(execution, 'load-es.json');
  const chargeSurch = rapport(execution, 'load-surch.json');
  const restauration = normaliserRestauration(rapport(execution, 'restore-timing.json'));
  const bulkEs = rapport(execution, 'bulk-es.json');
  const bulkSurch = rapport(execution, 'bulk-surch.json');
  return {
    anon_es_sous_charge: anonPhase(conteneur(memoire, criteres, 'es'), criteres.phases.es_sous_charge).valeur,
    anon_surch_index: anonPhase(conteneur(memoire, criteres, 'surch'), criteres.phases.surch_apres_indexation).valeur,
    anon_surch_load: anonPhase(conteneur(memoire, criteres, 'surch'), criteres.phases.surch_sous_charge).valeur,
    anon_surch_restored: anonPhase(conteneur(memoire, criteres, 'surch_restaure'), criteres.phases.surch_restaure_sous_charge).valeur,
    p95_es: chargeEs?.search?.all?.p95_ms ?? null,
    p95_surch: chargeSurch?.search?.all?.p95_ms ?? null,
    lien_es: chargeEs?.link?.rows_per_s ?? null,
    lien_surch: chargeSurch?.link?.rows_per_s ?? null,
    restore_s: restauration ? restauration.total_s : null,
    docs_per_s_es: bulkEs?.docs_per_s ?? null,
    docs_per_s_surch: bulkSurch?.docs_per_s ?? null,
    ingest_mode: bulkSurch?.ingest_mode ?? null,
    // analysis-a/b : le mode d'indexation est toujours dit, par VM (« mode non
    // déclaré » sortait dès que la VM retenue n'avait pas de bulk-*.json).
    indexation: modeIndexation(execution),
  };
}

/** Mode et débits d'indexation d'une exécution : profil 30 × 500 (bulk) ou série fair-ab. */
export function modeIndexation(execution) {
  const bulkEs = rapport(execution, 'bulk-es.json');
  const bulkSurch = rapport(execution, 'bulk-surch.json');
  if (bulkEs || bulkSurch) {
    const reference = bulkSurch || bulkEs;
    return {
      mode: `${reference.concurrency ?? '?'} in flight x ${reference.docs_per_request ?? '?'} docs, ${reference.ingest_mode ?? 'mode not declared'}`,
      es_docs_per_s: bulkEs?.docs_per_s ?? null,
      surch_docs_per_s: bulkSurch?.docs_per_s ?? null,
      source: 'bulk-{es,surch}.json',
    };
  }
  const fairEs = execution.fairAb?.es;
  const fairSurch = execution.fairAb?.surch;
  if (fairEs || fairSurch) {
    return { mode: 'serial _bulk of 10k docs (fair-ab), one engine at a time', es_docs_per_s: fairEs?.index_doc_s ?? null, surch_docs_per_s: fairSurch?.index_doc_s ?? null, source: 'fair-ab/{es,surch}.json' };
  }
  return null;
}

const idsPortes = () => ['G0', 'C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4'];

/** Rassemble portes et valeurs d'une exécution. */
export function evaluerExecution(nom, execution, criteres) {
  const memoire = rapport(execution, 'memoire.json');
  const gates = {};
  if (!execution.present) {
    for (const id of idsPortes()) {
      gates[id] = combiner(id, id, [sous('arbre', OPEN, { preuve: `results/${nom}/ absent` })]);
    }
    return { nom, present: false, gates, memoire: null, informatifs: null, ingestion: null, mesures: null, corpus_sha256: null };
  }
  gates.G0 = gatesG0(execution, criteres, memoire, nom);
  gates.C1 = gatesC1(execution, criteres, memoire, nom);
  // C2 (parité à l'échelle) n'est mesurée que là où le rejeu HTTP complet existe :
  // VM A ne le porte pas (§9, colonne « — »).
  gates.C2 = nom === 'a' ? { id: 'C2', libelle: 'Parity at full scale', statut: SANS_OBJET, controles: [sous('non_mesure', SANS_OBJET, { preuve: 'VM A ne rejoue pas le catalogue HTTP (§4)' })] } : gatesC2(execution, criteres);
  gates.C3 = gatesC3(execution, criteres);
  gates.C4 = gatesC4(execution, criteres, nom);
  gates.P1 = gatesP1(execution, criteres);
  gates.P2 = gatesP2(execution, criteres);
  gates.P3 = gatesP3(execution, criteres, nom);
  gates.P4 = gatesP4(execution, criteres, nom);
  return {
    nom,
    present: true,
    gates,
    memoire: memoire ? { conteneurs: Object.keys(memoire.conteneurs || {}), hote: Object.keys(memoire.hote || {}), ecart_max_observe_s: memoire.ecart_max_observe_s } : null,
    informatifs: informatifs(execution, memoire, criteres, nom),
    ingestion: ingestionSurch(execution),
    mesures: mesures(execution, memoire, criteres),
    corpus_sha256: empreinteCorpus(execution),
  };
}

/**
 * analysis-d (F-b) : la VM D ne réingère pas surch — son index est restauré du
 * snapshot pris par la VM C (`snap-source.json`, `surch_source: "restore"`, sans
 * bulk-surch.json ni fair-ab/surch.json). Rend `{snapshot, path, vm_indice}` pour
 * une telle exécution, `null` sinon (repli : surch ingéré sur place, jugé sur
 * place).
 */
export function sourceIngestionRestauree(brute) {
  if (!brute?.present) return null;
  const source = rapport(brute, 'snap-source.json');
  if (!source || source.surch_source !== 'restore' || typeof source.snapshot !== 'string' || !source.snapshot) return null;
  if (ingestionSurch(brute)) return null;
  const indice = /-([a-z][a-z0-9]*)$/.exec(source.snapshot)?.[1] ?? null;
  return { snapshot: source.snapshot, path: typeof source.path === 'string' ? source.path : null, vm_indice: indice };
}

/** Snapshot pris par une exécution : `snapshot-timing.json` (nom, chemin), sinon `snapshot.json`. */
function snapshotPris(brute) {
  if (!brute?.present) return null;
  const minutage = rapport(brute, 'snapshot-timing.json');
  const reponse = rapport(brute, 'snapshot.json');
  const nom = (typeof minutage?.snapshot === 'string' && minutage.snapshot) || (typeof reponse?.snapshot?.snapshot === 'string' && reponse.snapshot.snapshot) || null;
  return nom ? { snapshot: nom, path: typeof minutage?.base_path === 'string' ? minutage.base_path : null } : null;
}

/**
 * analysis-d (F-b) : C1 `ingestion` et P4 d'une exécution à index surch restauré.
 * Ils ne sont pas mesurés sur cette VM : SANS_OBJET avec la raison, et la mesure
 * fait foi sur l'exécution qui a pris le snapshot (même nom et même chemin), si
 * elle est dans ce verdict (`--vms=c,d`), présente et valide (G0 PASS) — ses
 * propres colonnes C1 et P4 portent alors la décision, sans recopie (une même
 * mesure ne compte jamais pour deux VM). Sinon (VM source absente, invalide, ou
 * autre snapshot) : OPEN, avec la raison — jamais une valeur inventée, jamais
 * un PASS par défaut. Modifie `executions` en place ; rend les notes à citer.
 */
export function rattacherIngestionRestauree(executions, brutes, criteres) {
  const notes = [];
  for (const execution of executions) {
    if (!execution.present) continue;
    const restauree = sourceIngestionRestauree(brutes[execution.nom]);
    if (!restauree) continue;
    const source = executions.find((autre) => {
      if (autre.nom === execution.nom || !autre.present) return false;
      const pris = snapshotPris(brutes[autre.nom]);
      return Boolean(pris) && pris.snapshot === restauree.snapshot && (!pris.path || !restauree.path || pris.path === restauree.path);
    });
    const attendue = source?.nom ?? restauree.vm_indice ?? '?';
    const preuve = `snap-source.json (surch_source=restore, ${restauree.snapshot}${restauree.path ? `, ${restauree.path}` : ''}) : surch non réingéré sur ${execution.nom}`;
    let defaut = null;
    if (!source) defaut = `exécution ${attendue} (qui a pris ce snapshot) absente de ce verdict (--vms=${attendue},${execution.nom})`;
    else if (source.gates?.G0?.statut !== PASS) defaut = `exécution ${source.nom} présente mais G0 ${source.gates?.G0?.statut ?? 'absent'} : sa mesure ne fait pas foi`;
    else if (!ingestionSurch(brutes[source.nom])) defaut = `exécution ${source.nom} sans bulk-surch.json ni fair-ab/surch.json`;
    const portesC1 = execution.gates.C1;
    const autresC1 = (portesC1?.controles || []).filter((controle) => controle.nom !== 'ingestion');
    const p4Base = execution.gates.P4;
    if (defaut) {
      const raison = `index surch restauré du snapshot ${restauree.snapshot} : ingestion jugée sur l'exécution qui l'a pris ; ${defaut}`;
      execution.gates.C1 = combiner('C1', portesC1?.libelle ?? 'Ingestion and scale (surch)', [sous('ingestion', OPEN, { preuve, source_vm: source?.nom ?? null, raison }), ...autresC1]);
      const controlesP4 = (p4Base?.controles || []).map((controle) => (controle.nom === 'ingestion_surch' ? sous('ingestion_surch', OPEN, { preuve, source_vm: source?.nom ?? null, raison }) : controle));
      execution.gates.P4 = { ...combiner('P4', p4Base?.libelle ?? 'Indexing throughput (production client profile)', controlesP4), valeurs: p4Base?.valeurs };
      notes.push(`${execution.nom} : C1 ingestion et P4 OPEN — ${raison}`);
      continue;
    }
    const ingestionSource = ingestionSurch(brutes[source.nom]);
    const controlesSource = (source.gates.C1?.controles || []).filter((controle) => ['item_errors', 'echecs_durs', 'count', 'ingestion'].includes(controle.nom));
    const statutSource = controlesSource.length ? combiner('C1', 'ingestion', controlesSource).statut : OPEN;
    const raison = `index surch restauré du snapshot ${restauree.snapshot} pris par ${source.nom} : ingestion et débit d'indexation mesurés sur ${source.nom}, décidés dans sa colonne (C1 ingestion ${statutSource}@${source.nom}, P4 ${source.gates.P4?.statut ?? OPEN}@${source.nom})`;
    execution.gates.C1 = combiner('C1', portesC1?.libelle ?? 'Ingestion and scale (surch)', [
      sous('ingestion', SANS_OBJET, {
        preuve,
        source_vm: source.nom,
        statut_source: statutSource,
        valeur_source: { item_errors: ingestionSource.item_errors, hard_failures: ingestionSource.hard_failures, count: ingestionSource.count, expected: ingestionSource.expected, source: `${source.nom}/${ingestionSource.source}` },
        raison,
      }),
      ...autresC1,
    ]);
    const p4 = combiner('P4', p4Base?.libelle ?? 'Indexing throughput (production client profile)', [
      sous('profil_production', SANS_OBJET, { preuve, source_vm: source.nom, statut_source: source.gates.P4?.statut ?? OPEN, raison }),
    ]);
    // Débit ES de cette VM : cité, jamais rapporté à un débit surch d'une autre VM.
    p4.valeurs = { docs_per_s_es: p4Base?.valeurs?.docs_per_s_es ?? null, docs_per_s_surch: null, ratio: null, source_vm: source.nom };
    execution.gates.P4 = p4;
    notes.push(`${execution.nom} : C1 ingestion et P4 lus sur ${source.nom} (surch restauré du snapshot ${restauree.snapshot}, non réingéré sur ${execution.nom})`);
  }
  return notes;
}

const DECISIVES = ['C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4'];

/** Portes non mesurées sur une VM par conception (même règle qu'`evaluerExecution`). */
const sansObjetParConception = (id, nom) => nom === 'a' && (id === 'P4' || id === 'C2');

/**
 * analysis-a, défaut 2 — bilan d'une cible P1/P2/P4 sur les VM ATTENDUES
 * (`criteres.vms` hors VM informatives et VM locale). §0 : « NO-GO if it fails
 * on both VMs ». Chaque VM attendue a un statut : celui de sa porte si elle est
 * présente et G0 PASS, `ABSENT` si son arbre manque, `INVALIDE` si G0 n'est pas
 * PASS ; SANS_OBJET (par mesure ou par conception) ne compte ni pour ni contre.
 * `partout` : toutes les VM restantes en FAIL (une VM absente, invalide ou OPEN
 * l'empêche) ; `desaccord` : FAIL et PASS à la fois.
 */
export function bilanCible(id, executions, criteres) {
  const informatives = criteres.vms_informatives || [];
  const attendues = (criteres.vms || executions.map((execution) => execution.nom)).filter((nom) => !informatives.includes(nom) && nom !== criteres.vm_locale);
  const parNom = new Map(executions.map((execution) => [execution.nom, execution]));
  const lignes = attendues
    .map((nom) => {
      const execution = parNom.get(nom);
      if (!execution || !execution.present) return { vm: nom, statut: sansObjetParConception(id, nom) ? SANS_OBJET : 'ABSENT' };
      if (execution.gates.G0?.statut !== PASS) return { vm: nom, statut: 'INVALIDE' };
      return { vm: nom, statut: execution.gates[id]?.statut ?? OPEN };
    })
    .filter((ligne) => ligne.statut !== SANS_OBJET);
  const statuts = lignes.map((ligne) => ligne.statut);
  const echec = statuts.includes(FAIL);
  const reussite = statuts.includes(PASS);
  return {
    echec,
    reussite,
    partout: lignes.length > 0 && statuts.every((statut) => statut === FAIL),
    tousPass: lignes.length > 0 && statuts.every((statut) => statut === PASS),
    desaccord: echec && reussite,
    vms: lignes.filter((ligne) => ligne.statut === FAIL).map((ligne) => ligne.vm),
    detail: lignes.map((ligne) => `${ligne.statut}@${ligne.vm}`).join(', '),
  };
}

/**
 * Statut consolidé par porte (colonne « Status » de decision.md), selon §0 :
 *   - C1–C4 et P3 : FAIL dès qu'une VM décisive échoue (« any C gate fails »,
 *     « P3 is not met ») ; OPEN si une preuve manque ou si aucune VM ne mesure ;
 *   - P1, P2, P4 (analysis-a, défaut 2) : sur les VM décisives présentes qui
 *     les mesurent, FAIL seulement si toutes échouent, PASS si toutes passent,
 *     OPEN sinon (A en FAIL et B OPEN : OPEN ; A et B en désaccord : OPEN). Une
 *     VM attendue ABSENTE n'entre pas dans cette colonne (elle est « absent »
 *     dans la sienne) ; c'est `decider` qui lui refuse le NO-GO de la cible ;
 *   - G0 : PASS dès qu'une exécution présente est saine.
 */
export function statutsGlobaux(executions, criteres, decisivesNoms) {
  const globalStatut = {};
  for (const id of DECISIVES) {
    if (id === 'P1' || id === 'P2' || id === 'P4') {
      const statuts = executions
        .filter((execution) => decisivesNoms.includes(execution.nom))
        .map((execution) => execution.gates[id].statut)
        .filter((statut) => statut !== SANS_OBJET);
      globalStatut[id] = statuts.length === 0 ? OPEN : statuts.every((statut) => statut === FAIL) ? FAIL : statuts.every((statut) => statut === PASS) ? PASS : OPEN;
      continue;
    }
    // Une porte SANS_OBJET sur une VM (parité restaurée sur A) ne vaut pas
    // PASS : si aucune VM décisive ne la mesure, elle reste OPEN.
    const portes = executions
      .filter((execution) => decisivesNoms.includes(execution.nom))
      .map((execution) => execution.gates[id])
      .filter((porte) => porte.statut !== SANS_OBJET);
    globalStatut[id] = portes.some((porte) => porte.statut === FAIL)
      ? FAIL
      : portes.some((porte) => porte.statut === OPEN)
        ? OPEN
        : portes.length === 0
          ? OPEN
          : PASS;
  }
  // G0 décrit l'hôte et la preuve, pas les cibles : elle se consolide sur toutes
  // les exécutions présentes. Dès qu'une VM présente est saine, G0 est prouvée
  // (les VM en échec sont déjà écartées par `vms_invalides`) ; si aucune ne
  // l'est, G0 échoue au lieu de rester ouverte.
  const portesG0 = executions.filter((execution) => execution.present).map((execution) => execution.gates.G0);
  globalStatut.G0 = portesG0.some((porte) => porte.statut === PASS)
    ? PASS
    : portesG0.some((porte) => porte.statut === FAIL)
      ? FAIL
      : OPEN;
  return globalStatut;
}

/** Avertissements des contrôles (`avertissement: true`) et des portes, par VM. */
export function avertissementsDe(executions) {
  const sortie = [];
  for (const execution of executions) {
    if (!execution.present) continue;
    for (const [id, porte] of Object.entries(execution.gates || {})) {
      for (const texte of porte.avertissements || []) sortie.push(`${id}@${execution.nom}: ${texte}`);
      for (const controle of porte.controles || []) {
        if (controle.avertissement === true && controle.statut === RAPPORTE) sortie.push(`${id}@${execution.nom} ${controle.nom}: ${controle.raison ?? controle.preuve}`);
      }
    }
  }
  return sortie;
}

/**
 * Décision globale (§0 « Outcome rule » revu par R2) :
 * - une VM dont G0 échoue est invalide : ses portes sont rapportées mais ne
 *   décident pas ;
 * - une VM informative (`vms_informatives`, L3 locale) est rapportée avec ses
 *   portes et ne décide jamais : un échec vu sur elle seule n'est pas un NO-GO ;
 * - GO : C1–C4 passent partout où mesurées, et P1–P4 passent sur toutes les VM
 *   décisives ;
 * - NO-GO : une porte C échoue, ou une cible P échoue sur toutes les VM ;
 * - INCONCLUSIVE : deux VM valides ne disent pas la même chose sur une même
 *   cible (R2 : jamais GO sur un désaccord), aucune VM valide, ou une porte
 *   décisive reste OPEN ;
 * - « NO-GO (memory target only) » quand P3 est la seule porte en échec.
 */
export function decider(executions, criteres) {
  const informatives = criteres.vms_informatives || [];
  const valides = executions.filter((execution) => execution.present && execution.gates.G0.statut === PASS);
  const invalides = executions.filter((execution) => execution.present && execution.gates.G0.statut !== PASS);
  // VM décisives : présentes, valides, non informatives.
  const decisives = valides.filter((execution) => !informatives.includes(execution.nom));
  // review-fix3 F1 (3) : VM configurées, présentes, non informatives, mais dont
  // G0 n'est pas PASS — elles bloquent tout GO.
  const g0NonValides = invalides.filter(
    (execution) => !informatives.includes(execution.nom) && execution.nom !== criteres.vm_locale,
  );
  const raisons = [];
  const echecs = [];
  const ouvertes = [];

  // Une VM configurée mais absente n'est pas « non concernée » : ses portes
  // restent OPEN (§0). Ni la VM locale ni les VMs informatives n'entrent ici.
  for (const execution of executions) {
    if (execution.present) continue;
    if (execution.nom === criteres.vm_locale || informatives.includes(execution.nom)) continue;
    ouvertes.push({ vm: execution.nom, porte: 'arbre', controles: [sous('arbre', OPEN, { preuve: `results/${execution.nom}/ absent` })] });
  }

  if (decisives.length === 0) {
    raisons.push(decisives.length === 0 && valides.length > 0 ? 'aucune VM décisive : toutes les VM valides sont informatives' : invalides.length ? 'aucune VM valide : G0 n’est pas PASS sur les exécutions présentes' : 'aucun arbre de résultats');
    for (const execution of invalides) raisons.push(`${execution.nom} : G0 ${execution.gates.G0.statut}`);
    for (const ouverte of ouvertes) raisons.push(`${ouverte.vm} : arbre absent`);
    return {
      reponse: 'INCONCLUSIVE',
      raisons,
      echecs,
      ouvertes,
      avertissements: avertissementsDe(executions),
      valides: [],
      invalides: invalides.map((execution) => execution.nom),
      informatives: valides.filter((execution) => informatives.includes(execution.nom)).map((execution) => execution.nom),
    };
  }

  for (const execution of decisives) {
    for (const id of DECISIVES) {
      const porte = execution.gates[id];
      if (porte.statut === FAIL) echecs.push({ vm: execution.nom, porte: id, controles: porte.controles.filter((controle) => controle.statut === FAIL) });
      if (porte.statut === OPEN) ouvertes.push({ vm: execution.nom, porte: id, controles: porte.controles.filter((controle) => controle.statut === OPEN) });
    }
  }

  // Les VM informatives sont citées, jamais comptées.
  const ecartsInformatifs = [];
  for (const execution of valides.filter((entree) => informatives.includes(entree.nom))) {
    for (const id of DECISIVES) {
      if (execution.gates[id].statut === FAIL) ecartsInformatifs.push(`${id}@${execution.nom}`);
    }
  }
  if (ecartsInformatifs.length) raisons.push(`VM informative(s) en échec, sans effet sur la décision : ${ecartsInformatifs.join(', ')}`);

  // R16 : le corpus de charge doit être le même fichier partout. Une empreinte
  // différente entre VM décisives rend les jambes incomparables (INCONCLUSIVE) ;
  // sur une VM informative, c'est une citation.
  const empreintes = new Map(valides.map((execution) => [execution.nom, execution.corpus_sha256 ?? null]));
  const lisible = ([nom, empreinte]) => `${nom}=${empreinte ? `${empreinte.slice(0, 12)}…` : 'absent'}`;
  const decisivesEmpreintes = [...empreintes].filter(([nom]) => decisives.some((execution) => execution.nom === nom));
  const informativesEmpreintes = [...empreintes].filter(([nom]) => !decisives.some((execution) => execution.nom === nom));
  const corpusDeReference = decisivesEmpreintes[0]?.[1] ?? null;
  const corpusDivergent = decisivesEmpreintes.some(([, empreinte]) => empreinte !== corpusDeReference);
  const messageCorpus = `corpus de charge différent entre VM décisives (R16) : ${decisivesEmpreintes.map(lisible).join(', ')} — les jambes ne mesurent pas la même charge`;
  const corpusInformatifDivergent = informativesEmpreintes.some(([, empreinte]) => empreinte !== corpusDeReference);
  if (corpusInformatifDivergent) {
    raisons.push(`corpus de charge différent sur VM informative (R16) : ${informativesEmpreintes.map(lisible).join(', ')} — sans effet sur la décision`);
  }

  const echecsC = echecs.filter((echec) => echec.porte.startsWith('C'));
  const echecsParPorte = (id) => echecs.filter((echec) => echec.porte === id);
  // R2 : une cible ne passe que si elle passe partout ; un désaccord entre VM
  // valides est une preuve contradictoire, donc INCONCLUSIVE — jamais un GO.
  // review-fix3 F1 (4) : une VM où la porte est SANS_OBJET (P4 et la parité
  // restaurée sur A) ne compte ni pour ni contre.
  // analysis-a, défaut 2 : « partout » se lit sur les VM ATTENDUES (§0 « NO-GO
  // if it fails on both VMs »), pas sur les seules VM décisives : une VM
  // attendue absente, ou présente avec la porte OPEN, empêche le NO-GO de la
  // cible (A seule ne décide pas P1).
  const bilan = (id) => bilanCible(id, executions, criteres);
  const bilanP1 = bilan('P1');
  const bilanP2 = bilan('P2');
  const bilanP4 = bilan('P4');
  // Lecture prudente du §0 (« When P3 is the only failing gate ») : un échec
  // sur UNE VM d'une autre porte (P1 sur A, B OPEN) ne décide pas la cible,
  // mais retire le libellé « memory target only » — lever P3 ne mènerait pas
  // à GO. Documenté dans les raisons.
  const seulsEchecsMemoire = echecs.length > 0 && echecs.every((echec) => echec.porte === 'P3');
  // Une exécution attendue mais absente laisse une porte ouverte : le verdict
  // n'est jamais GO sur un demi-dossier.
  const arbresManquants = ouvertes.filter((ouverte) => ouverte.porte === 'arbre');
  const cibleEnDesaccord = [
    ['P1', bilanP1],
    ['P2', bilanP2],
    ['P4', bilanP4],
  ]
    .filter(([, valeurBilan]) => valeurBilan.desaccord)
    .map(([id]) => id);

  let reponse;
  if (echecsC.length > 0) {
    reponse = 'NO-GO';
    raisons.push(`porte(s) C en échec : ${echecsC.map((echec) => `${echec.porte}@${echec.vm}`).join(', ')}`);
  } else if (cibleEnDesaccord.length > 0) {
    reponse = 'INCONCLUSIVE';
    raisons.push(`désaccord entre VM valides sur ${cibleEnDesaccord.join(', ')} : aucune des deux ne fait foi (R2)`);
  } else if (corpusDivergent) {
    reponse = 'INCONCLUSIVE';
    raisons.push(messageCorpus);
  } else if (g0NonValides.length > 0) {
    // review-fix3 F1 (3) : une VM configurée dont G0 n'est pas PASS (preuve
    // manquante ou invalide) n'est jamais écartée en silence. L'exclusion
    // prévue par le plan (l. 62, « or on the only valid VM under G0 ») est une
    // décision owner non prise : par défaut, ni GO ni NO-GO sur une cible P
    // jugée sur l'autre VM seule. Seul un échec C sur une VM valide (ci-dessus)
    // l'emporte.
    reponse = 'INCONCLUSIVE';
    raisons.push(
      `G0 non PASS sur VM configurée : ${g0NonValides.map((execution) => `${execution.nom} (G0 ${execution.gates.G0.statut})`).join(', ')} — relance ou décision owner (exclusion du plan l. 62 non ratifiée)`,
    );
  } else if (bilanP1.partout || bilanP2.partout || bilanP4.partout) {
    const cible = bilanP1.partout ? 'P1 (search latency)' : bilanP2.partout ? 'P2 (bulk-link throughput)' : 'P4 (indexing throughput)';
    const bilanRetenu = bilanP1.partout ? bilanP1 : bilanP2.partout ? bilanP2 : bilanP4;
    reponse = 'NO-GO';
    raisons.push(`${cible} échoue sur toutes les VM attendues qui la mesurent (${bilanRetenu.vms.join(', ')})`);
  } else if (seulsEchecsMemoire) {
    reponse = 'NO-GO (memory target only)';
    raisons.push(`P3 est la seule porte en échec (${echecsParPorte('P3').map((echec) => echec.vm).join(', ')}) : la cible « 2x moins de mémoire » n’est pas atteinte, l’owner peut la lever`);
    const restantes = ouvertes.filter((ouverte) => ouverte.porte !== 'P3');
    if (restantes.length) raisons.push(`si P3 était levée, resteraient OPEN : ${restantes.map((ouverte) => `${ouverte.porte}@${ouverte.vm}`).join(', ')} (pas un GO)`);
  } else if (echecsParPorte('P3').length > 0) {
    reponse = 'NO-GO';
    const autres = echecs.filter((echec) => echec.porte !== 'P3');
    raisons.push(`P3 (cible « 2x moins de mémoire ») non atteinte sur ${echecsParPorte('P3').map((echec) => echec.vm).join(', ')} : NO-GO sur la cible mémoire (§0 « or P3 is not met »)`);
    raisons.push(
      `libellé « memory target only » non retenu (lecture prudente du §0) : ${autres.map((echec) => `${echec.porte}@${echec.vm}`).join(', ')} en échec aussi — ` +
        'une cible P1/P2 qui n’échoue que sur une VM ne décide pas seule, mais lever P3 ne mènerait pas à GO',
    );
  } else if (arbresManquants.length > 0) {
    reponse = 'INCONCLUSIVE';
    raisons.push(`exécution(s) attendue(s) absente(s) : ${arbresManquants.map((ouverte) => ouverte.vm).join(', ')}`);
  } else if (ouvertes.length > 0) {
    reponse = 'INCONCLUSIVE';
    raisons.push(`porte(s) décisive(s) OPEN : ${ouvertes.map((ouverte) => `${ouverte.porte}@${ouverte.vm}`).join(', ')}`);
  } else {
    reponse = 'GO';
    raisons.push('C1–C4 passent là où elles sont mesurées, et P1–P4 passent sur les VM décisives');
  }
  // analysis-a, défaut 2 : une cible P qui échoue sur une VM sans échouer
  // partout est dite telle quelle, avec la règle qui l'empêche de décider.
  for (const [id, valeurBilan] of [
    ['P1', bilanP1],
    ['P2', bilanP2],
    ['P4', bilanP4],
  ]) {
    if (valeurBilan.echec && !valeurBilan.partout && !valeurBilan.desaccord) {
      raisons.push(`${id} : ${valeurBilan.detail} — §0 exige l’échec sur les deux VM : ${id} ne décide pas seule`);
    }
  }
  if (invalides.length) raisons.push(`exclue(s) pour G0 : ${invalides.map((execution) => `${execution.nom} (${execution.gates.G0.statut})`).join(', ')}`);
  return {
    reponse,
    raisons,
    echecs,
    ouvertes,
    avertissements: avertissementsDe(executions),
    valides: valides.map((execution) => execution.nom),
    invalides: invalides.map((execution) => execution.nom),
    decisives: decisives.map((execution) => execution.nom),
    informatives: valides.filter((execution) => informatives.includes(execution.nom)).map((execution) => execution.nom),
  };
}

const libelleStatut = (statut) => {
  if (statut === PASS) return 'PASS';
  if (statut === FAIL) return 'FAIL';
  if (statut === OPEN) return 'OPEN';
  if (statut === SANS_OBJET) return '—';
  if (statut === RAPPORTE) return 'RAPPORTE';
  return 'non mesuré';
};

const mib = (octets) => (typeof octets === 'number' ? Math.round(octets / MIB) : null);

/** `decision.md` au format du §9 du plan (en anglais). */
/**
 * run-d : résumé des requêtes réelles rejouées (realq-summary.json, comptes
 * seulement). Rapporté, jamais une porte : la classification est à ex aequo
 * près et l'échantillon ne couvre que les requêtes GET des journaux.
 */
export function resumeRealq(brute) {
  const resume = brute?.present ? rapport(brute, 'realq-summary.json') : null;
  if (!resume || typeof resume !== 'object') return null;
  if (resume.status && resume.status !== 'reported') return { status: resume.status };
  const classes = resume.classes?.unweighted || resume.classes || {};
  const nombre = (cle) => (typeof classes[cle] === 'number' ? classes[cle] : typeof classes[cle]?.n === 'number' ? classes[cle].n : 0);
  // analysis-d (F-e) : une réponse « identical » sur un corps que la production
  // a rejeté (422) ne dit rien d'une requête servie. Comptes seulement, par
  // statut de production (`classes_by_prod_status`, clés « 422 », « 200+422 »…) :
  // 422 seul, et 422 mêlé à un autre statut. Sans ventilation : null (dit n/a).
  const parStatut = resume.classes_by_prod_status;
  let identiques422 = null;
  let identiques422Mixtes = null;
  if (parStatut && typeof parStatut === 'object') {
    identiques422 = 0;
    identiques422Mixtes = 0;
    for (const [cle, classesStatut] of Object.entries(parStatut)) {
      const statuts = String(cle).split('+');
      if (!statuts.includes('422')) continue;
      const n = typeof classesStatut?.identical === 'number' ? classesStatut.identical : 0;
      if (statuts.length === 1) identiques422 += n;
      else identiques422Mixtes += n;
    }
  }
  return {
    status: resume.status || 'reported',
    compared: resume.coverage?.compared ?? null,
    planned: resume.coverage?.planned ?? null,
    identical: nombre('identical'),
    tie_tolerant: nombre('tie_order') + nombre('tie_boundary'),
    differences: ['order_diff', 'set_diff', 'total_only_diff', 'agg_diff'].reduce((somme, cle) => somme + nombre(cle), 0),
    errors_one_side: nombre('es_only_error') + nombre('surch_only_error'),
    identical_prod_422: identiques422,
    identical_prod_422_mixed: identiques422Mixtes,
  };
}

/**
 * run-d : sonde de l'agrégat non borné (agg-sonde-{es,surch}.json). Hors
 * parité et hors porte : le cas est rapporté dans « Not covered » avec les
 * pages reçues sous le plafond et la durée par page, jamais compté.
 */
export function resumeSondeAgg(brute) {
  if (!brute?.present) return null;
  const lire = (cote) => {
    const sonde = rapport(brute, `agg-sonde-${cote}.json`);
    if (!sonde || typeof sonde !== 'object') return null;
    return { status: sonde.status ?? null, complete: sonde.complete ?? null, pages: sonde.pages ?? null, ms_per_page: sonde.ms_per_page ?? null, cap_ms: sonde.cap_ms ?? null };
  };
  const es = lire('es');
  const surch = lire('surch');
  return es || surch ? { es, surch } : null;
}

export function decisionMarkdown(verdict, criteres) {
  // run-c : colonnes = VM attendues (criteres.vms, éventuellement --vms) + L3.
  const vms = [...new Set([...(criteres.vms || ['a', 'b']), criteres.vm_locale].filter(Boolean))];
  const titreVm = (nom) => (nom === criteres.vm_locale ? `${nom.toUpperCase()} (local)` : `VM ${nom.toUpperCase()}`);
  const executions = Object.fromEntries(verdict.executions.map((execution) => [execution.nom, execution]));
  const seuils = {
    G0: 'digests and corpus sha256, _count = N, app_cache delta = 0, 1 CPU / 4 608 MiB, steal p95 ≤ 10 %, MemAvailable ≥ 1 GiB, gap ≤ 10 s',
    C1: 'surch: 0 OOM kill, 0 item error, 0 hard failure, _count = N',
    C2: `17/17 oracle, 0 skipped, 0 divergence, 0 diff (lastName cardinality ≤ ${criteres.c2.cardinalite_ecart_relatif_max_pct} %)`,
    C3: '0 search error, 0 link error, 0 HTTP 5xx',
    C4: `_count = N, restore + first query ≤ ${Math.round(criteres.c4.restore_wall_plus_first_query_max_s / 60)} min, 0 error under load`,
    P1: `p95 ratio all forms ≤ ${criteres.p1.ratio_toutes_formes_max}, ≤ ${criteres.p1.ratio_forme_max} per form with ≥ ${criteres.p1.formes_min_echantillons} samples`,
    P2: `link rows/s ratio ≥ ${criteres.p2.ratio_min}`,
    P3: `surch squeeze floor / ES squeeze floor ≤ ${criteres.p3.ratio_max} (need against need, both floors measured)`,
    P4: `surch docs/s ≥ ES docs/s at ${criteres.p4.concurrency} in flight × ${criteres.p4.docs} docs, ${criteres.p4.mode_ingestion} ingestion`,
  };
  const lignes = [];
  // Candidat gelé : addendum-image-25eca75.md, dernière section (2026-12-07).
  const image = verdict.surch_image || {};
  const candidat = image.commit ? `surch ${image.commit.slice(0, 7)}${image.digest ? ` (image ${image.digest.slice(0, 15)}…)` : ''}` : 'surch (candidate image)';
  lignes.push(`# ${candidat} vs Elasticsearch 8.6.1 — decision (campaign v1)`);
  lignes.push('');
  lignes.push(`**Answer: ${verdict.reponse}**`);
  lignes.push('');
  lignes.push(verdict.raisons.join('; ') + '.');
  lignes.push('');
  lignes.push(`| Gate | ${vms.map(titreVm).join(' | ')} | Threshold | Status |`);
  lignes.push(`|---|${vms.map(() => '---|').join('')}---|---|`);
  for (const id of ['C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4', 'G0']) {
    const cellules = vms.map((nom) => {
      const execution = executions[nom];
      if (!execution || !execution.present) return 'absent';
      return libelleStatut(execution.gates[id].statut);
    });
    const globale = libelleStatut(verdict.globalStatut?.[id] ?? OPEN);
    lignes.push(`| ${id} | ${cellules.join(' | ')} | ${seuils[id]} | ${globale} |`);
  }
  lignes.push('');
  const memoire = verdict.memoire || {};
  const anon = (valeurBrute) => (valeurBrute === null || valeurBrute === undefined ? 'n/a' : `${mib(valeurBrute)} MiB`);
  lignes.push(
    `Memory (need against need): ES floor ${memoire.plancher_es_mib ?? 'n/a'} MiB | surch floor ${memoire.plancher_surch_mib ?? 'n/a'} MiB | R_mem ${memoire.r_mem ?? 'n/a'}` +
      (typeof memoire.r_mem_minorant === 'number'
        ? ` | most surch-favourable bound (VM ${String(memoire.r_mem_vm).toUpperCase()}): surch need > ${memoire.minorant_surch_mib} MiB, ES need ≤ ${memoire.majorant_es_mib} MiB ⇒ R_mem > ${memoire.r_mem_minorant}.`
        : '.'),
  );
  const vmDe = (groupe) => (memoire.vm_source?.[groupe] ? ` (VM ${memoire.vm_source[groupe].toUpperCase()})` : '');
  lignes.push(
    `Memory (anon max under load)${vmDe('anon')}: ES ${anon(memoire.es_anon)} | surch after indexing ${anon(memoire.surch_index)} | ` +
      `after restart ${anon(memoire.surch_restart)} | after restore ${anon(memoire.surch_restored)} ; ` +
      `memory.peak incl. cache ES ${anon(memoire.es_peak)} / surch ${anon(memoire.surch_peak)}${memoire.peak_vm ? ` (VM ${memoire.peak_vm.toUpperCase()})` : ''}.`,
  );
  const indexations = (memoire.indexation || [])
    .map((entree) => `VM ${entree.vm.toUpperCase()} (${entree.mode}) ES ${entree.es_docs_per_s ?? 'n/a'} / surch ${entree.surch_docs_per_s ?? 'n/a'} docs/s`)
    .join(' ; ');
  lignes.push(
    `Speed: search p95 all forms${vmDe('p95')} ES ${memoire.p95_es ?? 'n/a'} ms / surch ${memoire.p95_surch ?? 'n/a'} ms ; ` +
      `link${vmDe('lien')} ES ${memoire.lien_es ?? 'n/a'} / surch ${memoire.lien_surch ?? 'n/a'} rows/s ; ` +
      `indexing ${indexations || `${memoire.ingest_mode ?? 'mode not declared'} ES ${memoire.docs_per_s_es ?? 'n/a'} / surch ${memoire.docs_per_s_surch ?? 'n/a'} docs/s`}.`,
  );
  const snapshot = memoire.snapshot_bytes === null || memoire.snapshot_bytes === undefined
    ? 'snapshot n/a'
    : `snapshot ${memoire.snapshot_bytes} B (${(memoire.snapshot_bytes / 1e9).toFixed(2)} GB${memoire.snapshot_s ? `, ${memoire.snapshot_s} s` : ''}${memoire.snapshot_vm ? `, VM ${memoire.snapshot_vm.toUpperCase()}` : ''})`;
  lignes.push(
    `Disk and S3: index (du) ES ${memoire.disk_es_mib ?? 'n/a'} MiB / surch ${memoire.disk_surch_mib ?? 'n/a'} MiB ; ` +
      `${snapshot} ; restore ${memoire.restore_s ?? 'n/a'} s.`,
  );
  // Vocabulaire cache fermé (T3) : app_cache / os_page_cache uniquement.
  const cachesVm = (verdict.executions || []).filter((execution) => execution.present).map((execution) => {
    const controles = execution.gates.G0?.controles || [];
    const app = controles.find((controle) => controle.nom === 'app_cache');
    const os = controles.find((controle) => controle.nom === 'os_page_cache');
    const appTexte = app ? `${libelleStatut(app.statut)}${app.valeur !== null && app.valeur !== undefined ? ` (delta ${app.valeur})` : ''}` : 'n/a';
    return `VM ${execution.nom.toUpperCase()} app_cache ${appTexte} / os_page_cache ${os ? libelleStatut(os.statut) : 'n/a'}`;
  });
  if (cachesVm.length > 0) lignes.push(`Cache (closed vocabulary): ${cachesVm.join(' ; ')}.`);
  if ((verdict.avertissements || []).length) {
    lignes.push(`Warnings (reported, not gating): ${verdict.avertissements.join('; ')}.`);
  }
  const realqs = (verdict.executions || []).filter((execution) => execution.realq && execution.realq.status === 'reported');
  for (const execution of realqs) {
    const r = execution.realq;
    // analysis-d (F-e) : les « identical » sur des corps que la production rejette
    // (422) sont comptés, pour ne pas lire ce total comme des requêtes servies.
    const rejetees =
      typeof r.identical_prod_422 === 'number'
        ? ` (of which ${r.identical_prod_422} on bodies production rejected with 422` +
          (r.identical_prod_422_mixed ? `, ${r.identical_prod_422_mixed} on bodies production answered with 422 and another status` : '') +
          ')'
        : ' (422 breakdown n/a)';
    lignes.push(
      `Real queries (VM ${execution.nom.toUpperCase()}, reported, not gating): ${r.compared ?? 'n/a'} compared of ${r.planned ?? 'n/a'} planned ; ` +
        `${r.identical} identical${rejetees}, ${r.tie_tolerant} equal up to ties, ${r.differences} different, ${r.errors_one_side} error on one side only (realq-summary.json).`,
    );
  }
  lignes.push('');
  lignes.push(
    (realqs.length
      ? 'Not covered: production POST /search and POST /agg bodies (71.6 % of search traffic, absent from the access logs: the real-query sample is GET-based only); '
      : 'Not covered: production traffic mix (synthetic form mix, no log access); ') +
      'corpus 28,917,511 docs with 19/28 fields ' +
      '(no GEOPOINT or COMMUNE_DECES, geo filters not exercised positively); caps of 1 CPU and 4.5 GiB, while prod ES runs ' +
      'with a 4g heap and a 13Gi limit; ES restore from S3 not measured; latency measured at engine level (same DSL as ' +
      'deces-backend), and at HTTP level only for parity.',
  );
  const sondes = (verdict.executions || []).filter((execution) => execution.aggSonde);
  for (const execution of sondes) {
    const cote = (nom, entree) => (!entree ? `${nom} n/a` : entree.status && !entree.pages ? `${nom} ${entree.status}` : `${nom} ${entree.pages ?? 'n/a'} page(s)${entree.complete ? ' (complete)' : ''} at ${entree.ms_per_page ?? 'n/a'} ms/page`);
    lignes.push(
      `Not covered (VM ${execution.nom.toUpperCase()}): POST /agg sex x lastName over the whole corpus — the backend exhausts every composite page ` +
        `(1,000 buckets each, ~1,200-1,600 pages at 28.9M); replaced in parity by bounded agg cases, probed only, capped at ` +
        `${Math.round((execution.aggSonde.es?.cap_ms ?? execution.aggSonde.surch?.cap_ms ?? 300000) / 1000)} s per engine: ` +
        `${cote('ES', execution.aggSonde.es)}, ${cote('surch', execution.aggSonde.surch)} (agg-sonde-*.json, not a gate).`,
    );
  }
  lignes.push(`Cost: accrued and billed amounts come from the k8s ledger (campaign-v1/ledger.md), not from these trees.`);
  const ouvertesTexte = verdict.ouvertes.map((ouverte) => `${ouverte.porte}@${ouverte.vm}`).join(', ');
  const echecsP3 = (verdict.echecs || []).filter((echec) => echec.porte === 'P3');
  const autresEchecs = (verdict.echecs || []).filter((echec) => echec.porte !== 'P3');
  // Un NO-GO tenu par P3 ne change pas en fermant des portes OPEN : il faut
  // d'abord une levée owner de la cible mémoire.
  const changerait = String(verdict.reponse).startsWith('NO-GO') && echecsP3.length > 0 && !autresEchecs.some((echec) => echec.porte.startsWith('C'))
    ? `an owner waiver of the memory target (P3 failed on ${echecsP3.map((echec) => echec.vm.toUpperCase()).join(', ')}); even then${autresEchecs.length ? ` ${autresEchecs.map((echec) => `${echec.porte}@${echec.vm}`).join(', ')} failed and` : ''} ${ouvertesTexte ? `OPEN gate(s) ${ouvertesTexte} would remain` : 'no gate would remain OPEN'}`
    : verdict.ouvertes.length
      ? `closing the OPEN gate(s) ${ouvertesTexte}`
      : 'nothing in these trees: the decision is settled by the values above';
  lignes.push(`What would change the answer: ${changerait}.`);
  lignes.push(
    `Evidence: result trees + sha256 (campaign-v1/results/), verdict.json, manifest.json, memoire.json. ` +
      `Counts expected ${criteres.corpus.expect_count} docs.`,
  );
  lignes.push('');
  return `${lignes.join('\n')}`;
}

const valeurMesureeDe = (execution, source) => execution.mesures?.[source] ?? null;

/** Valeurs consolidées pour `decision.md`, lues sur les exécutions valides. */
export function consolider(executions, criteres, verdict) {
  const valides = executions.filter((execution) => verdict.valides.includes(execution.nom));
  // VM B fait foi quand elle est valide (deux modes d'ingestion, deux états de
  // service) ; sinon la première VM valide.
  // run-c : VM C (image candidate la plus récente) avant B.
  // run-d : VM D (seconde confirmation de la même image) avant C, puis B.
  const rang = (nom) => (nom === 'e' ? 0 : nom === 'd' ? 1 : nom === 'c' ? 2 : nom === 'b' ? 3 : 4);
  const ordre = [...valides].sort((a, b) => rang(a.nom) - rang(b.nom));
  const memoire = {};
  const champs = {
    es_anon: 'anon_es_sous_charge',
    surch_index: 'anon_surch_index',
    surch_restart: 'anon_surch_load',
    surch_restored: 'anon_surch_restored',
    p95_es: 'p95_es',
    p95_surch: 'p95_surch',
    lien_es: 'lien_es',
    lien_surch: 'lien_surch',
    restore_s: 'restore_s',
    docs_per_s_es: 'docs_per_s_es',
    docs_per_s_surch: 'docs_per_s_surch',
    ingest_mode: 'ingest_mode',
  };
  // analysis-b : B valide, les valeurs se prenaient champ par champ (B d'abord)
  // et decision.md comparait un p95 ES de A à un p95 surch de B. Une paire
  // ES/surch se lit sur UNE même VM : la première (B d'abord) qui porte tout le
  // groupe ; à défaut seulement, champ par champ. La VM retenue est notée.
  const groupes = [
    ['anon', ['es_anon', 'surch_index', 'surch_restart', 'surch_restored']],
    ['p95', ['p95_es', 'p95_surch']],
    ['lien', ['lien_es', 'lien_surch']],
    ['bulk', ['docs_per_s_es', 'docs_per_s_surch', 'ingest_mode']],
    ['restore', ['restore_s']],
  ];
  const presente = (execution, cible) => {
    const valeurMesuree = execution.mesures?.[champs[cible]];
    return valeurMesuree !== null && valeurMesuree !== undefined;
  };
  memoire.vm_source = {};
  for (const [groupe, cibles] of groupes) {
    const complete = ordre.find((execution) => cibles.every((cible) => presente(execution, cible)));
    for (const cible of cibles) {
      const source = complete ?? ordre.find((execution) => presente(execution, cible));
      memoire[cible] = source ? valeurMesureeDe(source, champs[cible]) : null;
    }
    memoire.vm_source[groupe] = complete ? complete.nom : null;
  }
  // P3 besoin contre besoin : les deux planchers et leur rapport, lus sur la
  // porte (elle les a déjà calculés et validés contre la grille).
  for (const cle of ['plancher_es_mib', 'plancher_surch_mib', 'r_mem', 'r_mem_minorant', 'minorant_surch_mib', 'majorant_es_mib', 'r_mem_vm']) {
    memoire[cle] = null;
  }
  for (const execution of ordre) {
    const valeurs = execution.gates.P3?.valeurs;
    if (!valeurs) continue;
    if (memoire.plancher_es_mib === null) memoire.plancher_es_mib = valeurs.plancher_es_mib ?? null;
    if (memoire.plancher_surch_mib === null) memoire.plancher_surch_mib = valeurs.plancher_surch_mib ?? null;
    if (memoire.r_mem === null) memoire.r_mem = valeurs.r_mem ?? null;
    // Borne favorable à surch : celle de la VM qui la mesure (les deux bornes
    // viennent de la même exécution, jamais mélangées entre VM).
    if (memoire.r_mem_minorant === null && valeurs.borne_decisive === true && typeof valeurs.r_mem_minorant === 'number') {
      memoire.r_mem_minorant = valeurs.r_mem_minorant;
      memoire.minorant_surch_mib = valeurs.minorant_surch_mib ?? null;
      memoire.majorant_es_mib = valeurs.majorant_es_mib ?? null;
      memoire.r_mem_vm = execution.nom;
    }
  }
  // Indexation : chaque VM avec son mode (A : série fair-ab ; B : 30 × 500).
  memoire.indexation = [...valides]
    .sort((a, b) => a.nom.localeCompare(b.nom))
    .map((execution) => (execution.mesures?.indexation ? { vm: execution.nom, ...execution.mesures.indexation } : null))
    .filter(Boolean);
  const informatifsDe = (execution) => execution.informatifs || {};
  for (const execution of ordre) {
    const info = informatifsDe(execution);
    memoire.index_serie = memoire.index_serie ?? info.I1_indexation_docs_s?.serie_es ?? null;
    memoire.index_concurrent = memoire.index_concurrent ?? info.I1_indexation_docs_s?.surch ?? null;
    memoire.disk_es_mib = memoire.disk_es_mib ?? info.I2_index_octets?.es_disk_mib ?? null;
    memoire.disk_surch_mib = memoire.disk_surch_mib ?? info.I2_index_octets?.surch_disk_mib ?? null;
    memoire.disk_surch_bytes = memoire.disk_surch_bytes ?? info.I2_index_octets?.surch_disk_bytes ?? null;
    if ((memoire.snapshot_bytes ?? null) === null) {
      const octets = info.I3_snapshot?.bytes ?? info.I3_snapshot?.taille_octets ?? null;
      if (octets !== null) {
        memoire.snapshot_bytes = octets;
        memoire.snapshot_s = info.I3_snapshot?.wall_s ?? null;
        memoire.snapshot_vm = execution.nom;
      }
    }
    memoire.squeeze_floor_mib = memoire.squeeze_floor_mib ?? info.I4_squeeze?.surch?.floor_mib ?? null;
  }
  // memory.peak : la paire ES/surch d'une même VM (B d'abord), sinon champ par champ.
  const pics = ordre.find((execution) => typeof informatifsDe(execution).I5_memory_peak?.es_peak === 'number' && typeof informatifsDe(execution).I5_memory_peak?.surch_peak === 'number');
  memoire.peak_vm = pics ? pics.nom : null;
  memoire.es_peak = pics ? informatifsDe(pics).I5_memory_peak.es_peak : (ordre.map((execution) => informatifsDe(execution).I5_memory_peak?.es_peak).find((valeurBrute) => typeof valeurBrute === 'number') ?? null);
  memoire.surch_peak = pics ? informatifsDe(pics).I5_memory_peak.surch_peak : (ordre.map((execution) => informatifsDe(execution).I5_memory_peak?.surch_peak).find((valeurBrute) => typeof valeurBrute === 'number') ?? null);
  return memoire;
}

/** Image surch de la VM qui fait foi (C, puis B, puis la première), pour le titre. */
function imageCandidate(executions, brutes, verdictBrut) {
  // run-d : VM D (seconde confirmation de la même image) avant C, puis B.
  const rang = (nom) => (nom === 'e' ? 0 : nom === 'd' ? 1 : nom === 'c' ? 2 : nom === 'b' ? 3 : 4);
  const presentes = executions.filter((execution) => execution.present).sort((a, b) => rang(a.nom) - rang(b.nom));
  const valides = presentes.filter((execution) => (verdictBrut.valides || []).includes(execution.nom));
  for (const execution of [...valides, ...presentes]) {
    const image = brutes[execution.nom]?.present ? rapport(brutes[execution.nom], 'surch-image.json') : null;
    const commit = image?.pinned?.image_commit || image?.revision_label || null;
    if (commit) return { vm: execution.nom, commit, digest: image?.pinned?.digest || null };
  }
  return null;
}

function parseArgs(argv) {
  const args = { results: null, criteres: join(ICI, 'criteres.json'), out: null, dollars: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--results') args.results = argv[++i];
    else if (token === '--criteres') args.criteres = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--vms') args.vms = argv[++i];
    else if (token.startsWith('--vms=')) args.vms = token.slice('--vms='.length);
    else if (token.startsWith('--')) args.dollars[token.slice(2)] = argv[++i];
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.results) throw new Error('--results est requis');
  args.out = args.out || args.results;
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    console.error(`verdict.mjs : ${cause.message}`);
    console.error('usage : node verdict.mjs --results <répertoire> [--criteres criteres.json] [--out <répertoire>] [--vms=c|a,c|a,b]');
    process.exit(EXIT_READ_PARSE);
  }
  const criteres = lire(args.criteres);
  if (!criteres) {
    console.error(`verdict.mjs : critères illisibles : ${args.criteres}`);
    process.exit(EXIT_READ_PARSE);
  }
  // run-c : `--vms=c` (ou a,c) fixe les VM attendues ; L3 reste informative.
  if (args.vms) {
    const demandees = args.vms.split(',').map((nom) => nom.trim()).filter(Boolean);
    if (demandees.length === 0 || demandees.some((nom) => !/^[a-z][a-z0-9]*$/.test(nom))) {
      console.error(`verdict.mjs : --vms invalide : ${args.vms}`);
      process.exit(EXIT_READ_PARSE);
    }
    criteres.vms = [...new Set([...demandees, ...(criteres.vm_locale ? [criteres.vm_locale] : [])])];
  }
  // T1 : tout échec de lecture/parse/écriture ci-dessous sort en
  // EXIT_READ_PARSE (2) avec message — jamais sous le code d'un verdict (1/3)
  // qu'un plantage brut laisserait croire.
  try {
  const brutes = Object.fromEntries(criteres.vms.map((nom) => [nom, chargerExecution(join(args.results, nom))]));
  const executions = criteres.vms.map((nom) => evaluerExecution(nom, brutes[nom], criteres));
  // analysis-d (F-b) : index surch restauré (VM D) → C1 ingestion et P4 lus sur
  // l'exécution qui a pris le snapshot, ou OPEN si elle manque.
  const notesRattachement = rattacherIngestionRestauree(executions, brutes, criteres);
  const verdictBrut = decider(executions, criteres);
  verdictBrut.raisons.push(...notesRattachement);

  // Statut consolidé par porte : FAIL si une VM décisive échoue, OPEN si une
  // preuve manque, PASS sinon. Les VM informatives (L3) ne comptent pas.
  const decisives = verdictBrut.decisives || verdictBrut.valides;
  const globalStatut = statutsGlobaux(executions, criteres, decisives);

  const memoire = consolider(executions, criteres, verdictBrut);
  const verdict = {
    schema: 'bench.verdict.v1',
    generated_at: new Date().toISOString(),
    criteres: args.criteres,
    resultats: args.results,
    reponse: verdictBrut.reponse,
    raisons: verdictBrut.raisons,
    vms_valides: verdictBrut.valides,
    vms_invalides: verdictBrut.invalides,
    vms_informatives: verdictBrut.informatives,
    globalStatut,
    echecs: verdictBrut.echecs,
    ouvertes: verdictBrut.ouvertes,
    avertissements: verdictBrut.avertissements || [],
    executions: executions.map((execution) => ({
      nom: execution.nom,
      present: execution.present,
      gates: execution.gates,
      memoire: execution.memoire,
      informatifs: execution.informatifs,
      ingestion: execution.ingestion,
      // run-d : requêtes réelles (comptes seulement, jamais de valeur).
      realq: resumeRealq(brutes[execution.nom]),
      aggSonde: resumeSondeAgg(brutes[execution.nom]),
    })),
    memoire,
    surch_image: imageCandidate(executions, brutes, verdictBrut),
  };
  const decision = decisionMarkdown(verdict, criteres);
  const verdictJson = `${JSON.stringify(verdict, null, 2)}\n`;
  // Vocabulaire cache fermé (T3) : le verdict produit (JSON + markdown) ne
  // peut pas contenir le mot nu — seuls app_cache/os_page_cache sont admis.
  if (contientColdNu(verdictJson) || contientColdNu(decision)) {
    console.error('verdict.mjs : vocabulaire cache fermé violé dans le verdict produit (app_cache/os_page_cache seuls)');
    process.exit(EXIT_READ_PARSE);
  }
  mkdirSync(args.out, { recursive: true });
  writeFileSync(join(args.out, 'verdict.json'), verdictJson);
  writeFileSync(join(args.out, 'decision.md'), decision);

  console.log(`verdict.mjs : ${verdict.reponse}`);
  for (const raison of verdict.raisons) console.log(`  ${raison}`);
  for (const avertissement of verdict.avertissements) console.log(`  avertissement : ${avertissement}`);
  for (const execution of verdict.executions) {
    const portes = ['G0', ...DECISIVES].map((id) => `${id} ${libelleStatut(execution.gates[id].statut)}`).join(' | ');
    console.log(`  ${execution.nom.padEnd(2)} ${execution.present ? portes : 'arbre absent'}`);
  }
  console.log(`  global ${['G0', ...DECISIVES].map((id) => `${id} ${libelleStatut(globalStatut[id])}`).join(' | ')}`);
  console.log(`  sortie : ${args.out}/verdict.json, ${args.out}/decision.md`);
  process.exit(verdict.reponse === 'GO' ? EXIT_GO : verdict.reponse.startsWith('NO-GO') ? EXIT_NO_GO : EXIT_INCONCLUSIVE);
  } catch (cause) {
    console.error(`verdict.mjs : échec de lecture/parse/écriture (${cause?.code || cause?.message || 'erreur'})`);
    process.exit(EXIT_READ_PARSE);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
