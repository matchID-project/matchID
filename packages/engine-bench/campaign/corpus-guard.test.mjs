// corpus-guard.test.mjs — recette de corpus-guard.mjs (garde des corpus rejoués
// par la VM C) : préfixes de date hors bornes, requêtes non lecture, cas de
// parité au niveau API. Aucun fichier sous /tmp (dossierTemporaire du banc).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import {
  analyserCas,
  analyserCorpusMoteur,
  BORNES_DEFAUT,
  bornesDuMapping,
  lectureSeule,
  prefixeApi,
} from './corpus-guard.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const prefixe = (champ, valeur) => ({ query: { bool: { should: [{ prefix: { [champ]: { value: valeur } } }] } } });
const requete = (name, method, path, body) => ({ name, request: { method, path, ...(body ? { body } : {}) } });

test('bornes lues dans le mapping (index_prefixes 4-6)', () => {
  const mapping = { mappings: { properties: { DATE_NAISSANCE: { type: 'text', index_prefixes: { min_chars: 4, max_chars: 6 } }, NOM: { type: 'text' } } } };
  assert.deepEqual(bornesDuMapping(mapping), { DATE_NAISSANCE: { min: 4, max: 6 } });
});

test('préfixes de 3 et 7 caractères sur un champ borné : violation comptée, 4 à 6 conformes', () => {
  const corpus = {
    requests: [
      requete('ok4', 'POST', '/deces/_search', prefixe('DATE_NAISSANCE', '1936')),
      requete('ok6', 'POST', '/deces/_search', prefixe('DATE_DECES', '202401')),
      requete('trois', 'POST', '/deces/_search', prefixe('DATE_DECES', '193')),
      { name: 'sept', request: { method: 'POST', path: '/_msearch', body_ndjson: [{ index: 'deces' }, prefixe('DATE_NAISSANCE', '1936041')] } },
      requete('libre', 'POST', '/deces/_search', prefixe('NOM', 'MA')),
    ],
  };
  const analyse = analyserCorpusMoteur(corpus, BORNES_DEFAUT);
  assert.equal(analyse.ok, false);
  assert.equal(analyse.out_of_bounds_count, 2);
  assert.equal(analyse.three_or_seven_count, 2);
  assert.deepEqual(analyse.out_of_bounds.map((item) => item.request).sort(), ['sept', 'trois']);
  assert.deepEqual(analyse.prefix_lengths.DATE_NAISSANCE, { 4: 1, 7: 1 });
  assert.deepEqual(analyse.prefix_lengths.NOM, { 2: 1 });
});

test('lecture seule : écriture, _refresh, _settings, snapshot et SLM refusés ; scroll et _msearch admis', () => {
  assert.equal(lectureSeule('POST', '/deces/_search?scroll=1m'), true);
  assert.equal(lectureSeule('POST', '/_msearch'), true);
  assert.equal(lectureSeule('GET', '/deces/_count'), true);
  assert.equal(lectureSeule('DELETE', '/_search/scroll'), true);
  for (const [methode, chemin] of [
    ['POST', '/deces/_refresh'],
    ['GET', '/deces/_refresh'],
    ['PUT', '/deces/_settings'],
    ['PUT', '/_snapshot/depot/s1'],
    ['GET', '/_slm/policy'],
    ['POST', '/_bulk'],
    ['POST', '/deces/_doc'],
    ['PUT', '/deces/_doc/1'],
    ['DELETE', '/deces'],
    ['POST', '/deces/_update/1'],
  ]) {
    assert.equal(lectureSeule(methode, chemin), false, `${methode} ${chemin}`);
  }
  const analyse = analyserCorpusMoteur({ requests: [requete('r', 'POST', '/deces/_search', {}), requete('w', 'POST', '/deces/_refresh')] }, BORNES_DEFAUT);
  assert.equal(analyse.ok, false);
  assert.deepEqual(analyse.non_read_requests, [{ method: 'POST', path: '/deces/_refresh', n: 1 }]);
});

test('dates de l’API : préfixe prévu comme deces-backend (naissance tronquée à 4, décès entier sous 8)', () => {
  assert.deepEqual(prefixeApi('birthDate', '08/04/1936'), { range: false, digits: 8, prefix: 4 });
  assert.deepEqual(prefixeApi('birthDate', '1936'), { range: false, digits: 4, prefix: 4 });
  assert.deepEqual(prefixeApi('deathDate', '2024'), { range: false, digits: 4, prefix: 4 });
  assert.deepEqual(prefixeApi('deathDate', '202401'), { range: false, digits: 6, prefix: 6 });
  assert.deepEqual(prefixeApi('deathDate', '01/2024'), { range: false, digits: 6, prefix: 6 });
  assert.equal(prefixeApi('deathDate', '01/12/2023-31/01/2024').range, true);
  assert.equal(prefixeApi('birthDate', 'asc'), null);
});

test('cas de parité : une date de 3 ou 7 chiffres est une violation, candidateNumber n’est pas une date', () => {
  const sain = {
    casDeBase: () => [
      { id: 'a', path: '/deces/api/v1/search?birthDate=1936&sex=F' },
      { id: 'b', body: JSON.stringify({ deathDate: '2024', sort: [{ birthDate: 'asc' }] }) },
      { id: 'c', body: JSON.stringify({ personA: { birthDate: '01/10/1930' }, params: { candidateNumber: 2 } }) },
    ],
    IDENTITES: [{}],
    csvBulk: () => 'Prenom,Nom,Date\nA,B,01/10/1930\n',
    FILTRE_EXPORT_CSV: { deathDate: '01/12/2023-31/01/2024' },
  };
  const ok = analyserCas(sain);
  assert.equal(ok.ok, true, JSON.stringify(ok.violations));
  assert.equal(ok.ranges, 1);
  const fautif = {
    casDeBase: () => [
      { id: 'trois', path: '/deces/api/v1/search?deathDate=193' },
      { id: 'sept', body: JSON.stringify({ deathDate: '2024011' }) },
      { id: 'q', path: '/deces/api/v1/search?q=MARTIN%20193' },
    ],
  };
  const ko = analyserCas(fautif);
  assert.equal(ko.ok, false);
  assert.deepEqual(ko.violations.map((item) => item.case).sort(), ['q', 'sept', 'trois']);
});

test('les cas réels de cas.mjs passent la garde (préfixes prévus de 4 caractères)', async () => {
  const module = await import('../cas.mjs');
  const analyse = analyserCas(module);
  assert.equal(analyse.ok, true, JSON.stringify(analyse.violations));
  assert.ok(analyse.date_values > 5);
  assert.deepEqual(Object.keys(analyse.predicted_prefix_lengths), ['4']);
});

test('CLI : 0 conforme, 1 violation, 2 fichier illisible ; rapport écrit', () => {
  const dossier = dossierTemporaire('corpus-guard-');
  try {
    const bon = join(dossier, 'bon.json');
    const mauvais = join(dossier, 'mauvais.json');
    writeFileSync(bon, JSON.stringify({ requests: [requete('ok', 'POST', '/deces/_search', prefixe('DATE_NAISSANCE', '1936'))] }));
    writeFileSync(mauvais, JSON.stringify({ requests: [requete('ko', 'POST', '/deces/_search', prefixe('DATE_DECES', '2024011'))] }));
    const lancer = (...args) => spawnSync(process.execPath, [join(ICI, 'corpus-guard.mjs'), ...args], { encoding: 'utf8' });
    const sortie = join(dossier, 'g.json');
    assert.equal(lancer('--es-corpus', bon, '--cas', join(ICI, '..', 'cas.mjs'), '--out', sortie).status, 0);
    const rapport = JSON.parse(readFileSync(sortie, 'utf8'));
    assert.equal(rapport.schema, 'campaign-v1/corpus-guard');
    assert.equal(rapport.ok, true);
    assert.equal(rapport.parity_cases.ok, true);
    assert.equal(lancer('--es-corpus', mauvais, '--out', sortie).status, 1);
    assert.equal(JSON.parse(readFileSync(sortie, 'utf8')).es_corpora[0].three_or_seven_count, 1);
    assert.equal(lancer('--es-corpus', join(dossier, 'absent.json'), '--out', sortie).status, 2);
    assert.equal(lancer('--inconnu').status, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
