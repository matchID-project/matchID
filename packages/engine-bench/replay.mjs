#!/usr/bin/env node
// Rejeu de la vraie API `deces-backend` sur les deux piles (lot 4 du plan).
//
//   node replay.mjs --local [--smoke] --out "$OUT/api-10k"
//   node replay.mjs --api http://127.0.0.1:18081 --label surch --out <dir>
//   node replay.mjs --local --profil "$OUT/profil.json" --out <dir>
//   node replay.mjs --local --temoins "$BENCH_CACHE/campaign-v1/temoins-28M.json" --out <dir>
//
// `--temoins` (B9) branche le catalogue sur l'échelle du corpus : `id_get` lit
// l'UID réel du témoin trouvé par `campaign/temoins-28M.mjs` au lieu de l'UID
// de la tranche 10 000. Un fichier sans UID est refusé (sortie 2) : rejouer un
// identifiant absent des deux côtés donnerait un accord vide, donc un faux vert.
//
// `--local` rejoue trois fois le même catalogue : deux passages sur la pile ES
// (stabilité : deux passages ES doivent concorder) puis un sur la pile surch
// (parité). Le catalogue est `cas.mjs` (ou les formes d'un profil de rejeu).
//
// `--api` est un mode de **capture** : il écrit une capture au format de
// `compare.mjs` et sort 0 dès que chaque cas a répondu (`status > 0`), sans
// rendre aucun verdict de parité. Le verdict se lit ensuite dans
// `compare.mjs --es <capture> --surch <capture>`, et `resume.json` porte
// l'avertissement correspondant.
//
// La barrière des journaux n'est exercée que si au moins un `--docker-logs
// <conteneur>` est fourni (répétable). Sans lui, le rejeu ne prétend pas l'avoir
// franchie : il l'écrit à l'écran et dans `resume.json.avertissements`, et
// `stack.sh replay` les passe toujours (`docs/README`).
//
// Chaque cas capture statut, en-têtes métier et corps en base64, avec les
// métadonnées que lit `compare.mjs` : statut attendu, témoin positif, cas exclu,
// invariants. Les cas marqués `secret` (jeton) ne sont jamais écrits. Un export
// CSV de recherche marqué `compagnonTri` porte en plus le compagnon de tri
// relevé sur la même pile (`capturerCompagnonTri`, exec-rehearsal §7).
//
// Sortie : 0 si stabilité et parité tiennent, 1 sinon, 2 en cas d'erreur d'usage.
// Aucun écart n'est masqué : le rapport nomme le cas, le chemin et l'octet.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGG_PAGE_COMPOSITE, CAS_SONDE_AGG, casDeBase, casDepuisProfil, csvBulk } from './cas.mjs';
import { compagnonTriDe, compareCaptures, DELAI_CLIENT_DEFAUT_MS, formatReport, SCHEMA_COMPAGNON_TRI, triDesPersonnes } from './compare.mjs';
import { bilanJournaux, formatBilan } from './journaux.mjs';

const ICI = dirname(new URL(import.meta.url).pathname);
const API_PATH = '/deces/api/v1';

/** Lit les identifiants de banc sans jamais les afficher. */
export function lireEnv(chemin) {
  const valeurs = {};
  let texte = '';
  try {
    texte = readFileSync(chemin, 'utf8');
  } catch {
    return valeurs;
  }
  for (const ligne of texte.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(ligne);
    if (!m) continue;
    valeurs[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return valeurs;
}

const base64 = (buffer) => Buffer.from(buffer).toString('base64');

// Délai par défaut partagé avec compare.mjs (analysis-d F-c : la latence se juge
// contre le délai qui a coupé le flux).
async function http(base, { method = 'GET', path, headers = {}, body, timeoutMs = DELAI_CLIENT_DEFAUT_MS }) {
  const url = `${base}${path}`;
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' };
  if (body !== undefined) init.body = body;
  const demarre = Date.now();
  try {
    const reponse = await fetch(url, init);
    const buffer = Buffer.from(await reponse.arrayBuffer());
    const entetes = {};
    reponse.headers.forEach((valeur, nom) => {
      entetes[nom] = valeur;
    });
    return { status: reponse.status, headers: entetes, body: buffer, ms: Date.now() - demarre, truncated: false };
  } catch (error) {
    return {
      status: 0,
      headers: {},
      body: Buffer.alloc(0),
      ms: Date.now() - demarre,
      truncated: true,
      erreur: error.name === 'TimeoutError' ? 'délai dépassé' : String(error.message || error),
    };
  }
}

/** Une capture de cas, au format attendu par compare.mjs. */
function capturer(cas, reponse) {
  const capture = {
    id: cas.id,
    kind: cas.kind,
    method: cas.method,
    path: cas.path,
    status: reponse.status,
    headers: reponse.headers,
    bodyBase64: base64(reponse.body),
    ms: reponse.ms,
  };
  // run-d (F3) : le délai client propre au cas est inscrit avec la durée (`ms`),
  // pour qu'un flux tronqué se lise contre le délai qui l'a coupé.
  for (const cle of ['control', 'scroll', 'exclu', 'excluRaison', 'erreurAttendue', 'invariants', 'echecAttendu', 'inacheve', 'timeoutMs']) {
    if (cas[cle] !== undefined) capture[cle] = cas[cle];
  }
  if (cas.statutAttendu !== undefined) capture.statutAttendu = cas.statutAttendu;
  if (reponse.truncated) {
    capture.truncated = true;
    capture.note = reponse.erreur;
  }
  return capture;
}

/** Cas simple : une requête, une capture. */
async function jouerCas(api, cas, { token }) {
  const entetes = { ...(cas.headers || {}) };
  if (cas.kind === 'bulk-submit' || cas.kind === 'bulk-download') entetes.authorization = `Bearer ${token}`;
  const requete = { id: cas.id, method: cas.method, path: cas.path };
  if (cas.body !== undefined) entetes['content-type'] = entetes['content-type'] || 'application/json';
  // run-d (F3) : un cas peut porter son propre délai client (`timeoutMs`) ;
  // sinon 120 s. agg_post_sex_lastname dépassait 120 s sur les quatre passes de C.
  const reponse = await http(api, { method: cas.method, path: cas.path, headers: entetes, body: cas.body, ...(Number.isFinite(cas.timeoutMs) ? { timeoutMs: cas.timeoutMs } : {}) });
  const capture = capturer({ ...cas, ...requete }, reponse);
  // Export CSV de recherche : clés de tri relevées sur la même pile, juste
  // après l'export (exec-rehearsal §7). Sans export rendu, rien à départager.
  if (cas.compagnonTri && reponse.status === 200) capture.compagnonTri = await capturerCompagnonTri(api, cas);
  return [capture];
}

// Taille de page de l'export CSV (`search.controller.ts:148-151`) et plafond de
// l'export (`total < 500000`, l. 157) : au plus 500 pages pleines.
const TAILLE_EXPORT = 1000;
const PAGES_EXPORT_MAX = Math.ceil(500000 / TAILLE_EXPORT) + 2;

/**
 * Compagnon de tri d'un export CSV de recherche (exec-rehearsal §7).
 *
 * `search.controller.ts` retire score, scores et id du CSV (l. 183-186) : la
 * clé de tri d'une ligne n'y est pas lisible. La même requête est rejouée en
 * JSON, avec le scroll et la taille de l'export (l. 148-151), puis suivie
 * jusqu'au total annoncé ; `compare.mjs` en garde la clé de chaque personne,
 * en groupes contigus, et une empreinte qui relie chaque groupe aux lignes du
 * CSV de la même pile (`compagnonTriDe`). Une page en échec rend `erreur` : le
 * comparateur refuse alors de départager l'ordre, il ne le suppose jamais.
 */
export async function capturerCompagnonTri(api, cas, { taille = TAILLE_EXPORT } = {}) {
  let corps;
  try {
    corps = JSON.parse(cas.body);
  } catch {
    return { schema: SCHEMA_COMPAGNON_TRI, erreur: 'corps de la requête d’export illisible' };
  }
  const corpsJson = { ...corps, scroll: '1m', size: taille };
  const requete = {
    methode: cas.method,
    chemin: cas.path,
    corps: corpsJson,
    suite: `GET ${API_PATH}/search?scroll=1m&scrollId=<curseur>`,
  };
  const enTetes = { 'content-type': 'application/json', accept: 'application/json' };
  let reponse = await http(api, { method: cas.method, path: cas.path, headers: enTetes, body: JSON.stringify(corpsJson) });
  const personnes = [];
  let tri = null;
  let total = null;
  let pages = 0;
  for (;;) {
    pages += 1;
    if (reponse.status !== 200) {
      return { schema: SCHEMA_COMPAGNON_TRI, requete, erreur: `page ${pages} : statut ${reponse.status}${reponse.erreur ? ` (${reponse.erreur})` : ''}` };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(reponse.body.toString('utf8'));
    } catch {
      parsed = null;
    }
    const lot = parsed?.response?.persons;
    if (!Array.isArray(lot)) return { schema: SCHEMA_COMPAGNON_TRI, requete, erreur: `page ${pages} : réponse sans response.persons` };
    if (pages === 1) {
      tri = triDesPersonnes(parsed.request);
      total = Number(parsed.response.total);
    }
    personnes.push(...lot);
    const curseur = parsed.response.scrollId;
    if (lot.length === 0 || !curseur || (Number.isFinite(total) && personnes.length >= total)) break;
    if (pages >= PAGES_EXPORT_MAX) {
      return { schema: SCHEMA_COMPAGNON_TRI, requete, erreur: `plus de ${PAGES_EXPORT_MAX} pages pour un total de ${total}` };
    }
    reponse = await http(api, {
      method: 'GET',
      path: `${API_PATH}/search?scroll=1m&scrollId=${encodeURIComponent(curseur)}`,
      headers: { accept: 'application/json' },
    });
  }
  return compagnonTriDe(personnes, tri, { requete, total: Number.isFinite(total) ? total : null, pages });
}

/**
 * Scroll : page par page jusqu'à épuisement. Le curseur propre à chaque pile est
 * masqué par le comparateur (chemin et corps) ; les pages sont comptées.
 */
async function jouerScroll(api, cas) {
  const captures = [];
  const query = new URLSearchParams(Object.entries(cas.parametres).map(([cle, valeur]) => [cle, String(valeur)]));
  let chemin = `${cas.chemin}?${query.toString()}`;
  let curseur = null;
  for (let page = 1; page <= cas.pages; page += 1) {
    const reponse = await http(api, { method: cas.methode, path: chemin, headers: {} });
    const id = `${cas.id}_page${page}`;
    captures.push(
      capturer(
        {
          id,
          kind: 'search',
          method: cas.methode,
          path: chemin,
          statutAttendu: 200,
          scroll: page === 1,
          control: page === 1 ? 'positive' : undefined,
        },
        reponse,
      ),
    );
    let parsed = null;
    try {
      parsed = JSON.parse(reponse.body.toString('utf8'));
    } catch {
      parsed = null;
    }
    curseur = parsed && parsed.response && parsed.response.scrollId;
    const personnes = parsed && parsed.response && Array.isArray(parsed.response.persons) ? parsed.response.persons.length : 0;
    if (!curseur || personnes === 0) {
      // Page finale vide : elle est capturée pour prouver l'épuisement.
      if (page < cas.pages) {
        const vide = await http(api, { method: cas.methode, path: `${cas.chemin}?scroll=1m&scrollId=${encodeURIComponent(curseur || '')}`, headers: {} });
        captures.push(
          capturer({ id: `${cas.id}_fin`, kind: 'search', method: cas.methode, path: `${cas.chemin}?scroll=1m&scrollId=<curseur>`, statutAttendu: 200 }, vide),
        );
        captures[captures.length - 1].path = `${cas.chemin}?scroll=1m&scrollId=<curseur>`;
      }
      break;
    }
    chemin = `${cas.chemin}?scroll=1m&scrollId=${encodeURIComponent(curseur)}`;
  }
  return captures;
}

/** Attend la fin d'un job : le CSV n'arrive que sur un job terminé. */
async function attendreJob(api, id, { token, deadlineMs, premiereCapture }) {
  const attente = [];
  const limite = Date.now() + deadlineMs;
  let premiere = premiereCapture;
  while (Date.now() < limite) {
    const chemin = `${API_PATH}/search/csv/${encodeURIComponent(id)}`;
    const reponse = await http(api, { path: chemin, headers: { authorization: `Bearer ${token}` } });
    const type = (reponse.headers['content-type'] || '').toLowerCase();
    if (premiere) {
      attente.push(
        capturer(
          { id: premiere.id, kind: 'bulk-download', method: 'GET', path: chemin, exclu: true, excluRaison: 'état de polling, dépendant du temps' },
          reponse,
        ),
      );
      premiere = null;
    }
    if (reponse.status === 200 && type.includes('text/csv')) {
      return { termine: true, attente, reponse };
    }
    if (reponse.status >= 400) {
      return { termine: false, attente, reponse };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return { termine: false, attente, reponse: null };
}

/** Flux bulk : soumission multipart, suivi avec échéance, deux téléchargements. */
async function jouerBulk(api, cas, { token, deadlineMs, nomFichier }) {
  const captures = [];
  // Déclaration d'échec attendu : les sous-cas d'export en héritent. Sans cette
  // recopie, `compare.mjs` ne voyait la déclaration que sur le cas racine et
  // rendait un échec ordinaire sur `_csv`/`_json` (exec replay3 §6.2).
  const declaration = cas.echecAttendu === undefined ? {} : { echecAttendu: cas.echecAttendu };
  const formulaire = new FormData();
  const lignes = cas.lignes || 50;
  formulaire.append('firstName', 'Prenom');
  formulaire.append('lastName', 'Nom');
  formulaire.append('birthDate', 'Date');
  formulaire.append('chunkSize', '50');
  for (const [cle, valeur] of Object.entries(cas.options || {})) formulaire.append(cle, String(valeur));
  formulaire.append('fileName', new Blob([csvBulk(lignes)], { type: 'text/csv' }), nomFichier);

  const soumission = await http(api, {
    method: 'POST',
    path: `${API_PATH}/search/csv`,
    headers: { authorization: `Bearer ${token}` },
    body: formulaire,
  });
  captures.push(
    capturer(
      { id: `${cas.id}_submit`, kind: 'bulk-submit', method: 'POST', path: `${API_PATH}/search/csv`, statutAttendu: 200 },
      soumission,
    ),
  );

  let id = null;
  try {
    id = JSON.parse(soumission.body.toString('utf8')).id || null;
  } catch {
    id = null;
  }
  if (!id) {
    // Pas de job : la comparaison doit échouer, jamais passer pour un accord.
    captures.push(
      capturer(
        { id: `${cas.id}_csv`, kind: 'bulk-download', method: 'GET', path: `${API_PATH}/search/csv/${cas.id}`, statutAttendu: 200, truncated: true, ...declaration },
        { status: 0, headers: {}, body: Buffer.alloc(0), ms: 0, truncated: true, erreur: 'aucun identifiant de job rendu par la soumission' },
      ),
    );
    return captures;
  }

  const suivi = await attendreJob(api, id, {
    token,
    deadlineMs,
    premiereCapture: { id: `${cas.id}_poll` },
  });
  captures.push(...suivi.attente);

  // Job encore `wait` ou `active` à l'échéance (revue exec-fix2 §1.3) : le
  // téléchargement rend alors un `{status:'wait'|'active', id, …}` lisible sous
  // un 200, qui passait pour un accord. Les deux sorties sont marquées
  // inachevées ; le comparateur en fait un échec `job.inacheve`.
  if (!suivi.termine) {
    const observee = suivi.reponse || { status: 0, headers: {}, body: Buffer.alloc(0), ms: 0 };
    for (const format of ['csv', 'json']) {
      captures.push(
        capturer(
          {
            id: `${cas.id}_${format}`,
            kind: 'bulk-download',
            method: 'GET',
            path: `${API_PATH}/search/${format}/<id>`,
            statutAttendu: 200,
            inacheve: true,
            ...declaration,
          },
          observee,
        ),
      );
    }
    return captures;
  }

  const csv = await http(api, { path: `${API_PATH}/search/csv/${encodeURIComponent(id)}`, headers: { authorization: `Bearer ${token}` } });
  captures.push(
    capturer(
      {
        id: `${cas.id}_csv`,
        kind: 'bulk-download',
        method: 'GET',
        path: `${API_PATH}/search/csv/<id>`,
        statutAttendu: 200,
        invariants: { csvLignes: (cas.invariants && cas.invariants.csvLignes) || 'job-rows' },
        ...declaration,
      },
      csv,
    ),
  );

  const json = await http(api, { path: `${API_PATH}/search/json/${encodeURIComponent(id)}`, headers: { authorization: `Bearer ${token}` } });
  captures.push(
    capturer(
      {
        id: `${cas.id}_json`,
        kind: 'bulk-download',
        method: 'GET',
        path: `${API_PATH}/search/json/<id>`,
        statutAttendu: 200,
        // Une sortie JSON tronquée mais valide (seul le premier lot rendu)
        // passait : le tableau doit compter `Job.rows` entrées.
        invariants: { jsonLignes: (cas.invariants && cas.invariants.jsonLignes) || 'job-rows' },
        ...declaration,
      },
      json,
    ),
  );
  return captures;
}

/**
 * run-d : sonde d'un agrégat composite NON borné (`CAS_SONDE_AGG`). Le backend
 * écrit la réponse JSON page après page (aggregation.controller.ts) : la sonde
 * lit le flux, compte les buckets reçus (une clé `"key":` par bucket), s'arrête
 * au plafond (abandon de la connexion) et rend pages reçues et ms par page.
 * Hors contrat : jamais comparé, jamais une porte. Le corps n'est pas gardé.
 */
export async function jouerSondeAgg(api, cas, { pageBuckets = 1000 } = {}) {
  const plafond = Number.isFinite(cas.timeoutMs) ? cas.timeoutMs : 300000;
  const controleur = new AbortController();
  const minuteur = setTimeout(() => controleur.abort(), plafond);
  const demarre = Date.now();
  let status = 0;
  let premierOctet = null;
  let octets = 0;
  let buckets = 0;
  let complet = false;
  let arret = null;
  let reste = '';
  try {
    const entetes = { ...(cas.headers || {}) };
    if (cas.body !== undefined) entetes['content-type'] = entetes['content-type'] || 'application/json';
    const reponse = await fetch(`${api}${cas.path}`, { method: cas.method, headers: entetes, body: cas.body, signal: controleur.signal, redirect: 'manual' });
    status = reponse.status;
    const lecteur = reponse.body.getReader();
    const decodeur = new TextDecoder();
    for (;;) {
      const { done, value } = await lecteur.read();
      if (done) {
        complet = true;
        arret = 'fin du flux';
        break;
      }
      if (premierOctet === null) premierOctet = Date.now() - demarre;
      octets += value.length;
      const texte = reste + decodeur.decode(value, { stream: true });
      buckets += (texte.match(/"key":/g) || []).length;
      // Une clé coupée entre deux morceaux est relue avec la suite ; 5 octets
      // ne peuvent pas contenir une clé entière (6), donc rien n'est compté deux fois.
      reste = texte.slice(-5);
    }
  } catch (error) {
    arret = error.name === 'AbortError' ? `plafond de ${plafond} ms atteint` : String(error.message || error);
  } finally {
    clearTimeout(minuteur);
  }
  const ms = Date.now() - demarre;
  const pages = Math.ceil(buckets / pageBuckets);
  return {
    id: cas.id,
    kind: cas.kind,
    method: cas.method,
    path: cas.path,
    status,
    headers: {},
    bodyBase64: '',
    ms,
    exclu: true,
    excluRaison: cas.excluRaison,
    timeoutMs: plafond,
    ...(complet ? {} : { truncated: true, note: arret }),
    sonde: {
      schema: 'campaign-v1/agg-sonde',
      cap_ms: plafond,
      complete: complet,
      stopped_by: arret,
      first_byte_ms: premierOctet,
      bytes: octets,
      buckets,
      page_buckets: pageBuckets,
      pages,
      ms_per_page: pages > 0 ? Math.round(ms / pages) : null,
    },
  };
}

/** Rejoue tout le catalogue contre une API et rend la capture complète. */
export async function rejouer(api, cas, options = {}) {
  const { smoke = false, identifiants = {}, deadlineMs = 240000, label = 'pile' } = options;
  const captures = [];

  // Jeton de banc commun : un seul job actif par utilisateur, sauf pour
  // BACKEND_TOKEN_USER (`processStream.ts:513`). C'est le compte nommé du banc.
  const auth = await http(api, {
    method: 'POST',
    path: `${API_PATH}/auth`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: identifiants.user, password: identifiants.password }),
  });
  let token = null;
  try {
    token = JSON.parse(auth.body.toString('utf8')).access_token || null;
  } catch {
    token = null;
  }
  const casAuth = cas.find((item) => item.kind === 'auth');
  if (casAuth) {
    const capture = capturer({ ...casAuth, path: casAuth.path, method: casAuth.method }, auth);
    // Jetons et dates d'expiration : jamais écrits, jamais comparés.
    capture.bodyBase64 = '';
    captures.push(capture);
  }
  if (!token) {
    throw new Error(
      `authentification refusée sur ${label} (${auth.status}) : vérifier BENCH_TOKEN_USER/BENCH_TOKEN_PASSWORD dans packages/engine-bench/.env`,
    );
  }

  for (const entree of cas) {
    if (entree.kind === 'auth') continue;
    if (entree.flux === 'scroll') {
      captures.push(...(await jouerScroll(api, entree)));
      continue;
    }
    if (entree.flux === 'bulk' || entree.flux === 'bulk-profil') {
      captures.push(...(await jouerBulk(api, entree, { token, deadlineMs, nomFichier: `${entree.id}.csv` })));
      continue;
    }
    if (entree.flux === 'bulk-concurrent') {
      const jobs = Array.from({ length: entree.jobs || 2 }, (_, index) =>
        jouerBulk(api, { ...entree, id: `${entree.id}_j${index + 1}` }, { token, deadlineMs, nomFichier: `concurrent-${index + 1}.csv` }),
      );
      for (const groupe of await Promise.all(jobs)) captures.push(...groupe);
      continue;
    }
    captures.push(...(await jouerCas(api, entree, { token })));
  }

  return {
    stack: label,
    capturedAt: new Date().toISOString(),
    api,
    smoke,
    cases: captures,
  };
}

/**
 * Relit le rapport de `campaign/temoins-28M.mjs`. Un schéma inconnu ou un
 * témoin sans UID rend le rejeu ininterprétable : on refuse plutôt que de
 * rejouer un identifiant qui ne désigne personne.
 */
export function lireTemoins(chemin) {
  const rapport = JSON.parse(readFileSync(chemin, 'utf8'));
  if (!rapport || rapport.schema !== 'bench.temoins.v1') {
    throw new Error(`${chemin} : schéma inattendu (${rapport && rapport.schema})`);
  }
  const manquants = (rapport.recherches || []).filter((entree) => !entree.uid);
  if (manquants.length > 0) {
    throw new Error(`${chemin} : témoin(s) sans UID : ${manquants.map((entree) => `${entree.nom} ${entree.prenoms}`).join(', ')}`);
  }
  return rapport;
}

function parseArgs(argv) {
  const args = { local: false, smoke: false, api: null, label: null, out: null, logs: [], deadlineMs: 240000, env: null, temoins: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--local') args.local = true;
    else if (token === '--smoke') args.smoke = true;
    else if (token === '--api') args.api = argv[++i];
    else if (token === '--label') args.label = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--profil') args.profil = argv[++i];
    else if (token === '--temoins') args.temoins = argv[++i];
    else if (token === '--es-api') args.esApi = argv[++i];
    else if (token === '--surch-api') args.surchApi = argv[++i];
    else if (token === '--env') args.env = argv[++i];
    else if (token === '--docker-logs') args.logs.push(argv[++i]);
    else if (token === '--deadline') args.deadlineMs = Number(argv[++i]) * 1000;
    else if (token === '--sonde-agg') args.sondeAgg = true;
    else if (token === '--cap-ms') args.capMs = Number(argv[++i]);
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.out) throw new Error('--out est requis');
  if (args.sondeAgg && !args.api) throw new Error('--sonde-agg exige --api <url>');
  if (!args.local && !args.api) throw new Error('--local ou --api <url> est requis');
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`replay.mjs : ${error.message}`);
    console.error('usage : node replay.mjs --local [--smoke] [--temoins <json>] --out <dir> | --api <url> --label <nom> --out <dir> | --sonde-agg --api <url> --out <json> [--cap-ms N]');
    process.exit(2);
  }

  // run-d : sonde de l'agrégat non borné (pas de jeton : /agg est public).
  if (args.sondeAgg) {
    const cas = { ...CAS_SONDE_AGG, ...(Number.isFinite(args.capMs) && args.capMs > 0 ? { timeoutMs: args.capMs } : {}) };
    const capture = await jouerSondeAgg(args.api, cas, { pageBuckets: AGG_PAGE_COMPOSITE });
    const sortie = { ...capture.sonde, case: cas.id, method: cas.method, path: cas.path, status: capture.status, ms: capture.ms, label: args.label || null,
      note: 'unbounded composite aggregation (sex x lastName, whole corpus): probe capped, reported only, never compared and never a gate' };
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(sortie, null, 2)}\n`);
    console.log(`replay.mjs : sonde ${cas.id} — statut ${capture.status}, ${sortie.buckets} bucket(s), ${sortie.pages} page(s), ${sortie.ms_per_page ?? '?'} ms/page, ${sortie.complete ? 'complète' : sortie.stopped_by}`);
    process.exit(capture.status > 0 ? 0 : 1);
  }

  const env = lireEnv(args.env || join(ICI, '.env'));
  const identifiants = { user: env.BENCH_TOKEN_USER, password: env.BENCH_TOKEN_PASSWORD };
  if (!identifiants.user || !identifiants.password) {
    console.error('replay.mjs : BENCH_TOKEN_USER/BENCH_TOKEN_PASSWORD absents (lancer ./stack.sh env)');
    process.exit(2);
  }

  let temoins = null;
  if (args.temoins) {
    try {
      temoins = lireTemoins(args.temoins);
    } catch (error) {
      console.error(`replay.mjs : ${error.message}`);
      process.exit(2);
    }
    const premier = temoins.recherches[0];
    console.log(`replay.mjs : témoins à l'échelle (id_get → ${premier.uid}, ${temoins.documents} documents lus)`);
  }

  const cas = args.profil ? casDepuisProfil(JSON.parse(readFileSync(args.profil, 'utf8'))) : casDeBase({ smoke: args.smoke, temoins });
  if (args.profil) {
    cas.unshift(...casDeBase({ smoke: true, temoins }).filter((item) => item.kind === 'auth'));
  }
  mkdirSync(args.out, { recursive: true });

  const esApi = args.esApi || 'http://127.0.0.1:18080';
  const surchApi = args.surchApi || 'http://127.0.0.1:18081';
  const depuis = new Date().toISOString();
  const passes = [];

  const jouer = async (api, label, dossier) => {
    const capture = await rejouer(api, cas, {
      smoke: args.smoke,
      identifiants,
      deadlineMs: args.deadlineMs,
      label,
    });
    mkdirSync(join(args.out, dossier), { recursive: true });
    writeFileSync(join(args.out, dossier, 'capture.json'), `${JSON.stringify(capture, null, 2)}\n`);
    passes.push({ label, dossier, capture });
    console.log(`replay.mjs : ${label} — ${capture.cases.length} cas capturés`);
    return capture;
  };

  let ok = true;
  let causes = null;
  const avertissements = [];
  if (args.local) {
    const es1 = await jouer(esApi, 'es', 'es-1');
    const es2 = await jouer(esApi, 'es', 'es-2');
    const surch = await jouer(surchApi, 'surch', 'surch');

    const stabilite = compareCaptures(es1, es2);
    const parite = compareCaptures(es1, surch);
    writeFileSync(join(args.out, 'stabilite.json'), `${JSON.stringify(stabilite, null, 2)}\n`);
    writeFileSync(join(args.out, 'parite.json'), `${JSON.stringify(parite, null, 2)}\n`);
    console.log(`\n== stabilité (deux passages ES)\n${formatReport(stabilite)}`);
    console.log(`\n== parité (ES -> surch)\n${formatReport(parite)}`);

    // Chaque écart de parité est classé sur pièce : un même statut et un même
    // corps des deux côtés est un défaut interne au backend de référence, un
    // statut ou un corps différent est un écart ES/surch. Rien n'est fondu.
    const parId = (capture) => new Map(capture.cases.map((item) => [item.id, item]));
    const coteEs = parId(es1);
    const coteSurch = parId(surch);
    causes = { ecartEsSurch: [], defautIdentique: [], coherenceIdentique: [], coherenceDivergente: [] };
    for (const echec of parite.failures) {
      const a = coteEs.get(echec.id);
      const b = coteSurch.get(echec.id);
      const memesOctets = Boolean(a && b) && a.status === b.status && a.bodyBase64 === b.bodyBase64;
      const entree = { id: echec.id, category: echec.category, message: echec.message };
      if (echec.category.startsWith('coherence.')) {
        (memesOctets ? causes.coherenceIdentique : causes.coherenceDivergente).push(entree);
      } else if (memesOctets) {
        causes.defautIdentique.push(entree);
      } else {
        causes.ecartEsSurch.push(entree);
      }
    }
    console.log('\n== classement des écarts de parité');
    for (const [cle, liste] of Object.entries(causes)) {
      console.log(`  ${cle} : ${liste.length}`);
      for (const item of liste) console.log(`    - ${item.id} (${item.category}) ${item.message.slice(0, 160)}`);
    }
    ok = stabilite.ok && parite.ok;
  } else {
    const capture = await jouer(args.api, args.label || 'api', args.label || 'api');
    writeFileSync(join(args.out, 'capture.json'), `${JSON.stringify(capture, null, 2)}\n`);
    // Mode de capture : `ok` ne dit que « chaque cas a répondu ». Aucun verdict
    // de parité n'est rendu ici, et le résumé le dit (revue finale §3-C).
    ok = capture.cases.every((item) => item.status > 0);
    const message =
      'mode capture (--api) : ok vaut « chaque cas a répondu », aucun verdict de parité — comparer ensuite par compare.mjs';
    avertissements.push(message);
    console.log(`replay.mjs : ${message}`);
  }

  let journaux = null;
  if (args.logs.length) {
    // Barrière des journaux : `docker logs` en échec bloque, et toute clé
    // `*Error` du journal JSON compte, hors résolution d'alias (journaux.mjs).
    journaux = bilanJournaux({ conteneurs: args.logs, depuis });
    if (!journaux.ok) ok = false;
    console.log(`\n== journaux backend\n${formatBilan(journaux)}`);
  } else {
    // Sans `--docker-logs`, la barrière des journaux n'est pas exercée. Le trou
    // est dit à l'écran et dans `resume.json`, jamais tu (revue finale §3-C).
    const message = 'aucun --docker-logs : barrière des journaux NON exercée';
    avertissements.push(message);
    console.log(`\n== journaux backend\nreplay.mjs : ${message}`);
  }

  const resume = {
    schema: 'bench.replay.v1',
    generatedAt: new Date().toISOString(),
    mode: args.local ? 'local' : 'api',
    smoke: args.smoke,
    profil: args.profil || null,
    temoins: temoins ? { fichier: args.temoins, documents: temoins.documents, uid: temoins.recherches[0].uid } : null,
    cas: cas.length,
    passes: passes.map(({ label, dossier, capture }) => ({
      label,
      dossier,
      cas: capture.cases.length,
      statuts: capture.cases.reduce((acc, item) => {
        acc[item.status] = (acc[item.status] || 0) + 1;
        return acc;
      }, {}),
      exclus: capture.cases.filter((item) => item.exclu).length,
    })),
    journaux,
    causes,
    avertissements,
    ok,
  };
  writeFileSync(join(args.out, 'resume.json'), `${JSON.stringify(resume, null, 2)}\n`);
  console.log(`\nreplay.mjs : ${ok ? 'ok' : 'ÉCHEC'} — sortie ${args.out}`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
