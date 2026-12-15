import test from 'node:test';
import assert from 'node:assert/strict';
import { casDeBase, casDepuisProfil, csvBulk, IDENTITES } from './cas.mjs';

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
