// sampler.test.mjs — contrat de lecture des lignes du sampler (B3).
// Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B3, done-check
// « node --test campaign/sampler.test.mjs rejette une ligne sans anon »).
//
// Le sampler est en Bash ; c'est donc `sampler.sh --check` qui porte le
// validateur, et ces tests l'exercent sur des fichiers fabriqués. Ils ne
// démarrent aucun conteneur : la recette avec saturation mémoire est
// `sampler.test.sh` (docker requis), celle-ci doit rester verte partout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dossierTemporaire } from '../chemins.mjs';
import { agreger } from './memoire.mjs';

const SAMPLER = new URL('./sampler.sh', import.meta.url).pathname;

const LIGNE_CONTENEUR = {
  kind: 'container',
  t: '2026-12-06T10:31:02.500Z',
  container: 'fairab-surch',
  phase: 'surch-load',
  mem_current: 3221225472,
  mem_peak: 3489660928,
  mem_max: 4831838208,
  anon: 3221225472,
  file: 134217728,
  shmem: 1048576,
  kernel: 8388608,
  oom: 0,
  oom_kill: 0,
  max_events: 0,
  psi_some_avg10: 0.11,
  psi_full_avg10: 0,
  cpu_usage_usec: 1234567890,
  cpu_throttled_usec: 456,
  cpuset: '0',
};

const LIGNE_HOTE = {
  kind: 'host',
  t: '2026-12-06T10:31:02.500Z',
  phase: 'surch-load',
  steal_ticks: 12345,
  steal_pct: 0.42,
  mem_available_kib: 6291456,
  swap_used_kib: 0,
  swap_free_kib: 4194304,
  swap_total_kib: 4194304,
};

function verifier(lignes) {
  const dossier = dossierTemporaire('sampler-test-');
  const fichier = join(dossier, 'sampler.ndjson');
  writeFileSync(fichier, `${lignes.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`);
  try {
    const sortie = execFileSync('bash', [SAMPLER, '--check', fichier], { encoding: 'utf8' });
    return { code: 0, sortie };
  } catch (erreur) {
    return { code: erreur.status, sortie: `${erreur.stdout || ''}${erreur.stderr || ''}` };
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
}

test('un fichier conforme (conteneur + hôte) passe', () => {
  const { code, sortie } = verifier([LIGNE_CONTENEUR, LIGNE_HOTE]);
  assert.equal(code, 0, sortie);
  assert.match(sortie, /2 lignes conformes/);
});

test('une ligne de conteneur sans anon est rejetée', () => {
  const sansAnon = { ...LIGNE_CONTENEUR };
  delete sansAnon.anon;
  const { code, sortie } = verifier([sansAnon, LIGNE_HOTE]);
  assert.equal(code, 1);
  assert.match(sortie, /champ absent anon/);
});

test('une ligne de conteneur sans cpuset est rejetée', () => {
  const sansCpuset = { ...LIGNE_CONTENEUR };
  delete sansCpuset.cpuset;
  const { code, sortie } = verifier([sansCpuset]);
  assert.equal(code, 1);
  assert.match(sortie, /champ absent cpuset/);
});

test('une ligne hôte sans mémoire disponible est rejetée', () => {
  const sansMemoire = { ...LIGNE_HOTE };
  delete sansMemoire.mem_available_kib;
  const { code, sortie } = verifier([sansMemoire]);
  assert.equal(code, 1);
  assert.match(sortie, /champ absent mem_available_kib/);
});

test('une ligne non JSON ou sans kind est rejetée', () => {
  const pasJson = verifier(['ceci n est pas du json']);
  assert.equal(pasJson.code, 1);
  assert.match(pasJson.sortie, /pas un objet JSON/);

  const sansKind = { ...LIGNE_CONTENEUR };
  delete sansKind.kind;
  const resultat = verifier([sansKind]);
  assert.equal(resultat.code, 1);
  assert.match(resultat.sortie, /kind inconnu/);
});

test('un fichier vide est rejeté', () => {
  const dossier = dossierTemporaire('sampler-vide-');
  const fichier = join(dossier, 'vide.ndjson');
  writeFileSync(fichier, '');
  try {
    execFileSync('bash', [SAMPLER, '--check', fichier], { encoding: 'utf8' });
    assert.fail('un fichier vide doit être rejeté');
  } catch (erreur) {
    assert.equal(erreur.status, 1);
    assert.match(`${erreur.stdout || ''}${erreur.stderr || ''}`, /fichier vide ou absent/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// exec-rehearsal : le contrat « ne pas renommer sans les deux côtés » n'était
// vérifié que d'un côté. Les lignes AU FORMAT EXACT de sampler.sh doivent donner
// à memoire.mjs ce que G0 lit : ligne d'hôte reconnue (steal, MemAvailable en
// octets), memory.max lu, horodatage `t` lu (écart d'échantillonnage).
test('memoire.mjs lit les lignes au format exact de sampler.sh (G0 : hôte, memory.max, écarts)', () => {
  const dossier = dossierTemporaire('sampler-memoire-');
  const fichier = join(dossier, 'sampler.ndjson');
  const a = { ...LIGNE_CONTENEUR, t: '2026-12-06T10:31:00.000Z' };
  const b = { ...LIGNE_CONTENEUR, t: '2026-12-06T10:31:02.000Z', anon: 3321225472 };
  const h1 = { ...LIGNE_HOTE, t: '2026-12-06T10:31:00.100Z' };
  const h2 = { ...LIGNE_HOTE, t: '2026-12-06T10:31:02.100Z', steal_pct: 1.5 };
  writeFileSync(fichier, `${[a, h1, b, h2].map((l) => JSON.stringify(l)).join('\n')}\n`);
  try {
    assert.equal(verifier([a, h1]).code, 0, 'les lignes du test sont conformes à --check');
    const rapport = agreger([fichier], { gapMaxS: 10, memDisponibleUnite: 'kio' });
    const phase = rapport.conteneurs['fairab-surch'].phases['surch-load'];
    assert.equal(phase.anon_max, 3321225472);
    assert.deepEqual(phase.memory_max.map(Number), [4831838208]);
    assert.deepEqual(phase.cpuset, ['0']);
    assert.ok(rapport.hote['surch-load'], `hôte groupé par phase : ${JSON.stringify(Object.keys(rapport.hote))}`);
    assert.equal(rapport.hote['surch-load'].mem_disponible_min, 6291456 * 1024);
    assert.equal(rapport.hote['surch-load'].steal_p95, 1.5);
    assert.equal(rapport.ecart_max_observe_s, 2);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// exec-rehearsal §8 (L2 attempt 7) : le VRAI sampler.sh est exécuté (`--once`)
// sur un cgroup factice (`CGROUP_ROOT`) avec un `docker` factice. Avant §8, un
// cgroup disparu pendant la lecture donnait une ligne à 0 et le cpuset « 0 ».
function passageSampler(prepare) {
  const dossier = dossierTemporaire('sampler-s8-');
  const racine = join(dossier, 'cgroup');
  const scope = join(racine, 'system.slice', 'docker-abc123.scope');
  const out = join(dossier, 'out');
  const bin = join(dossier, 'bin');
  mkdirSync(scope, { recursive: true });
  mkdirSync(out, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const fichiers = {
    'memory.max': '4831838208\n',
    'memory.current': '23355392\n',
    'memory.peak': '50192384\n',
    'memory.stat': 'anon 13713408\nfile 8888320\nshmem 0\nkernel 753664\n',
    'memory.events': 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n',
    'memory.pressure': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    'cpu.stat': 'usage_usec 1013381\nuser_usec 1\nsystem_usec 1\nthrottled_usec 0\n',
    'cpuset.cpus.effective': '31\n',
  };
  for (const [nom, contenu] of Object.entries(fichiers)) writeFileSync(join(scope, nom), contenu);
  writeFileSync(join(out, 'phase'), 'surch-load\n');
  writeFileSync(
    join(bin, 'docker'),
    '#!/usr/bin/env bash\ncase "$1" in\n  ps) case "$*" in *.ID*) printf "abc123 bench-surch\\nzzz999 autre-conteneur\\n" ;; *) printf "bench-surch\\nautre-conteneur\\n" ;; esac ;;\n  inspect) printf "abc123\\n" ;;\n  *) exit 1 ;;\nesac\n',
  );
  chmodSync(join(bin, 'docker'), 0o755);
  prepare({ scope, out });
  const run = spawnSync('bash', [SAMPLER, '--out', out, '--once'], {
    encoding: 'utf8',
    env: { ...process.env, CGROUP_ROOT: racine, PATH: `${bin}:${process.env.PATH}` },
  });
  const brut = readFileSync(join(out, 'sampler.ndjson'), 'utf8');
  const lignes = brut.split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne));
  const check = spawnSync('bash', [SAMPLER, '--check', join(out, 'sampler.ndjson')], { encoding: 'utf8' });
  return { dossier, out, run, lignes, check, conteneur: lignes.find((ligne) => ligne.kind === 'container'), hote: lignes.find((ligne) => ligne.kind === 'host') };
}

test('§8 sampler.sh : un cgroup qui disparaît pendant la lecture n’écrit aucune ligne (jamais cpuset "0", jamais des caps à 0)', () => {
  const nominal = passageSampler(() => {});
  try {
    assert.equal(nominal.run.status, 0, nominal.run.stderr);
    assert.equal(nominal.conteneur.cpuset, '31');
    assert.equal(nominal.conteneur.mem_max, 4831838208);
    assert.equal(nominal.conteneur.transition, '');
    assert.equal(nominal.check.status, 0, nominal.check.stdout);
  } finally {
    rmSync(nominal.dossier, { recursive: true, force: true });
  }
  // Le scope reste résolu (memory.stat lisible) mais ses autres fichiers
  // disparaissent : c'est le relevé L2 attempt 7 (« memory.max … No such file »).
  for (const disparus of [['memory.max', 'memory.current', 'cpuset.cpus.effective'], ['memory.events', 'cpu.stat']]) {
    const passage = passageSampler(({ scope }) => {
      for (const nom of disparus) unlinkSync(join(scope, nom));
    });
    try {
      assert.equal(passage.run.status, 0, passage.run.stderr);
      assert.equal(passage.conteneur, undefined, `aucune ligne de conteneur quand ${disparus.join(', ')} manquent : ${JSON.stringify(passage.conteneur)}`);
      assert.ok(passage.hote, 'la ligne d’hôte reste écrite (le pas est compté)');
      assert.match(passage.run.stderr, /bench-surch illisible/);
    } finally {
      rmSync(passage.dossier, { recursive: true, force: true });
    }
  }
  // Seul le cpuset manque : la ligne reste, son cpuset est inconnu (""), pas « 0 ».
  const sansCpuset = passageSampler(({ scope }) => unlinkSync(join(scope, 'cpuset.cpus.effective')));
  try {
    assert.equal(sansCpuset.conteneur.cpuset, '');
    assert.equal(sansCpuset.conteneur.mem_max, 4831838208);
  } finally {
    rmSync(sansCpuset.dossier, { recursive: true, force: true });
  }
});

test('§8 sampler.sh : un conteneur déclaré en transition porte `transition`, memoire.mjs le sort du cap de service ; « max » reste du JSON', () => {
  const marque = passageSampler(({ out }) => writeFileSync(join(out, 'transition'), 'bench-es start\nbench-surch restart\n'));
  try {
    assert.equal(marque.run.status, 0, marque.run.stderr);
    assert.equal(marque.conteneur.transition, 'restart');
    assert.equal(marque.hote.transition, 'bench-es:start bench-surch:restart');
    assert.equal(marque.check.status, 0, marque.check.stdout);
    const rapport = agreger([join(marque.out, 'sampler.ndjson')], { gapMaxS: 10, memDisponibleUnite: 'kio' });
    const phase = rapport.conteneurs['bench-surch'].phases['surch-load'];
    assert.deepEqual(phase.cpuset, [], 'aucun cpuset de service tiré d’un échantillon en transition');
    assert.deepEqual(phase.cpuset_transition, ['31']);
    assert.equal(phase.echantillons_transition, 1);
  } finally {
    rmSync(marque.dossier, { recursive: true, force: true });
  }
  // Un autre conteneur en transition ne marque pas celui-ci.
  const autre = passageSampler(({ out }) => writeFileSync(join(out, 'transition'), 'bench-es restart\n'));
  try {
    assert.equal(autre.conteneur.transition, '');
  } finally {
    rmSync(autre.dossier, { recursive: true, force: true });
  }
  // memory.max = « max » (conteneur sans cap) : JSON valide, valeur gardée.
  const sansCap = passageSampler(({ scope }) => writeFileSync(join(scope, 'memory.max'), 'max\n'));
  try {
    assert.equal(sansCap.conteneur.mem_max, 'max');
    const rapport = agreger([join(sansCap.out, 'sampler.ndjson')], { gapMaxS: 10, memDisponibleUnite: 'kio' });
    assert.deepEqual(rapport.conteneurs['bench-surch'].phases['surch-load'].memory_max, ['max']);
  } finally {
    rmSync(sansCap.dossier, { recursive: true, force: true });
  }
});

// exec-rehearsal §8 (L2 attempt 8) : un `docker inspect` bloqué 7,8 s pendant le
// `compose down` de la pile externe a fait un trou de 10,1 s (G0 FAIL hors
// transition). Le cache nom → cgroup vivait dans une substitution de commande :
// chaque passage rappelait docker. Ici le VRAI sampler.sh tourne en boucle avec
// un `docker` qui répond une fois puis BLOQUE 20 s à chaque appel : le pas de
// mesure doit rester celui de --interval, avec une ligne par conteneur et par pas.
test('§8 sampler.sh : un démon docker qui bloque ne retarde pas le pas de mesure (résolveur hors boucle)', () => {
  const dossier = dossierTemporaire('sampler-bloque-');
  try {
    const racine = join(dossier, 'cgroup');
    const scope = join(racine, 'system.slice', 'docker-abc123.scope');
    const out = join(dossier, 'out');
    const bin = join(dossier, 'bin');
    for (const chemin of [scope, out, bin]) mkdirSync(chemin, { recursive: true });
    const fichiers = {
      'memory.max': '4831838208\n',
      'memory.current': '23355392\n',
      'memory.stat': 'anon 13713408\nfile 8888320\nshmem 0\nkernel 753664\n',
      'memory.events': 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n',
      'cpu.stat': 'usage_usec 1013381\nthrottled_usec 0\n',
      'cpuset.cpus.effective': '31\n',
    };
    for (const [nom, contenu] of Object.entries(fichiers)) writeFileSync(join(scope, nom), contenu);
    writeFileSync(join(out, 'phase'), 'restored-parity\n');
    // Premier appel immédiat (démarrage), tous les suivants bloquent 20 s.
    writeFileSync(
      join(bin, 'docker'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(dossier, 'docker.calls')}"\nif [ -e "${join(dossier, 'premier-fait')}" ]; then sleep 20; fi\n: > "${join(dossier, 'premier-fait')}"\ncase "$1" in\n  ps) case "$*" in *.ID*) printf 'abc123 bench-surch\\n' ;; *) printf 'bench-surch\\n' ;; esac ;;\n  inspect) printf 'abc123\\n' ;;\nesac\n`,
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const debut = Date.now();
    const run = spawnSync('bash', [SAMPLER, '--out', out, '--interval', '0.2', '--ticks', '10'], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, CGROUP_ROOT: racine, PATH: `${bin}:${process.env.PATH}`, RESOLVE_TIMEOUT_S: '30' },
    });
    const dureeS = (Date.now() - debut) / 1000;
    assert.equal(run.error, undefined, `le sampler a dépassé 15 s (${dureeS} s) : ${run.error?.message ?? ''}`);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(dureeS < 8, `10 pas de 0,2 s en ${dureeS} s`);
    const lignes = readFileSync(join(out, 'sampler.ndjson'), 'utf8').split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne));
    const conteneur = lignes.filter((ligne) => ligne.kind === 'container');
    assert.equal(conteneur.length, 10, 'une ligne de bench-surch à chaque pas, docker bloqué ou non');
    assert.equal(lignes.filter((ligne) => ligne.kind === 'host').length, 10);
    const instants = conteneur.map((ligne) => Date.parse(ligne.t));
    const ecartMax = Math.max(...instants.slice(1).map((t, i) => (t - instants[i]) / 1000));
    assert.ok(ecartMax < 2, `écart max entre deux lignes de bench-surch : ${ecartMax} s`);
    assert.ok(conteneur.every((ligne) => ligne.cpuset === '31' && ligne.mem_max === 4831838208));
    // Le cgroup est lu par id : aucun `docker inspect` par conteneur et par pas.
    const appels = readFileSync(join(dossier, 'docker.calls'), 'utf8').split('\n').filter(Boolean);
    assert.equal(appels.filter((appel) => appel.startsWith('inspect')).length, 0, appels.join(' | '));
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('§8 sampler.sh : un conteneur recréé est retrouvé par son nouvel id au rafraîchissement suivant ; l’arrêt tue le résolveur', async () => {
  const dossier = dossierTemporaire('sampler-recree-');
  try {
    const racine = join(dossier, 'cgroup');
    const out = join(dossier, 'out');
    const bin = join(dossier, 'bin');
    const ecrireScope = (id) => {
      const scope = join(racine, 'system.slice', `docker-${id}.scope`);
      mkdirSync(scope, { recursive: true });
      writeFileSync(join(scope, 'memory.max'), '4831838208\n');
      writeFileSync(join(scope, 'memory.current'), '1\n');
      writeFileSync(join(scope, 'memory.stat'), 'anon 1\nfile 0\nshmem 0\nkernel 0\n');
      writeFileSync(join(scope, 'memory.events'), 'oom 0\noom_kill 0\nmax 0\n');
      writeFileSync(join(scope, 'cpu.stat'), 'usage_usec 1\nthrottled_usec 0\n');
      writeFileSync(join(scope, 'cpuset.cpus.effective'), '31\n');
      return scope;
    };
    mkdirSync(out, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const ancien = ecrireScope('aaa111');
    writeFileSync(join(dossier, 'id'), 'aaa111\n');
    writeFileSync(
      join(bin, 'docker'),
      `#!/usr/bin/env bash\ncase "$1" in ps) printf '%s bench-surch\\n' "$(cat "${join(dossier, 'id')}")" ;; esac\n`,
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const enfant = spawn('bash', [SAMPLER, '--out', out, '--interval', '0.2'], {
      env: { ...process.env, CGROUP_ROOT: racine, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let journal = '';
    enfant.stderr.on('data', (morceau) => { journal += morceau; });
    const attendre = (ms) => new Promise((resoudre) => setTimeout(resoudre, ms));
    const fin = new Promise((resoudre) => enfant.on('exit', (code, signal) => resoudre({ code, signal })));
    await attendre(1200);
    // Recréation : l'ancien cgroup disparaît, un nouvel id apparaît.
    rmSync(ancien, { recursive: true, force: true });
    ecrireScope('bbb222');
    writeFileSync(join(dossier, 'id'), 'bbb222\n');
    await attendre(1500);
    writeFileSync(join(out, 'run', 'stop'), '');
    const sortie = await Promise.race([fin, attendre(5000).then(() => null)]);
    if (!sortie) enfant.kill('SIGKILL');
    await attendre(500);
    const lignes = readFileSync(join(out, 'sampler.ndjson'), 'utf8').split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne));
    const conteneur = lignes.filter((ligne) => ligne.kind === 'container');
    assert.ok(conteneur.length >= 6, `lignes de bench-surch : ${conteneur.length}`);
    assert.ok(conteneur.every((ligne) => ligne.cpuset === '31'), 'jamais de cpuset lu dans un cgroup disparu');
    assert.ok(readFileSync(join(out, 'run', 'sampler-ids'), 'utf8').startsWith('bbb222 bench-surch'), 'le résolveur a vu le nouvel id');
    assert.deepEqual(sortie, { code: 0, signal: null }, `le sampler s’arrête sur le marqueur stop (${journal.slice(-300)})`);
    // Plus aucun processus du résolveur (il porte --out dans sa ligne de commande).
    const restants = spawnSync('pgrep', ['-f', `sampler.sh --out ${out}`], { encoding: 'utf8' }).stdout.trim();
    assert.equal(restants, '', `processus restants : ${restants}`);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

// Bundle 19 (image M3, mode disque) : `pgmajfault` de memory.stat est écrit par
// sampler.sh et agrégé par memoire.mjs en somme des hausses par phase ; un
// conteneur recréé dans la phase (compteur qui repart de 0) compte sa valeur.
test('pgmajfault : delta par phase, conteneur recréé compris, total par conteneur', () => {
  const dossier = dossierTemporaire('sampler-pgmajfault-');
  const fichier = join(dossier, 'sampler.ndjson');
  const ligne = (t, phase, pgmajfault) => ({ ...LIGNE_CONTENEUR, t: `2026-12-06T10:31:0${t}.000Z`, phase, pgmajfault });
  const lignes = [ligne(0, 'surch-load', 100), ligne(2, 'surch-load', 160), ligne(4, 'surch-load', 7), ligne(6, 'surch-load', 10), ligne(8, 'squeeze-surch-1536', 50)];
  writeFileSync(fichier, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n`);
  try {
    assert.equal(verifier([lignes[0]]).code, 0, 'une ligne portant pgmajfault reste conforme à --check');
    const rapport = agreger([fichier], { gapMaxS: 10, memDisponibleUnite: 'kio' });
    const conteneur = rapport.conteneurs['fairab-surch'];
    assert.equal(conteneur.phases['surch-load'].pgmajfault_delta, 60 + 7 + 3);
    assert.equal(conteneur.phases['surch-load'].pgmajfault_fin, 10);
    assert.equal(conteneur.phases['squeeze-surch-1536'].pgmajfault_delta, 0);
    assert.equal(conteneur.total.pgmajfault_delta, 70);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test('sampler.sh écrit pgmajfault (memory.stat) sur chaque ligne de conteneur', () => {
  const source = readFileSync(SAMPLER, 'utf8');
  assert.match(source, /pgmajfault\) pgmajfault=\$v ;;/);
  assert.match(source, /"pgmajfault":%s\}/);
});
