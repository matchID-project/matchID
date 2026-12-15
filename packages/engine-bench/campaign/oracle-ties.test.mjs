import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dossierTemporaire } from '../chemins.mjs';
import {
  canonique,
  cleHit,
  comparerHitsExAequo,
  requetesEnDivergenceDOrdre,
  mesurer,
  construireRapport,
} from './oracle-ties.mjs';

const ICI = new URL('.', import.meta.url).pathname;

const hit = (id, score, extra = {}) => ({ _id: id, _score: score, _source: { UID: id, NOM: 'DUPONT', ...extra } });

const rapportOracle = (divergences) => ({
  schema: 'surch.bench.b1_oracle.v1',
  total_requests: 17,
  skipped_count: 0,
  divergence_count: divergences.length,
  divergences,
});

const divergenceOrdre = (name, surchIds, esIds) => ({
  request_name: name,
  axis: 'hits.hits[*]._id',
  surch_value: surchIds,
  es_value: esIds,
});

test('un rapport sans divergence d’ordre ne demande aucune mesure', () => {
  const requetes = requetesEnDivergenceDOrdre(
    rapportOracle([
      { request_name: 'q_name', axis: 'aggregations.sex', surch_value: 1, es_value: 2 },
      { request_name: 'q_name', axis: 'hits.total.value', surch_value: 3, es_value: 4 },
    ]),
  );
  assert.deepEqual(requetes, []);
  // Une divergence d'ordre déjà identique en ensemble ne demande rien non plus :
  // c'est un simple décalage que compare.mjs tranche en octets.
  assert.deepEqual(requetesEnDivergenceDOrdre(rapportOracle([divergenceOrdre('q_name', ['a', 'b'], ['a', 'b'])])), []);
  assert.deepEqual(requetesEnDivergenceDOrdre(rapportOracle([divergenceOrdre('adv_last_page2', ['a', 'b'], ['b', 'a'])])), [
    { request: 'adv_last_page2', axis: 'hits.hits[*]._id' },
  ]);
});

test('la clé de tri d’un hit suit le tri demandé : le score n’en fait partie que s’il trie', () => {
  const champs = hit('a', 12.5, { DATE_NAISSANCE_NORM: '19500101' });
  assert.equal(JSON.stringify(cleHit(champs, [{ champ: '_score', ordre: 'desc' }])), JSON.stringify([12.5]));
  // Tri par un champ : la clé est la valeur du champ. Deux dates égales sont un
  // ex aequo même si les scores diffèrent — le moteur ne les départage pas.
  assert.equal(
    JSON.stringify(cleHit(champs, [{ champ: 'DATE_NAISSANCE_NORM', ordre: 'asc' }])),
    JSON.stringify(['19500101']),
  );
  // `sort` rendu par le moteur prime sur la source quand il existe.
  assert.equal(
    JSON.stringify(cleHit({ ...champs, _source: {}, sort: ['19500101'] }, [{ champ: 'DATE_NAISSANCE_NORM', ordre: 'asc' }])),
    JSON.stringify(['19500101']),
  );
});

test('deux ex aequo permutés sont équivalents, deux rangs différents ne le sont pas', () => {
  const ref = [hit('a', 12.5), hit('b', 9.5), hit('c', 9.5)];
  assert.equal(comparerHitsExAequo(ref, [ref[0], ref[2], ref[1]], [{ champ: '_score', ordre: 'desc' }]).ok, true);
  const melange = comparerHitsExAequo(ref, [ref[1], ref[0], ref[2]], [{ champ: '_score', ordre: 'desc' }]);
  assert.equal(melange.ok, false);
  assert.equal(melange.classe, 'ordre');
});

test('le tri par un champ gouverne les groupes, pas le score', () => {
  const tri = [{ champ: 'DATE_NAISSANCE_NORM', ordre: 'asc' }];
  const ref = [hit('a', 12.5, { DATE_NAISSANCE_NORM: '19000101' }), hit('b', 9.5, { DATE_NAISSANCE_NORM: '19500101' }), hit('c', 3.0, { DATE_NAISSANCE_NORM: '19500101' })];
  assert.equal(comparerHitsExAequo(ref, [ref[0], ref[2], ref[1]], tri).ok, true);
  assert.equal(comparerHitsExAequo(ref, [ref[1], ref[0], ref[2]], tri).ok, false);
});

test('le contenu est comparé canoniquement : un ordre de clés différent n’est pas un écart', () => {
  const a = { _id: 'a', _score: 1, _source: { UID: 'a', NOM: 'DUPONT', PRENOM: ['JEAN'] } };
  const b = { _score: 1, _id: 'a', _source: { PRENOM: ['JEAN'], NOM: 'DUPONT', UID: 'a' } };
  assert.equal(JSON.stringify(a._source) === JSON.stringify(b._source), false);
  assert.equal(canonique(a), canonique(b));
  assert.equal(comparerHitsExAequo([a], [b], [{ champ: '_score', ordre: 'desc' }]).ok, true);
});

test('un hit manquant reste un écart de contenu, jamais un ex aequo', () => {
  const ref = [hit('a', 12.5), hit('b', 12.5)];
  const comparaison = comparerHitsExAequo(ref, [ref[0]], [{ champ: '_score', ordre: 'desc' }]);
  assert.equal(comparaison.ok, false);
  assert.equal(comparaison.classe, 'contenu');
});

test('mesurer interroge les deux moteurs et applique la règle aux hits', async () => {
  const appels = [];
  const faux = (hitsParUrl) => async (url, init) => {
    appels.push({ url, corps: JSON.parse(init.body) });
    const hits = url.startsWith('http://es') ? hitsParUrl.es : hitsParUrl.surch;
    return { ok: true, status: 200, json: async () => ({ hits: { hits } }) };
  };
  const ref = [hit('a', 12.5), hit('b', 9.5), hit('c', 9.5)];
  const resultat = await mesurer(
    {
      request: 'adv_last_page2',
      entree: { name: 'adv_last_page2', request: { method: 'POST', path: '/deces/_search', body: { sort: [{ _score: 'desc' }], size: 10 } } },
    },
    { fetchImpl: faux({ es: ref, surch: [ref[0], ref[2], ref[1]] }), urls: { es: 'http://es:9200', surch: 'http://surch:9200' }, index: 'deces' },
  );
  assert.equal(resultat.ok, true);
  assert.equal(resultat.exaquo, 1);
  assert.equal(appels.length, 2);
  assert.equal(appels[0].url, 'http://es:9200/deces/_search');
});

test('construireRapport : sans divergence, aucune requête HTTP n’est faite', async () => {
  const dossier = dossierTemporaire('oracle-ties-');
  try {
    const oracle = join(dossier, 'oracle-29M.json');
    const replay = join(dossier, 'deces_backend.json');
    const sortie = join(dossier, 'oracle-ties.json');
    writeFileSync(oracle, JSON.stringify(rapportOracle([{ request_name: 'q_name', axis: 'aggregations.sex', surch_value: 1, es_value: 2 }])));
    writeFileSync(replay, JSON.stringify({ requests: [{ name: 'q_name', request: { method: 'POST', path: '/deces/_search', body: {} } }] }));
    let appels = 0;
    const rapport = await construireRapport({
      oracle,
      replay,
      urls: { es: 'http://es:9200', surch: 'http://surch:9200' },
      fetchImpl: async () => {
        appels += 1;
        return { ok: true, status: 200, json: async () => ({ hits: { hits: [] } }) };
      },
    });
    assert.equal(appels, 0);
    assert.equal(rapport.ok, true);
    assert.deepEqual(rapport.requetes, []);
    assert.equal(rapport.schema, 'campaign-v1/oracle-ties');
    writeFileSync(sortie, JSON.stringify(rapport));
    assert.equal(JSON.parse(readFileSync(sortie, 'utf8')).schema, 'campaign-v1/oracle-ties');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('construireRapport : une requête d’ordre divergente et non couverte rend ok=false', async () => {
  const dossier = dossierTemporaire('oracle-ties-ko-');
  try {
    const oracle = join(dossier, 'oracle-29M.json');
    const replay = join(dossier, 'deces_backend.json');
    writeFileSync(oracle, JSON.stringify(rapportOracle([divergenceOrdre('adv_last_sort_birthdate', ['a', 'b', 'c'], ['b', 'a', 'c'])])));
    writeFileSync(
      replay,
      JSON.stringify({ requests: [{ name: 'adv_last_sort_birthdate', request: { method: 'POST', path: '/deces/_search', body: { sort: [{ DATE_NAISSANCE_NORM: 'asc' }] } } }] }),
    );
    const ref = [hit('a', 1, { DATE_NAISSANCE_NORM: '19000101' }), hit('b', 2, { DATE_NAISSANCE_NORM: '19500101' }), hit('c', 3, { DATE_NAISSANCE_NORM: '19500101' })];
    const rapport = await construireRapport({
      oracle,
      replay,
      urls: { es: 'http://es:9200', surch: 'http://surch:9200' },
      fetchImpl: async (url) => ({ ok: true, status: 200, json: async () => ({ hits: { hits: url.startsWith('http://es') ? ref : [ref[1], ref[0], ref[2]] } }) }),
    });
    assert.equal(rapport.ok, false);
    assert.equal(rapport.requetes.length, 1);
    assert.equal(rapport.requetes[0].classe, 'ordre');
    assert.match(rapport.requetes[0].raison, /groupe/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('construireRapport : une requête absente du catalogue reste ouverte, jamais tolérée', async () => {
  const dossier = dossierTemporaire('oracle-ties-absent-');
  try {
    const oracle = join(dossier, 'oracle-29M.json');
    const replay = join(dossier, 'deces_backend.json');
    writeFileSync(oracle, JSON.stringify(rapportOracle([divergenceOrdre('forme_inconnue', ['a', 'b'], ['b', 'a'])])));
    writeFileSync(replay, JSON.stringify({ requests: [] }));
    const rapport = await construireRapport({
      oracle,
      replay,
      urls: { es: 'http://es:9200', surch: 'http://surch:9200' },
      fetchImpl: async () => {
        throw new Error('aucune requête ne doit être envoyée');
      },
    });
    assert.equal(rapport.ok, false);
    assert.equal(rapport.requetes[0].classe, 'catalogue');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('le CLI écrit le rapport et sort 0 quand tout est couvert', async () => {
  const dossier = dossierTemporaire('oracle-ties-cli-');
  try {
    const oracle = join(dossier, 'oracle.json');
    const replay = join(dossier, 'replay.json');
    const sortie = join(dossier, 'oracle-ties.json');
    writeFileSync(oracle, JSON.stringify(rapportOracle([])));
    writeFileSync(replay, JSON.stringify({ requests: [] }));
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(
      process.execPath,
      [join(ICI, 'oracle-ties.mjs'), '--oracle', oracle, '--replay', replay, '--out', sortie, '--es-url', 'http://127.0.0.1:1', '--surch-url', 'http://127.0.0.1:1'],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(readFileSync(sortie, 'utf8')).ok, true);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// ---- exec-rehearsal (L2) : groupes de bord tronqués par la pagination -------
// Cas réel à 10 k : `adv_last_page2` (from 10, total 20) commence au milieu du
// groupe de score 10.645602 ; ES y met ins_0000113, surch ins_0001126.
const pageDeux = (premier) => [
  hit(premier, 10.645602), hit('ins_0006610', 10.645602), hit('ins_0006040', 10.645602), hit('ins_0008591', 10.645602),
  hit('ins_0004023', 9.980252), hit('ins_0001957', 9.515234), hit('ins_0002896', 9.515234),
];

test('divergence d’ordre à ensembles différents : mesurée, plus jamais écartée sans trace', () => {
  assert.deepEqual(requetesEnDivergenceDOrdre(rapportOracle([divergenceOrdre('adv_last_page2', ['x', 'b'], ['y', 'b'])])), [
    { request: 'adv_last_page2', axis: 'hits.hits[*]._id' },
  ]);
});

test('page 2 au milieu d’un ex aequo : le groupe de tête tronqué peut différer en UID', () => {
  const tri = [{ champ: '_score', ordre: 'desc' }];
  const es = pageDeux('ins_0000113');
  const surch = [...pageDeux('ins_0001126')].reverse().sort((a, b) => b._score - a._score);
  const couvert = comparerHitsExAequo(es, surch, tri, { debutTronque: true, finTronquee: false });
  assert.equal(couvert.ok, true);
  assert.deepEqual(couvert.groupes_de_bord_tronques, [
    { groupe: 0, cle: '[10.645602]', ids_reference_seuls: ['ins_0000113'], ids_candidat_seuls: ['ins_0001126'] },
  ]);
  // Sans pagination qui coupe la page, le même écart reste un écart de contenu.
  assert.equal(comparerHitsExAequo(es, surch, tri).ok, false);
  assert.equal(comparerHitsExAequo(es, surch, tri).classe, 'contenu');
  // Fin de page tronquée seulement : le groupe de TÊTE n'est pas un bord.
  assert.equal(comparerHitsExAequo(es, surch, tri, { debutTronque: false, finTronquee: true }).ok, false);
});

test('groupe intérieur différent, ou personne commune au contenu différent : jamais couvert', () => {
  const tri = [{ champ: '_score', ordre: 'desc' }];
  const ref = [hit('a', 12), hit('b', 9), hit('c', 9), hit('d', 7), hit('e', 5)];
  const interieur = [hit('a', 12), hit('b', 9), hit('z', 9), hit('d', 7), hit('e', 5)];
  const r1 = comparerHitsExAequo(ref, interieur, tri, { debutTronque: true, finTronquee: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.classe, 'contenu');
  const contenu = [hit('a', 12), hit('b', 9, { PRENOMS: 'AUTRE' }), hit('c', 9), hit('d', 7), hit('e', 5)];
  const r2 = comparerHitsExAequo(ref, contenu, tri, { debutTronque: true, finTronquee: true });
  assert.equal(r2.ok, false);
  assert.equal(r2.classe, 'contenu');
});

test('mesurer : from et total donnent la pagination ; totaux différents = contenu', async () => {
  const faux = (corps) => async (url) => ({ ok: true, status: 200, json: async () => (url.startsWith('http://es') ? corps.es : corps.surch) });
  const entree = { name: 'adv_last_page2', request: { method: 'POST', path: '/deces/_search', body: { from: 10, size: 7 } } };
  const urls = { es: 'http://es:9200', surch: 'http://surch:9200' };
  const ok = await mesurer(
    { request: 'adv_last_page2', entree },
    { fetchImpl: faux({ es: { hits: { total: { value: 20 }, hits: pageDeux('ins_0000113') } }, surch: { hits: { total: { value: 20 }, hits: pageDeux('ins_0001126') } } }), urls },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.groupes_de_bord_tronques.length, 1);
  const totaux = await mesurer(
    { request: 'adv_last_page2', entree },
    { fetchImpl: faux({ es: { hits: { total: { value: 20 }, hits: pageDeux('ins_0000113') } }, surch: { hits: { total: { value: 21 }, hits: pageDeux('ins_0000113') } } }), urls },
  );
  assert.equal(totaux.ok, false);
  assert.match(totaux.raison, /totaux différents/);
});
