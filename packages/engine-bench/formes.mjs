#!/usr/bin/env node
// Collecteur de formes de requêtes à l'entrée de `deces-backend`.
//
// Morgan (`src/server.ts:51-73`) et l'en-tête `Job` (`src/processStream.ts:42-52`)
// omettent les corps POST et les options CSV. Ce collecteur décrit la forme de
// chaque requête — champs présents, classe de date, tri, taille, options, colonnes
// mappées — et l'agrège en effectifs. Aucune valeur nominative n'est conservée :
// les seules chaînes produites sont des noms de champs et des classes fermées.
//
// Entrée NDJSON, une requête par ligne :
//   {"route":"search","method":"POST","body":{"firstName":"…","fuzzy":true}}
//   {"route":"search","method":"GET","url":"/deces/api/v1/search?firstName=…"}
//   {"route":"agg","body":{"aggs":["sex"]}}
//   {"route":"bulk","colonnes":["lastName","firstName"],"colonnesTotal":5,"options":{"sep":";"},"lignes":1200}
//
// Usage :
//   node formes.mjs --in <ndjson|répertoire> --out <formes.json> [--source <label>]

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

// listes reprises de deces-backend/src/controllers/search.controller.ts:133
// et de src/processStream.ts:27-31
export const CHAMPS_RECHERCHE = [
  'q',
  'firstName',
  'lastName',
  'legalName',
  'sex',
  'birthDate',
  'birthCity',
  'birthLocationCode',
  'birthPostalCode',
  'birthDepartment',
  'birthCountry',
  'birthGeoPoint',
  'deathDate',
  'deathCity',
  'deathLocationCode',
  'deathPostalCode',
  'deathDepartment',
  'deathCountry',
  'deathGeoPoint',
  'deathAge',
  'lastSeenAliveDate',
  'source',
  'sort',
  'size',
  'page',
  'fuzzy',
  'scroll',
  'scrollId',
  'headerLang',
];

export const CHAMPS_BULK = [
  'q',
  'firstName',
  'lastName',
  'legalName',
  'sex',
  'birthDate',
  'birthCity',
  'birthLocationCode',
  'birthPostalCode',
  'birthDepartment',
  'birthCountry',
  'birthGeoPoint',
  'deathDate',
  'deathCity',
  'deathLocationCode',
  'deathPostalCode',
  'deathDepartment',
  'deathCountry',
  'deathGeoPoint',
  'deathAge',
  'lastSeenAliveDate',
  'source',
  'size',
  'fuzzy',
  'block',
];

export const OPTIONS_BULK = [
  'chunkSize',
  'sep',
  'size',
  'encoding',
  'escape',
  'quote',
  'skipLines',
  'candidateNumber',
  'pruneScore',
  'tmpfilePersistence',
  'dateFormat',
  'dateFormatA',
  'headerLang',
  'esIndex',
  'order',
];

export const CHAMPS_AGG = [
  'firstName',
  'lastName',
  'birthDate',
  'birthCity',
  'birthDepartment',
  'birthCountry',
  'deathDate',
  'deathCity',
  'deathDepartment',
  'deathCountry',
  'deathAge',
  'sex',
];

const CHAMPS_DATE = ['birthDate', 'deathDate'];
const CHAMPS_GEO = ['birthGeoPoint', 'deathGeoPoint'];

export const classeDate = (value) => {
  if (value === undefined || value === null || value === '') return 'absente';
  const text = String(value);
  if (/^\d{4}$/.test(text)) return 'annee';
  if (/^\d{4}-m?\d{2}$/.test(text)) return 'mois';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return 'jour-iso';
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(text)) return 'jour-fr';
  if (/^\d{8}$/.test(text)) return 'jour-compact';
  if (/\d{4}/.test(text) && /[-/]/.test(text)) return 'intervalle';
  return 'autre';
};

const classeFuzzy = (value) => {
  if (value === undefined || value === null || value === '') return 'absent';
  const text = String(value).toLowerCase();
  if (text === 'true') return 'actif';
  if (text === 'false') return 'inactif';
  return 'invalide';
};

const entier = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
};

/** Tri exprimé en noms de champs et sens seulement, jamais en valeurs. */
export const listeTri = (value) => {
  if (value === undefined || value === null || value === '') return [];
  let entries;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (Array.isArray(parsed)) {
      entries = parsed.map((item) => Object.entries(item)).flat();
    } else if (parsed && typeof parsed === 'object') {
      entries = Object.values(parsed).map((item) => Object.entries(item)).flat();
    } else {
      return ['illisible'];
    }
  } catch {
    return ['illisible'];
  }
  return entries
    .map(([champ, sens]) => `${champ}:${String(sens)}`)
    .filter((entry) => /^[A-Za-z]+:(asc|desc)$/.test(entry))
    .sort();
};

const lecteurObjet = (objet) => ({
  has: (champ) => Object.prototype.hasOwnProperty.call(objet || {}, champ),
  get: (champ) => (objet || {})[champ],
});

const lecteurQuery = (query) => {
  const params = new URLSearchParams(query || '');
  return {
    has: (champ) => params.has(champ),
    get: (champ) => params.get(champ),
  };
};

function formeDepuisLecteur(lecteur) {
  const champs = CHAMPS_RECHERCHE.filter((champ) => lecteur.has(champ)).sort();
  const dates = {};
  for (const champ of CHAMPS_DATE) {
    dates[champ] = lecteur.has(champ) ? classeDate(lecteur.get(champ)) : 'absente';
  }
  return {
    champs,
    mode: lecteur.has('q') ? 'simple' : 'complexe',
    fuzzy: classeFuzzy(lecteur.get('fuzzy')),
    dates,
    geo: CHAMPS_GEO.filter((champ) => lecteur.has(champ)).sort(),
    tri: listeTri(lecteur.get('sort')),
    taille: entier(lecteur.get('size')),
    page: entier(lecteur.get('page')),
    scroll: lecteur.has('scroll'),
    headerLang: String(lecteur.get('headerLang') || 'defaut') === 'french' ? 'french' : 'defaut',
  };
}

export const formeRecherchePost = (body) => formeDepuisLecteur(lecteurObjet(body));

export const formeRechercheGet = (query) => formeDepuisLecteur(lecteurQuery(query));

export const formeAgg = (body) => {
  const lecteur = lecteurObjet(body);
  const aggs = lecteur.get('aggs');
  let aggsConnues = [];
  let aggsNonReconnues = 0;
  const valeurs = Array.isArray(aggs) ? aggs : typeof aggs === 'string' ? aggs.split(',') : [];
  for (const valeur of valeurs) {
    if (CHAMPS_AGG.includes(valeur)) aggsConnues.push(valeur);
    else aggsNonReconnues += 1;
  }
  return {
    champs: CHAMPS_RECHERCHE.filter((champ) => lecteur.has(champ) && champ !== 'aggs').sort(),
    mode: lecteur.has('q') ? 'simple' : 'complexe',
    fuzzy: classeFuzzy(lecteur.get('fuzzy')),
    aggs: aggsConnues.sort(),
    aggsNonReconnues,
  };
};

/** Forme d'un job bulk : colonnes mappées et options, jamais les valeurs CSV. */
export const formeBulk = ({ colonnes = [], colonnesTotal, options = {} } = {}) => {
  const colonnesMappees = [];
  let colonnesInconnues = 0;
  for (const colonne of colonnes) {
    const champ = String(colonne);
    if (CHAMPS_BULK.includes(champ) && !colonnesMappees.includes(champ)) colonnesMappees.push(champ);
    else if (!CHAMPS_BULK.includes(champ)) colonnesInconnues += 1;
  }
  const total = Number.isInteger(colonnesTotal) ? colonnesTotal : colonnes.length;
  const optionsForme = {};
  for (const option of OPTIONS_BULK) {
    if (options[option] === undefined) continue;
    const valeur = options[option];
    if (option === 'sep' || option === 'escape' || option === 'quote') {
      optionsForme[option] = String(valeur);
    } else if (option === 'pruneScore' || option === 'chunkSize' || option === 'size' || option === 'skipLines' || option === 'candidateNumber') {
      optionsForme[option] = Number.isFinite(Number(valeur)) ? Number(valeur) : 'invalide';
    } else {
      optionsForme[option] = String(valeur);
    }
  }
  return {
    colonnesMappees: colonnesMappees.sort(),
    colonnesNonMappees: Math.max(0, total - colonnesMappees.length),
    colonnesIgnorees: colonnesInconnues,
    colonnes: total,
    options: optionsForme,
  };
};

const canonique = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonique).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonique(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

/** Clé stable et lisible d'une classe de forme. */
export const cleForme = (famille, forme) => `${famille}|${canonique(forme)}`;

/** Traduit une ligne d'entrée en famille et forme. */
export function descripteur(record) {
  const route = String(record.route || '').toLowerCase();
  const methode = String(record.method || 'POST').toUpperCase();
  if (route === 'search' && methode === 'GET') {
    const query = record.url ? String(record.url).split('?')[1] : record.query;
    return { famille: 'recherche_get', forme: formeRechercheGet(query || '') };
  }
  if (route === 'search') {
    return { famille: 'recherche_post', forme: formeRecherchePost(record.body) };
  }
  if (route === 'agg') {
    return { famille: 'agregation', forme: formeAgg(record.body) };
  }
  if (route === 'bulk') {
    return {
      famille: 'bulk',
      forme: formeBulk({ colonnes: record.colonnes || [], colonnesTotal: record.colonnesTotal, options: record.options || {} }),
      lignes: Number.isFinite(Number(record.lignes)) ? Number(record.lignes) : undefined,
    };
  }
  return null;
}

export const percentile = (values, p) => {
  if (!values.length) return null;
  const triees = [...values].sort((a, b) => a - b);
  const rang = (triees.length - 1) * p;
  const bas = Math.floor(rang);
  const haut = Math.ceil(rang);
  if (bas === haut) return triees[bas];
  return triees[bas] + (triees[haut] - triees[bas]) * (rang - bas);
};

/** Agrège des lignes d'entrée en effectifs par classe de forme. */
export function compteFormes(records, options = {}) {
  const effectifs = new Map();
  const lignesBulk = [];
  let malformees = 0;
  let autres = 0;
  let total = 0;

  for (const record of records) {
    if (!record || typeof record !== 'object') {
      malformees += 1;
      continue;
    }
    const desc = descripteur(record);
    if (!desc) {
      autres += 1;
      continue;
    }
    total += 1;
    const cle = cleForme(desc.famille, desc.forme);
    const existant = effectifs.get(cle) || { cle, famille: desc.famille, forme: desc.forme, effectif: 0 };
    existant.effectif += 1;
    effectifs.set(cle, existant);
    if (desc.famille === 'bulk' && desc.lignes !== undefined && desc.lignes > 0) {
      lignesBulk.push(desc.lignes);
    }
  }

  const formes = [...effectifs.values()].sort((a, b) => {
    if (a.famille !== b.famille) return a.famille < b.famille ? -1 : 1;
    if (a.effectif !== b.effectif) return b.effectif - a.effectif;
    return a.cle < b.cle ? -1 : 1;
  });

  const parFamille = {};
  for (const forme of formes) {
    parFamille[forme.famille] = (parFamille[forme.famille] || 0) + forme.effectif;
  }

  return {
    meta: {
      source: options.source || undefined,
      lignes: total + autres + malformees,
      malformees,
      requetesNonFormes: autres,
      fenetre: options.fenetre || null,
    },
    total,
    parFamille,
    lignesParFichier: lignesBulk.length
      ? {
          n: lignesBulk.length,
          min: Math.min(...lignesBulk),
          max: Math.max(...lignesBulk),
          p50: percentile(lignesBulk, 0.5),
        }
      : null,
    formes,
  };
}

function fichiersDe(chemin) {
  const stats = statSync(chemin);
  if (!stats.isDirectory()) return [chemin];
  return readdirSync(chemin)
    .filter((nom) => /\.(ndjson|jsonl)$/.test(nom))
    .sort()
    .map((nom) => join(chemin, nom));
}

export function lireEnregistrements(chemin) {
  const records = [];
  for (const fichier of fichiersDe(chemin)) {
    for (const ligne of readFileSync(fichier, 'utf8').split('\n')) {
      if (!ligne.trim()) continue;
      try {
        records.push(JSON.parse(ligne));
      } catch {
        records.push(null);
      }
    }
  }
  return records;
}

function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--in') args.in = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--source') args.source = argv[++i];
    else {
      console.error(`formes.mjs : argument inconnu ${token}`);
      process.exit(2);
    }
  }
  if (!args.in || !args.out) {
    console.error('usage : node formes.mjs --in <ndjson|répertoire> --out <formes.json> [--source <label>]');
    process.exit(2);
  }
  const records = lireEnregistrements(args.in);
  const agregat = compteFormes(records, {
    source: args.source || basename(args.in),
  });
  writeFileSync(args.out, `${JSON.stringify(agregat, null, 2)}\n`);
  console.log(
    `formes.mjs : ${agregat.meta.lignes} lignes, ${agregat.total} requêtes décrites, ${agregat.formes.length} formes, ${agregat.meta.malformees} malformées`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
