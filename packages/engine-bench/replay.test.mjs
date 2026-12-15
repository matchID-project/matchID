import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jouerSondeAgg, lireTemoins, rejouer } from './replay.mjs';
import { compareCaptures, formatReport } from './compare.mjs';
import { dossierTemporaire } from './chemins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const IDENTIFIANTS = { user: 'compte-de-banc', password: 'mot-de-passe-de-banc' };

// Le rejeu doit tourner pendant que la pile simulée répond : `spawn` et non
// `spawnSync`, qui bloquerait la boucle d'événements du serveur de test.
const executer = (args, env) =>
  new Promise((resolve) => {
    const enfant = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

// Pile simulée sur la boucle locale : aucune image, aucun conteneur. Elle sert
// uniquement à exercer la capture des flux bulk de `replay.mjs`.
const demarrerPile = (comportement) =>
  new Promise((resolve) => {
    const serveur = createServer(async (req, res) => {
      req.on('data', () => {});
      await new Promise((fini) => req.on('end', fini));
      const url = new URL(req.url, 'http://127.0.0.1');
      const json = (corps, statut = 200) => {
        res.writeHead(statut, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(corps));
      };
      if (url.pathname.endsWith('/auth')) return json({ access_token: 'jeton-de-test' });
      if (req.method === 'POST' && url.pathname.endsWith('/search/csv')) return json({ msg: 'started', id: 'job-1' });
      if (url.pathname.endsWith('/search/csv/job-1') || url.pathname.endsWith('/search/json/job-1')) {
        const format = url.pathname.endsWith('/search/csv/job-1') ? 'csv' : 'json';
        if (!comportement.termine) return json({ status: 'active', id: 'job-1', progress: 20 });
        const corps = format === 'csv' ? comportement.csv : JSON.stringify(comportement.json);
        res.writeHead(200, {
          'content-type': format === 'csv' ? 'text/csv' : 'application/json',
          job: JSON.stringify({ id: 'job-1', rows: comportement.rows, columns: 3 }),
        });
        return res.end(corps);
      }
      json({ msg: 'inconnu' }, 404);
    });
    serveur.listen(0, '127.0.0.1', () => {
      resolve({
        api: `http://127.0.0.1:${serveur.address().port}`,
        fermer: () => new Promise((fini) => serveur.close(fini)),
      });
    });
  });

const ENTETE_CSV = 'Prenom,Nom,Date,score,id\n';
const LIGNES_CSV = Array.from({ length: 3 }, (_, i) => `P,N,19301001,1,ins_${i}\n`).join('');
const ENTREES_JSON = Array.from({ length: 4 }, (_, i) => ({ metadata: { sourceLineNumber: i } }));

const jouerBulk = async (comportement, options = {}) => {
  const pile = await demarrerPile(comportement);
  try {
    const capture = await rejouer(pile.api, [{ id: 'bulk_test', flux: 'bulk', lignes: 3, ...(options.cas || {}) }], {
      identifiants: IDENTIFIANTS,
      label: 'pile-simulee',
      deadlineMs: options.deadlineMs ?? 240000,
    });
    return capture;
  } finally {
    await pile.fermer();
  }
};

test('un job qui ne termine pas à l’échéance est capturé inachevé et fait échouer la comparaison', async () => {
  const capture = await jouerBulk({ termine: false }, { deadlineMs: 0 });
  assert.deepEqual(
    capture.cases.map((cas) => cas.id),
    ['bulk_test_submit', 'bulk_test_csv', 'bulk_test_json'],
  );
  for (const id of ['bulk_test_csv', 'bulk_test_json']) {
    const cas = capture.cases.find((entree) => entree.id === id);
    assert.equal(cas.inacheve, true, `le cas ${id} doit être marqué inachevé`);
  }

  // Comparé à lui-même : le job inachevé ne peut pas passer pour un accord.
  const rapport = compareCaptures(capture, { ...capture, stack: 'surch' });
  assert.equal(rapport.ok, false, formatReport(rapport));
  const echec = rapport.failures.find((entree) => entree.id === 'bulk_test_csv');
  assert.equal(echec.category, 'job.inacheve');
  assert.match(echec.message, /référence et surch/);
});

test('un job terminé capture les deux sorties avec leurs invariants respectifs', async () => {
  const capture = await jouerBulk({
    termine: true,
    rows: 4,
    csv: ENTETE_CSV + LIGNES_CSV,
    json: ENTREES_JSON,
  });
  assert.deepEqual(
    capture.cases.map((cas) => cas.id),
    ['bulk_test_submit', 'bulk_test_poll', 'bulk_test_csv', 'bulk_test_json'],
  );
  const csv = capture.cases.find((entree) => entree.id === 'bulk_test_csv');
  const json = capture.cases.find((entree) => entree.id === 'bulk_test_json');
  assert.deepEqual(csv.invariants, { csvLignes: 'job-rows' });
  assert.deepEqual(json.invariants, { jsonLignes: 'job-rows' });
  assert.equal(csv.inacheve, undefined);
  assert.equal(json.inacheve, undefined);
  assert.equal(capture.cases.find((entree) => entree.id === 'bulk_test_poll').exclu, true);

  const rapport = compareCaptures(capture, { ...capture, stack: 'surch' });
  assert.equal(rapport.ok, true, formatReport(rapport));
});

test('une sortie JSON tronquée mais valide est attrapée par l’invariant du rejeu', async () => {
  const capture = await jouerBulk({
    termine: true,
    rows: 4,
    csv: ENTETE_CSV + LIGNES_CSV,
    json: ENTREES_JSON.slice(0, 2),
  });
  const rapport = compareCaptures(capture, { ...capture, stack: 'surch' });
  assert.equal(rapport.ok, false, formatReport(rapport));
  const echec = rapport.failures.find((entree) => entree.id === 'bulk_test_json');
  assert.equal(echec.category, 'coherence.jsonLignes');
  assert.equal(echec.entreesJson, 2);
  assert.equal(echec.totalResults, 4);
});

test('le rejeu bloque quand docker logs échoue, au lieu de compter zéro', async () => {
  const pile = await demarrerPile({ termine: true, rows: 51, csv: ENTETE_CSV + LIGNES_CSV, json: ENTREES_JSON });
  const dossier = dossierTemporaire('replay-cli-');
  try {
    const env = join(dossier, 'bench.env.test');
    writeFileSync(env, 'BENCH_TOKEN_USER=compte-de-banc\nBENCH_TOKEN_PASSWORD=mot-de-passe-de-banc\n');
    const bin = join(dossier, 'bin');
    mkdirSync(bin);
    const docker = join(bin, 'docker');
    writeFileSync(docker, "#!/bin/sh\necho 'Error: No such container: backend-test' >&2\nexit 1\n");
    chmodSync(docker, 0o755);

    const run = await executer(
      [
        join(HERE, 'replay.mjs'),
        '--api', pile.api,
        '--label', 'pile',
        '--out', join(dossier, 'out'),
        '--env', env,
        '--docker-logs', 'backend-test',
      ],
      { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    );
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.match(run.stdout, /ECHEC collecte backend-test/);

    const resume = JSON.parse(readFileSync(join(dossier, 'out', 'resume.json'), 'utf8'));
    assert.equal(resume.ok, false);
    assert.equal(resume.journaux.collecte.length, 1);
    assert.equal(resume.journaux.collecte[0].conteneur, 'backend-test');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await pile.fermer();
  }
});

test('sans --docker-logs, le rejeu dit que la barrière des journaux n’est pas exercée', async () => {
  const pile = await demarrerPile({ termine: true, rows: 4, csv: ENTETE_CSV + LIGNES_CSV, json: ENTREES_JSON });
  const dossier = dossierTemporaire('replay-sans-logs-');
  try {
    const env = join(dossier, 'bench.env.test');
    writeFileSync(env, 'BENCH_TOKEN_USER=compte-de-banc\nBENCH_TOKEN_PASSWORD=mot-de-passe-de-banc\n');

    const run = await executer(
      [join(HERE, 'replay.mjs'), '--api', pile.api, '--label', 'pile', '--out', join(dossier, 'out'), '--env', env],
      process.env,
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /barrière des journaux NON exercée/);

    const resume = JSON.parse(readFileSync(join(dossier, 'out', 'resume.json'), 'utf8'));
    assert.equal(resume.mode, 'api');
    assert.equal(resume.journaux, null);
    const avertissements = resume.avertissements.join(' | ');
    assert.match(avertissements, /barrière des journaux NON exercée/);
    // `--api` est un mode de capture : le résumé le dit, il ne rend pas de
    // verdict de parité.
    assert.match(avertissements, /mode capture/);
    assert.equal(resume.ok, true);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await pile.fermer();
  }
});

test('la déclaration d’échec attendu est recopiée sur les sous-cas _csv et _json', async () => {
  const declaration = 'défaut ProcessStream (test) : export vide à N multiple de 50';
  // Export vide des deux côtés : la déclaration doit tolérer l'échec interne.
  const capture = await jouerBulk({ termine: true, rows: 4, csv: ENTETE_CSV, json: [] }, { cas: { echecAttendu: declaration } });
  for (const id of ['bulk_test_csv', 'bulk_test_json']) {
    assert.equal(capture.cases.find((entree) => entree.id === id).echecAttendu, declaration, `le cas ${id} doit porter la déclaration`);
  }
  const tolere = compareCaptures(capture, { ...capture, stack: 'surch' });
  assert.equal(tolere.ok, true, formatReport(tolere));
  assert.deepEqual(
    tolere.cases.filter((entree) => entree.echecAttendu).map((entree) => entree.id),
    ['bulk_test_csv', 'bulk_test_json'],
  );

  // Export conforme : la déclaration est devenue fausse, donc bloquante.
  const conforme = await jouerBulk(
    { termine: true, rows: 4, csv: ENTETE_CSV + LIGNES_CSV, json: ENTREES_JSON },
    { cas: { echecAttendu: declaration } },
  );
  const bloque = compareCaptures(conforme, { ...conforme, stack: 'surch' });
  assert.equal(bloque.ok, false, formatReport(bloque));
  assert.deepEqual(
    bloque.failures.filter((entree) => entree.category === 'attendu.echec').map((entree) => entree.id),
    ['bulk_test_csv', 'bulk_test_json'],
  );
});

// --- B9 : témoins à l'échelle du corpus -------------------------------------

const temoinsValides = () =>
  ({
    schema: 'bench.temoins.v1',
    generated_at: '2026-12-07T10:00:00.000Z',
    corpus: '/srv/bench/in/corpus/deces-28M.ndjson.zst',
    lignes: 57835022,
    documents: 28917511,
    illisibles: 0,
    ok: true,
    avertissements: [],
    recherches: [
      { nom: 'RUMIANO', prenoms: 'FERNANDO', naissance: '19301001', uid: 'ins_04123456', candidats: 1, trouve: true, ambigu: false },
      { nom: 'BONNET', prenoms: 'YVONNE', naissance: '19380514', uid: 'ins_05000002', candidats: 1, trouve: true, ambigu: false },
      { nom: 'GEOFFRAY', prenoms: 'RAYMONDE', naissance: '19360408', uid: 'ins_06000003', candidats: 1, trouve: true, ambigu: false },
    ],
  });

test('lireTemoins refuse un schéma inconnu et un témoin sans UID', () => {
  const dossier = dossierTemporaire('replay-temoins-lecture-');
  try {
    const bon = join(dossier, 'bon.json');
    writeFileSync(bon, JSON.stringify(temoinsValides()));
    assert.equal(lireTemoins(bon).recherches[0].uid, 'ins_04123456');

    const autre = join(dossier, 'autre.json');
    writeFileSync(autre, JSON.stringify({ schema: 'bench.verdict.v1' }));
    assert.throws(() => lireTemoins(autre), /schéma inattendu/);

    // Un témoin introuvable (uid null) ne doit pas être rejoué : « vide = vide »
    // des deux côtés passerait pour un accord.
    const incomplet = temoinsValides();
    incomplet.recherches[2] = { ...incomplet.recherches[2], uid: null, trouve: false };
    const chemin = join(dossier, 'incomplet.json');
    writeFileSync(chemin, JSON.stringify(incomplet));
    assert.throws(() => lireTemoins(chemin), /témoin\(s\) sans UID : GEOFFRAY RAYMONDE/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un rapport de témoins inutilisable arrête le rejeu (sortie 2), sans HTTP', async () => {
  const dossier = dossierTemporaire('replay-temoins-refus-');
  try {
    const env = join(dossier, 'bench.env.test');
    writeFileSync(env, 'BENCH_TOKEN_USER=compte-de-banc\nBENCH_TOKEN_PASSWORD=mot-de-passe-de-banc\n');
    const chemin = join(dossier, 'temoins.json');
    writeFileSync(chemin, JSON.stringify({ schema: 'bench.temoins.v1', recherches: [{ nom: 'RUMIANO', prenoms: 'FERNANDO', uid: null }] }));
    const run = await executer(
      [join(HERE, 'replay.mjs'), '--api', 'http://127.0.0.1:1', '--label', 'pile', '--out', join(dossier, 'out'), '--env', env, '--temoins', chemin],
      process.env,
    );
    assert.equal(run.status, 2, run.stderr || run.stdout);
    assert.match(run.stderr, /témoin\(s\) sans UID/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('sous --temoins, id_get lit l’UID à l’échelle et le résumé le prouve', async () => {
  const pile = await demarrerPile({ termine: true, rows: 4, csv: ENTETE_CSV + LIGNES_CSV, json: ENTREES_JSON });
  const dossier = dossierTemporaire('replay-temoins-cli-');
  try {
    const env = join(dossier, 'bench.env.test');
    writeFileSync(env, 'BENCH_TOKEN_USER=compte-de-banc\nBENCH_TOKEN_PASSWORD=mot-de-passe-de-banc\n');
    const chemin = join(dossier, 'temoins.json');
    writeFileSync(chemin, JSON.stringify(temoinsValides()));

    const run = await executer(
      [join(HERE, 'replay.mjs'), '--api', pile.api, '--label', 'pile', '--out', join(dossier, 'out'), '--env', env, '--temoins', chemin],
      process.env,
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /témoins à l'échelle \(id_get → ins_04123456/);

    const resume = JSON.parse(readFileSync(join(dossier, 'out', 'resume.json'), 'utf8'));
    assert.equal(resume.temoins.uid, 'ins_04123456');
    assert.equal(resume.temoins.documents, 28917511);

    // La capture porte l'UID réel : le comparateur compare bien le bon objet.
    const capture = JSON.parse(readFileSync(join(dossier, 'out', 'capture.json'), 'utf8'));
    const idGet = capture.cases.find((entree) => entree.id === 'id_get');
    assert.equal(idGet.path, '/deces/api/v1/id/ins_04123456');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
    await pile.fermer();
  }
});

// exec-rehearsal §7 : l'export CSV de recherche n'écrit ni score ni id. Le rejeu
// relève, sur la même pile et juste après l'export, la même requête en JSON
// (scroll de l'export) ; le comparateur départage l'ordre avec ce compagnon.
const PERSONNES_EXPORT = [
  { id: 'ins_A', score: 0.9, last: 'MARTIN', first: ['MARIE', 'LOUISE'], date: '19300101' },
  { id: 'ins_B', score: 0.8, last: 'DURAND', first: ['JEANNE'], date: '19310202' },
  { id: 'ins_C', score: 0.8, last: 'PETIT', first: ['ANNE', 'MARIE'], date: '19320303' },
  { id: 'ins_D', score: 0.8, last: 'MOREAU', first: ['ODETTE'], date: '19330404' },
  { id: 'ins_E', score: 0.5, last: 'LEROY', first: ['SUZANNE'], date: '19340505' },
].map((p) => ({ score: p.score, source: 'INSEE', id: p.id, name: { first: p.first, last: p.last }, sex: 'F', birth: { date: p.date } }));

// Pile simulée d'export : CSV (score, scores et id retirés, date JJ/MM/AAAA) et
// recherche JSON paginée par scroll, deux personnes par page quelle que soit la
// taille demandée, pour que le compagnon suive plusieurs pages.
const demarrerPileExport = (ordre) =>
  new Promise((resolve) => {
    const requetes = [];
    const serveur = createServer(async (req, res) => {
      let brut = '';
      req.on('data', (morceau) => {
        brut += morceau;
      });
      await new Promise((fini) => req.on('end', fini));
      const url = new URL(req.url, 'http://127.0.0.1');
      requetes.push({ method: req.method, path: url.pathname + url.search, accept: req.headers.accept, corps: brut });
      const json = (corps) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(corps));
      };
      if (url.pathname.endsWith('/auth')) return json({ access_token: 'jeton-de-test' });
      const page = (depart) =>
        json({
          request: depart === 0 ? { sort: [{ score: 'desc' }], sex: 'F' } : { sort: [{ score: 'desc' }] },
          response: { total: ordre.length, maxScoreES: 3.2, size: 20, page: 1, delay: 1, persons: ordre.slice(depart, depart + 2), scrollId: `c${depart + 2}` },
        });
      if (req.method === 'POST' && url.pathname.endsWith('/search')) {
        if (req.headers.accept === 'text/csv') {
          const champ = (v) => (/[",]/.test(v) ? `"${v}"` : v);
          const lignes = ordre.map((p) =>
            ['INSEE', p.name.last, p.name.first.join(', '), p.sex, p.birth.date.replace(/(\d{4})(\d{2})(\d{2})/, '$3/$2/$1')].map(champ).join(','),
          );
          res.writeHead(200, { 'content-type': 'text/csv', 'total-results': String(ordre.length) });
          return res.end(`source,name last,name first,sex,birth date\n${lignes.join('\n')}\n`);
        }
        return page(0);
      }
      if (req.method === 'GET' && url.pathname.endsWith('/search') && url.searchParams.get('scrollId')) {
        return page(Number(url.searchParams.get('scrollId').slice(1)));
      }
      res.writeHead(404);
      res.end();
    });
    serveur.listen(0, '127.0.0.1', () => {
      resolve({
        api: `http://127.0.0.1:${serveur.address().port}`,
        requetes,
        fermer: () => new Promise((fini) => serveur.close(fini)),
      });
    });
  });

const CAS_EXPORT = {
  id: 'search_csv_export',
  kind: 'search',
  method: 'POST',
  path: '/deces/api/v1/search',
  headers: { accept: 'text/csv', 'content-type': 'application/json' },
  body: JSON.stringify({ sex: 'F' }),
  statutAttendu: 200,
  invariants: { csvLignes: 'total-results' },
  compagnonTri: true,
};

const capturerExport = async (ordre) => {
  const pile = await demarrerPileExport(ordre);
  try {
    const capture = await rejouer(pile.api, [CAS_EXPORT], { identifiants: IDENTIFIANTS, label: 'pile-export' });
    return { capture, requetes: pile.requetes };
  } finally {
    await pile.fermer();
  }
};

test('export CSV : le rejeu capture le compagnon de tri sur la même pile, scroll suivi jusqu’au total', async () => {
  const { capture, requetes } = await capturerExport(PERSONNES_EXPORT);
  const [cas] = capture.cases;
  assert.equal(cas.id, 'search_csv_export');
  assert.equal(cas.compagnonTri.schema, 'bench.compagnon-tri.v1');
  assert.equal(cas.compagnonTri.pages, 3);
  assert.equal(cas.compagnonTri.total, 5);
  assert.deepEqual(cas.compagnonTri.runs, [
    { cle: '[0.9]', effectif: 1 },
    { cle: '[0.8]', effectif: 3 },
    { cle: '[0.5]', effectif: 1 },
  ]);
  assert.equal(cas.compagnonTri.empreintes[0], 'MARTIN\tMARIE, LOUISE\tF\t01/01/1930');
  // Même corps que l'export, en JSON, avec le scroll et la taille de l'export.
  const compagnon = requetes.filter((r) => r.accept === 'application/json');
  assert.deepEqual(JSON.parse(compagnon[0].corps), { sex: 'F', scroll: '1m', size: 1000 });
  assert.equal(compagnon[0].method, 'POST');
  assert.match(compagnon[1].path, /^\/deces\/api\/v1\/search\?scroll=1m&scrollId=c2$/);
  assert.equal(compagnon.length, 3);
});

test('export CSV : deux piles qui rangent leurs ex aequo autrement passent, une ligne en trop échoue', async () => {
  const [A, B, C, D, E] = PERSONNES_EXPORT;
  const es = (await capturerExport([A, B, C, D, E])).capture;
  const surch = (await capturerExport([A, D, B, C, E])).capture;
  const rapport = compareCaptures(es, surch);
  assert.equal(rapport.ok, true, formatReport(rapport));
  assert.equal(rapport.summary.exaquo, 1);

  // Un score faux côté surch (B au-dessus de A) n'est pas un ex aequo.
  const faux = (await capturerExport([{ ...B, score: 0.9 }, { ...A, score: 0.8 }, C, D, E])).capture;
  const rapportFaux = compareCaptures(es, faux);
  assert.equal(rapportFaux.ok, false);
  assert.equal(rapportFaux.failures[0].category, 'exa.contenu');

  const F = { ...C, id: 'ins_F', name: { first: ['ROSE'], last: 'GARNIER' } };
  const enTrop = (await capturerExport([A, D, B, C, F, E])).capture;
  assert.equal(compareCaptures(es, enTrop).ok, false);
});

test('export CSV : un compagnon en échec est écrit comme tel, jamais supposé', async () => {
  const serveur = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (req.url.endsWith('/auth')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'jeton-de-test' }));
      }
      if (req.headers.accept === 'text/csv') {
        res.writeHead(200, { 'content-type': 'text/csv', 'total-results': '1' });
        return res.end('source,name last\nINSEE,MARTIN\n');
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"msg":"erreur"}');
    });
  });
  await new Promise((fini) => serveur.listen(0, '127.0.0.1', fini));
  try {
    const capture = await rejouer(`http://127.0.0.1:${serveur.address().port}`, [CAS_EXPORT], { identifiants: IDENTIFIANTS, label: 'pile-500' });
    assert.match(capture.cases[0].compagnonTri.erreur, /page 1 : statut 500/);
  } finally {
    await new Promise((fini) => serveur.close(fini));
  }
});

test('run-d F3 : un cas porte son propre délai client, inscrit dans la capture avec la durée', async () => {
  const serveur = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (req.url.endsWith('/auth')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'jeton-de-test' }));
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"response":{"aggregations":{}}}');
      }, 400);
    });
  });
  await new Promise((fini) => serveur.listen(0, '127.0.0.1', fini));
  try {
    const api = `http://127.0.0.1:${serveur.address().port}`;
    const base = { kind: 'agg', method: 'POST', path: '/deces/api/v1/agg', body: '{}', statutAttendu: 200 };
    const capture = await rejouer(api, [{ ...base, id: 'court', timeoutMs: 100 }, { ...base, id: 'long', timeoutMs: 5000 }], { identifiants: IDENTIFIANTS, label: 'pile-delai' });
    const [court, long] = capture.cases;
    assert.equal(court.truncated, true);
    assert.equal(court.timeoutMs, 100);
    assert.match(court.note, /délai dépassé/);
    assert.equal(long.status, 200);
    assert.equal(long.timeoutMs, 5000);
    assert.ok(long.ms >= 300, `durée inscrite : ${long.ms} ms`);
    assert.equal(long.truncated, undefined);
  } finally {
    await new Promise((fini) => serveur.close(fini));
  }
});

test('run-d : sonde de l’agrégat non borné — buckets comptés dans le flux, plafond, pages et ms par page', async () => {
  const bucket = (n) => JSON.stringify({ key: { sex: 'F', lastName: `N${n}` }, doc_count: 1 });
  const serveur = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"request":{},"response":{"total":9,"cardinality":{},"aggregations":[' + bucket(0));
      let n = 1;
      const page = () => {
        if (res.destroyed || res.writableEnded) return;
        if (req.url.includes('fini') && n >= 6) { res.end('],"delay": 3}}'); return; }
        // 2 buckets par « page », une page toutes les 60 ms ; une clé coupée en deux morceaux.
        const texte = ',' + bucket(n) + ',' + bucket(n + 1);
        res.write(texte.slice(0, 12)); res.write(texte.slice(12));
        n += 2;
        setTimeout(page, 60);
      };
      setTimeout(page, 60);
    });
    res.on('error', () => {});
  });
  await new Promise((fini) => serveur.listen(0, '127.0.0.1', fini));
  try {
    const api = `http://127.0.0.1:${serveur.address().port}`;
    const base = { id: 'sonde', kind: 'agg', method: 'POST', body: '{}', excluRaison: 'non borné' };
    const coupe = await jouerSondeAgg(api, { ...base, path: '/agg', timeoutMs: 400 }, { pageBuckets: 2 });
    assert.equal(coupe.sonde.complete, false);
    assert.match(coupe.sonde.stopped_by, /plafond de 400 ms/);
    assert.ok(coupe.sonde.buckets >= 3, `buckets ${coupe.sonde.buckets}`);
    assert.equal(coupe.sonde.pages, Math.ceil(coupe.sonde.buckets / 2));
    assert.ok(coupe.sonde.ms_per_page > 0);
    assert.equal(coupe.exclu, true);
    assert.equal(coupe.bodyBase64, '');
    const fini = await jouerSondeAgg(api, { ...base, path: '/agg?fini', timeoutMs: 5000 }, { pageBuckets: 2 });
    assert.equal(fini.sonde.complete, true);
    assert.equal(fini.sonde.buckets, 7);
    assert.equal(fini.sonde.pages, 4);
    assert.equal(fini.truncated, undefined);
  } finally {
    serveur.closeAllConnections?.();
    await new Promise((fini) => serveur.close(fini));
  }
});

test('analysis-d F-c : un cas coupé par son délai client chez le candidat se compare en latence (capture réelle du rejeu)', async () => {
  const lente = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (req.url.endsWith('/auth')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'jeton-de-test' }));
      }
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"response":{"aggregations":{}}}');
      }, 400);
    });
    res.on('error', () => {});
  });
  await new Promise((fini) => lente.listen(0, '127.0.0.1', fini));
  try {
    const api = `http://127.0.0.1:${lente.address().port}`;
    const cas = { id: 'agg_lent', kind: 'agg', method: 'POST', path: '/deces/api/v1/agg', body: '{}', statutAttendu: 200 };
    const surch = await rejouer(api, [{ ...cas, timeoutMs: 100 }], { identifiants: IDENTIFIANTS, label: 'surch' });
    const es = await rejouer(api, [{ ...cas, timeoutMs: 5000 }], { identifiants: IDENTIFIANTS, label: 'es' });
    const rapport = compareCaptures(es, surch);
    assert.equal(rapport.ok, false);
    assert.equal(rapport.failures[0].category, 'latence', formatReport(rapport));
    assert.equal(rapport.failures[0].latence.timeout_ms, 100);
    assert.equal(rapport.failures[0].latence.delai_explicite, true);
  } finally {
    lente.closeAllConnections?.();
    await new Promise((fini) => lente.close(fini));
  }
});
