import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fusionnerRounds, fusionnerStats, mediane } from './load-merge.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const MERGE = join(ICI, 'load-merge.mjs');

// Rapport d'un round au schéma du pilote gelé (deces-backend-load.ts@d209516 +
// load-driver-patch.mjs), `--rounds 1`.
const round = (p95, { erreurs = 0, wall = 1000, rows = 500, hits = 0, passes = 1 } = {}) => ({
  schema: 'surch.bench.deces_backend_load.v1',
  url: 'http://127.0.0.1:19200',
  index: 'deces',
  replay: 'load-corpus.json',
  generator: { seed: 42 },
  concurrency: 4,
  link_concurrency: 2,
  rounds: 1,
  search: {
    wall_ms: wall,
    qps: 100,
    all: { count: 100, errors: erreurs, p50_ms: p95 / 2, p95_ms: p95, p99_ms: p95 * 2, max_ms: p95 * 3 },
    forms: { q: { count: 60, errors: erreurs, p50_ms: 1, p95_ms: p95, p99_ms: p95, max_ms: p95 } },
  },
  link: {
    wall_ms: wall / 2,
    rows,
    rows_per_s: rows / (wall / 2000),
    all: { count: 10, errors: 0, p50_ms: 5, p95_ms: 9, p99_ms: 9, max_ms: 9 },
    forms: { msearch: { count: 10, errors: 0, p50_ms: 5, p95_ms: 9, p99_ms: 9, max_ms: 9 } },
  },
  driver_patch: {
    schema: 'campaign-v1/load-driver-patch',
    measured_request_cache: false,
    cache_on_round: null,
    ordered_sort: null,
    pass_probe: { probe: 'es', passes: Array.from({ length: passes }, (_, i) => ({ pass: i, measured: true, cache_hits_delta: hits })), measured_request_cache_hits: hits },
  },
});

test('mediane : impair, pair, valeurs non numériques écartées', () => {
  assert.equal(mediane([30, 10, 20]), 20);
  assert.equal(mediane([10, 20, 30, 40]), 25);
  assert.equal(mediane([null, 'x', 7]), 7);
  assert.equal(mediane([]), null);
});

test('fusionnerStats : médiane des percentiles, max des max, sommes', () => {
  const s = fusionnerStats([round(10).search.all, round(30).search.all, round(20, { erreurs: 2 }).search.all]);
  assert.equal(s.p95_ms, 20);
  assert.equal(s.max_ms, 90);
  assert.equal(s.count, 300);
  assert.equal(s.errors, 2);
  assert.equal(s.rounds, 3);
});

test('fusionnerRounds : schéma du pilote, débit recalculé sur les sommes, hits sommés', () => {
  const f = fusionnerRounds([round(10, { hits: 0 }), round(30, { hits: 2 }), round(20, { hits: 1 })], { status: 'pass', roundsPlanned: 3, legCapS: 5400 });
  assert.equal(f.schema, 'surch.bench.deces_backend_load.v1');
  assert.equal(f.rounds, 3);
  assert.equal(f.search.all.p95_ms, 20);
  assert.equal(f.search.wall_ms, 3000);
  assert.equal(f.search.qps, 100);
  assert.equal(f.link.rows, 1500);
  assert.equal(f.link.rows_per_s, 1000);
  assert.equal(f.search.forms.q.p95_ms, 20);
  assert.equal(f.driver_patch.pass_probe.measured_request_cache_hits, 3);
  assert.deepEqual(f.driver_patch.pass_probe.passes.map((p) => p.round), [1, 2, 3]);
  assert.equal(f.merge.status, 'pass');
  assert.equal(f.merge.per_round.length, 3);
  assert.match(f.merge.rule, /median of per-round/);
});

test('fusionnerRounds : un round sans sonde rend les hits inconnus (null), jamais 0', () => {
  const sansSonde = round(10);
  delete sansSonde.driver_patch.pass_probe;
  const f = fusionnerRounds([round(10, { hits: 4 }), sansSonde]);
  assert.equal(f.driver_patch.pass_probe.measured_request_cache_hits, null);
});

test('CLI : rounds complets fusionnés, round absent ignoré, résumé toujours écrit', () => {
  const dossier = mkdtempSync(join(ICI, '.load-merge-'));
  try {
    writeFileSync(join(dossier, 'r1.json'), JSON.stringify(round(10)));
    writeFileSync(join(dossier, 'r2.json'), JSON.stringify(round(40)));
    writeFileSync(join(dossier, 'log.jsonl'), `${JSON.stringify({ round: 1, wall_s: 600, complete: true })}\n${JSON.stringify({ round: 2, wall_s: 700, complete: true })}\n${JSON.stringify({ round: 3, wall_s: 900, complete: false })}\n`);
    const r = spawnSync(process.execPath, [MERGE, '--out', join(dossier, 'load.json'), '--summary', join(dossier, 'rounds.json'), '--rounds-log', join(dossier, 'log.jsonl'),
      '--status', 'slow', '--rounds-planned', '3', '--leg-cap-s', '5400', join(dossier, 'r1.json'), join(dossier, 'r2.json'), join(dossier, 'r3-absent.json')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const fusion = JSON.parse(readFileSync(join(dossier, 'load.json'), 'utf8'));
    assert.equal(fusion.rounds, 2);
    assert.equal(fusion.search.all.p95_ms, 25);
    assert.equal(fusion.merge.status, 'slow');
    const resume = JSON.parse(readFileSync(join(dossier, 'rounds.json'), 'utf8'));
    assert.equal(resume.rounds_completed, 2);
    assert.equal(resume.rounds_planned, 3);
    assert.equal(resume.round_wall_s_median, 650);
    assert.equal(resume.rounds.length, 3);
    assert.equal(resume.merged_report, 'load.json');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('CLI : aucun round complet → sortie 3, rapport non écrit, résumé écrit', () => {
  const dossier = mkdtempSync(join(ICI, '.load-merge-'));
  try {
    const r = spawnSync(process.execPath, [MERGE, '--out', join(dossier, 'load.json'), '--summary', join(dossier, 'rounds.json'), '--status', 'fail'], { encoding: 'utf8' });
    assert.equal(r.status, 3);
    assert.equal(existsSync(join(dossier, 'load.json')), false);
    assert.equal(JSON.parse(readFileSync(join(dossier, 'rounds.json'), 'utf8')).merged_report, null);
    const u = spawnSync(process.execPath, [MERGE, '--out', 'x'], { encoding: 'utf8' });
    assert.equal(u.status, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
