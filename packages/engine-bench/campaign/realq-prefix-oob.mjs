// realq-prefix-oob.mjs — classe synthétique « prefix-oob » de la VM E (bundle
// time, station). Corps ES de recherche produits par le VRAI buildRequest de
// deces-backend, dont la clause `prefix` de date est ensuite raccourcie ou
// allongée à 1, 2, 3 ou 7 caractères.
//
// Pourquoi raccourcir après coup : RequestInput refuse toute date partielle qui
// n'est pas une année de 4 chiffres (400), donc le backend n'envoie jamais ces
// longueurs ; seul un appel direct au moteur les produit. Le correctif surch
// #29 (image 1fd9812) doit les servir sans OOM (bornes index_prefixes 4 à 6).
// Aucune valeur personnelle : dates, sexe et départements seulement.
//
//   tsx realq-prefix-oob.mjs <racine du dépôt matchID> <sortie.ndjson>
//
// La sortie suit le format d'entrée de `realq.mjs prepare` (`es`, `endpoint`,
// `statuses`, `count`, `esShape`, `sampleReasons`, `sampleRank`).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { clausesPrefixe } from './corpus-guard.mjs';

const ici = path.dirname(fileURLToPath(import.meta.url));
const [depot, sortie] = process.argv.slice(2);
if (!depot || !sortie) {
  console.error('usage : tsx realq-prefix-oob.mjs <racine du dépôt matchID> <sortie.ndjson>');
  process.exit(2);
}
const source = path.join(depot, 'packages/deces-backend/src');

// winston est une dépendance d'exécution de logger.ts (importé par
// buildRequest.ts) ; node_modules n'est pas installé : module factice.
const STUB = path.join(ici, '__winston_stub__.js');
const resoudre = Module._resolveFilename;
Module._resolveFilename = function (requete, ...reste) {
  if (requete === 'winston') return STUB;
  return resoudre.call(this, requete, ...reste);
};
const journal = { info() {}, warn() {}, error() {}, debug() {}, verbose() {} };
const factice = new Module(STUB);
factice.filename = STUB;
factice.loaded = true;
factice.exports = {
  createLogger: () => journal,
  format: { printf: (f) => f, combine: () => ({}), timestamp: () => ({}), json: () => ({}) },
  transports: { Console: function Console() {} },
};
Module._cache[STUB] = factice;
const exiger = createRequire(import.meta.url);
const { RequestInput } = exiger(path.join(source, 'models/requestInput.ts'));
const { buildRequest } = exiger(path.join(source, 'buildRequest.ts'));

const CHAMPS = { birthDate: 'DATE_NAISSANCE', deathDate: 'DATE_DECES' };
const VALEURS = {
  1: ['1', '2'],
  2: ['19', '20'],
  3: ['193', '201'],
  7: ['1936011', '2023120'],
};
const VARIANTES = [
  { nom: 'date seule', params: {} },
  { nom: 'date + sexe M', params: { sex: 'M' } },
  { nom: 'date + sexe F', params: { sex: 'F' } },
  { nom: 'date + département de décès', params: { deathDepartment: '75' } },
  { nom: 'date + page 2 de 50', params: { size: 50, page: 2 } },
];

/** Remplace la valeur de chaque clause `prefix` du champ par `valeur`. */
function remplacerPrefixe(noeud, champ, valeur) {
  if (Array.isArray(noeud)) return noeud.map((x) => remplacerPrefixe(x, champ, valeur));
  if (!noeud || typeof noeud !== 'object') return noeud;
  const copie = {};
  for (const [cle, v] of Object.entries(noeud)) {
    if (cle === 'prefix' && v && typeof v === 'object' && v[champ] !== undefined) {
      copie.prefix = { ...v, [champ]: typeof v[champ] === 'object' ? { ...v[champ], value: valeur } : valeur };
    } else {
      copie[cle] = remplacerPrefixe(v, champ, valeur);
    }
  }
  return copie;
}

const forme = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.map(forme);
  if (typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, forme(v[k])]));
  return typeof v;
};

const lignes = [];
const longueurs = {};
let i = 0;
for (const [api, champ] of Object.entries(CHAMPS)) {
  for (const [longueur, valeurs] of Object.entries(VALEURS)) {
    for (const [n, variante] of VARIANTES.entries()) {
      // Année de 4 chiffres valide pour RequestInput, puis la clause est réécrite.
      const annee = api === 'birthDate' ? '1936' : '2023';
      const entree = new RequestInput({ [api]: annee, ...variante.params });
      if (entree.errors.length) throw new Error(`RequestInput refuse ${variante.nom} (${entree.errors.length} erreur(s))`);
      const base = buildRequest(entree);
      const valeur = valeurs[n % valeurs.length];
      const corps = remplacerPrefixe(base, champ, valeur);
      const vus = clausesPrefixe(corps).prefixes.filter((p) => p.field === champ).map((p) => String(p.value).length);
      if (vus.length === 0 || vus.some((l) => l !== Number(longueur))) {
        throw new Error(`clause ${champ} de longueur ${vus.join(',') || 'absente'} au lieu de ${longueur} (${variante.nom})`);
      }
      longueurs[`${champ}:${longueur}`] = (longueurs[`${champ}:${longueur}`] || 0) + 1;
      i += 1;
      lignes.push({
        endpoint: 'GET /search (synthetic prefix-oob)',
        count: 1,
        statuses: {},
        synthetic: true,
        variant: variante.nom,
        es: corps,
        esShape: crypto.createHash('sha1').update(JSON.stringify(forme(corps))).digest('hex').slice(0, 8),
        sampleReasons: ['prefix_oob'],
        sampleRank: 0,
      });
    }
  }
}
fs.writeFileSync(sortie, `${lignes.map((l) => JSON.stringify(l)).join('\n')}\n`);
console.log(JSON.stringify({ schema: 'campaign-v1/realq-prefix-oob', lines: i, by_field_length: longueurs,
  source: 'deces-backend RequestInput + buildRequest (4-digit year), prefix value cut or extended', personal_values: false }));
