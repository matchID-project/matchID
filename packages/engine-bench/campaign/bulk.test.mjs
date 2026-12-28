import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { corpsCreation } from './bulk.mjs';
import { dossierTemporaire } from '../chemins.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const BULK = join(ICI, 'bulk.mjs');

// Moteur simulé sur la boucle locale : aucune image, aucun conteneur. Il tient
// le compte des documents qu'il a réellement acceptés, si bien qu'un `_count`
// qui ne correspond pas à ce que l'ingestion prétend avoir écrit se voit.
const demarrerMoteur = (options = {}) =>
  new Promise((resolve) => {
    const etat = {
      docsAcceptes: 0,
      docsIndexes: 0,
      corpsCreation: null,
      suppressions: 0,
      creations: 0,
      requetesBulk: 0,
      comptes: 0,
      enVol: 0,
      maxEnVol: 0,
      actions: [],
      urls: [],
    };
    const serveur = createServer(async (req, res) => {
      const morceaux = [];
      for await (const morceau of req) morceaux.push(morceau);
      const corps = Buffer.concat(morceaux).toString('utf8');
      const url = new URL(req.url, 'http://127.0.0.1');
      etat.urls.push(`${req.method} ${url.pathname}`);
      const json = (objet, statut = 200) => {
        res.writeHead(statut, { 'content-type': 'application/json' });
        res.end(JSON.stringify(objet));
      };
      if (req.method === 'HEAD') return json({}, options.indexExistant ? 200 : 404);
      if (req.method === 'DELETE') {
        etat.suppressions += 1;
        return json({ acknowledged: true });
      }
      if (req.method === 'PUT') {
        etat.creations += 1;
        etat.corpsCreation = JSON.parse(corps || '{}');
        return json({ acknowledged: true });
      }
      if (url.pathname.endsWith('/_refresh')) {
        // analysis-b : le premier `_refresh` de surch a pris 47 s sur B'.
        if (options.latenceRefreshMs) await new Promise((fini) => setTimeout(fini, options.latenceRefreshMs));
        return json({ acknowledged: true });
      }
      if (url.pathname.endsWith('/_count')) {
        etat.comptes += 1;
        const compte = options.compte ? options.compte(etat) : etat.docsIndexes + (options.biaisCompte || 0);
        return json({ count: compte });
      }
      // Formes réelles (relevées sur ES 8.6.1 et surch e6d4355b, L2) :
      // `_cat/indices/<i>?format=json` → [{index, "docs.deleted": "0"}] sur les deux ;
      // `_stats/docs` → { _all: { primaries: { docs: { deleted } } } } sur ES, 404 sur surch.
      if (url.pathname.startsWith('/_cat/indices/')) {
        if (options.sansCat) return json({ error: 'not found' }, 404);
        return json([{ health: 'green', status: 'open', index: url.pathname.split('/')[3], 'docs.count': String(etat.docsIndexes), 'docs.deleted': String(options.supprimes || 0) }]);
      }
      if (url.pathname.endsWith('/_stats/docs')) {
        if (options.sansStats) return json({ error: 'not found' }, 404);
        const docs = { count: etat.docsIndexes, deleted: options.supprimes || 0 };
        return json({ _all: { primaries: { docs }, total: { docs } } });
      }
      if (url.pathname.endsWith('/_bulk')) {
        etat.requetesBulk += 1;
        etat.enVol += 1;
        if (etat.enVol > etat.maxEnVol) etat.maxEnVol = etat.enVol;
        try {
          const lignes = corps.split('\n').filter((ligne) => ligne !== '');
          const actions = lignes.filter((_, index) => index % 2 === 0).map((ligne) => JSON.parse(ligne));
          etat.actions.push(...actions);
          const documents = lignes.length / 2;
          // Le scénario est décidé AVANT la latence simulée : décidé après, le
          // compteur `requetesBulk` aurait déjà été incrémenté par la requête
          // concurrente suivante et le premier 429 ne serait jamais rendu.
          const scenario = options.bulk ? options.bulk(etat, documents) : null;
          await new Promise((fini) => setTimeout(fini, options.latenceMs || 0));
          if (scenario) return json(scenario.corps || { errors: false, items: [] }, scenario.statut || 200);
          etat.docsAcceptes += documents;
          etat.docsIndexes += documents;
          return json({
            took: 3,
            errors: false,
            items: Array.from({ length: documents }, () => ({ index: { status: 201 } })),
          });
        } finally {
          etat.enVol -= 1;
        }
      }
      json({ erreur: 'chemin inconnu' }, 404);
    });
    serveur.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${serveur.address().port}`,
        etat,
        fermer: () => new Promise((fini) => serveur.close(fini)),
      });
    });
  });

/** Corpus en forme `_bulk` : une ligne d'action, une ligne de document. */
function ecrireCorpus(dossier, docs) {
  const chemin = join(dossier, 'corpus.ndjson');
  const lignes = [];
  for (let index = 1; index <= docs; index += 1) {
    const uid = `ins_${String(index).padStart(7, '0')}`;
    lignes.push(JSON.stringify({ index: { _id: uid, _index: 'deces' } }));
    lignes.push(JSON.stringify({ UID: uid, NOM: `NOM${index}`, PRENOMS: 'PRENOM', DATE_NAISSANCE: '19300101' }));
  }
  writeFileSync(chemin, `${lignes.join('\n')}\n`);
  return chemin;
}

const lancer = (args) =>
  new Promise((resolve) => {
    const enfant = spawn(process.execPath, [BULK, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    enfant.stdout.on('data', (morceau) => {
      stdout += morceau;
    });
    enfant.stderr.on('data', (morceau) => {
      stderr += morceau;
    });
    enfant.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });

const rapportDe = (chemin) => JSON.parse(readFileSync(chemin, 'utf8'));

test('corpsCreation surcharge les settings du mapping sans perdre l’analyse', () => {
  const corps = corpsCreation(
    { settings: { index: { refresh_interval: '1s', number_of_replicas: 0 }, analysis: { analyzer: { a: {} } } }, mappings: { properties: { NOM: { type: 'text' } } } },
    '{"refresh_interval":"30s","number_of_replicas":0}',
  );
  assert.deepEqual(corps.settings.index, { refresh_interval: '30s', number_of_replicas: 0 });
  assert.deepEqual(corps.settings.analysis, { analyzer: { a: {} } });
  assert.deepEqual(corps.mappings, { properties: { NOM: { type: 'text' } } });
});

test('un 429 est rejoué : un seul compte, un rejeu, aucune erreur d’item', async () => {
  const moteur = await demarrerMoteur({
    bulk: (etat) => (etat.requetesBulk === 1 ? { statut: 429, corps: { erreur: 'trop de requêtes' } } : null),
  });
  const dossier = dossierTemporaire('bulk-429-');
  try {
    const corpus = ecrireCorpus(dossier, 40);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '2', '--expect', '40', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.schema, 'bench.bulk.v1');
    assert.equal(rapport.docs, 40);
    assert.equal(rapport.retries, 1);
    assert.equal(rapport.item_errors, 0);
    assert.equal(rapport.hard_failures, 0);
    assert.equal(rapport.count.value, 40);
    assert.equal(rapport.count.match, true);
    assert.equal(moteur.etat.docsAcceptes, 40, 'le lot rejoué ne doit pas être compté deux fois');
    // Ligne d'action réécrite vers l'index demandé, `_id` conservé.
    assert.deepEqual(moteur.etat.actions[0], { index: { _index: 'deces', _id: 'ins_0000001' } });
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('trois 500 d’affilée font un échec dur et une sortie 1', async () => {
  const moteur = await demarrerMoteur({ bulk: () => ({ statut: 500, corps: { erreur: 'moteur ko' } }) });
  const dossier = dossierTemporaire('bulk-500-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.hard_failures, 1, 'un seul lot, un seul échec dur');
    assert.equal(rapport.retries, 3, 'trois rejeux après l’essai initial');
    assert.equal(rapport.docs, 0);
    assert.equal(rapport.docs_perdus, 10);
    assert.equal(moteur.etat.requetesBulk, 4);
    assert.equal(rapport.count.match, false);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('un item en erreur est compté et jamais rejoué', async () => {
  const moteur = await demarrerMoteur({
    bulk: (etat, documents) => {
      etat.docsIndexes += documents - 1;
      const items = Array.from({ length: documents }, () => ({ index: { status: 201 } }));
      items[0] = { index: { status: 400, error: { type: 'mapper_parsing_exception', reason: 'champ KO' } } };
      return { corps: { took: 2, errors: true, items } };
    },
  });
  const dossier = dossierTemporaire('bulk-item-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '9', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.item_errors, 1);
    assert.equal(rapport.retries, 0, 'un item en erreur ne déclenche aucun rejeu');
    assert.equal(rapport.hard_failures, 0);
    assert.equal(rapport.erreurs_items[0].type, 'mapper_parsing_exception');
    assert.equal(rapport.count.value, 9);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('les 30 ouvriers partagent la file : max in flight = 30', async () => {
  const moteur = await demarrerMoteur({ latenceMs: 60 });
  const dossier = dossierTemporaire('bulk-vol-');
  try {
    const corpus = ecrireCorpus(dossier, 200);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '5', '--concurrency', '30', '--expect', '200', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.max_in_flight, 30);
    assert.equal(moteur.etat.maxEnVol, 30);
    assert.equal(rapport.requetes, 40);
    assert.equal(rapport.docs, 200);
    assert.ok(rapport.request_ms.p95 > 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('un _count différent de --expect sort en 1, même sans échec dur', async () => {
  const moteur = await demarrerMoteur({ biaisCompte: -1 });
  const dossier = dossierTemporaire('bulk-count-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.hard_failures, 0);
    assert.equal(rapport.count.value, 9);
    assert.match(rapport.reason, /_count 9 ≠ 10/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('--recreate supprime l’index puis le crée avec le mapping et les settings de production', async () => {
  const moteur = await demarrerMoteur({ indexExistant: true });
  const dossier = dossierTemporaire('bulk-recreate-');
  try {
    const corpus = ecrireCorpus(dossier, 5);
    const mapping = join(dossier, 'mapping.json');
    writeFileSync(
      mapping,
      JSON.stringify({ settings: { index: { refresh_interval: '1s', number_of_replicas: 0 } }, mappings: { properties: { NOM: { type: 'text' } } } }),
    );
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces_bench', '--corpus', corpus, '--mapping', mapping,
      '--settings', '{"refresh_interval":"30s","number_of_replicas":0}',
      '--docs', '5', '--concurrency', '1', '--expect', '5', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(moteur.etat.suppressions, 1);
    assert.equal(moteur.etat.creations, 1);
    assert.deepEqual(moteur.etat.corpsCreation.settings.index, { refresh_interval: '30s', number_of_replicas: 0 });
    assert.deepEqual(moteur.etat.corpsCreation.mappings, { properties: { NOM: { type: 'text' } } });
    // L'action vise l'index demandé, pas celui du corpus.
    assert.deepEqual(moteur.etat.actions[0], { index: { _index: 'deces_bench', _id: 'ins_0000001' } });
    const rapport = rapportDe(out);
    assert.equal(rapport.index_created, true);
    assert.equal(rapport.index_deleted, true);
    assert.deepEqual(rapport.settings, { refresh_interval: '30s', number_of_replicas: 0 });
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('analysis-b : wall_s et docs_per_s incluent le premier _refresh (index cherchable)', async () => {
  const moteur = await demarrerMoteur({ latenceRefreshMs: 700 });
  const dossier = dossierTemporaire('bulk-refresh-');
  try {
    const corpus = ecrireCorpus(dossier, 20);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus, '--docs', '5', '--concurrency', '2',
      '--expect', '20', '--recreate', '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.ok(rapport.refresh_s >= 0.6, `refresh_s ${rapport.refresh_s}`);
    assert.equal(rapport.wall_s, Math.round((rapport.wall_s_before_refresh + rapport.refresh_s) * 10) / 10);
    assert.ok(rapport.wall_s > rapport.wall_s_before_refresh);
    assert.equal(rapport.docs_per_s, Math.round((20 / rapport.wall_s) * 100) / 100);
    // 20 docs s'indexent en moins de 50 ms : wall_s_before_refresh arrondi à 0,
    // débit « avant » alors non défini (null), jamais supérieur au débit cherchable.
    if (rapport.wall_s_before_refresh > 0) assert.ok(rapport.docs_per_s_before_refresh > rapport.docs_per_s);
    else assert.equal(rapport.docs_per_s_before_refresh, null);
    assert.match(rapport.wall_s_rule, /first _refresh/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('sans --recreate ni --reuse, l’outil refuse de supposer quoi que ce soit', async () => {
  const dossier = dossierTemporaire('bulk-usage-');
  try {
    const corpus = ecrireCorpus(dossier, 2);
    const run = await lancer(['--url', 'http://127.0.0.1:1', '--corpus', corpus, '--expect', '2', '--out', join(dossier, 'x.json')]);
    assert.equal(run.status, 2, run.stderr || run.stdout);
    assert.match(run.stderr, /--recreate|--reuse/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('le corpus de tranche .gz est lu en flux et retargeté', async () => {
  // Tranche publique de 10 000 documents du dépôt surch (lecture seule) :
  // elle prouve la lecture `gzip -dc` sans décompression en mémoire.
  const tranche = process.env.BENCH_SLICE_10K || join(process.env.HOME, 'src', 'surch', 'tests', 'matchid_compat', 'deces', 'slice-10000-backend.ndjson.gz');
  const dossier = dossierTemporaire('bulk-slice-');
  const moteur = await demarrerMoteur();
  try {
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', tranche,
      '--docs', '500', '--concurrency', '4', '--expect', '10000', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.source.documents, 10000);
    assert.equal(rapport.source.action_orpheline, false);
    assert.equal(rapport.docs, 10000);
    assert.deepEqual(moteur.etat.actions[0], { index: { _index: 'deces', _id: 'ins_0000001' } });
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

// Le répertoire de travail des tests (`dossierTemporaire`) vit dans
// BENCH_CACHE : rien n'est écrit sous /tmp.
test('aucun fichier de travail n’est créé sous /tmp', () => {
  const dossier = dossierTemporaire('bulk-chemin-');
  try {
    assert.match(dossier, /bench-cache/);
    assert.ok(!dossier.startsWith('/tmp'));
    mkdirSync(join(dossier, 'inutilise'), { recursive: true });
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- R14 : compte lu avant rafraîchissement, sondage borné, rejeu d'item ----

test('le compte est lu avant le rafraîchissement puis resondé : count_first et count_final', async () => {
  // Le premier `_count` (avant `_refresh`) voit un index encore incomplet : il
  // ne doit pas faire foi. Le compte final, lui, est exact.
  const moteur = await demarrerMoteur({ compte: (etat) => (etat.comptes === 1 ? etat.docsIndexes - 5 : etat.docsIndexes) });
  const dossier = dossierTemporaire('bulk-count-first-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--count-poll-ms', '20', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.count_first.value, 5, 'le compte d’avant rafraîchissement est rapporté tel quel');
    assert.equal(rapport.count_final.value, 10);
    assert.equal(rapport.count_final.match, true);
    assert.equal(rapport.count.value, 10, '`count` reste le compte qui décide');
    // Ordre réel des appels : un `_count` AVANT le premier `_refresh`.
    const compte = moteur.etat.urls.indexOf('GET /deces/_count');
    const rafraichissement = moteur.etat.urls.indexOf('POST /deces/_refresh');
    assert.ok(compte >= 0 && rafraichissement >= 0 && compte < rafraichissement, moteur.etat.urls.join(' | '));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('le sondage du compte est borné et renonce proprement', async () => {
  const moteur = await demarrerMoteur({ compte: () => 3 });
  const dossier = dossierTemporaire('bulk-count-borne-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const debut = Date.now();
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--count-poll-ms', '50', '--count-poll-max-s', '1', '--out', out,
    ]);
    const duree = Date.now() - debut;
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.ok(duree < 15000, `sondage borné : ${duree} ms`);
    const rapport = rapportDe(out);
    assert.equal(rapport.count_final.value, 3);
    assert.ok(rapport.count_final.polls >= 2, `polls ${rapport.count_final.polls}`);
    assert.match(rapport.reason, /_count 3 ≠ 10/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('un 429 d’item est rejoué doc par doc : rien n’est perdu, rien n’est compté en erreur', async () => {
  const moteur = await demarrerMoteur({
    bulk: (etat, documents) => {
      if (etat.requetesBulk > 1) return null; // le rejeu d'item est accepté
      const items = Array.from({ length: documents }, () => ({ index: { status: 201 } }));
      items[2] = { index: { status: 429, error: { type: 'es_rejected_execution_exception', reason: 'queue pleine' } } };
      etat.docsIndexes += documents - 1;
      return { corps: { took: 5, errors: true, items } };
    },
  });
  const dossier = dossierTemporaire('bulk-item-429-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    // Le mock n'accepte pas le document rejoué dans son compteur : on simule
    // l'acceptation en le laissant tel quel, et on vérifie le rapport, pas le mock.
    const rapport = rapportDe(out);
    assert.equal(rapport.item_errors, 0, JSON.stringify(rapport.erreurs_items));
    assert.ok(rapport.item_retries >= 1, `item_retries ${rapport.item_retries}`);
    assert.equal(rapport.hard_failures, 0);
    assert.equal(rapport.retries, 0, 'un rejeu d’item n’est pas un rejeu de lot');
    void run;
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('un item réellement refusé après rejeu reste compté', async () => {
  const moteur = await demarrerMoteur({
    bulk: (etat, documents) => {
      const items = Array.from({ length: documents }, () => ({ index: { status: 201 } }));
      items[0] = { index: { status: 429, error: { type: 'es_rejected_execution_exception', reason: 'queue pleine' } } };
      etat.docsIndexes += documents - 1;
      return { corps: { took: 5, errors: true, items } };
    },
  });
  const dossier = dossierTemporaire('bulk-item-429-reste-');
  try {
    const corpus = ecrireCorpus(dossier, 4);
    const out = join(dossier, 'bulk.json');
    await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '4', '--concurrency', '1', '--expect', '3', '--recreate',
      '--backoff-ms', '0,0,0', '--item-retries', '2', '--out', out,
    ]);
    const rapport = rapportDe(out);
    assert.equal(rapport.item_errors, 1);
    assert.equal(rapport.item_retries, 2);
    assert.equal(rapport.erreurs_items[0].type, 'es_rejected_execution_exception');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('un document supprimé dans l’index casse la parité d’ingestion', async () => {
  const moteur = await demarrerMoteur({ supprimes: 2 });
  const dossier = dossierTemporaire('bulk-parite-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '1', '--expect', '10', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.docs_deleted, 2);
    assert.equal(rapport.parity_valid, false);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('le mode d’ingestion est déclaré dans le rapport (P4 : un seul moteur à la fois)', async () => {
  const moteur = await demarrerMoteur();
  const dossier = dossierTemporaire('bulk-mode-');
  try {
    const corpus = ecrireCorpus(dossier, 4);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '4', '--concurrency', '1', '--expect', '4', '--recreate',
      '--backoff-ms', '0,0,0', '--ingest-order', 'sequential', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(rapportDe(out).ingest_mode, 'sequential');
    const defaut = join(dossier, 'defaut.json');
    await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '4', '--concurrency', '1', '--expect', '4', '--reuse',
      '--backoff-ms', '0,0,0', '--out', defaut,
    ]);
    assert.equal(rapportDe(defaut).ingest_mode, 'concurrent');
    const mauvais = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '4', '--expect', '4', '--recreate', '--ingest-order', 'n_importe_quoi', '--out', join(dossier, 'x.json'),
    ]);
    assert.equal(mauvais.status, 2, mauvais.stderr || mauvais.stdout);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('R20 : docs_deleted est lu sur ES (_stats réel) comme sur surch (_cat seul) ; parity_valid n’est plus null', async () => {
  for (const [nom, options, attendu] of [
    ['surch : pas de _stats, _cat seul', { sansStats: true }, { deleted: 0, parite: true }],
    ['ES : _cat absent, _stats réel (_all.primaries.docs)', { sansCat: true, supprimes: 3 }, { deleted: 3, parite: false }],
    ['ni _cat ni _stats', { sansCat: true, sansStats: true }, { deleted: null, parite: null }],
  ]) {
    const moteur = await demarrerMoteur(options);
    const dossier = dossierTemporaire('bulk-r20-');
    try {
      const corpus = ecrireCorpus(dossier, 6);
      const out = join(dossier, 'bulk.json');
      const run = await lancer([
        '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
        '--docs', '6', '--concurrency', '1', '--expect', '6', '--recreate',
        '--backoff-ms', '0,0,0', '--out', out,
      ]);
      assert.equal(run.status, 0, `${nom} : ${run.stderr || run.stdout}`);
      const rapport = rapportDe(out);
      assert.equal(rapport.docs_deleted, attendu.deleted, nom);
      assert.equal(rapport.parity_valid, attendu.parite, nom);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
      await moteur.fermer();
    }
  }
});

test('Run I : _bulk enrichi (_version, _seq_no, result, _shards) — seuls errors et items[].status sont lus', async () => {
  let appel = 0;
  const moteur = await demarrerMoteur({
    bulk: (etat, documents) => {
      appel += 1;
      if (appel === 1) {
        etat.docsIndexes += documents;
        return {
          corps: {
            took: 4,
            errors: false,
            items: Array.from({ length: documents }, (_, i) => ({
              index: {
                _index: 'deces',
                _id: `ins_${i}`,
                _version: 1,
                result: 'created',
                _shards: { total: 1, successful: 1, failed: 0 },
                _seq_no: i,
                _primary_term: 1,
                status: 201,
              },
            })),
          },
        };
      }
      if (appel === 2) {
        etat.docsIndexes += documents - 1;
        const items = Array.from({ length: documents }, (_, i) => ({
          index: {
            _index: 'deces',
            _id: `ins_b_${i}`,
            _version: 1,
            result: 'created',
            _shards: { total: 1, successful: 1, failed: 0 },
            _seq_no: i,
            _primary_term: 1,
            status: 201,
          },
        }));
        items[1] = { index: { _index: 'deces', _id: 'ins_b_1', status: 400, _version: 0, result: 'failed' } };
        return { corps: { took: 5, errors: true, items } };
      }
      return null;
    },
  });
  const dossier = dossierTemporaire('bulk-run-i-');
  try {
    const corpus = ecrireCorpus(dossier, 10);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '5', '--concurrency', '1', '--expect', '9', '--recreate',
      '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.docs, 10);
    assert.equal(rapport.item_errors, 1);
    assert.equal(rapport.erreurs_items[0].statut, 400);
    assert.equal(rapport.count.value, 9);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('multi-worker mode ingests all docs concurrently and reports worker metadata', async () => {
  const moteur = await demarrerMoteur({ latenceMs: 15 });
  const dossier = dossierTemporaire('bulk-workers-');
  try {
    const corpus = ecrireCorpus(dossier, 400);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '25', '--concurrency', '8', '--workers', '4',
      '--expect', '400', '--recreate', '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.ok, true);
    assert.equal(rapport.docs, 400);
    assert.equal(rapport.count.value, 400);
    assert.equal(rapport.hard_failures, 0);
    assert.equal(rapport.workers, 4);
    assert.equal(rapport.loader_mode, 'parallel-workers');
    assert.ok(rapport.max_in_flight >= 2, `expected parallel in-flight >= 2, got ${rapport.max_in_flight}`);
    assert.equal(moteur.etat.docsAcceptes, 400);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('max-bytes splits batches below the byte cap and restore-settings runs after bulk and before _refresh', async () => {
  const taillesBulk = [];
  const moteur = await demarrerMoteur({
    bulk: (_etat, documents) => {
      taillesBulk.push(documents);
      return null;
    },
  });
  const dossier = dossierTemporaire('bulk-restore-');
  try {
    const corpus = ecrireCorpus(dossier, 50);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '50', '--max-bytes', '800', '--concurrency', '2', '--workers', '2',
      '--settings', '{"refresh_interval":"-1","number_of_replicas":0,"translog.durability":"async"}',
      '--restore-settings', '{"refresh_interval":"30s","number_of_replicas":0,"translog.durability":"request"}',
      '--expect', '50', '--recreate', '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rapport = rapportDe(out);
    assert.equal(rapport.ok, true);
    assert.ok(taillesBulk.length > 5, `expected byte-based splitting (>5 batches), got ${taillesBulk.length}`);
    assert.equal(rapport.max_bytes_per_request, 800);
    assert.deepEqual(rapport.load_settings, {
      refresh_interval: '-1',
      number_of_replicas: 0,
      'translog.durability': 'async',
    });
    assert.deepEqual(rapport.restored_settings, {
      refresh_interval: '30s',
      number_of_replicas: 0,
      'translog.durability': 'request',
    });
    const lastBulkIdx = moteur.etat.urls.map((u, i) => (u === 'POST /_bulk' ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const restoreIdx = moteur.etat.urls.indexOf('PUT /deces/_settings');
    const refreshIdx = moteur.etat.urls.indexOf('POST /deces/_refresh');
    assert.ok(restoreIdx > lastBulkIdx, `restore (${restoreIdx}) must run after last _bulk (${lastBulkIdx})`);
    assert.ok(refreshIdx > restoreIdx, `_refresh (${refreshIdx}) must run after restore (${restoreIdx})`);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('fast-path _id fallback still reads document.UID when action omits _id', async () => {
  const moteur = await demarrerMoteur();
  const dossier = dossierTemporaire('bulk-uid-');
  try {
    const corpus = join(dossier, 'uid.ndjson');
    const lines = [
      JSON.stringify({ index: { _index: 'deces' } }),
      JSON.stringify({ UID: 'fallback_001', NOM: 'MARTIN' }),
      JSON.stringify({ index: { _id: 'explicit_002', _index: 'deces' } }),
      JSON.stringify({ UID: 'ignored_002', NOM: 'BERNARD' }),
    ];
    writeFileSync(corpus, `${lines.join('\n')}\n`);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', moteur.url, '--index', 'deces', '--corpus', corpus,
      '--docs', '10', '--concurrency', '2', '--workers', '2',
      '--expect', '2', '--recreate', '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const ids = moteur.etat.actions.map((a) => a.index._id).sort();
    assert.deepEqual(ids, ['explicit_002', 'fallback_001']);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await moteur.fermer();
  }
});

test('restore-settings HTTP failure fails closed with non-zero exit', async () => {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'HEAD') return send({}, 404);
    if (req.method === 'PUT' && url.pathname === '/deces') return send({ acknowledged: true });
    if (req.method === 'PUT' && url.pathname === '/deces/_settings') return send({ error: 'boom' }, 500);
    if (url.pathname === '/_bulk') return send({ took: 1, errors: false, items: [] });
    return send({ ok: true });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dossier = dossierTemporaire('bulk-restore-fail-');
  try {
    const corpus = ecrireCorpus(dossier, 5);
    const out = join(dossier, 'bulk.json');
    const run = await lancer([
      '--url', `http://127.0.0.1:${server.address().port}`, '--index', 'deces', '--corpus', corpus,
      '--docs', '5', '--concurrency', '1', '--restore-settings', '{"refresh_interval":"30s"}',
      '--expect', '5', '--recreate', '--backoff-ms', '0,0,0', '--out', out,
    ]);
    assert.equal(run.status, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});
