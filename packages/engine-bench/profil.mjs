#!/usr/bin/env node
// Profil d'usage de `deces-backend`, en deux étapes.
//
// 1. Collecte (à faire dans l'environnement source, journaux de test ou de prod) :
//      node profil.mjs --morgan <fichier|répertoire> [--formes <formes.json>] \
//        [--jours 7] [--mode reel|test] --out observations.json
//    Ne sortent que des agrégats : routes, champs combinés, fuzzy, classes de
//    dates, géo, tris, pages, latences, arrivées, jobs bulk dédupliqués.
//    Aucune valeur nominative, aucun identifiant de job, aucune URL brute.
//
// 2. Profil de rejeu déterministe (sur le poste de bench) :
//      node profil.mjs --observations observations.json [--identites <ndjson[.gz]>] \
//        [--seed 42] [--total-cas N] [--mode reel|test] --out profil.json
//    Chaque classe reproduit son effectif à l'arrondi près ; le rejeu s'appuie sur
//    des identités INSEE publiques (fichier fourni) ou, à défaut, sur un jeu
//    synthétique déterministe.
//
// En mode `reel`, un profil incomplet (jours manquants, absence de formes de
// recherche, jobs non dédupliqués) fait échouer la commande avec le code 1.

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { cleForme, formeRechercheGet, percentile } from './formes.mjs';

export { percentile };

const ISO_JOUR = (valeur) => String(valeur).slice(0, 10);

/** Classe une route de backend à partir de la méthode et de l'URL Morgan. */
export function classeRoute(methode, url) {
  const chemin = String(url || '').split('?')[0];
  const marqueur = chemin.indexOf('/api/v1');
  const relatif = marqueur >= 0 ? chemin.slice(marqueur + '/api/v1'.length) : chemin;
  if (/^\/search\/csv$/.test(relatif) && methode === 'POST') return 'bulk_soumission';
  if (/^\/search\/(csv|json)\/[^/]+$/.test(relatif)) return 'bulk_telechargement';
  if (relatif === '/search') return methode === 'GET' ? 'recherche_get' : 'recherche_post';
  if (/^\/id\/[^/]+$/.test(relatif)) return 'fiche_get';
  if (relatif === '/agg') return 'agregation';
  if (relatif === '/compare') return 'comparaison';
  if (relatif === '/version') return 'version';
  if (relatif === '/readiness' || relatif === '/health') return 'sante';
  if (/^\/(queue|docs)/.test(relatif)) return 'administration';
  return 'autre';
}

/** Analyse une ligne Morgan JSON ; renvoie null si elle n'est pas exploitable. */
export function parseMorganLine(ligne) {
  const texte = String(ligne || '').trim();
  if (!texte) return null;
  try {
    const parsed = JSON.parse(texte);
    const backend = parsed && parsed.backend;
    if (!backend || typeof backend !== 'object') return null;
    if (!backend['server-date']) return null;
    return backend;
  } catch {
    return null;
  }
}

const estNombre = (valeur) => typeof valeur === 'number' && Number.isFinite(valeur);

function fichiersMorgan(chemins) {
  const fichiers = [];
  for (const chemin of chemins) {
    const stats = statSync(chemin);
    if (stats.isDirectory()) {
      for (const nom of readdirSync(chemin).sort()) {
        if (/\.(log|ndjson|jsonl)(\.gz)?$/.test(nom)) fichiers.push(join(chemin, nom));
      }
    } else {
      fichiers.push(chemin);
    }
  }
  return fichiers;
}

function lireTexte(chemin) {
  const buffer = readFileSync(chemin);
  if (chemin.endsWith('.gz')) return gunzipSync(buffer).toString('utf8');
  return buffer.toString('utf8');
}

function compterDansFenetre(timestampsTries, debut, fin) {
  const borneBasse = (valeur) => {
    let bas = 0;
    let haut = timestampsTries.length;
    while (bas < haut) {
      const milieu = (bas + haut) >> 1;
      if (timestampsTries[milieu] < valeur) bas = milieu + 1;
      else haut = milieu;
    }
    return bas;
  };
  return borneBasse(fin) - borneBasse(debut);
}

function ajouterEffectif(carte, famille, forme, effectif = 1) {
  const cle = cleForme(famille, forme);
  const existant = carte.get(cle) || { id: cle, famille, forme, effectif: 0 };
  existant.effectif += effectif;
  carte.set(cle, existant);
}

/** Collecte les agrégats d'usage à partir des journaux Morgan et des formes. */
export function collecter(options) {
  const {
    morgan = [],
    formes,
    joursAttendus = 7,
    maxClasses = 50,
    mode = 'reel',
  } = options;

  const fichiers = fichiersMorgan(morgan);
  const entrees = [];
  let lignes = 0;
  let malformees = 0;

  for (const fichier of fichiers) {
    for (const ligne of lireTexte(fichier).split('\n')) {
      if (!ligne.trim()) continue;
      lignes += 1;
      const backend = parseMorganLine(ligne);
      if (!backend) {
        malformees += 1;
        continue;
      }
      entrees.push(backend);
    }
  }

  entrees.sort((a, b) => String(a['server-date']).localeCompare(String(b['server-date'])));

  const routes = {};
  const statuts = {};
  const latencesParRoute = new Map();
  const classes = new Map();
  const remplissageGet = {};
  let recherchesGet = 0;
  const minutes = new Map();
  const heures = new Array(24).fill(0);
  const instantsRecherche = [];
  const jobs = new Map();
  let jobsSansIdentifiant = 0;
  let soumissionsBulk = 0;
  let jobsRefuses = 0;
  let debuts = null;
  let fins = null;
  const jours = new Set();

  for (const backend of entrees) {
    const methode = String(backend.method || '').toUpperCase();
    const url = String(backend.url || '');
    const route = classeRoute(methode, url);
    const date = String(backend['server-date']);
    if (!debuts || date < debuts) debuts = date;
    if (!fins || date > fins) fins = date;
    jours.add(ISO_JOUR(date));

    routes[route] = (routes[route] || 0) + 1;
    const statut = backend['status-code'];
    statuts[String(statut)] = (statuts[String(statut)] || 0) + 1;

    const duree = Number(backend['response-time']);
    if (estNombre(duree)) {
      if (!latencesParRoute.has(route)) latencesParRoute.set(route, []);
      latencesParRoute.get(route).push(duree);
    }

    const minute = date.slice(0, 16);
    minutes.set(minute, (minutes.get(minute) || 0) + 1);
    const heure = Number(date.slice(11, 13));
    if (Number.isInteger(heure) && heure >= 0 && heure < 24) heures[heure] += 1;

    if (route === 'recherche_get') {
      const query = url.split('?')[1] || '';
      const forme = formeRechercheGet(query);
      ajouterEffectif(classes, 'recherche_get', forme);
      recherchesGet += 1;
      for (const champ of forme.champs) {
        remplissageGet[champ] = (remplissageGet[champ] || 0) + 1;
      }
      const instant = Date.parse(date);
      if (Number.isFinite(instant)) instantsRecherche.push(instant);
    } else if (route === 'recherche_post' || route === 'agregation' || route === 'comparaison') {
      const instant = Date.parse(date);
      if (Number.isFinite(instant)) instantsRecherche.push(instant);
    } else if (route === 'bulk_soumission') {
      if (Number(statut) === 429) jobsRefuses += 1;
      else soumissionsBulk += 1;
    } else if (route === 'bulk_telechargement') {
      const job = backend.job;
      if (!job || typeof job !== 'object' || job.id === undefined) {
        jobsSansIdentifiant += 1;
        continue;
      }
      const existant = jobs.get(job.id) || { id: job.id, telechargements: 0, lignes: null, colonnes: null };
      existant.telechargements += 1;
      if (estNombre(job.rows)) existant.lignes = job.rows;
      if (estNombre(job.columns)) existant.colonnes = job.columns;
      if (estNombre(job.processing_time)) existant.duree = job.processing_time;
      if (estNombre(job.processing_rate)) existant.debit = job.processing_rate;
      if (estNombre(job.waiting_time)) existant.attente = job.waiting_time;
      existant.derniere = date;
      jobs.set(job.id, existant);
    }
  }

  // Formes d'entrée (corps POST, options CSV) fournies par formes.mjs.
  let formesSource = null;
  let formesLignesParFichier = null;
  let optionsBulk = new Map();
  if (formes) {
    const agregat = JSON.parse(lireTexte(formes));
    formesSource = basename(formes);
    for (const forme of agregat.formes || []) {
      if (forme.famille === 'bulk') {
        const cle = `bulk|${JSON.stringify(forme.forme.options)}`;
        const existant = optionsBulk.get(cle) || { options: forme.forme.options, effectif: 0 };
        existant.effectif += forme.effectif;
        optionsBulk.set(cle, existant);
      }
      ajouterEffectif(classes, forme.famille, forme.forme, forme.effectif);
    }
    formesLignesParFichier = agregat.lignesParFichier || null;
  }

  // Plafonne le nombre de classes : la queue est regroupée, sans perte d'effectif.
  let classesTriees = [...classes.values()].sort((a, b) => {
    if (a.famille !== b.famille) return a.famille < b.famille ? -1 : 1;
    if (a.effectif !== b.effectif) return b.effectif - a.effectif;
    return a.id < b.id ? -1 : 1;
  });
  if (classesTriees.length > maxClasses) {
    const gardees = classesTriees.slice(0, maxClasses - 1);
    const queue = classesTriees.slice(maxClasses - 1);
    const effectif = queue.reduce((total, item) => total + item.effectif, 0);
    gardees.push({
      id: 'autre|regroupe',
      famille: 'autre',
      forme: { regroupe: true, familles: [...new Set(queue.map((item) => item.famille))].sort() },
      effectif,
    });
    classesTriees = gardees;
  }

  const latences = {};
  for (const [route, valeurs] of [...latencesParRoute.entries()].sort()) {
    latences[route] = {
      n: valeurs.length,
      p50: round3(percentile(valeurs, 0.5)),
      p95: round3(percentile(valeurs, 0.95)),
      p99: round3(percentile(valeurs, 0.99)),
    };
  }
  const toutesDurees = [...latencesParRoute.values()].flat();
  latences.toutes = {
    n: toutesDurees.length,
    p50: round3(percentile(toutesDurees, 0.5)),
    p95: round3(percentile(toutesDurees, 0.95)),
    p99: round3(percentile(toutesDurees, 0.99)),
  };

  const minutesComptees = [...minutes.values()];
  const creneauPointe = heures.indexOf(Math.max(...heures));

  const jobsListe = [...jobs.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const lignesJobs = jobsListe.map((job) => job.lignes).filter(estNombre);
  const debits = jobsListe.map((job) => job.debit).filter(estNombre);
  const dureesJobs = jobsListe.map((job) => job.duree).filter(estNombre);
  const recherchesPendant = [];
  instantsRecherche.sort((a, b) => a - b);
  for (const job of jobsListe) {
    if (!estNombre(job.duree)) continue;
    const fin = Date.parse(job.derniere);
    if (!Number.isFinite(fin)) continue;
    const debut = fin - job.duree * 1000;
    recherchesPendant.push(compterDansFenetre(instantsRecherche, debut, fin));
  }

  const joursCouverts = jours.size;
  const manques = [];
  if (joursCouverts < joursAttendus) manques.push('jours');
  if (!classesTriees.some((item) => item.famille === 'recherche_get' || item.famille === 'recherche_post')) {
    manques.push('recherches');
  }
  if (soumissionsBulk > 0 && !formes) manques.push('formes');
  if ((soumissionsBulk > 0 || routes.bulk_telechargement) && jobsListe.length === 0) manques.push('bulk');
  if (!toutesDurees.length) manques.push('latences');

  const observations = {
    meta: {
      mode,
      fenetre: {
        debut: debuts,
        fin: fins,
        jours: joursCouverts,
        joursAttendus,
      },
      source: {
        morgan: fichiers.map((fichier) => basename(fichier)).sort(),
        formes: formesSource,
        lignes,
        malformees,
      },
      couverture: {
        joursCouverts,
        joursAttendus,
        routesConnues: Object.keys(routes).filter((route) => route !== 'autre').length,
        routesInconnues: routes.autre || 0,
        recherchesGet,
        soumissionsBulk,
        jobsDedupliques: jobsListe.length,
        jobsSansIdentifiant,
        complet: manques.length === 0,
        manques,
      },
    },
    routes,
    statuts,
    remplissage: {
      recherche_get: Object.fromEntries(
        Object.entries(remplissageGet)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([champ, compte]) => [`${champ}`, round3(compte / (recherchesGet || 1))]),
      ),
    },
    fuzzy: compterFuzzy(classesTriees),
    classes: classesTriees,
    latences,
    arrivees: {
      minutesObservees: minutes.size,
      parMinuteMax: minutesComptees.length ? Math.max(...minutesComptees) : 0,
      parMinuteP95: round3(percentile(minutesComptees, 0.95)),
      creneauPointe: `${String(creneauPointe).padStart(2, '0')}:00`,
      parHeure: heures,
    },
    bulk: {
      soumissions: soumissionsBulk,
      refuses429: jobsRefuses,
      telechargements: routes.bulk_telechargement || 0,
      jobs: jobsListe.length,
      lignesParFichier: lignesJobs.length
        ? {
            n: lignesJobs.length,
            min: Math.min(...lignesJobs),
            max: Math.max(...lignesJobs),
            p50: round3(percentile(lignesJobs, 0.5)),
          }
        : null,
      colonnes: jobsListe.map((job) => job.colonnes).filter(estNombre).sort((a, b) => a - b),
      options: [...optionsBulk.values()].sort((a, b) => b.effectif - a.effectif),
      dureeTraitement: dureesJobs.length
        ? {
            n: dureesJobs.length,
            p50: round3(percentile(dureesJobs, 0.5)),
            max: round3(Math.max(...dureesJobs)),
          }
        : null,
      debitLignesParSeconde: debits.length
        ? {
            n: debits.length,
            p50: round3(percentile(debits, 0.5)),
            max: round3(Math.max(...debits)),
          }
        : null,
      recherchesPendantJob: recherchesPendant.length
        ? {
            n: recherchesPendant.length,
            p50: round3(percentile(recherchesPendant, 0.5)),
            max: Math.max(...recherchesPendant),
          }
        : null,
      formesLignesParFichier,
    },
  };
  return observations;
}

function round3(valeur) {
  if (valeur === null || valeur === undefined || !Number.isFinite(valeur)) return valeur;
  return Math.round(valeur * 1000) / 1000;
}

function compterFuzzy(classes) {
  const comptes = { actif: 0, inactif: 0, absent: 0, invalide: 0 };
  let total = 0;
  for (const item of classes) {
    if (item.famille !== 'recherche_get' && item.famille !== 'recherche_post') continue;
    const classe = item.forme.fuzzy || 'absent';
    comptes[classe] = (comptes[classe] || 0) + item.effectif;
    total += item.effectif;
  }
  return {
    ...comptes,
    partActif: total ? round3(comptes.actif / total) : 0,
  };
}

/**
 * Répartit des effectifs sur un total cible à l'échelle 1 : plus fort reste.
 *
 * Chaque classe reçoit la partie entière de son effectif exact, puis les unités
 * restantes vont aux plus forts restes (départage par index de classe). Le total
 * planifié **égale** la cible et chaque classe s'écarte de moins d'une unité
 * (< 1), au lieu d'additionner des arrondis indépendants dont la somme dérive
 * (revue point 9).
 */
export function repartir(effectifs, total) {
  const somme = effectifs.reduce((a, b) => a + b, 0);
  if (somme === 0 || total <= 0) {
    return { planifies: effectifs.map(() => 0), echelle: 0, ecartMax: 0, cible: 0, total: 0, methode: 'plus-fort-reste' };
  }
  const echelle = Math.min(1, total / somme);
  const exact = effectifs.map((effectif) => effectif * echelle);
  const cible = Math.round(exact.reduce((a, b) => a + b, 0));
  const planifies = exact.map((valeur) => Math.floor(valeur));
  let reste = cible - planifies.reduce((a, b) => a + b, 0);
  const ordre = exact
    .map((valeur, index) => ({ index, reste: valeur - Math.floor(valeur) }))
    .sort((a, b) => (b.reste === a.reste ? a.index - b.index : b.reste - a.reste));
  let curseur = 0;
  while (reste > 0 && ordre.length > 0) {
    planifies[ordre[curseur % ordre.length].index] += 1;
    curseur += 1;
    reste -= 1;
  }
  const ecartMax = planifies.reduce(
    (maximum, planifie, index) => Math.max(maximum, Math.abs(planifie - exact[index])),
    0,
  );
  return {
    planifies,
    echelle,
    ecartMax: round3(ecartMax),
    cible,
    total: planifies.reduce((a, b) => a + b, 0),
    methode: 'plus-fort-reste',
  };
}

// Identités publiques de repli : personnes décédées notoires, données publiques.
const IDENTITES_SYNTHETIQUES = [
  { uid: 'pub_1', nom: 'CURIE', prenoms: 'MARIE', sexe: 'F', dateNaissance: '18671107' },
  { uid: 'pub_2', nom: 'POMPIDOU', prenoms: 'GEORGES', sexe: 'M', dateNaissance: '19110705' },
  { uid: 'pub_3', nom: 'VEIL', prenoms: 'SIMONE', sexe: 'F', dateNaissance: '19270713' },
  { uid: 'pub_4', nom: 'MOULIN', prenoms: 'JEAN', sexe: 'M', dateNaissance: '18990620' },
  { uid: 'pub_5', nom: 'BADINTER', prenoms: 'ROBERT', sexe: 'M', dateNaissance: '19280330' },
  { uid: 'pub_6', nom: 'AUBRAC', prenoms: 'LUCIE', sexe: 'F', dateNaissance: '19130629' },
  { uid: 'pub_7', nom: 'DE GAULLE', prenoms: 'CHARLES', sexe: 'M', dateNaissance: '18901122' },
  { uid: 'pub_8', nom: 'BERLIOZ', prenoms: 'HECTOR', sexe: 'M', dateNaissance: '18031211' },
  { uid: 'pub_9', nom: 'SAND', prenoms: 'GEORGE', sexe: 'F', dateNaissance: '18040701' },
  { uid: 'pub_10', nom: 'ZAY', prenoms: 'JEAN', sexe: 'M', dateNaissance: '19040806' },
  { uid: 'pub_11', nom: 'TILLION', prenoms: 'GERMAINE', sexe: 'F', dateNaissance: '19070530' },
  { uid: 'pub_12', nom: 'CASSOU', prenoms: 'JEAN', sexe: 'M', dateNaissance: '18970709' },
];

const POINTS_GEO = [
  { ville: 'Paris', code: '75056', latitude: 48.8566, longitude: 2.3522 },
  { ville: 'Marseille', code: '13055', latitude: 43.2965, longitude: 5.3698 },
  { ville: 'Lyon', code: '69123', latitude: 45.764, longitude: 4.8357 },
];

/** Charge le jeu d'identités : fichier INSEE public ou repli synthétique. */
export function lireIdentites(chemin) {
  if (!chemin) {
    return { source: 'synthetique', identites: IDENTITES_SYNTHETIQUES };
  }
  const lignes = lireTexte(chemin).split('\n').filter((ligne) => ligne.trim());
  const identites = [];
  const vus = new Set();
  for (const ligne of lignes) {
    let record;
    try {
      record = JSON.parse(ligne);
    } catch {
      continue;
    }
    const source = record && record.index ? null : record;
    if (!source) continue;
    const nom = source.NOM;
    const prenoms = source.PRENOMS || source.PRENOM;
    const dateNaissance = source.DATE_NAISSANCE || source.DATE_NAISSANCE_NORM;
    const uid = source.UID || source._id;
    if (!nom || !prenoms || !dateNaissance || !uid || vus.has(uid)) continue;
    vus.add(uid);
    identites.push({
      uid: String(uid),
      nom: String(nom),
      prenoms: String(prenoms),
      sexe: source.SEXE === 'F' ? 'F' : 'M',
      dateNaissance: String(dateNaissance),
    });
  }
  identites.sort((a, b) => (a.uid < b.uid ? -1 : 1));
  if (!identites.length) throw new Error(`aucune identité exploitable dans ${chemin}`);
  return { source: basename(chemin), identites };
}

function dateFormatee(dateNaissance, classe) {
  const texte = String(dateNaissance);
  const annee = texte.slice(0, 4);
  const jour = texte.slice(6, 8);
  const mois = texte.slice(4, 6);
  switch (classe) {
    case 'annee':
      return annee;
    case 'mois':
      return `${annee}-${mois}`;
    case 'jour-iso':
      return `${annee}-${mois}-${jour}`;
    case 'jour-fr':
      return `${jour}/${mois}/${annee}`;
    case 'jour-compact':
      return texte;
    case 'intervalle':
      return `${annee}-${annee}`;
    case 'autre':
      return texte;
    default:
      return undefined;
  }
}

function requeteDepuisForme(classe) {
  const { famille, forme } = classe;
  const identite = classe.identite;
  const prenom = identite.prenoms.split(' ')[0];
  const parametres = {};
  for (const champ of forme.champs || []) {
    if (champ === 'firstName') parametres.firstName = prenom;
    else if (champ === 'lastName') parametres.lastName = identite.nom;
    else if (champ === 'sex') parametres.sex = identite.sexe;
    else if (champ === 'birthDate') parametres.birthDate = dateFormatee(identite.dateNaissance, (forme.dates || {}).birthDate);
    else if (champ === 'deathDate') parametres.deathDate = dateFormatee(identite.dateNaissance, (forme.dates || {}).deathDate);
    else if (champ === 'birthGeoPoint' || champ === 'deathGeoPoint') {
      const point = POINTS_GEO[(classe.identiteIndex || 0) % POINTS_GEO.length];
      parametres[champ] = { ville: point.ville, code: point.code, latitude: point.latitude, longitude: point.longitude };
    } else if (champ === 'q') parametres.q = `${prenom} ${identite.nom}`;
    else if (champ === 'fuzzy') parametres.fuzzy = forme.fuzzy === 'actif';
    else if (champ === 'size' && forme.taille) parametres.size = forme.taille;
    else if (champ === 'page' && forme.page) parametres.page = forme.page;
    else if (champ === 'sort' && (forme.tri || []).length) {
      parametres.sort = forme.tri.map((entree) => {
        const [champTri, sens] = entree.split(':');
        return { [champTri]: sens };
      });
    } else if (champ === 'scroll') parametres.scroll = '1m';
    else if (champ === 'headerLang' && forme.headerLang === 'french') parametres.headerLang = 'french';
    else if (champ === 'source') parametres.source = 'INSEE';
  }
  if (famille === 'agregation') {
    return { methode: 'POST', chemin: '/deces/api/v1/agg', corps: { ...parametres, aggs: forme.aggs || [] } };
  }
  if (famille === 'bulk') {
    return {
      methode: 'POST',
      chemin: '/deces/api/v1/search/csv',
      fichier: {
        colonnes: forme.colonnesMappees || [],
        lignes: classe.lignesBulk || 50,
        options: forme.options || {},
      },
    };
  }
  if (famille === 'recherche_get') {
    return { methode: 'GET', chemin: '/deces/api/v1/search', parametres };
  }
  return { methode: 'POST', chemin: '/deces/api/v1/search', corps: parametres };
}

/** Construit le profil de rejeu déterministe à partir des observations. */
export function construireProfil(observations, options = {}) {
  const {
    identites: cheminIdentites,
    seed = 42,
    totalCas,
    maxCas = 2000,
    mode = 'reel',
  } = options;

  const avertissements = [];
  const meta = observations && observations.meta;
  if (!meta || !meta.fenetre || !meta.source || !meta.couverture) {
    throw new Error('observations incomplètes : meta.fenetre, meta.source et meta.couverture sont requis');
  }
  if (mode === 'reel' && !meta.couverture.complet) {
    throw new Error(
      `profil incomplet en mode réel : ${(meta.couverture.manques || []).join(', ') || 'couverture insuffisante'}`,
    );
  }
  if (!meta.couverture.complet) {
    avertissements.push(`couverture incomplète : ${(meta.couverture.manques || []).join(', ')}`);
  }

  const classes = [...(observations.classes || [])].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!classes.length) throw new Error('observations sans classe de forme');
  const effectifs = classes.map((item) => item.effectif);
  const totalObserve = effectifs.reduce((a, b) => a + b, 0);
  const cible = Math.min(totalCas === undefined ? totalObserve : totalCas, maxCas, totalObserve);
  const { planifies, echelle, ecartMax } = repartir(effectifs, cible);

  const jeu = lireIdentites(cheminIdentites);
  const identites = jeu.identites;
  const cas = [];
  let curseur = 0;
  classes.forEach((classe, index) => {
    for (let iter = 0; iter < planifies[index]; iter += 1) {
      const identiteIndex = (curseur + seed) % identites.length;
      const identite = identites[identiteIndex];
      const descripteur = {
        classe: classe.id,
        famille: classe.famille,
        forme: classe.forme,
        identiteIndex,
        identite,
        lignesBulk:
          classe.famille === 'bulk'
            ? Math.max(
                1,
                Math.round(
                  observations.bulk &&
                    observations.bulk.lignesParFichier &&
                    observations.bulk.lignesParFichier.p50
                    ? observations.bulk.lignesParFichier.p50
                    : 50,
                ),
              )
            : undefined,
      };
      cas.push({
        ...requeteDepuisForme(descripteur),
        classe: classe.id,
        famille: classe.famille,
        identite: { nom: identite.nom, prenoms: identite.prenoms, sexe: identite.sexe, dateNaissance: identite.dateNaissance },
      });
      curseur += 1;
    }
  });

  return {
    meta: {
      fenetre: meta.fenetre,
      source: meta.source,
      couverture: meta.couverture,
      mode,
      seed,
      identites: { source: jeu.source, n: identites.length },
      echelle: round3(echelle),
      totalObserve,
      totalCible: cible,
      totalPlanifie: cas.length,
      verification: {
        methode: 'plus-fort-reste',
        ecartMax,
        tolerance: 1,
        // Le total planifié égale la cible ; chaque classe s'écarte de < 1.
        totalExact: cas.length === cible,
        ok: ecartMax < 1 && cas.length === cible,
      },
      avertissements,
    },
    classes: classes.map((classe, index) => ({
      id: classe.id,
      famille: classe.famille,
      forme: classe.forme,
      observe: classe.effectif,
      planifie: planifies[index],
    })),
    rejeu: {
      total: cas.length,
      cas,
    },
  };
}

function parseArgs(argv) {
  const args = { morgan: [], mode: 'reel' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--morgan') args.morgan.push(argv[++i]);
    else if (token === '--formes') args.formes = argv[++i];
    else if (token === '--observations') args.observations = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--jours') args.jours = Number(argv[++i]);
    else if (token === '--identites') args.identites = argv[++i];
    else if (token === '--seed') args.seed = Number(argv[++i]);
    else if (token === '--total-cas') args.totalCas = Number(argv[++i]);
    else if (token === '--max-cas') args.maxCas = Number(argv[++i]);
    else if (token === '--max-classes') args.maxClasses = Number(argv[++i]);
    else if (token === '--mode') args.mode = argv[++i];
    else {
      console.error(`profil.mjs : argument inconnu ${token}`);
      process.exit(2);
    }
  }
  if (!args.out || (!args.morgan.length && !args.observations)) {
    console.error(
      'usage : node profil.mjs --morgan <fichier|répertoire> [--formes <formes.json>] [--jours 7] [--mode reel|test] --out observations.json\n' +
        '        node profil.mjs --observations observations.json [--identites <ndjson[.gz]>] [--seed 42] [--total-cas N] --out profil.json',
    );
    process.exit(2);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const sortie = args.observations
      ? construireProfil(JSON.parse(lireTexte(args.observations)), {
          identites: args.identites,
          seed: args.seed,
          totalCas: args.totalCas,
          maxCas: args.maxCas,
          mode: args.mode,
        })
      : collecter({
          morgan: args.morgan,
          formes: args.formes,
          joursAttendus: args.jours === undefined ? 7 : args.jours,
          maxClasses: args.maxClasses === undefined ? 50 : args.maxClasses,
          mode: args.mode,
        });
    writeFileSync(args.out, `${JSON.stringify(sortie, null, 2)}\n`);
    if (args.observations) {
      console.log(
        `profil.mjs : ${sortie.meta.totalPlanifie} cas planifiés sur ${sortie.classes.length} classes (écart max ${sortie.meta.verification.ecartMax}), fenêtre ${sortie.meta.fenetre.debut} → ${sortie.meta.fenetre.fin}`,
      );
    } else {
      console.log(
        `profil.mjs : ${sortie.meta.source.lignes} lignes, ${sortie.classes.length} classes, ${sortie.meta.couverture.joursCouverts}/${sortie.meta.fenetre.joursAttendus} jours, complet=${sortie.meta.couverture.complet}`,
      );
    }
  } catch (error) {
    console.error(`profil.mjs : ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
