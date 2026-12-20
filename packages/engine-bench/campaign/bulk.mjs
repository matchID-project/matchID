#!/usr/bin/env node
// Ingestion concurrente au profil de production (tâche B7 du plan
// `global-campaign-v1.md`). `fair-ab.sh:3515` envoie des `_bulk` SÉRIE de
// 10 000 documents ; la production fait l'inverse : le dataprep mensuel écrit
// avec `ES_THREADS=30` et `ES_CHUNK=500`, soit jusqu'à 30 requêtes `_bulk` en
// vol de 500 actions (`dataprep-monthly.yml:36-43`,
// `packages/dataprep-backend/Makefile:93`, `conf/connectors/connectors.yml:16-19`,
// `code/recipes.py:1225`). Ce script reproduit ce profil côté matchID.
//
//   node campaign/bulk.mjs --url http://127.0.0.1:19200 --index deces \
//     --corpus "$BENCH_CACHE/campaign-v1/deces-28M.ndjson.zst" \
//     --docs 500 --concurrency 30 --mapping "$MAPPING" \
//     --settings '{"refresh_interval":"30s","number_of_replicas":0}' \
//     --expect 28917511 --recreate --out "$OUT/bulk-es.json"
//
// Le corpus est en forme `_bulk` (ligne d'action, ligne de document) ; il n'est
// jamais décompressé en entier : `zstd -dc` est lu en flux (`gzip -dc` pour la
// tranche de 10 000, fichier nu accepté pour les tests), et les lignes
// d'action sont réécrites en `{"index":{"_index":…,"_id":…}}` pour viser
// l'index demandé sans toucher aux documents.
//
// Les `--concurrency` ouvriers partagent UNE file ; la file est bornée à
// `2 × concurrency` lots, ce qui suspend la lecture du flux au-delà (mémoire
// bornée : un lot de 500 documents pèse quelques centaines de Ko).
//
// Erreurs : une erreur réseau, un 429 ou un 5xx est rejoué jusqu'à 3 fois
// (attentes 1, 2, 4 s, surchargées par `--backoff-ms` dans les tests) ; au-delà
// c'est un **échec dur**, compté. Un item en erreur dans une réponse 200 n'est
// PAS rejoué : il est compté en `item_errors` (le profil de production ne le
// rejoue pas non plus, `recipes.py:799`).
//
// Fin : `_refresh` puis `_count` qui doit valoir `--expect`, sinon sortie 1.
// Le rapport JSON (`bench.bulk.v1`) porte docs, item_errors, hard_failures,
// retries, wall_s, docs/s, latences de requête p50/p95/max et max in flight.
//
// Sortie : 0 si le compte est exact, 1 sinon, 2 en cas d'erreur d'usage.

import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const DEFAUTS = {
  index: 'deces',
  docs: 500,
  concurrency: 30,
  workers: 1,
  maxBytes: 0,
  retries: 3,
  backoffMs: '1000,2000,4000',
  timeoutS: 300,
  settings: '{"refresh_interval":"30s","number_of_replicas":0}',
};

function parseArgs(argv) {
  const args = {
    url: null,
    index: DEFAUTS.index,
    corpus: null,
    docs: DEFAUTS.docs,
    concurrency: DEFAUTS.concurrency,
    workers: DEFAUTS.workers,
    maxBytes: DEFAUTS.maxBytes,
    retries: DEFAUTS.retries,
    mapping: null,
    settings: DEFAUTS.settings,
    restoreSettings: null,
    expect: null,
    out: null,
    recreate: false,
    reuse: false,
    backoffMs: DEFAUTS.backoffMs,
    timeoutS: DEFAUTS.timeoutS,
    itemRetries: 3,
    ingestOrder: 'concurrent',
    countPollMaxS: 60,
    countPollMs: 1000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--url') args.url = argv[++i];
    else if (token === '--index') args.index = argv[++i];
    else if (token === '--corpus') args.corpus = argv[++i];
    else if (token === '--docs') args.docs = Number(argv[++i]);
    else if (token === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (token === '--workers') args.workers = Number(argv[++i]);
    else if (token === '--max-bytes') args.maxBytes = Number(argv[++i]);
    else if (token === '--mapping') args.mapping = argv[++i];
    else if (token === '--settings') args.settings = argv[++i];
    else if (token === '--restore-settings') args.restoreSettings = argv[++i];
    else if (token === '--expect') args.expect = Number(argv[++i]);
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--backoff-ms') args.backoffMs = argv[++i];
    else if (token === '--timeout-s') args.timeoutS = Number(argv[++i]);
    else if (token === '--retries') args.retries = Number(argv[++i]);
    else if (token === '--item-retries') args.itemRetries = Number(argv[++i]);
    else if (token === '--ingest-order') args.ingestOrder = argv[++i];
    else if (token === '--count-poll-max-s') args.countPollMaxS = Number(argv[++i]);
    else if (token === '--count-poll-ms') args.countPollMs = Number(argv[++i]);
    else if (token === '--recreate') args.recreate = true;
    else if (token === '--reuse') args.reuse = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  for (const requis of ['url', 'corpus', 'out']) {
    if (!args[requis]) throw new Error(`--${requis} est requis`);
  }
  if (!Number.isFinite(args.expect) || args.expect < 0) throw new Error('--expect est requis (nombre de documents attendu)');
  if (!Number.isInteger(args.docs) || args.docs < 1) throw new Error('--docs doit être un entier ≥ 1');
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error('--concurrency doit être un entier ≥ 1');
  if (!Number.isInteger(args.workers) || args.workers < 1) throw new Error('--workers doit être un entier ≥ 1');
  if (!Number.isInteger(args.maxBytes) || args.maxBytes < 0) throw new Error('--max-bytes doit être un entier ≥ 0');
  if (args.restoreSettings !== null) {
    const parsedRestore = JSON.parse(args.restoreSettings);
    if (!parsedRestore || typeof parsedRestore !== 'object' || Array.isArray(parsedRestore)) {
      throw new Error('--restore-settings doit être un objet JSON');
    }
  }
  // Un nombre de rejeux non entier rendrait la boucle d'envoi muette : aucune
  // requête partie, aucun compte, un rapport à zéro qui passerait pour un succès.
  if (!Number.isInteger(args.retries) || args.retries < 0) throw new Error('--retries doit être un entier ≥ 0');
  if (!Number.isInteger(args.itemRetries) || args.itemRetries < 0) throw new Error('--item-retries doit être un entier ≥ 0');
  // P4 exige un seul moteur ingérant à la fois : le mode est déclaré, jamais deviné.
  if (!['sequential', 'concurrent'].includes(args.ingestOrder)) {
    throw new Error("--ingest-order doit valoir « sequential » (un moteur à la fois, profil P4) ou « concurrent »");
  }
  if (!Number.isFinite(args.countPollMaxS) || args.countPollMaxS < 0) throw new Error('--count-poll-max-s doit être ≥ 0');
  if (!Number.isFinite(args.countPollMs) || args.countPollMs < 0) throw new Error('--count-poll-ms doit être ≥ 0');
  if (args.recreate && args.reuse) throw new Error('--recreate et --reuse sont exclusifs');
  if (!args.recreate && !args.reuse) {
    throw new Error("choisir --recreate (index supprimé puis recréé) ou --reuse (index existant conservé) : aucune supposition destructive");
  }
  args.url = args.url.replace(/\/$/, '');
  return args;
}

/** Attentes de rejeu, en millisecondes (`--backoff-ms` pour les tests). */
function attentes(backoffMs, essais) {
  const liste = String(backoffMs)
    .split(',')
    .map((valeur) => Number(valeur))
    .filter((valeur) => Number.isFinite(valeur) && valeur >= 0);
  if (liste.length === 0) return Array.from({ length: essais }, () => 0);
  return Array.from({ length: essais }, (_, index) => liste[Math.min(index, liste.length - 1)]);
}

const dormir = (ms) => (ms > 0 ? new Promise((fini) => setTimeout(fini, ms)) : Promise.resolve());

/**
 * Corps de création d'index : le mapping fourni, dont les `settings.index` sont
 * surchargés par `--settings` (les mêmes valeurs qu'en production,
 * `deces_index.yml:9-10`).
 */
export function corpsCreation(mapping, settingsJson) {
  const mappingJson = mapping || {};
  const surcharges = JSON.parse(settingsJson || '{}');
  const indexExistant = (mappingJson.settings && mappingJson.settings.index) || {};
  const corps = {
    settings: {
      ...(mappingJson.settings || {}),
      index: { ...indexExistant, ...surcharges },
    },
  };
  if (mappingJson.mappings) corps.mappings = mappingJson.mappings;
  return corps;
}

async function http(url, { method = 'GET', body, timeoutS = DEFAUTS.timeoutS, headers = {} }) {
  const init = { method, signal: AbortSignal.timeout(timeoutS * 1000), headers: { ...headers } };
  if (body !== undefined) init.body = body;
  const reponse = await fetch(url, init);
  const texte = await reponse.text();
  return { status: reponse.status, texte, ok: reponse.ok };
}

/** Prépare l'index : `--recreate` le supprime, `--reuse` le garde tel quel. */
async function preparerIndex(args, rapport) {
  const entete = await http(`${args.url}/${args.index}`, { method: 'HEAD', timeoutS: args.timeoutS });
  const existe = entete.status === 200;
  if (existe && args.reuse) {
    rapport.index_created = false;
    rapport.index_reused = true;
    return;
  }
  if (existe) {
    const supprime = await http(`${args.url}/${args.index}`, { method: 'DELETE', timeoutS: args.timeoutS });
    if (!supprime.ok) throw new Error(`suppression de l'index ${args.index} impossible (${supprime.status}) : ${supprime.texte.slice(0, 200)}`);
    rapport.index_deleted = true;
  }
  const mapping = args.mapping ? JSON.parse(readFileSync(args.mapping, 'utf8')) : null;
  const corps = corpsCreation(mapping, args.settings);
  const creation = await http(`${args.url}/${args.index}`, {
    method: 'PUT',
    timeoutS: args.timeoutS,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corps),
  });
  if (!creation.ok) throw new Error(`création de l'index ${args.index} impossible (${creation.status}) : ${creation.texte.slice(0, 400)}`);
  rapport.index_created = true;
  rapport.mapping = args.mapping || null;
  rapport.settings = corps.settings.index;
}

/**
 * Flux de lignes du corpus : `zstd -dc` / `gzip -dc` en sous-processus, ou le
 * fichier nu. La décompression est un flux : rien n'est matérialisé sur disque.
 */
function ouvrirFlux(chemin) {
  const extension = extname(chemin).toLowerCase();
  const decompresseur = extension === '.zst' ? 'zstd' : extension === '.gz' ? 'gzip' : null;
  if (!decompresseur) {
    return { flux: createReadStream(chemin, { highWaterMark: 1024 * 1024 }), enfant: null, erreur: () => '' };
  }
  const enfant = spawn(decompresseur, ['-dc', chemin], { stdio: ['ignore', 'pipe', 'pipe'] });
  let erreur = '';
  let codeSortie = null;
  const finEnfant = new Promise((resolve) => {
    enfant.once('close', (code) => {
      codeSortie = code;
      resolve(code);
    });
  });
  enfant.stderr.on('data', (morceau) => {
    erreur += morceau;
  });
  enfant.on('error', (cause) => {
    erreur += String(cause.message || cause);
  });
  return { flux: enfant.stdout, enfant, erreur: () => erreur, finEnfant, codeSortie: () => codeSortie };
}

/**
 * Lit le corpus par blocs de `Buffer` (évite le surcoût `readline` sur 28,9 M
 * de lignes) et rend des lots de `docs` paires (action, document), bornés aussi
 * par `maxBytes` si > 0. L'action est réécrite vers `_index` = index visé.
 * Quand l'action porte déjà `_id`, la ligne document n'est pas re-parsée.
 */
export async function* lotsDuCorpus(chemin, { index, docs, maxBytes = 0 }) {
  const { flux, enfant, erreur, finEnfant, codeSortie } = ouvrirFlux(chemin);
  const indexJson = JSON.stringify(index);
  const enteteSansId = `{"index":{"_index":${indexJson}}}`;
  const prefixeAvecId = `{"index":{"_index":${indexJson},"_id":`;
  let numero = 0;
  let action = null;
  let lot = [];
  let docsLot = 0;
  let bytesLot = 0;
  let actions = 0;
  let documents = 0;
  let vides = 0;
  let reste = '';

  const jeter = () => {
    if (enfant && enfant.exitCode === null) enfant.kill('SIGTERM');
    flux.destroy();
  };

  const traiterLigne = (brute) => {
    const ligne = brute.trim();
    if (ligne === '') {
      vides += 1;
      return null;
    }
    if (action === null) {
      action = JSON.parse(ligne);
      return null;
    }
    const operation = action.index || action.create || action;
    let identifiant = operation._id;
    if (identifiant === undefined) {
      const document = JSON.parse(ligne);
      identifiant = document.UID;
    }
    const entete = identifiant === undefined ? enteteSansId : `${prefixeAvecId}${JSON.stringify(identifiant)}}}`;
    const paireBytes = Buffer.byteLength(entete, 'utf8') + Buffer.byteLength(ligne, 'utf8') + 2;
    let aEmettre = null;
    if (maxBytes > 0 && docsLot > 0 && bytesLot + paireBytes > maxBytes) {
      aEmettre = { ndjson: `${lot.join('\n')}\n`, docs: docsLot, bytes: bytesLot };
      lot = [];
      docsLot = 0;
      bytesLot = 0;
    }
    lot.push(entete, ligne);
    docsLot += 1;
    bytesLot += paireBytes;
    actions += 1;
    documents += 1;
    numero += 1;
    action = null;
    if (docsLot === docs && aEmettre === null) {
      aEmettre = { ndjson: `${lot.join('\n')}\n`, docs: docsLot, bytes: bytesLot };
      lot = [];
      docsLot = 0;
      bytesLot = 0;
    }
    return aEmettre;
  };

  try {
    flux.setEncoding('utf8');
    for await (const morceau of flux) {
      reste += morceau;
      let debut = 0;
      for (;;) {
        const fin = reste.indexOf('\n', debut);
        if (fin === -1) break;
        const emettre = traiterLigne(reste.slice(debut, fin));
        debut = fin + 1;
        if (emettre) yield emettre;
      }
      if (debut > 0) reste = reste.slice(debut);
    }
    if (reste.length > 0) {
      const emettre = traiterLigne(reste);
      if (emettre) yield emettre;
      reste = '';
    }
    // Une action orpheline à la fin du flux n'est pas un document : elle est
    // signalée, jamais indexée en silence.
    const orpheline = action !== null;
    if (docsLot > 0) yield { ndjson: `${lot.join('\n')}\n`, docs: docsLot, bytes: bytesLot, dernier: true };
    if (enfant) {
      const code = codeSortie() !== null ? codeSortie() : await finEnfant;
      if (code !== null && code !== 0) {
        throw new Error(`${chemin} : décompression en échec (code ${code}) ${(erreur() || '').slice(0, 300)}`);
      }
    }
    yield { fin: true, actions, documents, vides, orpheline, paires: numero };
  } finally {
    jeter();
  }
}

function percentile(triees, centile) {
  if (triees.length === 0) return null;
  const rang = Math.min(triees.length - 1, Math.ceil((centile / 100) * triees.length) - 1);
  return Math.round(triees[rang] * 100) / 100;
}

/**
 * Paires (action, document) d'un lot déjà sérialisé : c'est ce qui permet de
 * rejouer **un seul** document refusé par un 429 d'item (R14).
 */
const pairesDe = (ndjson) => {
  const lignes = ndjson.split('\n').filter((ligne) => ligne !== '');
  const paires = [];
  for (let rang = 0; rang + 1 < lignes.length; rang += 2) paires.push([lignes[rang], lignes[rang + 1]]);
  return paires;
};

/**
 * Extrait les items en échec en ne lisant que `errors` et `items[].status`
 * (et `error` s'il est présent pour la raison).
 */
function extraireEchecsItems(corps, mappingRangs = null, essais = null) {
  if (corps?.errors === false || !Array.isArray(corps?.items)) return [];
  const echecs = [];
  corps.items.forEach((item, rang) => {
    const resultat = item?.index || item?.create || item?.update || item?.delete || item || {};
    const statut = typeof resultat.status === 'number'
      ? resultat.status
      : (typeof item?.status === 'number' ? item.status : null);
    if (!resultat.error && !(statut !== null && statut >= 400)) return;
    const entree = {
      rang: mappingRangs ? (mappingRangs[rang]?.rang ?? rang) : rang,
      statut,
      type: resultat.error?.type || null,
      raison: String(resultat.error?.reason || '').slice(0, 200),
    };
    if (essais !== null) entree.essais = essais;
    echecs.push(entree);
  });
  return echecs;
}

/**
 * Rejoue les items 429/5xx d'une réponse 200, document par document, dans la
 * limite de `--item-retries`. Ce qui reste en échec au bout du compte est un
 * `item_error` ; ce qui est rejoué avec succès ne l'est pas.
 */
async function rejouerItems(args, lot, echecs, compteurs, attenteListe) {
  let restants = echecs;
  const paires = pairesDe(lot.ndjson);
  const url = `${args.url}/_bulk`;
  for (let tour = 1; tour <= args.itemRetries && restants.length > 0; tour += 1) {
    const transitoires = restants.filter((echec) => echec.statut === 429 || (typeof echec.statut === 'number' && echec.statut >= 500));
    if (transitoires.length === 0) break;
    await dormir(attenteListe[Math.min(tour - 1, attenteListe.length - 1)]);
    compteurs.item_retries += 1;
    const corpsRejeu = transitoires
      .map((echec) => paires[echec.rang])
      .filter((paire) => Array.isArray(paire))
      .map((paire) => `${paire[0]}\n${paire[1]}`)
      .join('\n');
    let reponse;
    try {
      reponse = await http(url, {
        method: 'POST',
        timeoutS: args.timeoutS,
        headers: { 'content-type': 'application/x-ndjson' },
        body: `${corpsRejeu}\n`,
      });
    } catch {
      continue;
    }
    let corps;
    try {
      corps = JSON.parse(reponse.texte);
    } catch {
      continue;
    }
    if (!reponse.ok) continue;
    if (corps.errors === false) {
      restants = restants.filter((echec) => !transitoires.includes(echec));
      continue;
    }
    if (!Array.isArray(corps.items)) continue;
    const encore = extraireEchecsItems(corps, transitoires, tour + 1);
    // Les items refusés pour une autre raison qu'un 429/5xx ne sont jamais
    // rejoués : ils restent dans l'attente.
    const definitifs = restants.filter((echec) => !transitoires.includes(echec));
    restants = [...definitifs, ...encore];
  }
  return restants;
}

/** Envoie un lot, avec rejeu borné sur erreur réseau, 429 et 5xx. */
async function envoyer(args, lot, compteurs, latences, attenteListe) {
  const url = `${args.url}/_bulk`;
  for (let essai = 0; essai <= args.retries; essai += 1) {
    if (essai > 0) {
      compteurs.retries += 1;
      await dormir(attenteListe[Math.min(essai - 1, attenteListe.length - 1)]);
    }
    const demarre = Date.now();
    let reponse;
    try {
      reponse = await http(url, {
        method: 'POST',
        timeoutS: args.timeoutS,
        headers: { 'content-type': 'application/x-ndjson' },
        body: lot.ndjson,
      });
    } catch (cause) {
      if (essai === args.retries) {
        compteurs.hard_failures += 1;
        compteurs.docs_perdus += lot.docs;
        compteurs.erreurs.push({ docs: lot.docs, essais: essai + 1, cause: String(cause.message || cause).slice(0, 200) });
        return;
      }
      continue;
    }
    latences.push(Date.now() - demarre);
    const transitoire = reponse.status === 429 || reponse.status >= 500;
    if (transitoire && essai < args.retries) continue;
    if (transitoire || !reponse.ok) {
      compteurs.hard_failures += 1;
      compteurs.docs_perdus += lot.docs;
      compteurs.erreurs.push({
        docs: lot.docs,
        essais: essai + 1,
        statut: reponse.status,
        message: reponse.texte.slice(0, 200),
      });
      return;
    }
    let corps;
    try {
      corps = JSON.parse(reponse.texte);
    } catch {
      compteurs.hard_failures += 1;
      compteurs.docs_perdus += lot.docs;
      compteurs.erreurs.push({ docs: lot.docs, essais: essai + 1, statut: reponse.status, message: 'réponse _bulk illisible' });
      return;
    }
    compteurs.docs += lot.docs;
    if (corps.errors === false) return;
    if (!Array.isArray(corps.items)) {
      if (corps.errors === true) compteurs.item_errors += lot.docs;
      return;
    }
    // Un item 429/5xx est rejoué doc par doc (R14) ; seuls les refus qui
    // restent après rejeu sont comptés en `item_errors`.
    let echecsItems = extraireEchecsItems(corps);
    if (echecsItems.length > 0) echecsItems = await rejouerItems(args, lot, echecsItems, compteurs, attenteListe);
    compteurs.item_errors += echecsItems.length;
    for (const echec of echecsItems) {
      if (compteurs.erreurs_items.length >= 20) break;
      compteurs.erreurs_items.push({ statut: echec.statut, type: echec.type, raison: echec.raison });
    }
    return;
  }
}

/**
 * Exécute les requêtes `_bulk` via `workerCount` threads Node (`worker_threads`).
 * Les créneaux d'envoi (`concurrency` au total) sont répartis sur les ouvriers ;
 * le thread principal borne la file à `2 × concurrency` lots et agrège les
 * compteurs et latences.
 */
async function envoyerAvecWorkers(args, workerCount, compteurs, latences, attenteListe) {
  const selfPath = fileURLToPath(import.meta.url);
  const workers = [];
  const slotsLibres = [];
  const attentesSlot = [];
  let erreurWorker = null;
  let enVol = 0;
  let maxEnVol = 0;
  let flux = null;

  const wakeSlot = () => {
    const f = attentesSlot.shift();
    if (f) f();
  };

  for (let w = 0; w < workerCount; w += 1) {
    const worker = new Worker(selfPath, {
      workerData: {
        mode: 'bulk-worker',
        args: {
          url: args.url,
          retries: args.retries,
          itemRetries: args.itemRetries,
          timeoutS: args.timeoutS,
          backoffMs: args.backoffMs,
        },
        attenteListe,
      },
    });
    workers.push(worker);
    worker.on('message', (msg) => {
      if (msg.type === 'result') {
        enVol -= 1;
        compteurs.docs += msg.compteurs.docs;
        compteurs.item_errors += msg.compteurs.item_errors;
        compteurs.hard_failures += msg.compteurs.hard_failures;
        compteurs.retries += msg.compteurs.retries;
        compteurs.item_retries += msg.compteurs.item_retries;
        compteurs.docs_perdus += msg.compteurs.docs_perdus;
        for (const e of msg.compteurs.erreurs) {
          if (compteurs.erreurs.length >= 20) break;
          compteurs.erreurs.push(e);
        }
        for (const e of msg.compteurs.erreurs_items) {
          if (compteurs.erreurs_items.length >= 20) break;
          compteurs.erreurs_items.push(e);
        }
        for (const l of msg.latences) latences.push(l);
        slotsLibres.push({ worker, slotId: msg.slotId });
        wakeSlot();
      }
    });
    worker.on('error', (err) => {
      erreurWorker = err;
      while (attentesSlot.length > 0) wakeSlot();
    });
    worker.on('exit', (code) => {
      if (code !== 0 && !erreurWorker) {
        erreurWorker = new Error(`worker bulk arrêté avec code ${code}`);
        while (attentesSlot.length > 0) wakeSlot();
      }
    });
  }

  for (let s = 0; s < args.concurrency; s += 1) {
    slotsLibres.push({ worker: workers[s % workerCount], slotId: s });
  }

  try {
    for await (const element of lotsDuCorpus(args.corpus, { index: args.index, docs: args.docs, maxBytes: args.maxBytes })) {
      if (erreurWorker) throw erreurWorker;
      if (element.fin) {
        flux = element;
        break;
      }
      while (slotsLibres.length === 0) {
        if (erreurWorker) throw erreurWorker;
        await new Promise((resolve) => attentesSlot.push(resolve));
      }
      if (erreurWorker) throw erreurWorker;
      const slot = slotsLibres.shift();
      enVol += 1;
      if (enVol > maxEnVol) maxEnVol = enVol;
      slot.worker.postMessage({ type: 'batch', slotId: slot.slotId, lot: element });
    }
    while (slotsLibres.length < args.concurrency) {
      if (erreurWorker) throw erreurWorker;
      await new Promise((resolve) => attentesSlot.push(resolve));
    }
    if (erreurWorker) throw erreurWorker;
  } finally {
    await Promise.all(
      workers.map(async (worker) => {
        try {
          worker.postMessage({ type: 'stop' });
        } catch {
          // ignore if already exited
        }
        await worker.terminate();
      }),
    );
  }
  return { flux, maxEnVol };
}

/**
 * Ingestion complète : préparation de l'index, flux borné par `2 × concurrency`,
 * restauration optionnelle des réglages d'index, `_refresh`, contrôle de `_count`.
 */
export async function ingerer(args) {
  const effectiveWorkers = Math.min(args.workers || 1, args.concurrency);
  const loadSettingsRequested = JSON.parse(args.settings || '{}');
  const rapport = {
    schema: 'bench.bulk.v1',
    generated_at: new Date().toISOString(),
    url: args.url,
    index: args.index,
    corpus: args.corpus,
    docs_per_request: args.docs,
    concurrency: args.concurrency,
    workers: effectiveWorkers,
    max_bytes_per_request: args.maxBytes > 0 ? args.maxBytes : null,
    // Déclaré, jamais deviné : P4 exige `sequential` (un seul moteur à la fois).
    ingest_mode: args.ingestOrder,
    loader_mode: effectiveWorkers > 1 ? 'parallel-workers' : 'single-thread',
    retries_max: args.retries,
    item_retries_max: args.itemRetries,
    expect: args.expect,
    profile: `bulk: ${args.concurrency} in-flight x ${args.docs} docs, ${effectiveWorkers} worker(s)${args.maxBytes > 0 ? `, max ${args.maxBytes} B/req` : ''}`,
    load_settings: loadSettingsRequested,
    restored_settings: null,
    restore_settings_s: null,
  };
  await preparerIndex(args, rapport);

  const compteurs = { docs: 0, item_errors: 0, hard_failures: 0, retries: 0, item_retries: 0, docs_perdus: 0, erreurs: [], erreurs_items: [] };
  const latences = [];
  const attenteListe = attentes(args.backoffMs, args.retries);
  let maxEnVol = 0;
  let flux = null;

  const demarre = Date.now();
  if (effectiveWorkers > 1) {
    const res = await envoyerAvecWorkers(args, effectiveWorkers, compteurs, latences, attenteListe);
    flux = res.flux;
    maxEnVol = res.maxEnVol;
  } else {
    const file = [];
    const attentesFile = [];
    let place = null;
    let finFlux = false;
    let enVol = 0;

    const reveiller = () => {
      const liste = attentesFile.splice(0, attentesFile.length);
      for (const fini of liste) fini();
    };

    // Producteur : suspend la lecture du flux quand la file atteint 2 × ouvriers.
    const produire = (async () => {
      for await (const element of lotsDuCorpus(args.corpus, { index: args.index, docs: args.docs, maxBytes: args.maxBytes })) {
        if (element.fin) {
          flux = element;
          break;
        }
        while (file.length >= 2 * args.concurrency) {
          await new Promise((fini) => {
            place = fini;
          });
        }
        file.push(element);
        reveiller();
      }
    })().catch((cause) => {
      flux = { erreur: String(cause.message || cause) };
    }).finally(() => {
      finFlux = true;
      reveiller();
    });

    const ouvrier = async () => {
      for (;;) {
        while (file.length === 0) {
          if (finFlux) return;
          await new Promise((fini) => attentesFile.push(fini));
        }
        const lot = file.shift();
        if (place) {
          const fini = place;
          place = null;
          fini();
        }
        enVol += 1;
        if (enVol > maxEnVol) maxEnVol = enVol;
        try {
          await envoyer(args, lot, compteurs, latences, attenteListe);
        } finally {
          enVol -= 1;
        }
      }
    };

    await Promise.all([produire, ...Array.from({ length: args.concurrency }, ouvrier)]);
    if (flux && flux.erreur) throw new Error(`lecture du corpus : ${flux.erreur}`);
  }

  const indexationS = Math.round((Date.now() - demarre) / 100) / 10;

  if (args.restoreSettings !== null) {
    const restoreObj = JSON.parse(args.restoreSettings);
    const tRestore = Date.now();
    const restoreResp = await http(`${args.url}/${args.index}/_settings`, {
      method: 'PUT',
      timeoutS: args.timeoutS,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ index: restoreObj }),
    });
    if (!restoreResp.ok) {
      throw new Error(`restauration des réglages sur ${args.index} impossible (${restoreResp.status}) : ${restoreResp.texte.slice(0, 300)}`);
    }
    rapport.restored_settings = restoreObj;
    rapport.restore_settings_s = Math.round((Date.now() - tRestore) / 100) / 10;
  }

  const lireCompte = async () => {
    const reponse = await http(`${args.url}/${args.index}/_count`, { method: 'GET', timeoutS: args.timeoutS });
    try {
      const valeurCompte = JSON.parse(reponse.texte).count;
      return typeof valeurCompte === 'number' ? valeurCompte : null;
    } catch {
      return null;
    }
  };

  // R14 : `_count` AVANT le rafraîchissement dit ce que le moteur croit avoir,
  // et c'est souvent un compte partiel. Il est rapporté, il ne décide pas.
  const avant = await lireCompte();
  // analysis-b : `wall_s` s'arrêtait au dernier `_bulk`, AVANT ce premier
  // `_refresh` — sur B', 47 s côté surch contre 4 s côté ES, hors du débit P4
  // (1,055 annoncé, ~1,033 avec le rafraîchissement). Le débit qui compte est
  // celui d'un index CHERCHABLE : `wall_s` et `docs_per_s` incluent désormais
  // ce `_refresh` ; les valeurs d'avant restent rapportées à part.
  const debutRafraichissement = Date.now();
  const rafraichissement = await http(`${args.url}/${args.index}/_refresh`, { method: 'POST', timeoutS: args.timeoutS });
  if (!rafraichissement.ok) throw new Error(`_refresh impossible (${rafraichissement.status}) : ${rafraichissement.texte.slice(0, 200)}`);
  const rafraichissementS = Math.round((Date.now() - debutRafraichissement) / 100) / 10;
  const cherchableS = Math.round((indexationS + rafraichissementS) * 10) / 10;

  // Sondage borné : le compte final doit valoir `--expect`, mais on ne boucle
  // pas indéfiniment (une ingestion de 28,9 M docs ne se fige pas sur un
  // `_count` paresseux).
  const debutSondage = Date.now();
  let valeur = await lireCompte();
  let polls = 1;
  while (
    valeur !== args.expect &&
    args.countPollMs > 0 &&
    (Date.now() - debutSondage) / 1000 < args.countPollMaxS
  ) {
    await dormir(args.countPollMs);
    const relance = await http(`${args.url}/${args.index}/_refresh`, { method: 'POST', timeoutS: args.timeoutS });
    if (!relance.ok) break;
    valeur = await lireCompte();
    polls += 1;
  }
  const sondageS = Math.round((Date.now() - debutSondage) / 100) / 10;

  // Documents supprimés : deux moteurs ne sont comparables que si aucun n'a de
  // tombstone dans son index (R14, `parity_valid`).
  // exec-rehearsal (L2, R20) : ES rend `_all.primaries.docs.deleted` (et non
  // `_all.deleted`), et surch n'expose pas `_stats` (404) : `docs_deleted`
  // restait null sur les deux moteurs, donc `parity_valid` aussi, et P4
  // sortait OPEN sur une ingestion propre. `_cat/indices/<index>?format=json`
  // (`docs.deleted`) répond sur les deux ; `_stats/docs` reste un repli.
  const entierOuNull = (valeur) => {
    const nombre = typeof valeur === 'string' && /^\d+$/.test(valeur) ? Number(valeur) : valeur;
    return typeof nombre === 'number' && Number.isInteger(nombre) && nombre >= 0 ? nombre : null;
  };
  let docsDeleted = null;
  try {
    const cat = await http(`${args.url}/_cat/indices/${args.index}?format=json`, { method: 'GET', timeoutS: args.timeoutS });
    if (cat.ok) {
      const lignes = JSON.parse(cat.texte);
      const ligne = Array.isArray(lignes) ? lignes.find((entree) => entree?.index === args.index) : null;
      docsDeleted = entierOuNull(ligne?.['docs.deleted']);
    }
  } catch {
    docsDeleted = null;
  }
  if (docsDeleted === null) {
    try {
      const statistiques = await http(`${args.url}/${args.index}/_stats/docs`, { method: 'GET', timeoutS: args.timeoutS });
      if (statistiques.ok) {
        const corps = JSON.parse(statistiques.texte);
        docsDeleted = entierOuNull(corps?._all?.primaries?.docs?.deleted);
      }
    } catch {
      docsDeleted = null;
    }
  }
  const parityValid =
    docsDeleted === null ? null : compteurs.retries === 0 && docsDeleted === 0 && compteurs.docs_perdus === 0;

  const triees = [...latences].sort((a, b) => a - b);
  Object.assign(rapport, {
    source: {
      actions: flux ? flux.actions : null,
      documents: flux ? flux.documents : null,
      lignes_vides: flux ? flux.vides : null,
      action_orpheline: flux ? flux.orpheline : null,
    },
    docs: compteurs.docs,
    item_errors: compteurs.item_errors,
    hard_failures: compteurs.hard_failures,
    docs_perdus: compteurs.docs_perdus,
    retries: compteurs.retries,
    item_retries: compteurs.item_retries,
    docs_deleted: docsDeleted,
    parity_valid: parityValid,
    wall_s: cherchableS,
    docs_per_s: cherchableS > 0 ? Math.round((compteurs.docs / cherchableS) * 100) / 100 : null,
    wall_s_rule: 'last _bulk acknowledged + first _refresh (index searchable); before-refresh values in *_before_refresh',
    refresh_s: rafraichissementS,
    wall_s_before_refresh: indexationS,
    docs_per_s_before_refresh: indexationS > 0 ? Math.round((compteurs.docs / indexationS) * 100) / 100 : null,
    requetes: latences.length,
    request_ms: {
      count: latences.length,
      p50: percentile(triees, 50),
      p95: percentile(triees, 95),
      max: triees.length ? Math.round(triees[triees.length - 1] * 100) / 100 : null,
    },
    max_in_flight: maxEnVol,
    count_first: { value: avant, expected: args.expect, match: avant === args.expect },
    count_final: { value: valeur, expected: args.expect, match: valeur === args.expect, polls, poll_s: sondageS },
    // `count` reste le compte qui décide (compte final), pour les lecteurs
    // antérieurs (verdict.mjs).
    count: { value: valeur, expected: args.expect, match: valeur === args.expect },
    erreurs: compteurs.erreurs.slice(0, 20),
    erreurs_items: compteurs.erreurs_items,
  });

  const ok = valeur === args.expect && compteurs.hard_failures === 0;
  rapport.ok = ok;
  rapport.reason = ok
    ? 'count exact, aucun échec dur'
    : valeur !== args.expect
      ? `_count ${valeur} ≠ ${args.expect} attendu`
      : `${compteurs.hard_failures} échec(s) dur(s)`;

  mkdirSync(dirname(args.out) || '.', { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(rapport, null, 2)}\n`);
  return rapport;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    console.error(`bulk.mjs : ${cause.message}`);
    console.error(
      'usage : node bulk.mjs --url <url> --index <nom> --corpus <fichier[.zst|.gz]> --expect <N> --recreate|--reuse --out <rapport.json>' +
        ' [--docs 500] [--concurrency 30] [--workers 1] [--max-bytes 0] [--mapping <mapping.json>] [--settings <json>]' +
        ' [--restore-settings <json>] [--retries 3] [--item-retries 3]' +
        ' [--ingest-order sequential|concurrent] [--count-poll-max-s 60] [--count-poll-ms 1000] [--backoff-ms 1000,2000,4000]',
    );
    process.exit(2);
  }
  let rapport;
  try {
    rapport = await ingerer(args);
  } catch (cause) {
    console.error(`bulk.mjs : ${cause.message}`);
    process.exit(2);
  }
  console.error(
    `bulk.mjs : ${rapport.docs} docs en ${rapport.wall_s} s (${rapport.docs_per_s} docs/s, ${rapport.workers}w x ${rapport.concurrency} x ${rapport.docs_per_request}), ` +
      `${rapport.item_errors} item_errors, ${rapport.hard_failures} échecs durs, ${rapport.retries} rejeux, ` +
      `max in flight ${rapport.max_in_flight}, _count ${rapport.count.value}/${rapport.count.expected} — ${rapport.reason}`,
  );
  process.exit(rapport.ok ? 0 : 1);
}

if (!isMainThread && workerData?.mode === 'bulk-worker') {
  const { args: workerArgs, attenteListe } = workerData;
  parentPort.on('message', (msg) => {
    if (msg.type === 'stop') {
      parentPort.close();
      return;
    }
    if (msg.type === 'batch') {
      const c = { docs: 0, item_errors: 0, hard_failures: 0, retries: 0, item_retries: 0, docs_perdus: 0, erreurs: [], erreurs_items: [] };
      const l = [];
      envoyer(workerArgs, msg.lot, c, l, attenteListe)
        .then(() => parentPort.postMessage({ type: 'result', slotId: msg.slotId, compteurs: c, latences: l }))
        .catch((err) => {
          c.hard_failures += 1;
          c.docs_perdus += msg.lot.docs;
          c.erreurs.push({ docs: msg.lot.docs, essais: 1, cause: String(err.message || err).slice(0, 200) });
          parentPort.postMessage({ type: 'result', slotId: msg.slotId, compteurs: c, latences: l });
        });
    }
  });
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
