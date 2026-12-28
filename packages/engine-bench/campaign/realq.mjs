#!/usr/bin/env node
// realq.mjs — rejeu des requêtes RÉELLES de production (corps ES déjà produits
// par le vrai buildRequest de deces-backend) directement contre ES et surch sur
// la VM D, capture des réponses et classement des écarts ES/surch à ex aequo
// près. Référence : tmp/studies/es-to-rust/campaign-v1/run-d-readme.md (anglais).
//
//   node realq.mjs sample --requests <es-requests.ndjson> [--mapping <mapping_real.json>]
//        --out <sample.ndjson> --out-excluded <local-only.ndjson> --out-summary <sample-summary.json>
//        [--seed campaign-v1-d] [--top 3000] [--per-shape 5] [--max-requests 20000] [--max-bytes 25000000]
//   node realq.mjs prepare --requests <es-requests.ndjson> [--requests <autre.ndjson>]
//        [--mapping <mapping_real.json>] --out-plan <plan.jsonl> --out-summary <prep.json> [--max 5000]
//        [--exclude-prod-status 422]... [--allow-prefix-oob]
//   node realq.mjs replay --plan <plan.jsonl> --url <http://hôte:port> --index <index>
//        --engine <es|surch> --out <captures.jsonl> [--timeout-ms 30000] [--budget-s 900] [--max-requests N]
//        [--stop-on-network-error] [--start-after <i>]
//   node realq.mjs diff --plan <plan.jsonl> --es <es.jsonl> [--es <suite.jsonl>]
//        --surch <surch.jsonl> [--surch <suite.jsonl>] --out-private <details.jsonl> --out-summary <realq-summary.json>
//
// DONNÉES PERSONNELLES : l'entrée porte des noms saisis par les usagers. Rien de
// ce qui dérive d'une valeur ne sort sur stdout/stderr ni dans les résumés
// publics (prep.json, realq-summary.json, <captures>.meta.json) : des comptes
// seulement. Le plan, les captures et le détail des écarts sont PRIVÉS (mode
// 600) : l'appelant les range hors de l'archive de preuves publique.
//
// Garde des préfixes de date (image M3) : une clause `prefix` sur un champ de
// date borné (`index_prefixes`, 4 à 6) hors bornes — 3 ou 7 caractères — retombe
// sur un balayage et tue surch à 28,9 M sous 4608 MiB. Une telle requête n'est
// JAMAIS envoyée : elle est exclue au `prepare`, et comptée. Exception run E :
// `--allow-prefix-oob` les garde (classe synthétique prefix-oob, que l'image
// corrigée #29 doit servir), comptées dans `prefix_oob_kept`.
//
// run E : `--exclude-prod-status 422` écarte les corps que la production a tous
// refusés (VM D : 2 119 des 2 732 résultats identiques, sans valeur de
// comparaison) ; `replay --stop-on-network-error` s'arrête à la première erreur
// réseau (moteur tué) et la nomme dans la méta (squelette sans valeur du corps) ;
// `--start-after <i>` reprend après elle ; `diff` lit l'union des captures.
//
// Sortie : 0 (même avec des requêtes en erreur ou des écarts), 2 usage ou
// fichier illisible, 3 rejeu arrêté sur une erreur réseau
// (--stop-on-network-error). Le rejeu ne décide aucune porte.
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, createReadStream, existsSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { BORNES_DEFAUT, bornesDuMapping, clausesPrefixe } from './corpus-guard.mjs';

export const SCHEMA_PREP = 'campaign-v1/realq-prep';
export const SCHEMA_RESUME = 'campaign-v1/realq-summary';
export const SCHEMA_META = 'campaign-v1/realq-replay-meta';

// Classes primaires, dans l'ordre de préséance (un écart n'en porte qu'une).
export const CLASSES = [
  'not_run_both',
  'not_run_es',
  'not_run_surch',
  'both_timeout',
  'both_error_same_status',
  'both_error_diff_status',
  'es_only_error',
  'surch_only_error',
  'agg_equal',
  'agg_diff',
  'identical',
  'tie_order',
  'tie_boundary',
  'total_only_diff',
  'order_diff',
  'set_diff',
];
const ECARTS = new Set(['es_only_error', 'surch_only_error', 'agg_diff', 'total_only_diff', 'order_diff', 'set_diff', 'both_error_diff_status']);

class ErreurUsage extends Error {}

const log = (message) => process.stderr.write(`[realq] ${message}\n`);

/** JSON canonique : clés d'objet triées, ordre des tableaux conservé. */
export function canonique(valeur) {
  if (valeur === null || typeof valeur !== 'object') return JSON.stringify(valeur ?? null);
  if (Array.isArray(valeur)) return `[${valeur.map((element) => canonique(element)).join(',')}]`;
  const cles = Object.keys(valeur)
    .filter((cle) => valeur[cle] !== undefined)
    .sort();
  return `{${cles.map((cle) => `${JSON.stringify(cle)}:${canonique(valeur[cle])}`).join(',')}}`;
}

/** Empreinte sha256 (hex) du JSON canonique d'un corps. */
export const empreinte = (corps) => createHash('sha256').update(canonique(corps)).digest('hex');

/** Percentile au rang le plus proche (valeurs numériques), null sans valeur. */
export function percentile(valeurs, p) {
  const triees = valeurs.filter((valeur) => typeof valeur === 'number' && Number.isFinite(valeur)).sort((a, b) => a - b);
  if (triees.length === 0) return null;
  const rang = Math.min(triees.length, Math.max(1, Math.ceil((p / 100) * triees.length)));
  return triees[rang - 1];
}

/**
 * Garde des préfixes d'un corps : longueurs vues par champ, clauses hors bornes,
 * formes voisines (wildcard, regexp, match_phrase_prefix) sur un champ borné.
 */
export function gardePrefixes(corps, bornes) {
  const { prefixes, autres } = clausesPrefixe(corps);
  const longueurs = prefixes.map(({ field, value }) => ({ field, length: value.length }));
  const horsBornes = longueurs.filter(({ field, length }) => bornes[field] && (length < bornes[field].min || length > bornes[field].max));
  const autresBornes = autres.filter(({ field }) => bornes[field]);
  return { ok: horsBornes.length === 0 && autresBornes.length === 0, longueurs, horsBornes, autres: autresBornes };
}

const incrementer = (objet, cle, n = 1) => {
  objet[cle] = (objet[cle] || 0) + n;
};

const fusionnerStatuts = (cible, source) => {
  if (!source || typeof source !== 'object') return;
  for (const [statut, n] of Object.entries(source)) incrementer(cible, statut, Number(n) || 0);
};

/** Clé de croisement d'un statut de production (`200`, `422`, `200+null`…). */
export const cleStatutProd = (statuts) => {
  const cles = Object.keys(statuts || {}).sort();
  return cles.length ? cles.join('+') : 'unknown';
};

/** Résumé `prepare` vide (comptes seulement). */
function prepVide({ bornes, max, fichiers }) {
  return {
    schema: SCHEMA_PREP,
    generated_at: new Date().toISOString(),
    inputs: fichiers,
    input_lines: 0,
    unreadable_lines: 0,
    with_body: 0,
    without_body: {},
    invalid_body: 0,
    duplicates_merged: 0,
    unique_bodies: 0,
    excluded: { date_prefix_out_of_bounds: 0, other_prefix_form_on_bounded_field: 0 },
    excluded_prefix_lengths: {},
    prefix_oob_allowed: false,
    prefix_oob_kept: {},
    kept: 0,
    capped: 0,
    second_pass_missing: 0,
    planned: 0,
    max,
    bounds: bornes,
    prefix_lengths: {},
    aggs_entries: 0,
    body_shapes: {},
    endpoints: {},
    prod_status: { unweighted: {}, weighted: {} },
  };
}

/**
 * Accumulateur de `prepare` (première passe) : une entrée par corps distinct,
 * garde des préfixes calculée à la première occurrence. Le corps n'est gardé
 * que si `garderCorps` (en mémoire) ; sinon une seconde passe le relit pour les
 * seules entrées retenues (fichier de plusieurs centaines de Mo).
 */
export function accumulateur({ bornes = BORNES_DEFAUT, max = 5000, fichiers = 1, garderCorps = true, statutsExclus = [], prefixeHorsBornesAdmis = false } = {}) {
  const prep = prepVide({ bornes, max, fichiers });
  const parEmpreinte = new Map();
  // run E : statuts de production à écarter (422 : corps refusé par le backend
  // en production, sans valeur de comparaison) ; une entrée n'est écartée que si
  // TOUS ses statuts sont dans l'ensemble (422 + 200 reste).
  const exclusStatut = new Set(statutsExclus.map(String));
  for (const code of exclusStatut) prep.excluded[`prod_status_${code}`] = 0;
  prep.prefix_oob_allowed = prefixeHorsBornesAdmis;
  return {
    prep,
    parEmpreinte,
    illisible() {
      prep.input_lines += 1;
      prep.unreadable_lines += 1;
    },
    ajouter(entree) {
      prep.input_lines += 1;
      const endpoint = typeof entree?.endpoint === 'string' ? entree.endpoint : 'unknown';
      if (entree?.es === undefined || entree?.es === null) {
        incrementer(prep.without_body, `${endpoint}|${typeof entree?.reason === 'string' ? entree.reason : 'no reason'}`);
        return;
      }
      if (typeof entree.es !== 'object' || Array.isArray(entree.es)) {
        prep.invalid_body += 1;
        return;
      }
      prep.with_body += 1;
      const h = empreinte(entree.es);
      const prodCount = Number.isFinite(Number(entree.count)) ? Number(entree.count) : 1;
      const timeoutMs = Number(entree.timeoutMs) > 0 ? Number(entree.timeoutMs) : null;
      const sampleRank = Number.isInteger(entree.sampleRank) && entree.sampleRank >= 0 ? entree.sampleRank : null;
      const deja = parEmpreinte.get(h);
      if (deja) {
        prep.duplicates_merged += 1;
        deja.prodCount += prodCount;
        fusionnerStatuts(deja.prodStatuses, entree.statuses);
        if (timeoutMs && (!deja.timeoutMs || timeoutMs > deja.timeoutMs)) deja.timeoutMs = timeoutMs;
        if (sampleRank !== null && (deja.sampleRank === null || sampleRank < deja.sampleRank)) deja.sampleRank = sampleRank;
        return;
      }
      const garde = gardePrefixes(entree.es, bornes);
      for (const { field, length } of garde.longueurs) {
        prep.prefix_lengths[field] = prep.prefix_lengths[field] || {};
        incrementer(prep.prefix_lengths[field], String(length));
      }
      let exclu = null;
      let prefixOob = false;
      if (garde.horsBornes.length > 0 && prefixeHorsBornesAdmis) {
        // run E (classe synthétique prefix-oob, image corrigée #29) : gardée,
        // comptée par champ et longueur.
        prefixOob = true;
        for (const { field, length } of garde.horsBornes) {
          prep.prefix_oob_kept[field] = prep.prefix_oob_kept[field] || {};
          incrementer(prep.prefix_oob_kept[field], String(length));
        }
        if (garde.autres.length > 0) exclu = 'other_prefix_form_on_bounded_field';
      } else if (garde.horsBornes.length > 0) {
        exclu = 'date_prefix_out_of_bounds';
        for (const { field, length } of garde.horsBornes) {
          prep.excluded_prefix_lengths[field] = prep.excluded_prefix_lengths[field] || {};
          incrementer(prep.excluded_prefix_lengths[field], String(length));
        }
      } else if (garde.autres.length > 0) {
        exclu = 'other_prefix_form_on_bounded_field';
      }
      const prodStatuses = {};
      fusionnerStatuts(prodStatuses, entree.statuses);
      parEmpreinte.set(h, {
        h,
        endpoint,
        prodStatuses,
        prodCount,
        timeoutMs,
        sampleRank,
        exclu,
        prefixOob,
        forme: Object.keys(entree.es).sort().join(','),
        aggs: Boolean(entree.es.aggs || entree.es.aggregations),
        body: garderCorps ? entree.es : null,
      });
    },
    /**
     * Entrées retenues (hors exclusions), en ordre de PRIORITÉ : rang de
     * l'échantillon (`sampleRank`, 9 sans rang) puis empreinte. Un rejeu coupé
     * par son budget a joué d'abord les requêtes les plus importantes ; `--max`
     * garde les N premières dans cet ordre.
     */
    selection() {
      prep.unique_bodies = parEmpreinte.size;
      const gardes = [];
      for (const candidat of parEmpreinte.values()) {
        if (!candidat.exclu && exclusStatut.size > 0) {
          // Statuts fusionnés sur tous les doublons : la décision se prend ici.
          const statuts = Object.keys(candidat.prodStatuses);
          if (statuts.length > 0 && statuts.every((statut) => exclusStatut.has(statut))) candidat.exclu = `prod_status_${statuts.sort().join('+')}`;
        }
        if (candidat.exclu) incrementer(prep.excluded, candidat.exclu);
        else gardes.push(candidat);
      }
      gardes.sort((a, b) => (a.sampleRank ?? 9) - (b.sampleRank ?? 9) || (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
      prep.kept = gardes.length;
      const retenus = gardes.slice(0, Math.max(0, max));
      prep.capped = gardes.length - retenus.length;
      return retenus;
    },
    /** Lignes du plan (corps présents seulement) et statistiques du plan. */
    plan(retenus) {
      const plan = [];
      for (const candidat of retenus) {
        if (!candidat.body) {
          prep.second_pass_missing += 1;
          continue;
        }
        const ligne = { i: plan.length, h: candidat.h, endpoint: candidat.endpoint, prodStatuses: candidat.prodStatuses, prodCount: candidat.prodCount };
        if (candidat.timeoutMs) ligne.timeoutMs = candidat.timeoutMs;
        if (candidat.sampleRank !== null && candidat.sampleRank !== undefined) ligne.sampleRank = candidat.sampleRank;
        if (candidat.prefixOob) ligne.prefixOob = true;
        ligne.body = candidat.body;
        plan.push(ligne);
        if (candidat.aggs) prep.aggs_entries += 1;
        incrementer(prep.body_shapes, candidat.forme);
        incrementer(prep.endpoints, candidat.endpoint);
        const cle = cleStatutProd(candidat.prodStatuses);
        incrementer(prep.prod_status.unweighted, cle);
        incrementer(prep.prod_status.weighted, cle, candidat.prodCount);
      }
      prep.planned = plan.length;
      return plan;
    },
  };
}

/**
 * `prepare` en mémoire : dédoublonnage, garde des préfixes, ordre déterministe
 * (empreinte), plafond. Rend `{ plan, prep }` ; `prep` ne porte que des comptes.
 */
export function preparer(entrees, { bornes = BORNES_DEFAUT, max = 5000, lignesIllisibles = 0, fichiers = 1, statutsExclus = [], prefixeHorsBornesAdmis = false } = {}) {
  const acc = accumulateur({ bornes, max, fichiers, garderCorps: true, statutsExclus, prefixeHorsBornesAdmis });
  for (let n = 0; n < lignesIllisibles; n += 1) acc.illisible();
  for (const entree of entrees) acc.ajouter(entree);
  const plan = acc.plan(acc.selection());
  return { plan, prep: acc.prep };
}

const verifierLisible = (chemin) => {
  try {
    accessSync(chemin, constants.R_OK);
  } catch (error) {
    throw new ErreurUsage(`fichier illisible : ${chemin} (${error.code || 'erreur'})`);
  }
};

/**
 * Lecture NDJSON en flux (fichiers de plusieurs centaines de Mo) : chaque objet
 * lu, ou `null` pour une ligne illisible (jamais citée).
 */
export async function* lignesNdjson(chemin) {
  verifierLisible(chemin);
  const lecteur = createInterface({ input: createReadStream(chemin, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const ligne of lecteur) {
    if (!ligne.trim()) continue;
    let objet = null;
    try {
      objet = JSON.parse(ligne);
    } catch {
      objet = null;
    }
    yield objet && typeof objet === 'object' ? objet : null;
  }
}

/** Lecture NDJSON complète : objets lus et nombre de lignes illisibles. */
export async function lireNdjson(chemin) {
  const objets = [];
  let illisibles = 0;
  for await (const objet of lignesNdjson(chemin)) {
    if (objet) objets.push(objet);
    else illisibles += 1;
  }
  return { objets, illisibles };
}

/**
 * `prepare` sur fichiers, en deux passes : la première compte et choisit (sans
 * garder les corps), la seconde relit les seuls corps retenus.
 */
export async function preparerFichiers(fichiers, { bornes = BORNES_DEFAUT, max = 5000, statutsExclus = [], prefixeHorsBornesAdmis = false } = {}) {
  const acc = accumulateur({ bornes, max, fichiers: fichiers.length, garderCorps: false, statutsExclus, prefixeHorsBornesAdmis });
  for (const fichier of fichiers) {
    for await (const objet of lignesNdjson(fichier)) {
      if (objet) acc.ajouter(objet);
      else acc.illisible();
    }
  }
  const retenus = acc.selection();
  const parH = new Map(retenus.map((candidat) => [candidat.h, candidat]));
  let restants = parH.size;
  for (const fichier of fichiers) {
    if (restants === 0) break;
    for await (const objet of lignesNdjson(fichier)) {
      if (!objet?.es || typeof objet.es !== 'object' || Array.isArray(objet.es)) continue;
      const candidat = parH.get(empreinte(objet.es));
      if (candidat && !candidat.body) {
        candidat.body = objet.es;
        restants -= 1;
        if (restants === 0) break;
      }
    }
  }
  const plan = acc.plan(retenus);
  return { plan, prep: acc.prep };
}

const ecrirePrive = (chemin, texte) => {
  writeFileSync(chemin, texte, { mode: 0o600 });
  chmodSync(chemin, 0o600);
};

const ecrirePublic = (chemin, objet) => writeFileSync(chemin, `${JSON.stringify(objet, null, 2)}\n`);

const totalDe = (total) => {
  if (total === null || total === undefined) return null;
  if (typeof total === 'number') return { value: total, relation: 'eq' };
  if (typeof total === 'object' && typeof total.value === 'number') return { value: total.value, relation: total.relation || 'eq' };
  return null;
};

const classeHttp = (statut) => (statut >= 500 ? 'http_5xx' : statut >= 400 ? 'http_4xx' : 'http_other');

/** Une requête rejouée : capture privée (identifiants, scores, agrégations). */
export async function jouerUne(entree, { url, index, engine, timeoutMs }) {
  const delai = entree.timeoutMs ?? timeoutMs;
  const capture = { i: entree.i, h: entree.h, engine, status: 0, timedOut: false, errorClass: null, ms: null, took: null, total: null, size: 0, hits: [], maxScore: null, aggs: null };
  const debut = performance.now();
  let reponse;
  let texte;
  try {
    reponse = await fetch(`${url.replace(/\/+$/, '')}/${index}/_search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(entree.body),
      signal: AbortSignal.timeout(delai),
    });
    texte = await reponse.text();
  } catch (error) {
    capture.ms = Math.round((performance.now() - debut) * 10) / 10;
    const delaiDepasse = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    capture.timedOut = delaiDepasse;
    capture.errorClass = delaiDepasse ? 'timeout' : 'network';
    return capture;
  }
  capture.ms = Math.round((performance.now() - debut) * 10) / 10;
  capture.status = reponse.status;
  let json = null;
  try {
    json = JSON.parse(texte);
  } catch {
    json = null;
  }
  if (reponse.status !== 200) {
    capture.errorClass = classeHttp(reponse.status);
    // Type d'erreur du moteur seulement (jamais `reason`, qui peut citer la requête).
    const type = json?.error?.type;
    if (typeof type === 'string') capture.errorType = type;
    return capture;
  }
  if (!json || typeof json !== 'object') {
    capture.errorClass = 'parse';
    return capture;
  }
  capture.took = typeof json.took === 'number' ? json.took : null;
  capture.total = totalDe(json.hits?.total);
  const hits = Array.isArray(json.hits?.hits) ? json.hits.hits : [];
  capture.hits = hits.map((hit) => {
    const ligne = [hit?._id ?? null, typeof hit?._score === 'number' ? hit._score : null];
    if (Array.isArray(hit?.sort)) ligne.push(hit.sort);
    return ligne;
  });
  capture.size = capture.hits.length;
  capture.maxScore = typeof json.hits?.max_score === 'number' ? json.hits.max_score : null;
  capture.aggs = json.aggregations && typeof json.aggregations === 'object' ? json.aggregations : null;
  return capture;
}

/**
 * Squelette d'un corps, sans valeur : clés et structure gardées, chaîne →
 * "<s>", nombre → "<n>", booléen → "<b>" ; les tableaux gardent le squelette de
 * chaque élément. Seule chose tirée d'un corps admise dans une méta publique.
 */
export function shapeOf(corps) {
  if (corps === null || corps === undefined) return null;
  if (typeof corps === 'string') return '<s>';
  if (typeof corps === 'number') return '<n>';
  if (typeof corps === 'boolean') return '<b>';
  if (Array.isArray(corps)) return corps.map((element) => shapeOf(element));
  if (typeof corps === 'object') return Object.fromEntries(Object.entries(corps).map(([cle, valeur]) => [cle, shapeOf(valeur)]));
  return '<?>';
}

const estErreur = (capture) => !capture || capture.timedOut === true || capture.status !== 200 || capture.errorClass != null;

/**
 * Rejeu séquentiel d'un plan contre un moteur, borné par un budget de temps.
 * `ecrire(capture)` reçoit chaque capture dès qu'elle est prise. Rend la méta
 * (comptes et latences seulement).
 */
export async function rejouer(plan, { url, index, engine, timeoutMs = 30000, budgetS = 900, maxRequetes = Infinity, arretReseau = false, apres = null, ecrire = () => {}, progres = () => {} }) {
  const debut = Date.now();
  const latences = [];
  const erreurs = {};
  let joues = 0;
  let ok = 0;
  let delais = 0;
  let sautees = 0;
  let arret = 'end';
  let tueuse = null;
  // Budget total dur : plus aucune requête lancée une fois le budget dépensé
  // (dépassement possible d'au plus un délai de requête, celle en cours).
  for (const entree of plan) {
    // run E : reprise après une requête tueuse, sur un moteur relancé.
    if (apres !== null && Number(entree.i) <= apres) {
      sautees += 1;
      continue;
    }
    if (joues >= maxRequetes) {
      arret = 'max_requests';
      break;
    }
    if ((Date.now() - debut) / 1000 >= budgetS) {
      arret = 'budget';
      break;
    }
    const capture = await jouerUne(entree, { url, index, engine, timeoutMs });
    joues += 1;
    if (typeof capture.ms === 'number') latences.push(capture.ms);
    if (estErreur(capture)) {
      incrementer(erreurs, capture.errorClass || 'http_other');
      if (capture.timedOut) delais += 1;
    } else ok += 1;
    ecrire(capture);
    if (joues % 100 === 0) progres(joues);
    // run E (VM D : surch tué par une requête, les 14 711 suivantes en
    // `network` en ~20 ms) : la première erreur réseau (connexion refusée,
    // coupée, fermée ; pas un délai) arrête le rejeu et nomme la requête.
    if (arretReseau && capture.errorClass === 'network') {
      arret = 'network_error';
      tueuse = { i: entree.i, endpoint: entree.endpoint ?? null, prodStatuses: entree.prodStatuses ?? null, shape: shapeOf(entree.body) };
      break;
    }
  }
  let hote = null;
  try {
    hote = new URL(url).host;
  } catch {
    hote = null;
  }
  return {
    schema: SCHEMA_META,
    engine,
    url: hote,
    index,
    planned: plan.length,
    start_after: apres,
    skipped: sautees,
    run: joues,
    not_run: plan.length - sautees - joues,
    stopped_by: arret,
    ...(tueuse ? { killer: tueuse } : {}),
    ok,
    errors: erreurs,
    timeouts: delais,
    latency_ms: { p50: percentile(latences, 50), p95: percentile(latences, 95), p99: percentile(latences, 99), max: latences.length ? Math.max(...latences) : null },
    wall_s: Math.round((Date.now() - debut) / 100) / 10,
    budget_s: budgetS,
    max_requests: Number.isFinite(maxRequetes) ? maxRequetes : null,
    timeout_ms: timeoutMs,
  };
}

// ---- classement --------------------------------------------------------------
const ECART_RELATIF = 1e-6;
const proches = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') {
    if (a === b) return true;
    const echelle = Math.max(Math.abs(a), Math.abs(b));
    return echelle === 0 ? true : Math.abs(a - b) / echelle <= ECART_RELATIF;
  }
  return canonique(a) === canonique(b);
};

/** Clé d'ordre d'un hit : son `sort` s'il existe, sinon son `_score`. */
const cleOrdre = (hit) => (hit.length > 2 && Array.isArray(hit[2]) ? hit[2] : [hit[1] ?? null]);
const memeCle = (a, b) => canonique(a) === canonique(b);
const clesProches = (a, b) => a.length === b.length && a.every((valeur, i) => proches(valeur, b[i]));

/** Groupes de positions consécutives de clé d'ordre identique (côté ES). */
export function groupesEx(hits) {
  const groupes = [];
  let debut = 0;
  for (let i = 1; i <= hits.length; i += 1) {
    if (i === hits.length || !memeCle(cleOrdre(hits[i]), cleOrdre(hits[debut]))) {
      groupes.push([debut, i]);
      debut = i;
    }
  }
  return hits.length ? groupes : [];
}

const memeEnsemble = (a, b) => {
  if (a.length !== b.length) return false;
  const compte = new Map();
  for (const id of a) compte.set(id, (compte.get(id) || 0) + 1);
  for (const id of b) {
    const n = compte.get(id);
    if (!n) return false;
    compte.set(id, n - 1);
  }
  return true;
};

/**
 * Ordre à ex aequo près : chaque groupe d'ES (clé identique) retrouve les mêmes
 * identifiants aux mêmes positions côté surch, et surch voit lui aussi une
 * égalité dans la fenêtre. `bord` : le dernier groupe d'une page pleine peut
 * porter d'autres membres si la fenêtre surch est une égalité à la clé du bord.
 */
function verifierGroupes(es, surch, { bord = false } = {}) {
  if (es.hits.length !== surch.hits.length) return false;
  const groupes = groupesEx(es.hits);
  for (let g = 0; g < groupes.length; g += 1) {
    const [debut, fin] = groupes[g];
    const fenetre = surch.hits.slice(debut, fin);
    const cleSurch = cleOrdre(fenetre[0]);
    const egaliteSurch = fenetre.every((hit) => memeCle(cleOrdre(hit), cleSurch));
    if (!egaliteSurch) return false;
    const dernier = g === groupes.length - 1;
    if (dernier && bord) {
      if (!clesProches(cleSurch, cleOrdre(es.hits[debut]))) return false;
      continue;
    }
    if (
      !memeEnsemble(
        es.hits.slice(debut, fin).map((hit) => hit[0]),
        fenetre.map((hit) => hit[0]),
      )
    ) {
      return false;
    }
  }
  return true;
}

const memeTotal = (a, b) => (a === null && b === null) || (a !== null && b !== null && a.value === b.value && a.relation === b.relation);

/** Comparaison bit à bit des `_score` des identifiants communs. */
export function bitsDeScore(es, surch) {
  const scoresSurch = new Map(surch.hits.map((hit) => [hit[0], hit[1]]));
  let compares = 0;
  let egaux = 0;
  let prochesN = 0;
  let differents = 0;
  for (const [id, scoreEs] of es.hits) {
    if (!scoresSurch.has(id)) continue;
    const scoreSurch = scoresSurch.get(id);
    if (scoreEs === null && scoreSurch === null) continue;
    compares += 1;
    if (scoreEs === scoreSurch) egaux += 1;
    else if (typeof scoreEs === 'number' && typeof scoreSurch === 'number' && proches(scoreEs, scoreSurch)) prochesN += 1;
    else differents += 1;
  }
  if (compares === 0) return 'n/a';
  if (differents > 0) return 'diff';
  return prochesN > 0 ? 'close' : 'equal';
}

/** Classe des hits seuls (200/200), sans les agrégations. */
function classeHits(es, surch, entree, { pagePleine: pagePleineForcee } = {}) {
  const idsEs = es.hits.map((hit) => hit[0]);
  const idsSurch = surch.hits.map((hit) => hit[0]);
  const totalEgal = memeTotal(es.total, surch.total);
  const memeOrdre = idsEs.length === idsSurch.length && idsEs.every((id, i) => id === idsSurch[i]);
  if (memeOrdre) return totalEgal ? 'identical' : 'total_only_diff';
  if (memeEnsemble(idsEs, idsSurch)) return verifierGroupes(es, surch) ? 'tie_order' : 'order_diff';
  const taille = Number.isFinite(Number(entree?.body?.size)) ? Number(entree.body.size) : 10;
  const totalEs = es.total?.value ?? null;
  const pagePleine = pagePleineForcee ?? (es.hits.length > 0 && es.hits.length === taille && (es.total?.relation === 'gte' || (totalEs !== null && totalEs > es.hits.length)));
  if (pagePleine && verifierGroupes(es, surch, { bord: true })) return 'tie_boundary';
  return 'set_diff';
}

/** Classe des dix premiers hits (même nomenclature), pour une paire 200/200. */
export function classeTop10(es, surch, entree = {}) {
  const taille = Number.isFinite(Number(entree?.body?.size)) ? Number(entree.body.size) : 10;
  const tailleTop = Math.min(10, taille);
  const tronquer = (capture) => ({ ...capture, hits: capture.hits.slice(0, 10) });
  // Fenêtre de 10 coupée dans une page plus longue : le bord du top 10 se juge
  // comme une page pleine (une égalité peut continuer au rang 11).
  return classeHits(tronquer(es), tronquer(surch), { body: { size: tailleTop } }, { pagePleine: es.hits.length > 10 ? true : undefined });
}

/**
 * Classe primaire d'une paire de captures (préséance de CLASSES), drapeaux et
 * détail privé (positions, identifiants).
 */
export function classer(es, surch, entree = {}) {
  const details = { firstDiff: null, onlyEs: [], onlySurch: [] };
  if (!es && !surch) return { classe: 'not_run_both', drapeaux: {}, details };
  if (!es) return { classe: 'not_run_es', drapeaux: {}, details };
  if (!surch) return { classe: 'not_run_surch', drapeaux: {}, details };
  const erreurEs = estErreur(es);
  const erreurSurch = estErreur(surch);
  const drapeaux = { statusEs: es.status, statusSurch: surch.status };
  if (erreurEs && erreurSurch) {
    if (es.timedOut && surch.timedOut) return { classe: 'both_timeout', drapeaux, details };
    return { classe: es.status === surch.status && es.errorClass === surch.errorClass ? 'both_error_same_status' : 'both_error_diff_status', drapeaux, details };
  }
  if (erreurEs) return { classe: 'es_only_error', drapeaux, details };
  if (erreurSurch) return { classe: 'surch_only_error', drapeaux, details };
  const hitsClasse = classeHits(es, surch, entree);
  Object.assign(drapeaux, {
    totalEqual: memeTotal(es.total, surch.total),
    scoreBits: bitsDeScore(es, surch),
    sizeEs: es.hits.length,
    sizeSurch: surch.hits.length,
    hitsClass: hitsClasse,
    top10Class: classeTop10(es, surch, entree),
  });
  const idsEs = es.hits.map((hit) => hit[0]);
  const idsSurch = surch.hits.map((hit) => hit[0]);
  const borne = Math.max(idsEs.length, idsSurch.length);
  for (let i = 0; i < borne; i += 1) {
    if (idsEs[i] !== idsSurch[i]) {
      details.firstDiff = i;
      break;
    }
  }
  const ensembleSurch = new Set(idsSurch);
  const ensembleEs = new Set(idsEs);
  details.onlyEs = idsEs.filter((id) => !ensembleSurch.has(id)).slice(0, 20);
  details.onlySurch = idsSurch.filter((id) => !ensembleEs.has(id)).slice(0, 20);
  if (es.aggs !== null || surch.aggs !== null) {
    const egal = canonique(es.aggs) === canonique(surch.aggs);
    drapeaux.aggsEqual = egal;
    return { classe: egal ? 'agg_equal' : 'agg_diff', drapeaux, details };
  }
  return { classe: hitsClasse, drapeaux, details };
}

const latenceDe = (captures) => {
  const latences = captures.map((capture) => capture.ms).filter((valeur) => typeof valeur === 'number' && Number.isFinite(valeur));
  return { p50: percentile(latences, 50), p95: percentile(latences, 95), p99: percentile(latences, 99), max: latences.length ? Math.max(...latences) : null, run: captures.length, timeouts: captures.filter((capture) => capture.timedOut).length };
};

/**
 * `diff` sans entrées/sorties : détail privé par entrée du plan et résumé
 * public (comptes seulement : ni identifiant, ni empreinte, ni valeur).
 */
export function comparer(plan, capturesEs, capturesSurch, { metaEs = null, metaSurch = null } = {}) {
  const parH = (captures) => new Map(captures.map((capture) => [capture.h, capture]));
  const es = parH(capturesEs);
  const surch = parH(capturesSurch);
  const vide = () => Object.fromEntries(CLASSES.map((classe) => [classe, 0]));
  const resume = {
    schema: SCHEMA_RESUME,
    generated_at: new Date().toISOString(),
    status: 'reported',
    coverage: { planned: plan.length, compared: 0, es_run: 0, surch_run: 0 },
    classes: { unweighted: vide(), weighted: vide() },
    top10_classes: { unweighted: vide(), weighted: vide() },
    classes_by_prod_status: {},
    flags: { scoreBits: { equal: 0, close: 0, diff: 0, 'n/a': 0 }, totalEqual: { true: 0, false: 0 } },
    latency_ms: {},
    differences: 0,
    notes: [],
  };
  const details = [];
  for (const entree of plan) {
    const captureEs = es.get(entree.h) || null;
    const captureSurch = surch.get(entree.h) || null;
    if (captureEs) resume.coverage.es_run += 1;
    if (captureSurch) resume.coverage.surch_run += 1;
    if (captureEs && captureSurch) resume.coverage.compared += 1;
    const { classe, drapeaux, details: detail } = classer(captureEs, captureSurch, entree);
    resume.classes.unweighted[classe] += 1;
    resume.classes.weighted[classe] += Number(entree.prodCount) || 0;
    // Top 10 : même classe que la page entière hors 200/200 et agrégations.
    const classeTop = drapeaux.top10Class && !['agg_equal', 'agg_diff'].includes(classe) ? drapeaux.top10Class : classe;
    resume.top10_classes.unweighted[classeTop] += 1;
    resume.top10_classes.weighted[classeTop] += Number(entree.prodCount) || 0;
    const cle = cleStatutProd(entree.prodStatuses);
    resume.classes_by_prod_status[cle] = resume.classes_by_prod_status[cle] || vide();
    resume.classes_by_prod_status[cle][classe] += 1;
    if (drapeaux.scoreBits) resume.flags.scoreBits[drapeaux.scoreBits] += 1;
    if (typeof drapeaux.totalEqual === 'boolean') resume.flags.totalEqual[String(drapeaux.totalEqual)] += 1;
    if (ECARTS.has(classe)) resume.differences += 1;
    details.push({ i: entree.i, h: entree.h, endpoint: entree.endpoint, prodStatuses: entree.prodStatuses, prodCount: entree.prodCount, sampleRank: entree.sampleRank ?? null, class: classe, top10Class: classeTop, flags: drapeaux, ...detail, msEs: captureEs?.ms ?? null, msSurch: captureSurch?.ms ?? null });
  }
  resume.latency_ms.es = metaEs?.latency_ms ? { ...metaEs.latency_ms, run: metaEs.run, timeouts: metaEs.timeouts, source: 'meta' } : { ...latenceDe(capturesEs), source: 'captures' };
  resume.latency_ms.surch = metaSurch?.latency_ms ? { ...metaSurch.latency_ms, run: metaSurch.run, timeouts: metaSurch.timeouts, source: 'meta' } : { ...latenceDe(capturesSurch), source: 'captures' };
  resume.notes.push('classes: identical, tie_order (same ids, order differs only inside groups of equal sort key on both engines), tie_boundary (last group of a full page cut by the page size), then real differences (total_only_diff, order_diff, set_diff, agg_diff, *_only_error, both_error_diff_status)');
  resume.notes.push('top10_classes: the same classification restricted to the first 10 hits of each engine (a cut inside a tie at rank 10 is tie_boundary)');
  resume.notes.push('weighted counts use the production occurrence count of each distinct request; no request value, id or hash is kept in this file (private details hold them)');
  if (resume.coverage.compared < plan.length) resume.notes.push(`${plan.length - resume.coverage.compared} planned request(s) not compared (budget or capture missing)`);
  return { resume, details };
}

// ---- échantillon borné et déterministe (au moment du bundle) ----------------
// Le fichier semaine (plusieurs centaines de Mo, plusieurs centaines de milliers
// de corps distincts) ne se rejoue pas en entier sur la VM : `sample` en tire un
// échantillon borné, en ordre de priorité. Rangs (le plus bas l'emporte) :
//   0 prod_error   toutes les requêtes distinctes qui ont rendu 400 ou 5xx en
//                  production (422 n'en est pas : validation du backend) ;
//   1 top          les --top plus fréquentes en production (départage : empreinte) ;
//   2 shape        par forme de corps (`esShape`), --per-shape requêtes dans
//                  l'ordre de sha256(graine + empreinte) : toutes les formes ;
//   3 date_prefix  TOUTES les requêtes portant un préfixe de date DANS les bornes.
// Un préfixe de date hors bornes (1 à 3 ou 7 caractères, ou forme voisine sur un
// champ borné) n'entre JAMAIS dans l'échantillon : il va au fichier local
// --out-excluded (mode 600), compté par champ et longueur.
export const SCHEMA_ECHANTILLON = 'campaign-v1/realq-sample';
export const RANGS_ECHANTILLON = { prod_error: 0, top: 1, shape: 2, date_prefix: 3 };
const LIMITE_GET = 'GET-based only: prod POST /search and POST /agg bodies are not in the access logs (71.6 % of search traffic)';

/** Requête en erreur en production : 400 ou 5xx (422 exclu : validation). */
export const erreurProd = (statuts) => Object.keys(statuts || {}).some((statut) => statut === '400' || /^5\d\d$/.test(statut));

const TYPES_MATCH = new Set(['match', 'match_phrase', 'multi_match', 'match_phrase_prefix', 'fuzzy', 'query_string', 'simple_query_string', 'match_bool_prefix']);
const TYPES_PREFIX = new Set(['prefix', 'wildcard', 'regexp']);
const TYPES_GEO = new Set(['geo_distance', 'geo_bounding_box', 'geo_shape', 'geo_polygon']);
const STRUCTURE = new Set(['bool', 'must', 'should', 'filter', 'must_not', 'function_score', 'query', 'functions', 'dis_max', 'queries', 'constant_score', 'boosting', 'positive', 'negative', 'nested']);
export const TYPES_CLAUSES = ['match', 'range', 'prefix', 'geo_distance', 'ids', 'aggs', 'other'];
// Recherche par identifiant : `ids`, ou term/terms/match sur `_id` ou `UID`
// (route GET /id/:id de deces-backend : match sur UID).
const CHAMPS_ID = ['_id', 'UID'];
const surIdentifiant = (valeur) => valeur && typeof valeur === 'object' && CHAMPS_ID.some((champ) => Object.prototype.hasOwnProperty.call(valeur, champ));

/** Types de clauses d'un corps ES (présence, pas de valeur). */
export function typesDeClauses(corps) {
  const types = new Set();
  const marcher = (noeud, profondeur) => {
    if (profondeur > 64 || noeud === null || typeof noeud !== 'object') return;
    if (Array.isArray(noeud)) {
      for (const element of noeud) marcher(element, profondeur + 1);
      return;
    }
    for (const [cle, valeur] of Object.entries(noeud)) {
      if (STRUCTURE.has(cle)) marcher(valeur, profondeur + 1);
      else if ((TYPES_MATCH.has(cle) || cle === 'term' || cle === 'terms') && surIdentifiant(valeur)) types.add('ids');
      else if (TYPES_MATCH.has(cle)) types.add('match');
      else if (cle === 'range') types.add('range');
      else if (TYPES_PREFIX.has(cle)) types.add('prefix');
      else if (TYPES_GEO.has(cle)) types.add('geo_distance');
      else if (cle === 'ids') types.add('ids');
      else if (valeur !== null && typeof valeur === 'object') types.add('other');
    }
  };
  if (corps?.query) marcher({ query: corps.query }, 0);
  if (corps?.aggs || corps?.aggregations) types.add('aggs');
  return types;
}

const cleGraine = (graine, h) => createHash('sha256').update(`${graine}${h}`).digest('hex');
const parCle = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Ligne de l'échantillon (format d'entrée de `prepare`), corps JSON déjà sérialisé. */
export function ligneEchantillon(candidat, corpsJson) {
  const tete = { endpoint: candidat.endpoint, statuses: candidat.prodStatuses, count: candidat.prodCount, esShape: candidat.forme };
  if (candidat.timeoutMs) tete.timeoutMs = candidat.timeoutMs;
  const debut = JSON.stringify(tete).slice(0, -1);
  return `${debut},"es":${corpsJson},"sampleReasons":${JSON.stringify(candidat.raisons)},"sampleRank":${candidat.rang}}`;
}

const octetsLigne = (candidat) => Buffer.byteLength(ligneEchantillon(candidat, '')) + candidat.octetsCorps + 1;

/**
 * Sélection pure sur les candidats distincts (première passe) : raisons, rang,
 * rognage aux plafonds (date_prefix seuls d'abord, puis formes au-delà d'une
 * par forme ; jamais prod_error ni top). Rend les retenus en ordre (rang,
 * empreinte) et le bilan du rognage.
 */
export function echantillonner(candidats, { graine = 'campaign-v1-d', top = 3000, parForme = 5, maxRequetes = 20000, maxOctets = 25000000 } = {}) {
  const eligibles = candidats.filter((candidat) => !candidat.exclu);
  const choix = new Map();
  const ajouter = (candidat, raison, extra = {}) => {
    let entree = choix.get(candidat.h);
    if (!entree) {
      entree = { ...candidat, raisons: [], rang: 9, cle: cleGraine(graine, candidat.h), posForme: null };
      choix.set(candidat.h, entree);
    }
    if (!entree.raisons.includes(raison)) entree.raisons.push(raison);
    entree.rang = Math.min(entree.rang, RANGS_ECHANTILLON[raison]);
    Object.assign(entree, extra);
  };
  const population = { prod_error: 0, date_prefix: 0 };
  for (const candidat of eligibles) {
    if (erreurProd(candidat.prodStatuses)) {
      population.prod_error += 1;
      ajouter(candidat, 'prod_error');
    }
  }
  const parFrequence = [...eligibles].sort((a, b) => b.prodCount - a.prodCount || parCle(a.h, b.h));
  for (const candidat of parFrequence.slice(0, Math.max(0, top))) ajouter(candidat, 'top');
  const formes = new Map();
  for (const candidat of eligibles) {
    if (!formes.has(candidat.forme)) formes.set(candidat.forme, []);
    formes.get(candidat.forme).push({ candidat, cle: cleGraine(graine, candidat.h) });
  }
  for (const groupe of formes.values()) {
    groupe.sort((a, b) => parCle(a.cle, b.cle));
    groupe.slice(0, Math.max(0, parForme)).forEach(({ candidat }, position) => {
      ajouter(candidat, 'shape');
      const entree = choix.get(candidat.h);
      entree.posForme = entree.posForme === null ? position : Math.min(entree.posForme, position);
    });
  }
  for (const candidat of eligibles) {
    if (candidat.datePrefix) {
      population.date_prefix += 1;
      ajouter(candidat, 'date_prefix');
    }
  }
  for (const entree of choix.values()) entree.raisons.sort((a, b) => RANGS_ECHANTILLON[a] - RANGS_ECHANTILLON[b]);
  // Plafonds : rognage déterministe, rang le plus haut d'abord.
  let total = choix.size;
  let octets = 0;
  for (const entree of choix.values()) {
    entree.octets = octetsLigne(entree);
    octets += entree.octets;
  }
  const depasse = () => total > maxRequetes || octets > maxOctets;
  const rognage = { date_prefix: 0, shape: 0, cause: null, cap_exceeded_after_trim: false, requests_before: total, bytes_before: octets };
  if (depasse()) rognage.cause = total > maxRequetes && octets > maxOctets ? 'max_requests+max_bytes' : total > maxRequetes ? 'max_requests' : 'max_bytes';
  const retirer = (entree, raison) => {
    choix.delete(entree.h);
    total -= 1;
    octets -= entree.octets;
    rognage[raison] += 1;
  };
  if (depasse()) {
    const datesSeules = [...choix.values()].filter((entree) => entree.rang === 3).sort((a, b) => parCle(b.cle, a.cle));
    for (const entree of datesSeules) {
      if (!depasse()) break;
      retirer(entree, 'date_prefix');
    }
  }
  if (depasse()) {
    const formesAuDela = [...choix.values()].filter((entree) => entree.rang === 2 && entree.posForme !== null && entree.posForme >= 1).sort((a, b) => b.posForme - a.posForme || parCle(b.cle, a.cle));
    for (const entree of formesAuDela) {
      if (!depasse()) break;
      retirer(entree, 'shape');
    }
  }
  rognage.cap_exceeded_after_trim = depasse();
  const retenus = [...choix.values()].sort((a, b) => a.rang - b.rang || parCle(a.h, b.h));
  return { retenus, rognage, population, formes: { total: formes.size } };
}

/**
 * `sample` sur fichiers, en deux passes : la première dédoublonne, garde et
 * classe (sans garder les corps) ; la seconde écrit l'échantillon et le
 * fichier local des exclues.
 */
export async function echantillonnerFichiers(fichiers, { bornes = BORNES_DEFAUT, graine = 'campaign-v1-d', top = 3000, parForme = 5, maxRequetes = 20000, maxOctets = 25000000, sortie, sortieExclues }) {
  const resume = {
    schema: SCHEMA_ECHANTILLON,
    generated_at: new Date().toISOString(),
    seed: graine,
    params: { top, per_shape: parForme, max_requests: maxRequetes, max_bytes: maxOctets, bounds: bornes },
    input: { files: fichiers.length, lines: 0, unreadable_lines: 0, with_body: 0, without_body: 0, invalid_body: 0, distinct_bodies: 0, duplicates_merged: 0 },
    reasons: {},
    overlaps: {},
    ranks: {},
    shapes: { total: 0, coverable: 0, covered: 0 },
    clause_kinds: { population: Object.fromEntries(TYPES_CLAUSES.map((type) => [type, 0])), sample: Object.fromEntries(TYPES_CLAUSES.map((type) => [type, 0])) },
    prod_status: { unweighted: {}, weighted: {} },
    endpoints: {},
    excluded: { total: 0, by_reason: { date_prefix_out_of_bounds: 0, other_prefix_form_on_bounded_field: 0 }, by_field_length: {}, other_forms_by_field: {} },
    trimmed: null,
    sample: { lines: 0, bytes: 0, sha256: null },
    limits: [LIMITE_GET],
  };
  const formes = new Map();
  const interner = (forme) => {
    const cle = typeof forme === 'string' ? forme : 'unknown';
    if (!formes.has(cle)) formes.set(cle, cle);
    return formes.get(cle);
  };
  const parH = new Map();
  for (const fichier of fichiers) {
    for await (const objet of lignesNdjson(fichier)) {
      resume.input.lines += 1;
      if (!objet) {
        resume.input.unreadable_lines += 1;
        continue;
      }
      if (objet.es === undefined || objet.es === null) {
        resume.input.without_body += 1;
        continue;
      }
      if (typeof objet.es !== 'object' || Array.isArray(objet.es)) {
        resume.input.invalid_body += 1;
        continue;
      }
      resume.input.with_body += 1;
      const h = empreinte(objet.es);
      const prodCount = Number.isFinite(Number(objet.count)) ? Number(objet.count) : 1;
      const timeoutMs = Number(objet.timeoutMs) > 0 ? Number(objet.timeoutMs) : null;
      const deja = parH.get(h);
      if (deja) {
        resume.input.duplicates_merged += 1;
        deja.prodCount += prodCount;
        fusionnerStatuts(deja.prodStatuses, objet.statuses);
        if (timeoutMs && (!deja.timeoutMs || timeoutMs > deja.timeoutMs)) deja.timeoutMs = timeoutMs;
        continue;
      }
      const garde = gardePrefixes(objet.es, bornes);
      let exclu = null;
      if (garde.horsBornes.length > 0) exclu = 'date_prefix_out_of_bounds';
      else if (garde.autres.length > 0) exclu = 'other_prefix_form_on_bounded_field';
      const datePrefix = garde.longueurs.some(({ field, length }) => bornes[field] && length >= bornes[field].min && length <= bornes[field].max);
      const types = typesDeClauses(objet.es);
      for (const type of types) resume.clause_kinds.population[type] += 1;
      const prodStatuses = {};
      fusionnerStatuts(prodStatuses, objet.statuses);
      parH.set(h, {
        h,
        endpoint: typeof objet.endpoint === 'string' ? objet.endpoint : 'unknown',
        prodStatuses,
        prodCount,
        timeoutMs,
        forme: interner(objet.esShape),
        exclu,
        horsBornes: exclu === 'date_prefix_out_of_bounds' ? garde.horsBornes : null,
        autres: exclu === 'other_prefix_form_on_bounded_field' ? garde.autres.map(({ form, field }) => ({ form, field })) : null,
        datePrefix,
        types: [...types],
        octetsCorps: Buffer.byteLength(JSON.stringify(objet.es)),
      });
    }
  }
  resume.input.distinct_bodies = parH.size;
  const candidats = [...parH.values()];
  const { retenus, rognage, population } = echantillonner(candidats, { graine, top, parForme, maxRequetes, maxOctets });
  resume.trimmed = rognage;
  resume.shapes.total = formes.size;
  resume.shapes.coverable = new Set(candidats.filter((candidat) => !candidat.exclu).map((candidat) => candidat.forme)).size;
  resume.shapes.covered = new Set(retenus.map((entree) => entree.forme)).size;
  for (const raison of Object.keys(RANGS_ECHANTILLON)) resume.reasons[raison] = { selected: 0 };
  resume.reasons.prod_error.population = population.prod_error;
  resume.reasons.date_prefix.population = population.date_prefix;
  for (const entree of retenus) {
    for (const raison of entree.raisons) resume.reasons[raison].selected += 1;
    incrementer(resume.overlaps, entree.raisons.join('+'));
    incrementer(resume.ranks, String(entree.rang));
    for (const type of entree.types) resume.clause_kinds.sample[type] += 1;
    const cle = cleStatutProd(entree.prodStatuses);
    incrementer(resume.prod_status.unweighted, cle);
    incrementer(resume.prod_status.weighted, cle, entree.prodCount);
    incrementer(resume.endpoints, entree.endpoint);
  }
  const exclues = candidats.filter((candidat) => candidat.exclu);
  resume.excluded.total = exclues.length;
  for (const candidat of exclues) {
    resume.excluded.by_reason[candidat.exclu] += 1;
    for (const { field, length } of candidat.horsBornes || []) {
      resume.excluded.by_field_length[field] = resume.excluded.by_field_length[field] || {};
      incrementer(resume.excluded.by_field_length[field], String(length));
    }
    for (const { form, field } of candidat.autres || []) incrementer(resume.excluded.other_forms_by_field, `${field}|${form}`);
  }
  // Seconde passe : corps des retenues (en mémoire, borné par les plafonds) et
  // exclues écrites au fil de l'eau (première occurrence de chaque corps).
  const voulus = new Map(retenus.map((entree) => [entree.h, entree]));
  const corps = new Map();
  const exclusParH = new Map(exclues.map((candidat) => [candidat.h, candidat]));
  const ecrites = new Set();
  const fdExclues = openSync(sortieExclues, 'w', 0o600);
  chmodSync(sortieExclues, 0o600);
  try {
    for (const fichier of fichiers) {
      for await (const objet of lignesNdjson(fichier)) {
        if (!objet?.es || typeof objet.es !== 'object' || Array.isArray(objet.es)) continue;
        const h = empreinte(objet.es);
        if (voulus.has(h) && !corps.has(h)) corps.set(h, JSON.stringify(objet.es));
        const exclue = exclusParH.get(h);
        if (exclue && !ecrites.has(h)) {
          ecrites.add(h);
          const ligne = { endpoint: exclue.endpoint, statuses: exclue.prodStatuses, count: exclue.prodCount, esShape: exclue.forme, es: objet.es, excludedReason: exclue.exclu };
          if (exclue.horsBornes) ligne.excludedPrefixes = exclue.horsBornes.map(({ field, length }) => ({ field, length }));
          writeSync(fdExclues, `${JSON.stringify(ligne)}\n`);
        }
      }
    }
  } finally {
    closeSync(fdExclues);
  }
  const lignes = [];
  let manquantes = 0;
  for (const entree of retenus) {
    const json = corps.get(entree.h);
    if (json === undefined) {
      manquantes += 1;
      continue;
    }
    lignes.push(ligneEchantillon(entree, json));
  }
  const texte = lignes.length ? `${lignes.join('\n')}\n` : '';
  ecrirePrive(sortie, texte);
  resume.sample = { lines: lignes.length, bytes: Buffer.byteLength(texte), sha256: createHash('sha256').update(texte).digest('hex'), second_pass_missing: manquantes };
  return resume;
}

// ---- interface en ligne de commande -----------------------------------------
const USAGE = `usage :
  node realq.mjs sample --requests <ndjson> [--mapping <json>] --out <sample.ndjson> --out-excluded <local-only.ndjson> --out-summary <sample-summary.json> [--seed S] [--top N] [--per-shape N] [--max-requests N] [--max-bytes N]
  node realq.mjs prepare --requests <ndjson> [--requests <ndjson>] [--mapping <json>] --out-plan <plan.jsonl> --out-summary <prep.json> [--max N] [--exclude-prod-status 422]... [--allow-prefix-oob]
  node realq.mjs replay --plan <plan.jsonl> --url <base> --index <index> --engine <es|surch> --out <captures.jsonl> [--timeout-ms N] [--budget-s N] [--max-requests N] [--stop-on-network-error] [--start-after I]
  node realq.mjs diff --plan <plan.jsonl> --es <es.jsonl> [--es <suite.jsonl>] --surch <surch.jsonl> [--surch <suite.jsonl>] --out-private <details.jsonl> --out-summary <summary.json>`;

function lireOptions(argv, permises, repetees = [], drapeaux = []) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const nom = argv[i];
    if (!nom.startsWith('--')) throw new ErreurUsage(`argument inattendu : ${nom}`);
    const cle = nom.slice(2);
    if (drapeaux.includes(cle)) {
      options[cle] = true;
      continue;
    }
    if (!permises.includes(cle)) throw new ErreurUsage(`option inconnue : ${nom}`);
    const valeur = argv[i + 1];
    if (valeur === undefined || valeur.startsWith('--')) throw new ErreurUsage(`valeur manquante pour ${nom}`);
    i += 1;
    if (repetees.includes(cle)) (options[cle] = options[cle] || []).push(valeur);
    else options[cle] = valeur;
  }
  return options;
}

const exiger = (options, noms) => {
  for (const nom of noms) if (options[nom] === undefined) throw new ErreurUsage(`--${nom} requis`);
};

const nombre = (valeur, nom, defaut) => {
  if (valeur === undefined) return defaut;
  const n = Number(valeur);
  if (!Number.isFinite(n) || n < 0) throw new ErreurUsage(`--${nom} : nombre attendu`);
  return n;
};

const lirePlan = async (chemin) => {
  const { objets, illisibles } = await lireNdjson(chemin);
  if (illisibles > 0) throw new ErreurUsage(`plan illisible : ${illisibles} ligne(s) invalide(s) dans ${chemin}`);
  return objets.filter((ligne) => typeof ligne.h === 'string' && ligne.body && typeof ligne.body === 'object');
};

const lireBornes = (chemin) => {
  if (!chemin) return BORNES_DEFAUT;
  let mapping;
  try {
    mapping = JSON.parse(readFileSync(chemin, 'utf8'));
  } catch {
    throw new ErreurUsage(`mapping illisible : ${chemin}`);
  }
  const lues = bornesDuMapping(mapping);
  return Object.keys(lues).length > 0 ? lues : BORNES_DEFAUT;
};

async function principal(argv) {
  const [commande, ...reste] = argv;
  if (commande === 'sample') {
    const options = lireOptions(reste, ['requests', 'mapping', 'out', 'out-excluded', 'out-summary', 'seed', 'top', 'per-shape', 'max-requests', 'max-bytes'], ['requests']);
    exiger(options, ['requests', 'out', 'out-excluded', 'out-summary']);
    for (const fichier of options.requests) verifierLisible(fichier);
    const resume = await echantillonnerFichiers(options.requests, {
      bornes: lireBornes(options.mapping),
      graine: options.seed ?? 'campaign-v1-d',
      top: nombre(options.top, 'top', 3000),
      parForme: nombre(options['per-shape'], 'per-shape', 5),
      maxRequetes: nombre(options['max-requests'], 'max-requests', 20000),
      maxOctets: nombre(options['max-bytes'], 'max-bytes', 25000000),
      sortie: options.out,
      sortieExclues: options['out-excluded'],
    });
    ecrirePublic(options['out-summary'], resume);
    const raisons = Object.entries(resume.reasons)
      .map(([raison, { selected }]) => `${raison}=${selected}`)
      .join(' ');
    log(`sample : ${resume.input.lines} ligne(s), ${resume.input.distinct_bodies} corps distinct(s), ${resume.sample.lines} retenue(s) (${raisons}), ${resume.excluded.total} exclue(s), rognées date_prefix=${resume.trimmed.date_prefix} shape=${resume.trimmed.shape}, ${resume.sample.bytes} octets`);
    return 0;
  }
  if (commande === 'prepare') {
    const options = lireOptions(reste, ['requests', 'mapping', 'out-plan', 'out-summary', 'max', 'exclude-prod-status'], ['requests', 'exclude-prod-status'], ['allow-prefix-oob']);
    exiger(options, ['requests', 'out-plan', 'out-summary']);
    const bornes = lireBornes(options.mapping);
    for (const code of options['exclude-prod-status'] || []) if (!/^(\d{3}|null)$/.test(code)) throw new ErreurUsage(`--exclude-prod-status : code HTTP attendu (${code})`);
    const { plan, prep } = await preparerFichiers(options.requests, {
      bornes,
      max: nombre(options.max, 'max', 5000),
      statutsExclus: options['exclude-prod-status'] || [],
      prefixeHorsBornesAdmis: options['allow-prefix-oob'] === true,
    });
    ecrirePrive(options['out-plan'], plan.map((ligne) => JSON.stringify(ligne)).join('\n') + (plan.length ? '\n' : ''));
    ecrirePublic(options['out-summary'], prep);
    log(`prepare : ${prep.input_lines} ligne(s), ${prep.with_body} avec corps, ${prep.unique_bodies} distinct(s), ${prep.duplicates_merged} doublon(s) fusionné(s), ${prep.excluded.date_prefix_out_of_bounds} exclue(s) (préfixe de date hors bornes), ${prep.excluded.other_prefix_form_on_bounded_field} exclue(s) (autre forme de préfixe), ${Object.entries(prep.excluded).filter(([cle]) => cle.startsWith('prod_status_')).reduce((somme, [, n]) => somme + n, 0)} exclue(s) (statut de production), ${Object.values(prep.prefix_oob_kept).reduce((somme, longueurs) => somme + Object.values(longueurs).reduce((a, b) => a + b, 0), 0)} préfixe(s) hors bornes gardé(s), ${prep.planned} planifiée(s), ${prep.capped} au-delà du plafond`);
    return 0;
  }
  if (commande === 'replay') {
    const options = lireOptions(reste, ['plan', 'url', 'index', 'engine', 'out', 'timeout-ms', 'budget-s', 'max-requests', 'start-after'], [], ['stop-on-network-error']);
    exiger(options, ['plan', 'url', 'index', 'engine', 'out']);
    if (!['es', 'surch'].includes(options.engine)) throw new ErreurUsage('--engine : es ou surch');
    const plan = await lirePlan(options.plan);
    const fd = openSync(options.out, 'w', 0o600);
    chmodSync(options.out, 0o600);
    let meta;
    try {
      meta = await rejouer(plan, {
        url: options.url,
        index: options.index,
        engine: options.engine,
        timeoutMs: nombre(options['timeout-ms'], 'timeout-ms', 30000),
        budgetS: nombre(options['budget-s'], 'budget-s', 900),
        maxRequetes: nombre(options['max-requests'], 'max-requests', Infinity),
        arretReseau: options['stop-on-network-error'] === true,
        apres: options['start-after'] === undefined ? null : nombre(options['start-after'], 'start-after', null),
        ecrire: (capture) => writeSync(fd, `${JSON.stringify(capture)}\n`),
        progres: (n) => log(`${options.engine} : ${n}/${plan.length} requête(s) jouée(s)`),
      });
    } finally {
      closeSync(fd);
    }
    ecrirePublic(`${options.out}.meta.json`, meta);
    const erreurs = Object.values(meta.errors).reduce((somme, n) => somme + n, 0);
    log(`${options.engine} : ${meta.planned} planifiée(s), ${meta.skipped} sautée(s) (reprise), ${meta.run} jouée(s), ${meta.ok} ok, ${erreurs} erreur(s) dont ${meta.timeouts} délai(s), ${meta.not_run} non jouée(s), arrêt ${meta.stopped_by} (budget ${meta.budget_s}s)`);
    if (meta.stopped_by === 'network_error') {
      log(`${options.engine} : erreur réseau sur la requête i=${meta.killer.i} (${meta.killer.endpoint}) : rejeu arrêté (sortie 3), reprise par --start-after ${meta.killer.i} sur un moteur relancé`);
      return 3;
    }
    return 0;
  }
  if (commande === 'diff') {
    const options = lireOptions(reste, ['plan', 'es', 'surch', 'out-private', 'out-summary'], ['es', 'surch']);
    exiger(options, ['plan', 'es', 'surch', 'out-private', 'out-summary']);
    const plan = await lirePlan(options.plan);
    // run E : un rejeu repris (--start-after) laisse plusieurs fichiers ; leur
    // union est comparée, le fichier le plus tardif l'emporte pour un même corps.
    const captures = async (chemins) => {
      const parH = new Map();
      for (const chemin of chemins) {
        if (!existsSync(chemin)) continue;
        for (const capture of (await lireNdjson(chemin)).objets) parH.set(capture.h, capture);
      }
      return [...parH.values()];
    };
    // Latences de la méta d'un fichier unique ; sinon recalculées sur l'union.
    const meta = (chemins) => {
      if (chemins.length !== 1) return null;
      try {
        return JSON.parse(readFileSync(`${chemins[0]}.meta.json`, 'utf8'));
      } catch {
        return null;
      }
    };
    const { resume, details } = comparer(plan, await captures(options.es), await captures(options.surch), { metaEs: meta(options.es), metaSurch: meta(options.surch) });
    ecrirePrive(options['out-private'], details.map((ligne) => JSON.stringify(ligne)).join('\n') + (details.length ? '\n' : ''));
    ecrirePublic(options['out-summary'], resume);
    const nonNuls = Object.entries(resume.classes.unweighted)
      .filter(([, n]) => n > 0)
      .map(([classe, n]) => `${classe}=${n}`)
      .join(' ');
    log(`diff : ${resume.coverage.compared}/${resume.coverage.planned} comparée(s), ${resume.differences} écart(s) ; ${nonNuls || 'aucune classe'}`);
    return 0;
  }
  throw new ErreurUsage(commande ? `commande inconnue : ${commande}` : 'commande manquante');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  principal(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof ErreurUsage) {
        log(error.message);
        process.stderr.write(`${USAGE}\n`);
      } else {
        log(`erreur : ${error?.name || 'Error'} (${error?.code || 'sans code'})`);
      }
      process.exit(2);
    },
  );
}
