#!/usr/bin/env node
// Catalogue de cas de rejeu de la vraie API `deces-backend` (lot 4 du plan).
//
// Chaque cas décrit une requête HTTP *et* ce qu'on attend d'elle, pour que le
// comparateur ne puisse pas prendre un accord d'erreurs pour un accord de
// sortie (revue point 6). Champs lus par `compare.mjs` :
//
//   id, method, path, headers, body
//   statutAttendu   statut exigé des deux côtés (nombre) ; sans lui, seul un 2xx
//                   est accepté — un 401/402/429 identique échoue ;
//   erreurAttendue  cas d'erreur assumé : le statut non 2xx est accepté, le
//                   corps reste comparé octet par octet ;
//   control:'positive'  une réponse vide des deux côtés échoue ;
//   scroll:true     le curseur `response.scrollId` doit être présent ;
//   invariants      cohérences internes (`csvLignes: 'total-results'` pour les
//                   exports de recherche, `csvLignes`/`jsonLignes: 'job-rows'`
//                   pour les flux bulk) ;
//   echecAttendu    défaut connu et prouvé d'une des deux piles (ici le backend
//                   de référence) : le cas DOIT échouer, son échec est compté à
//                   part et ne bloque pas le verdict, mais son succès devient un
//                   écart bloquant (`attendu.echec`) — une correction du défaut
//                   oblige à réviser la déclaration (revue exec §2) ; le champ
//                   reste lu par `compare.mjs`, mais aucun cas ne le déclare
//                   depuis la correction du défaut des multiples de 50
//                   (`05c80617`, PR #140) ;
//   exclu:true      cas hors contrat (jeton, états de polling) : compté, jamais
//                   comparé — et son corps n'est pas capturé ;
//   compagnonTri:true  export CSV de recherche : `replay.mjs` rejoue la même
//                   requête en JSON (scroll de l'export) pour relever la clé de
//                   tri de chaque ligne, que le CSV n'écrit pas ; `compare.mjs`
//                   compare alors l'export à ex aequo près (exec-rehearsal §7).
//
// Les identités sont celles de la tranche publique 10 000 (`ins_0000001` …) :
// aucune donnée personnelle réelle, aucune valeur de production.
//
// `temoins` (B9) est le rapport de `campaign/temoins-28M.mjs`, relu par
// `replay.mjs --temoins`. Il ne change que ce qui dépend de l'échelle :
//   - `id_get` lit l'UID réel du premier témoin. À 28,9 M, l'UID de la tranche
//     10 000 ne désigne plus cette personne : le cas passerait « vide = vide »
//     des deux côtés sans rien prouver (`control:'positive'` ne suffit pas, il
//     ne s'applique qu'aux réponses vides, pas à un 200 sans résultat) ;
//   - `search_geo_*` ne sont des témoins positifs à AUCUNE échelle (le corpus
//     n'a ni GEOPOINT_NAISSANCE ni GEOPOINT_DECES) : elles portent donc une
//     note de couverture explicite, et `temoins` la rappelle.

export const IDENTITES = [
  { uid: 'ins_0000001', nom: 'RUMIANO', prenoms: 'FERNANDO', sexe: 'M', naissance: '19301001', deces: '20240113' },
  { uid: 'ins_0000002', nom: 'BONNET', prenoms: 'YVONNE', sexe: 'F', naissance: '19380514', deces: '20240103' },
  { uid: 'ins_0000003', nom: 'GEOFFRAY', prenoms: 'RAYMONDE', sexe: 'F', naissance: '19360408', deces: '20240124' },
];

const JSON_HEADERS = { 'content-type': 'application/json' };
// run-d (analysis-c F3, coordinateur 12/10) : POST /agg aggs=[sex, lastName]
// sans filtre n'est pas borné. Le backend épuise TOUTES les pages composites
// (aggregation.controller.ts:116-215, composite size 1000) : ~1 200 à 1 600
// pages à 28,9 M, 7 à 10 s par page côté surch, plus de 120 s côté ES. Il sort
// du catalogue de parité, remplacé par des agrégats bornés (sexe seul, âge et
// date de décès filtrés par nom comme le trafic réel GET /agg, sexe × nom filtré
// sur un jour de décès), et n'est plus qu'une SONDE plafonnée (300 s par défaut,
// REPLAY_AGG_SONDE_CAP_MS) : pages reçues et ms par page, hors contrat.
export const AGG_SONDE_CAP_MS = (() => {
  const valeur = Number(process.env.REPLAY_AGG_SONDE_CAP_MS);
  return Number.isFinite(valeur) && valeur > 0 ? valeur : 300000;
})();
/** Taille de page composite du backend (buildRequest.ts, `composite.size`). */
export const AGG_PAGE_COMPOSITE = 1000;
/** Cas non borné, joué seulement par la sonde (`replay.mjs --sonde-agg`). */
export const CAS_SONDE_AGG = {
  id: 'agg_post_sex_lastname',
  kind: 'agg',
  method: 'POST',
  path: '/deces/api/v1/agg',
  headers: JSON_HEADERS,
  body: JSON.stringify({ aggs: ['sex', 'lastName'], aggsSize: 10 }),
  timeoutMs: AGG_SONDE_CAP_MS,
  exclu: true,
  excluRaison: 'non borné : le backend épuise toutes les pages composites (1 000 buckets par page) ; sonde plafonnée, hors contrat',
};
const PREMIER = IDENTITES[0];

// ---- export CSV de recherche à l'échelle (exec-rehearsal §8) ----------------
// `deces-backend` refuse un export CSV dont le total atteint 500 000
// (`search.controller.ts:157-161` : `total < 500000`, sinon HTTP 402). L'ancien
// filtre `{sex:'F'}` couvre la moitié du corpus : 402 des deux côtés à 28,9 M,
// donc aucune comparaison CSV à l'échelle. Le filtre retenu garde la forme du
// cas (filtre seul, un grand groupe d'ex aequo, compagnon de tri, scroll de
// l'export sur plusieurs pages de 1 000) et un total mesuré sous le plafond aux
// deux échelles : sexe F ET décès du 01/12/2023 au 31/01/2024.
export const PLAFOND_EXPORT_CSV = 500000;
export const FILTRE_EXPORT_CSV = { sex: 'F', deathDate: '01/12/2023-31/01/2024' };

/**
 * Même sémantique que la requête du backend pour `FILTRE_EXPORT_CSV`
 * (`buildAdvancedMatch`, tous les champs en `must`) : `match` sur `SEXE`
 * (keyword) et `range` gte 20231201 / lte 20240131 sur `DATE_DECES` (texte, un
 * terme de 8 chiffres : l'ordre des termes est l'ordre des chaînes) —
 * `fieldsWithQueries.ts` (`sexWithQuery`, `deathDateWithQuery`),
 * `queries.ts` (`dateRangeStringQuery`). Sert à compter le total sur un corpus
 * (`campaign/temoins-28M.mjs`), jamais à juger une réponse.
 */
export const exportCsvCorrespond = (document) =>
  Boolean(document) &&
  document.SEXE === 'F' &&
  typeof document.DATE_DECES === 'string' &&
  document.DATE_DECES >= '20231201' &&
  document.DATE_DECES <= '20240131';

/**
 * Totaux MESURÉS du filtre le 2026-12-07 par `campaign/temoins-28M.mjs`
 * (exec-rehearsal §8 : une passe complète de chaque corpus), avec ceux de
 * l'ancien filtre `{sex:'F'}` pour mémoire. À 10 000, l'export tient en 6
 * pages de scroll (1 000 par page) : le compagnon de tri traverse plusieurs
 * pages ; à 28,9 M, 65 pages, 13 % du plafond.
 */
export const TOTAUX_EXPORT_CSV = {
  '10k': { documents: 10000, total: 5107, ancien_sexe_f: 5140, source: 'surch tests/matchid_compat/deces/slice-10000-backend.ndjson.gz' },
  '28.9M': { documents: 28917511, total: 64935, ancien_sexe_f: 13930542, source: 'corpus deces-28M.ndjson.zst, sha256 0252c9b87065a30cf5422cbbad077b964695160db39dea2dc4c90e2d24b6bf5b' },
};

/**
 * Statut HTTP attendu par cas et par échelle (exec-rehearsal §8). La tranche
 * 10 000 (répétitions L1/L2) et le corpus 28,9 M (VM B, `replay.mjs --temoins`)
 * rejouent le MÊME catalogue : mêmes identifiants, mêmes corps, sauf l'UID de
 * `id_get` (témoin à l'échelle). Aucun statut ne dépend de l'échelle : la seule
 * limite d'échelle du backend est le plafond de l'export CSV de recherche
 * (402 à partir de 500 000), et les deux exports restent dessous
 * (`TOTAUX_EXPORT_CSV` ; `search_csv_header_french` filtre un seul nom de
 * famille). `flux` : scroll et bulk n'ont pas de statut unique, leurs
 * invariants décident (`csvLignes`, `jsonLignes`, `scrollId`). `exclu` :
 * hors contrat, jamais comparé. `cas.test.mjs` vérifie que le catalogue des
 * deux échelles suit cette table, cas par cas.
 */
export const STATUTS_PAR_ECHELLE = {
  search_q_get: { '10k': 200, '28.9M': 200 },
  search_q_post: { '10k': 200, '28.9M': 200 },
  search_complex_post: { '10k': 200, '28.9M': 200 },
  search_complex_get: { '10k': 200, '28.9M': 200 },
  search_fuzzy_on: { '10k': 200, '28.9M': 200 },
  search_fuzzy_off: { '10k': 200, '28.9M': 200 },
  search_accent_fuzzy_off: { '10k': 200, '28.9M': 200 },
  search_accent_fuzzy_on: { '10k': 200, '28.9M': 200 },
  search_date_year: { '10k': 200, '28.9M': 200 },
  search_date_interval: { '10k': 200, '28.9M': 200 },
  search_death_date: { '10k': 200, '28.9M': 200 },
  search_geo_birth: { '10k': 200, '28.9M': 200 },
  search_geo_death: { '10k': 200, '28.9M': 200 },
  search_sort_birthdate: { '10k': 200, '28.9M': 200 },
  search_size_page: { '10k': 200, '28.9M': 200 },
  search_zero_result: { '10k': 200, '28.9M': 200 },
  search_empty_body_400: { '10k': 400, '28.9M': 400 },
  search_unknown_field_400: { '10k': 400, '28.9M': 400 },
  search_simple_and_complex_400: { '10k': 400, '28.9M': 400 },
  search_csv_export: { '10k': 200, '28.9M': 200 },
  search_csv_header_french: { '10k': 200, '28.9M': 200 },
  id_get: { '10k': 200, '28.9M': 200 },
  id_get_absent: { '10k': 200, '28.9M': 200 },
  agg_get_sex: { '10k': 200, '28.9M': 200 },
  agg_get_deathage_lastname: { '10k': 200, '28.9M': 200 },
  agg_get_deathdate_lastname: { '10k': 200, '28.9M': 200 },
  agg_post_sex_lastname_day: { '10k': 200, '28.9M': 200 },
  agg_cardinality_lastname: { '10k': 200, '28.9M': 200 },
  agg_csv: { '10k': 200, '28.9M': 200 },
  agg_missing_400: { '10k': 400, '28.9M': 400 },
  compare_identities: { '10k': 200, '28.9M': 200 },
  version: { '10k': 200, '28.9M': 200 },
  auth_exclu: { '10k': 'exclu', '28.9M': 'exclu' },
  scroll_sex_f: { '10k': 'flux', '28.9M': 'flux' },
  bulk_49: { '10k': 'flux', '28.9M': 'flux' },
  bulk_50: { '10k': 'flux', '28.9M': 'flux' },
  bulk_51: { '10k': 'flux', '28.9M': 'flux' },
  bulk_100: { '10k': 'flux', '28.9M': 'flux' },
  bulk_200: { '10k': 'flux', '28.9M': 'flux' },
  bulk_concurrent: { '10k': 'flux', '28.9M': 'flux' },
};

/**
 * Statut attendu d'un cas tel que le catalogue le déclare : nombre, `flux`
 * ou `exclu` (même vocabulaire que `STATUTS_PAR_ECHELLE`).
 */
export const statutDeclare = (cas) => (cas.exclu ? 'exclu' : cas.flux ? 'flux' : cas.statutAttendu);

// Le défaut des multiples de 50 (`ProcessStream._flush` sortait sans pousser le
// dernier lot quand `this.batch` était vide : 0 ligne rendue à 50 et 100, les
// 150 dernières au-delà) était déclaré en échec attendu strict sur `bulk_50`,
// `bulk_100`, `bulk_200` et `bulk_concurrent`. Il est corrigé côté backend
// (`05c80617`, « flush pending bulk chunks when rows are a multiple of the batch
// size », PR #140) : les quatre cas doivent désormais passer normalement, sans
// déclaration — une déclaration conservée sortirait en `attendu.echec`.

// Invariants des exports bulk : `csvLignes` compte les lignes du CSV,
// `jsonLignes` les entrées du tableau JSON ; les deux valent `Job.rows`.
const INVARIANT_BULK = { csvLignes: 'job-rows', jsonLignes: 'job-rows' };

const dateFr = (compact) => `${compact.slice(6, 8)}/${compact.slice(4, 6)}/${compact.slice(0, 4)}`;

const corps = (valeur) => JSON.stringify(valeur);

/** Ligne CSV d'une identité, dans l'ordre des colonnes déclarées. */
export const ligneCsv = (identite) =>
  [identite.prenoms.split(' ')[0], identite.nom, dateFr(identite.naissance)].join(',');

export const csvBulk = (lignes) => {
  const entete = 'Prenom,Nom,Date';
  const body = [entete];
  for (let index = 0; index < lignes; index += 1) {
    body.push(ligneCsv(IDENTITES[index % IDENTITES.length]));
  }
  return `${body.join('\n')}\n`;
};

/**
 * Cas du lot 4. `smoke` réduit les volumes (pages de scroll, nombre de jobs
 * concurrents) sans retirer aucune forme de requête du plan.
 */
export function casDeBase({ smoke = false, temoins = null } = {}) {
  const pagesScroll = smoke ? 2 : 3;
  const nom = PREMIER.nom;
  const prenom = PREMIER.prenoms.split(' ')[0];
  const queryNom = `lastName=${encodeURIComponent(nom)}`;
  // Témoin à l'échelle du corpus : `temoins` vient de `temoins-28M.mjs`.
  const temoin = (temoins?.recherches || []).find((entree) => entree.nom === nom && entree.naissance === PREMIER.naissance) || null;
  const uidPremier = temoin?.uid || PREMIER.uid;
  // Couverture géographique : ni la tranche ni le corpus complet n'ont de
  // GEOPOINT (revue point 11), donc ces deux cas ne peuvent pas être positifs.
  const noteGeo = 'no GEOPOINT in corpus';

  const cas = [
    // ---------------------------------------------------------------- recherche
    {
      id: 'search_q_get',
      kind: 'search',
      method: 'GET',
      path: `/deces/api/v1/search?q=${encodeURIComponent(`${prenom} ${nom}`)}`,
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'search_q_post',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ q: `${prenom} ${nom}` }),
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'search_complex_post',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ firstName: prenom, lastName: nom, birthDate: dateFr(PREMIER.naissance) }),
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'search_complex_get',
      kind: 'search',
      method: 'GET',
      path: `/deces/api/v1/search?firstName=${encodeURIComponent(prenom)}&${queryNom}&birthDate=${encodeURIComponent(dateFr(PREMIER.naissance))}`,
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'search_fuzzy_on',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ firstName: 'YVONN', lastName: 'BONN', fuzzy: true }),
      statutAttendu: 200,
    },
    {
      id: 'search_fuzzy_off',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ firstName: 'YVONN', lastName: 'BONN', fuzzy: false }),
      statutAttendu: 200,
    },
    {
      id: 'search_accent_fuzzy_off',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ lastName: 'RUMIANÓ', fuzzy: false }),
      statutAttendu: 200,
    },
    {
      id: 'search_accent_fuzzy_on',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ lastName: 'RUMIANÓ', fuzzy: true }),
      statutAttendu: 200,
    },
    {
      id: 'search_date_year',
      kind: 'search',
      method: 'GET',
      path: '/deces/api/v1/search?birthDate=1936&sex=F&size=5',
      statutAttendu: 200,
    },
    {
      id: 'search_date_interval',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ birthDate: '01/01/1936-31/12/1936', sex: 'F', size: 5 }),
      statutAttendu: 200,
    },
    {
      id: 'search_death_date',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ deathDate: '2024', lastName: nom }),
      statutAttendu: 200,
    },
    {
      // La tranche n'a pas de GEOPOINT_NAISSANCE (revue point 11) : ce cas
      // vérifie la forme de l'enveloppe géo, pas un témoin positif — d'où
      // l'absence de `control` et la note de couverture.
      // `GeoPoint.distance` est obligatoire (`entities.ts:37-50`, validé par
      // tsoa : sans lui la requête est refusée en 422) et vaut « 1km » par
      // défaut côté requête (`queries.ts:228-232`).
      id: 'search_geo_birth',
      note: noteGeo,
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ birthGeoPoint: { latitude: 48.8566, longitude: 2.3522, distance: '10km' }, size: 3 }),
      statutAttendu: 200,
    },
    {
      id: 'search_geo_death',
      note: noteGeo,
      kind: 'search',
      method: 'GET',
      path: `/deces/api/v1/search?deathGeoPoint=${encodeURIComponent('{"latitude":45.764,"longitude":4.8357,"distance":"10km"}')}&size=3`,
      statutAttendu: 200,
    },
    {
      id: 'search_sort_birthdate',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ sex: 'F', sort: [{ birthDate: 'asc' }], size: 10 }),
      statutAttendu: 200,
    },
    {
      id: 'search_size_page',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ sex: 'M', size: 5, page: 2 }),
      statutAttendu: 200,
    },
    {
      id: 'search_zero_result',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ lastName: 'ZZZZZZZZZZ' }),
      statutAttendu: 200,
    },
    {
      id: 'search_empty_body_400',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({}),
      statutAttendu: 400,
      erreurAttendue: true,
    },
    {
      id: 'search_unknown_field_400',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ champInconnu: 'x' }),
      statutAttendu: 400,
      erreurAttendue: true,
    },
    {
      id: 'search_simple_and_complex_400',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ q: 'X', firstName: 'Y' }),
      statutAttendu: 400,
      erreurAttendue: true,
    },
    {
      id: 'search_csv_export',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: { accept: 'text/csv', 'content-type': 'application/json' },
      // exec-rehearsal §8 : filtre sélectif, total sous le plafond de 500 000
      // aux deux échelles (`TOTAUX_EXPORT_CSV`) ; l'ancien `{sex:'F'}` sortait
      // en 402 à 28,9 M.
      body: corps(FILTRE_EXPORT_CSV),
      statutAttendu: 200,
      invariants: { csvLignes: 'total-results' },
      compagnonTri: true,
    },
    {
      id: 'search_csv_header_french',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: { accept: 'text/csv', 'content-type': 'application/json' },
      body: corps({ lastName: nom, headerLang: 'french' }),
      statutAttendu: 200,
      invariants: { csvLignes: 'total-results' },
      compagnonTri: true,
    },
    {
      id: 'id_get',
      kind: 'id',
      method: 'GET',
      // UID de la tranche 10 000, ou l'UID réel du même témoin à l'échelle du
      // corpus quand `temoins` est fourni.
      path: `/deces/api/v1/id/${uidPremier}`,
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'id_get_absent',
      kind: 'id',
      method: 'GET',
      path: '/deces/api/v1/id/ins_9999999999',
      statutAttendu: 200,
    },
    // ------------------------------------------------------------------ agrégats
    {
      id: 'agg_get_sex',
      kind: 'agg',
      method: 'GET',
      path: '/deces/api/v1/agg?aggs=sex',
      headers: { accept: 'application/json' },
      statutAttendu: 200,
    },
    // run-d : agrégats BORNÉS à la place de agg_post_sex_lastname (CAS_SONDE_AGG).
    // Comme le trafic réel GET /agg (deathAge, deathDate filtrés par nom) : une
    // seule requête moteur (terms ou date_histogram).
    {
      id: 'agg_get_deathage_lastname',
      kind: 'agg',
      method: 'GET',
      path: `/deces/api/v1/agg?aggs=deathAge&${queryNom}`,
      headers: { accept: 'application/json' },
      statutAttendu: 200,
    },
    {
      id: 'agg_get_deathdate_lastname',
      kind: 'agg',
      method: 'GET',
      path: `/deces/api/v1/agg?aggs=deathDate&${queryNom}`,
      headers: { accept: 'application/json' },
      statutAttendu: 200,
    },
    {
      // Sexe × nom en composite, filtré sur UN jour de décès : quelques pages
      // de 1 000 buckets au plus à 28,9 M (~1 700 décès par jour).
      id: 'agg_post_sex_lastname_day',
      kind: 'agg',
      method: 'POST',
      path: '/deces/api/v1/agg',
      headers: JSON_HEADERS,
      body: corps({ aggs: ['sex', 'lastName'], deathDate: '15/01/2024' }),
      statutAttendu: 200,
    },
    {
      // Cardinalité HLL++ (revue point 12) : ES 8.6.1 estime au-delà de 3 000
      // valeurs, surch compte exactement. L'écart éventuel est rapporté tel quel.
      id: 'agg_cardinality_lastname',
      kind: 'agg',
      method: 'GET',
      path: '/deces/api/v1/agg?aggs=lastName&aggsSize=5',
      headers: { accept: 'application/json' },
      statutAttendu: 200,
    },
    {
      id: 'agg_csv',
      kind: 'agg',
      method: 'GET',
      path: '/deces/api/v1/agg?aggs=sex',
      headers: { accept: 'text/csv' },
      statutAttendu: 200,
    },
    {
      id: 'agg_missing_400',
      kind: 'agg',
      method: 'GET',
      path: '/deces/api/v1/agg',
      headers: { accept: 'application/json' },
      statutAttendu: 400,
      erreurAttendue: true,
    },
    // -------------------------------------------------------------------- divers
    {
      id: 'compare_identities',
      kind: 'compare',
      method: 'POST',
      path: '/deces/api/v1/compare',
      headers: JSON_HEADERS,
      body: corps({
        personA: { firstName: prenom, lastName: nom, birthDate: dateFr(PREMIER.naissance), sex: 'M' },
        personB: { firstName: 'FERNAND', lastName: 'RUMIANO', birthDate: '01/10/1930', sex: 'M' },
        params: { candidateNumber: 2 },
      }),
      control: 'positive',
      statutAttendu: 200,
    },
    {
      id: 'version',
      kind: 'version',
      method: 'GET',
      path: '/deces/api/v1/version',
      control: 'positive',
      statutAttendu: 200,
    },
    {
      // Jeton : hors contrat (revue point 7). Le corps n'est jamais capturé.
      id: 'auth_exclu',
      kind: 'auth',
      method: 'POST',
      path: '/deces/api/v1/auth',
      headers: JSON_HEADERS,
      body: corps({ user: '<compte de banc>', password: '<mot de passe de banc>' }),
      exclu: true,
      secret: true,
      statutAttendu: 200,
    },
    // ------------------------------------------------------------------ flux
    {
      id: 'scroll_sex_f',
      flux: 'scroll',
      methode: 'GET',
      chemin: '/deces/api/v1/search',
      parametres: { sex: 'F', size: 3, scroll: '1m' },
      pages: pagesScroll,
    },
    // Flux bulk : l'export n'a pas d'en-tête `total-results` (réservé à
    // `search.controller.ts:176`) ; le total est dans l'en-tête `Job`, dont
    // `rows` compte la ligne d'en-tête du CSV (49 identités -> rows 50). Les
    // volumes 50, 100 et 200 exercent les multiples de 50 corrigés par #140 :
    // ils passent sans déclaration d'échec attendu.
    { id: 'bulk_49', flux: 'bulk', lignes: 49, invariants: INVARIANT_BULK },
    { id: 'bulk_50', flux: 'bulk', lignes: 50, invariants: INVARIANT_BULK },
    { id: 'bulk_51', flux: 'bulk', lignes: 51, invariants: INVARIANT_BULK },
    { id: 'bulk_100', flux: 'bulk', lignes: 100, invariants: INVARIANT_BULK },
    { id: 'bulk_200', flux: 'bulk', lignes: 200, invariants: INVARIANT_BULK },
  ];

  if (!smoke) {
    cas.push({
      id: 'bulk_concurrent',
      flux: 'bulk-concurrent',
      lignes: 50,
      jobs: 2,
      invariants: INVARIANT_BULK,
    });
  }

  return cas;
}

/**
 * Traduit les cas d'un profil de rejeu (`profil.json`, lot 2) en cas HTTP.
 * Les formes sont celles de `requeteDepuisForme` (profil.mjs).
 */
export function casDepuisProfil(profil, { maxCas = 200 } = {}) {
  const cas = [];
  const rejeu = (profil && profil.rejeu && profil.rejeu.cas) || [];
  rejeu.slice(0, maxCas).forEach((entree, index) => {
    const id = `profil_${String(index + 1).padStart(4, '0')}_${entree.famille}`;
    if (entree.famille === 'bulk') {
      cas.push({ id, flux: 'bulk-profil', lignes: entree.fichier.lignes, colonnes: entree.fichier.colonnes, options: entree.fichier.options });
      return;
    }
    if (entree.famille === 'recherche_get') {
      const query = Object.entries(entree.parametres || {})
        .map(([cle, valeur]) => `${encodeURIComponent(cle)}=${encodeURIComponent(typeof valeur === 'object' ? JSON.stringify(valeur) : String(valeur))}`)
        .join('&');
      cas.push({
        id,
        kind: 'search',
        method: 'GET',
        path: `${entree.chemin}?${query}`,
        statutAttendu: 200,
      });
      return;
    }
    cas.push({
      id,
      kind: entree.famille === 'agregation' ? 'agg' : 'search',
      method: entree.methode || 'POST',
      path: entree.chemin,
      headers: { ...JSON_HEADERS, ...(entree.famille === 'agregation' ? { accept: 'application/json' } : {}) },
      body: corps(entree.corps || {}),
      statutAttendu: 200,
    });
  });
  return cas;
}
