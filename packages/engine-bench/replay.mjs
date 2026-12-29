#!/usr/bin/env node
// Rejeu de la vraie API `deces-backend` sur les deux piles (lot 4 du plan).
//
//   node replay.mjs --local [--smoke] --out "$OUT/api-10k"
//   node replay.mjs --api http://127.0.0.1:18081 --label surch --out <dir>
//   node replay.mjs --local --profil "$OUT/profil.json" --out <dir>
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
// invariants. Les cas marqués `secret` (jeton) ne sont jamais écrits.
//
// Sortie : 0 si stabilité et parité tiennent, 1 sinon, 2 en cas d'erreur d'usage.
// Aucun écart n'est masqué : le rapport nomme le cas, le chemin et l'octet.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { casDeBase, casDepuisProfil, csvBulk } from './cas.mjs';
import { compareCaptures, formatReport } from './compare.mjs';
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

async function http(base, { method = 'GET', path, headers = {}, body, timeoutMs = 120000 }) {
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
  for (const cle of ['control', 'scroll', 'exclu', 'excluRaison', 'erreurAttendue', 'invariants', 'echecAttendu', 'inacheve']) {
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
  const reponse = await http(api, { method: cas.method, path: cas.path, headers: entetes, body: cas.body });
  return [capturer({ ...cas, ...requete }, reponse)];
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

function parseArgs(argv) {
  const args = { local: false, smoke: false, api: null, label: null, out: null, logs: [], deadlineMs: 240000, env: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--local') args.local = true;
    else if (token === '--smoke') args.smoke = true;
    else if (token === '--api') args.api = argv[++i];
    else if (token === '--label') args.label = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--profil') args.profil = argv[++i];
    else if (token === '--es-api') args.esApi = argv[++i];
    else if (token === '--surch-api') args.surchApi = argv[++i];
    else if (token === '--env') args.env = argv[++i];
    else if (token === '--docker-logs') args.logs.push(argv[++i]);
    else if (token === '--deadline') args.deadlineMs = Number(argv[++i]) * 1000;
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.out) throw new Error('--out est requis');
  if (!args.local && !args.api) throw new Error('--local ou --api <url> est requis');
  return args;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`replay.mjs : ${error.message}`);
    console.error('usage : node replay.mjs --local [--smoke] --out <dir> | --api <url> --label <nom> --out <dir>');
    process.exit(2);
  }

  const env = lireEnv(args.env || join(ICI, '.env'));
  const identifiants = { user: env.BENCH_TOKEN_USER, password: env.BENCH_TOKEN_PASSWORD };
  if (!identifiants.user || !identifiants.password) {
    console.error('replay.mjs : BENCH_TOKEN_USER/BENCH_TOKEN_PASSWORD absents (lancer ./stack.sh env)');
    process.exit(2);
  }

  const cas = args.profil ? casDepuisProfil(JSON.parse(readFileSync(args.profil, 'utf8'))) : casDeBase({ smoke: args.smoke });
  if (args.profil) {
    cas.unshift(...casDeBase({ smoke: true }).filter((item) => item.kind === 'auth'));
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
