// T1/T3 : NDJSON strict sans absorption, codes de sortie nominaux,
// _count/digests/caps renvoyés tels quels, vocabulaire cache fermé
// (app_cache delta=0 / os_page_cache, mot nu interdit dans le résumé).
// Aucun conteneur : des fichiers NDJSON/JSON sous le cache du banc.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import { EXIT_OK, EXIT_READ_PARSE, parseNdjsonStrict, readNdjsonStrict } from './h-report.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));

const lancer = (args) =>
  new Promise((resolve) => {
    const enfant = spawn(process.execPath, [join(ICI, 'h-report.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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

const ligne = (objet) => JSON.stringify(objet);

function arbre(dossier, { cpuLignes = null, memoireJson = null } = {}) {
  const out = join(dossier, 'out');
  mkdirSync(out, { recursive: true });
  const bodies = join(dossier, 'bodies.ndjson');
  writeFileSync(bodies, `${ligne({ i: 0, kind: 'median', family: 'GET /search', share: 1, body: { query: { match_all: {} } } })}\n`);
  const containers = join(dossier, 'containers.jsonl');
  const cache = (engine) => engine === 'es'
    ? { valid: true, query_cache_hit_delta: 0, request_cache_hit_delta: 0, before: { source: 'index _stats' }, after: { source: 'index _stats' } }
    : { valid: true, query_cache_hit_delta: null, request_cache_hit_delta: 0, before: { source: 'process-wide surch_search_cache_hit_total (dedicated engine)' }, after: { source: 'process-wide surch_search_cache_hit_total (dedicated engine)' } };
  writeFileSync(containers, ['es', 'surch'].map((engine) => ligne({
    envelope: 'P1', engine, cache: cache(engine),
    cgroup_limits: { cpu_max: '100000 100000', memory_max: '4831838208' },
    cpu_stop_reason: 'complete', oom_count: 0, oom_killed: false,
    passes: { cold: { expected: 1, successful: 1 }, 0: { expected: 1 }, 1: { expected: 1, successful: 1 }, 2: { expected: 1, successful: 1 }, 3: { expected: 1, successful: 1 } },
  })).join('\n') + '\n');
  const mesure = (engine, pass, extras = {}) => ligne({
    envelope: 'P1', engine, pass, kind: 'median', i: 0, family: 'GET /search',
    status: 200, timedOut: false, invalid_response: false, cpu_us: 1000, wall_ms: 10, ...extras,
  });
  const cpu = join(out, 'h-cpu.jsonl');
  writeFileSync(cpu, cpuLignes ?? [
    mesure('es', 'cold', { read_bytes: 2048 }), mesure('surch', 'cold', { read_bytes: 1024 }),
    ...['es', 'surch'].flatMap((engine) => [1, 2, 3].map((pass) => mesure(engine, pass))),
  ].join('\n') + '\n');
  if (memoireJson !== null) writeFileSync(join(out, 'memoire.json'), memoireJson);
  return { out, bodies, containers };
}

test('T1 : parseNdjsonStrict — lignes valides, malformée localisée, non-objet refusé', () => {
  assert.deepEqual(parseNdjsonStrict('{"a":1}\n\n{"b":2}\n', 'x.jsonl'), [{ a: 1 }, { b: 2 }]);
  assert.throws(() => parseNdjsonStrict('{"a":1}\n{bad}\n', 'x.jsonl'), /x\.jsonl: ligne 2 illisible/);
  assert.throws(() => parseNdjsonStrict('42\n', 'x.jsonl'), /x\.jsonl: ligne 1 illisible \(objet attendu\)/);
  assert.equal(EXIT_OK, 0);
  assert.equal(EXIT_READ_PARSE, 2);
});

test('T1 : readNdjsonStrict — requis absent échoue, optionnel absent vaut []', (t) => {
  const dossier = dossierTemporaire('h-report-ndjson-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  assert.throws(() => readNdjsonStrict(join(dossier, 'absent.jsonl')), /absent\.jsonl: lecture impossible/);
  assert.deepEqual(readNdjsonStrict(join(dossier, 'absent.jsonl'), { required: false }), []);
  const present = join(dossier, 'present.jsonl');
  writeFileSync(present, '{"a":1}\n');
  assert.deepEqual(readNdjsonStrict(present, { required: false }), [{ a: 1 }]);
});

test('T1+T3 : résumé nominal — exit 0, app_cache delta=0, os_page_cache, aucun mot nu', async (t) => {
  const dossier = dossierTemporaire('h-report-ok-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const { out, bodies, containers } = arbre(dossier);
  const run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_OK, run.stderr);
  const texte = readFileSync(join(out, 'h-summary.json'), 'utf8');
  assert.equal(/\bcold\b/i.test(texte), false);
  const resume = JSON.parse(texte);
  const p1 = resume.envelopes.P1;
  assert.equal(p1.os_page_cache.weighted_cpu.retained_bodies, 1);
  assert.equal(p1.warm.weighted_cpu.retained_bodies, 1);
  assert.equal(p1.engines.es.app_cache.delta_zero, true);
  assert.equal(p1.engines.es.app_cache.request_cache_hit_delta, 0);
  assert.equal(p1.engines.surch.app_cache.delta_zero, true);
  assert.equal(p1.engines.es.app_cache.source, 'index _stats');
  assert.equal(p1.engines.es.os_page_cache.read_bytes, 2048);
  assert.equal(p1.engines.es.os_page_cache.requests, 1);
  assert.equal(p1.engines.surch.os_page_cache.read_bytes, 1024);
  assert.equal(p1.engines.es.pass_counts.os_page_cache.expected, 1);
  assert.equal(p1.engines.es.cgroup_limits.memory_max, '4831838208');
  assert.equal(resume.parity.incomplete, 292);
});

test('T1 : ligne NDJSON malformée dans le cpu — exit 2 localisé, aucun résumé', async (t) => {
  const dossier = dossierTemporaire('h-report-ko-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const bonne = ligne({
    envelope: 'P1', engine: 'es', pass: 'cold', kind: 'median', i: 0, family: 'GET /search',
    status: 200, timedOut: false, invalid_response: false, cpu_us: 1, wall_ms: 1, read_bytes: 1,
  });
  const { out, bodies, containers } = arbre(dossier, { cpuLignes: `${bonne}\n{bad\n` });
  const run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_READ_PARSE, run.stderr);
  assert.match(run.stderr, /h-cpu\.jsonl: ligne 2 illisible/);
  assert.equal(existsSync(join(out, 'h-summary.json')), false);
});

const ligneBatch = (engine, batch, size) => ligne({
  engine, envelope: 'P1', batch, start_index: batch * 50, queries: size, cpu_us: 1000,
  wall_ms: 5, request_error: null, request_status: 200, item_errors: 0,
  matched_rows: size, zero_match_rows: 0,
});

test('T2 : doublon d\'enveloppe msearch — couverture partial_or_invalid, fenêtre journalisée', async (t) => {
  const dossier = dossierTemporaire('h-report-doublon-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const { out, bodies, containers } = arbre(dossier);
  const sizes = [50, 50, 50, 50, 50, 42];
  const ecrire = (batches) => writeFileSync(join(out, 'h-msearch.jsonl'),
    batches.map((batch) => ligneBatch('es', batch, sizes[batch])).join('\n') + '\n');
  writeFileSync(join(out, 'h-p1-es.json'), JSON.stringify({
    msearch: { cache: { valid: true } },
    msearch_concurrent: { status: 'complete', window: { max_concurrent_searches: 3, client_peak_in_flight: 3 } },
  }));
  // Batch 0 dupliqué, batch 5 absent : chaque ligne seule semble complète.
  ecrire([0, 0, 1, 2, 3, 4]);
  let run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_OK, run.stderr);
  let resume = JSON.parse(readFileSync(join(out, 'h-summary.json'), 'utf8'));
  assert.equal(resume.p1_supplemental.es.bulk_matching.coverage, 'partial_or_invalid');
  assert.equal(resume.p1_supplemental.es.bulk_matching.batches.find(({ batch }) => batch === 5).complete, false);
  // La valeur de parallélisme de la fenêtre traverse le résumé tel quel.
  assert.equal(resume.p1_supplemental.es.cache_and_leg_status.msearch_concurrent.window.max_concurrent_searches, 3);
  // Sept lignes dont un doublon complet : refusé aussi (longueur inattendue).
  ecrire([0, 1, 2, 3, 4, 5, 0]);
  run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_OK, run.stderr);
  resume = JSON.parse(readFileSync(join(out, 'h-summary.json'), 'utf8'));
  assert.equal(resume.p1_supplemental.es.bulk_matching.coverage, 'partial_or_invalid');
});

test('T2 : ligne msearch corrompue — exit 2 localisé, aucun résumé', async (t) => {
  const dossier = dossierTemporaire('h-report-msearch-ko-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const { out, bodies, containers } = arbre(dossier);
  writeFileSync(join(out, 'h-msearch.jsonl'), `${ligneBatch('es', 0, 50)}\n{bad\n`);
  const run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_READ_PARSE, run.stderr);
  assert.match(run.stderr, /h-msearch\.jsonl: ligne 2 illisible/);
  assert.equal(existsSync(join(out, 'h-summary.json')), false);
});

test('T2 : fichiers supplémentaux absents — exit 0, couvertures partielles explicites', async (t) => {
  const dossier = dossierTemporaire('h-report-absent-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const { out, bodies, containers } = arbre(dossier);
  // Ni h-msearch.jsonl (exception documentée : []), ni h-p1-*.json, ni throughput.
  const run = await lancer([bodies, containers, out]);
  assert.equal(run.status, EXIT_OK, run.stderr);
  const resume = JSON.parse(readFileSync(join(out, 'h-summary.json'), 'utf8'));
  assert.equal(resume.p1_supplemental.es.bulk_matching.coverage, 'partial_or_invalid');
  assert.equal(resume.p1_supplemental.es.throughput.saturation.status, 'missing');
  assert.equal(resume.p1_supplemental.es.cache_and_leg_status, null);
  assert.equal(resume.p1_supplemental.surch.cache_and_leg_status, null);
});

test('T1 : containers absent ou JSON illisible ou usage — exit 2, jamais 1', async (t) => {
  const dossier = dossierTemporaire('h-report-exit-');
  t.after(() => rmSync(dossier, { recursive: true, force: true }));
  const { out, bodies } = arbre(dossier);
  const absent = await lancer([bodies, join(dossier, 'absent.jsonl'), out]);
  assert.equal(absent.status, EXIT_READ_PARSE, absent.stderr);
  assert.match(absent.stderr, /absent\.jsonl: lecture impossible/);
  const usage = await lancer([]);
  assert.equal(usage.status, EXIT_READ_PARSE, usage.stderr);
  assert.match(usage.stderr, /usage: node h-report\.mjs/);
  const jsonKo = arbre(join(dossier, 'jsonko'), { memoireJson: '{bad json' });
  const illisible = await lancer([jsonKo.bodies, jsonKo.containers, jsonKo.out]);
  assert.equal(illisible.status, EXIT_READ_PARSE, illisible.stderr);
  assert.match(illisible.stderr, /memoire\.json: JSON illisible/);
});
