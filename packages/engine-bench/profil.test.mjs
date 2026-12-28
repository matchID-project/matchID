import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleForme, compteFormes, formeBulk, formeRechercheGet, lireEnregistrements } from './formes.mjs';
import { classeRoute, collecter, construireProfil, parseMorganLine, repartir } from './profil.mjs';
import { dossierTemporaire } from './chemins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures');
const MORGAN = join(FIXTURES, 'morgan-test-7j.ndjson');
const FORMES = join(FIXTURES, 'formes-test.ndjson');
const IDENTITES = join(FIXTURES, 'identites-test.ndjson');

const VALEURS_SENSIBLES = ['JEANTEST', 'DUPONTSECRET', 'AUBRAC', 'MOULIN', 'CURIE', 'VEIL'];

const travaillerDansUnDossier = (callback) => {
  const dossier = dossierTemporaire('profil-test-');
  try {
    return callback(dossier);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
};

const executer = (script, args, options = {}) =>
  spawnSync(process.execPath, [join(HERE, script), ...args], { encoding: 'utf8', ...options });

const observationsDeTest = (dossier, options = {}) => {
  const formes = spawnSync(
    process.execPath,
    [join(HERE, 'formes.mjs'), '--in', FORMES, '--out', join(dossier, 'formes.json')],
    { encoding: 'utf8' },
  );
  assert.equal(formes.status, 0, formes.stderr);
  const run = executer('profil.mjs', [
    '--morgan',
    MORGAN,
    '--formes',
    join(dossier, 'formes.json'),
    '--mode',
    'test',
    '--out',
    join(dossier, options.nom || 'observations.json'),
  ]);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(readFileSync(join(dossier, options.nom || 'observations.json'), 'utf8'));
};

test('formes.mjs agrège par classe sans retenir de valeurs', () => {
  const records = lireEnregistrements(FORMES);
  const agregat = compteFormes(records, { source: 'fixtures/formes-test.ndjson' });
  assert.equal(agregat.meta.malformees, 0);
  assert.equal(agregat.total, 10);
  assert.equal(agregat.formes.length, 8);
  assert.deepEqual(agregat.parFamille, { agregation: 2, bulk: 3, recherche_post: 5 });
  assert.deepEqual(agregat.lignesParFichier, { n: 3, min: 49, max: 1200, p50: 50 });

  const texte = JSON.stringify(agregat);
  for (const valeur of VALEURS_SENSIBLES) {
    assert.equal(texte.includes(valeur), false, `valeur nominative ${valeur} retrouvée dans l'agrégat`);
  }
  const bulk = agregat.formes.find((forme) => forme.famille === 'bulk' && forme.effectif === 1);
  assert.deepEqual(bulk.forme.colonnesMappees, ['birthDate', 'firstName', 'lastName', 'q', 'sex']);
  assert.equal(bulk.forme.colonnesNonMappees, 1);
  assert.equal(bulk.forme.options.sep, ';');
});

test('la clé de forme est stable et indépendante de l’ordre des clés', () => {
  assert.equal(cleForme('x', { a: 1, b: [2, 3] }), cleForme('x', { b: [2, 3], a: 1 }));
  assert.notEqual(cleForme('x', { a: 1 }), cleForme('y', { a: 1 }));
});

test('les formes GET et bulk n’exposent que des classes et des noms de champs', () => {
  const get = formeRechercheGet('firstName=JEANTEST&lastName=DUPONTSECRET&birthDate=1930&fuzzy=true&size=20');
  assert.deepEqual(get.champs, ['birthDate', 'firstName', 'fuzzy', 'lastName', 'size']);
  assert.equal(get.dates.birthDate, 'annee');
  assert.equal(get.fuzzy, 'actif');
  assert.equal(get.taille, 20);

  const bulk = formeBulk({ colonnes: ['lastName', 'inconnu'], colonnesTotal: 4, options: { pruneScore: '0.25' } });
  assert.deepEqual(bulk.colonnesMappees, ['lastName']);
  assert.equal(bulk.colonnesNonMappees, 3);
  assert.equal(bulk.colonnesIgnorees, 1);
  assert.equal(bulk.options.pruneScore, 0.25);
  assert.equal(JSON.stringify(bulk).includes('DUPONT'), false);
});

test('formes.mjs en CLI écrit l’agrégat', () => {
  travaillerDansUnDossier((dossier) => {
    const sortie = join(dossier, 'formes.json');
    const run = executer('formes.mjs', ['--in', FORMES, '--out', sortie]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /10 requêtes décrites/);
    const agregat = JSON.parse(readFileSync(sortie, 'utf8'));
    assert.equal(agregat.formes.length, 8);
  });
});

test('morgan : routes classées et lignes illisibles comptées', () => {
  assert.equal(classeRoute('GET', '/deces/api/v1/search?q=x'), 'recherche_get');
  assert.equal(classeRoute('POST', '/deces/api/v1/search'), 'recherche_post');
  assert.equal(classeRoute('POST', '/deces/api/v1/search/csv'), 'bulk_soumission');
  assert.equal(classeRoute('GET', '/deces/api/v1/search/csv/0123'), 'bulk_telechargement');
  assert.equal(classeRoute('GET', '/deces/api/v1/id/ins_1'), 'fiche_get');
  assert.equal(classeRoute('GET', '/deces/api/v1/agg'), 'agregation');
  assert.equal(classeRoute('GET', '/autre/chose'), 'autre');
  assert.equal(parseMorganLine('ligne illisible'), null);
  assert.equal(parseMorganLine('{"autre":{"x":1}}'), null);
});

test('collecter agrège routes, latences, arrivées et jobs dédupliqués', () => {
  travaillerDansUnDossier((dossier) => {
    const observations = observationsDeTest(dossier);
    assert.equal(observations.meta.fenetre.debut, '2026-11-01T08:12:04.120Z');
    assert.equal(observations.meta.fenetre.fin, '2026-11-07T18:20:00.000Z');
    assert.equal(observations.meta.fenetre.jours, 7);
    assert.equal(observations.meta.source.malformees, 1);
    assert.deepEqual(observations.routes, {
      recherche_get: 11,
      recherche_post: 1,
      agregation: 1,
      fiche_get: 1,
      version: 1,
      bulk_soumission: 2,
      bulk_telechargement: 3,
      sante: 1,
      autre: 1,
    });
    assert.equal(observations.meta.couverture.jobsDedupliques, 2);
    assert.equal(observations.meta.couverture.soumissionsBulk, 1);
    assert.equal(observations.meta.couverture.complet, true);
    assert.deepEqual(observations.meta.couverture.manques, []);

    const toutes = observations.latences.toutes;
    assert.ok(toutes.p50 <= toutes.p95 && toutes.p95 <= toutes.p99);
    assert.equal(observations.arrivees.creneauPointe, '16:00');
    assert.equal(observations.arrivees.parMinuteMax, 3);

    assert.deepEqual(observations.bulk.lignesParFichier, { n: 2, min: 49, max: 1200, p50: 624.5 });
    assert.equal(observations.bulk.recherchesPendantJob.max, 1);
    assert.equal(observations.bulk.telechargements, 3);
    assert.equal(observations.bulk.refuses429, 1);
    assert.equal(observations.classes.length, 17);
    assert.equal(
      observations.classes.reduce((total, classe) => total + classe.effectif, 0),
      21,
    );

    const texte = JSON.stringify(observations);
    for (const valeur of VALEURS_SENSIBLES) {
      assert.equal(texte.includes(valeur), false, `valeur nominative ${valeur} retrouvée dans les observations`);
    }
    for (const identifiant of ['0123456789abcdef', 'abcdef0123456789']) {
      assert.equal(texte.includes(identifiant), false, 'identifiant de job retrouvé dans les observations');
    }
  });
});

test('un journal de deux jours est marqué incomplet', () => {
  travaillerDansUnDossier((dossier) => {
    const lignes = readFileSync(MORGAN, 'utf8')
      .split('\n')
      .filter((ligne) => ligne.trim() && (ligne.includes('2026-11-01') || ligne.includes('2026-11-02')));
    assert.ok(lignes.length >= 3);
    const journal = join(dossier, 'morgan-2j.ndjson');
    writeFileSync(journal, `${lignes.join('\n')}\n`);
    const observations = collecter({ morgan: [journal], joursAttendus: 7, mode: 'reel' });
    assert.equal(observations.meta.couverture.joursCouverts, 2);
    assert.equal(observations.meta.couverture.complet, false);
    assert.ok(observations.meta.couverture.manques.includes('jours'));
  });
});

test('le profil de rejeu est déterministe et reproduit les effectifs', () => {
  travaillerDansUnDossier((dossier) => {
    const observations = observationsDeTest(dossier);
    const premier = construireProfil(observations, { identites: IDENTITES, mode: 'test' });
    const second = construireProfil(observations, { identites: IDENTITES, mode: 'test' });
    assert.deepEqual(premier, second);

    assert.equal(premier.meta.verification.ok, true);
    assert.equal(premier.meta.verification.ecartMax, 0);
    assert.equal(premier.meta.totalObserve, 21);
    assert.equal(premier.meta.totalPlanifie, 21);
    assert.equal(premier.rejeu.total, 21);
    for (const classe of premier.classes) {
      assert.equal(classe.planifie, classe.observe);
      assert.ok(classe.forme, 'chaque classe conserve sa forme');
    }
    assert.deepEqual(premier.meta.fenetre, observations.meta.fenetre);
    assert.deepEqual(premier.meta.source, observations.meta.source);
    assert.deepEqual(premier.meta.couverture, observations.meta.couverture);
    assert.equal(premier.meta.identites.source, 'identites-test.ndjson');
    assert.equal(premier.meta.identites.n, 5);
  });
});

test('repartir tient le total cible exactement et chaque classe à moins d’une unité', () => {
  const identite = repartir([40, 25, 20, 10, 5], 100);
  assert.deepEqual(identite.planifies, [40, 25, 20, 10, 5]);
  assert.equal(identite.ecartMax, 0);
  assert.equal(identite.methode, 'plus-fort-reste');

  // À l'échelle ≠ 1, la somme des arrondis indépendants dérive (l'ancienne
  // règle) : le plus fort reste doit rendre exactement la cible.
  for (const total of [7, 23, 37, 61, 3, 100]) {
    const resultat = repartir([40, 25, 20, 10, 5], total);
    assert.ok(resultat.planifies.every((valeur) => valeur >= 0));
    assert.equal(resultat.total, total, `total réalisé ${resultat.total} pour une cible de ${total}`);
    assert.equal(
      resultat.total,
      resultat.planifies.reduce((a, b) => a + b, 0),
      'le total réalisé est la somme des plans de classe',
    );
    assert.ok(resultat.ecartMax < 1, `écart max ${resultat.ecartMax} pour ${total}`);
  }

  // Cible supérieure à l'observé : l'échelle reste 1, rien n'est inventé.
  const surPleine = repartir([3, 2], 100);
  assert.deepEqual(surPleine.planifies, [3, 2]);
  assert.equal(surPleine.total, 5);
  assert.equal(surPleine.cible, 5);
});

test('un profil incomplet échoue en mode réel et passe en mode test', () => {
  travaillerDansUnDossier((dossier) => {
    const observations = observationsDeTest(dossier);
    observations.meta.couverture.complet = false;
    observations.meta.couverture.manques = ['jours'];
    const fichier = join(dossier, 'incomplet.json');
    writeFileSync(fichier, JSON.stringify(observations));

    assert.throws(
      () => construireProfil(observations, { identites: IDENTITES, mode: 'reel' }),
      /profil incomplet en mode réel : jours/,
    );
    const enTest = construireProfil(observations, { identites: IDENTITES, mode: 'test' });
    assert.equal(enTest.meta.avertissements.length, 1);

    const reel = executer('profil.mjs', ['--observations', fichier, '--identites', IDENTITES, '--out', join(dossier, 'p1.json')]);
    assert.equal(reel.status, 1);
    assert.match(reel.stderr, /profil incomplet en mode réel/);

    const testMode = executer('profil.mjs', [
      '--observations',
      fichier,
      '--identites',
      IDENTITES,
      '--mode',
      'test',
      '--out',
      join(dossier, 'p2.json'),
    ]);
    assert.equal(testMode.status, 0, testMode.stderr);
    assert.equal(JSON.parse(readFileSync(join(dossier, 'p2.json'), 'utf8')).meta.mode, 'test');

    const sansMeta = { classes: [] };
    assert.throws(() => construireProfil(sansMeta, { mode: 'test' }), /observations incomplètes/);
  });
});

test('le rejeu reprend colonnes et lignes des jobs et les identités publiques', () => {
  travaillerDansUnDossier((dossier) => {
    const observations = observationsDeTest(dossier);
    const profil = construireProfil(observations, { identites: IDENTITES, mode: 'test' });
    const bulk = profil.rejeu.cas.filter((cas) => cas.famille === 'bulk');
    assert.ok(bulk.length >= 2);
    for (const cas of bulk) {
      assert.deepEqual(Object.keys(cas.fichier).sort(), ['colonnes', 'lignes', 'options']);
      assert.ok(cas.fichier.lignes >= 1);
      assert.ok(Array.isArray(cas.fichier.colonnes));
    }
    const get = profil.rejeu.cas.filter((cas) => cas.famille === 'recherche_get');
    assert.ok(get.length >= 1);
    assert.match(get[0].chemin, /^\/deces\/api\/v1\/search$/);
    assert.ok(get[0].identite.nom);
    assert.ok(['F', 'M'].includes(get[0].identite.sexe));

    const reduit = construireProfil(observations, { identites: IDENTITES, mode: 'test', totalCas: 9 });
    assert.equal(reduit.meta.totalCible, 9);
    assert.equal(
      reduit.classes.reduce((total, classe) => total + classe.planifie, 0),
      reduit.meta.totalPlanifie,
    );
    assert.equal(reduit.meta.totalPlanifie, reduit.rejeu.cas.length);
    assert.equal(reduit.meta.verification.ok, true);
    assert.ok(reduit.meta.verification.ecartMax < 1);
    assert.equal(reduit.meta.verification.totalExact, true);
    assert.equal(reduit.meta.verification.methode, 'plus-fort-reste');
  });
});

test('CLI de bout en bout : collecte puis profil, deux exécutions identiques', () => {
  travaillerDansUnDossier((dossier) => {
    const premiers = observationsDeTest(dossier, { nom: 'observations-1.json' });
    assert.deepEqual(premiers, observationsDeTest(dossier, { nom: 'observations-2.json' }));

    const args = ['--observations', join(dossier, 'observations-1.json'), '--identites', IDENTITES, '--mode', 'test'];
    const un = executer('profil.mjs', [...args, '--out', join(dossier, 'profil-1.json')]);
    assert.equal(un.status, 0, un.stderr);
    const deux = executer('profil.mjs', [...args, '--out', join(dossier, 'profil-2.json')]);
    assert.equal(deux.status, 0, deux.stderr);
    assert.equal(
      readFileSync(join(dossier, 'profil-1.json'), 'utf8'),
      readFileSync(join(dossier, 'profil-2.json'), 'utf8'),
      'le profil de rejeu doit être identique octet par octet',
    );
    assert.match(un.stdout, /cas planifiés sur 17 classes/);

    const profil = JSON.parse(readFileSync(join(dossier, 'profil-1.json'), 'utf8'));
    for (const section of ['fenetre', 'source', 'couverture']) {
      assert.ok(profil.meta[section], `le profil de rejeu cite ${section}`);
      assert.ok(premiers.meta[section], `les observations citent ${section}`);
    }
    const fichiers = readdirSync(dossier).sort();
    assert.deepEqual(fichiers, ['formes.json', 'observations-1.json', 'observations-2.json', 'profil-1.json', 'profil-2.json']);
  });
});

// ---------------------------------------------------------------------------
// Barrières de la revue point 9 : canari de données personnelles, déterminisme
// octet à octet, définition de l'arrondi.
// ---------------------------------------------------------------------------

test('canari : aucune valeur, IP, URL de téléchargement ni clé de job ne sort des agrégats', () => {
  travaillerDansUnDossier((dossier) => {
    // Journal Morgan fabriqué : une valeur nominative sentinelle, une IP, un
    // domaine de courriel, une URL de téléchargement et une clé de job.
    const canaris = {
      valeur: 'SENTINELLE-NOMINATIVE',
      ip: '203.0.113.42',
      domaine: 'canari.example',
      url: 'https://deces.local/link?job=cle-de-job-canari',
      cle: 'cle-de-job-canari',
    };
    const lignes = [
      {
        backend: {
          'remote-address': canaris.ip,
          'forwarded-address': canaris.ip,
          user: 'a'.repeat(16),
          maildomain: canaris.domaine,
          'server-date': '2026-11-01T09:00:00.000Z',
          'response-time': 12,
          method: 'GET',
          url: `/deces/api/v1/search?q=${encodeURIComponent(canaris.valeur)}&lastName=${encodeURIComponent(canaris.valeur)}`,
          'http-version': '1.1',
          'status-code': 200,
          'content-length': 100,
          referrer: canaris.url,
          'user-agent': 'canari/1.0',
        },
      },
      {
        backend: {
          'remote-address': canaris.ip,
          'server-date': '2026-11-02T10:00:00.000Z',
          'response-time': 30,
          method: 'GET',
          url: `/deces/api/v1/search/csv/${canaris.cle}`,
          'status-code': 200,
          job: { id: canaris.cle, rows: 50, columns: 3, processing_time: 4 },
        },
      },
      {
        backend: {
          'remote-address': canaris.ip,
          'server-date': '2026-11-03T11:00:00.000Z',
          'response-time': 8,
          method: 'POST',
          url: '/deces/api/v1/search/csv',
          'status-code': 200,
        },
      },
      {
        backend: {
          'remote-address': canaris.ip,
          'server-date': '2026-11-04T12:00:00.000Z',
          'response-time': 5,
          method: 'POST',
          url: '/deces/api/v1/search',
          'status-code': 200,
        },
      },
    ];
    for (let jour = 5; jour <= 7; jour += 1) {
      lignes.push({
        backend: {
          'remote-address': canaris.ip,
          'server-date': `2026-11-0${jour}T12:00:00.000Z`,
          'response-time': 5,
          method: 'POST',
          url: '/deces/api/v1/search',
          'status-code': 200,
        },
      });
    }
    const journal = join(dossier, 'morgan-canari.ndjson');
    writeFileSync(journal, `${lignes.map((ligne) => JSON.stringify(ligne)).join('\n')}\n`);

    const observations = collecter({ morgan: [journal], joursAttendus: 7, mode: 'test' });
    // Aucune forme d entrée fournie : la couverture est incomplète et le dit.
    assert.equal(observations.meta.couverture.complet, false);
    assert.ok(observations.meta.couverture.manques.includes('formes'));
    const texte = JSON.stringify(observations);
    for (const [nom, valeur] of Object.entries(canaris)) {
      assert.equal(texte.includes(valeur), false, `canari ${nom} retrouvé dans les observations`);
    }
    // Le profil de rejeu non plus ne doit rien porter du journal source.
    const identites = join(dossier, 'identites-canari.ndjson');
    writeFileSync(
      identites,
      `${JSON.stringify({ UID: 'pub_x', NOM: 'CURIE', PRENOMS: 'MARIE', SEXE: 'F', DATE_NAISSANCE: '18671107' })}\n`,
    );
    const profil = construireProfil(JSON.parse(JSON.stringify(observations)), { identites, mode: 'test' });
    const texteProfil = JSON.stringify(profil);
    for (const [nom, valeur] of Object.entries(canaris)) {
      assert.equal(texteProfil.includes(valeur), false, `canari ${nom} retrouvé dans le profil`);
    }
  });
});

test('canari : un journal portant une clé de job en clair ne laisse rien passer par les formes', () => {
  travaillerDansUnDossier((dossier) => {
    const cle = 'cle-de-job-canari';
    const lignes = [];
    for (let jour = 1; jour <= 7; jour += 1) {
      lignes.push(
        JSON.stringify({
          route: 'bulk',
          colonnes: ['Nom', 'Prenom'],
          colonnesTotal: 2,
          options: { sep: ';', pruneScore: '0.25' },
          lignes: 50,
        }),
        JSON.stringify({
          backend: {
            'server-date': `2026-11-0${jour}T08:00:00.000Z`,
            'response-time': 10,
            method: 'GET',
            url: `/deces/api/v1/search/csv/${cle}`,
            'status-code': 200,
            job: { id: cle, rows: 50, columns: 2, processing_time: 3 },
          },
        }),
        JSON.stringify({
          backend: {
            'server-date': `2026-11-0${jour}T09:00:00.000Z`,
            'response-time': 10,
            method: 'POST',
            url: '/deces/api/v1/search',
            'status-code': 200,
          },
        }),
      );
    }
    const journal = join(dossier, 'morgan-jobs.ndjson');
    writeFileSync(journal, `${lignes.join('\n')}\n`);
    const formes = spawnSync(process.execPath, [join(HERE, 'formes.mjs'), '--in', journal, '--out', join(dossier, 'f.json')], {
      encoding: 'utf8',
    });
    assert.equal(formes.status, 0, formes.stderr);
    const observations = collecter({ morgan: [journal], formes: join(dossier, 'f.json'), joursAttendus: 7, mode: 'test' });
    const texte = JSON.stringify(observations);
    assert.equal(texte.includes(cle), false, 'clé de job retrouvée dans les observations');
    assert.equal(observations.meta.couverture.jobsDedupliques, 1);
    assert.equal(observations.bulk.options[0].options.sep, ';');
  });
});

test('déterminisme : deux collectes et deux profils identiques octet par octet', () => {
  travaillerDansUnDossier((dossier) => {
    const premiers = observationsDeTest(dossier, { nom: 'obs-a.json' });
    const seconds = observationsDeTest(dossier, { nom: 'obs-b.json' });
    assert.equal(
      readFileSync(join(dossier, 'obs-a.json'), 'utf8'),
      readFileSync(join(dossier, 'obs-b.json'), 'utf8'),
    );
    assert.deepEqual(premiers, seconds);

    const lancer = (sortie) =>
      executer('profil.mjs', [
        '--observations',
        join(dossier, 'obs-a.json'),
        '--identites',
        IDENTITES,
        '--mode',
        'test',
        '--out',
        join(dossier, sortie),
      ]);
    assert.equal(lancer('p-a.json').status, 0);
    assert.equal(lancer('p-b.json').status, 0);
    assert.equal(readFileSync(join(dossier, 'p-a.json'), 'utf8'), readFileSync(join(dossier, 'p-b.json'), 'utf8'));

    const profil = JSON.parse(readFileSync(join(dossier, 'p-a.json'), 'utf8'));
    assert.equal(profil.meta.verification.totalExact, true);
    assert.equal(
      profil.classes.reduce((total, classe) => total + classe.planifie, 0),
      profil.meta.totalPlanifie,
    );
  });
});
