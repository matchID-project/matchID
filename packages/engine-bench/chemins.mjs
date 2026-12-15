#!/usr/bin/env node
// Chemins de travail du banc : cache, sorties et fichiers temporaires.
//
// Rien ne va dans /tmp (revue exec-fix2 §3) : un répertoire mondial, lisible et
// prévisible garde des captures qui contiennent l'identifiant de
// téléchargement des jobs (clé de `/search/csv`). Le cache est donc
// `$BENCH_CACHE` ou, par défaut, `<racine du dépôt matchID>/tmp/bench-cache`,
// créé en mode 700. La racine est résolue par `git` : depuis un worktree,
// `--git-common-dir` pointe sur `<racine>/.git`, donc rien n'est écrit dans le
// worktree (aucun artefact non versionné dans le dépôt).
//
// Usage : node chemins.mjs --cache   (affiche le cache, le crée en 700)

import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ICI = dirname(fileURLToPath(import.meta.url));

/** Racine du dépôt principal, y compris depuis un worktree. */
export function racineDepot() {
  try {
    const commun = execFileSync('git', ['-C', ICI, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commun) return dirname(commun);
  } catch {
    // Pas de dépôt git (copie isolée) : repli sur la disposition du paquet.
  }
  return join(ICI, '..', '..');
}

/**
 * Cache du banc : `$BENCH_CACHE` s'il est fourni, sinon
 * `<racine>/tmp/bench-cache`. Créé si besoin et ramené en 700 : un cache hérité
 * d'un passage précédent en 755 garderait les captures lisibles par tous.
 */
export function cacheDuBanc(env = process.env) {
  const fourni = (env.BENCH_CACHE || '').trim();
  const cache = fourni || join(racineDepot(), 'tmp', 'bench-cache');
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  chmodSync(cache, 0o700);
  return cache;
}

/** Dossier temporaire unique dans le cache (`mkdtemp` le crée en 700). */
export function dossierTemporaire(prefixe = 'tmp-') {
  return mkdtempSync(join(cacheDuBanc(), prefixe));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--cache') {
    console.log(cacheDuBanc());
    process.exit(0);
  }
  console.error('usage : node chemins.mjs --cache');
  process.exit(2);
}
