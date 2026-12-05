import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cacheDuBanc, dossierTemporaire, racineDepot } from './chemins.mjs';

const modeDe = (chemin) => statSync(chemin).mode & 0o777;

test('le cache par défaut sort de /tmp et du worktree, en mode 700', () => {
  const cache = cacheDuBanc({});
  assert.equal(cache, join(racineDepot(), 'tmp', 'bench-cache'));
  assert.equal(cache.startsWith('/tmp/'), false);
  assert.equal(cache.startsWith('/var/tmp/'), false);
  // Depuis un worktree, `git --git-common-dir` rend la racine du dépôt
  // principal : aucune sortie n'est écrite dans le worktree.
  assert.equal(cache.includes('/worktrees/'), false);
  assert.equal(modeDe(cache), 0o700);
});

test('un cache explicite est respecté, et ramené en 700', () => {
  const dossier = dossierTemporaire('chemins-cache-');
  try {
    const ailleurs = join(dossier, 'partage');
    mkdirSync(ailleurs, { mode: 0o755 });
    assert.equal(modeDe(ailleurs), 0o755);

    const cache = cacheDuBanc({ BENCH_CACHE: ailleurs });
    assert.equal(cache, ailleurs);
    assert.equal(modeDe(ailleurs), 0o700);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('les temporaires naissent dans le cache, uniques et privés', () => {
  const premier = dossierTemporaire('chemins-test-');
  const second = dossierTemporaire('chemins-test-');
  try {
    assert.notEqual(premier, second);
    assert.equal(premier.startsWith(`${cacheDuBanc()}/`), true);
    assert.equal(modeDe(premier), 0o700);
  } finally {
    rmSync(premier, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
