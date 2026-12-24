import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rejouer } from './replay.mjs';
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
