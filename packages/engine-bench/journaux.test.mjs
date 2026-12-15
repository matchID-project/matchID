import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bilanJournaux, classerJournaux, clesErreurDe, collecterJournaux, formatBilan } from './journaux.mjs';
import { dossierTemporaire } from './chemins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const ligne = (backend) => JSON.stringify({ backend: { 'server-date': '2026-12-04T00:00:00.000Z', ...backend } });

// Un `docker` de substitution sur le PATH : aucune pile n'est démarrée, seule la
// barrière (collecte bloquante, comptage des clés) est exercée. Les bouchons
// vivent dans le cache du banc et sont supprimés après usage.
const avecBouchonDocker = (corps, callback) => {
  const dossier = dossierTemporaire('journaux-bouchon-');
  try {
    const chemin = join(dossier, 'docker');
    writeFileSync(chemin, `#!/bin/sh\n${corps}\n`);
    chmodSync(chemin, 0o755);
    return callback(dossier);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
};

const lancerCli = (dossier, args = ['--conteneur', 'backend-test']) =>
  spawnSync(process.execPath, [join(HERE, 'journaux.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dossier}:${process.env.PATH}` },
  });

test('toutes les clés d’erreur du journal JSON sont trouvées, y compris imbriquées', () => {
  const cles = clesErreurDe(
    {
      backend: {
        elasticsearchError: 'boom',
        processChunkError: 'boom',
        toJsonStream: 'boom',
        jobId: 'x',
        contexte: { csvProcessingError: 'boom' },
      },
    },
    'backend',
  );
  const noms = cles.map((cle) => cle.cle).sort();
  assert.deepEqual(noms, ['csvProcessingError', 'elasticsearchError', 'processChunkError', 'toJsonStream']);
  assert.ok(cles.every((cle) => cle.chemin.startsWith('backend.')));
});

test('la résolution d’alias est comptée à part et ne bloque pas, une erreur bulk bloque', () => {
  const alias = classerJournaux({
    textes: [
      { conteneur: 'es', texte: ligne({ elasticsearchError: 'alias [deces] missing' }) },
      { conteneur: 'surch', texte: ligne({ elasticsearchError: 'aliases_not_found_exception: alias [deces] missing' }) },
    ],
    conteneurs: ['es', 'surch'],
  });
  assert.equal(alias.ok, true, formatBilan(alias));
  assert.equal(alias.aliasResolution, 2);
  assert.equal(alias.autres, 0);
  assert.equal(alias.erreurs, 2);

  const bulk = classerJournaux({
    textes: [{ conteneur: 'es', texte: ligne({ csvProcessingError: 'write EPIPE', jobId: 'x' }) }],
    conteneurs: ['es'],
  });
  assert.equal(bulk.ok, false);
  assert.equal(bulk.autres, 1);
  assert.equal(bulk.clesErreur.csvProcessingError, 1);
  assert.match(formatBilan(bulk), /csvProcessingError=1/);

  const canalSansSuffixe = classerJournaux({
    textes: [{ conteneur: 'es', texte: ligne({ toJsonStream: 'unexpected end of JSON input' }) }],
    conteneurs: ['es'],
  });
  assert.equal(canalSansSuffixe.ok, false);
  assert.equal(canalSansSuffixe.autres, 1);
});

test('une coupure de transport bloque, une ligne non JSON est ignorée', () => {
  const transport = classerJournaux({
    textes: [{ conteneur: 'es', texte: 'connect ECONNREFUSED 127.0.0.1:9200' }],
  });
  assert.equal(transport.ok, false);
  assert.equal(transport.transport, 1);

  const bruit = classerJournaux({
    textes: [{ conteneur: 'es', texte: 'winston: ready\nnpm notice New minor version available' }],
  });
  assert.equal(bruit.ok, true);
  assert.equal(bruit.erreurs, 0);
});

test('une collecte docker impossible rend la barrière bloquante au lieu de zéro', () => {
  const execEnEchec = () => {
    const erreur = new Error('docker logs a échoué');
    erreur.status = 1;
    erreur.stderr = 'Error: No such container: backend-test';
    throw erreur;
  };
  const collecte = collecterJournaux({ conteneurs: ['backend-test'], depuis: '2026-12-04T00:00:00Z', exec: execEnEchec });
  assert.equal(collecte.textes.length, 0);
  assert.equal(collecte.erreurs.length, 1);
  assert.equal(collecte.erreurs[0].conteneur, 'backend-test');
  assert.match(collecte.erreurs[0].message, /No such container/);
  assert.deepEqual(collecte.erreurs[0].commande.split(' ').slice(0, 4), ['docker', 'logs', '--since', '2026-12-04T00:00:00Z']);

  const bilan = bilanJournaux({ conteneurs: ['backend-test'], exec: execEnEchec });
  assert.equal(bilan.ok, false, formatBilan(bilan));
  assert.equal(bilan.collecte.length, 1);
  assert.match(formatBilan(bilan), /ECHEC collecte backend-test/);
});

test('une collecte réussie rend le bilan et le résumé lisibles', () => {
  const exec = (args) => {
    assert.deepEqual(args, ['logs', '--since', '2026-12-04T00:00:00Z', 'backend-test']);
    return [ligne({ elasticsearchError: 'alias [deces] missing' }), ligne({ elasticsearchError: 'connection refused' })].join('\n');
  };
  const bilan = bilanJournaux({ conteneurs: ['backend-test'], depuis: '2026-12-04T00:00:00Z', exec });
  assert.equal(bilan.ok, false);
  assert.equal(bilan.erreurs, 2);
  assert.equal(bilan.aliasResolution, 1);
  assert.equal(bilan.autres, 1);
  assert.match(formatBilan(bilan), /erreurs=2 \(alias-resolution=1 autre=1\)/);
  assert.match(formatBilan(bilan), /\[erreur\] backend-test backend\.elasticsearchError/);
});

test('le CLI sort 0 sur journaux propres, 1 sur erreur et 2 si docker logs échoue', () => {
  avecBouchonDocker(`printf '%s\\n' '${ligne({ elasticsearchError: 'alias [deces] missing' })}'`, (propre) => {
    const runPropre = lancerCli(propre);
    assert.equal(runPropre.status, 0, runPropre.stderr || runPropre.stdout);
    assert.match(runPropre.stdout, /alias-resolution=1 autre=0/);

    const json = lancerCli(propre, ['--conteneur', 'backend-test', '--json']);
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const bilan = JSON.parse(json.stdout);
    assert.equal(bilan.ok, true);
    assert.equal(bilan.aliasResolution, 1);

    const usage = lancerCli(propre, []);
    assert.equal(usage.status, 2);
  });

  avecBouchonDocker(`printf '%s\\n' '${ligne({ jsonParseGetResultsError: 'unexpected token' })}'`, (erreur) => {
    const runErreur = lancerCli(erreur);
    assert.equal(runErreur.status, 1, runErreur.stderr || runErreur.stdout);
    assert.match(runErreur.stderr, /erreurs bloquantes/);
  });

  avecBouchonDocker("echo 'Error: No such container: backend-test' >&2\nexit 1", (indisponible) => {
    const runIndisponible = lancerCli(indisponible);
    assert.equal(runIndisponible.status, 2, runIndisponible.stderr || runIndisponible.stdout);
    assert.match(runIndisponible.stderr, /collecte impossible/);
  });
});
