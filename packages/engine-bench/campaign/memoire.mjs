#!/usr/bin/env node
// Agrégation mémoire du sampler (tâche B11 du plan `global-campaign-v1.md`).
//
//   node campaign/memoire.mjs --sampler "$OUT/run" --out "$OUT/memoire.json" [--gap-max-s 10]
//
// `--sampler` accepte un fichier NDJSON ou un répertoire (tous ses `*.ndjson`
// sont lus, récursivement). Le sampler (tâche B3) écrit une ligne par conteneur
// et par pas de 2 s, plus une ligne d'hôte par pas ; ce module en tire, **par
// conteneur et par phase** : anon max et p95, `memory.current` max, `file` max,
// `memory.peak`, delta de `oom_kill`, PSI full max, et les trous
// d'échantillonnage (écart maximal entre deux pas consécutifs).
//
// Tolérance de lecture assumée : le format exact du sampler est écrit dans la
// même vague par une autre voie. Les champs sont donc lus par liste de noms
// équivalents (voir `LECTURES`) et la provenance retenue est écrite dans
// `provenance` — jamais devinée en silence. Une ligne d'hôte est reconnue à
// l'absence de nom de conteneur et à la présence d'un champ d'hôte (`steal`,
// `MemAvailable`, `swap_used`).
//
// L'`anon` est la mémoire non récupérable du cgroup (`memory.stat.anon`) :
// c'est la mesure de P3 (`R_mem`), et le seul chiffre comparable au tas ES
// (`Xms = Xmx`). Le `memory.peak` inclut le cache de pages : il est rapporté,
// il ne décide pas.
//
// Sortie : 0 si au moins un conteneur a un `anon` lisible, 1 si aucun (P3 ne
// peut pas être calculé), 2 en cas d'erreur d'usage.
//
// Transitions (exec-rehearsal §8, L2 attempt 7 : G0 FAIL sans écart de cap) :
//   - un échantillon de conteneur marqué `transition` (le runner redémarrait,
//     arrêtait ou recréait CE conteneur) ne nourrit pas le cap de service : son
//     `memory.max` et son cpuset vont dans `memory_max_transition` /
//     `cpuset_transition`, rapportés à part ;
//   - un échantillon à `memory.max` = 0 est un cgroup disparu pendant la
//     lecture (ancien sampler) : il est écarté et compté (`echantillons_vides`) ;
//   - un écart d'échantillonnage au-delà de `--gap-max-s` est classé : il est
//     « en transition » quand ses deux bouts tombent dans des paliers
//     d'étouffement, ou quand les fenêtres déclarées par le runner
//     (`--transitions transitions.ndjson`, événements begin/end) en couvrent
//     tout sauf au plus `--gap-max-s` secondes. `ecart_max_hors_transition_s`
//     est la valeur que G0 compare au seuil ; les écarts en transition sont
//     rapportés (`ecarts_longs`), jamais comptés.
//   La chronologie de l'hôte est lue d'un bout à l'autre (un écart à cheval sur
//   deux phases compte aussi) ; celle d'un conteneur, phase par phase (un
//   conteneur arrêté n'est pas un trou du sampler).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Noms équivalents, du plus probable au plus exotique. Un point désigne un
 * chemin imbriqué (`memory.stat.anon` → `ligne.memory.stat.anon`).
 */
// exec-rehearsal : les noms écrits par le VRAI sampler.sh (`t`, `mem_max`,
// `steal_pct`, `mem_available_kib`, `swap_used_kib`) manquaient. Sans eux, sur
// un arbre réel, aucune ligne d'hôte n'était reconnue (G0 steal et MemAvailable
// OPEN), `memory.max` restait illisible (caps OPEN) et aucun horodatage n'était
// lu (écarts d'échantillonnage OPEN). `mem_available_kib` est en kio : les
// runners passent `--mem-disponible-unite kio`.
export const LECTURES = {
  conteneur: ['container', 'conteneur', 'nom', 'name'],
  phase: ['phase', 'phase_name', 'etape'],
  horodatage: ['ts', 't', 'timestamp', 'time', 'horodatage', 'at'],
  anon: ['memory.stat.anon', 'anon', 'stat.anon', 'memory_stat_anon', 'mem_anon', 'memory.anon'],
  fichier: ['memory.stat.file', 'file', 'stat.file', 'memory_stat_file', 'mem_file', 'memory.file'],
  // analysis-a/b (campagne v1) : sampler.sh écrit `mem_current`, `mem_peak`,
  // `psi_full_avg10` et `psi_some_avg10` ; sans ces noms, `memory.current`,
  // `memory.peak` (I5) et la PSI restaient `null` sur les arbres réels.
  courant: ['memory.current', 'current', 'memory_current', 'mem_current', 'courant'],
  pic: ['memory.peak', 'peak', 'memory_peak', 'mem_peak', 'pic'],
  maximum: ['memory.max', 'max', 'memory_max', 'mem_max', 'maximum'],
  oom: ['memory.events.oom', 'oom', 'events.oom'],
  oom_kill: ['memory.events.oom_kill', 'oom_kill', 'events.oom_kill', 'events.oom_kill_count'],
  // Bundle 19 (image M3, mode disque) : défauts majeurs cumulés du cgroup
  // (`memory.stat.pgmajfault`) ; la mémoire se lit dans memory.stat, pas dans
  // les jauges de préfixes de surch (0 en mode disque).
  pgmajfault: ['memory.stat.pgmajfault', 'pgmajfault', 'stat.pgmajfault'],
  psi_plein: ['memory.pressure.full.avg10', 'psi_full', 'psi_full_avg10', 'pressure_full_avg10', 'memory_pressure_full_avg10'],
  psi_some: ['memory.pressure.some.avg10', 'psi_some', 'psi_some_avg10', 'pressure_some_avg10'],
  cpuset: ['cpuset.cpus.effective', 'cpuset', 'cpuset_cpus_effective', 'cpuset_cpus'],
  swap_max: ['memory.swap.max', 'swap_max', 'memory_swap_max'],
  // Champs d'hôte (ligne d'hôte, une par pas).
  steal: ['steal', 'steal_pct', 'cpu.steal', 'cpu_steal', 'proc_stat.steal'],
  mem_dispo: ['MemAvailable', 'mem_available', 'mem_available_kib', 'memavailable', 'mem_available_bytes'],
  swap_utilise: ['swap_used', 'swap_used_kib', 'swap', 'swap_used_bytes', 'SwapUsed'],
  // exec-rehearsal §8 : nature de la transition déclarée par le runner.
  transition: ['transition'],
};

/** Phase d'un palier d'étouffement (A : `<moteur>-squeeze-<cap>`, B : `squeeze-<moteur>-<cap>`). */
export const estPhaseEtouffement = (phase) => /squeeze/i.test(String(phase ?? ''));

const arrondi = (secondes) => Math.round(secondes * 10) / 10;

/** Valeur d'un chemin pointé, ou `undefined`. */
function chemin(objet, cle) {
  let courant = objet;
  for (const morceau of cle.split('.')) {
    if (courant === null || typeof courant !== 'object' || !(morceau in courant)) return undefined;
    courant = courant[morceau];
  }
  return courant;
}

/** Première valeur numérique trouvée parmi les noms équivalents. */
export function valeur(ligne, noms) {
  for (const nom of noms) {
    const brute = chemin(ligne, nom);
    if (brute === undefined || brute === null || brute === '') continue;
    const nombre = typeof brute === 'number' ? brute : Number(brute);
    if (Number.isFinite(nombre)) return { valeur: nombre, source: nom };
  }
  return undefined;
}

/**
 * Première valeur TEXTE (nom de conteneur, phase, cpuset) : `valeur` ne rend
 * que des nombres, un nom de conteneur y serait illisible.
 */
export function texte(ligne, noms) {
  for (const nom of noms) {
    const brute = chemin(ligne, nom);
    if (brute === undefined || brute === null || brute === '') continue;
    if (typeof brute === 'string') return { valeur: brute, source: nom };
    if (typeof brute === 'number') return { valeur: String(brute), source: nom };
  }
  return undefined;
}

/** Horodatage en millisecondes : ISO, secondes ou millisecondes epoch. */
export function instant(ligne) {
  const brut = texte(ligne, LECTURES.horodatage);
  if (!brut) return null;
  const nombre = Number(brut.valeur);
  if (Number.isFinite(nombre)) return nombre < 1e11 ? nombre * 1000 : nombre;
  const date = Date.parse(brut.valeur);
  return Number.isFinite(date) ? date : null;
}

export const estLigneHote = (ligne) =>
  Boolean(ligne) &&
  typeof ligne === 'object' &&
  texte(ligne, LECTURES.conteneur) === undefined &&
  [LECTURES.steal, LECTURES.mem_dispo, LECTURES.swap_utilise].some((noms) => valeur(ligne, noms) !== undefined);

function percentile(triees, centile) {
  if (triees.length === 0) return null;
  const rang = Math.min(triees.length - 1, Math.ceil((centile / 100) * triees.length) - 1);
  return Math.round(triees[rang] * 100) / 100;
}

/** Tous les fichiers NDJSON d'un chemin (fichier ou répertoire, récursif). */
export function fichiersNdjson(cheminCible) {
  const statut = statSync(cheminCible);
  if (statut.isFile()) return [cheminCible];
  const trouves = [];
  for (const entree of readdirSync(cheminCible, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const complet = join(cheminCible, entree.name);
    if (entree.isDirectory()) trouves.push(...fichiersNdjson(complet));
    // Les fenêtres du runner (--transitions) et ses marqueurs de phase
    // (--phases) ne sont pas des échantillons.
    else if (extname(entree.name) === '.ndjson' && entree.name !== 'transitions.ndjson' && entree.name !== 'phases.ndjson') trouves.push(complet);
  }
  return trouves;
}

const nouveauGroupe = () => ({
  echantillons: 0,
  echantillonsTransition: 0,
  premier: null,
  dernier: null,
  anon: [],
  courantMax: null,
  fichierMax: null,
  picMax: null,
  maximum: new Set(),
  maximumTransition: new Set(),
  swapMax: new Set(),
  cpuset: new Set(),
  cpusetTransition: new Set(),
  oom: { premier: null, dernier: null },
  oom_kill: { premier: null, dernier: null },
  // Compteur cumulé par conteneur : la somme des hausses, un retour en arrière
  // (conteneur recréé dans la phase) compte la nouvelle valeur entière.
  pgmajfault: { dernier: null, cumul: 0, vu: false },
  psiPleinMax: null,
  psiSomeMax: null,
  ecartMaxS: 0,
  // Écarts au-delà du seuil : classés après lecture (fenêtres de transition).
  ecartsLongs: [],
  // Plus grand écart sous le seuil : il compte toujours, quelle que soit la
  // classe (il ne fait échouer personne).
  ecartMaxCourtS: 0,
});

/**
 * `memory.max` d'une ligne : un nombre, ou « max » (conteneur sans cap — un
 * défaut de cap à rendre visible, jamais une valeur illisible).
 */
function maximumDe(ligne, lire) {
  const nombre = lire('maximum');
  if (nombre !== null) return nombre;
  const brut = texte(ligne, LECTURES.maximum);
  return brut && String(brut.valeur).trim() === 'max' ? 'max' : null;
}

/** Échantillon d'un cgroup disparu pendant la lecture : `memory.max` = 0. */
export const estEchantillonVide = (ligne) => valeur(ligne, LECTURES.maximum)?.valeur === 0;

/** Nature de transition portée par une ligne, ou `null`. */
export const transitionDe = (ligne) => {
  const brute = texte(ligne, LECTURES.transition);
  return brute && String(brute.valeur).trim() ? String(brute.valeur).trim() : null;
};

function ajouter(groupe, ligne, horodatage, provenance, { gapMaxS = Infinity, serie = null, phase = null } = {}) {
  groupe.echantillons += 1;
  const marque = transitionDe(ligne);
  if (marque) groupe.echantillonsTransition += 1;
  if (horodatage !== null) {
    if (groupe.dernier !== null) {
      const ecart = (horodatage - groupe.dernier) / 1000;
      groupe.ecartMaxS = Math.max(groupe.ecartMaxS, ecart);
      if (ecart > gapMaxS) groupe.ecartsLongs.push({ serie, debut: groupe.dernier, fin: horodatage, phaseDebut: phase, phaseFin: phase });
      else groupe.ecartMaxCourtS = Math.max(groupe.ecartMaxCourtS, ecart);
    }
    if (groupe.premier === null) groupe.premier = horodatage;
    groupe.dernier = horodatage;
  }
  const lire = (nom) => {
    const trouve = valeur(ligne, LECTURES[nom]);
    if (trouve && provenance && !provenance[nom]) provenance[nom] = trouve.source;
    return trouve ? trouve.valeur : null;
  };
  const anon = lire('anon');
  if (anon !== null) groupe.anon.push(anon);
  const courant = lire('courant');
  if (courant !== null) groupe.courantMax = Math.max(groupe.courantMax ?? courant, courant);
  const fichier = lire('fichier');
  if (fichier !== null) groupe.fichierMax = Math.max(groupe.fichierMax ?? fichier, fichier);
  const pic = lire('pic');
  if (pic !== null) groupe.picMax = Math.max(groupe.picMax ?? pic, pic);
  // Cap et cpuset : ceux d'un échantillon en transition sont rapportés à part,
  // ils ne disent rien du cap de SERVICE (exec-rehearsal §8).
  const maximum = maximumDe(ligne, lire);
  if (maximum !== null) (marque ? groupe.maximumTransition : groupe.maximum).add(maximum);
  const swapMax = lire('swap_max');
  if (swapMax !== null) groupe.swapMax.add(swapMax);
  const cpuset = texte(ligne, LECTURES.cpuset);
  if (cpuset) (marque ? groupe.cpusetTransition : groupe.cpuset).add(String(cpuset.valeur));
  for (const cle of ['oom', 'oom_kill']) {
    const compteur = lire(cle);
    if (compteur === null) continue;
    if (groupe[cle].premier === null) groupe[cle].premier = compteur;
    groupe[cle].dernier = compteur;
  }
  const defauts = lire('pgmajfault');
  if (defauts !== null) {
    const compteur = groupe.pgmajfault;
    if (compteur.dernier !== null) compteur.cumul += defauts >= compteur.dernier ? defauts - compteur.dernier : defauts;
    compteur.dernier = defauts;
    compteur.vu = true;
  }
  const psiPlein = lire('psi_plein');
  if (psiPlein !== null) groupe.psiPleinMax = Math.max(groupe.psiPleinMax ?? psiPlein, psiPlein);
  const psiSome = lire('psi_some');
  if (psiSome !== null) groupe.psiSomeMax = Math.max(groupe.psiSomeMax ?? psiSome, psiSome);
}

/**
 * Fenêtres de transition déclarées par le runner (`transitions.ndjson`) :
 * `{t, event: begin|end, kind, container, label?}`. Un `begin` s'apparie au
 * premier `end` de même nature et de même conteneur. Une fenêtre jamais
 * fermée n'excuse rien (avertissement) : un runner mort au milieu d'une
 * transition ne doit pas blanchir la suite.
 */
export function lireTransitions(chemin) {
  const fenetres = [];
  const avertissements = [];
  const ouvertes = new Map();
  let contenu;
  try {
    contenu = readFileSync(chemin, 'utf8');
  } catch (cause) {
    return { fenetres, avertissements: [`transitions illisibles (${chemin}) : ${cause.message}`] };
  }
  for (const brute of contenu.split('\n')) {
    const ligne = brute.trim();
    if (!ligne) continue;
    let evenement;
    try {
      evenement = JSON.parse(ligne);
    } catch {
      avertissements.push(`transition illisible ignorée : ${ligne.slice(0, 80)}`);
      continue;
    }
    const t = instant(evenement);
    if (t === null) continue;
    const cle = `${evenement.kind ?? '?'}|${evenement.container ?? '?'}`;
    if (evenement.event === 'begin') {
      if (ouvertes.has(cle)) avertissements.push(`transition ${cle} rouverte sans fin : la première n'excuse rien`);
      ouvertes.set(cle, { t, evenement });
    } else if (evenement.event === 'end') {
      const debut = ouvertes.get(cle);
      if (!debut) {
        avertissements.push(`fin de transition ${cle} sans début`);
        continue;
      }
      ouvertes.delete(cle);
      fenetres.push({
        debut: debut.t,
        fin: Math.max(t, debut.t),
        kind: debut.evenement.kind ?? null,
        container: debut.evenement.container ?? null,
        label: debut.evenement.label || `${debut.evenement.kind ?? '?'} ${debut.evenement.container ?? '?'}`,
      });
    }
  }
  for (const cle of ouvertes.keys()) avertissements.push(`transition ${cle} jamais fermée : elle n'excuse aucun écart`);
  fenetres.sort((a, b) => a.debut - b.debut);
  return { fenetres, avertissements };
}

/**
 * Classe un écart d'échantillonnage. Rend `null` (écart compté pour G0) ou le
 * motif qui l'excuse :
 *   - ses deux bouts tombent dans des paliers d'étouffement (le palier est une
 *     transition déclarée par son nom de phase : redémarrage du conteneur à
 *     chaque cap, lecture à `_count` près, charge réduite) ;
 *   - les fenêtres déclarées en couvrent tout sauf au plus `gapMaxS` secondes.
 */
export function classerEcart(ecart, fenetres, gapMaxS) {
  const { debut, fin, phaseDebut, phaseFin } = ecart;
  if (estPhaseEtouffement(phaseDebut) && estPhaseEtouffement(phaseFin)) {
    return { motif: `palier d'étouffement (${phaseDebut === phaseFin ? phaseDebut : `${phaseDebut} → ${phaseFin}`})`, hors_fenetre_s: 0 };
  }
  const chevauchantes = (fenetres || []).filter((fenetre) => fenetre.debut < fin && fenetre.fin > debut);
  if (chevauchantes.length === 0) return null;
  const morceaux = chevauchantes
    .map((fenetre) => [Math.max(fenetre.debut, debut), Math.min(fenetre.fin, fin)])
    .sort((a, b) => a[0] - b[0]);
  let couvert = 0;
  let courant = null;
  for (const [a, b] of morceaux) {
    if (!courant || a > courant[1]) {
      if (courant) couvert += courant[1] - courant[0];
      courant = [a, b];
    } else {
      courant[1] = Math.max(courant[1], b);
    }
  }
  if (courant) couvert += courant[1] - courant[0];
  const horsFenetreS = (fin - debut - couvert) / 1000;
  if (horsFenetreS > gapMaxS) return null;
  const libelles = [...new Set(chevauchantes.map((fenetre) => fenetre.label))];
  return { motif: `transition déclarée (${libelles.join(', ')})`, hors_fenetre_s: arrondi(horsFenetreS) };
}

const isoDe = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/**
 * Horodatage ISO-8601 en tête d'une ligne de `dmesg --time-format=iso`
 * (`2026-12-08T01:36:41,795870+00:00 …`) ; `null` si la ligne n'en porte pas.
 */
export function horodatageDmesg(ligne) {
  const trouve = /^\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:?\d{2})?/.exec(String(ligne ?? ''));
  if (!trouve) return null;
  const fraction = trouve[2] ? `.${trouve[2].slice(0, 3).padEnd(3, '0')}` : '';
  let zone = trouve[3] || 'Z';
  if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${trouve[1]}${fraction}${zone}`);
  return Number.isFinite(ms) ? ms : null;
}

/** Nom du processus tué : `Killed process N (nom)` ou `task=nom`. */
const processusDe = (lignes) => {
  for (const ligne of lignes) {
    const tue = /Killed process \d+ \(([^)]+)\)/i.exec(ligne);
    if (tue) return tue[1];
  }
  for (const ligne of lignes) {
    const tache = /\btask=([^,\s]+)/.exec(ligne);
    if (tache) return tache[1];
  }
  return null;
};

/**
 * Kills d'un extrait `dmesg-oom.txt` (analysis-a, défaut 3) : le noyau écrit
 * TROIS lignes par kill (« invoked oom-killer », « oom-kill:constraint=… »,
 * « Memory cgroup out of memory: Killed process … »), que le filtre des
 * runners (`out of memory|oom-kill|killed process`) garde toutes. Compter les
 * lignes comptait 3 kills pour 1. Un kill se termine sur sa ligne
 * « Killed process » ; une ligne `oom_reaper` qui suit est rattachée au kill
 * précédent. Un reste sans « Killed process » compte pour un kill s'il porte
 * un début de rapport OOM, sinon chaque ligne compte (format libre, prudent).
 * Rend `[{t, processus, lignes}]`.
 */
export function killsDmesg(texte) {
  const kills = [];
  let courant = [];
  for (const brute of String(texte ?? '').split('\n')) {
    const ligne = brute.trim();
    if (!ligne) continue;
    if (/oom_reaper|reaped process/i.test(ligne) && courant.length === 0 && kills.length > 0) {
      kills[kills.length - 1].lignes.push(ligne);
      continue;
    }
    courant.push(ligne);
    if (/Killed process/i.test(ligne)) {
      kills.push({ lignes: courant });
      courant = [];
    }
  }
  if (courant.length > 0) {
    if (courant.some((ligne) => /invoked oom-killer|oom-kill:/i.test(ligne))) kills.push({ lignes: courant });
    else for (const ligne of courant) kills.push({ lignes: [ligne] });
  }
  return kills.map((kill) => ({
    t: kill.lignes.map(horodatageDmesg).find((ms) => ms !== null) ?? null,
    processus: processusDe(kill.lignes),
    lignes: kill.lignes,
  }));
}

/** Marqueurs de phase `phases.ndjson` triés : `[{t: <ms>, phase}]`. */
export function lireMarqueursPhases(chemins) {
  const marqueurs = [];
  for (const chemin of chemins || []) {
    let contenu;
    try {
      contenu = readFileSync(chemin, 'utf8');
    } catch {
      continue;
    }
    for (const ligne of contenu.split('\n')) {
      if (!ligne.trim()) continue;
      try {
        const entree = JSON.parse(ligne);
        const t = Date.parse(entree.t);
        if (Number.isFinite(t) && typeof entree.phase === 'string') marqueurs.push({ t, phase: entree.phase });
      } catch {
        // ligne illisible : ignorée, elle ne prouve rien
      }
    }
  }
  return marqueurs.sort((a, b) => a.t - b.t);
}

/** Phase active à l'instant `ms` (dernier marqueur ≤ ms), ou `null`. */
export function phaseActive(marqueurs, ms) {
  if (!Array.isArray(marqueurs) || ms === null || ms === undefined) return null;
  let active = null;
  for (const marqueur of marqueurs) {
    if (marqueur.t <= ms) active = marqueur.phase;
    else break;
  }
  return active;
}

/** Conteneur ES (JVM) par son nom : `fairab-es`, `bench-es`, `engine-bench-es`. */
const estNomEs = (nom) => /(^|[-_])es($|[-_])/i.test(String(nom ?? ''));

/**
 * analysis-a, défaut 3 : preuves d'OOM qui ne passent pas par le sampler. Un
 * conteneur tué par l'OOM disparaît avec son cgroup ; le dernier échantillon
 * lu porte encore `oom_kill` = 0, et le delta du palier tombait à 0 (plancher
 * surch 2560 MiB au lieu de 3072 dans memoire.json). `oom.jsonl` (docker
 * inspect, conteneur et phase nommés) et `dmesg-oom.txt` (horodaté, rattaché
 * à une phase par `phases.ndjson`, puis au seul conteneur échantillonné dans
 * cette phase dont le processus correspond — `java` pour ES) rattrapent le
 * kill. Les deux sources décrivent le MÊME kill : on garde le maximum par
 * (conteneur, phase), jamais la somme.
 */
export function preuvesOom({ oom = [], dmesg = [], phases = [] } = {}, phasesParConteneur = new Map()) {
  const parCle = new Map();
  const nonAttribuees = [];
  const avertissements = [];
  const noter = (conteneur, phase, source, nombre, detail) => {
    const cle = `${conteneur}\u0000${phase}`;
    const entree = parCle.get(cle) || { conteneur, phase, oom_jsonl: 0, dmesg: 0, details: [] };
    entree[source] += nombre;
    if (detail) entree.details.push(detail);
    parCle.set(cle, entree);
  };
  for (const chemin of oom) {
    let contenu;
    try {
      contenu = readFileSync(chemin, 'utf8');
    } catch (cause) {
      avertissements.push(`oom.jsonl illisible (${chemin}) : ${cause.message}`);
      continue;
    }
    const vus = new Set();
    for (const ligne of contenu.split('\n')) {
      if (!ligne.trim()) continue;
      let entree;
      try {
        entree = JSON.parse(ligne);
      } catch {
        continue;
      }
      const tue = entree.oom_killed === true || Number(entree.exit_code) === 137;
      if (!tue || !entree.container || !entree.phase) continue;
      const cle = `${entree.container}\u0000${entree.phase}`;
      // `docker inspect` relu plusieurs fois sur le même kill : un seul kill.
      if (vus.has(cle)) continue;
      vus.add(cle);
      noter(String(entree.container), String(entree.phase), 'oom_jsonl', 1, `oom.jsonl ${entree.t ?? ''} exit ${entree.exit_code ?? '?'}`.trim());
    }
  }
  const marqueurs = lireMarqueursPhases(phases);
  for (const chemin of dmesg) {
    let contenu;
    try {
      contenu = readFileSync(chemin, 'utf8');
    } catch (cause) {
      avertissements.push(`dmesg illisible (${chemin}) : ${cause.message}`);
      continue;
    }
    for (const kill of killsDmesg(contenu)) {
      const phase = phaseActive(marqueurs, kill.t);
      const jvm = /^java$/i.test(kill.processus ?? '');
      const candidats = phase === null
        ? []
        : [...phasesParConteneur.entries()]
            .filter(([, phasesConteneur]) => phasesConteneur.has(phase))
            .map(([nom]) => nom)
            .filter((nom) => (kill.processus === null ? true : jvm ? estNomEs(nom) : !estNomEs(nom)));
      const extrait = kill.lignes[kill.lignes.length - 1].slice(0, 200);
      if (candidats.length === 1) {
        noter(candidats[0], phase, 'dmesg', 1, `dmesg ${isoDe(kill.t)} ${kill.processus ?? '?'}`);
      } else {
        nonAttribuees.push({ t: isoDe(kill.t), phase, processus: kill.processus, candidats, extrait });
      }
    }
  }
  if (nonAttribuees.length > 0) {
    avertissements.push(`${nonAttribuees.length} kill(s) dmesg non attribuable(s) à un seul conteneur échantillonné : rapporté(s), non imputé(s)`);
  }
  const kills = [...parCle.values()].map((entree) => ({ ...entree, kills: Math.max(entree.oom_jsonl, entree.dmesg) }));
  return { kills, non_attribuees: nonAttribuees, avertissements };
}

function finaliser(groupe, { gapMaxS, fenetres = [] }) {
  const triees = [...groupe.anon].sort((a, b) => a - b);
  const delta = (compteur) =>
    compteur.premier === null || compteur.dernier === null ? null : compteur.dernier - compteur.premier;
  const longsHorsTransition = groupe.ecartsLongs.filter((ecart) => !classerEcart(ecart, fenetres, gapMaxS));
  const ecartHorsTransition = Math.max(groupe.ecartMaxCourtS, ...longsHorsTransition.map((ecart) => (ecart.fin - ecart.debut) / 1000));
  return {
    echantillons: groupe.echantillons,
    echantillons_transition: groupe.echantillonsTransition,
    duree_s: groupe.premier === null ? null : Math.round(((groupe.dernier - groupe.premier) / 1000) * 10) / 10,
    // `anon` : mesure de P3.
    anon_max: triees.length ? triees[triees.length - 1] : null,
    anon_p95: percentile(triees, 95),
    anon_min: triees.length ? triees[0] : null,
    // `memory.peak` inclut le cache de pages (I5) : rapporté, jamais décisif.
    peak_max: groupe.picMax,
    courant_max: groupe.courantMax,
    fichier_max: groupe.fichierMax,
    // Cap et cpuset de SERVICE (échantillons hors transition) ; ceux des
    // échantillons en transition, à part (exec-rehearsal §8).
    memory_max: [...groupe.maximum],
    memory_max_transition: [...groupe.maximumTransition],
    swap_max: [...groupe.swapMax],
    cpuset: [...groupe.cpuset].sort(),
    cpuset_transition: [...groupe.cpusetTransition].sort(),
    oom_kill_debut: groupe.oom_kill.premier,
    oom_kill_fin: groupe.oom_kill.dernier,
    oom_kill_delta: delta(groupe.oom_kill),
    oom_debut: groupe.oom.premier,
    oom_fin: groupe.oom.dernier,
    oom_delta: delta(groupe.oom),
    pgmajfault_delta: groupe.pgmajfault.vu ? groupe.pgmajfault.cumul : null,
    pgmajfault_fin: groupe.pgmajfault.dernier,
    psi_plein_max: groupe.psiPleinMax,
    psi_some_max: groupe.psiSomeMax,
    ecart_max_s: Math.round(groupe.ecartMaxS * 10) / 10,
    ecart_hors_limite: groupe.ecartMaxS > gapMaxS,
    ecart_max_hors_transition_s: arrondi(ecartHorsTransition),
  };
}

/**
 * Paliers d'étouffement d'un conteneur (P3 « besoin contre besoin ») : une
 * phase dont le nom contient `squeeze` et finit par `-<MiB>` est un palier de
 * cap. Le plancher est le plus petit cap tenu **sans** `oom_kill` ; `null`
 * quand aucun palier sain n'a été mesuré — jamais 0, qui se lirait comme un
 * plancher acquis.
 */
export function etranglements(phasesSortie) {
  const paliers = [];
  for (const [phase, valeurs] of Object.entries(phasesSortie)) {
    if (phase === 'total' || !phase.includes('squeeze')) continue;
    const trouve = /-(\d+)$/.exec(phase);
    if (!trouve) continue;
    paliers.push({
      phase,
      mib: Number(trouve[1]),
      oom_kill_delta: valeurs.oom_kill_delta,
      anon_max: valeurs.anon_max,
      peak_max: valeurs.peak_max,
      memory_max: valeurs.memory_max,
    });
  }
  // Ordre de mesure : du cap le plus large au plus serré.
  paliers.sort((a, b) => b.mib - a.mib);
  const sains = paliers.filter((palier) => palier.oom_kill_delta === 0).map((palier) => palier.mib);
  return { paliers, floor_mib: sains.length ? Math.min(...sains) : null };
}

/**
 * Agrège un ou plusieurs flux d'échantillons. Rend l'objet `bench.memoire.v1`
 * écrit par la CLI. `transitions` : fichiers `transitions.ndjson` du runner
 * (fenêtres déclarées, exec-rehearsal §8).
 */
export function agreger(chemins, { gapMaxS = 10, memDisponibleUnite = 'octets', maintenant = () => new Date(), transitions = [], oom = [], dmesg = [], phases = [] } = {}) {
  const conteneurs = new Map();
  // `MemAvailable` est écrit par le sampler dans l'unité de sa source :
  // `/proc/meminfo` la donne en kio, un script qui convertit écrit des octets.
  // L'unité est donc dite, jamais devinée (`--mem-disponible-unite`), et la
  // valeur de sortie est toujours en octets.
  const facteurMemDisponible = memDisponibleUnite === 'kio' ? 1024 : memDisponibleUnite === 'mio' ? 1024 * 1024 : 1;
  const hote = new Map();
  // Chronologie de l'hôte d'un bout à l'autre : un sampler bloqué à cheval sur
  // deux phases reste un trou.
  const pointsHote = [];
  const provenance = {};
  const avertissements = [];
  const vides = new Map();
  let lignes = 0;
  let illisibles = 0;

  const fenetres = [];
  for (const chemin of transitions) {
    const lu = lireTransitions(chemin);
    fenetres.push(...lu.fenetres);
    avertissements.push(...lu.avertissements);
  }
  fenetres.sort((a, b) => a.debut - b.debut);

  for (const fichier of chemins) {
    const contenu = readFileSync(fichier, 'utf8');
    for (const brute of contenu.split('\n')) {
      const ligne = brute.trim();
      if (ligne === '') continue;
      let objet;
      try {
        objet = JSON.parse(ligne);
      } catch {
        illisibles += 1;
        continue;
      }
      lignes += 1;
      const horodatage = instant(objet);
      if (estLigneHote(objet)) {
        const phase = texte(objet, LECTURES.phase)?.valeur ?? 'sans-phase';
        const groupe = hote.get(phase) || { ...nouveauGroupe(), steals: [], memDispo: [], swap: [] };
        ajouter(groupe, objet, horodatage, provenance, { gapMaxS, serie: 'hôte', phase });
        if (horodatage !== null) pointsHote.push({ t: horodatage, phase });
        const steal = valeur(objet, LECTURES.steal)?.valeur;
        if (steal !== undefined) groupe.steals.push(steal);
        const memDispo = valeur(objet, LECTURES.mem_dispo)?.valeur;
        if (memDispo !== undefined) groupe.memDispo.push(memDispo);
        const swap = valeur(objet, LECTURES.swap_utilise)?.valeur;
        if (swap !== undefined) groupe.swap.push(swap);
        hote.set(phase, groupe);
        continue;
      }
      const nom = texte(objet, LECTURES.conteneur);
      if (!nom) {
        illisibles += 1;
        continue;
      }
      // exec-rehearsal §8 : un cgroup lu pendant qu'il disparaissait (ancien
      // sampler : tous les champs à 0, cpuset « 0 ») n'est pas un échantillon.
      if (estEchantillonVide(objet)) {
        vides.set(String(nom.valeur), (vides.get(String(nom.valeur)) || 0) + 1);
        continue;
      }
      const phase = texte(objet, LECTURES.phase)?.valeur ?? 'sans-phase';
      const parConteneur = conteneurs.get(String(nom.valeur)) || new Map();
      const groupe = parConteneur.get(phase) || nouveauGroupe();
      ajouter(groupe, objet, horodatage, provenance, { gapMaxS, serie: String(nom.valeur), phase });
      parConteneur.set(phase, groupe);
      conteneurs.set(String(nom.valeur), parConteneur);
    }
  }

  // Écarts longs de toutes les séries, classés une fois.
  const ecartsLongs = [];
  const ecartsCourts = [];

  // analysis-a, défaut 3 : kills prouvés hors sampler (cgroup disparu).
  const preuves = preuvesOom(
    { oom, dmesg, phases },
    new Map([...conteneurs.entries()].map(([nom, phasesConteneur]) => [nom, new Set(phasesConteneur.keys())])),
  );
  avertissements.push(...preuves.avertissements);
  for (const kill of preuves.kills) {
    // Un conteneur tué avant son premier échantillon de la phase : la phase
    // existe quand même, sans échantillon, pour porter le kill.
    if (!conteneurs.has(kill.conteneur)) conteneurs.set(kill.conteneur, new Map());
    const parConteneur = conteneurs.get(kill.conteneur);
    if (!parConteneur.has(kill.phase)) parConteneur.set(kill.phase, nouveauGroupe());
  }
  const killsDe = (nom, phase) => preuves.kills.find((kill) => kill.conteneur === nom && kill.phase === phase) || null;

  const sortieConteneurs = {};
  for (const [nom, phasesConteneur] of [...conteneurs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const phasesSortie = {};
    const cumul = nouveauGroupe();
    let killsHorsSampler = 0;
    for (const [phase, groupe] of [...phasesConteneur.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      phasesSortie[phase] = finaliser(groupe, { gapMaxS, fenetres });
      const preuve = killsDe(nom, phase);
      if (preuve) {
        const echantillonne = phasesSortie[phase].oom_kill_delta;
        const sources = [preuve.oom_jsonl > 0 ? 'oom.jsonl' : null, preuve.dmesg > 0 ? 'dmesg' : null].filter(Boolean).join('+');
        phasesSortie[phase].oom_kill_preuves = { oom_jsonl: preuve.oom_jsonl, dmesg: preuve.dmesg, details: preuve.details };
        if (preuve.kills > (echantillonne ?? 0)) {
          killsHorsSampler += preuve.kills - (echantillonne ?? 0);
          phasesSortie[phase].oom_kill_delta_sampler = echantillonne;
          phasesSortie[phase].oom_kill_delta = preuve.kills;
          phasesSortie[phase].oom_kill_source = sources;
        }
      }
      ecartsLongs.push(...groupe.ecartsLongs);
      ecartsCourts.push(groupe.ecartMaxCourtS);
      // Cumul par conteneur : deltas d'oom_kill et maxima sur toutes les phases.
      cumul.echantillons += groupe.echantillons;
      cumul.echantillonsTransition += groupe.echantillonsTransition;
      cumul.anon.push(...groupe.anon);
      cumul.courantMax = Math.max(cumul.courantMax ?? groupe.courantMax ?? 0, groupe.courantMax ?? 0) || null;
      cumul.fichierMax = Math.max(cumul.fichierMax ?? groupe.fichierMax ?? 0, groupe.fichierMax ?? 0) || null;
      cumul.picMax = Math.max(cumul.picMax ?? groupe.picMax ?? 0, groupe.picMax ?? 0) || null;
      cumul.psiPleinMax = Math.max(cumul.psiPleinMax ?? groupe.psiPleinMax ?? 0, groupe.psiPleinMax ?? 0) || null;
      cumul.psiSomeMax = Math.max(cumul.psiSomeMax ?? groupe.psiSomeMax ?? 0, groupe.psiSomeMax ?? 0) || null;
      cumul.ecartMaxS = Math.max(cumul.ecartMaxS, groupe.ecartMaxS);
      cumul.ecartMaxCourtS = Math.max(cumul.ecartMaxCourtS, groupe.ecartMaxCourtS);
      cumul.ecartsLongs.push(...groupe.ecartsLongs);
      for (const cle of ['oom', 'oom_kill']) {
        if (groupe[cle].premier !== null) {
          if (cumul[cle].premier === null) cumul[cle].premier = groupe[cle].premier;
          cumul[cle].dernier = groupe[cle].dernier;
        }
      }
      if (groupe.pgmajfault.vu) {
        cumul.pgmajfault.cumul += groupe.pgmajfault.cumul;
        cumul.pgmajfault.dernier = groupe.pgmajfault.dernier;
        cumul.pgmajfault.vu = true;
      }
      for (const valeurMax of groupe.maximum) cumul.maximum.add(valeurMax);
      for (const valeurMax of groupe.maximumTransition) cumul.maximumTransition.add(valeurMax);
      for (const valeurSwap of groupe.swapMax) cumul.swapMax.add(valeurSwap);
      for (const cpu of groupe.cpuset) cumul.cpuset.add(cpu);
      for (const cpu of groupe.cpusetTransition) cumul.cpusetTransition.add(cpu);
    }
    phasesSortie.total = finaliser(cumul, { gapMaxS, fenetres });
    phasesSortie.total.echantillons_vides = vides.get(nom) || 0;
    if (killsHorsSampler > 0) {
      // Kills prouvés par oom.jsonl / dmesg que le sampler n'a pas vus
      // (cgroup disparu avec le conteneur) : ajoutés au delta du conteneur.
      phasesSortie.total.oom_kill_delta_sampler = phasesSortie.total.oom_kill_delta;
      phasesSortie.total.oom_kill_delta = (phasesSortie.total.oom_kill_delta ?? 0) + killsHorsSampler;
      phasesSortie.total.oom_kill_hors_sampler = killsHorsSampler;
    }
    if (phasesSortie.total.anon_max === null) {
      avertissements.push(`conteneur ${nom} : aucun anon lisible — P3 ne peut pas être calculé sur lui`);
    }
    sortieConteneurs[nom] = { phases: phasesSortie, total: phasesSortie.total, squeeze: etranglements(phasesSortie) };
  }

  const sortieHote = {};
  for (const [phase, groupe] of [...hote.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const triees = [...groupe.steals].sort((a, b) => a - b);
    sortieHote[phase] = {
      echantillons: groupe.echantillons,
      duree_s: groupe.premier === null ? null : Math.round(((groupe.dernier - groupe.premier) / 1000) * 10) / 10,
      steal_p95: percentile(triees, 95),
      steal_max: triees.length ? triees[triees.length - 1] : null,
      mem_disponible_min: groupe.memDispo.length ? Math.min(...groupe.memDispo) * facteurMemDisponible : null,
      swap_utilise_max: groupe.swap.length ? Math.max(...groupe.swap) : null,
      ecart_max_s: Math.round(groupe.ecartMaxS * 10) / 10,
      ecart_hors_limite: groupe.ecartMaxS > gapMaxS,
    };
  }

  // Hôte : chronologie complète (les écarts intérieurs à une phase en font
  // partie ; ceux à cheval sur deux phases s'y ajoutent).
  pointsHote.sort((a, b) => a.t - b.t);
  let ecartHoteMaxS = 0;
  for (let i = 1; i < pointsHote.length; i += 1) {
    const precedent = pointsHote[i - 1];
    const point = pointsHote[i];
    const ecart = (point.t - precedent.t) / 1000;
    ecartHoteMaxS = Math.max(ecartHoteMaxS, ecart);
    if (ecart > gapMaxS) ecartsLongs.push({ serie: 'hôte', debut: precedent.t, fin: point.t, phaseDebut: precedent.phase, phaseFin: point.phase });
    else ecartsCourts.push(ecart);
  }

  const classes = ecartsLongs
    .map((ecart) => {
      const classe = classerEcart(ecart, fenetres, gapMaxS);
      return {
        serie: ecart.serie,
        debut: isoDe(ecart.debut),
        fin: isoDe(ecart.fin),
        ecart_s: arrondi((ecart.fin - ecart.debut) / 1000),
        phases: ecart.phaseDebut === ecart.phaseFin ? [ecart.phaseDebut] : [ecart.phaseDebut, ecart.phaseFin],
        transition: classe ? classe.motif : null,
        hors_fenetre_s: classe ? classe.hors_fenetre_s : null,
      };
    })
    .sort((a, b) => String(a.debut).localeCompare(String(b.debut)) || a.serie.localeCompare(b.serie));
  const longsCompte = classes.filter((ecart) => !ecart.transition).map((ecart) => ecart.ecart_s);
  const longsTransition = classes.filter((ecart) => ecart.transition).map((ecart) => ecart.ecart_s);

  const ecarts = [
    ...Object.values(sortieConteneurs).flatMap((entree) => Object.values(entree.phases).map((phase) => phase.ecart_max_s)),
    ...Object.values(sortieHote).map((phase) => phase.ecart_max_s),
    arrondi(ecartHoteMaxS),
  ].filter((valeurEcart) => typeof valeurEcart === 'number');
  const aucunEcart = ecarts.length === 0 || (pointsHote.length < 2 && conteneurs.size === 0);

  const totalVides = [...vides.values()].reduce((somme, n) => somme + n, 0);
  if (totalVides > 0) {
    avertissements.push(`${totalVides} échantillon(s) de conteneur à memory.max = 0 écarté(s) (cgroup disparu pendant la lecture : ${[...vides.entries()].map(([nom, n]) => `${nom} × ${n}`).join(', ')})`);
  }
  if (illisibles > 0) avertissements.push(`${illisibles} ligne(s) illisible(s) ignorée(s) sur ${lignes + illisibles}`);
  if (Object.keys(sortieConteneurs).length === 0) avertissements.push('aucune ligne de conteneur : P3 est incalculable');

  return {
    schema: 'bench.memoire.v1',
    generated_at: maintenant().toISOString(),
    sources: chemins,
    gap_max_s: gapMaxS,
    mem_disponible_unite_source: memDisponibleUnite,
    // Tous les écarts, transitions comprises (rapporté).
    ecart_max_observe_s: aucunEcart ? null : Math.max(...ecarts),
    // La valeur que G0 compare au seuil : écarts hors transition seulement.
    ecart_max_hors_transition_s: aucunEcart ? null : arrondi(Math.max(0, ...ecartsCourts, ...longsCompte)),
    ecart_max_transition_s: longsTransition.length ? Math.max(...longsTransition) : null,
    ecarts_longs: classes,
    transitions: {
      sources: transitions,
      fenetres: fenetres.length,
      par_nature: fenetres.reduce((compte, fenetre) => ({ ...compte, [fenetre.kind ?? '?']: (compte[fenetre.kind ?? '?'] || 0) + 1 }), {}),
    },
    echantillons_vides: totalVides,
    lignes,
    illisibles,
    provenance,
    // analysis-a, défaut 3 : kills prouvés hors sampler, et ceux qu'aucune
    // source ne rattache à un seul conteneur (rapportés, jamais imputés).
    oom_preuves: {
      sources: { oom, dmesg, phases },
      kills: preuves.kills.map(({ conteneur, phase, oom_jsonl, dmesg: depuisDmesg, kills }) => ({ conteneur, phase, oom_jsonl, dmesg: depuisDmesg, kills })),
      non_attribuees: preuves.non_attribuees,
    },
    conteneurs: sortieConteneurs,
    hote: sortieHote,
    avertissements,
  };
}

function parseArgs(argv) {
  const args = { sampler: [], out: null, gapMaxS: 10, memDisponibleUnite: 'octets', transitions: [], oom: [], dmesg: [], phases: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--sampler') args.sampler.push(argv[++i]);
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--gap-max-s') args.gapMaxS = Number(argv[++i]);
    else if (token === '--mem-disponible-unite') args.memDisponibleUnite = argv[++i];
    else if (token === '--transitions') args.transitions.push(argv[++i]);
    else if (token === '--oom') args.oom.push(argv[++i]);
    else if (token === '--dmesg') args.dmesg.push(argv[++i]);
    else if (token === '--phases') args.phases.push(argv[++i]);
    else throw new Error(`argument inconnu : ${token}`);
  }
  if (args.sampler.length === 0) throw new Error('--sampler est requis (fichier ou répertoire NDJSON)');
  if (!args.out) throw new Error('--out est requis');
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (cause) {
    console.error(`memoire.mjs : ${cause.message}`);
    console.error('usage : node memoire.mjs --sampler <fichier|répertoire> [--sampler …] --out <memoire.json> [--gap-max-s 10] [--mem-disponible-unite octets|kio|mio] [--transitions transitions.ndjson] [--oom oom.jsonl] [--dmesg dmesg-oom.txt] [--phases phases.ndjson]');
    process.exit(2);
  }
  let chemins;
  try {
    chemins = args.sampler.flatMap((cible) => fichiersNdjson(cible));
  } catch (cause) {
    console.error(`memoire.mjs : ${cause.message}`);
    process.exit(2);
  }
  if (chemins.length === 0) {
    console.error('memoire.mjs : aucun fichier .ndjson trouvé dans --sampler');
    process.exit(2);
  }
  // exec-rehearsal §8 : fenêtres de transition du runner. Sans --transitions,
  // un `transitions.ndjson` posé à côté d'un fichier --sampler est lu (le runner
  // les écrit dans le même $OUT) ; la source retenue est écrite dans le rapport.
  // analysis-a, défaut 3 : même règle pour les preuves d'OOM (`oom.jsonl`,
  // `dmesg-oom.txt`) et les marqueurs de phase (`phases.ndjson`) que les
  // runners écrivent dans le même $OUT.
  const voisins = (nom) => [...new Set(args.sampler
    .filter((cible) => { try { return statSync(cible).isFile(); } catch { return false; } })
    .map((cible) => join(dirname(cible), nom))
    .filter((candidat) => existsSync(candidat)))];
  const transitions = args.transitions.length ? args.transitions : voisins('transitions.ndjson');
  const oom = args.oom.length ? args.oom : voisins('oom.jsonl');
  const dmesg = args.dmesg.length ? args.dmesg : voisins('dmesg-oom.txt');
  const phases = args.phases.length ? args.phases : voisins('phases.ndjson');
  const rapport = agreger(chemins, { gapMaxS: args.gapMaxS, memDisponibleUnite: args.memDisponibleUnite, transitions, oom, dmesg, phases });
  mkdirSync(dirname(args.out) || '.', { recursive: true });
  writeFileSync(args.out, `${JSON.stringify(rapport, null, 2)}\n`);
  const conteneurs = Object.entries(rapport.conteneurs)
    .map(([nom, entree]) => `${nom}: anon max ${entree.total.anon_max ?? 'absent'}`)
    .join(' | ');
  console.error(`memoire.mjs : ${rapport.lignes} lignes — ${conteneurs} — écart max ${rapport.ecart_max_observe_s} s (hors transition ${rapport.ecart_max_hors_transition_s} s, ${rapport.transitions.fenetres} fenêtre(s) de transition)`);
  for (const avertissement of rapport.avertissements) console.error(`  ${avertissement}`);
  const avecAnon = Object.values(rapport.conteneurs).filter((entree) => entree.total.anon_max !== null);
  process.exit(avecAnon.length > 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 if(process.env.BENCH_PROFILE==='reframe'){
 try{const {artifact}=await import('./evidence.mjs');const [src,out]=process.argv.slice(2);const p=JSON.parse(readFileSync(src));writeFileSync(join(out,'pass-manifest.json'),artifact('pass-manifest.json',await reframePhase(p,new Set(p.priorBlocks))),{flag:'wx',mode:0o600})}
 catch{console.error('Invalid phase');process.exitCode=2}
 }else main()
}

export async function reframePhase(manifest, blocks) {
  const { seal } = await import('./physical.mjs');
  return seal(manifest, blocks);
}
