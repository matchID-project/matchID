#!/usr/bin/env node
// Comparateur d'iso-sortie HTTP entre la pile de référence Elasticsearch 8.6.1
// et la pile surch. Le point d'iso est la sortie de `deces-backend` sous
// `/deces/api/v1` (étude engine-bench §2.1) : statut, en-têtes métier et corps,
// octet par octet, à l'exception des valeurs explicitement masquées.
//
// Format d'une capture (produite par replay.mjs, un fichier par pile) :
// {
//   "stack": "es" | "surch",
//   "capturedAt": "<ISO-8601>",
//   "api": "<base URL>",
//   "cases": [
//     {
//       "id": "search_q_post",          // identifiant stable du cas, aligné entre piles
//       "kind": "search",               // facultatif, déduit du chemin sinon
//       "method": "POST",
//       "path": "/deces/api/v1/search",
//       "status": 200,
//       "headers": { "content-type": "application/json; charset=utf-8" },
//       "bodyBase64": "<octets exacts>", // ou "body": "<texte utf-8>"
//       "control": "positive",           // témoin : une réponse vide des deux côtés échoue
//       "truncated": false               // flux coupé en cours de réponse
//     }
//   ]
// }
//
// Usage :
//   node compare.mjs --es <capture> --surch <capture> [--out rapport.json] [--quiet]
// Sortie : 0 si identique, 1 si écart, 2 en cas d'erreur d'usage ou de lecture.

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// En-têtes de transport exclus du contrat (§2.1). `connection` couvre les
// en-têtes de connexion (`keep-alive`, `transfer-encoding`).
export const TRANSPORT_HEADERS = [
  'date',
  'etag',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
];

// Valeurs masquées par type de route, vérifiées en présence et en type avant
// masquage. `response.delay` couvre aussi le `"delay"` final de `/agg`.
// `version.updateDate` est la date de création de l'index (`status.controller.ts`
// lit `cat.indices.creation.date.string`, R13 de l'étude) : deux index construits
// à des jours différents produisent un écart qui ne dit rien de la parité. Elle
// est masquée ET reportée en clair dans le rapport (`masques`), jamais perdue.
export const MASKED_PATHS = {
  search: ['response.delay', 'response.scrollId'],
  id: ['response.delay', 'response.scrollId'],
  agg: ['response.delay'],
  'bulk-submit': ['id'],
  'bulk-download': ['id'],
  compare: [],
  version: ['updateDate'],
  auth: [],
  other: [],
};

// Chemins masqués dont les valeurs sont recopiées dans le rapport : ce sont des
// écarts connus, pas des valeurs opaques propres à chaque pile.
export const RAPPORT_MASQUES = ['updateDate'];

// Exception tranchée par l'owner le 04/12 : surch rend la cardinalité exacte
// (7 751 noms distincts sur la tranche) là où Elasticsearch 8.6.1 estime par
// HLL++ (7 787, +0,46 %). L'écart est accepté sur ces deux champs et sur eux
// seuls : tout autre champ du même cas reste comparé octet par octet, un champ
// d'exception absent d'un côté échoue, et les deux valeurs sont recopiées dans
// le rapport (`exceptions`), jamais tues.
export const EXCEPTION_OWNER = {
  decision: 'owner 04/12',
  motif: 'cardinalité exacte côté surch contre estimation HLL++ côté Elasticsearch 8.6.1',
  entetes: ['total-results-lastname'],
  chemins: ['response.cardinality.lastName'],
  // Le motif de l'owner est une erreur d'estimation HLL++ (environ 0,5 %), pas
  // n'importe quel écart : au-delà de cette borne relative à la référence, la
  // différence est un écart bloquant (revue finale §3-B).
  ecartRelatifMax: 0.02,
};

// Équivalence à ex aequo près, ratifiée par l'owner le 05/12 (revue globale R1).
//
// `deces-backend` trie sur les seules clés demandées (`buildRequest.ts:392-410`),
// sans départage : deux personnes de même clé de tri sortent dans l'ordre
// interne du moteur. À 28,9 M deux index construits par deux écrivains
// indépendants (30 `_bulk` en vol) ne peuvent pas partager cet ordre, et ES ne
// le conserve pas non plus d'une construction à l'autre (politique de fusion
// par paliers). Le contrat de parité est donc : mêmes totaux, mêmes clés de tri
// et mêmes effectifs par groupe d'ex aequo, UID égaux **en ensemble** dans un
// groupe, contenu identique personne par personne. Tout le reste du corps
// (en-têtes, agrégations, ordre des clés, valeurs hors ex aequo) reste comparé
// octet par octet. Deux extensions de la même règle (exec-rehearsal §7) :
// un groupe coupé par la pagination au bord d'une page peut différer en UID
// (`comparerExAequo`), et l'export CSV d'une recherche se compare par groupes
// de tri lus dans un compagnon JSON (`comparerCsvExAequo`).
export const EXCEPTION_EXAEQUO = {
  decision: 'owner 05/12',
  motif:
    "l'ordre interne des ex aequo dépend de l'ordre d'insertion et des fusions de chaque moteur : il n'est pas un contrat de parité",
  profil_par_defaut: [{ champ: 'score', ordre: 'desc' }],
};

// Noms de tri du client (`referenceSort`, `buildRequest.ts:391-410`) ramenés au
// chemin du champ dans une personne rendue (`result.ts:255-302`).
export const TRI_VERS_PERSONNE = {
  score: ['score'],
  firstName: ['name', 'first'],
  lastName: ['name', 'last'],
  sex: ['sex'],
  birthDate: ['birth', 'date'],
  birthCity: ['birth', 'location', 'city'],
  birthLocationCode: ['birth', 'location', 'code'],
  birthPostalCode: ['birth', 'location', 'codePostal'],
  birthDepartment: ['birth', 'location', 'departmentCode'],
  birthCountry: ['birth', 'location', 'country'],
  deathDate: ['death', 'date'],
  deathAge: ['death', 'age'],
  deathCity: ['death', 'location', 'city'],
  deathLocationCode: ['death', 'location', 'code'],
  deathPostalCode: ['death', 'location', 'codePostal'],
  deathDepartment: ['death', 'location', 'departmentCode'],
  deathCountry: ['death', 'location', 'country'],
};

const cheminPersonne = (personne, chemin) =>
  chemin.reduce((courant, cle) => (courant && typeof courant === 'object' ? courant[cle] : undefined), personne);

/**
 * Clés de tri effectives d'une réponse : le tri demandé par le client, tel que
 * `deces-backend` le renvoie dans `request.sort`, sinon le tri par score.
 */
export function triDesPersonnes(request) {
  const spec = Array.isArray(request?.sort) ? request.sort : [];
  const trie = [];
  for (const entree of spec) {
    if (!entree || typeof entree !== 'object') continue;
    for (const [champ, ordre] of Object.entries(entree)) trie.push({ champ, ordre: String(ordre) });
  }
  return trie.length ? trie : EXCEPTION_EXAEQUO.profil_par_defaut;
}

/** Clé de tri d'une personne : les valeurs des champs triés, dans l'ordre. */
export function cleExAequo(personne, tri) {
  return tri.map(({ champ }) => {
    const chemin = TRI_VERS_PERSONNE[champ];
    if (!chemin) return `champ-inconnu:${champ}`;
    const valeur = cheminPersonne(personne, chemin);
    return valeur === undefined ? null : valeur;
  });
}

/** Groupes contigus de personnes de même clé de tri. */
export function runsExAequo(personnes, tri) {
  const groupes = [];
  for (const personne of personnes) {
    const cle = JSON.stringify(cleExAequo(personne, tri));
    const dernier = groupes[groupes.length - 1];
    if (dernier && dernier.cle === cle) dernier.personnes.push(personne);
    else groupes.push({ cle, personnes: [personne] });
  }
  return groupes;
}

const identifiantPersonne = (personne) => (personne && personne.id !== undefined ? personne.id : null);

const contenuSansIdentite = (personne) => {
  const { id, ...reste } = personne || {};
  return JSON.stringify(reste);
};

/**
 * Compare deux listes de personnes à ex aequo près.
 *
 * Règle pré-enregistrée (revue R1) : groupes de même clé, de même effectif ;
 * UID égaux en ensemble dans un groupe ; chaque personne identique hors `id`.
 *
 * Groupes de bord tronqués par la pagination (exec-rehearsal §7, même règle
 * que R11 dans `campaign/oracle-ties.mjs`) : un ex aequo à cheval sur deux
 * pages laisse chaque pile choisir ses membres de part et d'autre de la
 * coupure. Le premier groupe d'une page qui ne commence pas le résultat
 * (`pagination.debutTronque`) et le dernier groupe d'une page suivie d'autres
 * résultats (`pagination.finTronquee`) peuvent donc différer en UID : même clé
 * et même effectif suffisent, et chaque personne rendue y porte cette clé par
 * construction du groupe. Tout le reste reste exact : nombre de groupes, clés et
 * effectifs de chaque groupe, UID des groupes intérieurs, et contenu de toute
 * personne présente des deux côtés.
 */
export function comparerExAequo(refPersonnes, candPersonnes, tri = EXCEPTION_EXAEQUO.profil_par_defaut, pagination = {}) {
  if (!Array.isArray(refPersonnes) || !Array.isArray(candPersonnes)) {
    return { ok: false, classe: 'exa.contenu', raison: 'liste de personnes absente d’un côté' };
  }
  if (refPersonnes.length !== candPersonnes.length) {
    return {
      ok: false,
      classe: 'exa.contenu',
      raison: `tailles différentes (${refPersonnes.length} contre ${candPersonnes.length})`,
      ids_reference: refPersonnes.map(identifiantPersonne),
      ids_candidat: candPersonnes.map(identifiantPersonne),
    };
  }
  const debutTronque = pagination.debutTronque === true;
  const finTronquee = pagination.finTronquee === true;
  // Un UID rendu deux fois dans une page n'est pas un ex aequo : sans cette
  // barrière, un doublon dans un groupe de bord passerait pour un membre.
  for (const [role, liste] of [
    ['référence', refPersonnes],
    ['surch', candPersonnes],
  ]) {
    const ids = liste.map(identifiantPersonne).filter((id) => id !== null).map(String);
    const double = ids.find((id, index) => ids.indexOf(id) !== index);
    if (double !== undefined) {
      return { ok: false, classe: 'exa.contenu', raison: `${role} : UID ${double} rendu deux fois dans la page` };
    }
  }
  // Une personne présente des deux côtés (même UID) a exactement le même
  // contenu, groupe de bord compris.
  const contenuCandParId = new Map(candPersonnes.map((personne) => [String(identifiantPersonne(personne)), contenuSansIdentite(personne)]));
  const communDifferent = refPersonnes.find((personne) => {
    const autre = contenuCandParId.get(String(identifiantPersonne(personne)));
    return autre !== undefined && autre !== contenuSansIdentite(personne);
  });
  // Le contenu d'abord, indépendamment de l'ordre : mêmes personnes des deux
  // côtés (UID et champs). Un écart de contenu n'est pas un ex aequo. Une page
  // coupée dans un ex aequo peut seulement échanger des membres de ses groupes
  // de bord : la vérification par groupe ci-dessous les borne.
  const parId = (liste) => liste.map((personne) => `${String(identifiantPersonne(personne))}\u0000${contenuSansIdentite(personne)}`).sort();
  const contenuRef = parId(refPersonnes);
  const contenuCand = parId(candPersonnes);
  if (communDifferent || (!debutTronque && !finTronquee && JSON.stringify(contenuRef) !== JSON.stringify(contenuCand))) {
    return {
      ok: false,
      classe: 'exa.contenu',
      raison: 'les personnes ne sont pas les mêmes des deux côtés (UID ou contenu)',
      ids_reference: refPersonnes.map(identifiantPersonne),
      ids_candidat: candPersonnes.map(identifiantPersonne),
    };
  }
  const groupesRef = runsExAequo(refPersonnes, tri);
  const groupesCand = runsExAequo(candPersonnes, tri);
  if (groupesRef.length !== groupesCand.length) {
    return {
      ok: false,
      classe: 'exa.ordre',
      raison: `${groupesRef.length} groupe(s) d’ex aequo contre ${groupesCand.length} : la clé de tri ne découpe pas la page de la même façon`,
      cles_reference: groupesRef.map((groupe) => groupe.cle),
      cles_candidat: groupesCand.map((groupe) => groupe.cle),
    };
  }
  const tronques = [];
  for (let index = 0; index < groupesRef.length; index += 1) {
    const a = groupesRef[index];
    const b = groupesCand[index];
    if (a.cle !== b.cle) {
      return { ok: false, classe: 'exa.ordre', raison: `clé du groupe ${index} : ${a.cle} ≠ ${b.cle}`, groupe: index };
    }
    if (a.personnes.length !== b.personnes.length) {
      return { ok: false, classe: 'exa.ordre', raison: `effectif du groupe ${index} : ${a.personnes.length} ≠ ${b.personnes.length}`, groupe: index };
    }
    const idsA = a.personnes.map(identifiantPersonne).map(String).sort();
    const idsB = b.personnes.map(identifiantPersonne).map(String).sort();
    if (JSON.stringify(idsA) !== JSON.stringify(idsB)) {
      const bord = (index === 0 && debutTronque) || (index === groupesRef.length - 1 && finTronquee);
      if (!bord) {
        return { ok: false, classe: 'exa.contenu', raison: `UID du groupe ${index} différents`, groupe: index, ids_reference: idsA, ids_candidat: idsB };
      }
      tronques.push({
        groupe: index,
        cle: a.cle,
        effectif: a.personnes.length,
        ids_reference_seuls: idsA.filter((id) => !idsB.includes(id)),
        ids_candidat_seuls: idsB.filter((id) => !idsA.includes(id)),
      });
    }
  }
  const ordreRef = refPersonnes.map(identifiantPersonne).join('\u0000');
  const ordreCand = candPersonnes.map(identifiantPersonne).join('\u0000');
  return {
    ok: true,
    ordre_different: ordreRef !== ordreCand,
    groupes: groupesRef.length,
    exaquo: refPersonnes.length - groupesRef.length,
    ids_reference: refPersonnes.map(identifiantPersonne),
    ...(tronques.length ? { groupes_de_bord_tronques: tronques } : {}),
  };
}

/**
 * Pagination d'une réponse de recherche, pour les groupes de bord : la page
 * commence-t-elle après d'autres résultats, est-elle suivie d'autres résultats ?
 *
 * `response.page`, `response.size` et `response.total` font partie du corps
 * comparé octet par octet : ils sont les mêmes des deux côtés. Une page de
 * scroll suivante (`scrollId=` dans le chemin) suit toujours d'autres
 * résultats, mais `deces-backend` y rend `page: 1` et la taille par défaut :
 * sa fin n'est pas connue ici et reste stricte.
 */
export function paginationDe(parsed, { continuation = false } = {}) {
  const reponse = parsed && parsed.response;
  const personnes = reponse && Array.isArray(reponse.persons) ? reponse.persons : [];
  const total = Number(reponse?.total);
  if (continuation) return { debutTronque: personnes.length > 0, finTronquee: false };
  const page = Number(reponse?.page) || 1;
  const taille = Number(reponse?.size);
  const depart = Number.isFinite(taille) && taille > 0 && page > 1 ? (page - 1) * taille : 0;
  return {
    debutTronque: depart > 0,
    finTronquee: Number.isFinite(total) && total > depart + personnes.length,
  };
}

// ---------------------------------------------------------------------------
// Export CSV de recherche à ex aequo près (exec-rehearsal §7, règle owner 1 du
// 05/12 : mêmes totaux, mêmes clés de tri par groupe d'égalité, ordre libre
// dans un ex aequo).
//
// `search.controller.ts:172-227` écrit le CSV dans l'ordre du moteur mais
// retire `score`, `scores` et `id` (l. 183-186) : la clé de tri d'une ligne
// n'est pas lisible dans le CSV. `replay.mjs` capture donc, sur la même pile et
// juste après l'export, la même requête en JSON (scroll 1m, taille 1000 comme
// l'export, l. 148-151) : le compagnon de tri (`compagnonTri`, schéma
// `bench.compagnon-tri.v1`) donne la clé de chaque ligne, en groupes contigus,
// et une empreinte nom/prénoms/sexe/date qui relie chaque groupe aux lignes du
// CSV de la même pile. La règle exige alors : en-tête identique, mêmes lignes
// en multiensemble, mêmes groupes (clés et effectifs, dans l'ordre) et mêmes
// lignes dans chaque groupe ; seul l'ordre à l'intérieur d'un groupe est libre.
// Sans compagnon valide des deux côtés, un ordre différent reste un écart.

export const SCHEMA_COMPAGNON_TRI = 'bench.compagnon-tri.v1';

/** `prettyString` de `processStream.ts:751-764` : valeur telle qu'écrite dans le CSV. */
export function chaineExport(valeur) {
  if (valeur === undefined || valeur === null) return '';
  if (typeof valeur === 'object') return Array.isArray(valeur) ? valeur.join(', ') : JSON.stringify(valeur);
  return String(valeur);
}

// Colonnes de l'empreinte dans le CSV de `search.controller.ts` (après retrait
// de score, scores et id : 1 nom, 2 prénoms, 3 sexe, 4 date de naissance au
// format JJ/MM/AAAA, l. 188-189), et chemins correspondants dans une personne.
const EMPREINTE_COLONNES = [1, 2, 3, 4];
const EMPREINTE_CHEMINS = [['name', 'last'], ['name', 'first'], ['sex'], ['birth', 'date']];
const dateExport = (valeur) => valeur.replace(/(\d{4})(\d{2})(\d{2})/, '$3/$2/$1');

/** Empreinte d'une personne rendue en JSON, dans la forme de sa ligne CSV. */
export function empreintePersonne(personne) {
  return EMPREINTE_CHEMINS.map((chemin, index) => {
    const texte = chaineExport(cheminPersonne(personne, chemin));
    return index === 3 ? dateExport(texte) : texte;
  }).join('\t');
}

/** Empreinte d'une ligne CSV déjà découpée en champs. */
export function empreinteLigneCsv(champs) {
  return EMPREINTE_COLONNES.map((colonne) => champs[colonne] ?? '').join('\t');
}

/**
 * Compagnon de tri d'une liste de personnes rendue dans l'ordre du moteur.
 * Les clés sont celles de la règle JSON (`cleExAequo`), regroupées en suites
 * contiguës ; les empreintes suivent l'ordre des personnes.
 */
export function compagnonTriDe(personnes, tri, extra = {}) {
  const runs = [];
  for (const personne of personnes) {
    const cle = JSON.stringify(cleExAequo(personne, tri));
    const dernier = runs[runs.length - 1];
    if (dernier && dernier.cle === cle) dernier.effectif += 1;
    else runs.push({ cle, effectif: 1 });
  }
  return { schema: SCHEMA_COMPAGNON_TRI, tri, ...extra, runs, empreintes: personnes.map(empreintePersonne) };
}

/**
 * Découpe un CSV (RFC 4180 : guillemets doublés, séparateur et fin de ligne
 * permis entre guillemets) en enregistrements `{ brut, champs }`, `brut` sans
 * sa fin de ligne. `cadre` décrit les fins de ligne, qui ne sont pas
 * permutables : elles doivent coïncider des deux côtés. Rend null sur un
 * guillemet non fermé.
 */
export function lireCsv(texte) {
  const enregistrements = [];
  const fins = [];
  let champs = [];
  let champ = '';
  let dansGuillemets = false;
  let debut = 0;
  let index = 0;
  const fermer = (fin, terminateur) => {
    champs.push(champ);
    enregistrements.push({ brut: texte.slice(debut, fin), champs });
    fins.push(terminateur);
    champs = [];
    champ = '';
    debut = fin + terminateur.length;
  };
  while (index < texte.length) {
    const c = texte[index];
    if (dansGuillemets) {
      if (c === '"') {
        if (texte[index + 1] === '"') {
          champ += '"';
          index += 2;
          continue;
        }
        dansGuillemets = false;
        index += 1;
        continue;
      }
      champ += c;
      index += 1;
      continue;
    }
    if (c === '"') {
      dansGuillemets = true;
      index += 1;
    } else if (c === ',') {
      champs.push(champ);
      champ = '';
      index += 1;
    } else if (c === '\r' && texte[index + 1] === '\n') {
      fermer(index, '\r\n');
      index += 2;
    } else if (c === '\n') {
      fermer(index, '\n');
      index += 1;
    } else {
      champ += c;
      index += 1;
    }
  }
  if (dansGuillemets) return null;
  if (debut < texte.length) fermer(texte.length, '');
  const internes = new Set(fins.slice(0, -1));
  return {
    enregistrements,
    cadre: { fins: [...internes].sort(), finale: fins.length ? fins[fins.length - 1] : '' },
  };
}

/** Écart de deux multiensembles de chaînes : ce qui n'est que d'un côté. */
function ecartMultiensemble(a, b) {
  const compte = new Map();
  for (const valeur of a) compte.set(valeur, (compte.get(valeur) || 0) + 1);
  const seulB = [];
  for (const valeur of b) {
    const n = compte.get(valeur) || 0;
    if (n > 0) compte.set(valeur, n - 1);
    else seulB.push(valeur);
  }
  const seulA = [];
  for (const [valeur, n] of compte) for (let k = 0; k < n; k += 1) seulA.push(valeur);
  return { seulA, seulB };
}

/**
 * Groupes d'une pile, validés contre son propre CSV : le compagnon doit être
 * lisible, compter exactement les lignes du CSV, et chaque groupe doit couvrir
 * les mêmes empreintes que les lignes CSV qu'il recouvre (ordre libre dans le
 * groupe). Rend `{ ok, groupes: [{ cle, debut, fin }] }` ou `{ ok:false, raison }`.
 */
function groupesCsv(lignes, compagnon, role) {
  if (!compagnon || typeof compagnon !== 'object') {
    return { ok: false, raison: `${role} : compagnon de tri absent, clés de tri non observables dans le CSV (score et id retirés par search.controller.ts:183-186)` };
  }
  if (compagnon.erreur) return { ok: false, raison: `${role} : compagnon de tri en échec (${compagnon.erreur})` };
  if (compagnon.schema !== SCHEMA_COMPAGNON_TRI || !Array.isArray(compagnon.runs) || !Array.isArray(compagnon.empreintes)) {
    return { ok: false, raison: `${role} : compagnon de tri illisible (schéma ${JSON.stringify(compagnon.schema ?? null)})` };
  }
  const somme = compagnon.runs.reduce((acc, run) => acc + (Number.isInteger(run?.effectif) && run.effectif > 0 ? run.effectif : Number.NaN), 0);
  if (!(somme === lignes.length && compagnon.empreintes.length === lignes.length)) {
    return {
      ok: false,
      raison: `${role} : le compagnon de tri compte ${compagnon.empreintes.length} personne(s) (groupes : ${somme}) pour ${lignes.length} ligne(s) CSV`,
    };
  }
  const groupes = [];
  let debut = 0;
  for (const [index, run] of compagnon.runs.entries()) {
    const fin = debut + run.effectif;
    const attendues = compagnon.empreintes.slice(debut, fin);
    const lues = lignes.slice(debut, fin).map((ligne) => empreinteLigneCsv(ligne.champs));
    const ecart = ecartMultiensemble(attendues, lues);
    if (ecart.seulA.length || ecart.seulB.length) {
      return {
        ok: false,
        raison: `${role} : le groupe ${index} du compagnon (clé ${run.cle}, lignes ${debut + 2} à ${fin + 1}) ne décrit pas les lignes CSV qu'il recouvre`,
        groupe: index,
        empreintes_compagnon_seules: ecart.seulA.slice(0, 3),
        empreintes_csv_seules: ecart.seulB.slice(0, 3),
      };
    }
    groupes.push({ cle: run.cle, debut, fin });
    debut = fin;
  }
  return { ok: true, groupes };
}

/**
 * Compare deux exports CSV de recherche à ex aequo près. Rend null quand la
 * règle ne s'applique pas (CSV illisible, fins de ligne ou en-tête différents :
 * le chemin octet localise mieux), sinon `{ ok, classe, raison, … }` :
 * - `exa.csv.contenu` : lignes différentes en multiensemble ;
 * - `exa.csv.cles` : compagnon de tri absent, illisible ou qui ne décrit pas
 *   son CSV (clés non observables : l'ordre ne peut pas être départagé) ;
 * - `exa.ordre` : tri, groupes, clés ou effectifs différents ;
 * - `exa.contenu` : même découpage, mais pas les mêmes lignes dans un groupe.
 */
export function comparerCsvExAequo(refTexte, candTexte, refCompagnon, candCompagnon) {
  const ref = lireCsv(refTexte);
  const cand = lireCsv(candTexte);
  if (!ref || !cand) return null;
  if (JSON.stringify(ref.cadre) !== JSON.stringify(cand.cadre)) return null;
  if (!ref.enregistrements.length || !cand.enregistrements.length) return null;
  if (ref.enregistrements[0].brut !== cand.enregistrements[0].brut) return null;
  const lignesRef = ref.enregistrements.slice(1);
  const lignesCand = cand.enregistrements.slice(1);

  const ecart = ecartMultiensemble(lignesRef.map((ligne) => ligne.brut), lignesCand.map((ligne) => ligne.brut));
  if (ecart.seulA.length || ecart.seulB.length) {
    return {
      ok: false,
      classe: 'exa.csv.contenu',
      raison: `lignes CSV différentes en multiensemble (${lignesRef.length} contre ${lignesCand.length} ligne(s) ; ${ecart.seulA.length} seulement dans la référence, ${ecart.seulB.length} seulement côté surch)`,
      lignes_reference: lignesRef.length,
      lignes_candidat: lignesCand.length,
      seulement_reference: ecart.seulA.length,
      seulement_candidat: ecart.seulB.length,
      exemples_reference: ecart.seulA.slice(0, 3),
      exemples_candidat: ecart.seulB.slice(0, 3),
    };
  }

  const groupesRef = groupesCsv(lignesRef, refCompagnon, 'référence');
  if (!groupesRef.ok) return { ...groupesRef, classe: 'exa.csv.cles' };
  const groupesCand = groupesCsv(lignesCand, candCompagnon, 'surch');
  if (!groupesCand.ok) return { ...groupesCand, classe: 'exa.csv.cles' };
  if (JSON.stringify(refCompagnon.tri) !== JSON.stringify(candCompagnon.tri)) {
    return { ok: false, classe: 'exa.ordre', raison: `tri différent : ${JSON.stringify(refCompagnon.tri)} contre ${JSON.stringify(candCompagnon.tri)}` };
  }
  const a = groupesRef.groupes;
  const b = groupesCand.groupes;
  const cles = (groupes) => groupes.map((groupe) => `${groupe.cle}×${groupe.fin - groupe.debut}`);
  if (a.length !== b.length) {
    return {
      ok: false,
      classe: 'exa.ordre',
      raison: `${a.length} groupe(s) d’ex aequo contre ${b.length} : la clé de tri ne découpe pas l'export de la même façon`,
      cles_reference: cles(a).slice(0, 20),
      cles_candidat: cles(b).slice(0, 20),
    };
  }
  for (let index = 0; index < a.length; index += 1) {
    const effectifA = a[index].fin - a[index].debut;
    const effectifB = b[index].fin - b[index].debut;
    if (a[index].cle !== b[index].cle || effectifA !== effectifB) {
      return {
        ok: false,
        classe: 'exa.ordre',
        raison: `groupe ${index} (ligne ${a[index].debut + 2}) : clé ${a[index].cle} × ${effectifA} contre ${b[index].cle} × ${effectifB}`,
        groupe: index,
      };
    }
    const dansGroupe = ecartMultiensemble(
      lignesRef.slice(a[index].debut, a[index].fin).map((ligne) => ligne.brut),
      lignesCand.slice(b[index].debut, b[index].fin).map((ligne) => ligne.brut),
    );
    if (dansGroupe.seulA.length || dansGroupe.seulB.length) {
      return {
        ok: false,
        classe: 'exa.contenu',
        raison: `groupe ${index} (clé ${a[index].cle}, lignes ${a[index].debut + 2} à ${a[index].fin + 1}) : ${dansGroupe.seulA.length} ligne(s) de la référence rangée(s) dans un autre groupe côté surch`,
        groupe: index,
        exemples_reference: dansGroupe.seulA.slice(0, 3),
        exemples_candidat: dansGroupe.seulB.slice(0, 3),
      };
    }
  }
  return {
    ok: true,
    csv: true,
    ordre_different: refTexte !== candTexte,
    groupes: a.length,
    exaquo: lignesRef.length - a.length,
    lignes: lignesRef.length,
    tri: refCompagnon.tri,
  };
}

// Masques obligatoires sur une réponse 200 de type JSON (revue point 6) : une
// valeur masquée absente des deux côtés n'est pas un accord, c'est une réponse
// qui n'a pas la forme attendue. `response.scrollId` n'est exigé que si le cas
// déclare `scroll: true` (le backend ne rend un curseur que sur demande).
export const MASQUES_EXIGES = {
  search: ['response.delay'],
  id: ['response.delay'],
  agg: ['response.delay'],
  'bulk-submit': ['id'],
};

// Routes dont le corps est du JSON : un corps illisible des deux côtés y est un
// échec, même identique (revue point 6, `truncated` exclu).
const ROUTES_JSON = new Set(['search', 'id', 'agg', 'compare', 'version', 'bulk-submit', 'bulk-download']);

const JOB_HEADER_PATH = 'job';

const JOB_HEADER_FIELDS = ['rows', 'columns'];

const JOB_FAILURE_MARKERS = [
  'Job succeeded but results expired',
  'job doesn\'t exists',
  'was cancelled',
  'Empty results',
  'no files attached',
  'no job id',
];

const isWhitespace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/**
 * Scanne un texte JSON et indexe le chemin de chaque valeur, avec ses bornes.
 * Renvoie null si le texte n'est pas un document JSON complet.
 * Les chemins suivent la forme `$.response.persons[0].scores.name`.
 */
export function scanJson(text) {
  let i = 0;
  const spans = new Map();

  function readString() {
    const start = i;
    i += 1;
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') {
        i += 1;
        return text.slice(start, i);
      }
      i += 1;
    }
    throw new Error('chaîne JSON non terminée');
  }

  function skipWhitespace() {
    while (i < text.length && isWhitespace(text[i])) i += 1;
  }

  function readLiteral(literal, type) {
    if (!text.startsWith(literal, i)) throw new Error(`littéral ${literal} attendu`);
    i += literal.length;
    return type;
  }

  function readNumber() {
    const start = i;
    if (text[i] === '-') i += 1;
    while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    if (text[i] === '.') {
      i += 1;
      while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i += 1;
      if (text[i] === '+' || text[i] === '-') i += 1;
      while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (i === start) throw new Error('nombre JSON attendu');
    return 'number';
  }

  function readValue(path) {
    skipWhitespace();
    const start = i;
    const c = text[i];
    let type;
    if (c === '{') {
      i += 1;
      skipWhitespace();
      if (text[i] === '}') {
        i += 1;
        type = 'object';
      } else {
        for (;;) {
          skipWhitespace();
          if (text[i] !== '"') throw new Error('clé JSON attendue');
          const rawKey = readString();
          const key = JSON.parse(rawKey);
          skipWhitespace();
          if (text[i] !== ':') throw new Error('« : » attendu');
          i += 1;
          readValue(`${path}.${key}`);
          skipWhitespace();
          if (text[i] === ',') {
            i += 1;
            continue;
          }
          if (text[i] === '}') {
            i += 1;
            break;
          }
          throw new Error('objet JSON mal formé');
        }
        type = 'object';
      }
    } else if (c === '[') {
      i += 1;
      skipWhitespace();
      if (text[i] === ']') {
        i += 1;
        type = 'array';
      } else {
        let index = 0;
        for (;;) {
          readValue(`${path}[${index}]`);
          index += 1;
          skipWhitespace();
          if (text[i] === ',') {
            i += 1;
            continue;
          }
          if (text[i] === ']') {
            i += 1;
            break;
          }
          throw new Error('tableau JSON mal formé');
        }
        type = 'array';
      }
    } else if (c === '"') {
      readString();
      type = 'string';
    } else if (c === 't') {
      type = readLiteral('true', 'boolean');
    } else if (c === 'f') {
      type = readLiteral('false', 'boolean');
    } else if (c === 'n') {
      type = readLiteral('null', 'null');
    } else {
      type = readNumber();
    }
    spans.set(path, { start, end: i, type });
    return type;
  }

  try {
    readValue('$');
    skipWhitespace();
    if (i !== text.length) return null;
  } catch {
    return null;
  }
  return spans;
}

/** Chemin JSON le plus profond qui contient l'index de caractère donné. */
export function deepestPathAt(spans, index) {
  if (!spans) return undefined;
  let best;
  for (const [path, span] of spans) {
    const conteneur = span.type === 'object' || span.type === 'array';
    // Une divergence peut tomber juste après une valeur scalaire (nombre allongé
    // côté candidat) : le chemin de cette valeur reste le plus parlant.
    const contient = span.start <= index && (conteneur ? index < span.end : index <= span.end);
    if (!contient) continue;
    if (!best || span.start > best.span.start) {
      best = { path, span };
    } else if (span.start === best.span.start && span.end < best.span.end) {
      best = { path, span };
    } else if (span.start === best.span.start && span.end === best.span.end && path > best.path) {
      best = { path, span };
    }
  }
  return best && best.path;
}

function toBuffer(bodyCase) {
  if (!bodyCase) return null;
  if (typeof bodyCase.bodyBase64 === 'string') return Buffer.from(bodyCase.bodyBase64, 'base64');
  if (typeof bodyCase.body === 'string') return Buffer.from(bodyCase.body, 'utf8');
  return null;
}

function byteOffset(text, charIndex) {
  return Buffer.byteLength(text.slice(0, charIndex), 'utf8');
}

function firstBufferDifference(a, b, limit = Math.min(a.length, b.length)) {
  for (let k = 0; k < limit; k += 1) {
    if (a[k] !== b[k]) return k;
  }
  return a.length === b.length ? -1 : limit;
}

function lineNumberAt(buffer, offset) {
  let line = 1;
  for (let k = 0; k < offset && k < buffer.length; k += 1) {
    if (buffer[k] === 0x0a) line += 1;
  }
  return line;
}

function excerpt(buffer, offset, width = 40) {
  const start = Math.max(0, offset - width);
  const end = Math.min(buffer.length, offset + width);
  return buffer.slice(start, end).toString('utf8').replace(/[\r\n]+/g, '\\n');
}

/** Type de route d'un cas : pilote l'ensemble des valeurs masquées. */
export function routeKind(caseItem) {
  if (caseItem.kind) return caseItem.kind;
  const path = String(caseItem.path || '').split('?')[0];
  if (/\/search\/csv$/.test(path)) return 'bulk-submit';
  if (/\/search\/(csv|json)\/[^/]+$/.test(path)) return 'bulk-download';
  if (/\/agg$/.test(path)) return 'agg';
  if (/\/compare$/.test(path)) return 'compare';
  if (/\/version$/.test(path)) return 'version';
  if (/\/auth$/.test(path)) return 'auth';
  if (/\/id\/[^/]+$/.test(path)) return 'id';
  if (/\/search$/.test(path)) return 'search';
  return 'other';
}

/**
 * Masque les valeurs opaques propres à chaque pile dans un chemin de requête :
 * curseur de scroll et identifiant de job téléchargé.
 */
export function maskPathTokens(path) {
  return String(path || '')
    .replace(/([?&]scrollId=)[^&]*/g, '$1<masqué>')
    .replace(/\/search\/(csv|json)\/[^/?#]+/g, '/search/$1/<masqué>');
}

function normalizeHeaders(headers) {
  const out = new Map();
  for (const [name, value] of Object.entries(headers || {})) {
    const key = name.toLowerCase();
    if (TRANSPORT_HEADERS.includes(key)) continue;
    out.set(key, Array.isArray(value) ? value.join(', ') : String(value));
  }
  return out;
}

function isEmptyBody(buffer) {
  if (!buffer || buffer.length === 0) return true;
  const parsed = parseJsonBody(buffer);
  if (!parsed) return false;
  const response = parsed.response;
  if (response && typeof response === 'object') {
    if (Array.isArray(response.persons)) return response.persons.length === 0;
    if (Array.isArray(response.aggregations)) return response.aggregations.length === 0;
  }
  return false;
}

function isEmptyResultShape(parsed) {
  const response = parsed && parsed.response;
  if (!response || typeof response !== 'object') return false;
  return (
    response.total === 0 &&
    response.maxScoreES === 0 &&
    Array.isArray(response.persons) &&
    response.persons.length === 0 &&
    (response.delay === 0 || response.delay === undefined)
  );
}

function bodyText(buffer) {
  if (!buffer) return null;
  const text = buffer.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buffer) ? text : null;
}

function parseJsonBody(buffer) {
  const text = bodyText(buffer);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Délai client du rejeu (`replay.mjs`, `http`) quand le cas n'en porte pas. */
export const DELAI_CLIENT_DEFAUT_MS = 120000;

/**
 * analysis-d (F-c) : la capture est-elle un délai client dépassé ? Statut 0,
 * flux coupé, durée ≥ délai du cas (`timeoutMs` explicite quand il est posé,
 * sinon le délai par défaut du rejeu), et aucune autre erreur de transport
 * dans la note (`fetch failed`, connexion coupée : un plantage, pas une
 * latence). Rend le délai appliqué (ms), ou `null`.
 */
export function delaiClientDepasse(capture) {
  if (!capture || capture.status !== 0 || capture.truncated !== true) return null;
  const delai = Number.isFinite(capture.timeoutMs) && capture.timeoutMs > 0 ? capture.timeoutMs : DELAI_CLIENT_DEFAUT_MS;
  if (!Number.isFinite(capture.ms) || capture.ms < delai) return null;
  if (capture.note !== undefined && !/délai dépassé/.test(String(capture.note))) return null;
  return delai;
}

/** Compare deux captures cas par cas et renvoie le rapport de recette. */
export function compareCaptures(reference, candidat, options = {}) {
  const refCases = Array.isArray(reference) ? reference : reference.cases || [];
  const candCases = Array.isArray(candidat) ? candidat : candidat.cases || [];
  const maxFailures = options.maxFailures ?? Infinity;
  const cases = [];
  const failures = [];

  const push = (entry) => {
    cases.push(entry);
    if (!entry.ok && failures.length < maxFailures) failures.push(entry);
  };

  const count = Math.max(refCases.length, candCases.length);
  for (let index = 0; index < count; index += 1) {
    const refCase = refCases[index];
    const candCase = candCases[index];
    if (!refCase || !candCase) {
      const known = refCase || candCase;
      push({
        id: known.id || `#${index}`,
        ok: false,
        category: 'case.absent',
        message: refCase
          ? 'cas présent dans la référence et absent de la pile surch'
          : 'cas présent dans la pile surch et absent de la référence',
      });
      continue;
    }
    if (refCase.id !== candCase.id) {
      push({
        id: `${refCase.id} / ${candCase.id}`,
        ok: false,
        category: 'case.ordre',
        message: `les captures ne sont pas alignées à l'index ${index}`,
      });
      continue;
    }
    push(compareCase(refCase, candCase));
  }

  return {
    ok: failures.length === 0,
    reference: reference && reference.stack ? reference.stack : 'ref',
    candidat: candidat && candidat.stack ? candidat.stack : 'cand',
    capturedAt: {
      reference: reference && reference.capturedAt,
      candidat: candidat && candidat.capturedAt,
    },
    compare: {
      transportHeadersExclus: TRANSPORT_HEADERS,
      cheminsMasques: MASKED_PATHS,
      enTeteJobCompare: JOB_HEADER_FIELDS,
      mode: 'octet par octet hors valeurs masquées, ordre des ex aequo non contractuel (owner 05/12)',
      exceptionExAequo: EXCEPTION_EXAEQUO,
    },
    summary: {
      cas: count,
      identiques: cases.filter((entry) => entry.ok && !entry.exclu && !entry.echecAttendu).length,
      exclu: cases.filter((entry) => entry.ok && entry.exclu).length,
      echecsAttendus: cases.filter((entry) => Boolean(entry.echecAttendu)).length,
      exceptions: cases.reduce((acc, entry) => acc + (entry.exceptions ? entry.exceptions.length : 0), 0),
      exaquo: cases.filter((entry) => entry.exaquo).length,
      ecarts: cases.filter((entry) => !entry.ok).length,
      parCategorie: cases.reduce((acc, entry) => {
        if (entry.ok) return acc;
        acc[entry.category] = (acc[entry.category] || 0) + 1;
        return acc;
      }, {}),
    },
    cases,
    failures,
  };
}

/**
 * Compare un cas isolé et applique la déclaration d'échec attendu.
 *
 * Un cas déclaré `echecAttendu` (défaut d'une des deux piles, prouvé par le code
 * et hors périmètre du banc) doit **échouer** : son échec est compté à part, ne
 * bloque pas le verdict, et sa divergence est recopiée dans le rapport.
 *
 * L'échec n'est toléré que s'il est interne à la pile (`coherence.*`) ou si les
 * deux piles rendent exactement les mêmes octets (`corps.json` d'un document
 * illisible des deux côtés) : un écart ES/surch sur un cas marqué reste un écart
 * bloquant, sinon la déclaration masquerait une divergence réelle. Et si le cas
 * se met à passer, il devient un écart bloquant (`attendu.echec`) : une
 * correction du défaut oblige à réviser la déclaration.
 */
export function compareCase(refCase, candCase) {
  const entree = comparerCas(refCase, candCase);
  const declaration = refCase.echecAttendu ?? candCase.echecAttendu;
  if (declaration === undefined) return entree;
  const declare = typeof declaration === 'string' ? declaration : JSON.stringify(declaration);
  if (entree.ok) {
    return {
      id: entree.id,
      kind: entree.kind,
      ok: false,
      category: 'attendu.echec',
      message: `cas déclaré en échec attendu (« ${declare} ») et pourtant conforme des deux côtés : la déclaration doit être révisée`,
      echecAttendu: declare,
    };
  }
  const refBuffer = toBuffer(refCase);
  const candBuffer = toBuffer(candCase);
  const memesOctets =
    refCase.status === candCase.status && Boolean(refBuffer && candBuffer) && refBuffer.equals(candBuffer);
  const defautInterne = entree.category.startsWith('coherence.') || (entree.category === 'corps.json' && memesOctets);
  if (!defautInterne) {
    return {
      ...entree,
      message: `écart réel sur un cas déclaré en échec attendu (« ${declare} ») : le défaut attendu n'est pas celui observé — ${entree.message}`,
      echecAttendu: declare,
    };
  }
  return {
    ...entree,
    ok: true,
    echecAttendu: {
      declaration: declare,
      divergence: { category: entree.category, message: entree.message },
    },
  };
}

/** Compare un cas isolé et localise le premier écart (chemin ou octet). */
function comparerCas(refCase, candCase) {
  const id = refCase.id;
  const kind = routeKind(refCase);
  const fail = (category, message, extra = {}) => ({ id, kind, ok: false, category, message, ...extra });

  // Cas hors contrat (jeton, états de polling) : exclus des deux côtés ou pas
  // du tout. Un cas exclu d'un seul côté est un écart de couverture.
  if (refCase.exclu || candCase.exclu) {
    if (refCase.exclu && candCase.exclu) {
      return { id, kind, ok: true, exclu: true, motive: refCase.excluRaison || candCase.excluRaison || 'hors contrat' };
    }
    return fail(
      'case.exclusion',
      refCase.exclu ? 'cas exclu côté référence et capturé côté surch' : 'cas capturé côté référence et exclu côté surch',
    );
  }

  if (refCase.method !== candCase.method) {
    return fail('requete.methode', `${refCase.method} contre ${candCase.method}`);
  }
  if (maskPathTokens(refCase.path) !== maskPathTokens(candCase.path)) {
    return fail('requete.chemin', `${refCase.path} contre ${candCase.path}`, {
      path: maskPathTokens(refCase.path),
      pathCandidat: maskPathTokens(candCase.path),
    });
  }
  if (refCase.truncated || candCase.truncated) {
    // analysis-d (F-c) : la référence a répondu, la pile surch a atteint le délai
    // client (statut 0, durée ≥ délai). Ce n'est pas un écart de contenu : aucun
    // octet n'a été comparé. Catégorie distincte `latence`, toujours un écart
    // (jamais un accord). Une référence coupée garde la règle d'avant.
    const delai = refCase.truncated ? null : delaiClientDepasse(candCase);
    if (delai !== null) {
      const explicite = Number.isFinite(candCase.timeoutMs) && candCase.timeoutMs > 0;
      return fail(
        'latence',
        `délai client dépassé côté surch : ${candCase.ms} ms ≥ ${delai} ms (${explicite ? 'délai du cas' : 'délai par défaut du rejeu'}) ; ` +
          `référence ${refCase.status} en ${Number.isFinite(refCase.ms) ? `${refCase.ms} ms` : 'durée non relevée'} — contenu non comparé`,
        { latence: { ms: candCase.ms, timeout_ms: delai, delai_explicite: explicite, reference_status: refCase.status, reference_ms: Number.isFinite(refCase.ms) ? refCase.ms : null } },
      );
    }
    return fail('flux.tronque', refCase.truncated ? 'flux de référence tronqué' : 'flux surch tronqué');
  }
  // Job encore `wait` ou `active` à l'échéance (revue exec-fix2 §1.3) : le
  // téléchargement rend `{status:'wait'|'active', id, …}`, lisible et 200. Sans
  // cette barrière, un job jamais terminé passait pour un accord.
  if (refCase.inacheve || candCase.inacheve) {
    const cotes = [refCase.inacheve ? 'référence' : null, candCase.inacheve ? 'surch' : null].filter(Boolean);
    return fail('job.inacheve', `job non terminé à l'échéance (${cotes.join(' et ')}) : aucun résultat comparable`);
  }
  if (refCase.status !== candCase.status) {
    return fail('statut', `${refCase.status} contre ${candCase.status}`);
  }

  const statutDivergence = verifierStatut(refCase, candCase, kind, fail);
  if (statutDivergence) return statutDivergence;

  const entetes = compareHeaders(refCase, candCase);
  if (entetes.divergence) return { id, kind, ok: false, ...entetes.divergence };

  const corps = compareBodies(refCase, candCase, kind);
  if (corps.divergence) return { id, kind, ok: false, ...corps.divergence };

  // L'exception owner n'absout qu'un écart d'estimation borné : elle est
  // vérifiée sur les valeurs, en-tête et corps (revue finale §3-B).
  const exceptionDivergence = verifierExceptionOwner(refCase, candCase);
  if (exceptionDivergence) return { id, kind, ok: false, ...exceptionDivergence };

  const invariantDivergence = verifierInvariants(refCase, candCase);
  if (invariantDivergence) return { id, kind, ok: false, ...invariantDivergence };

  const refBody = toBuffer(refCase);
  const candBody = toBuffer(candCase);
  if (refCase.control === 'positive') {
    if (isEmptyBody(refBody) && isEmptyBody(candBody)) {
      return fail('temoin.vide', 'témoin positif vide des deux côtés');
    }
  }

  const exceptions = [...entetes.exceptions, ...corps.exceptions];
  const masques = masquesReportes(refCase, candCase, kind);
  return {
    id,
    kind,
    ok: true,
    ...(corps.tolerance && corps.tolerance.ordre_different ? { exaquo: true, tolerance: corps.tolerance } : {}),
    ...(masques.length ? { masques } : {}),
    ...(exceptions.length ? { exceptions } : {}),
  };
}

/**
 * Équivalence à ex aequo près (décision owner 05/12, revue R1).
 *
 * Rend `null` quand elle ne s'applique pas — pas de `response.persons` des deux
 * côtés, tris déclarés différents, masque incohérent, reste du corps différent
 * ou contenu d'une personne différent — pour laisser les chemins de divergence
 * existants localiser l'écart octet par octet. Elle ne tranche donc que ce que
 * les octets ne peuvent pas trancher : l'ORDRE interne d'un groupe d'ex aequo.
 */
function toleranceExAequo(refBody, candBody, refParsed, candParsed, maskPaths, contexte = {}) {
  const refPersonnes = refParsed?.response?.persons;
  const candPersonnes = candParsed?.response?.persons;
  if (!Array.isArray(refPersonnes) || !Array.isArray(candPersonnes)) return null;
  const tri = triDesPersonnes(refParsed.request);
  if (JSON.stringify(tri) !== JSON.stringify(triDesPersonnes(candParsed.request))) return null;
  const refText = refBody.toString('utf8');
  const candText = candBody.toString('utf8');
  const refSpans = scanJson(refText);
  const candSpans = scanJson(candText);
  if (!refSpans || !candSpans) return null;
  if (!refSpans.get('$.response.persons') || !candSpans.get('$.response.persons')) return null;
  // L'équivalence ne dispense pas des masques : un masque absent ou de mauvais
  // type reste une divergence (revue point 6), traitée par le chemin masqué.
  if (verifierPresenceMasques(refText, candText, maskPaths)) return null;
  // Tout ce qui n'est ni une valeur masquée ni la liste de personnes doit être
  // identique octet par octet : les totaux, les agrégations et l'ordre des clés
  // restent le contrat.
  const chemins = [...maskPaths, 'response.persons'];
  const segmentsRef = maskedSegments(refText, refSpans, chemins);
  const segmentsCand = maskedSegments(candText, candSpans, chemins);
  if (segmentsRef.length !== segmentsCand.length) return null;
  for (let index = 0; index < segmentsRef.length; index += 1) {
    const [refStart, refEnd] = segmentsRef[index];
    const [candStart, candEnd] = segmentsCand[index];
    const refSlice = Buffer.from(refText.slice(refStart, refEnd), 'utf8');
    const candSlice = Buffer.from(candText.slice(candStart, candEnd), 'utf8');
    if (!refSlice.equals(candSlice)) return null;
  }
  // Les octets hors `persons` sont identiques : la pagination lue côté
  // référence est celle des deux côtés.
  const pagination = paginationDe(refParsed, { continuation: contexte.continuation === true });
  const comparaison = comparerExAequo(refPersonnes, candPersonnes, tri, pagination);
  if (comparaison.ok) return { divergence: null, exceptions: [], tolerance: comparaison };
  // Seul un écart de DÉCOUPAGE en groupes est imputable à l'ordre ; un contenu
  // différent est localisé par le chemin octet, plus précis que « persons ».
  if (comparaison.classe !== 'exa.ordre') return null;
  return {
    divergence: {
      category: 'exa.ordre',
      message: `ordre non équivalent : ${comparaison.raison}`,
      chemin: '$.response.persons',
      tri,
      details: comparaison,
    },
    exceptions: [],
  };
}

/**
 * Présence et type des chemins masqués (revue point 6) : une valeur masquée
 * absente des deux côtés n'est pas un accord, et un type différent n'est pas une
 * valeur propre à chaque pile. Rend la divergence, ou `null` si tout est conforme.
 */
function verifierPresenceMasques(refText, candText, maskPaths) {
  const refSpans = scanJson(refText);
  const candSpans = scanJson(candText);
  if (!refSpans || !candSpans) return null;
  for (const path of maskPaths) {
    const a = refSpans.get(jsonPath(path));
    const b = candSpans.get(jsonPath(path));
    if (!a && !b) continue;
    if (!a || !b) {
      return {
        category: 'masque.presence',
        message: `chemin ${path} présent d'un seul côté`,
        chemin: `$.${path}`,
        cheminCandidat: `$.${path}`,
      };
    }
    if (a.type !== b.type) {
      return {
        category: 'masque.type',
        message: `chemin ${path} de type ${a.type} contre ${b.type}`,
        chemin: `$.${path}`,
        typeReference: a.type,
        typeCandidat: b.type,
      };
    }
  }
  return null;
}

/**
 * Statut attendu par cas (revue point 6) : deux 401/402/429 identiques ne sont
 * pas un accord de sortie. Sans `statutAttendu`, seul un 2xx passe — sauf cas
 * d'erreur assumé (`erreurAttendue`), où le corps reste comparé.
 */
function verifierStatut(refCase, candCase, kind, fail) {
  const attendu = refCase.statutAttendu !== undefined ? refCase.statutAttendu : candCase.statutAttendu;
  if (attendu !== undefined) {
    if (refCase.status !== attendu || candCase.status !== attendu) {
      return fail('statut.attendu', `statut attendu ${attendu}, obtenu ${refCase.status}/${candCase.status}`, {
        statutAttendu: attendu,
        statutReference: refCase.status,
        statutCandidat: candCase.status,
      });
    }
    return null;
  }
  if (refCase.status >= 200 && refCase.status < 300) return null;
  if (refCase.erreurAttendue && candCase.erreurAttendue) return null;
  return fail('statut.attendu', `statut ${refCase.status} sans attendu déclaré (erreur identique, pas un accord de sortie)`, {
    statutReference: refCase.status,
    statutCandidat: candCase.status,
  });
}

/** Réponses JSON : forme exigée et masques obligatoires présents. */
function estJson(caseItem, kind) {
  const headers = normalizeHeaders(caseItem.headers);
  const contentType = headers.get('content-type') || '';
  if (contentType) return contentType.includes('json');
  return ROUTES_JSON.has(kind);
}

/**
 * Cohérences internes (revue point 6) : un export CSV dont le nombre de lignes
 * contredit son en-tête `total-results` est incohérent de son propre côté, avant
 * toute comparaison entre piles. Déclaré par le cas (`invariants.csvLignes`).
 *
 * `invariants.jsonLignes: 'job-rows'` fait de même pour l'export JSON d'un flux
 * bulk (revue exec-fix2 §1.3, où aucune barrière ne couvrait `bulk_*_json`) :
 * le fichier `.out.enc` contient un enregistrement de métadonnées puis un
 * enregistrement par ligne d'entrée (`processStream.ts:399-412`, `pushRecords`),
 * donc le tableau rendu compte `Job.rows` entrées. Une sortie tronquée mais
 * valide (seul le premier lot rendu) échoue ainsi au lieu de passer. Un corps
 * vide ou illisible échoue aussi : le contrôle de forme JSON de `compareBodies`
 * ne le voit pas quand les deux corps sont vides (revue finale §3-A).
 */
function verifierInvariants(refCase, candCase) {
  const invariants = refCase.invariants || candCase.invariants || {};
  if (invariants.csvLignes === 'total-results' || invariants.csvLignes === 'job-rows') {
    for (const [role, caseItem] of [
      ['référence', refCase],
      ['surch', candCase],
    ]) {
      const buffer = toBuffer(caseItem);
      if (!buffer) continue;
      const texte = buffer.toString('utf8');
      const lignes = texte.split(/\r?\n/).filter((ligne) => ligne.length > 0);
      const donnees = Math.max(0, lignes.length - 1);
      // Les exports de recherche annoncent leur total dans `total-results`
      // (search.controller.ts:176) ; les flux bulk n'ont que l'en-tête `Job`,
      // dont `rows` compte la ligne d'en-tête du CSV (49 identités -> rows 50).
      let total;
      if (invariants.csvLignes === 'total-results') {
        total = Number(normalizeHeaders(caseItem.headers).get('total-results'));
      } else {
        const enTeteJob = normalizeHeaders(caseItem.headers).get('job');
        let job = null;
        try {
          job = enTeteJob ? JSON.parse(enTeteJob) : null;
        } catch {
          job = null;
        }
        total = job && Number.isFinite(Number(job.rows)) ? Number(job.rows) - 1 : Number.NaN;
      }
      if (!Number.isFinite(total)) {
        return {
          category: 'coherence.csvLignes',
          message: `${role} : export CSV sans total exploitable (${invariants.csvLignes})`,
        };
      }
      if (donnees !== total) {
        return {
          category: 'coherence.csvLignes',
          message: `${role} : ${donnees} ligne(s) de données pour ${invariants.csvLignes}=${total}`,
          lignesCsv: donnees,
          totalResults: total,
        };
      }
    }
  }
  if (invariants.jsonLignes === 'job-rows') {
    for (const [role, caseItem] of [
      ['référence', refCase],
      ['surch', candCase],
    ]) {
      const buffer = toBuffer(caseItem);
      const parsed = parseJsonBody(buffer || Buffer.alloc(0));
      // Un corps vide des deux côtés saute le contrôle de forme JSON de
      // `compareBodies`, qui n'exige un document lisible que si au moins un des
      // deux corps est non vide. Ici l'invariant est déclaré : un export absent
      // ou illisible échoue au lieu de passer (revue finale §3-A). Sur un corps
      // non vide et illisible, `corps.json` a déjà tranché en amont, ce chemin
      // ne rend donc pas de doublon.
      if (!parsed) {
        const vide = !buffer || buffer.length === 0 || buffer.toString('utf8').trim().length === 0;
        return {
          category: 'coherence.jsonLignes',
          message: `${role} : export JSON bulk ${vide ? 'vide' : 'illisible'} alors que job-rows est déclaré`,
        };
      }
      if (!Array.isArray(parsed)) {
        return {
          category: 'coherence.jsonLignes',
          message: `${role} : export JSON bulk qui n'est pas un tableau`,
        };
      }
      const enTeteJob = normalizeHeaders(caseItem.headers).get('job');
      let job = null;
      try {
        job = enTeteJob ? JSON.parse(enTeteJob) : null;
      } catch {
        job = null;
      }
      const rows = job && Number.isFinite(Number(job.rows)) ? Number(job.rows) : Number.NaN;
      if (!Number.isFinite(rows)) {
        return {
          category: 'coherence.jsonLignes',
          message: `${role} : export JSON bulk sans total exploitable (job-rows)`,
        };
      }
      if (parsed.length !== rows) {
        return {
          category: 'coherence.jsonLignes',
          message: `${role} : ${parsed.length} entrée(s) JSON pour job-rows=${rows}`,
          entreesJson: parsed.length,
          totalResults: rows,
        };
      }
    }
  }
  return null;
}

/** Valeurs des masques connus, recopiées dans le rapport au lieu d'être tues. */
function masquesReportes(refCase, candCase, kind) {
  if (!RAPPORT_MASQUES.length) return [];
  const refParsed = parseJsonBody(toBuffer(refCase) || Buffer.alloc(0));
  const candParsed = parseJsonBody(toBuffer(candCase) || Buffer.alloc(0));
  const sortie = [];
  for (const chemin of RAPPORT_MASQUES) {
    const valeur = (parsed) => {
      if (!parsed || typeof parsed !== 'object') return undefined;
      return parsed[chemin];
    };
    const a = valeur(refParsed);
    const b = valeur(candParsed);
    if (a === undefined && b === undefined) continue;
    sortie.push({ kind, chemin: `$.${chemin}`, reference: a ?? null, candidat: b ?? null, identique: a === b });
  }
  return sortie;
}

/**
 * Compare les en-têtes métier. Les noms listés dans `EXCEPTION_OWNER.entetes`
 * gardent l'exigence de présence des deux côtés, mais leur valeur peut différer :
 * l'écart est recopié dans `exceptions` au lieu d'être tu.
 * Rend `{ divergence, exceptions }`.
 */
function compareHeaders(refCase, candCase) {
  const refHeaders = normalizeHeaders(refCase.headers);
  const candHeaders = normalizeHeaders(candCase.headers);
  const exceptes = new Set(EXCEPTION_OWNER.entetes);
  const exceptions = [];
  const names = new Set([...refHeaders.keys(), ...candHeaders.keys()]);
  for (const name of [...names].sort()) {
    if (name === JOB_HEADER_PATH) continue;
    const refValue = refHeaders.get(name);
    const candValue = candHeaders.get(name);
    if (exceptes.has(name)) {
      if (refValue === undefined || candValue === undefined) {
        return {
          divergence: {
            category: 'entete.presence',
            message: `en-tête ${name} ${refValue === undefined ? 'absent de la référence' : 'absent de la pile surch'} (champ d'exception : la présence reste exigée)`,
            entete: name,
          },
          exceptions: [],
        };
      }
      if (refValue !== candValue) {
        exceptions.push({
          decision: EXCEPTION_OWNER.decision,
          motif: EXCEPTION_OWNER.motif,
          champ: name,
          reference: refValue,
          candidat: candValue,
        });
      }
      continue;
    }
    if (refValue === candValue) continue;
    if (refValue === undefined || candValue === undefined) {
      return {
        divergence: {
          category: 'entete.presence',
          message: `en-tête ${name} ${refValue === undefined ? 'absent de la référence' : 'absent de la pile surch'}`,
          entete: name,
        },
        exceptions: [],
      };
    }
    return {
      divergence: {
        category: 'entete.valeur',
        message: `en-tête ${name}`,
        entete: name,
        valeurReference: refValue,
        valeurCandidat: candValue,
      },
      exceptions: [],
    };
  }

  const refJob = refHeaders.get(JOB_HEADER_PATH);
  const candJob = candHeaders.get(JOB_HEADER_PATH);
  if (refJob !== undefined || candJob !== undefined) {
    const presence = (message) => ({
      divergence: { category: 'entete.presence', message, entete: JOB_HEADER_PATH },
      exceptions: [],
    });
    if (refJob === undefined || candJob === undefined) {
      return presence(`en-tête Job ${refJob === undefined ? 'absent de la référence' : 'absent de la pile surch'}`);
    }
    const parsedRef = parseJobHeader(refJob);
    const parsedCand = parseJobHeader(candJob);
    if (!parsedRef || !parsedCand) {
      return {
        divergence: { category: 'entete.job', message: 'en-tête Job non analysable en JSON', entete: JOB_HEADER_PATH },
        exceptions: [],
      };
    }
    for (const field of JOB_HEADER_FIELDS) {
      const a = parsedRef[field];
      const b = parsedCand[field];
      if (a === b) continue;
      return {
        divergence: {
          category: 'entete.job',
          message: `en-tête Job, champ ${field} : ${String(a)} contre ${String(b)}`,
          entete: JOB_HEADER_PATH,
          champ: field,
        },
        exceptions: [],
      };
    }
  }
  return { divergence: null, exceptions };
}

function parseJobHeader(value) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compare les corps. Les chemins d'exception owner sont masqués comme les
 * valeurs propres à chaque pile, mais leurs valeurs sont recopiées dans
 * `exceptions` : présence et type restent exigés des deux côtés.
 * Rend `{ divergence, exceptions }`.
 */
function compareBodies(refCase, candCase, kind) {
  const refBody = toBuffer(refCase) || Buffer.alloc(0);
  const candBody = toBuffer(candCase) || Buffer.alloc(0);
  const sansEcart = { divergence: null, exceptions: [] };

  // Un job inexploitable est vérifié avant l'égalité octet : deux messages
  // d'échec identiques ne sont pas une sortie comparable (revue point 6).
  const job = detecterJobInexploitable(refCase, candCase, kind);
  if (job) return { divergence: job, exceptions: [] };

  // Forme de la réponse JSON : illisible des deux côtés n'est pas un accord, et
  // les masques obligatoires doivent être présents (revue point 6).
  if (estJson(refCase, kind) && (refBody.length > 0 || candBody.length > 0)) {
    const refParsed = parseJsonBody(refBody);
    const candParsed = parseJsonBody(candBody);
    if (!refParsed || !candParsed) {
      return {
        divergence: {
          category: 'corps.json',
          message: !refParsed
            ? 'corps de référence illisible sur une route JSON (flux non tronqué)'
            : 'corps de la pile surch illisible sur une route JSON (flux non tronqué)',
          chemin: !refParsed ? 'corps.reference' : 'corps.candidat',
        },
        exceptions: [],
      };
    }
    if (refCase.status === 200) {
      const exigences = [...(MASQUES_EXIGES[kind] || [])];
      if ((refCase.scroll || candCase.scroll) && (kind === 'search' || kind === 'id')) {
        exigences.push('response.scrollId');
      }
      if (exigences.length) {
        const refSpans = scanJson(refBody.toString('utf8'));
        const candSpans = scanJson(candBody.toString('utf8'));
        for (const chemin of exigences) {
          const a = refSpans && refSpans.get(jsonPath(chemin));
          const b = candSpans && candSpans.get(jsonPath(chemin));
          if (!a || !b) {
            return {
              divergence: {
                category: 'masque.absent',
                message: `valeur masquée ${chemin} exigée sur un 200 et ${!a && !b ? 'absente des deux côtés' : a ? 'absente côté surch' : 'absente côté référence'}`,
                chemin: jsonPath(chemin),
                presentReference: Boolean(a),
                presentCandidat: Boolean(b),
              },
              exceptions: [],
            };
          }
        }
      }
    }
  }

  if (refBody.equals(candBody)) return sansEcart;

  // Export CSV d'une recherche : règle ex aequo sur les lignes (exec-rehearsal
  // §7). Les exports bulk et `/agg` gardent l'égalité octet.
  if (kind === 'search' && estCsv(refCase) && estCsv(candCase)) {
    const csv = toleranceCsvExAequo(refCase, candCase, refBody, candBody);
    if (csv) return csv;
  }

  const refParsed = parseJsonBody(refBody);
  const candParsed = parseJsonBody(candBody);

  const classified = classifyBodyState(refCase, candCase, refParsed, candParsed);
  if (classified) return { divergence: classified, exceptions: [] };

  if (refParsed && candParsed) {
    // Le chemin d'exception n'existe que sur `/agg` (`response.cardinality.*`) :
    // ailleurs, le masquage reste celui de la route.
    const maskPaths = [...(MASKED_PATHS[kind] || []), ...(kind === 'agg' ? EXCEPTION_OWNER.chemins : [])];
    // Équivalence à ex aequo près : essayée d'abord, avec les mêmes masques, pour
    // qu'un délai différent ET un ordre d'ex aequo différent restent un accord.
    // Une page de scroll suivante (`scrollId=` dans le chemin) commence après
    // d'autres résultats : son premier groupe peut être tronqué.
    const continuation = /[?&]scrollId=/.test(String(refCase.path || ''));
    const exaquo = toleranceExAequo(refBody, candBody, refParsed, candParsed, maskPaths, { continuation });
    if (exaquo) return exaquo;
    if (maskPaths.length > 0) {
      const masked = compareMaskedBodies(refBody, candBody, maskPaths);
      if (masked.handled) {
        return {
          divergence: masked.divergence,
          exceptions: masked.divergence ? [] : exceptionsCorps(refParsed, candParsed),
        };
      }
    }
  }

  return { divergence: rawBodyDivergence(refBody, candBody, refParsed, candParsed), exceptions: [] };
}

/** Réponse CSV : déclarée par son `content-type`. */
function estCsv(caseItem) {
  return (normalizeHeaders(caseItem.headers).get('content-type') || '').toLowerCase().includes('text/csv');
}

/**
 * Export CSV de recherche à ex aequo près (voir `comparerCsvExAequo`). Rend
 * null quand la règle ne s'applique pas, pour laisser le chemin octet
 * localiser l'écart. Des lignes différentes en multiensemble restent localisées
 * à l'octet (catégorie `corps.octet`, comme avant), avec le bilan des lignes
 * présentes d'un seul côté.
 */
function toleranceCsvExAequo(refCase, candCase, refBody, candBody) {
  const refTexte = bodyText(refBody);
  const candTexte = bodyText(candBody);
  if (refTexte === null || candTexte === null) return null;
  const comparaison = comparerCsvExAequo(refTexte, candTexte, refCase.compagnonTri, candCase.compagnonTri);
  if (!comparaison) return null;
  if (comparaison.ok) return { divergence: null, exceptions: [], tolerance: comparaison };
  if (comparaison.classe === 'exa.csv.contenu') {
    const brut = rawBodyDivergence(refBody, candBody, null, null);
    const { ok, classe, raison, ...bilan } = comparaison;
    return { divergence: { ...brut, message: `${raison} ; ${brut.message}`, csv: bilan }, exceptions: [] };
  }
  return {
    divergence: {
      category: comparaison.classe,
      message: `export CSV, ordre non équivalent à ex aequo près : ${comparaison.raison}`,
      details: comparaison,
    },
    exceptions: [],
  };
}

/** Valeur d'un chemin pointé (`response.cardinality.lastName`). */
function valeurAuChemin(valeur, chemin) {
  return chemin.split('.').reduce((courant, cle) => {
    if (!courant || typeof courant !== 'object') return undefined;
    return courant[cle];
  }, valeur);
}

/** Champs d'exception qui diffèrent réellement, avec leurs deux valeurs. */
function exceptionsCorps(refParsed, candParsed) {
  const sortie = [];
  for (const chemin of EXCEPTION_OWNER.chemins) {
    const a = valeurAuChemin(refParsed, chemin);
    const b = valeurAuChemin(candParsed, chemin);
    if (a === b) continue;
    sortie.push({
      decision: EXCEPTION_OWNER.decision,
      motif: EXCEPTION_OWNER.motif,
      champ: chemin,
      reference: a ?? null,
      candidat: b ?? null,
    });
  }
  return sortie;
}

/** Nombre d'un en-tête de comptage : une chaîne numérique, jamais vide. */
function nombreEntete(valeur) {
  if (typeof valeur !== 'string') return null;
  const texte = valeur.trim();
  if (!texte) return null;
  const nombre = Number(texte);
  return Number.isFinite(nombre) ? nombre : null;
}

/** Nombre d'un compteur de corps : un nombre JSON, pas une chaîne. */
function nombreCorps(valeur) {
  return typeof valeur === 'number' && Number.isFinite(valeur) ? valeur : null;
}

/**
 * Exception owner bornée (revue finale §3-B).
 *
 * L'exception du 04/12 ne vaut que pour l'écart HLL++ (environ 0,5 %). Elle
 * exige donc trois conditions, faute de quoi une régression de cardinalité dans
 * surch passerait au vert avec une seule ligne `EXCEPTION` dans le rapport :
 * un nombre des deux côtés, un en-tête qui recoupe le corps de sa propre pile,
 * et un écart relatif borné à `EXCEPTION_OWNER.ecartRelatifMax`.
 *
 * Un champ présent d'un seul côté n'est pas traité ici : l'en-tête et le masque
 * de corps exigent déjà la présence des deux côtés.
 */
function verifierExceptionOwner(refCase, candCase) {
  for (let index = 0; index < EXCEPTION_OWNER.entetes.length; index += 1) {
    const entete = EXCEPTION_OWNER.entetes[index];
    const chemin = EXCEPTION_OWNER.chemins[index];
    const valeurs = new Map();
    for (const [role, caseItem] of [
      ['référence', refCase],
      ['surch', candCase],
    ]) {
      const brutEntete = normalizeHeaders(caseItem.headers).get(entete);
      const brutCorps = valeurAuChemin(parseJsonBody(toBuffer(caseItem) || Buffer.alloc(0)), chemin);
      if (brutEntete === undefined && brutCorps === undefined) continue;
      const enTete = brutEntete === undefined ? undefined : nombreEntete(brutEntete);
      const corps = brutCorps === undefined ? undefined : nombreCorps(brutCorps);
      if (enTete === null || corps === null) {
        return {
          category: 'exception.coherence',
          message: `${role} : ${entete} / ${chemin} doit être un nombre (en-tête ${JSON.stringify(brutEntete ?? null)}, corps ${JSON.stringify(brutCorps ?? null)})`,
          chemin,
        };
      }
      if (enTete !== undefined && corps !== undefined && enTete !== corps) {
        return {
          category: 'exception.coherence',
          message: `${role} : en-tête ${entete}=${enTete} ne recoupe pas le corps ${chemin}=${corps}`,
          chemin,
          enTete,
          corps,
        };
      }
      valeurs.set(role, enTete !== undefined ? enTete : corps);
    }

    const reference = valeurs.get('référence');
    const candidat = valeurs.get('surch');
    if (reference === undefined || candidat === undefined) continue;
    const base = Math.abs(reference);
    const ecart = base === 0 ? Math.abs(candidat) : Math.abs(candidat - reference) / base;
    if (ecart > EXCEPTION_OWNER.ecartRelatifMax) {
      return {
        category: 'exception.ecart',
        message: `${chemin} : écart relatif ${(ecart * 100).toFixed(2)} % > ${EXCEPTION_OWNER.ecartRelatifMax * 100} % (référence ${reference}, surch ${candidat}) — l'exception owner ne couvre que l'écart d'estimation HLL++`,
        chemin,
        reference,
        candidat,
        ecartRelatif: ecart,
      };
    }
  }
  return null;
}

function classifyBodyState(refCase, candCase, refParsed, candParsed) {
  if (isEmptyResultShape(candParsed) && !isEmptyResultShape(refParsed)) {
    return {
      category: 'erreur.moteur',
      message:
        'réponse vide déterministe côté surch (total 0, maxScoreES 0, delay 0) alors que la référence renvoie un résultat',
      chemin: '$.response',
    };
  }
  if (isEmptyResultShape(refParsed) && !isEmptyResultShape(candParsed)) {
    return {
      category: 'erreur.moteur',
      message:
        'réponse vide déterministe côté référence alors que la pile surch renvoie un résultat',
      chemin: '$.response',
    };
  }
  return null;
}

// Un job inexploitable ne produit aucune ligne comparable. Les marqueurs sont
// ceux de `returnBulkResults` (`processStream.ts:655-700`) ; ils sont cherchés
// avant l'égalité octet, sinon deux messages d'échec identiques passeraient.
const KINDS_JOB = new Set(['bulk-download', 'bulk-submit']);

function detecterJobInexploitable(refCase, candCase, kind) {
  if (!KINDS_JOB.has(kind)) return null;
  const refText = toBuffer(refCase)?.toString('utf8') || '';
  const candText = toBuffer(candCase)?.toString('utf8') || '';
  for (const marker of JOB_FAILURE_MARKERS) {
    const dansRef = refText.includes(marker);
    const dansCand = candText.includes(marker);
    if (dansRef && dansCand) {
      return {
        category: 'job.inexploitable',
        message: `les deux piles renvoient « ${marker} » : aucune ligne comparable`,
      };
    }
    if (dansCand) {
      return {
        category: 'job.inexploitable',
        message: `la pile surch renvoie « ${marker} » là où la référence a un résultat`,
      };
    }
    if (dansRef) {
      return {
        category: 'job.inexploitable',
        message: `la référence renvoie « ${marker} » là où la pile surch a un résultat`,
      };
    }
  }
  return null;
}

const jsonPath = (path) => (path.startsWith('$.') ? path : `$.${path}`);

function maskedSegments(text, spans, maskPaths) {
  const ordered = maskPaths
    .map((path) => spans.get(jsonPath(path)))
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);
  const segments = [];
  let cursor = 0;
  for (const span of ordered) {
    if (span.start < cursor) continue;
    segments.push([cursor, span.start]);
    cursor = span.end;
  }
  segments.push([cursor, text.length]);
  return segments;
}

function compareMaskedBodies(refBody, candBody, maskPaths) {
  const refText = refBody.toString('utf8');
  const candText = candBody.toString('utf8');
  const refSpans = scanJson(refText);
  const candSpans = scanJson(candText);
  if (!refSpans || !candSpans) return { handled: false, divergence: null };

  const masque = verifierPresenceMasques(refText, candText, maskPaths);
  if (masque) return { handled: true, divergence: masque };

  const refSegments = maskedSegments(refText, refSpans, maskPaths);
  const candSegments = maskedSegments(candText, candSpans, maskPaths);
  if (refSegments.length !== candSegments.length) return { handled: false, divergence: null };

  for (let index = 0; index < refSegments.length; index += 1) {
    const [refStart, refEnd] = refSegments[index];
    const [candStart, candEnd] = candSegments[index];
    const refSlice = Buffer.from(refText.slice(refStart, refEnd), 'utf8');
    const candSlice = Buffer.from(candText.slice(candStart, candEnd), 'utf8');
    const diff = firstBufferDifference(refSlice, candSlice);
    if (diff < 0) continue;
    const refChar = refStart + refSlice.slice(0, diff).toString('utf8').length;
    const candChar = candStart + candSlice.slice(0, diff).toString('utf8').length;
    return {
      handled: true,
      divergence: {
        category: 'corps.octet',
        message: 'divergence de corps hors valeurs masquées',
        chemin: deepestPathAt(refSpans, refChar),
        cheminCandidat: deepestPathAt(candSpans, candChar),
        octetReference: byteOffset(refText, refChar),
        octetCandidat: byteOffset(candText, candChar),
        extraitReference: refBody
          .slice(Math.max(0, byteOffset(refText, refChar) - 24), byteOffset(refText, refChar) + 40)
          .toString('utf8'),
        extraitCandidat: candBody
          .slice(Math.max(0, byteOffset(candText, candChar) - 24), byteOffset(candText, candChar) + 40)
          .toString('utf8'),
      },
    };
  }
  return { handled: true, divergence: null };
}

function rawBodyDivergence(refBody, candBody, refParsed, candParsed) {
  const limit = Math.min(refBody.length, candBody.length);
  const diff = firstBufferDifference(refBody, candBody);
  const offset = diff < 0 ? limit : diff;
  const textLike = bodyText(refBody) !== null && bodyText(candBody) !== null;
  return {
    category: 'corps.octet',
    message:
      diff < 0
        ? `corps de longueurs différentes (${refBody.length} contre ${candBody.length} octets), préfixe identique`
        : 'premier octet divergent',
    chemin: refParsed ? deepestPathAt(scanJson(bodyText(refBody)), offset) : undefined,
    cheminCandidat: candParsed ? deepestPathAt(scanJson(bodyText(candBody)), offset) : undefined,
    octetReference: offset,
    octetCandidat: offset,
    ligne: textLike ? lineNumberAt(refBody, offset) : undefined,
    extraitReference: excerpt(refBody, offset),
    extraitCandidat: excerpt(candBody, offset),
  };
}

/** Résumé lisible d'un rapport, une ligne par écart. */
export function formatReport(report) {
  const lines = [];
  lines.push(
    `Comparaison ${report.reference} -> ${report.candidat} : ${report.summary.identiques}/${report.summary.cas} cas identiques, ${report.summary.ecarts} écart(s)` +
      (report.summary.echecsAttendus ? `, ${report.summary.echecsAttendus} échec(s) attendu(s)` : '') +
      (report.summary.exceptions ? `, ${report.summary.exceptions} exception(s) owner 04/12` : '') +
      (report.summary.exclu ? `, ${report.summary.exclu} cas exclu(s) du contrat` : ''),
  );
  for (const entry of report.cases) {
    if (entry.exaquo && entry.tolerance && entry.tolerance.csv) {
      lines.push(
        `EXAEQUO ${entry.id} — export CSV : ${entry.tolerance.lignes} ligne(s) en ${entry.tolerance.groupes} groupe(s) de tri, ordre interne des ex aequo différent` +
          ` (mêmes lignes, mêmes clés et effectifs par groupe lus dans le compagnon JSON de chaque pile : hors contrat par décision owner 05/12)`,
      );
    } else if (entry.exaquo && entry.tolerance) {
      const bords = entry.tolerance.groupes_de_bord_tronques || [];
      lines.push(
        `EXAEQUO ${entry.id} — ordre interne de ${entry.tolerance.exaquo} ex aequo différent sur ${entry.tolerance.groupes} groupe(s)` +
          ` (mêmes clés de tri, mêmes effectifs, mêmes UID en ensemble : hors contrat par décision owner 05/12)` +
          (bords.length
            ? ` ; ${bords.length} groupe(s) de bord tronqué(s) par la pagination, membres différents de part et d'autre de la coupure : ` +
              bords.map((bord) => `groupe ${bord.groupe} clé ${bord.cle} × ${bord.effectif}`).join(', ')
            : ''),
      );
    }
    for (const exception of entry.exceptions || []) {
      lines.push(
        `EXCEPTION ${entry.id} — ${exception.champ} : référence=${JSON.stringify(exception.reference)} surch=${JSON.stringify(exception.candidat)}` +
          ` (${exception.decision}, hors contrat sur ce champ : ${exception.motif})`,
      );
    }
    // `echecAttendu` a deux formes : l'objet toléré (divergence recopiée ici) et
    // le libellé seul d'un cas déclaré qui passe, déjà rendu en `ECHEC` plus bas.
    if (entry.echecAttendu && entry.echecAttendu.divergence) {
      lines.push(
        `ATTENDU ${entry.id} — ${entry.echecAttendu.divergence.category} : ${entry.echecAttendu.divergence.message}` +
          ` (échec attendu déclaré : ${entry.echecAttendu.declaration})`,
      );
    }
    for (const masque of entry.masques || []) {
      lines.push(
        `MASQUE ${entry.id} — ${masque.chemin} : référence=${JSON.stringify(masque.reference)} surch=${JSON.stringify(masque.candidat)}` +
          (masque.identique ? ' (identique)' : ' (DIFFÉRENT, hors contrat par décision, revue point 7)'),
      );
    }
  }
  for (const entry of report.failures) {
    const where = [];
    if (entry.chemin) where.push(`chemin ${entry.chemin}`);
    if (entry.octetReference !== undefined) where.push(`octet ${entry.octetReference}`);
    if (entry.ligne) where.push(`ligne ${entry.ligne}`);
    if (entry.entete) where.push(`en-tête ${entry.entete}`);
    const suffix = where.length ? ` (${where.join(', ')})` : '';
    lines.push(`ECHEC ${entry.id} — ${entry.category} : ${entry.message}${suffix}`);
  }
  return lines.join('\n');
}

function readCapture(target) {
  const stats = statSync(target);
  if (stats.isDirectory()) {
    const files = readdirSync(target)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const merged = { stack: undefined, capturedAt: undefined, cases: [] };
    for (const name of files) {
      const capture = JSON.parse(readFileSync(join(target, name), 'utf8'));
      merged.stack = merged.stack || capture.stack;
      merged.capturedAt = merged.capturedAt || capture.capturedAt;
      merged.cases.push(...(Array.isArray(capture) ? capture : capture.cases || []));
    }
    return merged;
  }
  const parsed = JSON.parse(readFileSync(target, 'utf8'));
  return Array.isArray(parsed) ? { cases: parsed } : parsed;
}

function parseArgs(argv) {
  const args = { out: undefined, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--es') args.es = argv[++i];
    else if (token === '--surch') args.surch = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--quiet') args.quiet = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.es || !args.surch) throw new Error('--es et --surch sont requis');
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`compare.mjs : ${error.message}`);
    console.error('usage : node compare.mjs --es <capture> --surch <capture> [--out rapport.json] [--quiet]');
    process.exit(2);
  }

  let reference;
  let candidat;
  try {
    reference = readCapture(args.es);
    candidat = readCapture(args.surch);
  } catch (error) {
    console.error(`compare.mjs : capture illisible : ${error.message}`);
    process.exit(2);
  }

  const report = compareCaptures(reference, candidat);
  if (args.out) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  if (!args.quiet) console.log(formatReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
