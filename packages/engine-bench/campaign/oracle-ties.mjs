#!/usr/bin/env node
// oracle-ties.mjs — lecture à ex aequo près des divergences d'ORDRE de `b1_oracle`.
// Référence : `tmp/studies/es-to-rust/global-campaign-v1-review.md` R1 et
// `campaign-v1/addendum-owner-criteria.md` règle 1 (ratifiée le 05/12).
//
// Pourquoi ce module existe : `b1_oracle --strict-hits` compare l'ordre des hits
// et, sous `--strict-hits`, ne rapporte que les DEUX LISTES D'`_id`
// (`hits.hits[*]._id`, `b1_oracle.rs:783-790`). Le rapport ne porte ni les
// scores ni les valeurs de tri : il ne permet donc pas de distinguer « deux ex
// aequo permutés » (artefact d'ordre interne, non contractuel) d'un vrai
// désordre de tri. La source Rust est en lecture seule (`~/src/surch`) : c'est
// donc ici, côté banc, que la règle est appliquée — en rejouant la seule requête
// divergente sur les deux moteurs et en comparant les hits avec la même règle
// que `compare.mjs` (clé de tri = score + valeurs triées, UID en ensemble).
//
//   node campaign/oracle-ties.mjs --oracle <oracle-*.json> \
//     --replay <deces_backend.json> --es-url <url> --surch-url <url> \
//     --out <oracle-ties.json> [--timeout-s 120] [--quiet]
//
// Sortie : 0 si toutes les divergences d'ordre sont couvertes par la règle,
// 1 sinon (un vrai désordre, une requête absente du catalogue, une mesure
// impossible), 2 en cas d'erreur d'usage ou de lecture. Un rapport est toujours
// écrit quand `--out` est donné : une preuve manquante doit rester visible.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'campaign-v1/oracle-ties';

const AXE_ORDRE = 'hits.hits[*]._id';

/** JSON canonique : clés triées, récursivement. Un ordre de clés n'est pas un écart. */
export function canonique(valeur) {
  if (Array.isArray(valeur)) return `[${valeur.map(canonique).join(',')}]`;
  if (valeur && typeof valeur === 'object') {
    const cles = Object.keys(valeur).sort();
    return `{${cles.map((cle) => `${JSON.stringify(cle)}:${canonique(valeur[cle])}`).join(',')}}`;
  }
  return JSON.stringify(valeur === undefined ? null : valeur);
}

const listesIdentiquesEnEnsemble = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * Requêtes dont l'ordre d'`_id` diverge réellement (mêmes identifiants en
 * ensemble, ordre différent). Un écart en ensemble est un écart de contenu : il
 * n'est pas de la compétence de ce module et reste un écart bloquant.
 */
export function requetesEnDivergenceDOrdre(rapportOracle) {
  const divergences = Array.isArray(rapportOracle?.divergences) ? rapportOracle.divergences : [];
  const sortie = [];
  const vus = new Set();
  for (const divergence of divergences) {
    if (divergence?.axis !== AXE_ORDRE) continue;
    // exec-rehearsal (L2) : une divergence dont les deux listes ne sont PAS
    // égales en ensemble était écartée sans mesure. À 10 k, `adv_last_page2`
    // commence au milieu d'un groupe d'ex aequo (score 10.645602, 4 personnes de
    // part et d'autre de la page 1) : chaque moteur y met un membre différent du
    // groupe. Écartée, la divergence n'était ni couverte ni refusée, et C2
    // tombait en FAIL (3 requêtes départagées pour 4 divergences). Elle est
    // désormais mesurée : la règle (groupes de bord tronqués) tranche.
    if (JSON.stringify(divergence.surch_value) === JSON.stringify(divergence.es_value)) continue;
    const nom = String(divergence.request_name);
    if (vus.has(nom)) continue;
    vus.add(nom);
    sortie.push({ request: nom, axis: AXE_ORDRE });
  }
  return sortie;
}

/**
 * Clé de tri d'un hit : les valeurs des champs triés, dans l'ordre demandé.
 *
 * Le score n'y figure que si la requête trie sur `_score` (défaut) : c'est alors
 * lui le critère, et ses bits sont comparés exactement. Une requête triée sur un
 * champ ne départage pas deux valeurs égales par le score — le moteur ne le fait
 * pas non plus (`deces-backend` n'ajoute aucun tri secondaire), donc deux dates
 * égales sont bien un ex aequo.
 */
export function cleHit(hit, tri) {
  return (tri || []).map(({ champ }, index) => {
    if (champ === '_score') return typeof hit._score === 'number' ? hit._score : null;
    if (hit.fields && hit.fields[champ] !== undefined) return hit.fields[champ];
    if (hit._source && hit._source[champ] !== undefined) return hit._source[champ];
    if (Array.isArray(hit.sort) && hit.sort[index] !== undefined) return hit.sort[index];
    return null;
  });
}

const contenuHit = (hit) => canonique({ id: hit._id ?? null, score: hit._score ?? null, source: hit._source ?? null });

const groupesExAequo = (hits, tri) => {
  const groupes = [];
  for (const hit of hits) {
    const cle = JSON.stringify(cleHit(hit, tri));
    const dernier = groupes[groupes.length - 1];
    if (dernier && dernier.cle === cle) dernier.hits.push(hit);
    else groupes.push({ cle, hits: [hit] });
  }
  return groupes;
};

/**
 * Compare deux listes de hits à ex aequo près.
 * `classe` : `contenu` (personnes différentes, tailles différentes, UID
 * différents dans un groupe) ou `ordre` (découpage en groupes différent).
 */
export function comparerHitsExAequo(refHits, candHits, tri = [{ champ: '_score', ordre: 'desc' }], pagination = {}) {
  if (!Array.isArray(refHits) || !Array.isArray(candHits)) {
    return { ok: false, classe: 'contenu', raison: 'hits absents d’un côté' };
  }
  if (refHits.length !== candHits.length) {
    return { ok: false, classe: 'contenu', raison: `tailles différentes (${refHits.length} contre ${candHits.length})` };
  }
  // exec-rehearsal (L2) : groupes de bord tronqués par la pagination. Le
  // premier groupe d'une page qui ne commence pas à 0 (`from` > 0) et le
  // dernier groupe d'une page suivie d'autres résultats (total > from + taille)
  // peuvent être coupés : un ex aequo à cheval sur deux pages met un membre
  // différent de chaque côté. La règle owner 05/12 (« l'ordre dans un ex aequo
  // peut différer ») couvre ce cas ; `compare.mjs` le dit dans son commentaire
  // (« le dernier groupe d'une page peut être tronqué »). Seuls ces deux
  // groupes, et seulement si la pagination les coupe, peuvent différer en UID ;
  // clés, effectifs et contenu des personnes présentes des deux côtés restent
  // comparés exactement.
  const debutTronque = pagination.debutTronque === true;
  const finTronquee = pagination.finTronquee === true;
  const contenuCandParId = new Map(candHits.map((hit) => [String(hit._id ?? null), contenuHit(hit)]));
  const communDifferent = refHits.find((hit) => {
    const autre = contenuCandParId.get(String(hit._id ?? null));
    return autre !== undefined && autre !== contenuHit(hit);
  });
  const contenuRef = refHits.map(contenuHit).sort();
  const contenuCand = candHits.map(contenuHit).sort();
  if (communDifferent || (!debutTronque && !finTronquee && JSON.stringify(contenuRef) !== JSON.stringify(contenuCand))) {
    return {
      ok: false,
      classe: 'contenu',
      raison: 'les hits ne sont pas les mêmes des deux côtés (identifiant, score ou contenu)',
      ids_reference: refHits.map((hit) => hit._id ?? null),
      ids_candidat: candHits.map((hit) => hit._id ?? null),
    };
  }
  const groupesRef = groupesExAequo(refHits, tri);
  const groupesCand = groupesExAequo(candHits, tri);
  if (groupesRef.length !== groupesCand.length) {
    return {
      ok: false,
      classe: 'ordre',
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
      return { ok: false, classe: 'ordre', raison: `clé du groupe ${index} : ${a.cle} ≠ ${b.cle}`, groupe: index };
    }
    if (a.hits.length !== b.hits.length) {
      return { ok: false, classe: 'ordre', raison: `effectif du groupe ${index} : ${a.hits.length} ≠ ${b.hits.length}`, groupe: index };
    }
    const idsA = a.hits.map((hit) => String(hit._id ?? null)).sort();
    const idsB = b.hits.map((hit) => String(hit._id ?? null)).sort();
    if (JSON.stringify(idsA) !== JSON.stringify(idsB)) {
      const bord = (index === 0 && debutTronque) || (index === groupesRef.length - 1 && finTronquee);
      if (!bord) {
        return { ok: false, classe: 'contenu', raison: `UID du groupe ${index} différents`, groupe: index, ids_reference: idsA, ids_candidat: idsB };
      }
      tronques.push({
        groupe: index,
        cle: a.cle,
        ids_reference_seuls: idsA.filter((id) => !idsB.includes(id)),
        ids_candidat_seuls: idsB.filter((id) => !idsA.includes(id)),
      });
    }
  }
  const ordreRef = refHits.map((hit) => hit._id ?? null).join('\u0000');
  const ordreCand = candHits.map((hit) => hit._id ?? null).join('\u0000');
  return {
    ok: true,
    ordre_different: ordreRef !== ordreCand,
    groupes: groupesRef.length,
    exaquo: refHits.length - groupesRef.length,
    ids_reference: refHits.map((hit) => hit._id ?? null),
    ...(tronques.length ? { groupes_de_bord_tronques: tronques } : {}),
  };
}

const totalDe = (corps) => {
  const total = corps?.hits?.total;
  if (typeof total === 'number') return total;
  if (total && typeof total.value === 'number') return total.value;
  return null;
};

/** Tri demandé par une requête du catalogue, au format `{champ, ordre}`. */
export function triDeLaRequete(corps) {
  const spec = Array.isArray(corps?.sort) ? corps.sort : [];
  const tri = [];
  for (const entree of spec) {
    if (!entree || typeof entree !== 'object') continue;
    for (const [champ, ordre] of Object.entries(entree)) tri.push({ champ, ordre: String(ordre) });
  }
  return tri.length ? tri : [{ champ: '_score', ordre: 'desc' }];
}

/** Rejoue une requête divergente sur les deux moteurs et applique la règle. */
export async function mesurer({ request, entree }, { fetchImpl = globalThis.fetch, urls, timeoutS = 120 } = {}) {
  const spec = entree?.request;
  if (!spec || !spec.path) {
    return { request, ok: false, classe: 'catalogue', raison: 'requête absente du catalogue ou sans chemin' };
  }
  const corps = spec.body ?? null;
  const tri = triDeLaRequete(corps);
  const demander = async (base) => {
    const reponse = await fetchImpl(`${base}${spec.path}`, {
      method: spec.method || 'POST',
      headers: { 'content-type': 'application/json' },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutS * 1000) : undefined,
    });
    if (!reponse.ok) throw new Error(`HTTP ${reponse.status} sur ${base}${spec.path}`);
    return reponse.json();
  };
  let refCorps;
  let candCorps;
  try {
    [refCorps, candCorps] = await Promise.all([demander(urls.es), demander(urls.surch)]);
  } catch (cause) {
    return { request, ok: false, classe: 'mesure', raison: String(cause.message || cause), tri };
  }
  const refHits = refCorps?.hits?.hits;
  const candHits = candCorps?.hits?.hits;
  // Règle owner : mêmes totaux. Un total différent n'est jamais un ex aequo.
  const totalRef = totalDe(refCorps);
  const totalCand = totalDe(candCorps);
  if (totalRef !== null && totalCand !== null && totalRef !== totalCand) {
    return { request, tri, ok: false, classe: 'contenu', raison: `totaux différents (${totalRef} contre ${totalCand})` };
  }
  const depart = Number(corps?.from ?? 0) || 0;
  const pagination = {
    debutTronque: depart > 0,
    finTronquee: totalRef !== null && Array.isArray(refHits) && totalRef > depart + refHits.length,
  };
  const comparaison = comparerHitsExAequo(refHits, candHits, tri, pagination);
  return { request, tri, ...comparaison };
}

const lire = (chemin) => JSON.parse(readFileSync(chemin, 'utf8'));

/**
 * Rapport complet : quelles divergences d'ordre sont couvertes par la règle.
 * Aucune requête n'est envoyée quand il n'y a rien à départager.
 */
export async function construireRapport({ oracle, replay, urls, fetchImpl = globalThis.fetch, timeoutS = 120 } = {}) {
  const rapportOracle = lire(oracle);
  const catalogue = lire(replay);
  const entrees = new Map(
    (Array.isArray(catalogue?.requests) ? catalogue.requests : []).map((entree) => [String(entree.name), entree]),
  );
  const requetes = [];
  for (const cible of requetesEnDivergenceDOrdre(rapportOracle)) {
    const entree = entrees.get(cible.request);
    if (!entree) {
      requetes.push({ request: cible.request, ok: false, classe: 'catalogue', raison: 'requête absente du catalogue de rejeu' });
      continue;
    }
    requetes.push(await mesurer({ request: cible.request, entree }, { fetchImpl, urls, timeoutS }));
  }
  const rapport = {
    schema: SCHEMA,
    generated_at: new Date().toISOString(),
    oracle,
    replay,
    regle:
      'owner 05/12 (R1) : groupes de même clé de tri (score + valeurs triées), mêmes effectifs, UID égaux en ensemble, contenu identique',
    ordre_divergences: (rapportOracle.divergences || []).filter((divergence) => divergence?.axis === AXE_ORDRE).length,
    ordre_divergeances_en_ensemble: (rapportOracle.divergences || []).filter(
      (divergence) => divergence?.axis === AXE_ORDRE && !listesIdentiquesEnEnsemble(divergence.surch_value, divergence.es_value),
    ).length,
    requetes,
    exaquo: requetes.reduce((acc, requete) => acc + (requete.exaquo || 0), 0),
    ok: requetes.every((requete) => requete.ok === true),
  };
  return rapport;
}

function parseArgs(argv) {
  const args = { timeoutS: 120, quiet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--oracle') args.oracle = argv[++index];
    else if (token === '--replay') args.replay = argv[++index];
    else if (token === '--out') args.out = argv[++index];
    else if (token === '--es-url') args.esUrl = argv[++index];
    else if (token === '--surch-url') args.surchUrl = argv[++index];
    else if (token === '--timeout-s') args.timeoutS = Number(argv[++index]);
    else if (token === '--quiet') args.quiet = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  for (const requis of ['oracle', 'replay', 'out']) if (!args[requis]) throw new Error(`--${requis} est requis`);
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    process.stderr.write(`oracle-ties.mjs : ${cause.message}\n`);
    process.stderr.write('usage : node oracle-ties.mjs --oracle <rapport> --replay <catalogue> --out <rapport> --es-url <url> --surch-url <url> [--timeout-s 120] [--quiet]\n');
    process.exit(2);
  }
  let rapport;
  try {
    rapport = await construireRapport({
      oracle: args.oracle,
      replay: args.replay,
      urls: { es: args.esUrl, surch: args.surchUrl },
      timeoutS: args.timeoutS,
    });
  } catch (cause) {
    process.stderr.write(`oracle-ties.mjs : lecture impossible : ${cause.message}\n`);
    process.exit(2);
  }
  mkdirSync(dirname(args.out) || '.', { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(rapport, null, 2)}\n`);
  if (!args.quiet) {
    process.stderr.write(
      `oracle-ties.mjs : ${rapport.requetes.length} requête(s) départagée(s), ` +
        `${rapport.exaquo} ex aequo déplacé(s) — ${rapport.ok ? 'couvertes' : 'NON couvertes'}\n`,
    );
    for (const requete of rapport.requetes) {
      if (!requete.ok) process.stderr.write(`  ${requete.request} : ${requete.classe} — ${requete.raison}\n`);
    }
  }
  process.exit(rapport.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
