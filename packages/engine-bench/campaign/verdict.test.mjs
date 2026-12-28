import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dossierTemporaire } from '../chemins.mjs';
import { agreger, estLigneHote, killsDmesg } from './memoire.mjs';
import { bilanCible, borneFavorable, capsJsonDe, contientColdNu, controleAppCache, controleCacheOs, controleComptes, controleDigestsImages, controlesGardesRunC, decisionMarkdown, deltaAppCacheLeg, disqueIndex, ecartsParite, ecartsRestaure, EXIT_GO, EXIT_INCONCLUSIVE, EXIT_NO_GO, EXIT_READ_PARSE, latenceDe, lirePhasesAvecErreurs, parseNdjsonStrict, phaseReference, picMemoire, repartirOomKill, resumeRealq, resumeSondeAgg, sourceIngestionRestauree } from './verdict.mjs';

const ICI = dirname(fileURLToPath(import.meta.url));
const MIB = 1024 * 1024;

const ecrire = (dossier, nom, contenu) => {
  const chemin = join(dossier, nom);
  mkdirSync(dirname(chemin), { recursive: true });
  writeFileSync(chemin, typeof contenu === 'string' ? contenu : `${JSON.stringify(contenu, null, 2)}\n`);
};

const lancer = (script, args) =>
  new Promise((resolve) => {
    const enfant = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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

// --- fixtures d'arbres de résultats ---------------------------------------
//
// Un arbre « tout vert » reproductible, puis des variantes par surcharge d'un
// seul fichier. Aucun conteneur, aucune image : ce sont des rapports.
// Les valeurs suivent la ratification du 05/12 : P1 1,05, P2 1,00, P3 besoin
// contre besoin sur les planchers d'étouffement, P4 1,00 au profil 30 × 500.

const memoireDefaut = ({
  anonEs = 3000 * MIB,
  anonSurchIndex = 2400 * MIB,
  anonSurchLoad = 2500 * MIB,
  anonSurchRestored = 1200 * MIB,
  oomKillSurch = 0,
  oomKillPhase = 'surch-load',
  ecart = 2,
  steal = 2,
  memDispo = 8 * 1024 * MIB,
  noms = { es: 'bench-es', surch: 'bench-surch', restaure: 'bench-surch-restored' },
  paliersEs = null,
  paliersSurch = null,
} = {}) => {
  const phase = (anon, extras = {}) => ({
    echantillons: 60,
    duree_s: 120,
    anon_max: anon,
    anon_p95: anon,
    anon_min: anon - MIB,
    peak_max: anon * 2,
    courant_max: anon * 2,
    fichier_max: anon,
    memory_max: [4831838208],
    swap_max: [],
    cpuset: ['0'],
    oom_kill_debut: 0,
    oom_kill_fin: 0,
    oom_kill_delta: 0,
    oom_delta: 0,
    psi_plein_max: 1.2,
    psi_some_max: 0.4,
    ecart_max_s: ecart,
    ecart_hors_limite: false,
    ...extras,
  });
  const paliersSqueeze = (paliers, anon) => {
    const entrees = {};
    for (const entree of paliers || []) {
      entrees[`squeeze-${entree.mib}`] = phase(anon, {
        oom_kill_fin: entree.oom_kill_delta ?? 0,
        oom_kill_delta: entree.oom_kill_delta ?? 0,
      });
    }
    return entrees;
  };
  const paliersMib = (paliers) =>
    paliers && paliers.length
      ? {
          paliers: paliers.map((entree) => ({ phase: `squeeze-${entree.mib}`, mib: entree.mib, oom_kill_delta: entree.oom_kill_delta ?? 0, anon_max: anonSurchLoad })),
          floor_mib: paliers.filter((entree) => (entree.oom_kill_delta ?? 0) === 0).map((entree) => entree.mib).sort((a, b) => a - b)[0] ?? null,
        }
      : { paliers: [], floor_mib: null };
  const phasesSurch = {
    'surch-index': phase(anonSurchIndex),
    'surch-load': phase(anonSurchLoad),
  };
  // Le delta d'oom_kill appartient à une phase : c'est lui qui décide si l'OOM
  // est de service (bloquant) ou d'ingestion (rapporté).
  phasesSurch[oomKillPhase] = phase(
    oomKillPhase === 'surch-index' ? anonSurchIndex : anonSurchLoad,
    { oom_kill_fin: oomKillSurch, oom_kill_delta: oomKillSurch },
  );
  const conteneur = (phases, total, paliers) => ({
    phases: { ...phases, ...paliersSqueeze(paliers, anonSurchLoad) },
    total,
    squeeze: paliersMib(paliers),
  });
  return {
    schema: 'bench.memoire.v1',
    generated_at: '2026-12-07T14:00:00.000Z',
    sources: ['/srv/bench/run/sampler-1.ndjson'],
    gap_max_s: 10,
    ecart_max_observe_s: ecart,
    lignes: 360,
    illisibles: 0,
    provenance: { anon: 'memory.stat.anon' },
    conteneurs: {
      [noms.es]: conteneur({ 'es-index': phase(anonEs - 100 * MIB), 'es-load': phase(anonEs) }, phase(anonEs), paliersEs),
      [noms.surch]: conteneur(
        phasesSurch,
        phase(anonSurchLoad, { oom_kill_fin: oomKillSurch, oom_kill_delta: oomKillSurch }),
        paliersSurch,
      ),
      [noms.restaure]: conteneur({ 'surch-restored-load': phase(anonSurchRestored) }, phase(anonSurchRestored), null),
    },
    hote: {
      'es-load': { echantillons: 60, duree_s: 120, steal_p95: steal, steal_max: steal + 1, mem_disponible_min: memDispo, swap_utilise_max: 0, ecart_max_s: ecart, ecart_hors_limite: false },
      'surch-load': { echantillons: 60, duree_s: 120, steal_p95: steal, steal_max: steal + 1, mem_disponible_min: memDispo, swap_utilise_max: 0, ecart_max_s: ecart, ecart_hors_limite: false },
    },
    avertissements: [],
  };
};

const charge = ({ p95 = 100, link = 30, erreursSurch = 0, erreursEs = 0, formes = { q: { es: 100, surch: 95, count: 200 }, agg: { es: 50, surch: 52, count: 150 } } } = {}) => {
  const formsEs = {};
  const formsSurch = {};
  for (const [nom, valeur] of Object.entries(formes)) {
    formsEs[nom] = { count: valeur.count, errors: 0, p50_ms: valeur.es * 0.8, p95_ms: valeur.es, p99_ms: valeur.es * 1.2, max_ms: valeur.es * 2 };
    formsSurch[nom] = { count: valeur.count, errors: 0, p50_ms: valeur.surch * 0.8, p95_ms: valeur.surch, p99_ms: valeur.surch * 1.2, max_ms: valeur.surch * 2 };
  }
  const cote = (p95Valeur, forms, rows, erreurs) => ({
    schema: 'surch.bench.deces_backend_load.v1',
    generated_at: '2026-12-07T12:00:00.000Z',
    concurrency: 4,
    link_concurrency: 2,
    rounds: 3,
    driver_patch: { schema: 'campaign-v1/load-driver-patch', measured_request_cache: false },
    search: { wall_ms: 60000, qps: 100, count: 2000, errors: erreurs, p50_ms: p95Valeur * 0.6, p95_ms: p95Valeur, p99_ms: p95Valeur * 1.4, max_ms: p95Valeur * 3, forms },
    link: { wall_ms: 60000, rows: 1800, rows_per_s: rows, count: 36, errors: erreurs, p50_ms: 120, p95_ms: 200, p99_ms: 260, max_ms: 300 },
  });
  return {
    es: cote(p95, formsEs, link, erreursEs),
    surch: cote(Math.round(p95 * 0.95 * 100) / 100, formsSurch, Math.round(link * 1.02 * 100) / 100, erreursSurch),
  };
};

const bulk = ({ docs = 28917511, itemErrors = 0, hardFailures = 0, docsPerS = 16000, ingestMode = 'sequential', concurrency = 30, docsPerRequest = 500, deleted = 0, retries = 0 } = {}) => ({
  schema: 'bench.bulk.v1',
  generated_at: '2026-12-07T11:00:00.000Z',
  index: 'deces',
  docs,
  item_errors: itemErrors,
  hard_failures: hardFailures,
  docs_perdus: 0,
  retries,
  docs_deleted: deleted,
  parity_valid: retries === 0 && deleted === 0,
  wall_s: 1800,
  docs_per_s: docsPerS,
  max_in_flight: concurrency,
  concurrency,
  docs_per_request: docsPerRequest,
  ingest_mode: ingestMode,
  count: { value: docs, expected: docs, match: true },
  count_first: { value: docs, expected: docs, match: true },
  request_ms: { count: 57835, p50: 12, p95: 40, max: 400 },
  ok: true,
});

// review-fix3 F3 : schéma des runners (`campaign-v1/squeeze`) — paliers `steps`
// avec statut, et cause d'arrêt `stopped_by`. Par défaut la descente est
// ENCADRÉE : tous les paliers de la grille jusqu'au plancher passent, le palier
// suivant échoue (ou la grille s'arrête au plancher : `grid_end`).
const GRILLE = [4608, 4096, 3584, 3072, 2560, 2048, 1536, 1024];
const squeeze = (engine, floorMib, { arret = null, dessous = 'fail', steps = null } = {}) => {
  const bas = GRILLE[GRILLE.length - 1];
  const tenus = GRILLE.filter((mib) => mib >= floorMib).map((mib, index) => ({
    cap_mib: mib,
    heap_mib: mib / 2,
    status: 'pass',
    errors: 0,
    oom_killed: false,
    ...(index === 0 ? { from: 'load-leg' } : {}),
  }));
  const suivant = GRILLE[GRILLE.indexOf(floorMib) + 1];
  const etapes =
    steps || (floorMib === bas || dessous === null ? tenus : [...tenus, { cap_mib: suivant, heap_mib: suivant / 2, status: dessous, errors: dessous === 'fail' ? 3 : null, oom_killed: dessous === 'fail' }]);
  return {
    schema: 'campaign-v1/squeeze',
    engine,
    ladder_mib: GRILLE.slice(1),
    steps: etapes,
    floor_mib: floorMib,
    stopped_by: arret ?? (floorMib === bas ? 'grid_end' : dessous),
  };
};

// Ancien schéma `bench.squeeze.v1` (paliers {mib, ok}) : lu, mais sans cause
// d'arrêt — jamais un plancher encadré.
const squeezeAncien = (engine, floorMib) => ({
  schema: 'bench.squeeze.v1',
  engine,
  paliers: [4608, 4096, 3584, 3072, 2560, 2048].map((mib) => ({ mib, oom_killed: false, errors: 0, ok: mib >= floorMib })),
  floor_mib: floorMib,
});

// review-fix3 F8 : relevé d'identité de l'image mesurée (run-a / run-b).
const ENV_REQUIS = ['SURCH_DATA_DIR', 'SURCH_DENSIFY_BUDGET_DOCS', 'SURCH_ELASTIC_PRODUCT_COMPAT', 'SURCH_FLUSH_BUDGET_BYTES',
  'SURCH_MERGE_FANIN', 'SURCH_MERGE_MAX_DOCS', 'SURCH_PORT', 'SURCH_POSTINGS_DISK', 'SURCH_SOURCE_COMPRESS'];
const imageSurch = ({ config = true, epingle = true, revision = true, propres = true, env = true, manifeste = undefined } = {}) => ({
  schema: 'campaign-v1/surch-image',
  tag: 'campaign-v1/surch:sha-4a578ce',
  image_id: 'sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad',
  repo_digests: [],
  revision_label: '4a578ce48d089e908959acb196cd06e659dc34cd',
  pinned: {
    ref: 'ghcr.io/rhanka/surch@sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad',
    digest: 'sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad',
    image_commit: '4a578ce48d089e908959acb196cd06e659dc34cd',
    archive_config_digest: 'sha256:e6d4355bb5002e98b39a59f5468fa92a555e8e860421e4f333089adb0df635ad',
  },
  identity: {
    id_matches_archive_config: config,
    id_or_repo_digest_matches_pin: epingle,
    ...(manifeste === undefined ? {} : { id_matches_archive_manifest: manifeste }),
    revision_matches_commit: revision,
  },
  toggles: {
    required: 'unset (defaults: fuzzy union on, ordered sort on)',
    stripped_from_runner_env: [],
    per_container: [{ container: 'fairab-surch', env_names: ['SURCH_PORT'], toggles_present: propres === false ? ['SURCH_ORDERED_SORT'] : [] }],
    all_containers_clean: propres,
  },
  ...(env === null
    ? {}
    : {
        env: {
          required: ENV_REQUIS,
          missing_per_container: env ? [] : [{ container: 'fairab-restore', missing: ['SURCH_FLUSH_BUDGET_BYTES'] }],
          all_containers_complete: env,
        },
      }),
});

const capture = (statuts = [200, 200, 400]) => ({ stack: 'surch', cases: statuts.map((status, index) => ({ id: `cas_${index}`, status })) });

/** Écrit une exécution complète. `surcharges` remplace un fichier, `retraits` en supprime un. */
function arbreExecution(dossier, { surcharges = {}, retraits = [] } = {}) {
  const memoires = memoireDefaut(surcharges.__memoire || {});
  const charges = charge(surcharges.__charge || {});
  const fichiers = {
    'memoire.json': memoires,
    'manifest-check.json': { ok: true, mismatch: 0, corpus_sha256: 'a'.repeat(64) },
    'surch-image.json': imageSurch(),
    'load-corpus-provenance.json': { schema: 'bench.load-corpus.v1', source: 'bundle', sha256: 'b'.repeat(64), sets: 50, seed: 42 },
    'cache-stats.json': {
      schema: 'bench.cache-stats.v1',
      legs: [
        { leg: 'surch-load', measured: true, request_cache_hits: 0 },
        { leg: 'es-load', measured: true, request_cache_hits: 0 },
        { leg: 'surch-load-cache-on', measured: false, request_cache_hits: 640 },
      ],
    },
    // fix3 : le compteur du tri ordonné a grandi pendant les jambes surch mesurées.
    'ordered-sort.json': {
      schema: 'campaign-v1/ordered-sort',
      metric: 'surch_field_sort_ordered_terms_total',
      legs: [
        { leg: 'surch-load', engine: 'surch', before: 0, after: 1200, delta: 1200, grew: true },
        { leg: 'surch-restored-load', engine: 'surch', before: 0, after: 1180, delta: 1180, grew: true },
      ],
      measured_legs: ['surch-load', 'surch-restored-load'],
      measured_legs_grew: true,
    },
    'counts.json': {
      schema: 'bench.counts.v1',
      checks: [
        { engine: 'es', when: 'avant', count: 28917511, expected: 28917511 },
        { engine: 'es', when: 'apres', count: 28917511, expected: 28917511 },
        { engine: 'surch', when: 'avant', count: 28917511, expected: 28917511 },
        { engine: 'surch', when: 'apres', count: 28917511, expected: 28917511 },
        { engine: 'surch-restored', when: 'restore', count: 28917511, expected: 28917511 },
      ],
    },
    'bulk-es.json': bulk({ docsPerS: 16000 }),
    'bulk-surch.json': bulk({ docsPerS: 17000 }),
    'load-es.json': charges.es,
    'load-surch.json': charges.surch,
    'load-surch-restored.json': charges.surch,
    'oracle-29M.json': { total_requests: 17, skipped_count: 0, divergence_count: 0, divergences: [] },
    'oracle-ties.json': { schema: 'campaign-v1/oracle-ties', ok: true, requetes: [], exaquo: 0 },
    'restore-timing.json': { schema: 'bench.restore.v1', index: 'deces_restored', count: 28917511, expected: 28917511, wall_s: 900, first_query_ms: 1200, total_s: 901 },
    'snapshot-timing.json': { bytes: 7 * 1024 * MIB, wall_s: 300 },
    'squeeze-es.json': squeeze('es', 4096),
    'squeeze-surch.json': squeeze('surch', 2048),
    'squeeze.json': { floor_mib: 3072, paliers: [{ mib: 3584, ok: true }, { mib: 3072, ok: true }] },
    'api-full/parite.json': { ok: true, failures: [] },
    'api-full/stabilite.json': { ok: true, failures: [] },
    'api-full/resume.json': { ok: true, journaux: { ok: true, collecte: [] } },
    'api-full/es-1/capture.json': capture(),
    'api-restored/compare.json': { ok: true, failures: [] },
    'api-restored/capture.json': capture(),
  };
  Object.assign(fichiers, surcharges);
  for (const [nom, contenu] of Object.entries(fichiers)) {
    if (nom.startsWith('__')) continue;
    if (retraits.includes(nom)) continue;
    ecrire(dossier, nom, contenu);
  }
  return dossier;
}

async function verdictSur(dossier, vms = ['a', 'b'], options = {}) {
  for (const vm of vms) arbreExecution(join(dossier, vm), options);
  const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
  const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
  const decision = readFileSync(join(dossier, 'sortie', 'decision.md'), 'utf8');
  return { run, verdict, decision };
}

const porte = (verdict, vm, id) => verdict.executions.find((execution) => execution.nom === vm).gates[id];
const controle = (verdict, vm, id, nom) => porte(verdict, vm, id).controles.find((entree) => entree.nom === nom) || {};

// --- memoire.mjs ------------------------------------------------------------

const ligneConteneur = (phase, { anon = 100, oomKill = 0, ts = '2026-12-07T10:00:00.000Z', imbrique = true, conteneur = 'bench-surch' } = {}) =>
  imbrique
    ? JSON.stringify({
        ts,
        container: conteneur,
        phase,
        memory: { current: anon * 2, peak: anon * 3, max: 4831838208, stat: { anon, file: 7 }, events: { oom: 0, oom_kill: oomKill }, pressure: { full: { avg10: 1.5 }, some: { avg10: 0.5 } }, swap: { max: 0 } },
        cpuset: { cpus: { effective: '1' } },
      })
    : JSON.stringify({ ts, container: conteneur, phase, anon, current: anon * 2, oom_kill: oomKill, maximum: 4831838208, cpuset: '1' });

const ligneHote = (phase, { ts = '2026-12-07T10:00:02.000Z', steal = 3, dispo = 9 * 1024 * MIB } = {}) =>
  JSON.stringify({ ts, phase, steal, MemAvailable: dispo, swap_used: 0 });

test('memoire.mjs agrège anon max, p95, delta d’oom_kill et écarts d’échantillonnage', () => {
  const dossier = dossierTemporaire('memoire-');
  try {
    const fichier = join(dossier, 'sampler.ndjson');
    writeFileSync(
      fichier,
      [
        ligneConteneur('surch-load', { anon: 100, ts: '2026-12-07T10:00:00.000Z' }),
        ligneHote('surch-load', { ts: '2026-12-07T10:00:02.000Z' }),
        ligneConteneur('surch-load', { anon: 300, ts: '2026-12-07T10:00:04.000Z' }),
        ligneHote('surch-load', { ts: '2026-12-07T10:00:06.000Z', steal: 5 }),
        ligneConteneur('surch-load', { anon: 200, oomKill: 1, ts: '2026-12-07T10:00:06.000Z' }),
      ].join('\n'),
    );
    const rapport = agreger([fichier], { gapMaxS: 10 });
    const phase = rapport.conteneurs['bench-surch'].phases['surch-load'];
    assert.equal(phase.echantillons, 3);
    assert.equal(phase.anon_max, 300);
    assert.equal(phase.anon_p95, 300);
    assert.equal(phase.oom_kill_delta, 1);
    // Pas de 0, 4 puis 6 s : l'écart maximal observé est 4 s, pas la cadence nominale de 2 s.
    assert.equal(phase.ecart_max_s, 4);
    assert.deepEqual(phase.cpuset, ['1']);
    assert.deepEqual(phase.memory_max, [4831838208]);
    assert.deepEqual(phase.swap_max, [0]);
    assert.equal(phase.psi_plein_max, 1.5);
    assert.equal(rapport.conteneurs['bench-surch'].total.oom_kill_delta, 1);
    assert.equal(rapport.hote['surch-load'].steal_p95, 5);
    assert.equal(rapport.hote['surch-load'].mem_disponible_min, 9 * 1024 * MIB);
    assert.equal(rapport.ecart_max_observe_s, 4);
    // Provenance retenue, pas devinée.
    assert.equal(rapport.provenance.anon, 'memory.stat.anon');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('memoire.mjs lit aussi les champs à plat du sampler', () => {
  const dossier = dossierTemporaire('memoire-a-plat-');
  try {
    const fichier = join(dossier, 'sampler.ndjson');
    writeFileSync(
      fichier,
      [ligneConteneur('es-load', { anon: 42, imbrique: false, ts: '2026-12-07T10:00:00.000Z' }), ligneHote('es-load')].join('\n'),
    );
    const rapport = agreger([fichier], { gapMaxS: 10 });
    const phase = rapport.conteneurs['bench-surch'].phases['es-load'];
    assert.equal(phase.anon_max, 42);
    assert.equal(rapport.provenance.anon, 'anon');
    assert.equal(estLigneHote({ ts: 'x', phase: 'p', steal: 1 }), true);
    assert.equal(estLigneHote({ ts: 'x', container: 'bench-es', memory: {} }), false);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('memoire.mjs refuse de conclure quand aucun anon n’est lisible', async () => {
  const dossier = dossierTemporaire('memoire-sans-anon-');
  try {
    const fichier = join(dossier, 'sampler.ndjson');
    writeFileSync(
      fichier,
      [
        JSON.stringify({ ts: '2026-12-07T10:00:00.000Z', container: 'bench-surch', phase: 'surch-load', memory: { current: 10 } }),
        ligneHote('surch-load'),
      ].join('\n'),
    );
    const run = await lancer(join(ICI, 'memoire.mjs'), ['--sampler', fichier, '--out', join(dossier, 'memoire.json')]);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.match(run.stderr, /aucun anon lisible/);
    const rapport = JSON.parse(readFileSync(join(dossier, 'memoire.json'), 'utf8'));
    assert.equal(rapport.conteneurs['bench-surch'].total.anon_max, null);
    assert.ok(rapport.avertissements.some((texte) => /P3/.test(texte)));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('memoire.mjs expose les paliers d’étouffement par conteneur (P3 besoin contre besoin)', () => {
  const dossier = dossierTemporaire('memoire-paliers-');
  try {
    const fichier = join(dossier, 'sampler.ndjson');
    writeFileSync(
      fichier,
      [
        ligneConteneur('squeeze-es-3584', { anon: 900, conteneur: 'bench-es', ts: '2026-12-07T10:00:00.000Z' }),
        // Un delta d'oom_kill se lit entre deux échantillons de la même phase.
        ligneConteneur('squeeze-es-3072', { anon: 700, conteneur: 'bench-es', ts: '2026-12-07T10:00:02.000Z' }),
        ligneConteneur('squeeze-es-3072', { anon: 700, conteneur: 'bench-es', oomKill: 1, ts: '2026-12-07T10:00:04.000Z' }),
        ligneConteneur('squeeze-surch-3072', { anon: 600, conteneur: 'bench-surch', ts: '2026-12-07T10:00:06.000Z' }),
      ].join('\n'),
    );
    const rapport = agreger([fichier], { gapMaxS: 10 });
    const paliers = rapport.conteneurs['bench-es'].squeeze;
    assert.deepEqual(
      paliers.paliers.map((entree) => [entree.mib, entree.oom_kill_delta]),
      [
        [3584, 0],
        [3072, 1],
      ],
    );
    // Le plancher est le plus petit palier SANS oom_kill : 3584, pas 3072.
    assert.equal(paliers.floor_mib, 3584);
    assert.equal(rapport.conteneurs['bench-surch'].squeeze.floor_mib, 3072);
    assert.deepEqual(rapport.conteneurs['bench-surch'].squeeze.paliers.map((entree) => entree.mib), [3072]);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- verdict.mjs : décision ------------------------------------------------

test('tous les arbres verts : GO, exit 0, decision.md complet', async () => {
  const dossier = dossierTemporaire('verdict-go-');
  try {
    const { run, verdict, decision } = await verdictSur(dossier);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(verdict.reponse, 'GO');
    assert.deepEqual(verdict.vms_valides, ['a', 'b']);
    assert.deepEqual(verdict.vms_invalides, []);
    for (const id of ['C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4']) {
      assert.equal(verdict.globalStatut[id], 'PASS', `porte ${id} : ${JSON.stringify(verdict.executions.find((e) => e.nom === 'b').gates[id])}`);
    }
    assert.equal(verdict.globalStatut.G0, 'PASS');
    // Besoin contre besoin : plancher surch 2048 / plancher ES 4096.
    assert.equal(verdict.memoire.plancher_es_mib, 4096);
    assert.equal(verdict.memoire.plancher_surch_mib, 2048);
    assert.equal(verdict.memoire.r_mem, 0.5);
    // §9 : chaque porte a une valeur ou OPEN, dans les trois colonnes.
    for (const id of ['C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4']) {
      assert.match(decision, new RegExp(`\\| ${id} \\| (PASS|FAIL|OPEN|—|absent) \\| (PASS|FAIL|OPEN|—|absent) \\| (PASS|FAIL|OPEN|—|absent) \\|`), `ligne ${id} de decision.md`);
    }
    assert.match(decision, /\*\*Answer: GO\*\*/);
    assert.match(decision, /Memory \(need against need\): ES floor 4096 MiB \| surch floor 2048 MiB \| R_mem 0.5/);
    // VM A ne rejoue pas le catalogue HTTP : C2 y vaut « — », jamais PASS.
    assert.equal(verdict.executions.find((execution) => execution.nom === 'a').gates.C2.statut, 'SANS_OBJET');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P1 à 1,03 × ES passe, à 1,07 × ES échoue (seuil owner 1,05)', async () => {
  const dossier = dossierTemporaire('verdict-p1-');
  try {
    const ok = await verdictSur(join(dossier, 'ok'), ['a'], { surcharges: { __charge: { p95: 100, formes: { q: { es: 100, surch: 103, count: 200 } } } } });
    assert.equal(ok.verdict.globalStatut.P1, 'PASS', JSON.stringify(ok.verdict.raisons));
    rmSync(join(dossier, 'ok'), { recursive: true, force: true });
    const ko = await verdictSur(join(dossier, 'ko'), ['a'], { surcharges: { __charge: { p95: 100, formes: { q: { es: 100, surch: 107, count: 200 } } } } });
    assert.equal(ko.verdict.globalStatut.P1, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P2 à 0,97 × ES échoue et à 1,02 × ES passe (seuil owner 1,00)', async () => {
  const dossier = dossierTemporaire('verdict-p2-');
  try {
    // `charge()` applique 1,02 en interne : on force le ratio par un rapport surchargé.
    const reference = charge({ link: 100, p95: 100 });
    const lent = charge({ link: 100, p95: 100 });
    lent.surch.link.rows_per_s = 97;
    const echec = await verdictSur(join(dossier, 'lent'), ['a'], { surcharges: { 'load-es.json': reference.es, 'load-surch.json': lent.surch } });
    assert.equal(echec.verdict.globalStatut.P2, 'FAIL', JSON.stringify(echec.verdict.raisons));
    rmSync(join(dossier, 'lent'), { recursive: true, force: true });
    const rapide = charge({ link: 100, p95: 100 });
    const passe = await verdictSur(join(dossier, 'rapide'), ['a'], { surcharges: { 'load-es.json': rapide.es, 'load-surch.json': rapide.surch } });
    assert.equal(passe.verdict.globalStatut.P2, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P4 passe à 17 000 docs/s contre 16 000, échoue à 15 000', async () => {
  // review-fix3 F1 (4) : P4 se mesure sur VM B (profil 30 × 500) ; sur A il est SANS_OBJET.
  const dossier = dossierTemporaire('verdict-p4-');
  try {
    const ok = await verdictSur(join(dossier, 'ok'), ['b'], {});
    assert.equal(ok.verdict.globalStatut.P4, 'PASS');
    rmSync(join(dossier, 'ok'), { recursive: true, force: true });
    const ko = await verdictSur(join(dossier, 'ko'), ['b'], { surcharges: { 'bulk-surch.json': bulk({ docsPerS: 15000 }) } });
    assert.equal(ko.verdict.globalStatut.P4, 'FAIL');
    assert.match(ko.verdict.raisons.join(' '), /P4|indexation/i);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P4 refuse une ingestion parallèle et le lot réduit : aucune mitigation ne vaut preuve', async () => {
  const dossier = dossierTemporaire('verdict-p4-mode-');
  try {
    const parallele = await verdictSur(join(dossier, 'par'), ['b'], {
      surcharges: { 'bulk-es.json': bulk({ ingestMode: 'parallel', docsPerS: 8000 }), 'bulk-surch.json': bulk({ ingestMode: 'parallel', docsPerS: 17000 }) },
    });
    assert.equal(parallele.verdict.globalStatut.P4, 'FAIL', JSON.stringify(parallele.verdict.raisons));
    assert.match(JSON.stringify(porte(parallele.verdict, 'b', 'P4')), /sequential|séquentiel/i);
    rmSync(join(dossier, 'par'), { recursive: true, force: true });
    const petit = await verdictSur(join(dossier, 'petit'), ['b'], {
      surcharges: { 'bulk-es.json': bulk({ concurrency: 1, docsPerRequest: 5000, docsPerS: 14000 }) },
    });
    assert.equal(petit.verdict.globalStatut.P4, 'FAIL');
    rmSync(join(dossier, 'petit'), { recursive: true, force: true });
    // Une ingestion qui a perdu des documents (ou rejoué un lot) n'est pas une
    // mesure de débit comparable : la parité d'ingestion est une condition de P4.
    const dissymetrique = await verdictSur(join(dossier, 'dis'), ['b'], {
      surcharges: { 'bulk-surch.json': bulk({ docsPerS: 17000, deleted: 2 }) },
    });
    assert.equal(dissymetrique.verdict.globalStatut.P4, 'FAIL', JSON.stringify(dissymetrique.verdict.raisons));
    assert.equal(controle(dissymetrique.verdict, 'b', 'P4', 'parite_surch').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('besoin contre besoin : planchers 3584 / 2048 = 0,57 → NO-GO cible mémoire', async () => {
  const dossier = dossierTemporaire('verdict-memoire-');
  try {
    for (const vm of ['a', 'b']) {
      arbreExecution(join(dossier, vm), { surcharges: { 'squeeze-es.json': squeeze('es', 3584), 'squeeze-surch.json': squeeze('surch', 2048) } });
    }
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    const decision = readFileSync(join(dossier, 'sortie', 'decision.md'), 'utf8');
    assert.equal(verdict.reponse, 'NO-GO (memory target only)');
    assert.equal(verdict.memoire.r_mem, 0.571);
    assert.deepEqual(
      verdict.echecs.map((echec) => echec.porte),
      ['P3', 'P3'],
    );
    assert.match(decision, /\*\*Answer: NO-GO \(memory target only\)\*\*/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P3 sans étouffement du côté ES reste OPEN : un plancher non démontré n’est pas un plancher', async () => {
  const dossier = dossierTemporaire('verdict-p3-es-');
  try {
    const { run, verdict } = await verdictSur(dossier, ['a', 'b'], { retraits: ['squeeze-es.json'] });
    assert.equal(verdict.globalStatut.P3, 'OPEN');
    // Preuve manquante sur une porte décisive : jamais GO sur un demi-dossier.
    assert.equal(verdict.reponse, 'INCONCLUSIVE');
    assert.equal(run.status, 3);
    assert.ok(verdict.ouvertes.some((ouverte) => ouverte.porte === 'P3' && ouverte.vm === 'a'));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un OOM de service surch : NO-GO, exit 1', async () => {
  const dossier = dossierTemporaire('verdict-oom-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm), { surcharges: { __memoire: { oomKillSurch: 1, oomKillPhase: 'surch-load' } } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'NO-GO');
    assert.equal(verdict.globalStatut.C1, 'FAIL');
    assert.equal(controle(verdict, 'b', 'C1', 'oom_kill').valeur, 1);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un OOM d’ingestion sous le cap de service est rapporté, pas bloquant', async () => {
  const dossier = dossierTemporaire('verdict-oom-ingest-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm), { surcharges: { __memoire: { oomKillSurch: 1, oomKillPhase: 'surch-index' } } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'GO', JSON.stringify(verdict.raisons));
    assert.equal(verdict.globalStatut.C1, 'PASS');
    const rapport = controle(verdict, 'b', 'C1', 'oom_kill_ingestion');
    assert.equal(rapport.statut, 'RAPPORTE');
    assert.equal(rapport.valeur, 1);
    assert.equal(run.status, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('une erreur vue des deux moteurs n’est pas imputée à surch', async () => {
  const dossier = dossierTemporaire('verdict-erreurs-');
  try {
    const partage = await verdictSur(join(dossier, 'partage'), ['a'], {
      surcharges: { 'load-surch.json': charge({ erreursSurch: 4 }).surch, 'load-es.json': charge({ erreursEs: 6 }).es, 'load-surch-restored.json': charge({ erreursSurch: 4 }).surch },
    });
    assert.equal(partage.verdict.globalStatut.C3, 'PASS', JSON.stringify(partage.verdict.raisons));
    rmSync(join(dossier, 'partage'), { recursive: true, force: true });
    const seul = await verdictSur(join(dossier, 'seul'), ['a'], {
      surcharges: { 'load-surch.json': charge({ erreursSurch: 4 }).surch, 'load-surch-restored.json': charge({ erreursSurch: 4 }).surch },
    });
    assert.equal(seul.verdict.globalStatut.C3, 'FAIL');
    const impute = controle(seul.verdict, 'a', 'C3', 'recherche_load-surch.json');
    assert.equal(impute.valeur, 4);
    assert.equal(impute.brut_es, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('la restauration manquante laisse C4 ouverte : INCONCLUSIVE, exit 3', async () => {
  const dossier = dossierTemporaire('verdict-restore-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm), { retraits: ['restore-timing.json', 'load-surch-restored.json', 'api-restored/compare.json'] });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    assert.equal(run.status, 3, run.stderr || run.stdout);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'INCONCLUSIVE');
    assert.equal(verdict.globalStatut.C4, 'OPEN');
    assert.ok(verdict.ouvertes.some((ouverte) => ouverte.porte === 'C4'));
    // P3 mesure les planchers d'étouffement : la phase restaurée n'y entre pas.
    // C'est C4 qui prouve la restauration, pas P3.
    assert.equal(verdict.globalStatut.P3, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un délai de restauration au schéma de run-a.sh sans compte attendu laisse C4 open, pas PASS', async () => {
  const dossier = dossierTemporaire('verdict-restore-legacy-');
  try {
    const legacy = { restore_ms: 900000, restore_to_first_query_ms: 1200, restored_count: 28917511, memory_peak_bytes: 1, restored_data_dir_bytes: 2 };
    const { verdict } = await verdictSur(dossier, ['a'], { surcharges: { 'restore-timing.json': legacy } });
    // `restored_count` est lu, mais `expected` manque : le compte ne peut pas
    // être déclaré exact (l'ancien code comparait undefined === undefined).
    const count = controle(verdict, 'a', 'C4', 'count_restaure');
    assert.notEqual(count.statut, 'PASS');
    assert.equal(count.valeur, 28917511);
    // Le délai reste mesurable : restauration + première requête.
    assert.equal(controle(verdict, 'a', 'C4', 'delai').valeur, 901.2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('les conteneurs fairab-* de la VM A alimentent C1 et P3', async () => {
  const dossier = dossierTemporaire('verdict-fairab-');
  try {
    const memoires = memoireDefaut({ noms: { es: 'fairab-es', surch: 'fairab-surch', restaure: 'fairab-restore' }, oomKillSurch: 0 });
    const { verdict } = await verdictSur(dossier, ['a'], { surcharges: { 'memoire.json': memoires } });
    assert.equal(controle(verdict, 'a', 'C1', 'oom_kill').statut, 'PASS');
    assert.equal(verdict.globalStatut.P3, 'PASS');
    assert.ok(!verdict.ouvertes.some((ouverte) => ouverte.porte === 'C1'), 'C1 ne doit pas rester OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('une VM attendue mais absente laisse ses portes ouvertes : jamais GO', async () => {
  const dossier = dossierTemporaire('verdict-absent-');
  try {
    arbreExecution(join(dossier, 'b'));
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    assert.equal(run.status, 3, run.stderr || run.stdout);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'INCONCLUSIVE');
    assert.ok(verdict.ouvertes.some((ouverte) => ouverte.porte === 'arbre' && ouverte.vm === 'a'));
    assert.deepEqual(verdict.vms_valides, ['b']);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un steal hôte au-delà de 10 % invalide l’exécution (G0) : jamais GO sur la seule autre VM', async () => {
  // review-fix3 F1 (3) : attente CHANGÉE. Avant : GO sur B seule, A écartée en
  // silence. L'exclusion du plan (l. 62) est une décision owner non prise :
  // INCONCLUSIVE, avec la VM et son G0 nommés.
  const dossier = dossierTemporaire('verdict-steal-');
  try {
    arbreExecution(join(dossier, 'a'), { surcharges: { __memoire: { steal: 18 } } });
    arbreExecution(join(dossier, 'b'));
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.deepEqual(verdict.vms_invalides, ['a']);
    assert.deepEqual(verdict.vms_valides, ['b']);
    assert.equal(verdict.reponse, 'INCONCLUSIVE', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 3, run.stderr || run.stdout);
    assert.match(verdict.raisons.join(' '), /G0 non PASS sur VM configurée : a \(G0 FAIL\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F1 sonde a-g0-open : A sans memoire.json ni counts.json, B vert → INCONCLUSIVE, jamais GO', async () => {
  const dossier = dossierTemporaire('verdict-a-g0-open-');
  try {
    arbreExecution(join(dossier, 'a'), { retraits: ['memoire.json', 'counts.json'] });
    arbreExecution(join(dossier, 'b'));
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(porte(verdict, 'a', 'G0').statut, 'OPEN');
    assert.equal(verdict.reponse, 'INCONCLUSIVE', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 3);
    assert.match(verdict.raisons.join(' '), /a \(G0 OPEN\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F1 : G0 invalide sur A n’empêche pas un NO-GO prouvé par une porte C sur B valide', async () => {
  const dossier = dossierTemporaire('verdict-a-g0-nogo-');
  try {
    arbreExecution(join(dossier, 'a'), { retraits: ['memoire.json'] });
    arbreExecution(join(dossier, 'b'), { surcharges: { __memoire: { oomKillSurch: 1, oomKillPhase: 'surch-load' } } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'NO-GO', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 1);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F1 (4) : sur A, P4 et la parité restaurée sont SANS_OBJET ; P4 décidé sur B', async () => {
  const dossier = dossierTemporaire('verdict-a-p4-');
  try {
    // A au format réel de VM A : pas de bulk-*.json ni d'api-restored, débits
    // série de fair-ab ; B complet.
    const fairAb = (dps) => ({ engine: 'x', count: 28917511, expected: 28917511, indexed: 28917511, item_errors: 0, index_doc_s: dps, disk_mib: '7000' });
    const retraitsA = ['bulk-es.json', 'bulk-surch.json', 'api-restored/compare.json', 'api-restored/capture.json'];
    const surchargesA = { 'fair-ab/es.json': fairAb(14728), 'fair-ab/surch.json': fairAb(13084) };
    arbreExecution(join(dossier, 'go', 'a'), { retraits: retraitsA, surcharges: surchargesA });
    arbreExecution(join(dossier, 'go', 'b'));
    const go = await lancer(join(ICI, 'verdict.mjs'), ['--results', join(dossier, 'go'), '--out', join(dossier, 'go', 'sortie')]);
    const verdictGo = JSON.parse(readFileSync(join(dossier, 'go', 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdictGo.reponse, 'GO', JSON.stringify(verdictGo.raisons));
    assert.equal(go.status, 0);
    assert.equal(porte(verdictGo, 'a', 'P4').statut, 'SANS_OBJET');
    assert.deepEqual(controle(verdictGo, 'a', 'P4', 'profil_production').valeur, { index_doc_s_es: 14728, index_doc_s_surch: 13084 });
    assert.equal(controle(verdictGo, 'a', 'C4', 'parite_restaure').statut, 'SANS_OBJET');
    assert.equal(porte(verdictGo, 'a', 'C4').statut, 'PASS');
    assert.equal(verdictGo.globalStatut.P4, 'PASS');

    arbreExecution(join(dossier, 'ko', 'a'), { retraits: retraitsA, surcharges: surchargesA });
    arbreExecution(join(dossier, 'ko', 'b'), { surcharges: { 'bulk-surch.json': bulk({ docsPerS: 15000 }) } });
    const ko = await lancer(join(ICI, 'verdict.mjs'), ['--results', join(dossier, 'ko'), '--out', join(dossier, 'ko', 'sortie')]);
    const verdictKo = JSON.parse(readFileSync(join(dossier, 'ko', 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdictKo.reponse, 'NO-GO', JSON.stringify(verdictKo.raisons));
    assert.equal(ko.status, 1);
    assert.match(verdictKo.raisons.join(' '), /P4 \(indexing throughput\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F1 : counts.json au format de run-a (leg, index) — attendu absent → OPEN, écart → FAIL', async () => {
  const dossier = dossierTemporaire('verdict-counts-');
  try {
    const releve = (count, expected) => ({
      schema: 'campaign-v1/counts',
      checks: [
        { engine: 'es', index: 'deces_bench', leg: 'es-index', count: 10000, expected: 10000 },
        { engine: 'surch', index: 'deces_bench', leg: 'surch-load', count, expected },
      ],
    });
    const vert = await verdictSur(join(dossier, 'vert'), ['a'], { surcharges: { 'counts.json': releve(10000, 10000) } });
    assert.equal(controle(vert.verdict, 'a', 'G0', 'counts').statut, 'PASS');
    const sansAttendu = await verdictSur(join(dossier, 'sans'), ['a'], { surcharges: { 'counts.json': releve(10000, null) } });
    const ouvert = controle(sansAttendu.verdict, 'a', 'G0', 'counts');
    assert.equal(ouvert.statut, 'OPEN', JSON.stringify(ouvert));
    const sansCompte = await verdictSur(join(dossier, 'nul'), ['a'], { surcharges: { 'counts.json': releve(null, 10000) } });
    assert.equal(controle(sansCompte.verdict, 'a', 'G0', 'counts').statut, 'OPEN');
    const ecart = await verdictSur(join(dossier, 'ecart'), ['a'], { surcharges: { 'counts.json': releve(9998, 10000) } });
    assert.equal(controle(ecart.verdict, 'a', 'G0', 'counts').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F1 : manifest-check.json = sortie de manifest-verify (mismatches) ; l’ancien relevé d’identité est OPEN', async () => {
  const dossier = dossierTemporaire('verdict-manifeste-');
  try {
    const verif = (mismatches) => ({ root: '/srv/bench/in', checked: 120, bytes: 1, mismatches, details: mismatches ? [{ path: 'scripts/run-a.sh', reason: 'sha256' }] : [] });
    const zero = await verdictSur(join(dossier, 'zero'), ['a'], { surcharges: { 'manifest-check.json': verif(0) } });
    assert.equal(controle(zero.verdict, 'a', 'G0', 'digests_corpus').statut, 'PASS');
    const deux = await verdictSur(join(dossier, 'deux'), ['a'], { surcharges: { 'manifest-check.json': verif(2) } });
    const echec = controle(deux.verdict, 'a', 'G0', 'digests_corpus');
    assert.equal(echec.statut, 'FAIL');
    assert.equal(echec.valeur, 2);
    const identite = { schema: 'campaign-v1/manifest-check', role: 'a', at: '2026-12-07T10:00:00Z', docker: 'overlay2', allow_unpinned: false, images: [] };
    const ancien = await verdictSur(join(dossier, 'ancien'), ['a'], { surcharges: { 'manifest-check.json': identite } });
    const ouvert = controle(ancien.verdict, 'a', 'G0', 'digests_corpus');
    assert.equal(ouvert.statut, 'OPEN', JSON.stringify(ouvert));
    assert.match(ouvert.raison, /identity record, not a manifest-verify result/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F2 : un OOM sur un palier d’étouffement (oom.jsonl, sampler, dmesg) est rapporté, C1 PASS, GO', async () => {
  const dossier = dossierTemporaire('verdict-f2-');
  try {
    // oom.jsonl
    const inspect = await verdictSur(join(dossier, 'inspect'), ['a', 'b'], {
      surcharges: { 'oom.jsonl': `${JSON.stringify({ phase: 'surch-squeeze-1536', container: 'fairab-surch', oom_killed: true, exit_code: 137 })}\n` },
    });
    assert.equal(inspect.verdict.globalStatut.C1, 'PASS', JSON.stringify(inspect.verdict.raisons));
    assert.equal(controle(inspect.verdict, 'b', 'C1', 'oom_kill_inspect').statut, 'RAPPORTE');
    assert.equal(inspect.verdict.reponse, 'GO', JSON.stringify(inspect.verdict.raisons));
    assert.equal(inspect.run.status, 0);
    // sampler : delta d'oom_kill sur la phase squeeze-1536 du conteneur surch
    const sampler = await verdictSur(join(dossier, 'sampler'), ['a', 'b'], { surcharges: { __memoire: { oomKillSurch: 1, oomKillPhase: 'squeeze-1536' } } });
    assert.equal(controle(sampler.verdict, 'b', 'C1', 'oom_kill').statut, 'PASS', JSON.stringify(porte(sampler.verdict, 'b', 'C1')));
    assert.equal(controle(sampler.verdict, 'b', 'C1', 'oom_kill').valeur, 0);
    assert.equal(controle(sampler.verdict, 'b', 'C1', 'oom_kill_etouffement').statut, 'RAPPORTE');
    assert.equal(sampler.verdict.reponse, 'GO', JSON.stringify(sampler.verdict.raisons));
    // dmesg horodaté (`dmesg --time-format=iso`) dans une fenêtre d'étouffement
    const phases = [
      { t: '2026-12-07T18:00:00Z', phase: 'surch-load' },
      { t: '2026-12-07T18:30:00Z', phase: 'surch-squeeze-1536' },
      { t: '2026-12-07T18:45:00Z', phase: 'surch-restore' },
    ]
      .map((ligne) => JSON.stringify(ligne))
      .join('\n');
    const dmesgDansEtouffement = '2026-12-07T18:40:01,123456+00:00 Memory cgroup out of memory: Killed process 4242 (surch-api) fairab-surch\n';
    const dm = await verdictSur(join(dossier, 'dmesg'), ['a', 'b'], { surcharges: { 'phases.ndjson': `${phases}\n`, 'dmesg-oom.txt': dmesgDansEtouffement } });
    const ligneDm = controle(dm.verdict, 'b', 'C1', 'oom_dmesg');
    assert.equal(ligneDm.statut, 'RAPPORTE', JSON.stringify(ligneDm));
    assert.equal(ligneDm.rapportees[0].phase, 'surch-squeeze-1536');
    assert.equal(dm.verdict.globalStatut.C1, 'PASS');
    // même kill, horodaté pendant la charge de service : FAIL
    const dmesgService = '2026-12-07T18:10:00,000000+00:00 Memory cgroup out of memory: Killed process 4242 (surch-api) fairab-surch\n';
    const dmS = await verdictSur(join(dossier, 'dmesg-service'), ['a', 'b'], { surcharges: { 'phases.ndjson': `${phases}\n`, 'dmesg-oom.txt': dmesgService } });
    assert.equal(controle(dmS.verdict, 'b', 'C1', 'oom_dmesg').statut, 'FAIL');
    assert.equal(dmS.verdict.reponse, 'NO-GO');
    // un OOM de service (surch-load) reste un NO-GO
    const service = await verdictSur(join(dossier, 'service'), ['a', 'b'], {
      surcharges: { 'oom.jsonl': `${JSON.stringify({ phase: 'surch-load', container: 'fairab-surch', oom_killed: true })}\n` },
    });
    assert.equal(service.verdict.reponse, 'NO-GO');
    assert.equal(controle(service.verdict, 'b', 'C1', 'oom_kill_inspect').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F3 : un plancher non encadré (hold, invalid, ancien schéma) n’est qu’un majorant → P3 OPEN', async () => {
  const dossier = dossierTemporaire('verdict-f3-');
  try {
    // Échelle ES coupée par la fenêtre de hold : 4096 tenu, rien en dessous.
    const hold = await verdictSur(join(dossier, 'hold'), ['a', 'b'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 4096, { arret: 'hold', dessous: null }) },
    });
    const plancherEs = controle(hold.verdict, 'a', 'P3', 'plancher_es');
    assert.equal(plancherEs.statut, 'OPEN', JSON.stringify(plancherEs));
    assert.match(plancherEs.raison, /upper bound only \(stopped_by=hold\)/);
    assert.equal(plancherEs.majorant_mib, 4096);
    assert.equal(hold.verdict.globalStatut.P3, 'OPEN');
    assert.notEqual(hold.verdict.reponse, 'GO');
    // Plancher 2048 encadré par 1536 « slow », arrêt sur slow : PASS.
    const lent = await verdictSur(join(dossier, 'lent'), ['a'], {
      surcharges: { 'squeeze-surch.json': squeeze('surch', 2048, { dessous: 'slow' }) },
    });
    const plancherLent = controle(lent.verdict, 'a', 'P3', 'plancher_surch');
    assert.equal(plancherLent.statut, 'PASS', JSON.stringify(plancherLent));
    assert.equal(plancherLent.stopped_by, 'slow');
    // Voisin inférieur « invalid » (compte faux après redémarrage, F6) : OPEN.
    const invalide = await verdictSur(join(dossier, 'invalide'), ['a'], {
      surcharges: { 'squeeze-surch.json': squeeze('surch', 2048, { dessous: 'invalid' }) },
    });
    assert.equal(controle(invalide.verdict, 'a', 'P3', 'plancher_surch').statut, 'OPEN');
    // Arrêt déclaré « fail » mais palier inférieur absent : majorant seulement.
    const trou = await verdictSur(join(dossier, 'trou'), ['a'], {
      surcharges: { 'squeeze-surch.json': squeeze('surch', 2048, { arret: 'fail', dessous: null }) },
    });
    assert.match(controle(trou.verdict, 'a', 'P3', 'plancher_surch').raison, /palier 1536 MiB non testé/);
    // Ancien schéma bench.squeeze.v1 (aucune cause d'arrêt) : OPEN.
    const ancien = await verdictSur(join(dossier, 'ancien'), ['a'], { surcharges: { 'squeeze-es.json': squeezeAncien('es', 4096) } });
    assert.equal(controle(ancien.verdict, 'a', 'P3', 'plancher_es').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('G0 caps : les paliers d’étouffement n’entrent pas dans le cap de service ; un mauvais cap de service échoue', async () => {
  const dossier = dossierTemporaire('verdict-caps-');
  try {
    const avecPaliers = () => {
      const memoire = memoireDefaut({
        paliersEs: [{ mib: 4096 }, { mib: 3584 }],
        paliersSurch: [{ mib: 4096 }, { mib: 2048 }],
      });
      // Phases nommées comme sur les runners (A : `<moteur>-squeeze-<cap>`).
      for (const [nom, moteur] of [['bench-es', 'es'], ['bench-surch', 'surch']]) {
        const conteneur = memoire.conteneurs[nom];
        for (const phase of Object.keys(conteneur.phases)) {
          if (!phase.startsWith('squeeze-')) continue;
          const cap = Number(phase.split('-')[1]);
          conteneur.phases[`${moteur}-squeeze-${cap}`] = { ...conteneur.phases[phase], memory_max: [cap * MIB] };
          delete conteneur.phases[phase];
        }
        conteneur.total.memory_max = [4831838208, 4096 * MIB, ...(moteur === 'es' ? [3584 * MIB] : [2048 * MIB])];
      }
      return memoire;
    };
    const vert = await verdictSur(join(dossier, 'vert'), ['a'], { surcharges: { 'memoire.json': avecPaliers() } });
    for (const cle of ['es', 'surch']) {
      const cap = controle(vert.verdict, 'a', 'G0', `caps_${cle}_memory`);
      assert.equal(cap.statut, 'PASS', JSON.stringify(cap));
      assert.deepEqual(cap.valeur, [4831838208]);
    }
    assert.equal(porte(vert.verdict, 'a', 'G0').statut, 'PASS');
    const faux = avecPaliers();
    faux.conteneurs['bench-surch'].phases['surch-load'].memory_max = [4294967296];
    const ko = await verdictSur(join(dossier, 'ko'), ['a'], { surcharges: { 'memoire.json': faux } });
    const capKo = controle(ko.verdict, 'a', 'G0', 'caps_surch_memory');
    assert.equal(capKo.statut, 'FAIL', JSON.stringify(capKo));
    assert.ok(capKo.valeur.includes(4294967296));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F8 : image_frozen — candidat gelé PASS, bascule présente FAIL, relevé absent OPEN', async () => {
  const dossier = dossierTemporaire('verdict-f8-');
  try {
    const vert = await verdictSur(join(dossier, 'vert'), ['a'], {});
    assert.equal(controle(vert.verdict, 'a', 'G0', 'image_frozen').statut, 'PASS');
    // Magasin classique : pas de RepoDigest après docker load, l'identité de
    // config suffit.
    const overlay = await verdictSur(join(dossier, 'overlay'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ epingle: false }) } });
    assert.equal(controle(overlay.verdict, 'a', 'G0', 'image_frozen').statut, 'PASS');
    // Magasin containerd : .Id = digest d'index épinglé, config différente.
    const containerd = await verdictSur(join(dossier, 'containerd'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ config: false }) } });
    assert.equal(controle(containerd.verdict, 'a', 'G0', 'image_frozen').statut, 'PASS');
    // Magasin containerd après `docker load` de l'archive du bundle : .Id =
    // manifeste de l'archive (constaté en répétition, ad1d2272…).
    const charge = await verdictSur(join(dossier, 'charge'), ['a'], {
      surcharges: { 'surch-image.json': imageSurch({ config: false, epingle: false, manifeste: true }) },
    });
    assert.equal(controle(charge.verdict, 'a', 'G0', 'image_frozen').statut, 'PASS');
    const aucune = await verdictSur(join(dossier, 'aucune'), ['a'], {
      surcharges: { 'surch-image.json': imageSurch({ config: false, epingle: false, manifeste: false }) },
    });
    assert.equal(controle(aucune.verdict, 'a', 'G0', 'image_frozen').statut, 'FAIL');
    const bascule = await verdictSur(join(dossier, 'bascule'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ propres: false }) } });
    assert.equal(controle(bascule.verdict, 'a', 'G0', 'image_frozen').statut, 'FAIL');
    assert.equal(porte(bascule.verdict, 'a', 'G0').statut, 'FAIL');
    const autre = await verdictSur(join(dossier, 'autre'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ config: false, epingle: false }) } });
    assert.equal(controle(autre.verdict, 'a', 'G0', 'image_frozen').statut, 'FAIL');
    const revision = await verdictSur(join(dossier, 'revision'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ revision: false }) } });
    assert.equal(controle(revision.verdict, 'a', 'G0', 'image_frozen').statut, 'FAIL');
    const absent = await verdictSur(join(dossier, 'absent'), ['a'], { retraits: ['surch-image.json'] });
    assert.equal(controle(absent.verdict, 'a', 'G0', 'image_frozen').statut, 'OPEN');
    assert.equal(porte(absent.verdict, 'a', 'G0').statut, 'OPEN');
    assert.match(vert.decision, /# surch 4a578ce \(image sha256:e6d4355b…\) vs Elasticsearch 8\.6\.1/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('F10(b) : surch_env_complete — env validé complet PASS, conteneur restauré sans budgets FAIL, relevé absent OPEN', async () => {
  const dossier = dossierTemporaire('verdict-f10b-');
  try {
    const vert = await verdictSur(join(dossier, 'vert'), ['a'], {});
    assert.equal(controle(vert.verdict, 'a', 'G0', 'surch_env_complete').statut, 'PASS');
    const incomplet = await verdictSur(join(dossier, 'incomplet'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ env: false }) } });
    const c = controle(incomplet.verdict, 'a', 'G0', 'surch_env_complete');
    assert.equal(c.statut, 'FAIL');
    assert.match(c.raison, /fairab-restore sans SURCH_FLUSH_BUDGET_BYTES/);
    assert.equal(porte(incomplet.verdict, 'a', 'G0').statut, 'FAIL');
    const ancien = await verdictSur(join(dossier, 'ancien'), ['a'], { surcharges: { 'surch-image.json': imageSurch({ env: null }) } });
    assert.equal(controle(ancien.verdict, 'a', 'G0', 'surch_env_complete').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un écart d’échantillonnage de 40 s laisse G0 ouverte (preuve manquante)', async () => {
  const dossier = dossierTemporaire('verdict-ecart-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm), { surcharges: { __memoire: { ecart: 40 } } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.globalStatut.G0, 'FAIL');
    assert.notEqual(run.status, 0);
    assert.ok(existsSync(join(dossier, 'sortie', 'decision.md')));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- R2 : la décision ne se prend jamais sur une VM seule -------------------

test('P1 qui passe sur A et échoue sur B : INCONCLUSIVE, jamais GO', async () => {
  const dossier = dossierTemporaire('verdict-r2-');
  try {
    arbreExecution(join(dossier, 'a'));
    const lent = charge({ p95: 100 });
    lent.surch.search.p95_ms = 130;
    for (const forme of Object.values(lent.surch.search.forms)) forme.p95_ms = 130;
    arbreExecution(join(dossier, 'b'), { surcharges: { 'load-surch.json': lent.surch } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'INCONCLUSIVE', JSON.stringify(verdict.raisons));
    assert.notEqual(run.status, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un échec vu seulement sur L3 ne devient pas un NO-GO', async () => {
  const dossier = dossierTemporaire('verdict-r2-l3-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm));
    arbreExecution(join(dossier, 'l3'), { surcharges: { __memoire: { oomKillSurch: 3, oomKillPhase: 'surch-load' } } });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'GO', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 0);
    assert.equal(verdict.executions.find((execution) => execution.nom === 'l3').gates.C1.statut, 'FAIL');
    // L3 reste une exécution valide, mais informative : elle ne décide pas.
    assert.ok(verdict.vms_informatives.includes('l3'));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- R16 : le même corpus de charge partout --------------------------------

test('R16 : deux VM qui n’ont pas joué le même corpus de charge ne concluent pas', async () => {
  const dossier = dossierTemporaire('verdict-r16-');
  try {
    arbreExecution(join(dossier, 'a'));
    arbreExecution(join(dossier, 'b'), {
      surcharges: {
        'load-corpus-provenance.json': { schema: 'bench.load-corpus.v1', source: 'generated-here', sha256: 'c'.repeat(64), sets: 50, seed: 42 },
      },
    });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'INCONCLUSIVE', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 3);
    assert.match(verdict.raisons.join(' '), /corpus de charge/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('R16 : un corpus de charge différent sur L3 seule est cité, sans décider', async () => {
  const dossier = dossierTemporaire('verdict-r16-l3-');
  try {
    for (const vm of ['a', 'b']) arbreExecution(join(dossier, vm));
    arbreExecution(join(dossier, 'l3'), {
      surcharges: {
        'load-corpus-provenance.json': { schema: 'bench.load-corpus.v1', source: 'generated-here', sha256: 'd'.repeat(64), sets: 50, seed: 42 },
      },
    });
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(verdict.reponse, 'GO', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 0);
    assert.match(verdict.raisons.join(' '), /corpus de charge.*l3|L3/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- R1 / R9 : lecture de l'oracle -----------------------------------------

test('une divergence d’ordre de l’oracle couverte par oracle-ties.json passe', async () => {
  const dossier = dossierTemporaire('verdict-oracle-ties-');
  try {
    const oracle = {
      total_requests: 17,
      skipped_count: 0,
      divergence_count: 1,
      divergences: [{ request_name: 'adv_last_page2', axis: 'hits.hits[*]._id', surch_value: ['b', 'a'], es_value: ['a', 'b'] }],
    };
    const { verdict } = await verdictSur(dossier, ['b'], {
      surcharges: {
        'oracle-29M.json': oracle,
        'oracle-ties.json': { schema: 'campaign-v1/oracle-ties', ok: true, exaquo: 1, requetes: [{ request: 'adv_last_page2', ok: true, classe: 'ordre', exaquo: 1 }] },
      },
    });
    assert.equal(verdict.globalStatut.C2, 'PASS', JSON.stringify(porte(verdict, 'b', 'C2')));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('une divergence d’ordre non départagée laisse C2 ouverte, et un vrai désordre la fait échouer', async () => {
  const dossier = dossierTemporaire('verdict-oracle-ordre-');
  try {
    const oracle = {
      total_requests: 17,
      skipped_count: 0,
      divergence_count: 1,
      divergences: [{ request_name: 'adv_last_page2', axis: 'hits.hits[*]._id', surch_value: ['b', 'a'], es_value: ['a', 'b'] }],
    };
    const sans = await verdictSur(join(dossier, 'sans'), ['b'], { surcharges: { 'oracle-29M.json': oracle }, retraits: ['oracle-ties.json'] });
    assert.equal(sans.verdict.globalStatut.C2, 'OPEN');
    rmSync(join(dossier, 'sans'), { recursive: true, force: true });
    const ko = await verdictSur(join(dossier, 'ko'), ['b'], {
      surcharges: {
        'oracle-29M.json': oracle,
        'oracle-ties.json': { schema: 'campaign-v1/oracle-ties', ok: false, exaquo: 0, requetes: [{ request: 'adv_last_page2', ok: false, classe: 'ordre', raison: 'ordre non équivalent' }] },
      },
    });
    assert.equal(ko.verdict.globalStatut.C2, 'FAIL');
    // exec-rehearsal (L2) : ok=true mais une divergence sur deux départagée :
    // FAIL, et la raison ne dit plus « couvertes ».
    const deux = { ...oracle, divergence_count: 2, divergences: [...oracle.divergences, { ...oracle.divergences[0], request_name: 'q_last_name_only' }] };
    const court = await verdictSur(join(dossier, 'court'), ['b'], {
      surcharges: {
        'oracle-29M.json': deux,
        'oracle-ties.json': { schema: 'campaign-v1/oracle-ties', ok: true, exaquo: 1, requetes: [{ request: 'adv_last_page2', ok: true, classe: 'ordre', exaquo: 1 }] },
      },
    });
    assert.equal(court.verdict.globalStatut.C2, 'FAIL');
    const c = porte(court.verdict, 'b', 'C2').controles.find((x) => x.nom === 'oracle_divergences');
    assert.match(c.raison, /1 divergence\(s\) non départagée\(s\) par oracle-ties\.json \(1\/2\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un oracle interrompu (R9) laisse C2 ouverte, jamais en échec', async () => {
  const dossier = dossierTemporaire('verdict-oracle-abort-');
  try {
    const { verdict } = await verdictSur(dossier, ['b'], {
      retraits: ['oracle-29M.json'],
      surcharges: { 'oracle-aborted.json': { schema: 'bench.oracle-aborted.v1', class: 'T', rc: 124, essais: 2, raison: 'timeout de la barrière oracle' } },
    });
    assert.equal(verdict.globalStatut.C2, 'OPEN');
    assert.ok(verdict.ouvertes.some((ouverte) => ouverte.porte === 'C2'));
    assert.match(JSON.stringify(porte(verdict, 'b', 'C2')), /T|interrompu/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('une instabilité ES vs ES′ laisse C2 ouverte (classe T), jamais en échec', async () => {
  const dossier = dossierTemporaire('verdict-es2-');
  try {
    const { verdict } = await verdictSur(dossier, ['b'], {
      surcharges: { 'api-full/stabilite.json': { ok: false, failures: [{ id: 'q_last_name_only', category: 'corps.octet' }] } },
    });
    assert.equal(verdict.globalStatut.C2, 'OPEN', JSON.stringify(verdict.raisons));
    assert.equal(controle(verdict, 'b', 'C2', 'es_vs_es').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un cache de requête à plus de 0 hit sur un round mesuré laisse G0 ouverte', async () => {
  const dossier = dossierTemporaire('verdict-cache-');
  try {
    const { verdict } = await verdictSur(dossier, ['a'], {
      surcharges: {
        'cache-stats.json': {
          schema: 'bench.cache-stats.v1',
          legs: [
            { leg: 'surch-load', measured: true, request_cache_hits: 640 },
            { leg: 'es-load', measured: true, request_cache_hits: 0 },
          ],
        },
      },
    });
    assert.equal(verdict.globalStatut.G0, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- R18 : les sources d'OOM hors échantillonneur ---------------------------
//
// Un conteneur recréé sous le même nom repart d'un compteur d'événements neuf :
// un delta par nom peut manquer un kill. `oom.jsonl` (`docker inspect`
// OOMKilled / code 137) le rattrape, et `dmesg-oom.txt` corrobore.

const oomLigne = (phase, { container = 'bench-surch', oomKilled = true, exitCode = 137 } = {}) =>
  JSON.stringify({ at: '2026-12-07T12:00:00.000Z', phase, container, oom_killed: oomKilled, exit_code: exitCode });

test('un OOMKilled de service relevé par oom.jsonl fait échouer C1, sampler muet', async () => {
  const dossier = dossierTemporaire('verdict-oom-inspect-');
  try {
    const { verdict } = await verdictSur(dossier, ['a', 'b'], {
      surcharges: { 'oom.jsonl': `${oomLigne('surch-load')}\n` },
    });
    assert.equal(verdict.globalStatut.C1, 'FAIL');
    assert.equal(verdict.reponse, 'NO-GO');
    const details = controle(verdict, 'b', 'C1', 'oom_kill_inspect');
    assert.equal(details.statut, 'FAIL');
    assert.equal(details.valeur.length, 1);
    assert.equal(details.valeur[0].conteneur, 'bench-surch');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('un kill d’ingestion relevé par oom.jsonl reste rapporté, pas bloquant', async () => {
  const dossier = dossierTemporaire('verdict-oom-inspect-ingest-');
  try {
    const { verdict } = await verdictSur(dossier, ['a', 'b'], {
      surcharges: { 'oom.jsonl': `${oomLigne('surch-ingest')}\n` },
    });
    assert.equal(verdict.globalStatut.C1, 'PASS');
    const details = controle(verdict, 'b', 'C1', 'oom_kill_inspect');
    assert.equal(details.statut, 'RAPPORTE');
    assert.equal(details.valeur.length, 1);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('une ligne oom.jsonl saine ou étrangère aux moteurs ne fait pas échouer C1', async () => {
  const dossier = dossierTemporaire('verdict-oom-inspect-sain-');
  try {
    const { verdict } = await verdictSur(dossier, ['a', 'b'], {
      surcharges: {
        'oom.jsonl': `${oomLigne('surch-load', { oomKilled: false, exitCode: 0 })}\n${oomLigne('es-load', { container: 'un-voisin', oomKilled: true, exitCode: 137 })}\n`,
      },
    });
    assert.equal(verdict.globalStatut.C1, 'PASS');
    assert.equal(controle(verdict, 'b', 'C1', 'oom_kill_inspect').valeur.length, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('dmesg : un kill qui nomme un moteur fait échouer C1, un kill anonyme est rapporté', async () => {
  const dossier = dossierTemporaire('verdict-dmesg-');
  try {
    const anonyme = await verdictSur(join(dossier, 'anonyme'), ['a', 'b'], {
      surcharges: { 'dmesg-oom.txt': 'Out of memory: Killed process 4242 (firefox) total-vm:1kB\n' },
    });
    assert.equal(anonyme.verdict.globalStatut.C1, 'PASS');
    assert.equal(controle(anonyme.verdict, 'b', 'C1', 'oom_dmesg').statut, 'RAPPORTE');
    const moteur = await verdictSur(join(dossier, 'moteur'), ['a', 'b'], {
      surcharges: { 'dmesg-oom.txt': 'Out of memory: Killed process 4242 (java), container bench-surch\n' },
    });
    assert.equal(moteur.verdict.globalStatut.C1, 'FAIL');
    assert.equal(controle(moteur.verdict, 'b', 'C1', 'oom_dmesg').valeur[0].conteneur, 'bench-surch');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- I4 : un fichier d'étouffement par moteur ------------------------------

test('I4 publie les deux planchers d’étouffement, un fichier par moteur', async () => {
  const dossier = dossierTemporaire('verdict-i4-');
  try {
    const { verdict } = await verdictSur(dossier, ['b']);
    const i4 = verdict.executions.find((execution) => execution.nom === 'b').informatifs.I4_squeeze;
    assert.equal(i4.es.floor_mib, 4096);
    assert.equal(i4.surch.floor_mib, 2048);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- fix3, tâche 4 : P1 et le compteur du tri ordonné ------------------------
// addendum 2026-12-07 : si `surch_field_sort_ordered_terms_total` ne grandit pas,
// le tri mono-champ est retombé sur le chemin `_source` et le p95 mesuré n'est
// pas celui du candidat. P1 est alors OPEN — ni PASS, ni FAIL.
const passesTri = (grandit) => [
  { pass: 0, kind: 'search', measured: false, grew: true },
  { pass: 1, kind: 'search', measured: true, grew: grandit },
  { pass: 2, kind: 'search', measured: true, grew: true },
  { pass: 3, kind: 'link', measured: true, grew: false },
];

test('P1 : compteur du tri ordonné en hausse → tri_ordonne PASS, P1 suit le ratio', async () => {
  const dossier = dossierTemporaire('verdict-tri-ok-');
  try {
    const charges = charge();
    charges.surch.driver_patch.ordered_sort = { metric: 'surch_field_sort_ordered_terms_total', passes: passesTri(true) };
    const { verdict } = await verdictSur(dossier, ['a'], { surcharges: { 'load-surch.json': charges.surch } });
    assert.equal(controle(verdict, 'a', 'P1', 'tri_ordonne').statut, 'PASS');
    assert.equal(porte(verdict, 'a', 'P1').statut, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P1 : ordered-sort.json absent et pas de relevé par passe → P1 OPEN même avec un ratio bon', async () => {
  const dossier = dossierTemporaire('verdict-tri-absent-');
  try {
    const { verdict } = await verdictSur(dossier, ['a'], { retraits: ['ordered-sort.json'] });
    assert.equal(controle(verdict, 'a', 'P1', 'tri_ordonne').statut, 'OPEN');
    assert.equal(controle(verdict, 'a', 'P1', 'ratio_toutes_formes').statut, 'PASS');
    assert.equal(porte(verdict, 'a', 'P1').statut, 'OPEN');
    assert.match(porte(verdict, 'a', 'P1').raison, /tri ordonné non démontré/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P1 : compteur plat sur surch-load → P1 OPEN, même quand le ratio échoue (pas de FAIL imputé)', async () => {
  const dossier = dossierTemporaire('verdict-tri-plat-');
  try {
    const lent = charge({ p95: 100 });
    lent.surch.search.p95_ms = 300;
    const plat = {
      schema: 'campaign-v1/ordered-sort',
      legs: [{ leg: 'surch-load', before: 40, after: 40, delta: 0, grew: false }],
      measured_legs_grew: false,
    };
    const { verdict } = await verdictSur(dossier, ['a'], { surcharges: { 'load-surch.json': lent.surch, 'ordered-sort.json': plat } });
    assert.equal(controle(verdict, 'a', 'P1', 'ratio_toutes_formes').statut, 'FAIL');
    assert.equal(controle(verdict, 'a', 'P1', 'tri_ordonne').statut, 'OPEN');
    assert.equal(porte(verdict, 'a', 'P1').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P1 : une passe de recherche mesurée sans hausse (relevé du pilote) suffit à rendre P1 OPEN', async () => {
  const dossier = dossierTemporaire('verdict-tri-passe-');
  try {
    const charges = charge();
    charges.surch.driver_patch.ordered_sort = { metric: 'surch_field_sort_ordered_terms_total', passes: passesTri(false) };
    const { verdict } = await verdictSur(dossier, ['a'], { surcharges: { 'load-surch.json': charges.surch } });
    const tri = controle(verdict, 'a', 'P1', 'tri_ordonne');
    assert.equal(tri.statut, 'OPEN');
    assert.match(tri.raison, /1\/2 passe\(s\) mesurée\(s\)/);
    assert.equal(porte(verdict, 'a', 'P1').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P3 : la grille couvre l’échelle des runners (1536 et 1024 MiB ne sont plus « hors grille »)', async () => {
  const dossier = dossierTemporaire('verdict-grille-');
  try {
    // Plancher surch 1536 encadré par 1024 en échec, puis plancher au bas de la
    // grille (1024, `grid_end`) : tous deux dans la grille, tous deux démontrés.
    const { verdict } = await verdictSur(join(dossier, 'p1536'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 4096), 'squeeze-surch.json': squeeze('surch', 1536) },
    });
    assert.equal(porte(verdict, 'a', 'P3').statut, 'PASS', JSON.stringify(porte(verdict, 'a', 'P3').controles));
    assert.equal(controle(verdict, 'a', 'P3', 'plancher_surch').valeur, 1536);
    const bas = await verdictSur(join(dossier, 'p1024'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 4096), 'squeeze-surch.json': squeeze('surch', 1024) },
    });
    const plancherBas = controle(bas.verdict, 'a', 'P3', 'plancher_surch');
    assert.equal(plancherBas.statut, 'PASS', JSON.stringify(plancherBas));
    assert.equal(plancherBas.stopped_by, 'grid_end');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('arbre posé par collect.sh : results/<vm>/<run-id>/ désigné par le marqueur', async () => {
  const dossier = dossierTemporaire('verdict-collecte-');
  try {
    // Même contenu, une fois à plat (recettes) et une fois comme collect.sh le
    // pose : DONE.json + tarball à la racine, archive dépaquetée dans <run-id>/.
    const plat = await verdictSur(join(dossier, 'plat'), ['a']);
    const runId = 'a-hote-20261207T195718Z';
    arbreExecution(join(dossier, 'collecte', 'a', runId));
    writeFileSync(join(dossier, 'collecte', 'a', 'DONE.json'), JSON.stringify({ marker: 'DONE', runId, archive: { file: `${runId}.tar.zst` }, evidence_complete: true }));
    writeFileSync(join(dossier, 'collecte', 'a', `${runId}.tar.zst`), '');
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', join(dossier, 'collecte'), '--out', join(dossier, 'collecte', 'sortie')]);
    const collecte = JSON.parse(readFileSync(join(dossier, 'collecte', 'sortie', 'verdict.json'), 'utf8'));
    assert.ok(run !== undefined);
    assert.deepEqual(collecte.globalStatut, plat.verdict.globalStatut);
    assert.equal(controle(collecte, 'a', 'G0', 'counts').statut, controle(plat.verdict, 'a', 'G0', 'counts').statut);
    assert.notEqual(controle(collecte, 'a', 'G0', 'counts').preuve, 'counts.json absent');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('P3 : un plancher au bas de la grille est un majorant — le ratio n’est décidé que dans le sens prudent', async () => {
  const dossier = dossierTemporaire('verdict-basgrille-');
  try {
    // Les deux moteurs tiennent 1024 MiB (répétition 10k) : ratio 1, OPEN et non FAIL.
    const deux = await verdictSur(join(dossier, 'deux'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 1024), 'squeeze-surch.json': squeeze('surch', 1024) },
    });
    const r1 = controle(deux.verdict, 'a', 'P3', 'ratio_planchers');
    assert.equal(r1.statut, 'OPEN', JSON.stringify(r1));
    assert.match(r1.raison, /plancher ES au bas de la grille/);
    assert.equal(porte(deux.verdict, 'a', 'P3').statut, 'OPEN');
    // surch au bas de grille, ES encadré à 4096 : 0,25 ≤ 0,5 → PASS (prudent).
    const prudent = await verdictSur(join(dossier, 'prudent'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 4096), 'squeeze-surch.json': squeeze('surch', 1024) },
    });
    assert.equal(controle(prudent.verdict, 'a', 'P3', 'ratio_planchers').statut, 'PASS');
    // surch au bas de grille, ES encadré à 1536 : 0,667 > 0,5 mais majorant → OPEN.
    const majorant = await verdictSur(join(dossier, 'majorant'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 1536), 'squeeze-surch.json': squeeze('surch', 1024) },
    });
    const r3 = controle(majorant.verdict, 'a', 'P3', 'ratio_planchers');
    assert.equal(r3.statut, 'OPEN', JSON.stringify(r3));
    assert.match(r3.raison, /plancher surch au bas de la grille/);
    // Deux planchers encadrés au-dessus du bas : FAIL reste FAIL.
    const echec = await verdictSur(join(dossier, 'echec'), ['a'], {
      surcharges: { 'squeeze-es.json': squeeze('es', 2048), 'squeeze-surch.json': squeeze('surch', 2048) },
    });
    assert.equal(controle(echec.verdict, 'a', 'P3', 'ratio_planchers').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('R22 : un cpuset lu pendant le redémarrage d’un palier d’étouffement ne fait pas échouer G0 ; un cpuset de service faux, si', async () => {
  const dossier = dossierTemporaire('verdict-r22-');
  try {
    const avecCpusetPalier = (cpusetService) => {
      const memoire = memoireDefaut({ paliersSurch: [{ mib: 2048 }, { mib: 1536 }] });
      const conteneur = memoire.conteneurs['bench-surch'];
      for (const phase of Object.keys(conteneur.phases)) {
        if (phase.startsWith('squeeze-')) conteneur.phases[phase] = { ...conteneur.phases[phase], cpuset: ['0'] };
        else conteneur.phases[phase] = { ...conteneur.phases[phase], cpuset: [cpusetService] };
      }
      // Relevé L2 : service sur 31, un échantillon « 0 » pendant un redémarrage.
      conteneur.phases['squeeze-1536'] = { ...conteneur.phases['squeeze-1536'], cpuset: ['0', '31'] };
      conteneur.total.cpuset = ['0', cpusetService].sort();
      return memoire;
    };
    const vert = await verdictSur(join(dossier, 'vert'), ['a'], { surcharges: { 'memoire.json': avecCpusetPalier('31') } });
    const cpu = controle(vert.verdict, 'a', 'G0', 'caps_surch_cpu');
    assert.equal(cpu.statut, 'PASS', JSON.stringify(cpu));
    assert.equal(cpu.valeur, '31');
    const rapporte = controle(vert.verdict, 'a', 'G0', 'caps_surch_cpu_etouffement');
    assert.equal(rapporte.statut, 'RAPPORTE');
    assert.equal(rapporte.valeur, '0,31');
    // Deux CPU en service : FAIL, quel que soit l'étouffement.
    const ko = await verdictSur(join(dossier, 'ko'), ['a'], { surcharges: { 'memoire.json': avecCpusetPalier('30-31') } });
    assert.equal(controle(ko.verdict, 'a', 'G0', 'caps_surch_cpu').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('R22 : compterCpus lit les plages cgroup', async () => {
  const { compterCpus } = await import(join(ICI, 'verdict.mjs'));
  assert.equal(compterCpus('31'), 1);
  assert.equal(compterCpus('0-31'), 32);
  assert.equal(compterCpus('0,2-3'), 3);
  assert.equal(compterCpus(''), null);
  assert.equal(compterCpus('3-1'), null);
});

// --- exec-rehearsal §8 : transitions déclarées (L2 attempt 7, G0 FAIL) -------
//
// Chronologie au format du VRAI sampler.sh (lignes à plat, `t`, `mem_max`,
// `cpuset`, `transition`), agrégée par memoire.mjs puis jugée par verdict.mjs :
// les deux codes sont exécutés, aucun memoire.json n'est écrit à la main.

const T8 = Date.parse('2026-12-07T20:52:00.000Z');
const CAP_SERVICE = 4831838208;

/**
 * `segments` : `{ phase, n, conteneurs, saut?, cpuset?, memMax?, transition?, vide? }`.
 * Un échantillon toutes les 2 s (conteneurs + hôte) ; `saut` (s) remplace le pas
 * avant le premier échantillon du segment : c'est un écart d'échantillonnage.
 */
function chronologie8(segments) {
  const lignes = [];
  let t = T8;
  let premier = true;
  for (const segment of segments) {
    for (let i = 0; i < segment.n; i += 1) {
      if (!premier) t += (i === 0 && segment.saut ? segment.saut : 2) * 1000;
      premier = false;
      const iso = new Date(t).toISOString();
      for (const nom of segment.conteneurs) {
        const vide = segment.vide?.[nom];
        lignes.push(
          JSON.stringify({
            kind: 'container',
            t: iso,
            container: nom,
            phase: segment.phase,
            transition: segment.transition?.[nom] ?? '',
            mem_current: vide ? 0 : 20 * MIB,
            mem_peak: vide ? 0 : 30 * MIB,
            mem_max: vide ? 0 : segment.memMax?.[nom] ?? CAP_SERVICE,
            anon: vide ? 0 : 15 * MIB,
            file: vide ? 0 : 4 * MIB,
            shmem: 0,
            kernel: 0,
            oom: 0,
            oom_kill: 0,
            max_events: 0,
            psi_some_avg10: 0,
            psi_full_avg10: 0,
            cpu_usage_usec: 1,
            cpu_throttled_usec: 0,
            cpuset: vide ? '0' : segment.cpuset?.[nom] ?? (nom === 'bench-es' ? '30' : '31'),
          }),
        );
      }
      lignes.push(
        JSON.stringify({ kind: 'host', t: iso, phase: segment.phase, transition: '', steal_ticks: 0, steal_pct: 0, mem_available_kib: 39000000, swap_used_kib: 0, swap_free_kib: 0, swap_total_kib: 0 }),
      );
    }
  }
  return { lignes, fin: t };
}

const iso8 = (secondes) => new Date(T8 + secondes * 1000).toISOString();

/** Agrège une chronologie (et des fenêtres déclarées) comme le fait run-b.sh. */
function memoire8(dossier, segments, evenements = null) {
  mkdirSync(dossier, { recursive: true });
  const fichier = join(dossier, 'sampler.ndjson');
  writeFileSync(fichier, `${chronologie8(segments).lignes.join('\n')}\n`);
  const transitions = [];
  if (evenements) {
    const chemin = join(dossier, 'transitions.ndjson');
    writeFileSync(chemin, `${evenements.map((evenement) => JSON.stringify(evenement)).join('\n')}\n`);
    transitions.push(chemin);
  }
  return agreger([fichier], { gapMaxS: 10, memDisponibleUnite: 'kio', transitions });
}

// Squelette L2 : ES en service, surch en service, paliers des deux moteurs.
const segmentsL2 = ({ surchLoad = [], esLoad = [], squeezeEs = [] } = {}) => [
  { phase: 'es-start', n: 3, conteneurs: ['bench-es'] },
  ...(esLoad.length ? esLoad : [{ phase: 'es-load', n: 6, conteneurs: ['bench-es'] }]),
  ...(surchLoad.length ? surchLoad : [{ phase: 'surch-load', n: 6, conteneurs: ['bench-surch'] }]),
  { phase: 'squeeze-surch-1024', n: 3, conteneurs: ['bench-surch'], memMax: { 'bench-surch': 1024 * MIB } },
  ...(squeezeEs.length ? squeezeEs : [{ phase: 'squeeze-es-2048', n: 4, conteneurs: ['bench-es'], memMax: { 'bench-es': 2048 * MIB } }]),
  { phase: 'es-cache-on', n: 3, conteneurs: ['bench-es'] },
];

test('§8 G0 : un échantillon lu pendant un redémarrage (cpuset "0") ne fait pas échouer le cap de service ; un vrai défaut hors transition, si', async () => {
  const dossier = dossierTemporaire('verdict-s8-cpu-');
  try {
    // Relevé L2 attempt 7 : surch-load, un échantillon d'un cgroup disparu
    // (ancien sampler : tout à 0, cpuset "0"), puis un échantillon marqué
    // `restart` par le nouveau sampler (cpuset relu pendant la relance).
    const surchLoad = [
      { phase: 'surch-load', n: 4, conteneurs: ['bench-surch'] },
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'], vide: { 'bench-surch': true } },
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'], transition: { 'bench-surch': 'restart' }, cpuset: { 'bench-surch': '0' }, memMax: { 'bench-surch': 1024 * MIB } },
      { phase: 'surch-load', n: 4, conteneurs: ['bench-surch'] },
    ];
    const vert = memoire8(join(dossier, 'm-vert'), segmentsL2({ surchLoad }));
    const phase = vert.conteneurs['bench-surch'].phases['surch-load'];
    assert.deepEqual(phase.cpuset, ['31'], 'cpuset de service : 31 seul');
    assert.deepEqual(phase.cpuset_transition, ['0'], 'le cpuset de la relance est rangé à part');
    assert.deepEqual(phase.memory_max, [CAP_SERVICE]);
    assert.deepEqual(phase.memory_max_transition, [1024 * MIB]);
    assert.equal(vert.echantillons_vides, 1, 'le cgroup disparu est écarté et compté');
    const ok = await verdictSur(join(dossier, 'vert'), ['b'], { surcharges: { 'memoire.json': vert } });
    const cpu = controle(ok.verdict, 'b', 'G0', 'caps_surch_cpu');
    assert.equal(cpu.statut, 'PASS', JSON.stringify(cpu));
    assert.equal(cpu.valeur, '31');
    assert.equal(controle(ok.verdict, 'b', 'G0', 'caps_surch_memory').statut, 'PASS');
    assert.equal(controle(ok.verdict, 'b', 'G0', 'caps_surch_cpu_transition').statut, 'RAPPORTE');
    assert.equal(controle(ok.verdict, 'b', 'G0', 'caps_es_cpu').statut, 'PASS');

    // Hors transition, un conteneur non épinglé (cpuset 0-31) échoue.
    const nonEpingle = [
      { phase: 'surch-load', n: 4, conteneurs: ['bench-surch'] },
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'], cpuset: { 'bench-surch': '0-31' } },
      { phase: 'surch-load', n: 4, conteneurs: ['bench-surch'] },
    ];
    const ko = await verdictSur(join(dossier, 'ko-cpu'), ['b'], { surcharges: { 'memoire.json': memoire8(join(dossier, 'm-ko-cpu'), segmentsL2({ surchLoad: nonEpingle })) } });
    const cpuKo = controle(ko.verdict, 'b', 'G0', 'caps_surch_cpu');
    assert.equal(cpuKo.statut, 'FAIL', JSON.stringify(cpuKo));
    assert.equal(cpuKo.valeur, '0-31,31');
    assert.equal(porte(ko.verdict, 'b', 'G0').statut, 'FAIL');

    // Hors transition, un conteneur sans cap (memory.max = « max ») échoue.
    const sansCap = [
      { phase: 'surch-load', n: 4, conteneurs: ['bench-surch'] },
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'], memMax: { 'bench-surch': 'max' } },
    ];
    const koCap = await verdictSur(join(dossier, 'ko-cap'), ['b'], { surcharges: { 'memoire.json': memoire8(join(dossier, 'm-ko-cap'), segmentsL2({ surchLoad: sansCap })) } });
    const capKo = controle(koCap.verdict, 'b', 'G0', 'caps_surch_memory');
    assert.equal(capKo.statut, 'FAIL', JSON.stringify(capKo));
    assert.ok(capKo.valeur.includes('max'));

    // Un cap faux hors transition échoue aussi (4 GiB au lieu de 4,5 GiB).
    const capFaux = [{ phase: 'surch-load', n: 5, conteneurs: ['bench-surch'], memMax: { 'bench-surch': 4096 * MIB } }];
    const koFaux = await verdictSur(join(dossier, 'ko-faux'), ['b'], { surcharges: { 'memoire.json': memoire8(join(dossier, 'm-ko-faux'), segmentsL2({ surchLoad: capFaux })) } });
    assert.equal(controle(koFaux.verdict, 'b', 'G0', 'caps_surch_memory').statut, 'FAIL');

    // Tous les échantillons de service marqués : aucune preuve de cap → OPEN, jamais PASS.
    const toutMarque = [{ phase: 'surch-load', n: 5, conteneurs: ['bench-surch'], transition: { 'bench-surch': 'restart' } }];
    const ouvert = await verdictSur(join(dossier, 'ouvert'), ['b'], { surcharges: { 'memoire.json': memoire8(join(dossier, 'm-ouvert'), segmentsL2({ surchLoad: toutMarque })) } });
    assert.equal(controle(ouvert.verdict, 'b', 'G0', 'caps_surch_cpu').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('§8 G0 : un écart de 11,5 s pendant un palier d’étouffement ES est rapporté, pas compté ; le même écart en service échoue', async () => {
  const dossier = dossierTemporaire('verdict-s8-ecart-');
  try {
    // Relevé L2 attempt 7 : 11,5 s au milieu de squeeze-es-2048 (hôte et bench-es).
    const squeezeEs = [
      { phase: 'squeeze-es-2048', n: 3, conteneurs: ['bench-es'], memMax: { 'bench-es': 2048 * MIB } },
      { phase: 'squeeze-es-2048', n: 3, conteneurs: ['bench-es'], memMax: { 'bench-es': 2048 * MIB }, saut: 11.5 },
      { phase: 'squeeze-es-1536', n: 3, conteneurs: ['bench-es'], memMax: { 'bench-es': 1536 * MIB }, saut: 15.5 },
    ];
    const vert = memoire8(join(dossier, 'm-vert'), segmentsL2({ squeezeEs }));
    assert.equal(vert.ecart_max_observe_s, 15.5);
    assert.equal(vert.ecart_max_hors_transition_s, 2);
    assert.equal(vert.ecart_max_transition_s, 15.5);
    assert.ok(vert.ecarts_longs.every((entree) => /palier d’étouffement|palier d'étouffement/.test(entree.transition)), JSON.stringify(vert.ecarts_longs));
    const ok = await verdictSur(join(dossier, 'vert'), ['b'], { surcharges: { 'memoire.json': vert } });
    const ecart = controle(ok.verdict, 'b', 'G0', 'ecarts_echantillonnage');
    assert.equal(ecart.statut, 'PASS', JSON.stringify(ecart));
    assert.equal(ecart.valeur, 2);
    const rapporte = controle(ok.verdict, 'b', 'G0', 'ecarts_echantillonnage_transition');
    assert.equal(rapporte.statut, 'RAPPORTE');
    assert.equal(rapporte.valeur, 15.5);
    assert.equal(porte(ok.verdict, 'b', 'G0').statut, 'PASS', JSON.stringify(porte(ok.verdict, 'b', 'G0').controles.filter((c) => c.statut !== 'PASS')));

    // Le même écart dans une phase de SERVICE (es-load) : FAIL.
    const esLoad = [
      { phase: 'es-load', n: 3, conteneurs: ['bench-es'] },
      { phase: 'es-load', n: 3, conteneurs: ['bench-es'], saut: 11.5 },
    ];
    const ko = await verdictSur(join(dossier, 'ko'), ['b'], { surcharges: { 'memoire.json': memoire8(join(dossier, 'm-ko'), segmentsL2({ esLoad })) } });
    const ecartKo = controle(ko.verdict, 'b', 'G0', 'ecarts_echantillonnage');
    assert.equal(ecartKo.statut, 'FAIL', JSON.stringify(ecartKo));
    assert.equal(ecartKo.valeur, 11.5);

    // À cheval sur deux phases de service (es-load → surch-load) : vu et compté
    // (avant §8, un écart entre deux phases n'était mesuré nulle part).
    const surchLoad = [{ phase: 'surch-load', n: 4, conteneurs: ['bench-surch'], saut: 12 }];
    const cheval = memoire8(join(dossier, 'm-cheval'), segmentsL2({ surchLoad }));
    assert.equal(cheval.ecart_max_hors_transition_s, 12);
    const koCheval = await verdictSur(join(dossier, 'ko-cheval'), ['b'], { surcharges: { 'memoire.json': cheval } });
    assert.equal(controle(koCheval.verdict, 'b', 'G0', 'ecarts_echantillonnage').statut, 'FAIL');

    // Un memoire.json antérieur (sans classement) garde l'ancienne règle.
    const ancien = { ...vert };
    delete ancien.ecart_max_hors_transition_s;
    const koAncien = await verdictSur(join(dossier, 'ancien'), ['b'], { surcharges: { 'memoire.json': ancien } });
    assert.equal(controle(koAncien.verdict, 'b', 'G0', 'ecarts_echantillonnage').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('§8 G0 : un écart couvert par une fenêtre de redémarrage déclarée passe ; une fenêtre trop courte ou jamais fermée n’excuse rien', async () => {
  const dossier = dossierTemporaire('verdict-s8-fenetre-');
  try {
    // es-start (3) + es-load (6) = 9 échantillons : le 10e (surch-load) part à
    // 16 s ; un saut de 12 s le pose à 28 s. Le redémarrage de bench-surch
    // déclaré de 17 s à 27 s couvre 10 s des 12 : reste 2 s ≤ 10 s.
    const surchLoad = [
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'] },
      { phase: 'surch-load', n: 5, conteneurs: ['bench-surch'], saut: 12 },
    ];
    const fenetre = (debut, fin, extra = {}) => [
      { t: iso8(debut), event: 'begin', kind: 'restart', container: 'bench-surch', label: 'restart bench-surch', ...extra },
      ...(fin === null ? [] : [{ t: iso8(fin), event: 'end', kind: 'restart', container: 'bench-surch' }]),
    ];
    const couvert = memoire8(join(dossier, 'm-couvert'), segmentsL2({ surchLoad }), fenetre(17, 27));
    assert.equal(couvert.transitions.fenetres, 1);
    assert.equal(couvert.ecart_max_hors_transition_s, 2, JSON.stringify(couvert.ecarts_longs));
    assert.match(couvert.ecarts_longs.find((entree) => entree.serie === 'hôte').transition, /restart bench-surch/);
    const ok = await verdictSur(join(dossier, 'vert'), ['b'], { surcharges: { 'memoire.json': couvert } });
    assert.equal(controle(ok.verdict, 'b', 'G0', 'ecarts_echantillonnage').statut, 'PASS');

    // Fenêtre d'une seconde : 11 s hors fenêtre → compté, FAIL.
    const court = memoire8(join(dossier, 'm-court'), segmentsL2({ surchLoad }), fenetre(17, 18));
    assert.equal(court.ecart_max_hors_transition_s, 12);
    const ko = await verdictSur(join(dossier, 'ko'), ['b'], { surcharges: { 'memoire.json': court } });
    assert.equal(controle(ko.verdict, 'b', 'G0', 'ecarts_echantillonnage').statut, 'FAIL');

    // Fenêtre jamais fermée (runner mort au milieu) : n'excuse rien, signalée.
    const ouverte = memoire8(join(dossier, 'm-ouverte'), segmentsL2({ surchLoad }), fenetre(17, null));
    assert.equal(ouverte.ecart_max_hors_transition_s, 12);
    assert.ok(ouverte.avertissements.some((texte) => /jamais fermée/.test(texte)));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('§8 memoire.mjs (CLI) lit transitions.ndjson posé à côté du sampler et dit sa source', async () => {
  const dossier = dossierTemporaire('memoire-s8-cli-');
  try {
    const surchLoad = [
      { phase: 'surch-load', n: 1, conteneurs: ['bench-surch'] },
      { phase: 'surch-load', n: 5, conteneurs: ['bench-surch'], saut: 12 },
    ];
    writeFileSync(join(dossier, 'sampler.ndjson'), `${chronologie8(segmentsL2({ surchLoad })).lignes.join('\n')}\n`);
    writeFileSync(
      join(dossier, 'transitions.ndjson'),
      `${JSON.stringify({ t: iso8(17), event: 'begin', kind: 'restart', container: 'bench-surch' })}\n${JSON.stringify({ t: iso8(27), event: 'end', kind: 'restart', container: 'bench-surch' })}\n`,
    );
    const run = await lancer(join(ICI, 'memoire.mjs'), ['--sampler', join(dossier, 'sampler.ndjson'), '--mem-disponible-unite', 'kio', '--out', join(dossier, 'memoire.json')]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /hors transition 2 s, 1 fenêtre\(s\) de transition/);
    const rapport = JSON.parse(readFileSync(join(dossier, 'memoire.json'), 'utf8'));
    assert.deepEqual(rapport.transitions.sources, [join(dossier, 'transitions.ndjson')]);
    assert.deepEqual(rapport.transitions.par_nature, { restart: 1 });
    // Un répertoire passé en --sampler ne lit pas transitions.ndjson comme des échantillons.
    const runDossier = await lancer(join(ICI, 'memoire.mjs'), ['--sampler', dossier, '--out', join(dossier, 'sortie', 'memoire.json')]);
    assert.equal(runDossier.status, 0, runDossier.stderr);
    assert.equal(JSON.parse(readFileSync(join(dossier, 'sortie', 'memoire.json'), 'utf8')).illisibles, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- Régressions campagne v1 (analysis-a.md, analysis-b.md) -----------------
//
// Fixtures minimales tirées des arbres réels de VM A (run 20261207T230550Z-a)
// et de VM B' (b-bench-engine-2026-12-b-20261208T072737Z, PARTIAL), copiés
// sous tmp/studies/es-to-rust/campaign-v1/analysis-b/results/{a,b} : mêmes
// noms de champs, mêmes valeurs aux endroits qui décident.

const REEL = {
  // A : dmesg-oom.txt (3 lignes = 1 kill), oom.jsonl, phases.ndjson.
  dmesgA: [
    '2026-12-08T01:36:41,795870+00:00 tokio-runtime-w invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
    '2026-12-08T01:36:41,796018+00:00 oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=docker-6adebfa790d7.scope,mems_allowed=0,oom_memcg=/system.slice/docker-6adebfa790d7.scope,task_memcg=/system.slice/docker-6adebfa790d7.scope,task=surch-api,pid=259357,uid=65532',
    '2026-12-08T01:36:41,796030+00:00 Memory cgroup out of memory: Killed process 259357 (surch-api) total-vm:3874024kB, anon-rss:2614864kB, file-rss:12544kB, shmem-rss:0kB, UID:65532 pgtables:6164kB oom_score_adj:0',
  ].join('\n') + '\n',
  oomA: [
    { t: '2026-12-08T01:33:44Z', phase: 'surch-squeeze-3584', container: 'fairab-surch', oom_killed: false, exit_code: 0 },
    { t: '2026-12-08T01:35:52Z', phase: 'surch-squeeze-3072', container: 'fairab-surch', oom_killed: false, exit_code: 0 },
    { t: '2026-12-08T01:42:15Z', phase: 'surch-squeeze-2560', container: 'fairab-surch', oom_killed: true, exit_code: 137 },
  ].map((ligne) => JSON.stringify(ligne)).join('\n') + '\n',
  phasesA: [
    ['2026-12-07T23:08:59Z', 'es-index'], ['2026-12-07T23:47:30Z', 'es-load'], ['2026-12-08T00:14:52Z', 'es-squeeze-4096'],
    ['2026-12-08T00:24:57Z', 'surch-index'], ['2026-12-08T01:04:29Z', 'surch-load'], ['2026-12-08T01:25:25Z', 'surch-snapshot'],
    ['2026-12-08T01:33:44Z', 'surch-squeeze-3072'], ['2026-12-08T01:35:52Z', 'surch-squeeze-2560'], ['2026-12-08T01:42:16Z', 'surch-restore'],
    ['2026-12-08T01:44:04Z', 'surch-restored-load'], ['2026-12-08T02:03:23Z', 'pack'],
  ].map(([t, phase]) => JSON.stringify({ t, phase })).join('\n') + '\n',
  // B' : dmesg seul (pas d'oom.jsonl), kill dans squeeze-surch-2560.
  dmesgB: [
    '2026-12-08T05:41:40,619808+00:00 tokio-runtime-w invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0',
    '2026-12-08T05:41:40,619949+00:00 oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=docker-3d7c54939c9a.scope,mems_allowed=0,task=surch-api,pid=209395,uid=65532',
    '2026-12-08T05:41:40,619996+00:00 Memory cgroup out of memory: Killed process 209395 (surch-api) total-vm:3972328kB, anon-rss:2614832kB, file-rss:12288kB, shmem-rss:0kB, UID:65532 pgtables:6184kB oom_score_adj:0',
  ].join('\n') + '\n',
  phasesB: [
    ['2026-12-08T03:36:17Z', 'es-start'], ['2026-12-08T04:12:40Z', 'surch-start'], ['2026-12-08T04:52:51Z', 'parity'],
    ['2026-12-08T05:16:32Z', 'alias-isolation'], ['2026-12-08T05:16:35Z', 'surch-load'], ['2026-12-08T05:38:53Z', 'squeeze-surch-3072'],
    ['2026-12-08T05:40:56Z', 'squeeze-surch-2560'], ['2026-12-08T05:41:41Z', 'surch-cache-on'], ['2026-12-08T05:52:13Z', 'es-load'],
    ['2026-12-08T06:38:35Z', 'es-cache-on'], ['2026-12-08T07:24:20Z', 'surch-snapshot'], ['2026-12-08T07:27:23Z', 'pack'],
  ].map(([t, phase]) => JSON.stringify({ t, phase })).join('\n') + '\n',
  capsA: {
    containers: [
      { label: 'es-index', container: 'fairab-es', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '0', cpu_max: 'max 100000' },
      { label: 'surch-index', container: 'fairab-surch', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '0', cpu_max: 'max 100000' },
      { label: 'surch-restore', container: 'fairab-restore', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '0', cpu_max: 'max 100000' },
    ],
    mem_limit_requested: '4608m',
  },
  capsB: {
    containers: [
      { label: 'es', container: 'bench-es', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '0', cpu_max: 'max 100000' },
      { label: 'surch', container: 'bench-surch', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '1', cpu_max: 'max 100000' },
    ],
    mem_limit_requested: '4608m',
  },
  // A : étouffement ES jusqu'au bas de la grille (grid_end), surch 3072 / OOM à 2560.
  squeezeEsA: {
    schema: 'campaign-v1/squeeze',
    engine: 'es',
    steps: [4608, 4096, 3584, 3072, 2560, 2048, 1536, 1024].map((cap, index) => ({ cap_mib: cap, heap_mib: cap / 2, status: 'pass', errors: 0, oom_killed: false, ...(index === 0 ? { from: 'load-leg' } : {}) })),
    floor_mib: 1024,
    stopped_by: 'grid_end',
  },
  squeezeSurch: {
    schema: 'campaign-v1/squeeze',
    engine: 'surch',
    steps: [
      { cap_mib: 4608, heap_mib: 2304, status: 'pass', errors: 0, oom_killed: false, from: 'load-leg' },
      { cap_mib: 4096, heap_mib: 2048, status: 'pass', errors: 0, oom_killed: false },
      { cap_mib: 3584, heap_mib: 1792, status: 'pass', errors: 0, oom_killed: false },
      { cap_mib: 3072, heap_mib: 1536, status: 'pass', errors: 0, oom_killed: false },
      { cap_mib: 2560, heap_mib: 1280, status: 'fail', errors: 170, oom_killed: true },
    ],
    floor_mib: 3072,
    stopped_by: 'fail',
  },
  // B' : la jambe de charge ES a été tuée par T_LOAD, étouffement ES sauté.
  squeezeEsB: {
    schema: 'campaign-v1/squeeze',
    engine: 'es',
    steps: [{ cap_mib: 4608, heap_mib: 2304, status: 'fail', errors: null, oom_killed: false, from: 'load-leg' }],
    floor_mib: null,
    stopped_by: 'serve_cap_fail',
  },
  fairAbEs: { count: 28917511, expected: 28917511, indexed: 28917511, item_errors: 0, index_doc_s: 14362, disk_mib: '10243', disk_bytes_total: null, disk_ventilation_valid: null },
  fairAbSurch: {
    count: 28917511, expected: 28917511, indexed: 28917511, item_errors: 0, index_doc_s: 12886, disk_mib: '9601',
    disk_bytes_total: 17307222016, disk_ventilation_valid: false, disk_ventilation_reason: 'disk_ventilation_sum_16505_vs_du_9601_gap_6904_tolerance_96',
  },
  snapshotA: { snapshot: { snapshot: 'snap-20261207T230550Z-a', state: 'SUCCESS', start_time_in_millis: 1796693125913, end_time_in_millis: 1796693359871, surch: { format: 'segments-v2', files_uploaded: 26, files_reused: 0, bytes_uploaded: 10067161911, bytes_reused: 0 } } },
  snapshotB: { snapshot: { snapshot: 'snap-20261208T033359Z-b', state: 'SUCCESS', start_time_in_millis: 1796714660878, end_time_in_millis: 1796714841634, surch: { format: 'segments-v2', files_uploaded: 29, files_reused: 0, bytes_uploaded: 10119149589, bytes_reused: 0 } } },
};

// B' : 50 divergences réelles ramenées à 6, mêmes axes : 2 ordres top-level
// (départagés ex aequo), 2 ordres `_msearch`, 1 bit de score, 1 cardinalité.
const oracleB = () => {
  const divergences = [
    { request_name: 'q_name', axis: 'hits.hits[*]._id', surch_value: ['15710687', '16152825'], es_value: ['16152825', '15710687'] },
    { request_name: 'q_name_typo', axis: 'hits.hits[*]._id', surch_value: ['6490458', '10622503'], es_value: ['10622503', '6490458'] },
    { request_name: 'bulk_link_chunk_50', axis: 'responses[0].hits.hits[*]._id', surch_value: ['a', 'b'], es_value: ['b', 'a'] },
    { request_name: 'bulk_link_chunk_50', axis: 'responses[12].hits.hits[*]._id', surch_value: ['c', 'd'], es_value: ['d', 'c'] },
    { request_name: 'bulk_link_chunk_50', axis: 'responses.scores._score.bits', surch_value: 1, es_value: 2 },
    { request_name: 'agg_last_sex_birthdate', axis: 'aggregations.birthDate_count', surch_value: 7038, es_value: 7067 },
  ];
  return { schema: 'surch.bench.b1_oracle.v1', total_requests: 17, skipped_count: 0, divergence_count: divergences.length, divergences };
};
const tiesB = () => ({
  schema: 'campaign-v1/oracle-ties',
  ok: true,
  exaquo: 20,
  requetes: [
    { request: 'q_name', tri: [{ champ: '_score', ordre: 'desc' }], ok: true, ordre_different: true, exaquo: 17 },
    { request: 'q_name_typo', tri: [{ champ: '_score', ordre: 'desc' }], ok: true, ordre_different: true, exaquo: 3 },
  ],
});
const tronque = { id: 'agg_post_sex_lastname', kind: 'agg', ok: false, category: 'flux.tronque', message: 'flux de référence tronqué' };
const resumeB = (journaux = null, causes = undefined) => ({
  schema: 'bench.replay.v1',
  ok: false,
  journaux: journaux ?? {
    conteneurs: ['engine-bench-ext-es-backend', 'engine-bench-ext-surch-backend'],
    clesErreur: { elasticsearchError: 35, processChunkError: 14, matchingProcessingError: 7 },
    erreurs: 56,
    aliasResolution: 21,
    autres: 35,
    transport: 0,
    details: [
      { conteneur: 'engine-bench-ext-es-backend', classe: 'erreur', cle: 'backend.elasticsearchError', extrait: '{"backend":{"elasticsearchError":"TimeoutError: Request timed out"}}' },
      { conteneur: 'engine-bench-ext-es-backend', classe: 'erreur', cle: 'backend.processChunkError', extrait: '{"backend":{"processChunkError":"Elasticsearch bulk request failed: Request timed out"}}' },
    ],
    collecte: [],
    ok: false,
  },
  causes: causes === undefined ? { ecartEsSurch: [], defautIdentique: [{ id: tronque.id, category: tronque.category, message: tronque.message }], coherenceIdentique: [], coherenceDivergente: [] } : causes,
});

/** VM A au format réel : fair-ab série, pas de bulk ni de parité restaurée, P1 en échec. */
const surchargesA = () => {
  const charges = charge({ p95: 2500.97, link: 29.02, formes: { q: { es: 2501, surch: 2700, count: 400 }, agg_last_sex_birthdate: { es: 1000, surch: 1647, count: 200 } } });
  charges.surch.search.p95_ms = 2803.55;
  charges.surch.link.rows_per_s = 35.22;
  const memoire = memoireDefaut({ noms: { es: 'fairab-es', surch: 'fairab-surch', restaure: 'fairab-restore' } });
  return {
    retraits: ['bulk-es.json', 'bulk-surch.json', 'api-restored/compare.json', 'api-restored/capture.json'],
    surcharges: {
      'memoire.json': memoire,
      'load-es.json': charges.es,
      'load-surch.json': charges.surch,
      'squeeze-es.json': REEL.squeezeEsA,
      'squeeze-surch.json': REEL.squeezeSurch,
      'caps.json': REEL.capsA,
      'dmesg-oom.txt': REEL.dmesgA,
      'oom.jsonl': REEL.oomA,
      'phases.ndjson': REEL.phasesA,
      'fair-ab/es.json': REEL.fairAbEs,
      'fair-ab/surch.json': REEL.fairAbSurch,
      'snapshot.json': REEL.snapshotA,
      'snapshot-timing.json': { snapshot_ms: 234154, name: 'snap-20261207T230550Z-a' },
    },
  };
};

/** VM B' au format réel : ES load tuée, pas de restauration, steal d'alias-isolation, C2 non imputable. */
const surchargesB = () => {
  const memoire = memoireDefaut();
  memoire.hote['alias-isolation'] = { echantillons: 1, duree_s: 0, steal_p95: 18.53, steal_max: 18.53, mem_disponible_min: 9388589056, swap_utilise_max: 0, ecart_max_s: 0, ecart_hors_limite: false };
  memoire.hote.idle = { echantillons: 147, duree_s: 296.7, steal_p95: 0.12, steal_max: 2.29, mem_disponible_min: 10550251520, swap_utilise_max: 0, ecart_max_s: 2, ecart_hors_limite: false };
  return {
    retraits: ['load-es.json', 'restore-timing.json', 'load-surch-restored.json', 'api-restored/compare.json', 'api-restored/capture.json'],
    surcharges: {
      'memoire.json': memoire,
      'bulk-es.json': bulk({ docsPerS: 13418.18 }),
      'bulk-surch.json': bulk({ docsPerS: 14151.66 }),
      'squeeze-es.json': REEL.squeezeEsB,
      'squeeze-surch.json': REEL.squeezeSurch,
      'caps.json': REEL.capsB,
      'dmesg-oom.txt': REEL.dmesgB,
      'phases.ndjson': REEL.phasesB,
      'oracle-29M.json': oracleB(),
      'oracle-ties.json': tiesB(),
      'api-full/parite.json': { ok: false, reference: 'es', candidat: 'surch', failures: [tronque] },
      'api-full/stabilite.json': { ok: false, failures: [{ id: tronque.id, category: tronque.category, message: tronque.message }, { id: 'bulk_49_csv', kind: 'bulk-download', category: 'job.inacheve', message: 'job non terminé à l’échéance' }] },
      'api-full/resume.json': resumeB(),
      'api-full/surch/capture.json': capture([200, 200, 400, 0]),
      'snapshot.json': REEL.snapshotB,
      'snapshot-timing.json': '',
    },
  };
};

test('campagne v1 : killsDmesg compte 1 kill pour les 3 lignes réelles de A, processus surch-api', () => {
  const kills = killsDmesg(REEL.dmesgA);
  assert.equal(kills.length, 1);
  assert.equal(kills[0].processus, 'surch-api');
  assert.equal(kills[0].lignes.length, 3);
  assert.equal(new Date(kills[0].t).toISOString(), '2026-12-08T01:36:41.795Z');
  // Deux kills complets, un reaper rattaché, une ligne libre comptée seule.
  const deux = killsDmesg(`${REEL.dmesgA}2026-12-08T01:36:42,0+00:00 oom_reaper: reaped process 259357 (surch-api)\n${REEL.dmesgB}`);
  assert.equal(deux.length, 2);
  assert.equal(killsDmesg('Out of memory: Killed process 1 (a)\nOut of memory: Killed process 2 (b)\n').length, 2);
});

test('campagne v1 : memoire.mjs lit mem_current, mem_peak, psi_* et rattrape l’OOM d’un cgroup disparu (oom.jsonl + dmesg)', () => {
  const dossier = dossierTemporaire('memoire-campagne-');
  try {
    // Format réel de sampler.sh (A) : le dernier échantillon du palier 2560 porte
    // encore oom_kill = 0, le cgroup a disparu avec le conteneur tué.
    const conteneur = (t, phase, anon, extra = {}) => JSON.stringify({
      kind: 'container', t, container: 'fairab-surch', phase, transition: '',
      mem_current: anon + 400 * MIB, mem_peak: anon + 900 * MIB, mem_max: Number(phase.split('-').pop()) * MIB,
      anon, file: 112603136, shmem: 0, kernel: 7438336, oom: 0, oom_kill: 0, max_events: 0,
      psi_some_avg10: 22.89, psi_full_avg10: 20.5, cpu_usage_usec: 2275985, cpu_throttled_usec: 0, cpuset: '0', ...extra,
    });
    const hote = (t, phase) => JSON.stringify({ kind: 'host', t, phase, transition: '', steal_ticks: 1, steal_pct: 0.25, mem_available_kib: 12000000, swap_used_kib: 0 });
    const lignes = [
      conteneur('2026-12-08T01:34:00.000Z', 'surch-squeeze-3072', 2682036224),
      hote('2026-12-08T01:34:00.500Z', 'surch-squeeze-3072'),
      conteneur('2026-12-08T01:34:02.000Z', 'surch-squeeze-3072', 2600000000),
      hote('2026-12-08T01:34:02.500Z', 'surch-squeeze-3072'),
      conteneur('2026-12-08T01:36:38.000Z', 'surch-squeeze-2560', 2491203584),
      hote('2026-12-08T01:36:38.500Z', 'surch-squeeze-2560'),
      conteneur('2026-12-08T01:36:40.000Z', 'surch-squeeze-2560', 2491203584),
      hote('2026-12-08T01:36:40.500Z', 'surch-squeeze-2560'),
    ];
    const sampler = join(dossier, 'sampler.ndjson');
    writeFileSync(sampler, `${lignes.join('\n')}\n`);
    writeFileSync(join(dossier, 'oom.jsonl'), REEL.oomA);
    writeFileSync(join(dossier, 'dmesg-oom.txt'), REEL.dmesgA);
    writeFileSync(join(dossier, 'phases.ndjson'), REEL.phasesA);

    // Sans preuve hors sampler : l'ancien défaut (delta 0, plancher 2560).
    const sans = agreger([sampler], { memDisponibleUnite: 'kio' });
    assert.equal(sans.conteneurs['fairab-surch'].squeeze.floor_mib, 2560);

    const rapport = agreger([sampler], {
      memDisponibleUnite: 'kio',
      oom: [join(dossier, 'oom.jsonl')],
      dmesg: [join(dossier, 'dmesg-oom.txt')],
      phases: [join(dossier, 'phases.ndjson')],
    });
    const surch = rapport.conteneurs['fairab-surch'];
    // mem_current, mem_peak, psi_* lus (I5, PSI).
    assert.equal(surch.total.courant_max, 2682036224 + 400 * MIB);
    assert.equal(surch.total.peak_max, 2682036224 + 900 * MIB);
    assert.equal(surch.total.psi_plein_max, 20.5);
    assert.equal(surch.total.psi_some_max, 22.89);
    assert.equal(rapport.provenance.courant, 'mem_current');
    assert.equal(rapport.provenance.pic, 'mem_peak');
    // 1 kill (oom.jsonl et dmesg décrivent le même), attribué au palier 2560.
    const palier = surch.phases['surch-squeeze-2560'];
    assert.equal(palier.oom_kill_delta, 1);
    assert.equal(palier.oom_kill_delta_sampler, 0);
    assert.equal(palier.oom_kill_source, 'oom.jsonl+dmesg');
    assert.equal(surch.total.oom_kill_delta, 1);
    assert.equal(surch.squeeze.floor_mib, 3072);
    assert.deepEqual(rapport.oom_preuves.kills.map(({ conteneur: nom, phase, kills }) => ({ nom, phase, kills })), [{ nom: 'fairab-surch', phase: 'surch-squeeze-2560', kills: 1 }]);
    assert.deepEqual(rapport.oom_preuves.non_attribuees, []);

    // B' : dmesg seul, attribué au seul conteneur non-ES échantillonné dans la phase.
    const dossierB = join(dossier, 'b');
    mkdirSync(dossierB);
    const ligneB = (t, phase, container, anon) => JSON.stringify({ kind: 'container', t, container, phase, transition: '', mem_current: anon, mem_peak: anon, mem_max: 2684354560, anon, file: 0, oom: 0, oom_kill: 0, psi_some_avg10: 1, psi_full_avg10: 1, cpuset: '1' });
    writeFileSync(join(dossierB, 'sampler.ndjson'), `${[
      ligneB('2026-12-08T05:41:00.000Z', 'squeeze-surch-2560', 'bench-surch', 2609860608),
      ligneB('2026-12-08T05:41:02.000Z', 'squeeze-surch-2560', 'bench-es', 1000),
      ligneB('2026-12-08T05:41:38.000Z', 'squeeze-surch-2560', 'bench-surch', 2609860608),
    ].join('\n')}\n`);
    writeFileSync(join(dossierB, 'dmesg-oom.txt'), REEL.dmesgB);
    writeFileSync(join(dossierB, 'phases.ndjson'), REEL.phasesB);
    const rapportB = agreger([join(dossierB, 'sampler.ndjson')], { dmesg: [join(dossierB, 'dmesg-oom.txt')], phases: [join(dossierB, 'phases.ndjson')] });
    assert.equal(rapportB.conteneurs['bench-surch'].phases['squeeze-surch-2560'].oom_kill_delta, 1);
    assert.equal(rapportB.conteneurs['bench-surch'].phases['squeeze-surch-2560'].oom_kill_source, 'dmesg');
    assert.equal(rapportB.conteneurs['bench-es'].total.oom_kill_delta, 0);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : memoire.mjs (CLI) lit oom.jsonl, dmesg-oom.txt et phases.ndjson posés à côté du sampler', async () => {
  const dossier = dossierTemporaire('memoire-campagne-cli-');
  try {
    const conteneur = (t, phase) => JSON.stringify({ kind: 'container', t, container: 'fairab-surch', phase, transition: '', mem_current: 1, mem_peak: 2, mem_max: 2684354560, anon: 100, file: 0, oom: 0, oom_kill: 0, cpuset: '0' });
    writeFileSync(join(dossier, 'sampler.ndjson'), `${conteneur('2026-12-08T01:36:00.000Z', 'surch-squeeze-2560')}\n${conteneur('2026-12-08T01:36:02.000Z', 'surch-squeeze-2560')}\n`);
    writeFileSync(join(dossier, 'oom.jsonl'), REEL.oomA);
    writeFileSync(join(dossier, 'dmesg-oom.txt'), REEL.dmesgA);
    writeFileSync(join(dossier, 'phases.ndjson'), REEL.phasesA);
    const run = await lancer(join(ICI, 'memoire.mjs'), ['--sampler', join(dossier, 'sampler.ndjson'), '--out', join(dossier, 'memoire.json')]);
    assert.equal(run.status, 0, run.stderr);
    const rapport = JSON.parse(readFileSync(join(dossier, 'memoire.json'), 'utf8'));
    assert.deepEqual(rapport.oom_preuves.sources.oom, [join(dossier, 'oom.jsonl')]);
    assert.equal(rapport.conteneurs['fairab-surch'].phases['surch-squeeze-2560'].oom_kill_delta, 1);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : arbres A + B′ → G0 PASS, C1 PASS, C2 OPEN, C3 PASS, C4 OPEN, P1 OPEN (FAIL@A, OPEN@B), P2 OPEN, P3 FAIL, P4 PASS, NO-GO', async () => {
  const dossier = dossierTemporaire('verdict-campagne-v1-');
  try {
    arbreExecution(join(dossier, 'a'), surchargesA());
    arbreExecution(join(dossier, 'b'), surchargesB());
    const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie')]);
    const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
    const decision = readFileSync(join(dossier, 'sortie', 'decision.md'), 'utf8');
    const parVm = (vm) => Object.fromEntries(['G0', 'C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4'].map((id) => [id, porte(verdict, vm, id).statut]));
    assert.deepEqual(parVm('a'), { G0: 'PASS', C1: 'PASS', C2: 'SANS_OBJET', C3: 'PASS', C4: 'PASS', P1: 'FAIL', P2: 'PASS', P3: 'FAIL', P4: 'SANS_OBJET' });
    assert.deepEqual(parVm('b'), { G0: 'PASS', C1: 'PASS', C2: 'OPEN', C3: 'PASS', C4: 'OPEN', P1: 'OPEN', P2: 'OPEN', P3: 'OPEN', P4: 'PASS' });
    const { G0, C1, C2, C3, C4, P1, P2, P3, P4 } = verdict.globalStatut;
    assert.deepEqual({ G0, C1, C2, C3, C4, P1, P2, P3, P4 }, { G0: 'PASS', C1: 'PASS', C2: 'OPEN', C3: 'PASS', C4: 'OPEN', P1: 'OPEN', P2: 'OPEN', P3: 'FAIL', P4: 'PASS' });
    // NO-GO tenu par P3 ; libellé « memory target only » retiré (P1 FAIL sur A).
    assert.equal(verdict.reponse, 'NO-GO', JSON.stringify(verdict.raisons));
    assert.equal(run.status, 1);
    const raisons = verdict.raisons.join(' ');
    assert.match(raisons, /P3 \(cible « 2x moins de mémoire »\) non atteinte sur a/);
    assert.match(raisons, /« memory target only » non retenu/);
    assert.match(raisons, /P1 : FAIL@a, OPEN@b — §0 exige l’échec sur les deux VM/);
    assert.ok(!/P1 \(search latency\) échoue/.test(raisons), raisons);

    // G0@B : le steal d'alias-isolation (1 échantillon, phase non mesurée) est rapporté.
    const steal = controle(verdict, 'b', 'G0', 'steal_alias-isolation');
    assert.equal(steal.statut, 'RAPPORTE', JSON.stringify(steal));
    assert.equal(steal.avertissement, true);
    assert.ok(verdict.avertissements.some((texte) => /G0@b steal_alias-isolation/.test(texte)));
    // Swap lu dans caps.json : « 0 » = 0 mesuré, plus NON_MESURE.
    for (const vm of ['a', 'b']) {
      assert.deepEqual(controle(verdict, vm, 'G0', 'caps_es_swap').valeur, [0]);
      assert.equal(controle(verdict, vm, 'G0', 'caps_surch_swap').statut, 'PASS');
      assert.equal(controle(verdict, vm, 'C1', 'swap').statut, 'PASS');
    }
    // C1 : 3 lignes dmesg = 1 kill surch-api, dans un palier d'étouffement.
    for (const vm of ['a', 'b']) {
      const dmesg = controle(verdict, vm, 'C1', 'oom_dmesg');
      assert.equal(dmesg.statut, 'RAPPORTE', JSON.stringify(dmesg));
      assert.equal(dmesg.kills, 1);
      assert.equal(dmesg.lignes, 3);
      assert.equal(dmesg.rapportees.length, 1);
      assert.equal(dmesg.rapportees[0].processus, 'surch-api');
    }
    // C2@B : axes non examinés → OPEN ; défaut des deux moteurs et journaux ES seul → OPEN.
    const oracleCtl = controle(verdict, 'b', 'C2', 'oracle_divergences');
    assert.equal(oracleCtl.statut, 'OPEN', JSON.stringify(oracleCtl));
    assert.deepEqual(oracleCtl.details.non_examinees, { msearch_ordre: 2, score: 1, agregation: 1 });
    assert.equal(oracleCtl.details.couvertes, 2);
    assert.equal(controle(verdict, 'b', 'C2', 'es_vs_surch').statut, 'OPEN');
    assert.equal(controle(verdict, 'b', 'C2', 'journaux').statut, 'OPEN');
    assert.equal(controle(verdict, 'b', 'C2', 'es_vs_es').statut, 'OPEN');
    // C3@B : 0 erreur surch, base ES absente → PASS signalé.
    const c3 = controle(verdict, 'b', 'C3', 'recherche_load-surch.json');
    assert.equal(c3.statut, 'PASS');
    assert.equal(c3.base_es_absente, true);
    assert.ok(verdict.avertissements.some((texte) => /C3@b: load-surch\.json recherche : base ES absente/.test(texte)));
    // P3@A : borne favorable 2560 / 4608 = 0,556.
    const p3 = controle(verdict, 'a', 'P3', 'ratio_planchers');
    assert.equal(p3.statut, 'FAIL', JSON.stringify(p3));
    assert.equal(p3.valeur, 0.556);
    assert.equal(p3.ratio_mesure, 3);
    // I2 / I3 / mode d'indexation.
    const infoA = verdict.executions.find((execution) => execution.nom === 'a').informatifs;
    assert.equal(infoA.I2_index_octets.surch_disk_mib, 9601);
    assert.equal(infoA.I2_index_octets.surch_disk_bytes, 9601 * MIB);
    assert.equal(infoA.I2_index_octets.surch_ventilation.valide, false);
    assert.equal(infoA.I2_index_octets.surch_ventilation.total_bytes, null);
    assert.equal(infoA.I3_snapshot.bytes, 10067161911);
    const infoB = verdict.executions.find((execution) => execution.nom === 'b').informatifs;
    assert.equal(infoB.I3_snapshot.bytes, 10119149589);
    assert.equal(infoB.I3_snapshot.wall_s, 180.756);
    assert.match(decision, /\*\*Answer: NO-GO\*\*/);
    assert.match(decision, /index \(du\) ES 10243 MiB \/ surch 9601 MiB/);
    assert.match(decision, /snapshot 10119149589 B \(10\.12 GB, 180\.756 s, VM B\)/);
    assert.match(decision, /VM A \(serial _bulk of 10k docs \(fair-ab\), one engine at a time\) ES 14362 \/ surch 12886 docs\/s/);
    assert.match(decision, /VM B \(30 in flight x 500 docs, sequential\) ES 13418\.18 \/ surch 14151\.66 docs\/s/);
    assert.match(decision, /most surch-favourable bound \(VM A\): surch need > 2560 MiB, ES need ≤ 4608 MiB ⇒ R_mem > 0\.556/);
    // Paires ES/surch d'une même VM : p95 de A des deux côtés (B n'a pas d'ES).
    assert.match(decision, /search p95 all forms \(VM A\) ES 2500\.97 ms \/ surch 2803\.55 ms/);
    assert.ok(!/mode non déclaré|mode not declared/.test(decision));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : A seule (B absente) ou B présente mais OPEN — P1 en échec sur A ne fait pas un NO-GO', async () => {
  const dossier = dossierTemporaire('verdict-campagne-p1-');
  try {
    // P3 passe (planchers par défaut 4096 / 2048) : seul P1 échoue, sur A.
    const a = surchargesA();
    delete a.surcharges['squeeze-es.json'];
    delete a.surcharges['squeeze-surch.json'];
    arbreExecution(join(dossier, 'seule', 'a'), a);
    const seule = await lancer(join(ICI, 'verdict.mjs'), ['--results', join(dossier, 'seule'), '--out', join(dossier, 'seule', 'sortie')]);
    const vSeule = JSON.parse(readFileSync(join(dossier, 'seule', 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(porte(vSeule, 'a', 'P1').statut, 'FAIL');
    assert.equal(vSeule.reponse, 'INCONCLUSIVE', JSON.stringify(vSeule.raisons));
    assert.equal(seule.status, 3);
    assert.match(vSeule.raisons.join(' '), /P1 : FAIL@a, ABSENT@b/);

    // B présente, valide, P1 OPEN (charge ES absente) : toujours pas de NO-GO.
    arbreExecution(join(dossier, 'ouverte', 'a'), a);
    const b = surchargesB();
    b.surcharges['squeeze-es.json'] = squeeze('es', 4096);
    b.surcharges['squeeze-surch.json'] = squeeze('surch', 2048);
    arbreExecution(join(dossier, 'ouverte', 'b'), b);
    await lancer(join(ICI, 'verdict.mjs'), ['--results', join(dossier, 'ouverte'), '--out', join(dossier, 'ouverte', 'sortie')]);
    const vOuverte = JSON.parse(readFileSync(join(dossier, 'ouverte', 'sortie', 'verdict.json'), 'utf8'));
    assert.equal(vOuverte.reponse, 'INCONCLUSIVE', JSON.stringify(vOuverte.raisons));
    assert.equal(vOuverte.globalStatut.P1, 'OPEN');

    // Fonction pure : un échec sur toutes les VM attendues reste un NO-GO de cible.
    const execution = (nom, statut) => ({ nom, present: true, gates: { G0: { statut: 'PASS' }, P1: { statut } } });
    const criteres = { vms: ['a', 'b', 'l3'], vms_informatives: ['l3'], vm_locale: 'l3' };
    assert.equal(bilanCible('P1', [execution('a', 'FAIL'), execution('b', 'FAIL')], criteres).partout, true);
    assert.equal(bilanCible('P1', [execution('a', 'FAIL'), execution('b', 'OPEN')], criteres).partout, false);
    assert.equal(bilanCible('P1', [execution('a', 'FAIL'), { nom: 'b', present: false }], criteres).partout, false);
    assert.equal(bilanCible('P4', [{ nom: 'a', present: false }, { ...execution('b', 'PASS'), gates: { G0: { statut: 'PASS' }, P4: { statut: 'FAIL' } } }], criteres).partout, true);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : P3 FAIL seulement si la borne favorable à surch dépasse déjà 0,50', () => {
  const criteres = JSON.parse(readFileSync(join(ICI, 'criteres.json'), 'utf8'));
  const lu = (brut, nom) => ({ nom, paliers: brut.steps.map((palier) => ({ mib: palier.cap_mib, statut: palier.status })) });
  const reel = borneFavorable(lu(REEL.squeezeEsA, 'squeeze-es.json'), lu(REEL.squeezeSurch, 'squeeze-surch.json'), criteres);
  assert.deepEqual({ ratio: reel.ratio, depasse: reel.depasse, s: reel.minorant_surch_mib, e: reel.majorant_es_mib }, { ratio: 0.556, depasse: true, s: 2560, e: 4608 });
  // surch 2048 (échec à 1536) contre ES au bas de la grille : 1536 / 4608 = 0,333, rien de décidé.
  const bas = borneFavorable(lu(REEL.squeezeEsA, 'es'), lu(squeeze('surch', 2048), 'surch'), criteres);
  assert.equal(bas.depasse, false);
  // ES sans aucun cap servi (B′) : pas de majorant, rien de décidé.
  const sansEs = borneFavorable(lu(REEL.squeezeEsB, 'es'), lu(REEL.squeezeSurch, 'surch'), criteres);
  assert.equal(sansEs.ratio, null);
  assert.equal(sansEs.depasse, false);
});

test('campagne v1 : C2 — un vrai écart surch reste FAIL (parité, journaux surch, axe du départage)', async () => {
  const dossier = dossierTemporaire('verdict-campagne-c2-');
  try {
    // Écart classé ES/surch par replay.mjs : imputé.
    const ecart = surchargesB();
    ecart.surcharges['api-full/parite.json'] = { ok: false, failures: [{ id: 'search_q_get', kind: 'search', category: 'corps.octet', message: 'corps différent' }] };
    ecart.surcharges['api-full/resume.json'] = resumeB(null, { ecartEsSurch: [{ id: 'search_q_get', category: 'corps.octet', message: 'corps différent' }], defautIdentique: [], coherenceIdentique: [], coherenceDivergente: [] });
    const vEcart = await verdictSur(join(dossier, 'ecart'), ['b'], ecart);
    assert.equal(controle(vEcart.verdict, 'b', 'C2', 'es_vs_surch').statut, 'FAIL');
    // Erreur du backend surch dans les journaux : FAIL.
    const journal = surchargesB();
    journal.surcharges['api-full/resume.json'] = resumeB({ ok: false, autres: 1, transport: 0, details: [{ conteneur: 'engine-bench-ext-surch-backend', classe: 'erreur', cle: 'backend.elasticsearchError' }], collecte: [] });
    const vJournal = await verdictSur(join(dossier, 'journal'), ['b'], journal);
    assert.equal(controle(vJournal.verdict, 'b', 'C2', 'journaux').statut, 'FAIL');
    // Divergence top-level départagée en échec : FAIL, même avec des axes non examinés.
    const desordre = surchargesB();
    desordre.surcharges['oracle-ties.json'] = { ...tiesB(), ok: false, requetes: [tiesB().requetes[0], { request: 'q_name_typo', ok: false, raison: 'ordre non équivalent' }] };
    const vDesordre = await verdictSur(join(dossier, 'desordre'), ['b'], desordre);
    const ctl = controle(vDesordre.verdict, 'b', 'C2', 'oracle_divergences');
    assert.equal(ctl.statut, 'FAIL', JSON.stringify(ctl));
    assert.match(ctl.raison, /1 divergence\(s\) non départagée\(s\) par oracle-ties\.json \(1\/2\)/);
    // C3 : erreurs surch > 0 sans base ES : OPEN (on ne sait pas si ES les aurait vues).
    const erreurs = surchargesB();
    const chargeErreurs = charge({ erreursSurch: 2 });
    erreurs.surcharges['load-surch.json'] = chargeErreurs.surch;
    const vErreurs = await verdictSur(join(dossier, 'erreurs'), ['b'], erreurs);
    assert.equal(controle(vErreurs.verdict, 'b', 'C3', 'recherche_load-surch.json').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : G0 — un steal au-delà du seuil dans une phase mesurée échoue toujours, hors mesure il est rapporté', async () => {
  const dossier = dossierTemporaire('verdict-campagne-g0-');
  try {
    // Phase non mesurée avec beaucoup d'échantillons (idle) : rapportée.
    const idle = memoireDefaut();
    idle.hote.idle = { echantillons: 147, duree_s: 296.7, steal_p95: 14, steal_max: 20, mem_disponible_min: 8 * 1024 * MIB, swap_utilise_max: 0, ecart_max_s: 2, ecart_hors_limite: false };
    const vIdle = await verdictSur(join(dossier, 'idle'), ['a'], { surcharges: { 'memoire.json': idle } });
    assert.equal(porte(vIdle.verdict, 'a', 'G0').statut, 'PASS');
    assert.equal(controle(vIdle.verdict, 'a', 'G0', 'steal_idle').statut, 'RAPPORTE');
    // Phase mesurée à un seul échantillon : rapportée (pas de p95).
    const seul = memoireDefaut();
    seul.hote['es-squeeze'] = { echantillons: 1, duree_s: 0, steal_p95: 30, steal_max: 30, mem_disponible_min: 8 * 1024 * MIB, swap_utilise_max: 0, ecart_max_s: 0, ecart_hors_limite: false };
    const vSeul = await verdictSur(join(dossier, 'seul'), ['a'], { surcharges: { 'memoire.json': seul } });
    assert.equal(controle(vSeul.verdict, 'a', 'G0', 'steal_es-squeeze').statut, 'RAPPORTE');
    assert.equal(porte(vSeul.verdict, 'a', 'G0').statut, 'PASS');
    // Phase mesurée (B : es-start, ingestion) avec un p95 au-delà : FAIL.
    const mesuree = memoireDefaut();
    mesuree.hote['es-start'] = { echantillons: 1080, duree_s: 2180.8, steal_p95: 12, steal_max: 30, mem_disponible_min: 8 * 1024 * MIB, swap_utilise_max: 0, ecart_max_s: 2, ecart_hors_limite: false };
    const vMesuree = await verdictSur(join(dossier, 'mesuree'), ['a'], { surcharges: { 'memoire.json': mesuree } });
    assert.equal(controle(vMesuree.verdict, 'a', 'G0', 'steal_es-start').statut, 'FAIL');
    assert.equal(porte(vMesuree.verdict, 'a', 'G0').statut, 'FAIL');
    // Swap illimité (« max ») relu dans caps.json : FAIL, jamais NON_MESURE.
    const vSwap = await verdictSur(join(dossier, 'swap'), ['a'], {
      surcharges: { 'caps.json': { containers: [{ label: 'surch', container: 'bench-surch', memory_max: '4831838208', memory_swap_max: 'max' }, { label: 'es', container: 'bench-es', memory_max: '4831838208', memory_swap_max: '0' }] } },
    });
    assert.equal(controle(vSwap.verdict, 'a', 'G0', 'caps_surch_swap').statut, 'FAIL');
    assert.equal(controle(vSwap.verdict, 'a', 'C1', 'swap').statut, 'FAIL');
    assert.equal(controle(vSwap.verdict, 'a', 'G0', 'caps_es_swap').statut, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('campagne v1 : I2 prend l’octet de du, jamais une ventilation déclarée invalide', () => {
  const i2 = disqueIndex(REEL.fairAbEs, REEL.fairAbSurch);
  assert.equal(i2.es_disk_mib, 10243);
  assert.equal(i2.surch_disk_bytes, 9601 * MIB);
  assert.notEqual(i2.surch_disk_bytes, 17307222016);
  assert.match(i2.surch_ventilation.raison, /disk_ventilation_sum_16505_vs_du_9601/);
  const valide = disqueIndex(REEL.fairAbEs, { ...REEL.fairAbSurch, disk_ventilation_valid: true, disk_bytes_total: 10067275776 });
  assert.equal(valide.surch_ventilation.total_bytes, 10067275776);
});

// run-c : arbre de la VM C — grille par moteur (ES jusqu'à 512 MiB par
// dichotomie, surch 4608/3072/2560/2048/1536), plancher ES valide seulement si
// le cache a été vidé puis compté à chaque palier (protocol_id c-cache-charged-v1).
const squeezeC = (engine, etapes, { floor, arret, protocole = true, vidage = true } = {}) => ({
  schema: 'campaign-v1/squeeze',
  engine,
  mode: engine === 'es' ? 'bisect' : 'sequential',
  steps: etapes.map(([cap, status], index) => ({
    cap_mib: cap,
    heap_mib: cap / 2,
    status,
    errors: status === 'pass' ? 0 : 3,
    from: index === 0 ? 'load-leg' : 'squeeze',
    load: 'full',
    cache: { drop_applied: vidage, engines_running_at_drop: [], charged: true },
  })),
  floor_mib: floor,
  stopped_by: arret,
  ...(protocole ? { protocol_id: 'c-cache-charged-v1' } : {}),
  cache_protocol: { drop_applied_all: vidage, steps_with_engine_running_at_drop: 0 },
});
const ES_C = [[4608, 'pass'], [2560, 'fail'], [3584, 'pass'], [3072, 'pass']];
const SURCH_C = [[4608, 'pass'], [3072, 'pass'], [2560, 'pass'], [2048, 'pass'], [1536, 'pass']];

async function verdictC(dossier, surcharges, vms = 'c') {
  arbreExecution(join(dossier, 'c'), { surcharges });
  const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie'), `--vms=${vms}`]);
  const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
  const decision = readFileSync(join(dossier, 'sortie', 'decision.md'), 'utf8');
  return { run, verdict, decision };
}

test('run-c : arbre C décisif (--vms=c), plancher ES de la dichotomie valide, P3 décidé', async () => {
  const dossier = dossierTemporaire('verdict-c-');
  try {
    const { verdict, decision } = await verdictC(join(dossier, 'vert'), {
      'squeeze-es.json': squeezeC('es', ES_C, { floor: 3072, arret: 'fail' }),
      'squeeze-surch.json': squeezeC('surch', SURCH_C, { floor: 1536, arret: 'grid_end' }),
    });
    assert.deepEqual(verdict.executions.map((execution) => execution.nom), ['c', 'l3']);
    assert.ok(verdict.vms_valides.includes('c'), JSON.stringify(verdict.vms_invalides));
    const p3 = porte(verdict, 'c', 'P3');
    assert.equal(controle(verdict, 'c', 'P3', 'plancher_es').statut, 'PASS');
    assert.equal(controle(verdict, 'c', 'P3', 'plancher_es').valeur, 3072);
    assert.equal(controle(verdict, 'c', 'P3', 'plancher_surch').valeur, 1536);
    assert.equal(controle(verdict, 'c', 'P3', 'ratio_planchers').statut, 'PASS');
    assert.equal(controle(verdict, 'c', 'P3', 'grille_squeeze-es.json').statut, 'PASS');
    assert.equal(controle(verdict, 'c', 'P3', 'grille_squeeze-surch.json').statut, 'PASS');
    assert.equal(p3.statut, 'PASS');
    assert.deepEqual(p3.valeurs.protocole_es, { valide: true, protocol_id: 'c-cache-charged-v1' });
    for (const id of ['C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P4']) assert.notEqual(porte(verdict, 'c', id).statut, 'N/A', id);
    assert.match(decision, /\| Gate \| VM C \| L3 \(local\) \| Threshold \| Status \|/);
    assert.match(decision, /# surch 4a578ce \(image sha256:e6d4355b…\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c : échelle ES sans cache compté → plancher ES OPEN, borne prudente (plus haut cap servi)', async () => {
  const dossier = dossierTemporaire('verdict-c-proto-');
  try {
    const { verdict } = await verdictC(join(dossier, 'sans'), {
      'squeeze-es.json': squeezeC('es', ES_C, { floor: 3072, arret: 'fail', protocole: false }),
      'squeeze-surch.json': squeezeC('surch', SURCH_C, { floor: 1536, arret: 'grid_end' }),
    });
    const c = controle(verdict, 'c', 'P3', 'plancher_es');
    assert.equal(c.statut, 'OPEN');
    assert.match(c.raison, /floor not valid/);
    assert.equal(porte(verdict, 'c', 'P3').statut, 'OPEN');
    const vidage = await verdictC(join(dossier, 'vidage'), {
      'squeeze-es.json': squeezeC('es', ES_C, { floor: 3072, arret: 'fail', vidage: false }),
      'squeeze-surch.json': squeezeC('surch', SURCH_C, { floor: 1536, arret: 'grid_end' }),
    });
    assert.match(controle(vidage.verdict, 'c', 'P3', 'plancher_es').raison, /drop_caches/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c : vidage simulé (répétition DROP_CACHES_DRY=1) → plancher refusé même si drop_applied_all est vrai', async () => {
  const dossier = dossierTemporaire('verdict-c-simule-');
  try {
    const es = squeezeC('es', ES_C, { floor: 3072, arret: 'fail' });
    es.cache_protocol.steps_drop_simulated = 4;
    const { verdict } = await verdictC(join(dossier, 'simule'), {
      'squeeze-es.json': es,
      'squeeze-surch.json': squeezeC('surch', SURCH_C, { floor: 1536, arret: 'grid_end' }),
    });
    const c = controle(verdict, 'c', 'P3', 'plancher_es');
    assert.equal(c.statut, 'OPEN');
    assert.match(c.raison, /simulé/);
    assert.notEqual(porte(verdict, 'c', 'P3').statut, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c : échelle ES coupée par l’échéance → majorant valide = plus bas cap ES servi, FAIL par la borne', async () => {
  const dossier = dossierTemporaire('verdict-c-borne-');
  try {
    // surch échoue à 2560 (minorant 2560) ; ES a servi 3584 puis l'échéance a
    // coupé : besoin ES ≤ 3584 (cache compté) ⇒ R_mem > 2560/3584 = 0,714 > 0,5.
    const { verdict } = await verdictC(join(dossier, 'borne'), {
      'squeeze-es.json': squeezeC('es', [[4608, 'pass'], [3584, 'pass']], { floor: 3584, arret: 'deadline' }),
      'squeeze-surch.json': squeezeC('surch', [[4608, 'pass'], [3072, 'pass'], [2560, 'fail']], { floor: 3072, arret: 'fail' }),
    });
    const p3 = porte(verdict, 'c', 'P3');
    assert.equal(controle(verdict, 'c', 'P3', 'plancher_es').statut, 'OPEN');
    assert.equal(p3.valeurs.majorant_es_mib, 3584);
    assert.equal(p3.valeurs.minorant_surch_mib, 2560);
    assert.equal(controle(verdict, 'c', 'P3', 'ratio_planchers').statut, 'FAIL');
    assert.equal(p3.statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c : --vms invalide → sortie 2 ; sans --vms, les VM attendues restent a, b', async () => {
  const dossier = dossierTemporaire('verdict-c-vms-');
  try {
    const mauvais = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--vms=C!']);
    assert.equal(mauvais.status, 2);
    const criteres = JSON.parse(readFileSync(join(ICI, 'criteres.json'), 'utf8'));
    assert.deepEqual(criteres.vms, ['a', 'b', 'l3']);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('run-c (répétition L2) : snapshot-timing.json à 0 octet ne masque pas bytes_uploaded de surch', async () => {
  const { snapshotInformatif } = await import(join(ICI, 'verdict.mjs'));
  const snapshotC = { snapshot: { surch: { format: 'segments-v2', files_uploaded: 8, bytes_uploaded: 7374841, bytes_reused: 0 } } };
  let r = snapshotInformatif({ rapports: { 'snapshot-timing.json': { bytes: 0, wall_s: 0.2 }, 'snapshot.json': snapshotC } });
  assert.equal(r.bytes, 7374841);
  assert.match(r.source, /bytes_uploaded/);
  r = snapshotInformatif({ rapports: { 'snapshot-timing.json': { bytes: 42, wall_s: 0 }, 'snapshot.json': snapshotC } });
  assert.equal(r.bytes, 42, 'une taille non nulle de snapshot-timing.json reste prioritaire');
  r = snapshotInformatif({ rapports: { 'snapshot-timing.json': { bytes: 0, wall_s: 0.1 } } });
  assert.equal(r.bytes, 0, 'sans rapport surch, 0 est gardé tel quel');
});

// Bundle 19 (VM C, image M3) : gardes de run-c.sh rapportées dans G0, jamais
// décisives ; un écart devient un avertissement de decision.md.
test('G0 VM C : gardes run-c rapportées (réouverture, lecture seule, préfixes), écart = avertissement', () => {
  const sain = {
    rapports: {
      'surch-index-reopen.json': { status: 'ok', legs_ok: 6, legs_checked: 6, flagged_legs: [] },
      'surch-readonly.json': { status: 'ok', volume_legs_ok: 7, volume_legs: new Array(7).fill({}), flagged: [] },
      'corpus-guard.json': { ok: true },
      'corpus-guard-observed.json': { status: 'ok', out_of_bounds: [] },
    },
  };
  const controles = controlesGardesRunC(sain);
  assert.deepEqual(controles.map((controle) => controle.nom), ['surch_index_reopen', 'read_only_after_restore', 'date_prefix_guard']);
  assert.ok(controles.every((controle) => controle.statut === 'RAPPORTE' && controle.avertissement === undefined));
  const fautif = {
    rapports: {
      'surch-index-reopen.json': { status: 'flagged', legs_ok: 5, legs_checked: 6, flagged_legs: ['surch-restored'] },
      'surch-readonly.json': { status: 'flagged', volume_legs_ok: 6, volume_legs: new Array(7).fill({}), flagged: ['volume restored-parity: changed'] },
      'corpus-guard.json': { ok: true },
      'corpus-guard-observed.json': { status: 'flagged', out_of_bounds: [{ source: 'parity-surch', field: 'DATE_DECES', length: 7, n: 2 }] },
    },
  };
  const ecarts = controlesGardesRunC(fautif);
  assert.ok(ecarts.every((controle) => controle.statut === 'RAPPORTE' && controle.avertissement === true));
  assert.match(ecarts[0].raison, /surch-restored/);
  assert.match(ecarts[1].raison, /restored-parity/);
  assert.match(ecarts[2].raison, /DATE_DECES 7 car/);
  assert.deepEqual(controlesGardesRunC({ rapports: {} }), [], 'VM A/B : aucune garde run-c');
});

test('run-d (analysis-c F3) : C4 ne compte pas un flux de référence tronqué contre l’index restauré', () => {
  const compare = {
    ok: false,
    failures: [
      { id: 'agg_post_sex_lastname', category: 'flux.tronque', message: 'flux de référence tronqué' },
      { id: 'id_get', category: 'requete.chemin', message: '/deces/api/v1/id/A contre /deces/api/v1/id/B' },
      { id: 'agg_b', category: 'flux.tronque', message: 'flux surch tronqué' },
    ],
  };
  const { imputes, non_imputes } = ecartsRestaure(compare);
  assert.deepEqual(non_imputes.map((e) => e.id), ['agg_post_sex_lastname']);
  // Un flux surch tronqué reste imputé : seule la référence coupée excuse.
  assert.deepEqual(imputes.map((e) => e.id), ['id_get', 'agg_b']);
  const seul = ecartsRestaure({ ok: false, failures: [compare.failures[0]] });
  assert.equal(seul.imputes.length, 0);
  assert.equal(seul.non_imputes.length, 1);
  // analysis-d (F-c) : la forme porte aussi `latence` (vide ici).
  assert.deepEqual(ecartsRestaure(null), { imputes: [], non_imputes: [], latence: [] });
});

test('run-d : requêtes réelles résumées en comptes, jamais une porte', () => {
  const brute = { present: true, rapports: { 'realq-summary.json': { status: 'reported', coverage: { planned: 20, compared: 12 },
    classes: { unweighted: { identical: 7, tie_order: 2, tie_boundary: 1, order_diff: 1, set_diff: 0, total_only_diff: 1, agg_diff: 0, es_only_error: 0, surch_only_error: 0 } } } } };
  const r = resumeRealq(brute);
  // analysis-d (F-e) : sans ventilation par statut de production, les comptes 422 sont null (dits n/a).
  assert.deepEqual(r, { status: 'reported', compared: 12, planned: 20, identical: 7, tie_tolerant: 3, differences: 2, errors_one_side: 0, identical_prod_422: null, identical_prod_422_mixed: null });
  assert.equal(resumeRealq({ present: true, rapports: { 'realq-summary.json': { status: 'not_run' } } }).status, 'not_run');
  assert.equal(resumeRealq({ present: false }), null);
});

test('run-d : sonde de l’agrégat non borné rapportée dans « Not covered », jamais une porte', () => {
  const brute = { present: true, rapports: {
    'agg-sonde-es.json': { schema: 'campaign-v1/agg-sonde', complete: false, pages: 12, ms_per_page: 24800, cap_ms: 300000 },
    'agg-sonde-surch.json': { schema: 'campaign-v1/agg-sonde', complete: false, pages: 35, ms_per_page: 8500, cap_ms: 300000 } } };
  const r = resumeSondeAgg(brute);
  assert.deepEqual(r.es, { status: null, complete: false, pages: 12, ms_per_page: 24800, cap_ms: 300000 });
  assert.equal(resumeSondeAgg({ present: true, rapports: {} }), null);
  const criteres = JSON.parse(readFileSync(new URL('./criteres.json', import.meta.url), 'utf8'));
  const verdict = { reponse: 'OPEN', raisons: [], echecs: [], ouvertes: [], avertissements: [], vms_valides: ['d'], vms_invalides: [], vms_informatives: [],
    globalStatut: {}, memoire: {}, executions: [{ nom: 'd', present: true, gates: Object.fromEntries(['G0', 'C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4'].map((id) => [id, { statut: 'OPEN' }])), aggSonde: r, realq: null }] };
  const md = decisionMarkdown(verdict, { ...criteres, vms: ['d'] });
  assert.match(md, /Not covered \(VM D\): POST \/agg sex x lastName over the whole corpus/);
  assert.match(md, /ES 12 page\(s\) at 24800 ms\/page, surch 35 page\(s\) at 8500 ms\/page/);
});

// --- analysis-d : défauts de l'outillage du verdict vus sur la VM D ----------
//
// F-a palier de référence P3 (cap 10240 MiB), F-b index surch restauré (C1
// ingestion et P4 lus sur la VM qui a pris le snapshot), F-c délai client =
// latence, F-d P1 par forme (seuil inchangé), F-e requêtes réelles 422.

const CRITERES = JSON.parse(readFileSync(new URL('./criteres.json', import.meta.url), 'utf8'));
const SNAP_C = { snapshot: 'snap-20261209T030836Z-c', path: 'snap/c-20261209T030836Z-c' };
const squeezeD = (engine, etapes, options) => ({ ...squeezeC(engine, etapes, options), protocol_id: 'd-cache-charged-ref-v1' });
const ES_D = [[4608, 'pass'], [4096, 'pass'], [3584, 'fail']];
const SURCH_D = [[4608, 'pass'], [3072, 'pass'], [2048, 'pass'], [1792, 'fail']];

/** Mémoire de la VM D : un palier de référence surch au cap 10240 MiB. */
const memoireD = ({ capReference = 10240 * MIB, phaseRef = 'ref-surch-10240', oomReference = 0, cpusetReference = ['0'] } = {}) => {
  const memoire = memoireDefaut();
  const surch = memoire.conteneurs['bench-surch'];
  surch.phases[phaseRef] = { ...surch.phases['surch-load'], memory_max: [capReference], peak_max: capReference, cpuset: cpusetReference, oom_kill_delta: oomReference, oom_kill_fin: oomReference };
  surch.total.memory_max = [4831838208, capReference];
  surch.total.peak_max = capReference;
  surch.total.oom_kill_delta = oomReference;
  return memoire;
};

/** Arbre de la VM C (prend le snapshot) et de la VM D (le restaure, ne réingère pas surch). */
const optionsC = (extra = {}) => ({
  surcharges: {
    'squeeze-es.json': squeezeC('es', ES_C, { floor: 3072, arret: 'fail' }),
    'squeeze-surch.json': squeezeC('surch', SURCH_C, { floor: 1536, arret: 'grid_end' }),
    'snapshot-timing.json': { index: 'deces', snapshot: SNAP_C.snapshot, base_path: SNAP_C.path, bytes: 9614875508, wall_s: 122.9 },
    ...extra,
  },
});
const optionsD = (extra = {}, retraits = []) => ({
  retraits: ['bulk-surch.json', 'snapshot-timing.json', ...retraits],
  surcharges: {
    'memoire.json': memoireD(),
    'squeeze-es.json': squeezeD('es', ES_D, { floor: 4096, arret: 'fail' }),
    'squeeze-surch.json': squeezeD('surch', SURCH_D, { floor: 2048, arret: 'fail' }),
    'snap-source.json': { schema: 'campaign-v1/snap-source', path: SNAP_C.path, snapshot: SNAP_C.snapshot, surch_source: 'restore', status: 'ok' },
    ...extra,
  },
});

async function verdictArbres(dossier, arbres, vms) {
  for (const [vm, options] of Object.entries(arbres)) arbreExecution(join(dossier, vm), options);
  const run = await lancer(join(ICI, 'verdict.mjs'), ['--results', dossier, '--out', join(dossier, 'sortie'), `--vms=${vms}`]);
  const verdict = JSON.parse(readFileSync(join(dossier, 'sortie', 'verdict.json'), 'utf8'));
  const decision = readFileSync(join(dossier, 'sortie', 'decision.md'), 'utf8');
  return { run, verdict, decision };
}

test('analysis-d F-a : phaseReference ne reconnaît que ref-<moteur>-<cap> d’une grille de la VM, jamais sous le cap de service', () => {
  assert.deepEqual(phaseReference('ref-surch-10240', CRITERES, 'd'), { moteur: 'surch', mib: 10240 });
  assert.deepEqual(phaseReference('ref-es-10240', CRITERES, 'd'), { moteur: 'es', mib: 10240 });
  assert.equal(phaseReference('ref-surch-10240', CRITERES, 'c'), null, 'grille de C sans 10240 : phase de service');
  assert.equal(phaseReference('ref-surch-12288', CRITERES, 'd'), null, 'cap hors grille : phase de service');
  assert.equal(phaseReference('ref-surch-2048', CRITERES, 'd'), null, 'sous le cap de service : jamais une référence');
  assert.equal(phaseReference('ref-surch-10240', CRITERES, null), null);
  assert.equal(phaseReference('squeeze-surch-1536', CRITERES, 'd'), null);
  assert.equal(phaseReference('surch-load', CRITERES, 'd'), null);
});

test('analysis-d F-a : G0 juge le palier de référence contre son cap déclaré, le cap de service reste exigé ailleurs', async () => {
  const dossier = dossierTemporaire('verdict-d-fa-');
  try {
    const ok = await verdictArbres(join(dossier, 'ok'), { d: optionsD() }, 'd');
    assert.equal(controle(ok.verdict, 'd', 'G0', 'caps_surch_memory').statut, 'PASS', JSON.stringify(controle(ok.verdict, 'd', 'G0', 'caps_surch_memory')));
    assert.deepEqual(controle(ok.verdict, 'd', 'G0', 'caps_surch_memory').valeur, [4831838208]);
    const ref = controle(ok.verdict, 'd', 'G0', 'caps_surch_memory_reference');
    assert.equal(ref.statut, 'PASS', JSON.stringify(ref));
    assert.equal(ref.valeur[0].phase, 'ref-surch-10240');
    assert.equal(porte(ok.verdict, 'd', 'G0').statut, 'PASS');
    // Même phase sur la VM C (grille sans 10240) : phase de service, FAIL comme avant.
    const c = await verdictArbres(join(dossier, 'c'), { c: { surcharges: { ...optionsC().surcharges, 'memoire.json': memoireD() } } }, 'c');
    assert.equal(controle(c.verdict, 'c', 'G0', 'caps_surch_memory').statut, 'FAIL');
    assert.equal(controle(c.verdict, 'c', 'G0', 'caps_surch_memory_reference').statut, undefined);
    // Palier nommé 10240 mais lu à 8192 MiB : FAIL (cap faux au palier de référence).
    const faux = await verdictArbres(join(dossier, 'faux'), { d: optionsD({ 'memoire.json': memoireD({ capReference: 8192 * MIB }) }) }, 'd');
    assert.equal(controle(faux.verdict, 'd', 'G0', 'caps_surch_memory_reference').statut, 'FAIL');
    assert.equal(porte(faux.verdict, 'd', 'G0').statut, 'FAIL');
    // Cap hors grille de D (12288) : la phase reste de service → FAIL.
    const hors = await verdictArbres(join(dossier, 'hors'), { d: optionsD({ 'memoire.json': memoireD({ phaseRef: 'ref-surch-12288', capReference: 12288 * MIB }) }) }, 'd');
    assert.equal(controle(hors.verdict, 'd', 'G0', 'caps_surch_memory').statut, 'FAIL');
    // Le palier de référence reste soumis au cap CPU (1 CPU).
    const cpu = await verdictArbres(join(dossier, 'cpu'), { d: optionsD({ 'memoire.json': memoireD({ cpusetReference: ['0-3'] }) }) }, 'd');
    assert.equal(controle(cpu.verdict, 'd', 'G0', 'caps_surch_cpu').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-a : un OOM au palier de référence est étiqueté à part et reste bloquant pour C1', async () => {
  const conteneurSurch = memoireD({ oomReference: 1 }).conteneurs['bench-surch'];
  const partage = repartirOomKill(conteneurSurch, CRITERES, 'd');
  assert.equal(partage.reference, 1);
  assert.equal(partage.service, 0);
  assert.deepEqual(partage.phases_par_groupe.reference, ['ref-surch-10240']);
  assert.ok(!partage.phases_par_groupe.service.includes('ref-surch-10240'));
  // Sur une VM sans 10240 dans sa grille : compté en service, comme avant.
  assert.equal(repartirOomKill(conteneurSurch, CRITERES, 'c').service, 1);
  const dossier = dossierTemporaire('verdict-d-fa-oom-');
  try {
    const { verdict } = await verdictArbres(dossier, { d: optionsD({ 'memoire.json': memoireD({ oomReference: 1 }) }) }, 'd');
    assert.equal(controle(verdict, 'd', 'C1', 'oom_kill').statut, 'PASS');
    assert.equal(controle(verdict, 'd', 'C1', 'oom_kill_reference').statut, 'FAIL');
    assert.equal(porte(verdict, 'd', 'C1').statut, 'FAIL');
    assert.doesNotMatch(controle(verdict, 'd', 'C1', 'oom_kill').preuve, /ref-surch-10240|squeeze/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-b : index surch restauré — C1 ingestion et P4 N-A sur D, décidés sur C (--vms=c,d)', async () => {
  const dossier = dossierTemporaire('verdict-d-fb-');
  try {
    const { verdict, decision } = await verdictArbres(join(dossier, 'vert'), { c: optionsC(), d: optionsD() }, 'c,d');
    const ingestion = controle(verdict, 'd', 'C1', 'ingestion');
    assert.equal(ingestion.statut, 'SANS_OBJET', JSON.stringify(ingestion));
    assert.equal(ingestion.source_vm, 'c');
    assert.equal(ingestion.statut_source, 'PASS');
    assert.equal(ingestion.valeur_source.count, 28917511);
    assert.match(ingestion.raison, /snap-20261209T030836Z-c/);
    assert.equal(porte(verdict, 'd', 'C1').statut, 'PASS');
    assert.equal(porte(verdict, 'd', 'P4').statut, 'SANS_OBJET');
    assert.equal(porte(verdict, 'd', 'P4').valeurs.ratio, null, 'aucun ratio inventé entre deux VM');
    assert.equal(porte(verdict, 'd', 'P4').valeurs.source_vm, 'c');
    assert.equal(verdict.globalStatut.P4, porte(verdict, 'c', 'P4').statut);
    assert.equal(verdict.reponse, 'GO', JSON.stringify(verdict.raisons));
    assert.ok(verdict.raisons.some((raison) => /d : C1 ingestion et P4 lus sur c/.test(raison)));
    assert.match(decision, /\| P4 \| PASS \| — \|/);
    // P4 en échec sur C : seule VM qui le mesure → NO-GO de la cible, sans double compte.
    const lent = await verdictArbres(join(dossier, 'lent'), { c: optionsC({ 'bulk-surch.json': bulk({ docsPerS: 15000 }) }), d: optionsD() }, 'c,d');
    assert.equal(porte(lent.verdict, 'c', 'P4').statut, 'FAIL');
    assert.equal(porte(lent.verdict, 'd', 'P4').statut, 'SANS_OBJET');
    assert.equal(lent.verdict.globalStatut.P4, 'FAIL');
    assert.equal(lent.verdict.reponse, 'NO-GO');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-b : C absente, invalide ou autre snapshot → C1 ingestion et P4 OPEN sur D, jamais GO', async () => {
  const dossier = dossierTemporaire('verdict-d-fb-open-');
  try {
    const seule = await verdictArbres(join(dossier, 'seule'), { d: optionsD() }, 'd');
    const ingestion = controle(seule.verdict, 'd', 'C1', 'ingestion');
    assert.equal(ingestion.statut, 'OPEN');
    assert.match(ingestion.raison, /exécution c \(qui a pris ce snapshot\) absente de ce verdict/);
    assert.equal(porte(seule.verdict, 'd', 'P4').statut, 'OPEN');
    assert.match(controle(seule.verdict, 'd', 'P4', 'ingestion_surch').raison, /absente de ce verdict/);
    assert.equal(seule.verdict.reponse, 'INCONCLUSIVE');
    // C présente mais son snapshot n'est pas celui restauré sur D.
    const autre = await verdictArbres(join(dossier, 'autre'), { c: optionsC({ 'snapshot-timing.json': { snapshot: 'snap-autre-c', base_path: 'snap/autre-c', bytes: 1, wall_s: 1 } }), d: optionsD() }, 'c,d');
    assert.equal(controle(autre.verdict, 'd', 'C1', 'ingestion').statut, 'OPEN');
    assert.equal(porte(autre.verdict, 'd', 'P4').statut, 'OPEN');
    // C présente, bon snapshot, mais G0 en échec : sa mesure ne fait pas foi.
    const memoireInvalide = memoireDefaut();
    memoireInvalide.hote['es-load'].steal_p95 = 30;
    const invalide = await verdictArbres(join(dossier, 'invalide'), { c: optionsC({ 'memoire.json': memoireInvalide }), d: optionsD() }, 'c,d');
    assert.equal(porte(invalide.verdict, 'c', 'G0').statut, 'FAIL');
    assert.match(controle(invalide.verdict, 'd', 'C1', 'ingestion').raison, /G0 FAIL/);
    assert.notEqual(invalide.verdict.reponse, 'GO');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-b : sourceIngestionRestauree — repli (surch ingéré sur place) ou statut non « restore » : jugé sur place', () => {
  const brute = (rapports) => ({ present: true, rapports, fairAb: {} });
  const snap = { surch_source: 'restore', snapshot: SNAP_C.snapshot, path: SNAP_C.path };
  assert.deepEqual(sourceIngestionRestauree(brute({ 'snap-source.json': snap })), { snapshot: SNAP_C.snapshot, path: SNAP_C.path, vm_indice: 'c' });
  assert.equal(sourceIngestionRestauree(brute({ 'snap-source.json': snap, 'bulk-surch.json': bulk() })), null);
  assert.equal(sourceIngestionRestauree(brute({ 'snap-source.json': { ...snap, surch_source: 'ingest' } })), null);
  assert.equal(sourceIngestionRestauree(brute({})), null);
  assert.equal(sourceIngestionRestauree({ present: false }), null);
});

test('analysis-d F-c : un délai client côté surch (référence complète) est une latence, pas un écart de contenu', () => {
  const failure = { id: 'agg_post_sex_lastname_day', kind: 'agg', ok: false, category: 'flux.tronque', message: 'flux surch tronqué' };
  const resume = { causes: { ecartEsSurch: [{ id: failure.id, category: failure.category, message: failure.message }], defautIdentique: [], coherenceIdentique: [], coherenceDivergente: [] } };
  const parite = { ok: false, failures: [failure] };
  const captures = {
    reference: { cases: [{ id: failure.id, status: 200, ms: 4774 }] },
    surch: { cases: [{ id: failure.id, status: 0, ms: 120002, truncated: true, note: 'délai dépassé' }] },
  };
  const ecarts = ecartsParite(parite, resume, null, captures);
  assert.equal(ecarts.imputes.length, 0);
  assert.equal(ecarts.latence.length, 1);
  assert.deepEqual({ ms: ecarts.latence[0].ms, timeout_ms: ecarts.latence[0].timeout_ms, reference_ms: ecarts.latence[0].reference_ms, reclasse_depuis: ecarts.latence[0].reclasse_depuis }, { ms: 120002, timeout_ms: 120000, reference_ms: 4774, reclasse_depuis: 'flux.tronque' });
  // Sans captures relues, l'écart reste imputé (rien n'est excusé sans preuve).
  assert.equal(ecartsParite(parite, resume, null).imputes.length, 1);
  // Délai explicite du cas (300 s) non atteint : flux coupé avant le délai → imputé.
  const explicite = { ...captures, surch: { cases: [{ ...captures.surch.cases[0], timeoutMs: 300000 }] } };
  assert.equal(ecartsParite(parite, resume, null, explicite).imputes.length, 1);
  // Atteint : latence, délai explicite.
  const atteint = { ...captures, surch: { cases: [{ ...captures.surch.cases[0], timeoutMs: 300000, ms: 300004 }] } };
  assert.equal(ecartsParite(parite, resume, null, atteint).latence[0].delai_explicite, true);
  // Connexion coupée (moteur tué) : un plantage, pas une latence → imputé.
  const coupe = { ...captures, surch: { cases: [{ ...captures.surch.cases[0], note: 'fetch failed' }] } };
  assert.equal(ecartsParite(parite, resume, null, coupe).imputes.length, 1);
  // Référence elle aussi coupée : pas une latence surch (règle d'avant, côté ES).
  const deuxCotes = { ...captures, reference: { cases: [{ id: failure.id, status: 0, ms: 120001, truncated: true, note: 'délai dépassé' }] } };
  assert.equal(ecartsParite(parite, resume, null, deuxCotes).imputes.length, 1);
  // Catégorie `latence` posée par compare.mjs : reconnue sans capture.
  assert.equal(latenceDe({ id: 'x', category: 'latence', message: 'm', latence: { ms: 1, timeout_ms: 1 } }).category, 'latence');
  // Flux de RÉFÉRENCE tronqué : jamais une latence surch, règle d'avant (non imputé).
  assert.equal(latenceDe({ id: 'x', category: 'flux.tronque', message: 'flux de référence tronqué' }, captures), null);
  const voieRepli = ecartsParite({ ok: false, failures: [{ ...failure, category: 'flux.tronque', message: 'flux de référence tronqué' }] }, null, null, captures);
  assert.equal(voieRepli.non_imputes.length, 1);
  assert.equal(voieRepli.latence.length, 0);
});

test('analysis-d F-c : C2 en latence seule est OPEN (jamais PASS) ; un vrai écart de contenu à côté reste FAIL ; C4 lit la catégorie latence', async () => {
  const dossier = dossierTemporaire('verdict-d-fc-');
  try {
    const id = 'agg_post_sex_lastname_day';
    const parite = { 'api-full/parite.json': { ok: false, failures: [{ id, kind: 'agg', ok: false, category: 'flux.tronque', message: 'flux surch tronqué' }] },
      'api-full/resume.json': { ok: false, journaux: { ok: true, collecte: [] }, causes: { ecartEsSurch: [{ id, category: 'flux.tronque', message: 'flux surch tronqué' }], defautIdentique: [], coherenceIdentique: [], coherenceDivergente: [] } },
      'api-full/es-1/capture.json': { stack: 'es', cases: [{ id, status: 200, ms: 4774 }] },
      'api-full/surch/capture.json': { stack: 'surch', cases: [{ id, status: 0, ms: 120002, truncated: true, note: 'délai dépassé' }] } };
    const lent = await verdictArbres(join(dossier, 'lent'), { d: optionsD(parite) }, 'd');
    assert.equal(controle(lent.verdict, 'd', 'C2', 'es_vs_surch').statut, 'OPEN');
    const ctl = controle(lent.verdict, 'd', 'C2', 'latence');
    assert.equal(ctl.statut, 'OPEN');
    assert.equal(ctl.details[0].id, id);
    assert.match(ctl.raison, /120002 ms ≥ 120000 ms/);
    assert.equal(porte(lent.verdict, 'd', 'C2').statut, 'OPEN');
    // Un vrai écart de contenu en plus : FAIL.
    const mixte = structuredClone(parite);
    mixte['api-full/parite.json'].failures.push({ id: 'search_q_get', kind: 'search', ok: false, category: 'corps.octet', message: 'corps différent' });
    mixte['api-full/resume.json'].causes.ecartEsSurch.push({ id: 'search_q_get', category: 'corps.octet', message: 'corps différent' });
    const vMixte = await verdictArbres(join(dossier, 'mixte'), { d: optionsD(mixte) }, 'd');
    assert.equal(controle(vMixte.verdict, 'd', 'C2', 'es_vs_surch').statut, 'FAIL');
    assert.equal(controle(vMixte.verdict, 'd', 'C2', 'es_vs_surch').valeur, 1);
    assert.equal(controle(vMixte.verdict, 'd', 'C2', 'latence').statut, 'OPEN');
    // C4 : la catégorie `latence` de compare.mjs → parité restaurée OPEN, latence rapportée.
    const restaure = await verdictArbres(join(dossier, 'restaure'), { d: optionsD({ 'api-restored/compare.json': { ok: false, failures: [{ id, kind: 'agg', ok: false, category: 'latence', message: 'délai', latence: { ms: 300004, timeout_ms: 300000, delai_explicite: true, reference_status: 200, reference_ms: 141 } }] } }) }, 'd');
    assert.equal(controle(restaure.verdict, 'd', 'C4', 'parite_restaure').statut, 'OPEN');
    assert.equal(controle(restaure.verdict, 'd', 'C4', 'latence').statut, 'OPEN');
    assert.equal(porte(restaure.verdict, 'd', 'C4').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-d : P1 par forme garde le seuil de 100 échantillons ; 50 par forme → OPEN, dit tel quel', async () => {
  assert.equal(CRITERES.p1.formes_min_echantillons, 100);
  assert.deepEqual(Object.keys(CRITERES.p1).filter((cle) => /vm|role|alternative/i.test(cle)), [], 'aucune alternative par VM dans criteres.json');
  const dossier = dossierTemporaire('verdict-d-fd-');
  try {
    const formes = { q: { es: 100, surch: 50, count: 50 }, agg: { es: 50, surch: 20, count: 50 } };
    const charges = charge({ formes });
    const { verdict } = await verdictArbres(dossier, { d: optionsD({ 'load-es.json': charges.es, 'load-surch.json': charges.surch }) }, 'd');
    const ctl = controle(verdict, 'd', 'P1', 'ratio_par_forme');
    assert.equal(ctl.statut, 'OPEN');
    assert.deepEqual(ctl.valeur, { formes_communes: 2, echantillons_max_par_forme: 50 });
    assert.match(ctl.raison, /au plus 50 échantillon\(s\) par forme \(< 100\)/);
    assert.equal(porte(verdict, 'd', 'P1').statut, 'OPEN');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('analysis-d F-e : requêtes réelles — « identical » sur des corps rejetés en 422 par la production, comptes seulement', () => {
  const vide = { identical: 0, tie_order: 0 };
  const brute = { present: true, rapports: { 'realq-summary.json': { status: 'reported', coverage: { planned: 20, compared: 12 },
    classes: { unweighted: { identical: 9, tie_order: 2, tie_boundary: 1 } },
    classes_by_prod_status: { 200: { ...vide, identical: 2 }, 422: { ...vide, identical: 6 }, '200+422': { ...vide, identical: 1 }, '200+422+null': { ...vide, identical: 0 }, null: vide } } } };
  const r = resumeRealq(brute);
  assert.equal(r.identical, 9);
  assert.equal(r.identical_prod_422, 6);
  assert.equal(r.identical_prod_422_mixed, 1);
  const verdict = { reponse: 'NO-GO', raisons: [], echecs: [], ouvertes: [], avertissements: [], vms_valides: ['d'], vms_invalides: [], vms_informatives: [],
    globalStatut: {}, memoire: {}, executions: [{ nom: 'd', present: true, gates: Object.fromEntries(['G0', 'C1', 'C2', 'C3', 'C4', 'P1', 'P2', 'P3', 'P4'].map((id) => [id, { statut: 'OPEN' }])), aggSonde: null, realq: r }] };
  const md = decisionMarkdown(verdict, { ...CRITERES, vms: ['d'] });
  assert.match(md, /9 identical \(of which 6 on bodies production rejected with 422, 1 on bodies production answered with 422 and another status\)/);
  // Sans ventilation : dit n/a, jamais 0.
  const sans = { ...verdict, executions: [{ ...verdict.executions[0], realq: { ...r, identical_prod_422: null, identical_prod_422_mixed: null } }] };
  assert.match(decisionMarkdown(sans, { ...CRITERES, vms: ['d'] }), /9 identical \(422 breakdown n\/a\)/);
});

test('analysis-d F-a : I5 lit le pic mémoire hors palier de référence (pas un pic à 10240 MiB face à un pic ES au cap de service)', () => {
  const surch = memoireD().conteneurs['bench-surch'];
  const pic = picMemoire(surch, CRITERES, 'd', 'surch');
  assert.equal(pic.source, 'phases hors palier de référence et hors étouffement');
  assert.ok(pic.valeur < 10240 * MIB, String(pic.valeur));
  // Sans palier de référence reconnu (VM C) : le total, comme avant.
  assert.deepEqual(picMemoire(surch, CRITERES, 'c', 'surch'), { valeur: 10240 * MIB, source: 'total' });
  assert.deepEqual(picMemoire(null, CRITERES, 'd', 'surch'), { valeur: null, source: null });
});

test('run-e : rôle e lu comme d (grille e, protocole e-cache-charged-ref-v1, palier de référence 10240)', async () => {
  const { protocoleEtouffement, plancherEncadre, normaliserEtouffement } = await import('./verdict.mjs');
  const criteres = JSON.parse(readFileSync(new URL('./criteres.json', import.meta.url), 'utf8'));
  assert.deepEqual(criteres.p3.grilles_par_vm.e.es, criteres.p3.grilles_par_vm.d.es);
  assert.deepEqual(criteres.p3.grilles_par_vm.e.surch, [10240, 4608, 3072, 2048, 1792, 1536]);
  assert.equal(phaseReference('ref-es-10240', criteres, 'e')?.mib, 10240);
  assert.equal(phaseReference('ref-surch-10240', criteres, 'e')?.mib, 10240);
  assert.equal(phaseReference('ref-surch-8192', criteres, 'e'), null);
  const cache = { drop_applied: true, drop_simulated: false, engines_running_at_drop: [], charged: true };
  const brut = { schema: 'campaign-v1/squeeze', protocol_id: 'e-cache-charged-ref-v1', floor_mib: 2048, stopped_by: 'slow',
    steps: [{ cap_mib: 10240, status: 'pass', from: 'reference', cache }, { cap_mib: 4608, status: 'pass', from: 'load-leg', cache },
      { cap_mib: 1792, status: 'slow', from: 'squeeze', cache }, { cap_mib: 2048, status: 'pass', from: 'squeeze', cache }],
    cache_protocol: { drop_applied_all: true, steps_drop_simulated: 0, steps_with_engine_running_at_drop: 0 } };
  assert.equal(protocoleEtouffement(brut, criteres.p3.plancher_valide.e.surch).ok, true);
  assert.equal(protocoleEtouffement({ ...brut, protocol_id: 'd-cache-charged-ref-v1' }, criteres.p3.plancher_valide.e.surch).ok, false);
  assert.equal(plancherEncadre(normaliserEtouffement(brut), criteres, criteres.p3.grilles_par_vm.e.surch).ok, true);
});

// --- T1 : NDJSON strict, codes de sortie nominaux, _count/digests/caps ------
const CRITERES_T1 = JSON.parse(readFileSync(new URL('./criteres.json', import.meta.url), 'utf8'));

test('T1 : parseNdjsonStrict localise la ligne malformée (fichier:ligne)', () => {
  assert.deepEqual(parseNdjsonStrict('{"a":1}\n\n{"b":2}\n', 'x.ndjson'), [{ a: 1 }, { b: 2 }]);
  assert.throws(() => parseNdjsonStrict('{"a":1}\n{bad}\n', 'x.ndjson'), /x\.ndjson: ligne 2 illisible/);
  assert.throws(() => parseNdjsonStrict('42\n', 'x.ndjson'), /x\.ndjson: ligne 1 illisible \(objet attendu\)/);
  assert.throws(() => parseNdjsonStrict('[1,2]\n', 'x.ndjson'), /ligne 1 illisible \(objet attendu\)/);
});

test('T1 : codes de sortie nominaux — constantes et CLI lecture/usage en 2', async () => {
  assert.deepEqual([EXIT_GO, EXIT_NO_GO, EXIT_READ_PARSE, EXIT_INCONCLUSIVE], [0, 1, 2, 3]);
  const sansArgs = await lancer(join(ICI, 'verdict.mjs'), []);
  assert.equal(sansArgs.status, EXIT_READ_PARSE, sansArgs.stderr);
  const dossier = dossierTemporaire('verdict-exit-');
  try {
    const criteresAbsents = await lancer(join(ICI, 'verdict.mjs'), [
      '--results', join(dossier, 'results'), '--criteres', join(dossier, 'absent.json'),
    ]);
    assert.equal(criteresAbsents.status, EXIT_READ_PARSE, criteresAbsents.stderr);
    assert.match(criteresAbsents.stderr, /critères illisibles/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('T1 : phases.ndjson malformé — preuve C1 OPEN localisée, jamais absorbée', async () => {
  const dossier = dossierTemporaire('verdict-ndjson-');
  try {
    const phases = [
      JSON.stringify({ t: '2026-12-07T10:00:00Z', phase: 'surch-load' }),
      '{ligne cassée',
      JSON.stringify({ t: '2026-12-07T11:00:00Z', phase: 'surch-squeeze-3072' }),
    ].join('\n') + '\n';
    const { verdict } = await verdictSur(dossier, ['a'], {
      surcharges: { 'phases.ndjson': phases, 'dmesg-oom.txt': REEL.dmesgA },
    });
    const ctl = controle(verdict, 'a', 'C1', 'preuves_ndjson');
    assert.equal(ctl.statut, 'OPEN', JSON.stringify(ctl));
    assert.match(ctl.raison, /phases\.ndjson: ligne 2 illisible/);
    const dossier2 = join(dossier, 'seul');
    mkdirSync(dossier2, { recursive: true });
    writeFileSync(join(dossier2, 'phases.ndjson'), phases);
    const relues = lirePhasesAvecErreurs(dossier2);
    assert.equal(relues.marqueurs.length, 2);
    assert.match(relues.erreurs[0], /phases\.ndjson: ligne 2 illisible/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('T1 : _count exact — flottant, négatif ou chaîne ne prouvent rien (OPEN)', () => {
  const releves = (count, expected) => ({ checks: [{ engine: 'es', when: 'apres', count, expected }] });
  assert.equal(controleComptes(releves(100, 100)).statut, 'PASS');
  assert.equal(controleComptes(releves(99, 100)).statut, 'FAIL');
  assert.equal(controleComptes(releves(1.5, 1.5)).statut, 'OPEN');
  assert.equal(controleComptes(releves(-1, -1)).statut, 'OPEN');
  assert.equal(controleComptes(releves('100', 100)).statut, 'OPEN');
  assert.equal(controleComptes(releves(100, null)).statut, 'OPEN');
});

test('T1 : digests d’images rapportés — forme et cohérence vérifiées par le verdict', () => {
  const digest = `sha256:${'e'.repeat(64)}`;
  const autre = `sha256:${'a'.repeat(64)}`;
  const image = (extras = {}) => ({
    schema: 'campaign-v1/surch-image',
    image_id: digest,
    repo_digests: [],
    pinned: { ref: `ghcr.io/rhanka/surch@${digest}`, digest, archive_config_digest: digest },
    identity: { id_matches_archive_config: true, id_or_repo_digest_matches_pin: true, revision_matches_commit: true },
    toggles: { all_containers_clean: true },
    ...extras,
  });
  assert.equal(controleDigestsImages(image()).statut, 'PASS');
  assert.equal(controleDigestsImages(null).statut, 'OPEN');
  assert.equal(controleDigestsImages({ schema: 'campaign-v1/surch-image', pinned: {}, identity: {} }).statut, 'OPEN');
  const malforme = image();
  malforme.pinned = { ...malforme.pinned, digest: 'sha256:xyz' };
  const malformeCtl = controleDigestsImages(malforme);
  assert.equal(malformeCtl.statut, 'FAIL');
  assert.match(malformeCtl.raison, /malformé/);
  const refAutre = image();
  refAutre.pinned = { ...refAutre.pinned, ref: `ghcr.io/rhanka/surch@${autre}` };
  assert.equal(controleDigestsImages(refAutre).statut, 'FAIL');
  const idAutre = image();
  idAutre.image_id = autre;
  idAutre.pinned = { ...idAutre.pinned, archive_config_digest: autre };
  const incoherent = controleDigestsImages(idAutre);
  assert.equal(incoherent.statut, 'FAIL');
  assert.match(incoherent.raison, /pinned\.digest/);
});

test('T1 : caps.json confronté — plafond différent FAIL, conforme PASS, repli sans sampler', async () => {
  const dossier = dossierTemporaire('verdict-caps-');
  try {
    const caps = (memoryMax, cpuset = '0') => ({
      containers: [
        { label: 'es', container: 'bench-es', memory_max: '4831838208', memory_swap_max: '0', cpuset_cpus_effective: '0', cpu_max: 'max 100000' },
        { label: 'surch', container: 'bench-surch', memory_max: memoryMax, memory_swap_max: '0', cpuset_cpus_effective: cpuset, cpu_max: '100000 100000' },
      ],
    });
    assert.equal(capsJsonDe({ rapports: { 'caps.json': caps('1') } }, CRITERES_T1, 'surch')[0].container, 'bench-surch');
    const conforme = await verdictSur(join(dossier, 'conforme'), ['a'], { surcharges: { 'caps.json': caps('4831838208') } });
    assert.equal(controle(conforme.verdict, 'a', 'G0', 'caps_surch_json').statut, 'PASS');
    const faux = await verdictSur(join(dossier, 'faux'), ['a'], { surcharges: { 'caps.json': caps('1073741824') } });
    const fauxCtl = controle(faux.verdict, 'a', 'G0', 'caps_surch_json');
    assert.equal(fauxCtl.statut, 'FAIL', JSON.stringify(fauxCtl));
    assert.equal(porte(faux.verdict, 'a', 'G0').statut, 'FAIL');
    // Sans conteneur sampler : caps.json porte seul les caps cpu/memory.
    const memoireVide = {
      schema: 'bench.memoire.v1', conteneurs: {},
      hote: { 'es-load': { echantillons: 60, steal_p95: 1, mem_disponible_min: 8 * 1024 * MIB } },
      ecart_max_observe_s: 1,
    };
    const repli = await verdictSur(join(dossier, 'repli'), ['a'], {
      surcharges: { 'memoire.json': memoireVide, 'caps.json': caps('4831838208') },
    });
    assert.equal(controle(repli.verdict, 'a', 'G0', 'caps_surch_cpu').statut, 'PASS');
    assert.equal(controle(repli.verdict, 'a', 'G0', 'caps_surch_memory').statut, 'PASS');
    assert.equal(controle(repli.verdict, 'a', 'G0', 'caps_es_memory').statut, 'PASS');
    const repliFaux = await verdictSur(join(dossier, 'repli-faux'), ['a'], {
      surcharges: { 'memoire.json': memoireVide, 'caps.json': caps('1073741824', '0-3') },
    });
    assert.equal(controle(repliFaux.verdict, 'a', 'G0', 'caps_surch_memory').statut, 'FAIL');
    assert.equal(controle(repliFaux.verdict, 'a', 'G0', 'caps_surch_cpu').statut, 'FAIL');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// --- T3 : app_cache delta=0 / os_page_cache, mot nu interdit ----------------

test('T3 : deltaAppCacheLeg lit les formes existantes (explicite, mesuré, avant/après)', () => {
  assert.equal(deltaAppCacheLeg({ app_cache_hit_delta: 0 }), 0);
  assert.equal(deltaAppCacheLeg({ request_cache_hit_delta: 3 }), 3);
  assert.equal(deltaAppCacheLeg({ measured_rounds_cache_hits: 0, before: 50, after: 99 }), 0);
  assert.equal(deltaAppCacheLeg({ before: 50, after: 53 }), 3);
  assert.equal(deltaAppCacheLeg({ before: 53, after: 50 }), null);
  assert.equal(deltaAppCacheLeg({
    before: { es_request_cache_hits: 10, query_cache_hits: 0 },
    after: { es_request_cache_hits: 10, query_cache_hits: 0 },
  }), 0);
  assert.equal(deltaAppCacheLeg({
    before: { request_cache_hits: 10 },
    after: { request_cache_hits: 12 },
  }), 2);
  assert.equal(deltaAppCacheLeg({}), null);
  assert.equal(deltaAppCacheLeg(null), null);
});

test('T3 : app_cache — delta 0 PASS (alias caches), delta compté avant/après FAIL', async () => {
  const criteres = { g0: { cache_hits_max: 0 } };
  const caches = (legs) => ({ schema: 'bench.cache-stats.v1', legs });
  const zero = controleAppCache(caches([
    { leg: 'es-load', measured: true, before: { es_request_cache_hits: 10 }, after: { es_request_cache_hits: 10 } },
    { leg: 'surch-load', measured: true, before: 7, after: 7 },
    { leg: 'surch-cache-on', measured: false, request_cache_hits: 640 },
  ]), criteres);
  assert.equal(zero.controle.nom, 'app_cache');
  assert.equal(zero.controle.statut, 'PASS');
  assert.equal(zero.controle.app_cache_delta_max, 0);
  assert.equal(zero.alias.nom, 'caches');
  assert.equal(zero.alias.statut, 'PASS');
  const trois = controleAppCache(caches([
    { leg: 'es-load', measured: true, before: 10, after: 13 },
  ]), criteres);
  assert.equal(trois.controle.statut, 'FAIL');
  assert.equal(trois.controle.valeur, 3);
  assert.equal(controleAppCache(null, criteres).controle.statut, 'OPEN');
  assert.equal(controleAppCache(caches([{ leg: 'x', measured: true }]), criteres).controle.statut, 'OPEN');
  // Via un arbre complet : les compteurs avant/après priment sur l'ancien champ.
  const dossier = dossierTemporaire('verdict-appcache-');
  try {
    const { verdict } = await verdictSur(dossier, ['a'], {
      surcharges: {
        'cache-stats.json': caches([
          { leg: 'es-load', engine: 'es', measured: true, before: 10, after: 10, source: 'leg-delta' },
          { leg: 'surch-load', engine: 'surch', measured: true, request_cache_hits: 0, source: 'driver-pass-probe' },
        ]),
      },
    });
    assert.equal(controle(verdict, 'a', 'G0', 'app_cache').statut, 'PASS');
    assert.equal(controle(verdict, 'a', 'G0', 'app_cache').app_cache_delta_max, 0);
    assert.equal(controle(verdict, 'a', 'G0', 'caches').statut, 'PASS');
    assert.equal(porte(verdict, 'a', 'G0').statut, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('T3 : os_page_cache — champ explicite jugé, absence rapportée sans bloquer', async () => {
  const execution = (legs) => ({ rapports: { 'cache-stats.json': { legs } } });
  assert.equal(controleCacheOs(execution([{ leg: 'es-load', os_page_cache_dropped: true }]), CRITERES_T1, 'a').statut, 'PASS');
  assert.equal(controleCacheOs(execution([{ leg: 'es-load', os_page_cache_dropped: false }]), CRITERES_T1, 'a').statut, 'FAIL');
  const rapporte = controleCacheOs(execution([{ leg: 'es-load', measured: true, request_cache_hits: 0 }]), CRITERES_T1, 'a');
  assert.equal(rapporte.statut, 'RAPPORTE');
  assert.match(rapporte.raison, /os_page_cache non relevé/);
  // VM sous protocole p3.plancher_valide (c) : le protocole d'étouffement décide.
  const dossier = dossierTemporaire('verdict-ospage-');
  try {
    const { verdict } = await verdictSur(dossier, ['a'], {});
    assert.equal(controle(verdict, 'a', 'G0', 'os_page_cache').statut, 'RAPPORTE');
    assert.equal(porte(verdict, 'a', 'G0').statut, 'PASS');
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('T3 : le verdict produit ne contient jamais le mot cache nu interdit', async () => {
  assert.equal(contientColdNu('passage cold nu'), true);
  assert.equal(contientColdNu('app_cache os_page_cache'), false);
  assert.equal(contientColdNu('drop_caches appliqué'), false);
  const dossier = dossierTemporaire('verdict-vocab-');
  try {
    const { verdict, decision } = await verdictSur(dossier, ['a'], {});
    assert.equal(contientColdNu(JSON.stringify(verdict)), false);
    assert.equal(contientColdNu(decision), false);
    assert.match(decision, /app_cache/);
    assert.match(decision, /os_page_cache/);
    assert.match(decision, /Cache \(closed vocabulary\)/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
