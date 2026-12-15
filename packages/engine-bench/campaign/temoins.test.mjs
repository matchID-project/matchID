import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import { cheminParDefaut, cleIdentite, chercherTemoins, ouvrirCorpus, parcourir, rapport } from './temoins-28M.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));

// Corpus synthétique au format d'ingestion : ligne d'action puis document.
// Les identités des témoins sont écrites comme dans le corpus réel (majuscules,
// sans accent), sauf une variante accentuée pour exercer la normalisation.
const action = (uid) => JSON.stringify({ index: { _id: uid, _index: 'deces' } });
const document = (uid, { nom, prenoms, naissance }) =>
  JSON.stringify({ UID: uid, NOM: nom, PRENOMS: prenoms, DATE_NAISSANCE: naissance, SOURCE: 'INSEE' });

const TEMOINS = [
  { uid: 'ins_0000001', nom: 'RUMIANO', prenoms: 'FERNANDO', naissance: '19301001' },
  { uid: 'ins_04123456', nom: 'BONNET', prenoms: 'YVONNE', naissance: '19380514' },
  { uid: 'ins_06000003', nom: 'GEOFFRAY', prenoms: 'RAYMONDE', naissance: '19360408' },
];

const ecrireCorpus = (chemin, lignes) => {
  mkdirSync(dirname(chemin), { recursive: true });
  writeFileSync(chemin, `${lignes.join('\n')}\n`);
  return chemin;
};

/** Corpus « complet » : les trois témoins, plus des voisins qui ne le sont pas. */
const corpusComplet = () => [
  action('ins_0000001'),
  document('ins_0000001', { nom: 'RUMIANO', prenoms: 'FERNANDO', naissance: '19301001' }),
  action('ins_0000002'),
  document('ins_0000002', { nom: 'RUMIANO', prenoms: 'FERNAND', naissance: '19301001' }),
  action('ins_0000009'),
  document('ins_0000009', { nom: 'BONNET', prenoms: 'YVONNE', naissance: '19380515' }),
  action('ins_04123456'),
  // Variante accentuée et minuscule : la même personne, écrite autrement.
  document('ins_04123456', { nom: 'Bonnet', prenoms: 'Yvonne', naissance: '19380514' }),
  action('ins_06000003'),
  document('ins_06000003', { nom: 'GEOFFRAY', prenoms: 'Raymonde', naissance: '19360408' }),
];

const lire = (flux, etat) => parcourir(flux, etat);

test('le corpus complet rend les trois UID, en ignorant les voisins et les accents', async () => {
  const dossier = dossierTemporaire('temoins-complet-');
  try {
    const chemin = ecrireCorpus(join(dossier, 'corpus.ndjson'), corpusComplet());
    const etat = chercherTemoins();
    const bilan = await lire(ouvrirCorpus(chemin).flux, etat);
    const sortie = rapport(etat, bilan, { corpus: chemin, maxDocs: 0 });

    assert.equal(sortie.schema, 'bench.temoins.v1');
    assert.equal(sortie.documents, 5);
    assert.equal(sortie.lignes, 10);
    assert.equal(sortie.illisibles, 0);
    assert.equal(sortie.ok, true);
    assert.deepEqual(sortie.avertissements, []);
    assert.deepEqual(
      sortie.recherches.map((entree) => [entree.nom, entree.uid, entree.candidats]),
      [
        ['RUMIANO', 'ins_0000001', 1],
        ['BONNET', 'ins_04123456', 1],
        ['GEOFFRAY', 'ins_06000003', 1],
      ],
    );
    // L'UID de la tranche 10 000 reste tracé : il documente d'où vient le cas.
    assert.equal(sortie.recherches[0].uid_10k, 'ins_0000001');
    assert.equal(sortie.recherches[1].uid_10k, 'ins_0000002');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('deux documents pour la même identité sont signalés comme ambigus', async () => {
  const dossier = dossierTemporaire('temoins-ambigu-');
  try {
    const lignes = [
      ...corpusComplet(),
      action('ins_07000004'),
      document('ins_07000004', { nom: 'RUMIANO', prenoms: 'FERNANDO', naissance: '19301001' }),
    ];
    const chemin = ecrireCorpus(join(dossier, 'corpus.ndjson'), lignes);
    const etat = chercherTemoins();
    const bilan = await lire(ouvrirCorpus(chemin).flux, etat);
    const sortie = rapport(etat, bilan, { corpus: chemin, maxDocs: 0 });

    assert.equal(sortie.ok, true, 'un doublon reste utilisable : le premier UID est retenu');
    const rumiano = sortie.recherches[0];
    assert.equal(rumiano.candidats, 2);
    assert.equal(rumiano.ambigu, true);
    assert.equal(rumiano.uid, 'ins_0000001');
    assert.deepEqual(rumiano.uids, ['ins_0000001', 'ins_07000004']);
    assert.match(sortie.avertissements.join(' | '), /témoin ambigu \(2 UID\) : RUMIANO FERNANDO 19301001/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un témoin absent rend le rapport rouge (sortie 1) et le nomme', async () => {
  const dossier = dossierTemporaire('temoins-absent-');
  try {
    const chemin = ecrireCorpus(join(dossier, 'corpus.ndjson'), corpusComplet().slice(0, 6));
    const sortie = join(dossier, 'temoins.json');
    const run = spawnSync(process.execPath, [join(ICI, 'temoins-28M.mjs'), '--corpus', chemin, '--out', sortie], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.match(run.stdout, /GEOFFRAY RAYMONDE 19360408 : INTROUVABLE/);
    assert.match(run.stdout, /ATTENTION témoin introuvable : GEOFFRAY RAYMONDE 19360408/);

    const rapport = JSON.parse(readFileSync(sortie, 'utf8'));
    assert.equal(rapport.ok, false);
    const geoffray = rapport.recherches.find((entree) => entree.nom === 'GEOFFRAY');
    assert.equal(geoffray.uid, null);
    assert.equal(geoffray.trouve, false);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('--max-docs compte des documents, pas des lignes, et arrête la lecture', async () => {
  const dossier = dossierTemporaire('temoins-max-');
  try {
    const chemin = ecrireCorpus(join(dossier, 'corpus.ndjson'), corpusComplet());
    const etat = chercherTemoins(undefined, { maxDocs: 2 });
    const bilan = await lire(ouvrirCorpus(chemin).flux, etat);
    assert.equal(bilan.documents, 2);
    const sortie = rapport(etat, bilan, { corpus: chemin, maxDocs: 2 });
    assert.equal(sortie.max_docs, 2);
    assert.equal(sortie.ok, false);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un corpus .gz est lu en flux et une ligne illisible est comptée sans casser', async () => {
  const dossier = dossierTemporaire('temoins-gz-');
  try {
    // Le préfiltre ne désérialise que les lignes qui portent `"NOM"` : une
    // ligne illisible doit donc prétendre être un document pour être comptée.
    const lignes = [...corpusComplet(), '{"NOM":"RUMIANO"'];
    const chemin = join(dossier, 'corpus.ndjson.gz');
    writeFileSync(chemin, gzipSync(`${lignes.join('\n')}\n`));
    const etat = chercherTemoins();
    const bilan = await lire(ouvrirCorpus(chemin).flux, etat);
    const sortie = rapport(etat, bilan, { corpus: chemin, maxDocs: 0 });
    assert.equal(sortie.documents, 6);
    assert.equal(sortie.illisibles, 1);
    assert.equal(sortie.ok, true);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('la normalisation apparie les écritures accentuées et composées', () => {
  assert.equal(cleIdentite({ nom: 'Rumiano', prenoms: 'Fernando', naissance: '19301001' }), 'RUMIANO|FERNANDO|19301001');
  assert.equal(cleIdentite({ nom: 'LE FÈVRE', prenoms: 'JEAN-PIERRE', naissance: '19301001' }), 'LE FEVRE|JEAN PIERRE|19301001');
  assert.equal(cleIdentite({ nom: 'LE FEVRE', prenoms: 'Jean Pierre', naissance: '19301001' }), 'LE FEVRE|JEAN PIERRE|19301001');
});

test('sans BENCH_CACHE ni --out, le script refuse de choisir un chemin', () => {
  assert.throws(() => cheminParDefaut(''), /BENCH_CACHE absent/);
  assert.equal(cheminParDefaut('/srv/bench/cache'), join('/srv/bench/cache', 'campaign-v1', 'temoins-28M.json'));
  const run = spawnSync(process.execPath, [join(ICI, 'temoins-28M.mjs'), '--corpus', '/dev/null'], {
    encoding: 'utf8',
    env: { ...process.env, BENCH_CACHE: '' },
  });
  assert.equal(run.status, 2, run.stderr || run.stdout);
  assert.match(run.stderr, /BENCH_CACHE absent/);
});

// exec-rehearsal §8 : la même passe compte le total de l'export CSV du
// catalogue (sexe F, décès 01/12/2023–31/01/2024) et celui de l'ancien filtre
// `{sex:'F'}`. Bornes incluses, `DATE_DECES_NORM` ne se confond pas avec
// `DATE_DECES`, une ligne non compacte retombe sur JSON.parse.
test('§8 la passe compte le total de l’export CSV (bornes incluses) et dit s’il reste sous le plafond', async () => {
  const dossier = dossierTemporaire('temoins-export-');
  try {
    const doc = (uid, sexe, deces, extra = {}) => JSON.stringify({ UID: uid, NOM: 'X', SEXE: sexe, DATE_DECES: deces, DATE_DECES_NORM: '20240115', ...extra });
    const lignes = [
      action('a'), doc('a', 'F', '20231201'),
      action('b'), doc('b', 'F', '20240131'),
      action('c'), doc('c', 'F', '20231130'),
      action('d'), doc('d', 'F', '20240201'),
      action('e'), doc('e', 'M', '20240110'),
      action('f'), '{"UID": "f", "SEXE": "F", "DATE_DECES": "20240105"}',
      action('g'), doc('g', 'F', '20240100'),
    ];
    const chemin = ecrireCorpus(join(dossier, 'corpus.ndjson'), lignes);
    const etat = chercherTemoins();
    const bilan = await lire(ouvrirCorpus(chemin).flux, etat);
    const sortie = rapport(etat, bilan, { corpus: chemin, maxDocs: 0 });
    const exportCsv = sortie.exports_csv.search_csv_export;
    // a, b (bornes), f (non compacte), g (jour inconnu « 00 », dans la plage de termes) ; pas c, d, e.
    assert.equal(exportCsv.total, 4);
    assert.equal(exportCsv.ancien_filtre_sexe_f, 6);
    assert.equal(exportCsv.plafond, 500000);
    assert.equal(exportCsv.sous_plafond, true);
    assert.deepEqual(exportCsv.filtre, { sex: 'F', deathDate: '01/12/2023-31/01/2024' });
    // Au plafond : avertissement (le cas sortirait en 402), le rapport reste ok.
    etat.exportCsv.total = 500000;
    const plein = rapport(etat, bilan, { corpus: chemin, maxDocs: 0 });
    assert.equal(plein.exports_csv.search_csv_export.sous_plafond, false);
    assert.ok(plein.avertissements.some((texte) => /402/.test(texte)));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// exec-rehearsal §8 : le bundle range les scripts À PLAT (`inputs/scripts/`,
// cas.mjs à côté de temoins-28M.mjs). L'import statique '../cas.mjs' y
// échouait : run-b.sh journalisait « un témoin manque » à chaque exécution et
// id_get gardait l'UID de la tranche à 28,9 M. Le script est EXÉCUTÉ dans les
// deux dispositions.
test('§8 temoins-28M.mjs s’exécute dans la disposition à plat du bundle comme dans l’arbre de travail', () => {
  const dossier = dossierTemporaire('temoins-plat-');
  try {
    const corpus = ecrireCorpus(join(dossier, 'corpus.ndjson'), corpusComplet());
    const plat = join(dossier, 'inputs', 'scripts');
    mkdirSync(plat, { recursive: true });
    writeFileSync(join(plat, 'temoins-28M.mjs'), readFileSync(join(ICI, 'temoins-28M.mjs')));
    writeFileSync(join(plat, 'cas.mjs'), readFileSync(join(ICI, '..', 'cas.mjs')));
    for (const script of [join(plat, 'temoins-28M.mjs'), join(ICI, 'temoins-28M.mjs')]) {
      const sortie = join(dossier, `rapport-${script === join(ICI, 'temoins-28M.mjs') ? 'arbre' : 'plat'}.json`);
      const execution = spawnSync(process.execPath, [script, '--corpus', corpus, '--out', sortie, '--quiet'], { encoding: 'utf8' });
      assert.equal(execution.status, 0, `${script} : ${execution.stderr}`);
      const rapportEcrit = JSON.parse(readFileSync(sortie, 'utf8'));
      assert.equal(rapportEcrit.ok, true);
      assert.equal(rapportEcrit.recherches.length, 3);
      assert.ok(rapportEcrit.exports_csv.search_csv_export, 'le total de l’export CSV est compté aussi dans le bundle');
    }
    // Ni à côté ni au-dessus : erreur explicite, pas un témoin « manquant ».
    rmSync(join(plat, 'cas.mjs'));
    const sansCas = spawnSync(process.execPath, [join(plat, 'temoins-28M.mjs'), '--corpus', corpus, '--out', join(dossier, 'x.json')], { encoding: 'utf8' });
    assert.notEqual(sansCas.status, 0);
    assert.match(sansCas.stderr, /cas\.mjs introuvable/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
