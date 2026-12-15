#!/usr/bin/env node
// corpus-guard.mjs — garde des corpus rejoués par la VM C (run-c.sh), image
// surch M3 (508ff2a, SURCH_PREFIX_DISK=1 SURCH_IDMAP_DISK=1).
// Référence : tmp/studies/es-to-rust/campaign-v1/run-c-readme.md (anglais).
//
//   node corpus-guard.mjs --es-corpus <load-corpus.json> [--es-corpus <fixture.json>]
//        [--cas <engine-bench/cas.mjs>] [--mapping <mapping_real.json>] --out <corpus-guard.json>
//
// Deux contraintes de la VM C (plan surch, lot M3, 2026-12-08) :
//   1. aucun préfixe de date hors des bornes `index_prefixes` (min_chars 4,
//      max_chars 6 sur DATE_NAISSANCE et DATE_DECES) : un préfixe de 3 ou 7
//      caractères retombe sur le balayage `_source` et tue toute image à
//      28,9 M sous 4608 MiB (« Out-of-bounds prefix », bloquant de migration
//      traité APRÈS la VM C) ;
//   2. corpus moteur en LECTURE SEULE : une écriture après réouverture
//      reconstruit tout l'index (`rebuild_index`, OOM à 4608 en 28,9 M) ; ni
//      `_refresh`, ni `_settings`, ni snapshot, ni SLM.
//
// Corpus moteur (`--es-corpus` : load-corpus.json du pilote, fixture de rejeu de
// l'oracle) : clauses `prefix` lues dans les corps, méthode et chemin de chaque
// requête. Cas de parité (`--cas`, niveau API deces-backend) : valeurs de date
// (birthDate, deathDate, colonne Date du CSV de bulk, jetons numériques de
// `q`). Le backend envoie toute date de moins de 8 caractères en `prefix`
// (deces-backend queries.ts:202) et la date de naissance tronquée à 4
// (buildRequest.ts:54) : une valeur compacte de 1, 2, 3 ou 7 chiffres
// produirait un préfixe hors bornes. Ce que le backend envoie VRAIMENT est
// relevé à part par le proxy de chaque pile (`prefixes`, proxy.mjs).
//
// Sortie : 0 conforme, 1 violation, 2 lecture impossible (usage, fichier).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Bornes par défaut : mapping_real.json de surch (`index_prefixes`).
export const BORNES_DEFAUT = { DATE_NAISSANCE: { min: 4, max: 6 }, DATE_DECES: { min: 4, max: 6 } };

/** Bornes `index_prefixes` lues dans un mapping ES (`properties.<champ>.index_prefixes`). */
export function bornesDuMapping(mapping) {
  const bornes = {};
  const marcher = (noeud, profondeur) => {
    if (!noeud || typeof noeud !== 'object' || profondeur > 16) return;
    const proprietes = noeud.properties;
    if (proprietes && typeof proprietes === 'object') {
      for (const [champ, definition] of Object.entries(proprietes)) {
        const ip = definition?.index_prefixes;
        if (ip && typeof ip === 'object') {
          bornes[champ] = { min: Number(ip.min_chars ?? 2), max: Number(ip.max_chars ?? 5) };
        }
        marcher(definition, profondeur + 1);
      }
    }
    for (const [cle, valeur] of Object.entries(noeud)) if (cle !== 'properties') marcher(valeur, profondeur + 1);
  };
  marcher(mapping, 0);
  return bornes;
}

/** Clauses `prefix` (et formes voisines) d'un corps JSON déjà lu. */
export function clausesPrefixe(corps) {
  const prefixes = [];
  const autres = [];
  const marcher = (noeud, profondeur) => {
    if (profondeur > 64 || noeud === null || typeof noeud !== 'object') return;
    if (Array.isArray(noeud)) {
      for (const element of noeud) marcher(element, profondeur + 1);
      return;
    }
    for (const [cle, valeur] of Object.entries(noeud)) {
      if (cle === 'prefix' && valeur && typeof valeur === 'object' && !Array.isArray(valeur)) {
        for (const [champ, spec] of Object.entries(valeur)) {
          const brut = spec && typeof spec === 'object' ? (spec.value ?? spec.prefix) : spec;
          if (typeof brut === 'string' || typeof brut === 'number') prefixes.push({ field: champ, value: String(brut) });
        }
      } else if ((cle === 'wildcard' || cle === 'regexp' || cle === 'match_phrase_prefix') && valeur && typeof valeur === 'object' && !Array.isArray(valeur)) {
        for (const champ of Object.keys(valeur)) autres.push({ form: cle, field: champ });
      } else {
        marcher(valeur, profondeur + 1);
      }
    }
  };
  marcher(corps, 0);
  return { prefixes, autres };
}

// Lecture seule : méthodes de lecture, et POST sur les seuls points de lecture.
const LECTURE = /(^|\/)(_search|_msearch|_count|_mget)(\/|\?|$)/;
const TOUJOURS_INTERDIT = /(^|\/)(_refresh|_snapshot|_slm|_bulk|_forcemerge|_flush|_settings)(\/|\?|$)/;

/** Une requête moteur est-elle en lecture seule ? (`DELETE _search/scroll` l'est.) */
export function lectureSeule(methode, chemin) {
  const m = String(methode || 'GET').toUpperCase();
  const p = String(chemin || '/');
  if (TOUJOURS_INTERDIT.test(p)) return false;
  if (m === 'GET' || m === 'HEAD') return true;
  if (m === 'POST') return LECTURE.test(p);
  if (m === 'DELETE') return /(^|\/)(_search\/scroll|_pit)(\/|\?|$)/.test(p);
  return false;
}

const borneDe = (bornes, champ) => bornes[champ] || null;

/** Analyse d'un corpus moteur (`{requests:[{name, request:{method, path, body|body_ndjson}}]}`). */
export function analyserCorpusMoteur(corpus, bornes) {
  const requetes = Array.isArray(corpus?.requests) ? corpus.requests : null;
  if (!requetes) throw new Error('corpus sans tableau `requests`');
  const longueurs = {};
  const horsBornes = [];
  const autresFormes = [];
  const ecritures = new Map();
  let clauses = 0;
  for (const entree of requetes) {
    const requete = entree?.request || {};
    if (!lectureSeule(requete.method, requete.path)) {
      const cle = `${String(requete.method || 'GET').toUpperCase()} ${requete.path}`;
      ecritures.set(cle, (ecritures.get(cle) || 0) + 1);
    }
    const corps = [];
    if (requete.body !== undefined) corps.push(requete.body);
    if (Array.isArray(requete.body_ndjson)) corps.push(...requete.body_ndjson);
    for (const document of corps) {
      const { prefixes, autres } = clausesPrefixe(document);
      for (const { field, value } of prefixes) {
        clauses += 1;
        longueurs[field] = longueurs[field] || {};
        longueurs[field][value.length] = (longueurs[field][value.length] || 0) + 1;
        const borne = borneDe(bornes, field);
        if (borne && (value.length < borne.min || value.length > borne.max)) {
          horsBornes.push({ request: entree?.name ?? null, field, value, length: value.length, bounds: borne });
        }
      }
      for (const forme of autres) if (borneDe(bornes, forme.field)) autresFormes.push({ request: entree?.name ?? null, ...forme });
    }
  }
  const nonLecture = [...ecritures.entries()].map(([cle, n]) => {
    const [method, ...reste] = cle.split(' ');
    return { method, path: reste.join(' '), n };
  });
  return {
    requests: requetes.length,
    prefix_clauses: clauses,
    prefix_lengths: longueurs,
    out_of_bounds_count: horsBornes.length,
    three_or_seven_count: horsBornes.filter((item) => item.length === 3 || item.length === 7).length,
    out_of_bounds: horsBornes.slice(0, 20),
    other_prefix_forms_on_bounded_fields: autresFormes.slice(0, 20),
    other_prefix_forms_count: autresFormes.length,
    non_read_requests: nonLecture,
    ok: horsBornes.length === 0 && autresFormes.length === 0 && nonLecture.length === 0,
  };
}

// Paramètres de date de l'API deces-backend (birthDate, deathDate,
// lastSeenAliveDate) ; `candidateNumber` n'en est pas un.
const CLE_DATE = /^((birth|death|lastseenalive)?date|date_[a-z_]+)$/i;

/**
 * Longueur du préfixe que deces-backend tirerait d'une valeur de date de l'API
 * (null si la valeur n'est pas une date, `range` si c'est un intervalle).
 */
export function prefixeApi(cle, valeur) {
  const texte = String(valeur ?? '').trim();
  if (!/\d/.test(texte)) return null;
  const morceaux = texte.split('-').map((morceau) => morceau.trim());
  if (morceaux.length === 2 && morceaux.every((morceau) => /\d/.test(morceau))) return { range: true, digits: null, prefix: null };
  const chiffres = texte.replace(/\D/g, '').length;
  // Naissance hors intervalle : terme flou + préfixe des 4 premiers caractères ;
  // décès (et toute autre date) : préfixe de la valeur entière sous 8.
  const naissance = /birth/i.test(cle);
  let prefixe = null;
  if (chiffres < 8) prefixe = naissance ? Math.min(chiffres, 4) : chiffres;
  else if (naissance) prefixe = 4;
  return { range: false, digits: chiffres, prefix: prefixe };
}

/** Valeurs de date d'un cas de parité (chemin, corps JSON, objets imbriqués). */
export function valeursDeDate(cas) {
  const sortie = [];
  const ajouter = (cle, valeur, ou) => {
    if (typeof valeur !== 'string' && typeof valeur !== 'number') return;
    if (cle === 'q') {
      for (const jeton of String(valeur).split(/\s+/)) if (/^\d+$/.test(jeton)) sortie.push({ key: 'q', value: jeton, where: ou, token: true });
      return;
    }
    if (CLE_DATE.test(cle)) sortie.push({ key: cle, value: String(valeur), where: ou });
  };
  const marcher = (noeud, ou, profondeur = 0) => {
    if (profondeur > 32 || noeud === null || typeof noeud !== 'object') return;
    for (const [cle, valeur] of Object.entries(noeud)) {
      if (valeur && typeof valeur === 'object') marcher(valeur, ou, profondeur + 1);
      else ajouter(cle, valeur, ou);
    }
  };
  if (typeof cas.path === 'string' && cas.path.includes('?')) {
    const params = new URL(cas.path, 'http://api.invalid').searchParams;
    for (const [cle, valeur] of params.entries()) ajouter(cle, valeur, 'path');
  }
  if (typeof cas.body === 'string') {
    try {
      marcher(JSON.parse(cas.body), 'body');
    } catch {
      /* corps non JSON (CSV) : lu par l'appelant */
    }
  } else if (cas.body && typeof cas.body === 'object') {
    marcher(cas.body, 'body');
  }
  for (const cle of ['params', 'personA', 'personB', 'options', 'filtre']) if (cas[cle] && typeof cas[cle] === 'object') marcher(cas[cle], cle);
  return sortie;
}

/** Analyse des cas de parité de `cas.mjs` (les deux variantes : complète et fumée). */
export function analyserCas(module) {
  const listes = [];
  if (typeof module.casDeBase === 'function') {
    listes.push(module.casDeBase({ smoke: false }), module.casDeBase({ smoke: true }));
  }
  const valeurs = [];
  const vus = new Set();
  for (const liste of listes) {
    for (const cas of liste) {
      for (const item of valeursDeDate(cas)) {
        const cle = `${cas.id}|${item.key}|${item.value}|${item.where}`;
        if (vus.has(cle)) continue;
        vus.add(cle);
        valeurs.push({ case: cas.id, ...item });
      }
    }
  }
  // Colonne Date du CSV de bulk (replay.mjs mappe birthDate ← Date).
  if (typeof module.csvBulk === 'function') {
    const n = Array.isArray(module.IDENTITES) ? module.IDENTITES.length : 3;
    const [entete, ...lignes] = module.csvBulk(n).trim().split('\n');
    const colonne = entete.split(',').indexOf('Date');
    if (colonne >= 0) {
      for (const ligne of lignes) valeurs.push({ case: 'bulk_csv', key: 'birthDate(Date)', value: ligne.split(',')[colonne], where: 'csv' });
    }
  }
  if (module.FILTRE_EXPORT_CSV && typeof module.FILTRE_EXPORT_CSV === 'object') {
    for (const [cle, valeur] of Object.entries(module.FILTRE_EXPORT_CSV)) if (CLE_DATE.test(cle)) valeurs.push({ case: 'export_csv_filter', key: cle, value: String(valeur), where: 'filter' });
  }
  const longueurs = {};
  const violations = [];
  let intervalles = 0;
  for (const item of valeurs) {
    if (item.token) {
      const n = item.value.length;
      if (n === 3 || n === 7) violations.push({ ...item, predicted_prefix_length: n });
      continue;
    }
    const analyse = prefixeApi(item.key, item.value);
    if (!analyse) continue;
    if (analyse.range) {
      intervalles += 1;
      continue;
    }
    if (analyse.prefix !== null) longueurs[analyse.prefix] = (longueurs[analyse.prefix] || 0) + 1;
    const horsBornes = analyse.prefix !== null && (analyse.prefix < 4 || analyse.prefix > 6);
    const chiffresSuspects = analyse.digits !== 8 && (analyse.digits < 4 || analyse.digits > 6);
    if (horsBornes || chiffresSuspects) violations.push({ ...item, digits: analyse.digits, predicted_prefix_length: analyse.prefix });
  }
  return {
    cases_full: listes[0]?.length ?? 0,
    cases_smoke: listes[1]?.length ?? 0,
    date_values: valeurs.length,
    ranges: intervalles,
    predicted_prefix_lengths: longueurs,
    violations,
    ok: listes.length > 0 && violations.length === 0,
  };
}

function parseArgs(argv) {
  const args = { esCorpus: [], cas: null, mapping: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--es-corpus') args.esCorpus.push(argv[++i]);
    else if (token === '--cas') args.cas = argv[++i];
    else if (token === '--mapping') args.mapping = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '-h' || token === '--help') args.help = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  return args;
}

const sha256 = (chemin) => createHash('sha256').update(readFileSync(chemin)).digest('hex');

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`corpus-guard.mjs : ${error.message}`);
    process.exit(2);
  }
  if (args.help || (!args.esCorpus.length && !args.cas)) {
    console.error('usage : node corpus-guard.mjs --es-corpus <json> [--es-corpus <json>] [--cas <cas.mjs>] [--mapping <json>] [--out <json>]');
    process.exit(args.help ? 0 : 2);
  }
  let bornes = BORNES_DEFAUT;
  let sourceBornes = 'default (surch mapping_real.json: index_prefixes 4-6 on DATE_NAISSANCE, DATE_DECES)';
  if (args.mapping) {
    try {
      const lues = bornesDuMapping(JSON.parse(readFileSync(args.mapping, 'utf8')));
      if (Object.keys(lues).length) {
        bornes = lues;
        sourceBornes = `${args.mapping} (sha256 ${sha256(args.mapping).slice(0, 12)}…)`;
      }
    } catch (error) {
      console.error(`corpus-guard.mjs : mapping illisible (${error.message}) : bornes par défaut`);
    }
  }
  const rapport = {
    schema: 'campaign-v1/corpus-guard',
    rule: {
      date_prefix: 'every prefix clause on an index_prefixes field stays within [min_chars, max_chars]; 3 or 7 chars fall back to the _source scan (OOM at 28.9M under 4608 MiB, every image)',
      read_only: 'engine corpora carry reads only (GET/HEAD, POST on _search/_msearch/_count/_mget, DELETE of a scroll); no write, _refresh, _settings, _snapshot, SLM',
      parity_cases: 'API date values whose compact form has 1-3 or 7 digits would make deces-backend send an out-of-bounds prefix (queries.ts:202, buildRequest.ts:54)',
    },
    bounds: bornes,
    bounds_source: sourceBornes,
    es_corpora: [],
    parity_cases: null,
    ok: true,
  };
  let lectureImpossible = false;
  for (const chemin of args.esCorpus) {
    try {
      const corpus = JSON.parse(readFileSync(chemin, 'utf8'));
      const analyse = analyserCorpusMoteur(corpus, bornes);
      rapport.es_corpora.push({ file: chemin, sha256: sha256(chemin), ...analyse });
      if (!analyse.ok) rapport.ok = false;
    } catch (error) {
      lectureImpossible = true;
      rapport.es_corpora.push({ file: chemin, error: error.message, ok: false });
      rapport.ok = false;
    }
  }
  if (args.cas) {
    try {
      const module = await import(pathToFileURL(resolve(args.cas)).href);
      rapport.parity_cases = { source: args.cas, sha256: sha256(args.cas), ...analyserCas(module) };
      if (!rapport.parity_cases.ok) rapport.ok = false;
    } catch (error) {
      lectureImpossible = true;
      rapport.parity_cases = { source: args.cas, error: error.message, ok: false };
      rapport.ok = false;
    }
  }
  const texte = `${JSON.stringify(rapport, null, 2)}\n`;
  if (args.out) writeFileSync(args.out, texte);
  for (const corpus of rapport.es_corpora) {
    const longueurs = Object.entries(corpus.prefix_lengths || {}).map(([champ, parLongueur]) => `${champ} ${JSON.stringify(parLongueur)}`).join(', ');
    console.log(`corpus-guard.mjs : ${corpus.file} — ${corpus.error ? `illisible (${corpus.error})` : `${corpus.requests} requêtes, préfixes ${longueurs || 'aucun'}, hors bornes ${corpus.out_of_bounds_count}, non-lecture ${corpus.non_read_requests.length}`}`);
  }
  if (rapport.parity_cases) {
    const cas = rapport.parity_cases;
    console.log(`corpus-guard.mjs : cas de parité — ${cas.error ? `illisibles (${cas.error})` : `${cas.date_values} dates, préfixes prévus ${JSON.stringify(cas.predicted_prefix_lengths)}, intervalles ${cas.ranges}, violations ${cas.violations.length}`}`);
  }
  if (lectureImpossible) process.exit(2);
  process.exit(rapport.ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main();
}
