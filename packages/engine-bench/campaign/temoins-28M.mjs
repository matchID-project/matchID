#!/usr/bin/env node
// Témoins à l'échelle 28,9 M (B9 du plan de campagne).
//
// La tranche publique 10 000 a des UID connus (`ins_0000001` …) et le catalogue
// de cas (`cas.mjs`) s'en sert comme témoin positif : `id_get` lit
// `/deces/api/v1/id/ins_0000001` et exige une réponse non vide. Sur le corpus
// complet, cet UID ne désigne plus la même personne (ou plus personne), donc le
// même cas passerait « vide = vide » des deux côtés et ne prouverait rien.
//
// Ce script parcourt le corpus UNE fois, en flux, et retrouve l'UID réel des
// trois identités de `cas.mjs` (RUMIANO FERNANDO 19301001, BONNET YVONNE
// 19380514, GEOFFRAY RAYMONDE 19360408). Le résultat va dans
//   $BENCH_CACHE/campaign-v1/temoins-28M.json
// — identités INSEE publiques, hors dépôt — et `replay.mjs --temoins <fichier>`
// le relit. Aucun cas n'est rejoué ici, aucune API n'est contactée.
//
//   node temoins-28M.mjs --corpus <deces-28M.ndjson.zst> [--out <json>]
//                        [--max-docs N] [--quiet]
//
// Le corpus est le NDJSON d'ingestion (`{"index":{...}}` puis le document) :
// les lignes d'action sont ignorées, seuls les documents sont examinés.
// Décodage : `.zst` par `zstd -dc`, `.gz` par `gzip -dc`, sinon lecture directe
// (les tests unitaires passent un fichier simple).
//
// exec-rehearsal §8 : la même passe compte le total de l'export CSV de
// recherche du catalogue (`FILTRE_EXPORT_CSV` de cas.mjs) et celui de l'ancien
// filtre `{sex:'F'}` : `deces-backend` refuse l'export (402) dès 500 000. Le
// rapport porte `exports_csv.search_csv_export` ; un total au plafond est un
// avertissement (le cas sortirait en 402), pas un témoin manquant.
//
// Sortie : 0 si les trois témoins sont trouvés, 1 sinon (un témoin manquant
// laisse `id_get` sans preuve : c'est une raison suffisante pour arrêter la
// campagne, pas un avertissement), 2 en cas d'erreur d'usage.

import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// exec-rehearsal §8 : cas.mjs est à côté de ce script dans le bundle
// (`inputs/scripts/`, arborescence à plat) et un cran au-dessus dans l'arbre de
// travail (`engine-bench/campaign/`). Un import statique de '../cas.mjs'
// échouait dans le bundle (ERR_MODULE_NOT_FOUND) : run-b.sh journalisait « un
// témoin manque » et rejouait id_get sur l'UID de la tranche à toute échelle.
export const cheminCas = (ici = dirname(fileURLToPath(import.meta.url))) => {
  for (const candidat of [join(ici, 'cas.mjs'), join(ici, '..', 'cas.mjs')]) {
    if (existsSync(candidat)) return candidat;
  }
  throw new Error(`cas.mjs introuvable à côté de ${ici} ni au-dessus`);
};
const { exportCsvCorrespond, FILTRE_EXPORT_CSV, IDENTITES, PLAFOND_EXPORT_CSV } = await import(pathToFileURL(cheminCas()).href);

/** Chemin par défaut du rapport : dans le cache du banc, jamais dans le dépôt. */
export const cheminParDefaut = (cache = process.env.BENCH_CACHE) => {
  if (!cache) throw new Error('BENCH_CACHE absent : donner --out explicitement');
  return join(cache, 'campaign-v1', 'temoins-28M.json');
};

// Les noms du corpus sont écrits en majuscules sans accent, mais une ligne
// d'ingestion peut venir d'une autre source : on normalise des deux côtés.
const normaliser = (valeur) =>
  String(valeur ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[-\u2019']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Clé d'appariement d'une identité : nom + prénoms + date de naissance. */
export const cleIdentite = ({ nom, prenoms, naissance }) =>
  [normaliser(nom), normaliser(prenoms), normaliser(naissance)].join('|');

/**
 * Parcourt le corpus et rend les UID des témoins demandés.
 * `identites` par défaut : celles de `cas.mjs`.
 */
export function chercherTemoins(identites = IDENTITES, { maxDocs = 0 } = {}) {
  const cibles = new Map();
  for (const identite of identites) {
    cibles.set(cleIdentite(identite), { identite, uids: [] });
  }
  return { cibles, maxDocs, exportCsv: { total: 0, sexeF: 0 } };
}

/**
 * Valeur texte d'un champ dans une ligne JSON compacte (`"CLE":"valeur"`),
 * sans `JSON.parse` : la passe lit 28,9 M de documents. `undefined` si la
 * forme compacte n'y est pas (l'appelant retombe alors sur `JSON.parse`).
 */
export function champTexte(ligne, cle) {
  const motif = `"${cle}":"`;
  const debut = ligne.indexOf(motif);
  if (debut === -1) return undefined;
  const fin = ligne.indexOf('"', debut + motif.length);
  return fin === -1 ? undefined : ligne.slice(debut + motif.length, fin);
}

/** Compte un document pour l'export CSV (filtre de cas.mjs et ancien `{sex:'F'}`). */
export function compterExportCsv(etat, ligne) {
  if (!etat.exportCsv) return;
  let sexe = champTexte(ligne, 'SEXE');
  let deces = champTexte(ligne, 'DATE_DECES');
  if ((sexe === undefined && ligne.includes('"SEXE"')) || (deces === undefined && ligne.includes('"DATE_DECES"'))) {
    try {
      const document = JSON.parse(ligne);
      sexe = document.SEXE;
      deces = document.DATE_DECES;
    } catch {
      return;
    }
  }
  if (sexe !== 'F') return;
  etat.exportCsv.sexeF += 1;
  if (exportCsvCorrespond({ SEXE: sexe, DATE_DECES: deces })) etat.exportCsv.total += 1;
}

/**
 * Ouvre le corpus en flux décompressé (aucun fichier intermédiaire).
 * Le décompresseur écrit sur un tuyau : un arrêt anticipé le fait échouer sur
 * un tuyau fermé. Son stderr est donc capturé et rendu, pour que l'appelant
 * distingue « on a arrêté exprès » de « le corpus est illisible ».
 */
export function ouvrirCorpus(chemin) {
  const suivi = { enfant: null, erreurs: '', arret: false };
  const lancer = (commande) => {
    const enfant = spawn(commande, ['-dc', chemin], { stdio: ['ignore', 'pipe', 'pipe'] });
    enfant.stderr.on('data', (morceau) => {
      suivi.erreurs += morceau.toString('utf8');
    });
    suivi.enfant = enfant;
    return enfant.stdout;
  };
  const flux = /\.zst$/.test(chemin) ? lancer('zstd') : /\.gz$/.test(chemin) ? lancer('gzip') : createReadStream(chemin);
  return {
    flux,
    arreter: () => {
      suivi.arret = true;
      if (suivi.enfant) suivi.enfant.kill('SIGTERM');
    },
    erreursDecompresseur: () => suivi.erreurs.trim(),
  };
}

/**
 * Consomme le flux ligne par ligne. Le préfiltre (`"NOM"` puis le nom cherché)
 * évite de payer un `JSON.parse` sur 28,9 M de documents : seules les quelques
 * lignes candidates sont désérialisées.
 */
export async function parcourir(flux, etat, { onLigne } = {}) {
  const bilan = { lignes: 0, documents: 0, illisibles: 0 };
  let reste = '';
  const traiter = (ligne) => {
    if (!ligne) return;
    // `--max-docs` compte des DOCUMENTS : une ligne d'action ne le consomme pas.
    if (etat.maxDocs > 0 && bilan.documents >= etat.maxDocs) return;
    bilan.lignes += 1;
    if (ligne.startsWith('{"index"')) return;
    bilan.documents += 1;
    compterExportCsv(etat, ligne);
    if (!ligne.includes('"NOM"')) return;
    let document;
    try {
      document = JSON.parse(ligne);
    } catch {
      bilan.illisibles += 1;
      return;
    }
    const cle = cleIdentite({
      nom: document.NOM,
      prenoms: document.PRENOMS ?? document.PRENOM,
      naissance: document.DATE_NAISSANCE ?? document.DATE_NAISSANCE_NORM,
    });
    const cible = etat.cibles.get(cle);
    if (!cible) return;
    const uid = document.UID ?? null;
    if (uid && !cible.uids.includes(uid)) cible.uids.push(uid);
    if (onLigne) onLigne({ cle, document, cible });
  };

  for await (const morceau of flux) {
    reste += morceau.toString('utf8');
    let fin = reste.indexOf('\n');
    while (fin !== -1) {
      traiter(reste.slice(0, fin));
      reste = reste.slice(fin + 1);
      if (etat.maxDocs > 0 && bilan.documents >= etat.maxDocs) return bilan;
      fin = reste.indexOf('\n');
    }
  }
  traiter(reste.replace(/\n$/, ''));
  return bilan;
}

/** Rapport : un témoin trouvé avec plusieurs UID est ambigu, donc signalé. */
export function rapport(etat, bilan, { corpus, maxDocs }) {
  const recherches = [];
  for (const { identite, uids } of etat.cibles.values()) {
    recherches.push({
      nom: identite.nom,
      prenoms: identite.prenoms,
      naissance: identite.naissance,
      uid: uids[0] ?? null,
      candidats: uids.length,
      uid_10k: identite.uid ?? null,
      trouve: uids.length > 0,
      ambigu: uids.length > 1,
      uids: uids.slice(0, 5),
    });
  }
  const manquants = recherches.filter((entree) => !entree.trouve);
  const ambigus = recherches.filter((entree) => entree.ambigu);
  const exportCsv = etat.exportCsv
    ? {
        search_csv_export: {
          filtre: FILTRE_EXPORT_CSV,
          total: etat.exportCsv.total,
          plafond: PLAFOND_EXPORT_CSV,
          sous_plafond: etat.exportCsv.total < PLAFOND_EXPORT_CSV,
          ancien_filtre_sexe_f: etat.exportCsv.sexeF,
          ancien_sous_plafond: etat.exportCsv.sexeF < PLAFOND_EXPORT_CSV,
        },
      }
    : null;
  const avertissements = [
    ...manquants.map((entree) => `témoin introuvable : ${entree.nom} ${entree.prenoms} ${entree.naissance}`),
    ...ambigus.map((entree) => `témoin ambigu (${entree.candidats} UID) : ${entree.nom} ${entree.prenoms} ${entree.naissance}`),
    ...(exportCsv && !exportCsv.search_csv_export.sous_plafond
      ? [`export CSV search_csv_export : total ${exportCsv.search_csv_export.total} ≥ ${PLAFOND_EXPORT_CSV} (le backend répondrait 402)`]
      : []),
  ];
  return {
    schema: 'bench.temoins.v1',
    generated_at: new Date().toISOString(),
    corpus,
    max_docs: maxDocs || null,
    lignes: bilan.lignes,
    documents: bilan.documents,
    illisibles: bilan.illisibles,
    recherches,
    exports_csv: exportCsv,
    ok: manquants.length === 0,
    avertissements,
  };
}

function parseArgs(argv) {
  const args = { corpus: null, out: null, maxDocs: 0, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--corpus') args.corpus = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--max-docs') args.maxDocs = Number(argv[++i]);
    else if (token === '--quiet') args.quiet = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.corpus) throw new Error('--corpus est requis');
  if (!Number.isInteger(args.maxDocs) || args.maxDocs < 0) throw new Error('--max-docs doit être un entier ≥ 0');
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`temoins-28M.mjs : ${error.message}`);
    console.error('usage : node temoins-28M.mjs --corpus <fichier.ndjson[.zst|.gz]> [--out <json>] [--max-docs N] [--quiet]');
    process.exit(2);
  }

  let sortie;
  try {
    sortie = args.out || cheminParDefaut();
  } catch (error) {
    console.error(`temoins-28M.mjs : ${error.message}`);
    process.exit(2);
  }

  const etat = chercherTemoins(IDENTITES, { maxDocs: args.maxDocs });
  const debut = Date.now();
  const { flux, arreter, erreursDecompresseur } = ouvrirCorpus(args.corpus);
  let bilan;
  let arretAnticipe = false;
  try {
    bilan = await parcourir(flux, etat);
    arretAnticipe = args.maxDocs > 0 && bilan.documents >= args.maxDocs;
  } catch (error) {
    console.error(`temoins-28M.mjs : lecture du corpus impossible : ${error.message}`);
    process.exit(2);
  } finally {
    // Arrêt anticipé (`--max-docs`) : le décompresseur écrit encore, on le
    // coupe et on jette le reste du tuyau (sinon il meurt sur un tuyau fermé).
    if (arretAnticipe) {
      arreter();
      if (!flux.destroyed) flux.destroy();
    }
  }
  // Un décompresseur muet sur un fichier lu en entier est une preuve de plus ;
  // son bruit n'en est pas une quand on l'a interrompu nous-mêmes.
  if (!arretAnticipe && erreursDecompresseur()) {
    console.error(`temoins-28M.mjs : décompresseur : ${erreursDecompresseur()}`);
  }

  const resultat = rapport(etat, bilan, { corpus: args.corpus, maxDocs: args.maxDocs });
  resultat.wall_s = Math.round(((Date.now() - debut) / 1000) * 10) / 10;
  mkdirSync(dirname(sortie), { recursive: true });
  writeFileSync(sortie, `${JSON.stringify(resultat, null, 2)}\n`);

  if (!args.quiet) {
    console.log(`temoins-28M.mjs : ${bilan.documents} documents lus en ${resultat.wall_s} s`);
    for (const entree of resultat.recherches) {
      const etatTemoin = entree.trouve ? `${entree.uid} (${entree.candidats} candidat(s))` : 'INTROUVABLE';
      console.log(`  ${entree.nom} ${entree.prenoms} ${entree.naissance} : ${etatTemoin}`);
    }
    const exportCsv = resultat.exports_csv?.search_csv_export;
    if (exportCsv) {
      console.log(`  export CSV search_csv_export ${JSON.stringify(exportCsv.filtre)} : total ${exportCsv.total} (plafond ${exportCsv.plafond}, ${exportCsv.sous_plafond ? 'sous le plafond' : 'AU PLAFOND'}) ; ancien {sex:F} : ${exportCsv.ancien_filtre_sexe_f}`);
    }
    for (const avertissement of resultat.avertissements) console.log(`  ATTENTION ${avertissement}`);
    console.log(`  rapport : ${sortie}`);
  }

  process.exit(resultat.ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
