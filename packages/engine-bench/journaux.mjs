#!/usr/bin/env node
// Barrière des journaux backend (revue exec-fix2 §1.1 et §1.2).
//
// Deux défauts corrigés ici :
//  1. `docker logs` en échec était avalé (nom de conteneur erroné, démon
//     indisponible) : le compteur valait 0 et la barrière passait. Une collecte
//     impossible est désormais bloquante.
//  2. Seule la clé `elasticsearchError` était comptée. Les erreurs du chemin
//     bulk (`processChunkError`, `matchingProcessingError`,
//     `csvProcessingError`, `jsonParseGetResultsError`, `removeChunkJobError`,
//     `toJsonStream`…) passaient inaperçues. Toute clé `*Error` du journal JSON
//     du backend est comptée.
//
// Liste blanche explicite, et elle seule : la résolution d'alias
// (`resolveConcreteIndex`, `elasticsearch.ts:64-88`) interroge `_alias/deces`
// sur un index concret, sans alias. ES rend `alias [deces] missing`, surch
// `aliases_not_found_exception` ; le 404 est absorbé par le backend. Ces traces
// sont comptées à part, affichées, et ne bloquent pas. Toute autre erreur
// bloque, y compris sur un conteneur donné.
//
// Usage :
//   node journaux.mjs --conteneur engine-bench-backend-es [--conteneur …]
//                     [--depuis <ISO-8601>] [--json]
// Sortie : 0 si aucun défaut, 1 si une erreur bloque, 2 si la collecte échoue.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Clés d'erreur sans suffixe `Error` : ce sont des canaux `.on('error')` du
// flux de résultats (`processStream.ts:592`, `:600`).
export const CLES_ERREUR_EXPLICITES = ['toJsonStream', 'toLinesStream'];

export const MOTIF_TRANSPORT = /ECONNREFUSED|socket hang up|ECONNRESET/;

// Trace bénigne de `resolveConcreteIndex` : les deux formes, ES et surch.
export const MOTIF_ALIAS = /alias \[[^\]]+\] missing|aliases_not_found_exception/;

const ANSI = /\u001b\[[0-9;]*m/g;

export const estCleErreur = (cle) => /Error$/.test(cle) || CLES_ERREUR_EXPLICITES.includes(cle);

/** Clés d'erreur d'une ligne JSON, avec leur chemin (`backend.elasticsearchError`). */
export function clesErreurDe(valeur, prefixe = '') {
  const trouvees = [];
  if (!valeur || typeof valeur !== 'object') return trouvees;
  for (const [cle, contenu] of Object.entries(valeur)) {
    const chemin = prefixe ? `${prefixe}.${cle}` : cle;
    if (estCleErreur(cle)) {
      trouvees.push({ chemin, cle, valeur: contenu });
      continue;
    }
    if (contenu && typeof contenu === 'object') trouvees.push(...clesErreurDe(contenu, chemin));
  }
  return trouvees;
}

/** Commande `docker logs` d'un conteneur, `--since` seulement si demandé. */
export function commandeDockerLogs(conteneur, depuis = null) {
  return ['logs', ...(depuis ? ['--since', depuis] : []), conteneur];
}

const executerDocker = (args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

/**
 * Collecte les journaux des conteneurs. Une collecte en échec n'est jamais
 * silencieuse : elle est rendue dans `erreurs`, et `bilanJournaux` bloque.
 */
export function collecterJournaux({ conteneurs, depuis = null, exec = executerDocker }) {
  const textes = [];
  const erreurs = [];
  for (const conteneur of conteneurs) {
    const args = commandeDockerLogs(conteneur, depuis);
    try {
      textes.push({ conteneur, texte: String(exec(args) ?? '') });
    } catch (error) {
      const sortie = `${error?.stdout ?? ''}${error?.stderr ?? ''}`.trim() || String(error?.message ?? error);
      erreurs.push({
        conteneur,
        commande: `docker ${args.join(' ')}`,
        code: error?.status ?? null,
        message: sortie.slice(0, 300),
      });
    }
  }
  return { textes, erreurs };
}

/** Classe les journaux collectés : erreurs bloquantes, alias bénin, transport. */
export function classerJournaux({ textes = [], erreursCollecte = [], conteneurs = [], depuis = null }) {
  const bilan = {
    conteneurs,
    depuis,
    clesErreur: {},
    erreurs: 0,
    aliasResolution: 0,
    autres: 0,
    transport: 0,
    details: [],
    collecte: erreursCollecte,
    ok: true,
  };

  for (const { conteneur, texte } of textes) {
    for (const brute of texte.split('\n')) {
      const ligne = brute.replace(ANSI, '');
      if (!ligne.trim()) continue;

      if (MOTIF_TRANSPORT.test(ligne)) {
        bilan.transport += 1;
        if (bilan.details.length < 8) {
          bilan.details.push({ conteneur, classe: 'transport', extrait: ligne.slice(0, 300) });
        }
      }

      let parse = null;
      try {
        parse = JSON.parse(ligne);
      } catch {
        // Le backend n'écrit que du JSON (`logger.ts`, une ligne par message) :
        // une ligne non JSON est du bruit de conteneur, hors contrat, et ne
        // porte aucune clé d'erreur à compter.
        continue;
      }

      for (const { chemin, cle, valeur } of clesErreurDe(parse)) {
        bilan.clesErreur[cle] = (bilan.clesErreur[cle] || 0) + 1;
        bilan.erreurs += 1;
        const texteValeur = typeof valeur === 'string' ? valeur : JSON.stringify(valeur);
        const benin = cle === 'elasticsearchError' && MOTIF_ALIAS.test(texteValeur);
        if (benin) {
          bilan.aliasResolution += 1;
        } else {
          bilan.autres += 1;
          if (bilan.details.length < 8) {
            bilan.details.push({ conteneur, classe: 'erreur', cle: chemin, extrait: ligne.slice(0, 300) });
          }
        }
      }
    }
  }

  bilan.ok = bilan.autres === 0 && bilan.transport === 0 && bilan.collecte.length === 0;
  return bilan;
}

/** Collecte puis classe : point d'entrée unique pour `replay.mjs` et `stack.sh`. */
export function bilanJournaux({ conteneurs, depuis = null, exec }) {
  const { textes, erreurs } = collecterJournaux({ conteneurs, depuis, exec });
  return classerJournaux({ textes, erreursCollecte: erreurs, conteneurs, depuis });
}

/** Résumé lisible, une ligne par défaut de collecte ou d'erreur bloquante. */
export function formatBilan(bilan) {
  const lignes = [];
  lignes.push(
    `journaux backend${bilan.depuis ? ` depuis ${bilan.depuis}` : ''} : erreurs=${bilan.erreurs} ` +
      `(alias-resolution=${bilan.aliasResolution} autre=${bilan.autres}) transport=${bilan.transport}` +
      (bilan.collecte.length ? ` collecte-en-echec=${bilan.collecte.length}` : ''),
  );
  const cles = Object.entries(bilan.clesErreur).sort((a, b) => b[1] - a[1]);
  if (cles.length) lignes.push(`cles : ${cles.map(([cle, n]) => `${cle}=${n}`).join(' ')}`);
  for (const item of bilan.collecte) {
    lignes.push(`ECHEC collecte ${item.conteneur} (${item.commande}) : ${item.message}`);
  }
  for (const detail of bilan.details) {
    lignes.push(`[${detail.classe}] ${detail.conteneur}${detail.cle ? ` ${detail.cle}` : ''} : ${detail.extrait.slice(0, 200)}`);
  }
  return lignes.join('\n');
}

function parseArgs(argv) {
  const args = { conteneurs: [], depuis: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--conteneur') args.conteneurs.push(argv[++i]);
    else if (token === '--depuis') args.depuis = argv[++i];
    else if (token === '--json') args.json = true;
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (!args.conteneurs.length || args.conteneurs.some((nom) => !nom)) {
    throw new Error('--conteneur <nom> est requis (au moins un)');
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`journaux.mjs : ${error.message}`);
    console.error('usage : node journaux.mjs --conteneur <nom> [--conteneur <nom>] [--depuis <ISO-8601>] [--json]');
    process.exit(2);
  }

  const bilan = bilanJournaux({ conteneurs: args.conteneurs, depuis: args.depuis });
  if (args.json) console.log(JSON.stringify(bilan, null, 2));
  else console.log(formatBilan(bilan));

  if (bilan.collecte.length) {
    console.error('journaux.mjs : collecte impossible (docker logs) — barrière non franchissable');
    process.exit(2);
  }
  if (!bilan.ok) {
    console.error('journaux.mjs : erreurs bloquantes dans les journaux backend');
    process.exit(1);
  }
  process.exit(0);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
