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
//                   comparé — et son corps n'est pas capturé.
//
// Les identités sont celles de la tranche publique 10 000 (`ins_0000001` …) :
// aucune donnée personnelle réelle, aucune valeur de production.

export const IDENTITES = [
  { uid: 'ins_0000001', nom: 'RUMIANO', prenoms: 'FERNANDO', sexe: 'M', naissance: '19301001', deces: '20240113' },
  { uid: 'ins_0000002', nom: 'BONNET', prenoms: 'YVONNE', sexe: 'F', naissance: '19380514', deces: '20240103' },
  { uid: 'ins_0000003', nom: 'GEOFFRAY', prenoms: 'RAYMONDE', sexe: 'F', naissance: '19360408', deces: '20240124' },
];

const JSON_HEADERS = { 'content-type': 'application/json' };
const PREMIER = IDENTITES[0];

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
export function casDeBase({ smoke = false } = {}) {
  const pagesScroll = smoke ? 2 : 3;
  const nom = PREMIER.nom;
  const prenom = PREMIER.prenoms.split(' ')[0];
  const queryNom = `lastName=${encodeURIComponent(nom)}`;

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
      // vérifie la forme de l'enveloppe géo, pas un témoin positif.
      // `GeoPoint.distance` est obligatoire (`entities.ts:37-50`, validé par
      // tsoa : sans lui la requête est refusée en 422) et vaut « 1km » par
      // défaut côté requête (`queries.ts:228-232`).
      id: 'search_geo_birth',
      kind: 'search',
      method: 'POST',
      path: '/deces/api/v1/search',
      headers: JSON_HEADERS,
      body: corps({ birthGeoPoint: { latitude: 48.8566, longitude: 2.3522, distance: '10km' }, size: 3 }),
      statutAttendu: 200,
    },
    {
      id: 'search_geo_death',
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
      body: corps({ sex: 'F' }),
      statutAttendu: 200,
      invariants: { csvLignes: 'total-results' },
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
    },
    {
      id: 'id_get',
      kind: 'id',
      method: 'GET',
      path: `/deces/api/v1/id/${PREMIER.uid}`,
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
    {
      id: 'agg_post_sex_lastname',
      kind: 'agg',
      method: 'POST',
      path: '/deces/api/v1/agg',
      headers: JSON_HEADERS,
      body: corps({ aggs: ['sex', 'lastName'], aggsSize: 10 }),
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
