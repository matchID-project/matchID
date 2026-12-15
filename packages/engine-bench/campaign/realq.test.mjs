import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import { canonique, classer, classeTop10, comparer, echantillonner, empreinte, erreurProd, gardePrefixes, percentile, preparer, rejouer, shapeOf, typesDeClauses } from './realq.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const NOM = 'ZZTESTNAME';
const PRENOM = 'ZZTESTPRENOM';

const corpsRecherche = (extra = {}) => ({
  query: { bool: { must: [{ match: { NOM: { query: NOM, fuzziness: 'auto' } } }, { match: { PRENOMS: PRENOM } }], ...extra } },
  size: 20,
  from: 0,
  min_score: 5,
  track_total_hits: true,
  sort: [{ _score: 'desc' }],
  _source: ['NOM', 'PRENOMS'],
});

const lancer = (args) =>
  new Promise((resolve) => {
    const enfant = spawn(process.execPath, [join(ICI, 'realq.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let sortie = '';
    let erreur = '';
    enfant.stdout.on('data', (morceau) => (sortie += morceau));
    enfant.stderr.on('data', (morceau) => (erreur += morceau));
    enfant.on('close', (code) => resolve({ code, sortie, erreur }));
  });

const capture = (h, hits, extra = {}) => ({ i: 0, h, engine: 'es', status: 200, timedOut: false, errorClass: null, ms: 5, took: 1, total: { value: 100, relation: 'eq' }, size: hits.length, hits, maxScore: hits[0]?.[1] ?? null, aggs: null, ...extra });

test('canonique et empreinte : indépendantes de l’ordre des clés', () => {
  assert.equal(canonique({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  assert.equal(empreinte({ x: 1, y: 2 }), empreinte({ y: 2, x: 1 }));
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([5, 1, 3, 2, 4], 95), 5);
  assert.equal(percentile([], 50), null);
});

test('garde des préfixes : 3 et 7 caractères hors bornes, 4 à 6 admis', () => {
  const bornes = { DATE_NAISSANCE: { min: 4, max: 6 }, DATE_DECES: { min: 4, max: 6 } };
  assert.equal(gardePrefixes({ query: { prefix: { DATE_NAISSANCE: '1936' } } }, bornes).ok, true);
  assert.equal(gardePrefixes({ query: { prefix: { DATE_DECES: { value: '2024011' } } } }, bornes).ok, false);
  assert.equal(gardePrefixes({ query: { bool: { must: [{ prefix: { DATE_NAISSANCE: '193' } }] } } }, bornes).ok, false);
  assert.equal(gardePrefixes({ query: { wildcard: { DATE_DECES: '2024*' } } }, bornes).ok, false);
  assert.equal(gardePrefixes({ query: { prefix: { NOM: 'ZZ' } } }, bornes).ok, true);
});

test('prepare : dédoublonnage, exclusions, plafond déterministe, résumé sans valeur', async () => {
  const dossier = dossierTemporaire('realq-test-');
  try {
    const lignes = [
      { endpoint: 'GET /search', es: corpsRecherche(), statuses: { 200: 3 }, count: 3, esShape: 'x', mapping: 'y' },
      { endpoint: 'GET /search', es: { ...corpsRecherche() }, statuses: { 422: 1 }, count: 1 },
      { endpoint: 'GET /search', es: corpsRecherche({ filter: [{ prefix: { DATE_DECES: '2024011' } }] }), statuses: { 200: 1 }, count: 1 },
      { endpoint: 'GET /search', es: corpsRecherche({ filter: [{ prefix: { DATE_NAISSANCE: '193' } }] }), statuses: { 200: 1 }, count: 1 },
      { endpoint: 'GET /search', es: corpsRecherche({ filter: [{ prefix: { DATE_NAISSANCE: '1936' } }] }), statuses: { 200: 2 }, count: 2 },
      { endpoint: 'GET /agg', es: { query: { match: { NOM: NOM } }, size: 0, aggs: { sexe: { terms: { field: 'SEXE' } } } }, statuses: { 200: 1 }, count: 1 },
      { endpoint: 'GET /search', es: { query: { match: { NOM: `${NOM}2` } }, size: 5 }, statuses: { 200: 1 }, count: 1 },
      { endpoint: 'POST /search', reason: 'POST body not in access log', statuses: { 200: 9 }, count: 9 },
    ];
    const fichier = join(dossier, 'req.ndjson');
    writeFileSync(fichier, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n{pas du json ${NOM}\n`);
    const mapping = join(dossier, 'mapping.json');
    writeFileSync(mapping, JSON.stringify({ mappings: { properties: { DATE_NAISSANCE: { type: 'text', index_prefixes: { min_chars: 4, max_chars: 6 } }, DATE_DECES: { type: 'text', index_prefixes: { min_chars: 4, max_chars: 6 } } } } }));
    const plan = join(dossier, 'plan.jsonl');
    const prep = join(dossier, 'prep.json');
    const r = await lancer(['prepare', '--requests', fichier, '--mapping', mapping, '--out-plan', plan, '--out-summary', prep, '--max', '3']);
    assert.equal(r.code, 0, r.erreur);
    const resume = JSON.parse(readFileSync(prep, 'utf8'));
    assert.equal(resume.schema, 'campaign-v1/realq-prep');
    assert.equal(resume.input_lines, 9);
    assert.equal(resume.unreadable_lines, 1);
    assert.equal(resume.with_body, 7);
    assert.equal(resume.duplicates_merged, 1);
    assert.equal(resume.unique_bodies, 6);
    assert.equal(resume.second_pass_missing, 0);
    assert.equal(resume.excluded.date_prefix_out_of_bounds, 2);
    assert.deepEqual(resume.excluded_prefix_lengths, { DATE_DECES: { 7: 1 }, DATE_NAISSANCE: { 3: 1 } });
    assert.equal(resume.kept, 4);
    assert.equal(resume.planned, 3);
    assert.equal(resume.capped, 1);
    assert.equal(resume.without_body['POST /search|POST body not in access log'], 1);
    const texte = readFileSync(prep, 'utf8') + r.erreur + r.sortie;
    assert.ok(!texte.includes(NOM) && !texte.includes(PRENOM), 'prep.json et journaux sans valeur');
    assert.equal(statSync(plan).mode & 0o777, 0o600);
    const lignesPlan = readFileSync(plan, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lignesPlan.map((l) => l.i), [0, 1, 2]);
    const hs = lignesPlan.map((l) => l.h);
    assert.deepEqual(hs, [...hs].sort());
    const fusion = lignesPlan.find((l) => l.h === empreinte(corpsRecherche()));
    if (fusion) {
      assert.equal(fusion.prodCount, 4);
      assert.deepEqual(fusion.prodStatuses, { 200: 3, 422: 1 });
    }
    // Plafond déterministe : même plan sur l'entrée mélangée.
    const melange = join(dossier, 'melange.ndjson');
    writeFileSync(melange, `${[...lignes].reverse().map((l) => JSON.stringify(l)).join('\n')}\n`);
    const plan2 = join(dossier, 'plan2.jsonl');
    const r2 = await lancer(['prepare', '--requests', melange, '--mapping', mapping, '--out-plan', plan2, '--out-summary', join(dossier, 'prep2.json'), '--max', '3']);
    assert.equal(r2.code, 0);
    assert.deepEqual(readFileSync(plan2, 'utf8').trim().split('\n').map((l) => JSON.parse(l).h), hs);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('prepare : pure, sans plafond par défaut atteint, aggs comptées', () => {
  const { plan, prep } = preparer([
    { endpoint: 'GET /agg', es: { size: 0, aggs: { a: { terms: { field: 'SEXE' } } } }, statuses: { 200: 1 }, count: 1, timeoutMs: 900000 },
    { endpoint: 'GET /search', es: { query: { match_all: {} } }, statuses: { 200: 1 }, count: 2 },
    { endpoint: 'GET /search', es: { query: { match_all: {} } }, statuses: { 422: 1 }, count: 1 },
  ]);
  assert.equal(plan.length, 2);
  assert.equal(prep.duplicates_merged, 1);
  const fusion = plan.find((l) => l.endpoint === 'GET /search');
  assert.equal(fusion.prodCount, 3);
  assert.deepEqual(fusion.prodStatuses, { 200: 1, 422: 1 });
  assert.equal(prep.aggs_entries, 1);
  assert.equal(plan.find((l) => l.endpoint === 'GET /agg').timeoutMs, 900000);
  assert.equal(prep.prod_status.weighted['200'], 1);
  assert.equal(prep.prod_status.weighted['200+422'], 3);
});

test('codes de sortie : usage et fichier illisible → 2, sans citer de valeur', async () => {
  const dossier = dossierTemporaire('realq-test-');
  try {
    assert.equal((await lancer([])).code, 2);
    assert.equal((await lancer(['prepare', '--requests', join(dossier, 'absent.ndjson'), '--out-plan', join(dossier, 'p'), '--out-summary', join(dossier, 's')])).code, 2);
    assert.equal((await lancer(['replay', '--plan', join(dossier, 'absent'), '--url', 'http://127.0.0.1:1', '--index', 'deces', '--engine', 'es', '--out', join(dossier, 'o')])).code, 2);
    assert.equal((await lancer(['replay', '--plan', join(dossier, 'absent'), '--url', 'http://127.0.0.1:1', '--index', 'deces', '--engine', 'autre', '--out', join(dossier, 'o')])).code, 2);
    const planInvalide = join(dossier, 'plan.jsonl');
    writeFileSync(planInvalide, `{"h":"a","body":{}}\n{cassé ${NOM}\n`);
    const r = await lancer(['diff', '--plan', planInvalide, '--es', join(dossier, 'e'), '--surch', join(dossier, 's'), '--out-private', join(dossier, 'd'), '--out-summary', join(dossier, 'r')]);
    assert.equal(r.code, 2);
    assert.ok(!r.erreur.includes(NOM));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

/** Faux ES : réponses selon la valeur de `size` du corps reçu. */
function fauxMoteur() {
  const serveur = createServer((req, res) => {
    let corps = '';
    req.on('data', (morceau) => (corps += morceau));
    req.on('end', () => {
      const requete = JSON.parse(corps);
      if (!/\/deces\/_search$/.test(req.url) || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      // Moteur tué par la requête (run E, VM D) : connexion coupée sans réponse.
      if (requete.size === 777) {
        req.socket.destroy();
        return;
      }
      if (requete.size === 400) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'parsing_exception', reason: `cite ${NOM}` }, status: 400 }));
        return;
      }
      if (requete.size === 999) {
        setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'), 600);
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            took: 3,
            hits: { total: { value: 42, relation: 'eq' }, max_score: 2.5, hits: [{ _id: 'a', _score: 2.5, _source: { NOM } }, { _id: 'b', _score: 1.25, _source: { NOM } }] },
            ...(requete.aggs ? { aggregations: { sexe: { buckets: [{ key: 'M', doc_count: 3 }] } } } : {}),
          }),
        );
      }, requete.size === 50 ? 120 : 0);
    });
  });
  return new Promise((resolve) => serveur.listen(0, '127.0.0.1', () => resolve(serveur)));
}

test('replay : 200, 400, délai dépassé, budget épuisé ; captures privées, méta sans valeur', async () => {
  const serveur = await fauxMoteur();
  const url = `http://127.0.0.1:${serveur.address().port}`;
  const dossier = dossierTemporaire('realq-test-');
  try {
    const plan = [
      { i: 0, h: 'h0', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: { query: { match: { NOM } }, size: 10 } },
      { i: 1, h: 'h1', endpoint: 'GET /search', prodStatuses: { 422: 1 }, prodCount: 1, body: { size: 400 } },
      { i: 2, h: 'h2', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: { size: 999 } },
      { i: 3, h: 'h3', endpoint: 'GET /agg', prodStatuses: { 200: 1 }, prodCount: 1, timeoutMs: 2000, body: { size: 0, aggs: { sexe: { terms: { field: 'SEXE' } } } } },
    ];
    const captures = [];
    const meta = await rejouer(plan, { url, index: 'deces', engine: 'es', timeoutMs: 200, budgetS: 30, ecrire: (c) => captures.push(c) });
    assert.equal(meta.run, 4);
    assert.equal(meta.ok, 2);
    assert.equal(meta.timeouts, 1);
    assert.deepEqual(meta.errors, { http_4xx: 1, timeout: 1 });
    assert.equal(captures[0].status, 200);
    assert.deepEqual(captures[0].hits, [['a', 2.5], ['b', 1.25]]);
    assert.deepEqual(captures[0].total, { value: 42, relation: 'eq' });
    assert.equal(captures[1].errorClass, 'http_4xx');
    assert.equal(captures[1].errorType, 'parsing_exception');
    assert.equal(captures[2].timedOut, true);
    assert.equal(captures[2].status, 0);
    assert.ok(captures[3].aggs);
    for (const c of captures) assert.ok(!JSON.stringify(c).includes(NOM), 'ni _source ni raison d’erreur dans la capture');
    assert.ok(!JSON.stringify(meta).includes(NOM));
    // Budget : chaque requête prend ~120 ms, budget 0,25 s → une partie seulement.
    const lent = Array.from({ length: 10 }, (_, i) => ({ i, h: `l${i}`, endpoint: 'GET /search', prodStatuses: {}, prodCount: 1, body: { size: 50 } }));
    const metaLent = await rejouer(lent, { url, index: 'deces', engine: 'surch', timeoutMs: 2000, budgetS: 0.25 });
    assert.ok(metaLent.run >= 1 && metaLent.run < 10, `jouées ${metaLent.run}`);
    assert.equal(metaLent.not_run, 10 - metaLent.run);
    // CLI : captures en 600, méta publique, journal sans valeur.
    const fichierPlan = join(dossier, 'plan.jsonl');
    writeFileSync(fichierPlan, `${plan.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const sortie = join(dossier, 'es.jsonl');
    const r = await lancer(['replay', '--plan', fichierPlan, '--url', url, '--index', 'deces', '--engine', 'es', '--out', sortie, '--timeout-ms', '200', '--budget-s', '30']);
    assert.equal(r.code, 0, r.erreur);
    assert.equal(statSync(sortie).mode & 0o777, 0o600);
    assert.equal(readFileSync(sortie, 'utf8').trim().split('\n').length, 4);
    const metaCli = JSON.parse(readFileSync(`${sortie}.meta.json`, 'utf8'));
    assert.equal(metaCli.url, `127.0.0.1:${serveur.address().port}`);
    assert.ok(!r.erreur.includes(NOM));
    assert.match(r.erreur, /4 jouée\(s\), 2 ok, 2 erreur\(s\) dont 1 délai/);
  } finally {
    serveur.close();
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('classer : classes primaires et drapeaux', () => {
  const plein = { body: { size: 4 } };
  const base = [['a', 3], ['b', 2], ['c', 2], ['d', 1]];
  const es = capture('h', base);
  // identical
  assert.equal(classer(es, capture('h', base), plein).classe, 'identical');
  assert.equal(classer(es, capture('h', base), plein).drapeaux.scoreBits, 'equal');
  // tie_order : b et c ex aequo des deux côtés
  const tie = classer(es, capture('h', [['a', 3], ['c', 2], ['b', 2], ['d', 1]]), plein);
  assert.equal(tie.classe, 'tie_order');
  // order_diff : b et c inversés mais surch ne voit pas d'égalité
  assert.equal(classer(es, capture('h', [['a', 3], ['c', 2.5], ['b', 2], ['d', 1]]), plein).classe, 'order_diff');
  // order_diff : a et d inversés (scores distincts)
  assert.equal(classer(es, capture('h', [['d', 3], ['b', 2], ['c', 2], ['a', 1]]), plein).classe, 'order_diff');
  // tie_boundary : dernier groupe d'une page pleine coupé par la taille
  const bordEs = capture('h', [['a', 3], ['b', 2], ['c', 1], ['d', 1]]);
  const bordSurch = capture('h', [['a', 3], ['b', 2], ['e', 1], ['c', 1]]);
  assert.equal(classer(bordEs, bordSurch, plein).classe, 'tie_boundary');
  // pas de bord si la page n'est pas pleine
  assert.equal(classer(bordEs, bordSurch, { body: { size: 10 } }).classe, 'set_diff');
  // set_diff : identifiant différent hors du dernier groupe
  assert.equal(classer(es, capture('h', [['a', 3], ['x', 2], ['c', 2], ['d', 1]]), plein).classe, 'set_diff');
  // total_only_diff
  const total = classer(es, capture('h', base, { total: { value: 99, relation: 'eq' } }), plein);
  assert.equal(total.classe, 'total_only_diff');
  assert.equal(total.drapeaux.totalEqual, false);
  // scoreBits close / diff
  assert.equal(classer(es, capture('h', [['a', 3 * (1 + 1e-9)], ['b', 2], ['c', 2], ['d', 1]]), plein).drapeaux.scoreBits, 'close');
  assert.equal(classer(es, capture('h', [['a', 3.5], ['b', 2], ['c', 2], ['d', 1]]), plein).drapeaux.scoreBits, 'diff');
  // agrégations
  const aggs = { sexe: { buckets: [{ key: 'M', doc_count: 3 }] } };
  assert.equal(classer(capture('h', [], { aggs }), capture('h', [], { aggs: { sexe: { buckets: [{ doc_count: 3, key: 'M' }] } } }), {}).classe, 'agg_equal');
  assert.equal(classer(capture('h', [], { aggs }), capture('h', [], { aggs: { sexe: { buckets: [{ key: 'M', doc_count: 4 }] } } }), {}).classe, 'agg_diff');
  // erreurs
  const erreur = (extra) => capture('h', [], { status: 0, timedOut: true, errorClass: 'timeout', ...extra });
  assert.equal(classer(erreur(), erreur(), {}).classe, 'both_timeout');
  assert.equal(classer(capture('h', [], { status: 500, errorClass: 'http_5xx' }), es, {}).classe, 'es_only_error');
  assert.equal(classer(es, capture('h', [], { status: 400, errorClass: 'http_4xx' }), {}).classe, 'surch_only_error');
  assert.equal(classer(capture('h', [], { status: 400, errorClass: 'http_4xx' }), capture('h', [], { status: 400, errorClass: 'http_4xx' }), {}).classe, 'both_error_same_status');
  assert.equal(classer(capture('h', [], { status: 400, errorClass: 'http_4xx' }), erreur(), {}).classe, 'both_error_diff_status');
  assert.equal(classer(null, es, {}).classe, 'not_run_es');
  assert.equal(classer(es, null, {}).classe, 'not_run_surch');
  assert.equal(classer(null, null, {}).classe, 'not_run_both');
  // clé de tri explicite (sort) plutôt que _score
  const triEs = capture('h', [['a', null, [5, 'x']], ['b', null, [4, 'y']], ['c', null, [4, 'y']]]);
  const triSurch = capture('h', [['a', null, [5, 'x']], ['c', null, [4, 'y']], ['b', null, [4, 'y']]]);
  assert.equal(classer(triEs, triSurch, { body: { size: 10 } }).classe, 'tie_order');
});

test('diff : résumé public sans valeur ni identifiant ni empreinte, détail privé', async () => {
  const dossier = dossierTemporaire('realq-test-');
  try {
    const h1 = 'f'.repeat(64);
    const h2 = 'e'.repeat(64);
    const h3 = 'd'.repeat(64);
    const plan = [
      { i: 0, h: h1, endpoint: 'GET /search', prodStatuses: { 200: 3 }, prodCount: 3, body: { query: { match: { NOM } }, size: 2 } },
      { i: 1, h: h2, endpoint: 'GET /search', prodStatuses: { 422: 1 }, prodCount: 1, body: { query: { match: { NOM } }, size: 2 } },
      { i: 2, h: h3, endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: { query: { match: { NOM } }, size: 2 } },
    ];
    const ids = [[`${NOM}-id1`, 2], [`${NOM}-id2`, 1]];
    const es = [capture(h1, ids), capture(h2, ids)];
    const surch = [capture(h1, ids, { engine: 'surch' }), capture(h2, [[`${NOM}-id9`, 2], [`${NOM}-id2`, 1]], { engine: 'surch' })];
    const ecrireNd = (nom, lignes) => {
      const chemin = join(dossier, nom);
      writeFileSync(chemin, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return chemin;
    };
    const fichierPlan = ecrireNd('plan.jsonl', plan);
    const fichierEs = ecrireNd('es.jsonl', es);
    const fichierSurch = ecrireNd('surch.jsonl', surch);
    const details = join(dossier, 'details.jsonl');
    const resumeChemin = join(dossier, 'realq-summary.json');
    const r = await lancer(['diff', '--plan', fichierPlan, '--es', fichierEs, '--surch', fichierSurch, '--out-private', details, '--out-summary', resumeChemin]);
    assert.equal(r.code, 0, r.erreur);
    const texte = readFileSync(resumeChemin, 'utf8');
    for (const interdit of [NOM, h1, h2, h3, 'id1', 'id9']) assert.ok(!texte.includes(interdit), `résumé sans ${interdit.slice(0, 12)}`);
    assert.ok(!r.erreur.includes(NOM));
    const resume = JSON.parse(texte);
    assert.equal(resume.schema, 'campaign-v1/realq-summary');
    assert.equal(resume.status, 'reported');
    assert.deepEqual(resume.coverage, { planned: 3, compared: 2, es_run: 2, surch_run: 2 });
    assert.equal(resume.classes.unweighted.identical, 1);
    assert.equal(resume.classes.weighted.identical, 3);
    assert.equal(resume.classes.unweighted.set_diff, 1);
    assert.equal(resume.classes.unweighted.not_run_both, 1);
    assert.equal(resume.classes_by_prod_status['422'].set_diff, 1);
    assert.equal(resume.differences, 1);
    assert.equal(statSync(details).mode & 0o777, 0o600);
    const lignes = readFileSync(details, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const ecart = lignes.find((l) => l.h === h2);
    assert.equal(ecart.class, 'set_diff');
    assert.equal(ecart.firstDiff, 0);
    assert.deepEqual(ecart.onlySurch, [`${NOM}-id9`]);
    // Résumé pur aussi
    const pur = comparer(plan, es, surch);
    assert.equal(pur.resume.flags.totalEqual.true, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// ---- échantillon (bundle), ordre de priorité, plafond de rejeu, top 10 ------
const corpsDe = (nom, extra = {}) => ({ query: { bool: { must: [{ match: { NOM: nom } }], ...extra } }, size: 20, sort: [{ _score: 'desc' }] });
const prefixe = (champ, valeur) => ({ filter: [{ prefix: { [champ]: valeur } }] });

test('sample : raisons, rangs, exclusions locales, ordre de priorité, résumé sans valeur', async () => {
  const dossier = dossierTemporaire('realq-test-');
  try {
    const lignes = [
      { endpoint: 'GET /search', es: corpsDe(`${NOM}E1`), statuses: { 500: 1 }, count: 1, esShape: 'S1', params: { lastName: NOM } },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}E2`), statuses: { 400: 2, 200: 1 }, count: 3, esShape: 'S1' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}E3`), statuses: { 422: 5 }, count: 5, esShape: 'S1' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}T1`), statuses: { 200: 60 }, count: 60, esShape: 'S2' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}T1`), statuses: { 200: 40 }, count: 40, esShape: 'S2' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}T2`), statuses: { 200: 90 }, count: 90, esShape: 'S2' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}T3`), statuses: { 200: 80 }, count: 80, esShape: 'S2' },
      ...Array.from({ length: 8 }, (_, k) => ({ endpoint: 'GET /search', es: corpsDe(`${NOM}F${k}`), statuses: { 200: 1 }, count: 1, esShape: 'S3' })),
      ...['1936', '19360', '193601', '1937', '19370', '193701'].map((date, k) => ({ endpoint: 'GET /search', es: corpsDe(`${NOM}D${k}`, prefixe('DATE_NAISSANCE', date)), statuses: { 200: 1 }, count: 1, esShape: 'S4' })),
      { endpoint: 'GET /search', es: corpsDe(`${NOM}X1`, prefixe('DATE_DECES', '2024011')), statuses: { 200: 1 }, count: 1, esShape: 'S5' },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}X2`, prefixe('DATE_NAISSANCE', '193')), statuses: { 500: 1 }, count: 1, esShape: 'S5' },
      { endpoint: 'GET /search', es: { query: { wildcard: { DATE_DECES: '2024*' } }, size: 10 }, statuses: { 200: 1 }, count: 1, esShape: 'S6' },
      { endpoint: 'GET /agg', es: { query: { ids: { values: [`${NOM}id`] } }, size: 0, aggs: { s: { terms: { field: 'SEXE' } } } }, statuses: { 200: 1 }, count: 1, esShape: 'S7' },
      { endpoint: 'POST /search', reason: 'POST body not in access log', statuses: { 200: 9 }, count: 9 },
    ];
    const fichier = join(dossier, 'semaine.ndjson');
    writeFileSync(fichier, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const sortie = join(dossier, 'es-requests.sample.ndjson');
    const exclues = join(dossier, 'excluded-local-only.ndjson');
    const resumeChemin = join(dossier, 'sample-summary.json');
    const r = await lancer(['sample', '--requests', fichier, '--out', sortie, '--out-excluded', exclues, '--out-summary', resumeChemin, '--top', '2', '--per-shape', '5']);
    assert.equal(r.code, 0, r.erreur);
    assert.equal(statSync(sortie).mode & 0o777, 0o600);
    assert.equal(statSync(exclues).mode & 0o777, 0o600);
    // Exclues : 7 et 3 caractères, wildcard sur un champ borné ; jamais dans l'échantillon.
    const lignesExclues = readFileSync(exclues, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lignesExclues.length, 3);
    assert.deepEqual(lignesExclues.map((l) => l.excludedReason).sort(), ['date_prefix_out_of_bounds', 'date_prefix_out_of_bounds', 'other_prefix_form_on_bounded_field']);
    const echantillon = readFileSync(sortie, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const texteEchantillon = readFileSync(sortie, 'utf8');
    assert.ok(!texteEchantillon.includes(`${NOM}X1`) && !texteEchantillon.includes(`${NOM}X2`) && !texteEchantillon.includes('2024*'));
    assert.ok(echantillon.every((l) => !('params' in l)), 'params (valeurs brutes) non recopiés');
    // Ordre (rang, empreinte), format d'entrée de prepare.
    const cles = echantillon.map((l) => [l.sampleRank, empreinte(l.es)]);
    const triees = [...cles].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    assert.deepEqual(cles, triees);
    const par = (nom) => echantillon.find((l) => l.es.query?.bool?.must?.[0]?.match?.NOM === `${NOM}${nom}`);
    assert.deepEqual(par('E1').sampleReasons.slice(0, 1), ['prod_error']);
    assert.equal(par('E2').sampleRank, 0);
    assert.ok(!par('E3').sampleReasons.includes('prod_error'), '422 n’est pas une erreur de production');
    assert.equal(par('T1').count, 100);
    assert.deepEqual(par('T1').sampleReasons.slice(0, 1), ['top']);
    assert.ok(par('T2').sampleReasons.includes('top'));
    assert.ok(!par('T3').sampleReasons.includes('top'), 'top 2 seulement');
    assert.equal(echantillon.filter((l) => l.esShape === 'S3').length, 5);
    assert.equal(echantillon.filter((l) => l.sampleReasons.includes('date_prefix')).length, 6);
    const resume = JSON.parse(readFileSync(resumeChemin, 'utf8'));
    assert.equal(resume.schema, 'campaign-v1/realq-sample');
    assert.equal(resume.reasons.prod_error.selected, 2);
    assert.equal(resume.reasons.prod_error.population, 2);
    assert.equal(resume.reasons.top.selected, 2);
    assert.equal(resume.reasons.date_prefix.selected, 6);
    assert.deepEqual(resume.excluded.by_field_length, { DATE_DECES: { 7: 1 }, DATE_NAISSANCE: { 3: 1 } });
    assert.equal(resume.excluded.by_reason.other_prefix_form_on_bounded_field, 1);
    assert.equal(resume.input.distinct_bodies, 24);
    assert.equal(resume.input.duplicates_merged, 1);
    assert.equal(resume.input.without_body, 1);
    assert.equal(resume.shapes.total, 7);
    assert.equal(resume.shapes.covered, 5);
    assert.equal(resume.clause_kinds.sample.ids, 1);
    assert.equal(resume.clause_kinds.sample.aggs, 1);
    assert.equal(resume.clause_kinds.population.prefix, 9);
    assert.equal(resume.sample.lines, echantillon.length);
    assert.equal(resume.sample.sha256, createHashHex(texteEchantillon));
    assert.match(resume.limits[0], /GET-based only/);
    const texteResume = readFileSync(resumeChemin, 'utf8') + r.erreur + r.sortie;
    assert.ok(!texteResume.includes(NOM), 'résumé et journal sans valeur');
    for (const l of [...echantillon, ...lignesExclues]) assert.ok(!texteResume.includes(empreinte(l.es)), 'résumé sans empreinte de requête');
    // prepare relit l'échantillon dans l'ordre de priorité ; --max garde les premières.
    const plan = join(dossier, 'plan.jsonl');
    const rp = await lancer(['prepare', '--requests', sortie, '--out-plan', plan, '--out-summary', join(dossier, 'prep.json'), '--max', '4']);
    assert.equal(rp.code, 0, rp.erreur);
    const lignesPlan = readFileSync(plan, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lignesPlan.map((l) => l.h), cles.slice(0, 4).map((c) => c[1]));
    assert.deepEqual(lignesPlan.map((l) => l.sampleRank), cles.slice(0, 4).map((c) => c[0]));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

const createHashHex = (texte) => createHash('sha256').update(texte).digest('hex');

test('sample : rognage aux plafonds (date_prefix seules, puis formes au-delà d’une), jamais prod_error ni top', () => {
  const cand = (h, extra = {}) => ({ h, endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, timeoutMs: null, forme: 'F', exclu: null, datePrefix: false, types: [], octetsCorps: 10, ...extra });
  const candidats = [
    cand('a1', { prodStatuses: { 503: 1 } }),
    cand('a2', { prodStatuses: { 400: 1 } }),
    cand('b1', { prodCount: 50, forme: 'T' }),
    cand('b2', { prodCount: 40, forme: 'T' }),
    ...['c1', 'c2', 'c3'].map((h) => cand(h, { forme: 'G1' })),
    ...['d1', 'd2', 'd3'].map((h) => cand(h, { forme: 'G2' })),
    ...['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'].map((h) => cand(h, { forme: 'G3', datePrefix: true })),
    cand('x1', { exclu: 'date_prefix_out_of_bounds', prodStatuses: { 500: 1 } }),
  ];
  const opts = { graine: 's', top: 2, parForme: 5 };
  const libre = echantillonner(candidats, { ...opts, maxRequetes: 1000, maxOctets: 1e9 });
  assert.ok(!libre.retenus.some((e) => e.h === 'x1'), 'exclue jamais retenue, même en erreur de production');
  assert.equal(libre.rognage.cause, null);
  const n = libre.retenus.length;
  // Plafond : retire les date_prefix seules (rang 3) d'abord.
  const rangs3 = libre.retenus.filter((e) => e.rang === 3).length;
  assert.equal(rangs3, 3, 'trois date_prefix au-delà des 5 par forme');
  const coupe1 = echantillonner(candidats, { ...opts, maxRequetes: n - rangs3, maxOctets: 1e9 });
  assert.equal(coupe1.rognage.date_prefix, rangs3);
  assert.equal(coupe1.rognage.shape, 0);
  assert.equal(coupe1.rognage.cause, 'max_requests');
  // Plus serré : les formes au-delà d'une par forme ensuite ; chaque forme garde une entrée.
  const coupe2 = echantillonner(candidats, { ...opts, maxRequetes: 8, maxOctets: 1e9 });
  assert.ok(coupe2.rognage.shape > 0);
  assert.equal(coupe2.retenus.length, 8);
  for (const forme of ['G1', 'G2', 'G3', 'T']) assert.ok(coupe2.retenus.some((e) => e.forme === forme), `forme ${forme} couverte`);
  for (const h of ['a1', 'a2', 'b1', 'b2']) assert.ok(coupe2.retenus.some((e) => e.h === h), `${h} jamais rognée`);
  assert.equal(coupe2.rognage.cap_exceeded_after_trim, false);
  // Impossible : prod_error et top restent, le dépassement est inscrit.
  const coupe3 = echantillonner(candidats, { ...opts, maxRequetes: 1, maxOctets: 1e9 });
  assert.equal(coupe3.rognage.cap_exceeded_after_trim, true);
  for (const h of ['a1', 'a2', 'b1', 'b2']) assert.ok(coupe3.retenus.some((e) => e.h === h));
  // Plafond d'octets
  const octets = echantillonner(candidats, { ...opts, maxRequetes: 1000, maxOctets: 1 });
  assert.equal(octets.rognage.cause, 'max_bytes');
  // Déterminisme
  assert.deepEqual(echantillonner(candidats, { ...opts, maxRequetes: 8, maxOctets: 1e9 }).retenus.map((e) => e.h), coupe2.retenus.map((e) => e.h));
  assert.equal(erreurProd({ 422: 3 }), false);
  assert.equal(erreurProd({ 200: 1, 502: 1 }), true);
  assert.deepEqual([...typesDeClauses({ query: { bool: { must: [{ match: { NOM: 'x' } }, { range: { D: { gte: 1 } } }], filter: [{ geo_distance: { distance: '1km', P: [0, 0] } }, { term: { _id: 'z' } }] } } })].sort(), ['geo_distance', 'ids', 'match', 'range']);
  assert.deepEqual([...typesDeClauses({ query: { bool: { must: [{ bool: { must: [{ match: { UID: 'u' } }] } }] } }, size: 0 })], ['ids']);
});

test('replay : --max-requests borne le nombre de requêtes lancées', async () => {
  const serveur = await fauxMoteur();
  const url = `http://127.0.0.1:${serveur.address().port}`;
  try {
    const plan = Array.from({ length: 5 }, (_, i) => ({ i, h: `m${i}`, endpoint: 'GET /search', prodStatuses: {}, prodCount: 1, body: { size: 10 } }));
    const meta = await rejouer(plan, { url, index: 'deces', engine: 'es', timeoutMs: 2000, budgetS: 30, maxRequetes: 2 });
    assert.equal(meta.run, 2);
    assert.equal(meta.not_run, 3);
    assert.equal(meta.max_requests, 2);
  } finally {
    serveur.close();
  }
});

test('diff : classe du top 10 à côté de la page entière', () => {
  const ids = (prefixeId, n, score = (k) => 100 - k) => Array.from({ length: n }, (_, k) => [`${prefixeId}${k}`, score(k)]);
  const es = capture('h', ids('a', 12));
  const surch = capture('h', [...ids('a', 10), ['z1', 89], ['z2', 88]]);
  const entree = { body: { size: 12 } };
  assert.equal(classer(es, surch, entree).classe, 'set_diff');
  assert.equal(classeTop10(es, surch, entree), 'identical');
  // Égalité coupée au rang 10 : bord du top 10.
  const tieEs = capture('h', [...ids('a', 9), ['t1', 5], ['t2', 5], ['t3', 5]]);
  const tieSurch = capture('h', [...ids('a', 9), ['t3', 5], ['t1', 5], ['t2', 5]]);
  assert.equal(classer(tieEs, tieSurch, entree).classe, 'tie_order');
  assert.equal(classeTop10(tieEs, tieSurch, entree), 'tie_boundary');
  const { resume } = comparer([{ i: 0, h: 'h', endpoint: 'GET /search', prodStatuses: { 200: 2 }, prodCount: 2, body: { size: 12 } }], [es], [surch]);
  assert.equal(resume.classes.unweighted.set_diff, 1);
  assert.equal(resume.top10_classes.unweighted.identical, 1);
  assert.equal(resume.top10_classes.weighted.identical, 2);
});

// ---- run E : statuts écartés, préfixes hors bornes admis, arrêt réseau, reprise
test('prepare : --exclude-prod-status 422 écarte les corps tous refusés, garde 422 + 200', async () => {
  const pur = preparer(
    [
      { endpoint: 'GET /search', es: corpsDe(`${NOM}A`), statuses: { 422: 3 }, count: 3 },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}B`), statuses: { 422: 1, 200: 2 }, count: 3, sampleRank: 1 },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}C`), statuses: { 200: 1 }, count: 1, sampleRank: 0 },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}D`), statuses: { 422: 1 }, count: 1 },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}D`), statuses: { 200: 1 }, count: 1 },
      { endpoint: 'GET /search', es: corpsDe(`${NOM}E`), statuses: {}, count: 1 },
    ],
    { statutsExclus: ['422'] },
  );
  assert.equal(pur.prep.excluded.prod_status_422, 1);
  assert.equal(pur.prep.kept, 4, 'D (422 puis 200 sur un doublon) et E (sans statut) restent');
  assert.deepEqual(pur.plan.map((l) => l.sampleRank ?? 9), [0, 1, 9, 9], 'ordre de priorité inchangé');
  const sans = preparer([{ endpoint: 'GET /search', es: corpsDe(`${NOM}A`), statuses: { 422: 3 }, count: 3 }]);
  assert.equal(sans.prep.kept, 1);
  assert.equal(sans.prep.excluded.prod_status_422, undefined);
  // CLI : drapeau répété, code invalide refusé.
  const dossier = dossierTemporaire('realq-test-');
  try {
    const fichier = join(dossier, 'r.ndjson');
    writeFileSync(fichier, `${JSON.stringify({ endpoint: 'GET /search', es: corpsDe(`${NOM}A`), statuses: { 422: 3 }, count: 3 })}\n${JSON.stringify({ endpoint: 'GET /search', es: corpsDe(`${NOM}F`), statuses: { 400: 1, 422: 1 }, count: 2 })}\n${JSON.stringify({ endpoint: 'GET /search', es: corpsDe(`${NOM}G`), statuses: { 200: 1 }, count: 1 })}\n`);
    const prep = join(dossier, 'prep.json');
    const r = await lancer(['prepare', '--requests', fichier, '--out-plan', join(dossier, 'plan.jsonl'), '--out-summary', prep, '--exclude-prod-status', '422', '--exclude-prod-status', '400']);
    assert.equal(r.code, 0, r.erreur);
    const resume = JSON.parse(readFileSync(prep, 'utf8'));
    assert.equal(resume.excluded.prod_status_422, 1);
    assert.equal(resume.excluded['prod_status_400+422'], 1);
    assert.equal(resume.excluded.prod_status_400, 0);
    assert.equal(resume.planned, 1);
    assert.ok(!(readFileSync(prep, 'utf8') + r.erreur).includes(NOM));
    assert.equal((await lancer(['prepare', '--requests', fichier, '--out-plan', join(dossier, 'p2'), '--out-summary', join(dossier, 's2'), '--exclude-prod-status', 'abc'])).code, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('prepare : --allow-prefix-oob garde les préfixes de 3 et 7 caractères, comptés', async () => {
  const lignes = [
    { endpoint: 'GET /search', es: corpsDe(`${NOM}X1`, prefixe('DATE_DECES', '2024011')), statuses: { 200: 1 }, count: 1 },
    { endpoint: 'GET /search', es: corpsDe(`${NOM}X2`, prefixe('DATE_NAISSANCE', '193')), statuses: { 200: 1 }, count: 1 },
    { endpoint: 'GET /search', es: corpsDe(`${NOM}OK`, prefixe('DATE_NAISSANCE', '1936')), statuses: { 200: 1 }, count: 1 },
    { endpoint: 'GET /search', es: { query: { wildcard: { DATE_DECES: '2024*' } } }, statuses: { 200: 1 }, count: 1 },
  ];
  const admis = preparer(lignes, { prefixeHorsBornesAdmis: true });
  assert.equal(admis.prep.prefix_oob_allowed, true);
  assert.deepEqual(admis.prep.prefix_oob_kept, { DATE_DECES: { 7: 1 }, DATE_NAISSANCE: { 3: 1 } });
  assert.equal(admis.prep.excluded.date_prefix_out_of_bounds, 0);
  assert.equal(admis.prep.excluded.other_prefix_form_on_bounded_field, 1, 'wildcard sur champ borné toujours écarté');
  assert.equal(admis.plan.length, 3);
  assert.equal(admis.plan.filter((l) => l.prefixOob).length, 2);
  const defaut = preparer(lignes);
  assert.equal(defaut.prep.excluded.date_prefix_out_of_bounds, 2);
  assert.deepEqual(defaut.prep.prefix_oob_kept, {});
  assert.equal(defaut.plan.length, 1);
  const dossier = dossierTemporaire('realq-test-');
  try {
    const fichier = join(dossier, 'r.ndjson');
    writeFileSync(fichier, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const prep = join(dossier, 'prep.json');
    const r = await lancer(['prepare', '--requests', fichier, '--allow-prefix-oob', '--out-plan', join(dossier, 'plan.jsonl'), '--out-summary', prep]);
    assert.equal(r.code, 0, r.erreur);
    assert.deepEqual(JSON.parse(readFileSync(prep, 'utf8')).prefix_oob_kept, { DATE_DECES: { 7: 1 }, DATE_NAISSANCE: { 3: 1 } });
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('shapeOf : squelette sans valeur', () => {
  const corps = { query: { bool: { must: [{ match: { NOM: { query: NOM, fuzziness: 'auto' } } }, { range: { D: { gte: 19360101 } } }] } }, size: 20, track_total_hits: true, sort: [{ _score: 'desc' }], x: null };
  const squelette = shapeOf(corps);
  assert.deepEqual(squelette, { query: { bool: { must: [{ match: { NOM: { query: '<s>', fuzziness: '<s>' } } }, { range: { D: { gte: '<n>' } } }] } }, size: '<n>', track_total_hits: '<b>', sort: [{ _score: '<s>' }], x: null });
  assert.ok(!JSON.stringify(squelette).includes(NOM));
});

test('replay : --stop-on-network-error (sortie 3, requête tueuse nommée), --start-after, diff sur deux fichiers', async () => {
  const serveur = await fauxMoteur();
  const url = `http://127.0.0.1:${serveur.address().port}`;
  const dossier = dossierTemporaire('realq-test-');
  try {
    const corpsOk = (k) => ({ query: { match: { NOM: `${NOM}${k}` } }, size: 10 });
    const plan = [
      { i: 0, h: 'k0', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: corpsOk(0) },
      { i: 1, h: 'k1', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: corpsOk(1) },
      { i: 2, h: 'k2', endpoint: 'GET /search', prodStatuses: { 200: 4 }, prodCount: 4, body: { query: { match: { NOM: NOM } }, size: 777, sort: [{ NOM: 'asc' }] } },
      { i: 3, h: 'k3', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: corpsOk(3) },
      { i: 4, h: 'k4', endpoint: 'GET /search', prodStatuses: { 200: 1 }, prodCount: 1, body: corpsOk(4) },
    ];
    // Sans le drapeau : comportement inchangé, l'erreur réseau est comptée et le rejeu continue.
    const continu = await rejouer(plan, { url, index: 'deces', engine: 'surch', timeoutMs: 2000, budgetS: 30 });
    assert.equal(continu.run, 5);
    assert.equal(continu.errors.network, 1);
    assert.equal(continu.stopped_by, 'end');
    assert.equal(continu.killer, undefined);
    const fichierPlan = join(dossier, 'plan.jsonl');
    writeFileSync(fichierPlan, `${plan.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const surch1 = join(dossier, 'surch.jsonl');
    const r = await lancer(['replay', '--plan', fichierPlan, '--url', url, '--index', 'deces', '--engine', 'surch', '--out', surch1, '--timeout-ms', '2000', '--stop-on-network-error']);
    assert.equal(r.code, 3, r.erreur);
    const meta = JSON.parse(readFileSync(`${surch1}.meta.json`, 'utf8'));
    assert.equal(meta.stopped_by, 'network_error');
    assert.equal(meta.run, 3);
    assert.equal(meta.not_run, 2);
    assert.deepEqual(meta.killer, { i: 2, endpoint: 'GET /search', prodStatuses: { 200: 4 }, shape: { query: { match: { NOM: '<s>' } }, size: '<n>', sort: [{ NOM: '<s>' }] } });
    const captures1 = readFileSync(surch1, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(captures1.length, 3, 'la capture de la requête tueuse est écrite');
    assert.equal(captures1[2].errorClass, 'network');
    assert.ok(!(readFileSync(`${surch1}.meta.json`, 'utf8') + r.erreur).includes(NOM), 'méta et journal sans valeur');
    // Reprise après la requête tueuse.
    const surch2 = join(dossier, 'surch-suite.jsonl');
    const r2 = await lancer(['replay', '--plan', fichierPlan, '--url', url, '--index', 'deces', '--engine', 'surch', '--out', surch2, '--timeout-ms', '2000', '--stop-on-network-error', '--start-after', '2']);
    assert.equal(r2.code, 0, r2.erreur);
    const meta2 = JSON.parse(readFileSync(`${surch2}.meta.json`, 'utf8'));
    assert.equal(meta2.skipped, 3);
    assert.equal(meta2.run, 2);
    assert.equal(meta2.not_run, 0);
    assert.equal(meta2.start_after, 2);
    assert.deepEqual(readFileSync(surch2, 'utf8').trim().split('\n').map((l) => JSON.parse(l).i), [3, 4]);
    // ES : tout le plan sauf la requête tueuse remplacée par une capture saine dans un second fichier.
    const es1 = join(dossier, 'es.jsonl');
    assert.equal((await lancer(['replay', '--plan', fichierPlan, '--url', url, '--index', 'deces', '--engine', 'es', '--out', es1, '--timeout-ms', '2000'])).code, 0);
    // Un second fichier surch qui rejoue k1 : le plus tardif l'emporte.
    const surch3 = join(dossier, 'surch-k1.jsonl');
    const k1 = { ...captures1[1], hits: [['zz', 1]], size: 1 };
    writeFileSync(surch3, `${JSON.stringify(k1)}\n`);
    const resumeChemin = join(dossier, 'resume.json');
    const rd = await lancer(['diff', '--plan', fichierPlan, '--es', es1, '--surch', surch1, '--surch', surch2, '--surch', surch3, '--out-private', join(dossier, 'details.jsonl'), '--out-summary', resumeChemin]);
    assert.equal(rd.code, 0, rd.erreur);
    const resume = JSON.parse(readFileSync(resumeChemin, 'utf8'));
    assert.deepEqual(resume.coverage, { planned: 5, compared: 5, es_run: 5, surch_run: 5 });
    assert.equal(resume.classes.unweighted.identical, 3, 'k0, k3, k4');
    assert.equal(resume.classes.unweighted.set_diff, 1, 'k1 : le dernier fichier l’emporte');
    assert.equal(resume.classes.unweighted.both_error_same_status, 1, 'k2 : erreur réseau des deux côtés');
    assert.equal(resume.latency_ms.surch.source, 'captures');
  } finally {
    serveur.close();
    rmSync(dossier, { recursive: true, force: true });
  }
});
