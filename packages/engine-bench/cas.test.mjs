import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGG_PAGE_COMPOSITE,
  AGG_SONDE_CAP_MS,
  CAS_SONDE_AGG,
  casDeBase,
  casDepuisProfil,
  csvBulk,
  exportCsvCorrespond,
  FILTRE_EXPORT_CSV,
  IDENTITES,
  PLAFOND_EXPORT_CSV,
  statutDeclare,
  STATUTS_PAR_ECHELLE,
  TOTAUX_EXPORT_CSV,
} from './cas.mjs';

const parId = (cas) => Object.fromEntries(cas.map((entree) => [entree.id, entree]));

test('le catalogue porte bulk_100 et bulk_200 sans déclarer d’échec attendu (défaut #140 corrigé)', () => {
  const cas = parId(casDeBase({ smoke: true }));
  const volumes = ['bulk_49', 'bulk_50', 'bulk_51', 'bulk_100', 'bulk_200'].filter((id) => cas[id]);
  assert.deepEqual(volumes, ['bulk_49', 'bulk_50', 'bulk_51', 'bulk_100', 'bulk_200']);
  assert.equal(cas.bulk_100.lignes, 100);
  assert.equal(cas.bulk_200.lignes, 200);

  // Défaut des multiples de 50 corrigé côté backend (`05c80617`, PR #140) : les
  // volumes doivent passer normalement, une déclaration sortirait en bloquant.
  for (const id of volumes) {
    assert.equal(cas[id].flux, 'bulk');
    assert.equal(cas[id].echecAttendu, undefined);
  }

  // Les deux sorties du flux sont couvertes par un invariant.
  for (const id of volumes) {
    assert.deepEqual(cas[id].invariants, { csvLignes: 'job-rows', jsonLignes: 'job-rows' });
  }
});

test('le catalogue garde ses formes, ses témoins et ses erreurs assumées', () => {
  const cas = casDeBase({ smoke: true });
  const ids = cas.map((entree) => entree.id);
  assert.equal(new Set(ids).size, ids.length, 'identifiants de cas uniques');
  assert.equal(parId(cas).bulk_concurrent, undefined, 'bulk_concurrent hors smoke');

  const complet = parId(casDeBase());
  assert.equal(complet.bulk_concurrent.flux, 'bulk-concurrent');
  assert.equal(complet.bulk_concurrent.jobs, 2);
  assert.equal(complet.bulk_concurrent.echecAttendu, undefined);

  assert.equal(parId(cas).search_q_get.control, 'positive');
  assert.equal(parId(cas).search_zero_result.control, undefined);
  const erreurs = cas.filter((entree) => entree.erreurAttendue).map((entree) => entree.statutAttendu);
  assert.deepEqual(erreurs, [400, 400, 400, 400]);
  // Aucun cas hors flux ne déclare d'échec attendu.
  for (const entree of cas) {
    if (entree.flux === undefined) assert.equal(entree.echecAttendu, undefined);
  }
});

test('le CSV des flux reste bien formé, avec sa ligne finale', () => {
  const texte = csvBulk(3);
  assert.equal(texte.endsWith('\n'), true);
  const lignes = texte.split('\n');
  assert.equal(lignes[0], 'Prenom,Nom,Date');
  assert.equal(lignes.length, 5); // en-tête + 3 lignes + ligne vide finale
  assert.equal(lignes[1], `${IDENTITES[0].prenoms.split(' ')[0]},${IDENTITES[0].nom},01/10/1930`);
  assert.equal(csvBulk(200).split('\n').length, 202);
});

test('un profil de rejeu se traduit en cas HTTP sans perdre les volumes bulk', () => {
  const profil = {
    rejeu: {
      cas: [
        { famille: 'recherche_get', chemin: '/deces/api/v1/search', parametres: { lastName: 'RUMIANO', size: 10 } },
        { famille: 'bulk', fichier: { lignes: 120, colonnes: ['lastName'], options: { sep: ';' } } },
      ],
    },
  };
  const cas = casDepuisProfil(profil);
  assert.equal(cas.length, 2);
  assert.equal(cas[0].path, '/deces/api/v1/search?lastName=RUMIANO&size=10');
  assert.equal(cas[1].flux, 'bulk-profil');
  assert.equal(cas[1].lignes, 120);
  assert.equal(cas[1].options.sep, ';');
});

test('les cas géo ne sont jamais des témoins positifs et portent leur note de couverture (B9)', () => {
  for (const cas of [casDeBase(), casDeBase({ smoke: true })]) {
    const geo = cas.filter((entree) => entree.id.startsWith('search_geo_'));
    assert.deepEqual(geo.map((entree) => entree.id), ['search_geo_birth', 'search_geo_death']);
    for (const entree of geo) {
      assert.equal(entree.control, undefined, `${entree.id} ne peut pas être positif : le corpus n'a pas de GEOPOINT`);
      assert.equal(entree.note, 'no GEOPOINT in corpus');
      assert.equal(entree.statutAttendu, 200);
    }
  }
});

test('sous temoins, id_get lit l’UID à l’échelle du corpus et rien d’autre ne bouge (B9)', () => {
  const base = parId(casDeBase());
  assert.equal(base.id_get.path, `/deces/api/v1/id/${IDENTITES[0].uid}`);

  // Rapport de `temoins-28M.mjs` : le même témoin, avec son UID réel.
  const temoins = {
    schema: 'bench.temoins.v1',
    documents: 28917511,
    recherches: [
      { nom: IDENTITES[0].nom, prenoms: IDENTITES[0].prenoms, naissance: IDENTITES[0].naissance, uid: 'ins_04123456' },
      { nom: IDENTITES[1].nom, prenoms: IDENTITES[1].prenoms, naissance: IDENTITES[1].naissance, uid: 'ins_05000002' },
    ],
  };
  const avec = parId(casDeBase({ temoins }));
  assert.equal(avec.id_get.path, '/deces/api/v1/id/ins_04123456');
  assert.equal(avec.id_get.control, 'positive', 'le témoin reste positif : il doit rendre une réponse non vide');
  // Un UID de la tranche ne désigne personne à 28,9 M : le cas ne doit plus le lire.
  assert.equal(JSON.stringify(avec).includes(IDENTITES[0].uid), false);

  // Un rapport qui ne porte pas ce témoin laisse le catalogue tel quel (pas de
  // substitution silencieuse par un autre UID).
  const partiel = parId(casDeBase({ temoins: { schema: 'bench.temoins.v1', recherches: [temoins.recherches[1]] } }));
  assert.equal(partiel.id_get.path, `/deces/api/v1/id/${IDENTITES[0].uid}`);

  // Hors id_get, aucune différence : le reste du catalogue ne dépend pas de l'échelle.
  for (const id of Object.keys(base)) {
    if (id === 'id_get') continue;
    assert.deepEqual(avec[id], base[id], `le cas ${id} ne doit pas dépendre de l’échelle`);
  }
});

test('les deux exports CSV de recherche demandent leur compagnon de tri (exec-rehearsal §7)', () => {
  for (const cas of [casDeBase(), casDeBase({ smoke: true })]) {
    const exports = cas.filter((entree) => entree.compagnonTri);
    assert.deepEqual(exports.map((entree) => entree.id), ['search_csv_export', 'search_csv_header_french']);
    for (const entree of exports) {
      assert.equal(entree.kind, 'search');
      assert.equal(entree.headers.accept, 'text/csv');
      assert.deepEqual(entree.invariants, { csvLignes: 'total-results' });
    }
  }
});

// exec-rehearsal §8 : `{sex:'F'}` couvre la moitié du corpus complet ; à 28,9 M
// le backend répond 402 (`total >= 500000`) des deux côtés et l'export CSV ne
// compare plus rien.
test('§8 l’export CSV de recherche garde sa forme (ex aequo, compagnon) avec un total mesuré sous le plafond aux deux échelles', () => {
  for (const cas of [casDeBase(), casDeBase({ smoke: true })]) {
    const entree = cas.find((item) => item.id === 'search_csv_export');
    assert.deepEqual(JSON.parse(entree.body), { sex: 'F', deathDate: '01/12/2023-31/01/2024' });
    assert.deepEqual(JSON.parse(entree.body), FILTRE_EXPORT_CSV);
    assert.notDeepEqual(JSON.parse(entree.body), { sex: 'F' }, 'l’ancien filtre sort en 402 à 28,9 M');
    assert.equal(entree.kind, 'search');
    assert.equal(entree.method, 'POST');
    assert.equal(entree.headers.accept, 'text/csv');
    assert.equal(entree.statutAttendu, 200);
    assert.equal(entree.compagnonTri, true, 'la règle owner des ex aequo (compagnon de tri) reste appliquée');
    assert.deepEqual(entree.invariants, { csvLignes: 'total-results' });
  }
  assert.equal(PLAFOND_EXPORT_CSV, 500000);
  for (const [echelle, mesure] of Object.entries(TOTAUX_EXPORT_CSV)) {
    assert.ok(Number.isInteger(mesure.total) && mesure.total > 0, `${echelle} : total mesuré`);
    assert.ok(mesure.total < PLAFOND_EXPORT_CSV, `${echelle} : ${mesure.total} sous le plafond`);
  }
  // Plusieurs pages de scroll de 1 000 dès 10 000 : le compagnon traverse des pages.
  assert.ok(TOTAUX_EXPORT_CSV['10k'].total > 2000);
  // Le motif du changement, mesuré : l'ancien filtre dépasse le plafond à 28,9 M.
  assert.ok(TOTAUX_EXPORT_CSV['28.9M'].ancien_sexe_f >= PLAFOND_EXPORT_CSV);
  // Prédicat de comptage : bornes incluses, sexe exigé.
  assert.equal(exportCsvCorrespond({ SEXE: 'F', DATE_DECES: '20231201' }), true);
  assert.equal(exportCsvCorrespond({ SEXE: 'F', DATE_DECES: '20240131' }), true);
  assert.equal(exportCsvCorrespond({ SEXE: 'F', DATE_DECES: '20231130' }), false);
  assert.equal(exportCsvCorrespond({ SEXE: 'F', DATE_DECES: '20240201' }), false);
  assert.equal(exportCsvCorrespond({ SEXE: 'M', DATE_DECES: '20240110' }), false);
  assert.equal(exportCsvCorrespond({ SEXE: 'F' }), false);
});

test('§8 statuts par échelle : le catalogue 10 000 et le catalogue 28,9 M suivent la table, cas par cas', () => {
  const temoins = {
    schema: 'bench.temoins.v1',
    documents: 28917511,
    recherches: [{ nom: IDENTITES[0].nom, prenoms: IDENTITES[0].prenoms, naissance: IDENTITES[0].naissance, uid: 'FKF_t6UbcXhg' }],
  };
  const dixMille = casDeBase();
  const complet = casDeBase({ temoins });
  assert.deepEqual(dixMille.map((entree) => entree.id), complet.map((entree) => entree.id), 'mêmes cas, même ordre aux deux échelles');
  assert.deepEqual(Object.keys(STATUTS_PAR_ECHELLE).sort(), dixMille.map((entree) => entree.id).sort(), 'la table couvre tout le catalogue, rien de plus');
  for (const [cas, echelle] of [[dixMille, '10k'], [complet, '28.9M']]) {
    for (const entree of cas) {
      assert.equal(statutDeclare(entree), STATUTS_PAR_ECHELLE[entree.id][echelle], `${entree.id} à ${echelle}`);
    }
  }
  // Le catalogue réduit (smoke) n'invente aucun statut.
  for (const entree of casDeBase({ smoke: true })) {
    assert.equal(statutDeclare(entree), STATUTS_PAR_ECHELLE[entree.id]['10k'], `${entree.id} (smoke)`);
  }
  // Seule différence d'échelle : l'UID de id_get.
  const differents = dixMille.filter((entree, index) => JSON.stringify(entree) !== JSON.stringify(complet[index])).map((entree) => entree.id);
  assert.deepEqual(differents, ['id_get']);
});

test('run-d : agg sexe × nom non borné hors catalogue, remplacé par des agrégats bornés ; sonde plafonnée à 300 s', () => {
  const catalogue = casDeBase();
  const ids = catalogue.map((cas) => cas.id);
  assert.equal(ids.includes('agg_post_sex_lastname'), false);
  for (const id of ['agg_get_sex', 'agg_get_deathage_lastname', 'agg_get_deathdate_lastname', 'agg_post_sex_lastname_day']) assert.ok(ids.includes(id), id);
  const jour = catalogue.find((cas) => cas.id === 'agg_post_sex_lastname_day');
  assert.deepEqual(JSON.parse(jour.body), { aggs: ['sex', 'lastName'], deathDate: '15/01/2024' });
  assert.equal(CAS_SONDE_AGG.id, 'agg_post_sex_lastname');
  assert.equal(CAS_SONDE_AGG.exclu, true);
  assert.equal(CAS_SONDE_AGG.timeoutMs, 300000);
  assert.equal(AGG_SONDE_CAP_MS, 300000);
  assert.equal(AGG_PAGE_COMPOSITE, 1000);
  assert.deepEqual(catalogue.filter((cas) => cas.timeoutMs !== undefined).map((cas) => cas.id), []);
});
