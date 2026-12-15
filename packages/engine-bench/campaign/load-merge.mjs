#!/usr/bin/env node
// load-merge.mjs — fusion des rounds d'une jambe de charge de la VM C.
//
// run-c.sh joue chaque round mesuré comme une invocation séparée du pilote gelé
// (deces-backend-load.ts@d209516 + load-driver-patch.mjs, `--rounds 1` : une
// passe de chauffe puis une passe mesurée, recherche puis lien) et écrit son
// rapport tout de suite. Motif (analysis-b) : sur B', la jambe ES a été tuée à
// T_LOAD sans AUCUN rapport — le pilote n'écrit qu'à la fin. Un round fini
// reste donc acquis, même si le suivant dépasse le plafond de la jambe.
//
// Règle de fusion (documentée dans le rapport, `merge.rule`) :
//   - p50/p95/p99 (toutes formes et par forme) : MÉDIANE des valeurs par round
//     (moyenne des deux valeurs centrales pour un nombre pair de rounds) ;
//   - max : maximum ; count et errors : sommes ;
//   - wall_ms et rows : sommes ; qps et rows_per_s recalculés sur les sommes ;
//   - driver_patch : passes de sonde concaténées (round inscrit sur chaque
//     passe), hits de cache des passes mesurées sommés (null si un round n'en
//     dit rien).
// Les percentiles ne sont PAS ceux d'un échantillon groupé (le pilote ne rend
// pas ses échantillons) : la médiane des p95 par round est l'estimateur retenu,
// identique pour les deux moteurs de la VM C.
//
//   node load-merge.mjs --out load-es.json --summary load-es-rounds.json \
//     --rounds-log load-es-rounds.jsonl --status pass --rounds-planned 3 \
//     --leg-cap-s 5400 load-es-r1.json load-es-r2.json …
//
// Le rapport fusionné n'est écrit que si au moins un round est complet ; le
// résumé (`--summary`) l'est toujours. Sortie 0 si le rapport est écrit, 3 si
// aucun round n'est complet, 2 en cas d'usage incorrect.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const arrondi = (valeur) => (typeof valeur === 'number' && Number.isFinite(valeur) ? Math.round(valeur * 100) / 100 : null);

/** Médiane d'une liste de nombres (valeurs non numériques écartées), ou null. */
export function mediane(valeurs) {
  const nombres = (valeurs || []).filter((valeur) => typeof valeur === 'number' && Number.isFinite(valeur)).sort((a, b) => a - b);
  if (nombres.length === 0) return null;
  const milieu = Math.floor(nombres.length / 2);
  return arrondi(nombres.length % 2 ? nombres[milieu] : (nombres[milieu - 1] + nombres[milieu]) / 2);
}

/** Fusion de blocs `{count, errors, p50_ms, p95_ms, p99_ms, max_ms}`. */
export function fusionnerStats(blocs) {
  const presents = (blocs || []).filter((bloc) => bloc && typeof bloc === 'object');
  const somme = (cle) => presents.reduce((total, bloc) => total + (typeof bloc[cle] === 'number' ? bloc[cle] : 0), 0);
  const maxima = presents.map((bloc) => bloc.max_ms).filter((valeur) => typeof valeur === 'number');
  return {
    count: somme('count'),
    errors: somme('errors'),
    p50_ms: mediane(presents.map((bloc) => bloc.p50_ms)),
    p95_ms: mediane(presents.map((bloc) => bloc.p95_ms)),
    p99_ms: mediane(presents.map((bloc) => bloc.p99_ms)),
    max_ms: maxima.length ? arrondi(Math.max(...maxima)) : null,
    rounds: presents.length,
  };
}

function fusionnerFormes(listes) {
  const noms = [...new Set(listes.flatMap((formes) => Object.keys(formes || {})))].sort();
  return Object.fromEntries(noms.map((nom) => [nom, fusionnerStats(listes.map((formes) => (formes || {})[nom]))]));
}

function fusionnerPatch(rapports) {
  const patchs = rapports.map((rapport) => rapport.driver_patch).filter((patch) => patch && typeof patch === 'object');
  if (patchs.length === 0) return null;
  const premier = patchs[0];
  const numeroter = (passes, round) => (Array.isArray(passes) ? passes.map((passe) => ({ ...passe, round })) : []);
  const triPresent = patchs.some((patch) => patch.ordered_sort);
  const sondes = patchs.map((patch) => patch.pass_probe).filter(Boolean);
  const hits = sondes.map((sonde) => sonde.measured_request_cache_hits);
  return {
    schema: premier.schema ?? null,
    measured_request_cache: patchs.some((patch) => patch.measured_request_cache === true),
    cache_on_round: premier.cache_on_round ?? null,
    ordered_sort: triPresent
      ? {
          metric: patchs.find((patch) => patch.ordered_sort)?.ordered_sort?.metric ?? null,
          passes: patchs.flatMap((patch, index) => numeroter(patch.ordered_sort?.passes, index + 1)),
        }
      : null,
    pass_probe:
      sondes.length === 0
        ? null
        : {
            probe: sondes[0].probe ?? null,
            passes: sondes.flatMap((sonde, index) => numeroter(sonde.passes, index + 1)),
            measured_request_cache_hits:
              sondes.length === patchs.length && hits.every((valeur) => typeof valeur === 'number') ? hits.reduce((total, valeur) => total + valeur, 0) : null,
          },
  };
}

/**
 * Rapport fusionné au schéma du pilote (`surch.bench.deces_backend_load.v1`) :
 * verdict.mjs le lit comme un rapport de pilote ordinaire (search, link, forms).
 */
export function fusionnerRounds(rapports, meta = {}) {
  if (!Array.isArray(rapports) || rapports.length === 0) return null;
  const premier = rapports[0];
  const somme = (lecteur) => rapports.reduce((total, rapport) => total + (Number(lecteur(rapport)) || 0), 0);
  const searchWall = somme((rapport) => rapport.search?.wall_ms);
  const linkWall = somme((rapport) => rapport.link?.wall_ms);
  const rows = somme((rapport) => rapport.link?.rows);
  const searchAll = fusionnerStats(rapports.map((rapport) => rapport.search?.all));
  const linkAll = fusionnerStats(rapports.map((rapport) => rapport.link?.all));
  return {
    schema: premier.schema ?? 'surch.bench.deces_backend_load.v1',
    generated_at: meta.generatedAt ?? new Date().toISOString(),
    url: premier.url ?? null,
    index: premier.index ?? null,
    replay: premier.replay ?? null,
    generator: premier.generator ?? null,
    concurrency: premier.concurrency ?? null,
    link_concurrency: premier.link_concurrency ?? null,
    rounds: rapports.length,
    search: {
      wall_ms: arrondi(searchWall),
      qps: arrondi((searchAll.count * 1000) / Math.max(searchWall, 1)),
      all: searchAll,
      forms: fusionnerFormes(rapports.map((rapport) => rapport.search?.forms)),
    },
    link: {
      wall_ms: arrondi(linkWall),
      rows,
      rows_per_s: arrondi((rows * 1000) / Math.max(linkWall, 1)),
      all: linkAll,
      forms: fusionnerFormes(rapports.map((rapport) => rapport.link?.forms)),
    },
    driver_patch: fusionnerPatch(rapports),
    merge: {
      schema: 'campaign-v1/load-merge',
      rule: 'one driver invocation per measured round (--rounds 1: warm-up pass + measured pass); p50/p95/p99 = median of per-round values, max = max, count/errors/wall_ms/rows summed, qps and rows_per_s recomputed on the sums',
      rounds_planned: meta.roundsPlanned ?? null,
      rounds_completed: rapports.length,
      status: meta.status ?? null,
      leg_cap_s: meta.legCapS ?? null,
      per_round: rapports.map((rapport, index) => ({
        round: index + 1,
        file: meta.fichiers?.[index] ?? null,
        search_p95_ms: rapport.search?.all?.p95_ms ?? null,
        search_wall_ms: rapport.search?.wall_ms ?? null,
        link_rows_per_s: rapport.link?.rows_per_s ?? null,
        errors: (rapport.search?.all?.errors ?? 0) + (rapport.link?.all?.errors ?? 0),
      })),
    },
  };
}

function lireJson(chemin) {
  try {
    return JSON.parse(readFileSync(chemin, 'utf8'));
  } catch {
    return null;
  }
}

function lireJournal(chemin) {
  if (!chemin || !existsSync(chemin)) return [];
  return readFileSync(chemin, 'utf8')
    .split('\n')
    .filter((ligne) => ligne.trim())
    .map((ligne) => {
      try {
        return JSON.parse(ligne);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function parseArgs(argv) {
  const args = { fichiers: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const jeton = argv[index];
    if (jeton === '--out') args.out = argv[++index];
    else if (jeton === '--summary') args.summary = argv[++index];
    else if (jeton === '--rounds-log') args.roundsLog = argv[++index];
    else if (jeton === '--status') args.status = argv[++index];
    else if (jeton === '--rounds-planned') args.roundsPlanned = Number(argv[++index]);
    else if (jeton === '--leg-cap-s') args.legCapS = Number(argv[++index]);
    else if (jeton.startsWith('--')) throw new Error(`argument inconnu : ${jeton}`);
    else args.fichiers.push(jeton);
  }
  for (const requis of ['out', 'summary', 'status']) if (!args[requis]) throw new Error(`--${requis} est requis`);
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    process.stderr.write(`load-merge.mjs : ${cause.message}\n`);
    process.stderr.write('usage : node load-merge.mjs --out <rapport> --summary <résumé> --status <pass|slow|fail|deadline> [--rounds-log <jsonl>] [--rounds-planned N] [--leg-cap-s S] <round.json>…\n');
    process.exit(2);
  }
  const complets = args.fichiers
    .map((fichier) => ({ fichier, rapport: lireJson(fichier) }))
    .filter((entree) => entree.rapport && entree.rapport.search && entree.rapport.link);
  const journal = lireJournal(args.roundsLog);
  const fusion = fusionnerRounds(
    complets.map((entree) => entree.rapport),
    {
      status: args.status,
      roundsPlanned: Number.isFinite(args.roundsPlanned) ? args.roundsPlanned : null,
      legCapS: Number.isFinite(args.legCapS) ? args.legCapS : null,
      fichiers: complets.map((entree) => basename(entree.fichier)),
    },
  );
  const resume = {
    schema: 'campaign-v1/load-rounds',
    status: args.status,
    rounds_planned: Number.isFinite(args.roundsPlanned) ? args.roundsPlanned : null,
    rounds_completed: complets.length,
    leg_cap_s: Number.isFinite(args.legCapS) ? args.legCapS : null,
    merged_report: fusion ? basename(args.out) : null,
    rounds: journal,
    round_wall_s_median: mediane(journal.filter((ligne) => ligne.complete === true).map((ligne) => ligne.wall_s)),
    rule: fusion ? fusion.merge.rule : 'no completed round: no merged report written',
  };
  writeFileSync(args.summary, `${JSON.stringify(resume, null, 2)}\n`);
  if (!fusion) {
    process.stderr.write(`load-merge.mjs : aucun round complet, ${basename(args.out)} non écrit (statut ${args.status})\n`);
    process.exit(3);
  }
  writeFileSync(args.out, `${JSON.stringify(fusion, null, 2)}\n`);
  process.stderr.write(
    `load-merge.mjs : ${complets.length}/${resume.rounds_planned ?? '?'} round(s), p95 ${fusion.search.all.p95_ms} ms (médiane), lien ${fusion.link.rows_per_s} lignes/s, erreurs ${fusion.search.all.errors + fusion.link.all.errors}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
