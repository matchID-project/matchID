import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxyServer, createRecorder, prefixClauses } from './proxy.mjs';
import { compareProxyStats, formatProxyReport } from './proxy-report.mjs';
import { dossierTemporaire } from './chemins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// --------------------------------------------------------------------------
// Petit outillage : serveur amont simule, proxy reel, requetes HTTP.
// --------------------------------------------------------------------------

const ecouter = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

const fermer = (server) => new Promise((resolve) => server.close(() => resolve()));

const requete = (port, { method = 'GET', path = '/', body = null, headers = {} }) =>
  new Promise((resolve, reject) => {
    const request = {
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
    };
    import('node:http').then(({ request: httpRequest }) => {
      const req = httpRequest(request, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  });

const stats = async (port) => JSON.parse((await requete(port, { path: '/__bench_proxy/stats' })).body);
const reset = (port) => requete(port, { method: 'DELETE', path: '/__bench_proxy/stats' });

/** Monte un amont pilotable et un proxy devant lui. */
async function monterPile({ reponses = [], upstream = null, stack = 'es', now = undefined } = {}) {
  let appels = 0;
  const amont =
    upstream ||
    createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const index = Math.min(appels, reponses.length - 1);
        appels += 1;
        const reponse = reponses[index] || { status: 200, body: '{"ok":true}' };
        res.writeHead(reponse.status, { 'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch' });
        res.end(reponse.body);
      });
    });
  const amontPort = await ecouter(amont);
  const recorder = createRecorder({ stack, upstream: `http://127.0.0.1:${amontPort}` });
  const proxy = createProxyServer({ recorder, ...(now ? { now } : {}) });
  const port = await ecouter(proxy);
  return {
    port,
    recorder,
    appels: () => appels,
    async stop() {
      await fermer(proxy);
      if (!upstream) await fermer(amont);
    },
  };
}

const capture = (pile) => JSON.parse(JSON.stringify(pile.recorder.stats()));

// --------------------------------------------------------------------------
// Barriere 1 : 5xx. Un 503 rendu au backend doit faire echouer le rapport.
// --------------------------------------------------------------------------

test('un 5xx du moteur est enregistré et fait échouer le rapport', async () => {
  const pile = await monterPile({ reponses: [{ status: 503, body: '{"error":"unavailable"}' }] });
  try {
    const reponse = await requete(pile.port, { method: 'POST', path: '/deces/_search', body: '{"query":{}}' });
    assert.equal(reponse.status, 503);
    // L'en-tete moteur est retransmis tel quel : le client @elastic/elasticsearch
    // ne peut pas echouer sur un produit inconnu.
    assert.equal(reponse.headers['x-elastic-product'], 'Elasticsearch');

    const releve = await stats(pile.port);
    assert.equal(releve.totals.exchanges, 1);
    assert.equal(releve.totals.fiveXX, 1);
    assert.equal(releve.totals.twoXX, 0);

    const ok = compareProxyStats({ ...releve, stack: 'es' }, { ...releve, stack: 'surch' });
    assert.equal(ok.ok, false);
    assert.ok(ok.ecarts.some((ecart) => ecart.categorie === 'erreur.moteur'), formatProxyReport(ok));
  } finally {
    await pile.stop();
  }
});

// --------------------------------------------------------------------------
// Barriere 2 : retries. Une requete identique rejouee apres un echec.
// --------------------------------------------------------------------------

test('un retry après échec est compté ; deux succès identiques ne le sont pas', async () => {
  const pile = await monterPile({
    reponses: [
      { status: 503, body: '{"error":"unavailable"}' },
      { status: 200, body: '{"count":10000}' },
    ],
  });
  try {
    await requete(pile.port, { method: 'POST', path: '/deces/_search', body: '{"query":{"match_all":{}}}' });
    await requete(pile.port, { method: 'POST', path: '/deces/_search', body: '{"query":{"match_all":{}}}' });

    const releve = await stats(pile.port);
    assert.equal(releve.totals.retries, 1);
    assert.equal(releve.totals.fiveXX, 1);
    const rapport = compareProxyStats({ ...releve, stack: 'es' }, { ...releve, stack: 'surch' });
    assert.equal(rapport.ok, false);
    assert.ok(rapport.ecarts.some((ecart) => ecart.categorie === 'client.retry'), formatProxyReport(rapport));

    // Deux appels identiques qui réussissent ne sont pas des retries : un rejeu
    // peut légitimement répéter la même forme.
    await reset(pile.port);
    await requete(pile.port, { method: 'GET', path: '/deces/_count' });
    await requete(pile.port, { method: 'GET', path: '/deces/_count' });
    const apres = await stats(pile.port);
    assert.equal(apres.totals.retries, 0);
    assert.equal(apres.totals.exchanges, 2);
  } finally {
    await pile.stop();
  }
});

// --------------------------------------------------------------------------
// Barriere 3 : coupure de connexion vers le moteur.
// --------------------------------------------------------------------------

test('une coupure de connexion amont est comptée et rendue en 502', async () => {
  const amont = createServer(() => {});
  const amontPort = await ecouter(amont);
  await fermer(amont);
  const recorder = createRecorder({ stack: 'surch', upstream: `http://127.0.0.1:${amontPort}` });
  const proxy = createProxyServer({ recorder });
  const port = await ecouter(proxy);
  try {
    const reponse = await requete(port, { method: 'GET', path: '/deces/_count' });
    assert.equal(reponse.status, 502);
    const releve = await stats(port);
    assert.equal(releve.totals.upstreamErrors, 1);
    assert.equal(releve.totals.fiveXX, 1);
    const rapport = compareProxyStats({ totals: { exchanges: 0 } }, releve);
    assert.equal(rapport.ok, false);
    assert.ok(rapport.ecarts.some((ecart) => ecart.categorie === 'erreur.transport'), formatProxyReport(rapport));
  } finally {
    await fermer(proxy);
  }
});

// --------------------------------------------------------------------------
// Barriere 4 : DSL. Meme forme et meme empreinte de corps de chaque cote.
// --------------------------------------------------------------------------

test('deux backends qui envoient le même DSL passent, un corps différent échoue', async () => {
  const es = await monterPile({ stack: 'es' });
  const surch = await monterPile({ stack: 'surch' });
  try {
    for (const pile of [es, surch]) {
      await requete(pile.port, { method: 'POST', path: '/deces/_search', body: '{"query":{"match_all":{}},"size":10}' });
      await requete(pile.port, { method: 'GET', path: '/deces/_count' });
    }

    const identique = compareProxyStats(capture(es), capture(surch));
    assert.equal(identique.ok, true, formatProxyReport(identique));
    assert.equal(identique.dsl.requetesDistinctes.es, 2);
    assert.equal(identique.dsl.requetesDistinctes.surch, 2);

    // Un seul octet de DSL différent (taille de page) doit être nommé.
    await requete(surch.port, { method: 'POST', path: '/deces/_search', body: '{"query":{"match_all":{}},"size":11}' });
    const different = compareProxyStats(capture(es), capture(surch));
    assert.equal(different.ok, false);
    assert.equal(different.dsl.enTrop, 1);
    assert.ok(
      different.ecarts.some((ecart) => ecart.categorie === 'dsl.en_trop' && ecart.message.includes('_search')),
      formatProxyReport(different),
    );

    // Une requête absente d'un côté est nommée aussi.
    await requete(es.port, { method: 'POST', path: '/deces/_msearch', body: '{}\n{"query":{}}\n' });
    const manquante = compareProxyStats(capture(es), capture(surch));
    assert.equal(manquante.dsl.manquantes, 1);
    assert.ok(manquante.ecarts.some((ecart) => ecart.categorie === 'dsl.manquant'));

    // Un même DSL envoyé 2 fois d'un côté et 1 fois de l'autre est un écart
    // d'effectif, pas seulement de forme.
    await requete(es.port, { method: 'GET', path: '/deces/_count' });
    const effectif = compareProxyStats(capture(es), capture(surch));
    assert.ok(effectif.ecarts.some((ecart) => ecart.categorie === 'dsl.effectif'), formatProxyReport(effectif));
  } finally {
    await es.stop();
    await surch.stop();
  }
});

// --------------------------------------------------------------------------
// Barriere 5 : un releve vide ne vaut pas preuve.
// --------------------------------------------------------------------------

test('un relevé vide échoue au lieu de passer silencieusement', async () => {
  const vide = { stack: 'es', upstream: 'http://x', totals: { exchanges: 0, twoXX: 0, fourXX: 0, fiveXX: 0, retries: 0, upstreamErrors: 0, bytesIn: 0, bytesOut: 0 }, byPath: [], dsl: { count: 0, total: 0, multiset: [] } };
  const rapport = compareProxyStats(vide, vide);
  assert.equal(rapport.ok, false);
  assert.equal(rapport.ecarts.filter((ecart) => ecart.categorie === 'releve.vide').length, 2);

  const releve = await (async () => {
    const pile = await monterPile({ stack: 'es' });
    try {
      await requete(pile.port, { method: 'GET', path: '/deces/_count' });
      return capture(pile);
    } finally {
      await pile.stop();
    }
  })();
  assert.equal(compareProxyStats(releve, releve).ok, true);
});

// --------------------------------------------------------------------------
// Controle : sante, remise a zero, et CLI.
// --------------------------------------------------------------------------

test('les endpoints de contrôle répondent et la remise à zéro vide le relevé', async () => {
  const pile = await monterPile({ stack: 'es' });
  try {
    const sante = await requete(pile.port, { path: '/__bench_proxy/health' });
    assert.equal(sante.status, 200);
    assert.equal(JSON.parse(sante.body).ok, true);

    await requete(pile.port, { method: 'GET', path: '/deces/_count' });
    assert.equal((await stats(pile.port)).totals.exchanges, 1);

    const remise = await reset(pile.port);
    assert.equal(remise.status, 200);
    assert.equal((await stats(pile.port)).totals.exchanges, 0);

    const inconnu = await requete(pile.port, { path: '/__bench_proxy/inconnu' });
    assert.equal(inconnu.status, 404);
  } finally {
    await pile.stop();
  }
});

test('le CLI proxy-report sort 0 à l’identique, 1 sur écart et écrit le rapport', async () => {
  const dir = dossierTemporaire('proxy-report-');
  try {
    const base = {
      schema: 'bench.engine-proxy.v1',
      stack: 'es',
      upstream: 'http://x',
      startedAt: '2026-12-03T00:00:00.000Z',
      generatedAt: '2026-12-03T00:00:01.000Z',
      totals: { exchanges: 2, twoXX: 2, fourXX: 0, fiveXX: 0, retries: 0, upstreamErrors: 0, bytesIn: 10, bytesOut: 20 },
      dropped: 0,
      byPath: [{ path: '/deces/_count', method: 'GET', n: 2, p50: 3, p95: 4, p99: 4, statuts: { 200: 2 } }],
      dsl: { count: 1, total: 2, multiset: [{ method: 'GET', path: '/deces/_count', bodySha: 'abc', n: 2 }] },
      sample: [],
    };
    const okPath = join(dir, 'es.json');
    const badPath = join(dir, 'surch.json');
    const outPath = join(dir, 'rapport.json');
    writeFileSync(okPath, JSON.stringify(base));
    writeFileSync(badPath, JSON.stringify({ ...base, stack: 'surch', totals: { ...base.totals, fiveXX: 1 } }));

    const run = (args) => spawnSync(process.execPath, [join(HERE, 'proxy-report.mjs'), ...args], { encoding: 'utf8' });
    const okRun = run(['--es', okPath, '--surch', okPath]);
    assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
    assert.match(okRun.stdout, /Barrières proxy : ok/);

    const badRun = run(['--es', okPath, '--surch', badPath, '--out', outPath]);
    assert.equal(badRun.status, 1, badRun.stderr || badRun.stdout);
    assert.match(badRun.stdout, /ECHEC erreur\.moteur/);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(written.ok, false);

    const usage = run(['--es', okPath]);
    assert.equal(usage.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------
// Barrière 6 : unicité de l'enregistrement. Un échange de 0 ms était compté
// deux fois (`end` amont + `close` client, garde `record.ms` faux à 0) : les
// effectifs DSL de la pile la plus rapide doublaient et le rapport échouait à
// tort. Un échange = un enregistrement, quelle que soit sa durée.
// --------------------------------------------------------------------------

test('un échange de 0 ms est enregistré une seule fois', async () => {
  // Horloge figée dans le proxy : `now() - started` vaut exactement 0, comme
  // sur une réponse surch servie en 0 ms. Sans le drapeau d'enregistrement,
  // `end` amont *et* `close` client ajoutaient chacun un enregistrement, et
  // les effectifs DSL de la pile la plus rapide doublaient.
  const pile = await monterPile({
    reponses: [{ status: 200, body: '{"ok":true}' }],
    stack: 'surch',
    now: () => 0,
  });
  try {
    const reponse = await requete(pile.port, { method: 'POST', path: '/deces/_search', body: '{"query":{"match_all":{}}}' });
    assert.equal(reponse.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const releve = await stats(pile.port);
    assert.equal(releve.totals.exchanges, 1, `un échange a été compté ${releve.totals.exchanges} fois`);
    assert.equal(releve.cases ? releve.cases.length : releve.dsl.total, 1);
    const effectifTotal = releve.dsl.multiset.reduce((total, entree) => total + entree.n, 0);
    assert.equal(effectifTotal, 1);
    assert.equal(releve.sample.length, 1);
    // La durée nulle reste visible : le garde porte sur l'enregistrement, pas
    // sur la mesure.
    assert.equal(releve.sample[0].ms, 0);
  } finally {
    await pile.stop();
  }
});

// --------------------------------------------------------------------------
// run-c (image M3) : longueurs des clauses `prefix` vues par le moteur.
// --------------------------------------------------------------------------

test('prefixClauses lit JSON et NDJSON, ignore les autres chemins et les corps illisibles', () => {
  const corps = JSON.stringify({ query: { bool: { must: [{ prefix: { DATE_NAISSANCE: '1936' } }, { prefix: { DATE_DECES: { value: '2024', boost: 1 } } }] } } });
  assert.deepEqual(prefixClauses(Buffer.from(corps), '/deces/_search'), [
    { field: 'DATE_NAISSANCE', length: 4 },
    { field: 'DATE_DECES', length: 4 },
  ]);
  const ndjson = `{"index":"deces"}\n${JSON.stringify({ query: { prefix: { DATE_DECES: '2024012' } } })}\n`;
  assert.deepEqual(prefixClauses(Buffer.from(ndjson), '/_msearch'), [{ field: 'DATE_DECES', length: 7 }]);
  assert.deepEqual(prefixClauses(Buffer.from(corps), '/deces/_doc/1'), []);
  assert.deepEqual(prefixClauses(Buffer.from('pas du json'), '/deces/_search'), []);
  assert.deepEqual(prefixClauses(Buffer.alloc(0), '/deces/_search'), []);
});

test('le relevé compte les longueurs de préfixe par champ, remise à zéro comprise', async () => {
  const pile = await monterPile({ stack: 'surch' });
  try {
    const corps = (valeur) => JSON.stringify({ query: { prefix: { DATE_NAISSANCE: { value: valeur } } } });
    await requete(pile.port, { method: 'POST', path: '/deces/_search', body: corps('1936') });
    await requete(pile.port, { method: 'POST', path: '/deces/_search', body: corps('1937') });
    await requete(pile.port, { method: 'POST', path: '/deces/_search', body: corps('193') });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const releve = await stats(pile.port);
    assert.deepEqual(releve.prefixes, { DATE_NAISSANCE: { 3: 1, 4: 2 } });
    await reset(pile.port);
    assert.deepEqual((await stats(pile.port)).prefixes, {});
  } finally {
    await pile.stop();
  }
});
