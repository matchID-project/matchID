// load-driver-patch.test.mjs — revue globale R20 : chaque `_search` MESURÉE du
// pilote de charge doit porter `request_cache=false`, et un round informatif
// avec caches ouverts doit rester rapporté à part.
//
// Avant la revue, `deces-backend-load.ts@d209516` ne contenait aucune occurrence
// de `request_cache` (vérifié ici sur la source épinglée) : les deux formes /agg
// (`size: 0`) étaient donc servies par le cache de requête du shard ES après la
// passe de chauffe, alors que surch recalculait — P1 comparait un cache à un
// calcul.
//
// La preuve n'est pas un grep : un petit serveur HTTP enregistre les URL que le
// pilote DÉRIVÉ demande réellement, et l'on compte celles qui portent le
// paramètre (rounds mesurés) et celles qui ne le portent pas (chauffe + round
// informatif).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { cacheDuBanc, dossierTemporaire } from '../chemins.mjs';

const OUTIL = new URL('./load-driver-patch.mjs', import.meta.url).pathname;
const SOURCE_SURCH = process.env.SURCH_LOAD_DRIVER || '/home/antoinefa/src/surch/scripts/bench/deces-backend-load.ts';
const sha256 = (texte) => createHash('sha256').update(texte).digest('hex');

// Le pilote dérivé est du TypeScript : seule une exécution réelle prouve quelles
// URL partent. Rien n'est ajouté au dépôt ni au PATH par la recette : on prend
// `SURCH_TSX` s'il est fourni, sinon `tsx` du PATH, sinon celui du bundle
// (`bundle/inputs/toolchain/bin/tsx`, installé par bundle.sh). Sans tsx, les
// deux preuves d'exécution sont SAUTÉES et le disent — la preuve de contenu
// (dérivation, provenance, refus d'une source inattendue) reste obligatoire.
function tsxDuPoste() {
  for (const candidat of [
    process.env.SURCH_TSX,
    join(cacheDuBanc(), 'campaign-v1', 'bundle', 'inputs', 'toolchain', 'bin', 'tsx'),
    'tsx',
  ]) {
    if (!candidat) continue;
    if (existsSync(candidat)) return candidat;
    if (!spawnSync(candidat, ['--version'], { stdio: 'ignore' }).error) return candidat;
  }
  return null;
}

const TSX = tsxDuPoste();
const sansTsx = TSX ? false : 'tsx absent (SURCH_TSX, PATH et bundle) : preuve d’exécution sautée';

function commande(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const enfant = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let sortie = '';
    let erreur = '';
    enfant.stdout.on('data', (b) => (sortie += b));
    enfant.stderr.on('data', (b) => (erreur += b));
    enfant.on('close', (code) => resolve({ code, sortie, erreur }));
  });
}

const node = (args, options) => commande(process.execPath, args, options);

// Depuis B1 (surch 2c9f9bec, 2026-12-22), le pilote rejette tout corpus dont
// un chunk de lien n'a pas exactement 50 lignes ou dont une phase est vide,
// et il valide la forme des réponses (`hits.hits` présent, pages de lien non
// toutes vides) sous peine de sortir en 1. Les répliques gardent les mêmes
// entrées mesurées, avec un vrai chunk de 50 lignes et des réponses bien
// formées, pour que l'exécution dérivée atteigne les assertions R20/fix3.
const chunkLien50 = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? { index: 'deces' } : { query: { match_all: {} } }));
const reponseBienFormee = JSON.stringify({ responses: [{ hits: { hits: [{}] } }], hits: { hits: [] } });

test('la copie dérivée porte request_cache=false sur les seules _search mesurées', { skip: sansTsx }, async () => {
  const racine = dossierTemporaire('r20-');
  const derive = join(racine, 'deces-backend-load.ts');
  const provenance = join(racine, 'provenance.json');
  const replique = join(racine, 'load.json');
  const rapport = join(racine, 'load-report.json');
  const source = readFileSync(SOURCE_SURCH, 'utf8');

  // 1. La source épinglée n'a AUCUNE occurrence : voilà le défaut R20.
  assert.equal((source.match(/request_cache/g) || []).length, 0, 'la source épinglée ne doit pas déjà patcher');

  const sortie = await node([
    OUTIL,
    '--source',
    SOURCE_SURCH,
    '--dest',
    derive,
    '--provenance',
    provenance,
    '--harness-commit',
    'd209516bf63a5aee64b46b669856eecbe0767596',
  ]);
  assert.equal(sortie.code, 0, sortie.erreur);
  const prov = JSON.parse(readFileSync(provenance, 'utf8'));
  assert.equal(prov.schema, 'campaign-v1/load-driver-patch');
  assert.equal(prov.source_sha256, sha256(source));
  assert.equal(prov.harness_commit, 'd209516bf63a5aee64b46b669856eecbe0767596');
  assert.ok(prov.patches.includes('search-measured-round'));

  const deriveTexte = readFileSync(derive, 'utf8');
  assert.match(deriveTexte, /^\/\/ DERIVED COPY — do not edit\./, "l'en-tête dit que le fichier est dérivé");
  assert.match(deriveTexte, /samples\.push\(await send\(entry, measured\)\);/);

  // 2. Rejeu réel : un serveur enregistre chaque URL demandée.
  const urls = [];
  const serveur = createServer((req, res) => {
    urls.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(reponseBienFormee);
  });
  await new Promise((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const port = serveur.address().port;

  writeFileSync(
    replique,
    JSON.stringify({
      requests: [
        { name: 'q_nom#1', request: { method: 'POST', path: '/deces/_search', body: { query: { match: { NOM: 'MARTIN' } } } } },
        { name: 'agg_last_sex_birthdate#1', request: { method: 'POST', path: '/deces/_search', body: { size: 0, aggs: { sex: {} } } } },
        { name: 'bulk_link_chunk_50#1', request: { method: 'POST', path: '/_msearch', body_ndjson: chunkLien50 } },
      ],
      generator: { sets: 1, seed: 42 },
    }),
  );

  const run = await commande(TSX, [
    derive,
    '--url',
    `http://127.0.0.1:${port}`,
    '--replay',
    replique,
    '--index',
    'deces_bench',
    '--out',
    rapport,
    '--rounds',
    '2',
    '--concurrency',
    '2',
    '--link-concurrency',
    '1',
  ]);
  await new Promise((resolve) => serveur.close(resolve));
  assert.equal(run.code, 0, `tsx a échoué : ${run.erreur}`);

  const recherches = urls.filter((u) => u.includes('/_search'));
  const mesurees = recherches.filter((u) => u.includes('request_cache=false'));
  const nonMesurees = recherches.filter((u) => !u.includes('request_cache=false'));
  // 2 entrées de recherche : chauffe (2) + round informatif caches ouverts (2)
  // sans le paramètre ; 2 rounds mesurés (4) avec.
  assert.equal(nonMesurees.length, 4, `_search mesurées sans paramètre : ${nonMesurees.join(' ')}`);
  assert.equal(mesurees.length, 4, `_search mesurées avec paramètre : ${mesurees.join(' ')}`);
  // Les `_msearch` du lien ne changent pas : aucun moteur ne les met en cache.
  const liens = urls.filter((u) => u.includes('/_msearch'));
  assert.equal(liens.length, 3, `_msearch : ${liens.join(' ')}`);
  assert.ok(liens.every((u) => !u.includes('request_cache')), 'les _msearch restent intactes');

  // 3. Le rapport dit d'où vient le pilote et garde le round caches ouverts.
  const json = JSON.parse(readFileSync(rapport, 'utf8'));
  assert.equal(json.search.all.count, 4);
  assert.equal(json.driver_patch.schema, 'campaign-v1/load-driver-patch');
  assert.equal(json.driver_patch.measured_request_cache, false);
  assert.equal(json.driver_patch.cache_on_round.all.count, 2);
  assert.ok(Number.isFinite(json.driver_patch.cache_on_round.all.p95_ms));
});

test('une source qui n\'est pas celle épinglée échoue sans écrire de copie', async () => {
  const racine = dossierTemporaire('r20-ko-');
  const source = readFileSync(SOURCE_SURCH, 'utf8');
  // Une ancre retirée : le pilote a changé, la copie doit refuser de se faire.
  const casse = join(racine, 'autre.ts');
  writeFileSync(casse, source.replace('samples.push(await send(entry));', 'samples.push(await send(entree));'));
  const derive = join(racine, 'derive.ts');
  const sortie = await node([OUTIL, '--source', casse, '--dest', derive]);
  assert.equal(sortie.code, 1, 'sortie 1 attendue sur une source inattendue');
  assert.match(sortie.erreur, /run-passes-measured/);
  assert.equal(existsSync(derive), false, 'aucune copie ne doit être écrite');
});

test('CACHE_ON_ROUND=0 retire le round informatif : le delta de cache d’une jambe mesurée est lisible', { skip: sansTsx }, async () => {
  // R20 côté runner : `run-b.sh` lit le compteur `_stats/request_cache` d'ES
  // autour de chaque jambe mesurée. Tant que la copie dérivée garde son round
  // « caches ouverts » dans la même jambe, les hits de ce round entrent dans le
  // delta et G0 devient illisible. Le round informatif est donc désactivable,
  // et c'est la preuve attendue ici : plus aucune recherche non mesurée hors
  // chauffe, et un round informatif vide.
  const racine = dossierTemporaire('r20-cache-off-');
  const derive = join(racine, 'deces-backend-load.ts');
  const replique = join(racine, 'load.json');
  const rapport = join(racine, 'load-report.json');

  const sortie = await node([OUTIL, '--source', SOURCE_SURCH, '--dest', derive]);
  assert.equal(sortie.code, 0, sortie.erreur);

  const urls = [];
  const serveur = createServer((req, res) => {
    urls.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(reponseBienFormee);
  });
  await new Promise((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const port = serveur.address().port;

  writeFileSync(
    replique,
    JSON.stringify({
      requests: [
        { name: 'q_nom#1', request: { method: 'POST', path: '/deces/_search', body: { query: { match: { NOM: 'MARTIN' } } } } },
        { name: 'agg_last_sex_birthdate#1', request: { method: 'POST', path: '/deces/_search', body: { size: 0, aggs: { sex: {} } } } },
        // B1 : une phase de lien vide rejette le corpus avant toute requête.
        { name: 'bulk_link_chunk_50#1', request: { method: 'POST', path: '/_msearch', body_ndjson: chunkLien50 } },
      ],
      generator: { sets: 1, seed: 42 },
    }),
  );

  const run = await commande(
    TSX,
    [derive, '--url', `http://127.0.0.1:${port}`, '--replay', replique, '--index', 'deces_bench', '--out', rapport, '--rounds', '2', '--concurrency', '2', '--link-concurrency', '1'],
    { env: { ...process.env, CACHE_ON_ROUND: '0' } },
  );
  await new Promise((resolve) => serveur.close(resolve));
  assert.equal(run.code, 0, `tsx a échoué : ${run.erreur}`);

  const recherches = urls.filter((u) => u.includes('/_search'));
  const mesurees = recherches.filter((u) => u.includes('request_cache=false'));
  const nonMesurees = recherches.filter((u) => !u.includes('request_cache=false'));
  assert.equal(mesurees.length, 4);
  // Chauffe seule : 2 entrées × 1 passe, sans round informatif.
  assert.equal(nonMesurees.length, 2, `non mesurées : ${nonMesurees.join(' ')}`);

  const json = JSON.parse(readFileSync(rapport, 'utf8'));
  assert.equal(json.driver_patch.cache_on_round.all.count, 0);
  assert.equal(json.search.all.count, 4);
});

// fix3, tâche 4 (addendum 2026-12-07, « Measurement conditions confirmed by
// surch ») : le tri mono-champ de surch 4a578ce doit passer par le parcours
// ordonné des termes ; sinon il retombe en silence sur le chemin `_source` et le
// p95 monte vers 3 s. La preuve est le compteur
// `surch_field_sort_ordered_terms_total` de `/_prometheus_metrics`, relu AVANT et
// APRÈS chaque passe. Ici un faux surch l'incrémente à chaque `_search` triée :
// le rapport doit porter une entrée par passe, avec `grew` vrai sur les passes de
// recherche, et le compteur ne doit jamais être lu sans ORDERED_SORT_METRIC=1.
function fauxSurch({ trie = true, metriques = 200 } = {}) {
  const urls = [];
  let compteur = 0;
  const serveur = createServer((req, res) => {
    urls.push(req.url);
    let corps = '';
    req.on('data', (b) => (corps += b));
    req.on('end', () => {
      if (req.url.startsWith('/_prometheus_metrics')) {
        res.statusCode = metriques;
        res.setHeader('content-type', 'text/plain');
        // Enregistré au premier usage, comme le compteur réel : absent tant que 0.
        res.end(
          '# TYPE surch_search_cache_hit_total counter\nsurch_search_cache_hit_total 0\n' +
            (compteur > 0 ? `# TYPE surch_field_sort_ordered_terms_total counter\nsurch_field_sort_ordered_terms_total ${compteur}\n` : ''),
        );
        return;
      }
      if (trie && req.url.includes('/_search') && corps.includes('"sort"')) compteur += 1;
      res.setHeader('content-type', 'application/json');
      res.end(reponseBienFormee);
    });
  });
  return { serveur, urls };
}

const repliqueTri = (chemin) =>
  writeFileSync(
    chemin,
    JSON.stringify({
      requests: [
        { name: 'adv_last_sort_birthdate#1', request: { method: 'POST', path: '/deces/_search', body: { query: { match: { NOM: 'MARTIN' } }, sort: [{ DATE_NAISSANCE: 'asc' }] } } },
        { name: 'q_nom#1', request: { method: 'POST', path: '/deces/_search', body: { query: { match: { NOM: 'MARTIN' } } } } },
        { name: 'bulk_link_chunk_50#1', request: { method: 'POST', path: '/_msearch', body_ndjson: chunkLien50 } },
      ],
      generator: { sets: 1, seed: 42 },
    }),
  );

async function rejoue(racine, { env = {}, serveurOpts = {} } = {}) {
  const derive = join(racine, 'deces-backend-load.ts');
  const replique = join(racine, 'load.json');
  const rapport = join(racine, 'load-report.json');
  const sortie = await node([OUTIL, '--source', SOURCE_SURCH, '--dest', derive]);
  assert.equal(sortie.code, 0, sortie.erreur);
  repliqueTri(replique);
  const { serveur, urls } = fauxSurch(serveurOpts);
  await new Promise((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const port = serveur.address().port;
  const run = await commande(
    TSX,
    [derive, '--url', `http://127.0.0.1:${port}`, '--replay', replique, '--index', 'deces_bench', '--out', rapport, '--rounds', '2', '--concurrency', '1', '--link-concurrency', '1'],
    { env: { ...process.env, ...env } },
  );
  await new Promise((resolve) => serveur.close(resolve));
  assert.equal(run.code, 0, `tsx a échoué : ${run.erreur}`);
  return { json: JSON.parse(readFileSync(rapport, 'utf8')), urls };
}

test('ORDERED_SORT_METRIC=1 : le compteur du tri ordonné est relu avant et après CHAQUE passe', { skip: sansTsx }, async () => {
  const { json, urls } = await rejoue(dossierTemporaire('fix3-tri-'), { env: { ORDERED_SORT_METRIC: '1' } });
  const tri = json.driver_patch.ordered_sort;
  assert.ok(tri, 'driver_patch.ordered_sort absent');
  assert.equal(tri.metric, 'surch_field_sort_ordered_terms_total');
  // Passes : chauffe + caches ouverts + 2 mesurées (recherche), chauffe + 2 mesurées (lien) = 7.
  assert.equal(tri.passes.length, 7, JSON.stringify(tri.passes));
  const recherche = tri.passes.filter((p) => p.kind === 'search');
  const lien = tri.passes.filter((p) => p.kind === 'link');
  assert.equal(recherche.length, 4);
  assert.equal(lien.length, 3);
  assert.equal(recherche.filter((p) => p.measured).length, 2);
  // Chaque passe de recherche trie une fois : le compteur avance de 1, du 0
  // « absent mais 200 » jusqu'à 4.
  assert.deepEqual(recherche.map((p) => [p.before.value, p.after.value, p.grew]), [[0, 1, true], [1, 2, true], [2, 3, true], [3, 4, true]]);
  assert.equal(recherche[0].before.present, false, 'avant le premier tri, le compteur n’est pas encore enregistré');
  assert.equal(recherche[0].before.http_status, 200);
  // Le lien ne trie pas : le compteur ne bouge pas, et c'est dit (grew=false).
  assert.ok(lien.every((p) => p.grew === false));
  // 2 lectures par passe, ni plus ni moins.
  assert.equal(urls.filter((u) => u.startsWith('/_prometheus_metrics')).length, 14);
});

test('sans ORDERED_SORT_METRIC, aucune lecture de /_prometheus_metrics (jambe ES) et ordered_sort = null', { skip: sansTsx }, async () => {
  const { json, urls } = await rejoue(dossierTemporaire('fix3-tri-es-'));
  assert.equal(json.driver_patch.ordered_sort, null);
  assert.equal(urls.filter((u) => u.startsWith('/_prometheus_metrics')).length, 0);
});

test('tri retombé sur le chemin _source : le compteur ne grandit pas, grew=false sur les passes mesurées', { skip: sansTsx }, async () => {
  const { json } = await rejoue(dossierTemporaire('fix3-tri-ko-'), { env: { ORDERED_SORT_METRIC: '1' }, serveurOpts: { trie: false } });
  const mesurees = json.driver_patch.ordered_sort.passes.filter((p) => p.kind === 'search' && p.measured);
  assert.equal(mesurees.length, 2);
  assert.ok(mesurees.every((p) => p.grew === false && p.after.value === 0 && p.after.present === false));
});

test('/_prometheus_metrics refusé : valeur null, grew null (preuve absente, pas nulle)', { skip: sansTsx }, async () => {
  const { json } = await rejoue(dossierTemporaire('fix3-tri-503-'), { env: { ORDERED_SORT_METRIC: '1' }, serveurOpts: { metriques: 503 } });
  const passe = json.driver_patch.ordered_sort.passes[0];
  assert.equal(passe.after.http_status, 503);
  assert.equal(passe.after.value, null);
  assert.equal(passe.grew, null);
});

// fix3 (W1-13, reste) : la preuve R20 de la VM A soustrayait du delta de jambe
// TOUTES les requêtes du round « caches ouverts », même celles qui ne touchaient
// pas le cache : de vrais hits sur les rounds mesurés pouvaient disparaître sous
// cette soustraction. Le pilote relit maintenant le compteur autour de CHAQUE
// passe ; la somme sur les seules passes mesurées est la preuve. Ici un faux ES
// compte un hit par `_search` SANS `request_cache=false` (chauffe et round
// informatif), plus un hit forcé sur une passe mesurée pour prouver qu'il se voit.
test('PASS_PROBE=es : hits du cache de requête comptés sur les SEULES passes mesurées (hit_count)', { skip: sansTsx }, async () => {
  const racine = dossierTemporaire('fix3-cache-es-');
  const derive = join(racine, 'deces-backend-load.ts');
  const replique = join(racine, 'load.json');
  const rapport = join(racine, 'load-report.json');
  assert.equal((await node([OUTIL, '--source', SOURCE_SURCH, '--dest', derive])).code, 0);
  repliqueTri(replique);
  let hits = 0;
  let mesureesVues = 0;
  const urls = [];
  const serveur = createServer((req, res) => {
    urls.push(req.url);
    req.resume();
    req.on('end', () => {
      if (req.url.startsWith('/_stats/request_cache')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ _all: { total: { request_cache: { memory_size_in_bytes: 1, evictions: 0, hit_count: hits, miss_count: 9 } } } }));
        return;
      }
      if (req.url.includes('/_search')) {
        if (!req.url.includes('request_cache=false')) hits += 1;
        else if ((mesureesVues += 1) === 3) hits += 1; // un hit réel dans un round mesuré
      }
      res.setHeader('content-type', 'application/json');
      res.end(reponseBienFormee);
    });
  });
  await new Promise((resolve) => serveur.listen(0, '127.0.0.1', resolve));
  const port = serveur.address().port;
  const run = await commande(
    TSX,
    [derive, '--url', `http://127.0.0.1:${port}`, '--replay', replique, '--index', 'deces_bench', '--out', rapport, '--rounds', '2', '--concurrency', '1', '--link-concurrency', '1'],
    { env: { ...process.env, PASS_PROBE: 'es' } },
  );
  await new Promise((resolve) => serveur.close(resolve));
  assert.equal(run.code, 0, run.erreur);
  const json = JSON.parse(readFileSync(rapport, 'utf8'));
  assert.equal(json.driver_patch.ordered_sort, null, 'pas de compteur de tri côté ES');
  assert.equal(json.driver_patch.pass_probe.probe, 'es');
  // chauffe (2) + caches ouverts (2) = 4 hits hors mesure, invisibles ici ; 1 hit mesuré.
  assert.equal(hits, 5);
  assert.equal(json.driver_patch.pass_probe.measured_request_cache_hits, 1);
  assert.equal(urls.filter((u) => u.startsWith('/_prometheus_metrics')).length, 0);
});
