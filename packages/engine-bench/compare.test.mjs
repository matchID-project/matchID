import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCaptures, scanJson, formatReport } from './compare.mjs';
import { dossierTemporaire } from './chemins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const jsonBody = (value) => b64(JSON.stringify(value));

const person = (id, score, extra = {}) => ({
  score,
  source: 'INSEE',
  sourceLine: 1,
  scores: { score, es: Math.round(score * 0.005 * 1000) / 1000, name: { score: 0.98 } },
  ...extra,
  id,
});

const searchResponse = (overrides = {}) => {
  const body = {
    request: { q: 'JEAN DUPONT' },
    response: {
      total: 3,
      maxScoreES: 42.123,
      size: 10,
      page: 1,
      delay: 4,
      persons: [
        person('ins_0000001', 21.5),
        person('ins_0000002', 18.25),
        person('ins_0000003', 18.25),
      ],
    },
  };
  return { ...body, ...overrides, response: { ...body.response, ...(overrides.response || {}) } };
};

const aggResponse = (delay = 7, buckets = [{ key: 'M', doc_count: 50 }, { key: 'F', doc_count: 50 }]) =>
  `{"request":{"aggs":"sex"},"response":{"total":100,"cardinality":{"sex":2},"aggregations":${JSON.stringify(buckets)},"delay": ${delay}}}`;

const searchCase = (overrides = {}) => ({
  id: 'search_q_post',
  kind: 'search',
  method: 'POST',
  path: '/deces/api/v1/search',
  status: 200,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  bodyBase64: jsonBody(searchResponse()),
  ...overrides,
});

const captureOf = (cases, stack = 'es') => ({
  stack,
  capturedAt: '2026-12-03T00:00:00.000Z',
  cases,
});

const compareOne = (refCase, candCase) =>
  compareCaptures(captureOf([refCase], 'es'), captureOf([candCase], 'surch'));

test('scanJson indexe les chemins et refuse un document incomplet', () => {
  const spans = scanJson('{"a":{"b":[1,"x"]},"c":true}');
  assert.equal(spans.get('$.a').type, 'object');
  assert.equal(spans.get('$.a.b[0]').type, 'number');
  assert.equal(spans.get('$.a.b[1]').type, 'string');
  assert.equal(spans.get('$.c').type, 'boolean');
  assert.equal(scanJson('{"a":'), null);
});

test('une différence de délai autorisée passe', () => {
  const refCase = searchCase({ bodyBase64: jsonBody(searchResponse()) });
  const candCase = searchCase({ bodyBase64: jsonBody(searchResponse({ response: { delay: 91 } })) });
  const report = compareOne(refCase, candCase);
  assert.equal(report.ok, true, formatReport(report));
});

test('un curseur de scroll différent passe, sa présence doit coïncider', () => {
  const withScroll = (scrollId) => ({
    bodyBase64: jsonBody(
      searchResponse({ response: { scrollId } }),
    ),
  });
  assert.equal(compareOne(searchCase(withScroll('es:AA==')), searchCase(withScroll('surch:BB=='))).ok, true);

  const report = compareOne(searchCase(withScroll('es:AA==')), searchCase({}));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'masque.presence');
  assert.match(report.failures[0].chemin, /response\.scrollId/);
});

test('un curseur de mauvais type est refusé', () => {
  const report = compareOne(
    searchCase({ bodyBase64: jsonBody(searchResponse({ response: { scrollId: 'es:AA==' } })) }),
    searchCase({ bodyBase64: jsonBody(searchResponse({ response: { scrollId: 12 } })) }),
  );
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'masque.type');
});

test('le dernier chiffre d’un score modifié fait échouer avec le chemin exact', () => {
  const cand = searchResponse();
  cand.response.persons[0].scores.es = 1.251;
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
  const [failure] = report.failures;
  assert.equal(failure.id, 'search_q_post');
  assert.equal(failure.category, 'corps.octet');
  assert.equal(failure.chemin, '$.response.persons[0].scores.es');
  assert.equal(typeof failure.octetReference, 'number');
});

test('un score allongé est localisé sur la valeur, des deux côtés', () => {
  const cand = searchResponse();
  cand.response.persons[0].score = 21.5001;
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
  const [failure] = report.failures;
  assert.equal(failure.chemin, '$.response.persons[0].score');
  assert.equal(failure.cheminCandidat, '$.response.persons[0].score');
  assert.ok(failure.octetCandidat >= failure.octetReference);
});

test('inverser deux ex aequo fait échouer sur l’ordre des personnes', () => {
  const cand = searchResponse();
  [cand.response.persons[1], cand.response.persons[2]] = [cand.response.persons[2], cand.response.persons[1]];
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'corps.octet');
  assert.match(report.failures[0].chemin, /persons\[1\]/);
});

test('changer un total ou un maxScoreES fait échouer', () => {
  const total = searchResponse({ response: { total: 4 } });
  const totalReport = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(total) }));
  assert.equal(totalReport.ok, false);
  assert.equal(totalReport.failures[0].chemin, '$.response.total');

  const maxScore = searchResponse({ response: { maxScoreES: 42.124 } });
  const maxScoreReport = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(maxScore) }));
  assert.equal(maxScoreReport.ok, false);
  assert.equal(maxScoreReport.failures[0].chemin, '$.response.maxScoreES');
});

test('l’ordre des clés fait partie du contrat de sortie', () => {
  const reordered = {
    response: {
      total: 3,
      maxScoreES: 42.123,
      size: 10,
      page: 1,
      delay: 4,
      persons: [
        person('ins_0000001', 21.5),
        person('ins_0000002', 18.25),
        person('ins_0000003', 18.25),
      ],
    },
    request: { q: 'JEAN DUPONT' },
  };
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(reordered) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'corps.octet');
});

test('changer un bucket d’agrégation fait échouer, le délai final reste masqué', () => {
  const aggCase = (body) => ({
    id: 'agg_q_sex',
    kind: 'agg',
    method: 'POST',
    path: '/deces/api/v1/agg',
    status: 200,
    headers: { 'content-type': 'application/json', 'total-results-sex': '2' },
    bodyBase64: b64(body),
  });

  assert.equal(compareOne(aggCase(aggResponse(7)), aggCase(aggResponse(250))).ok, true);

  const bucketReport = compareOne(
    aggCase(aggResponse(7)),
    aggCase(aggResponse(7, [{ key: 'M', doc_count: 51 }, { key: 'F', doc_count: 50 }])),
  );
  assert.equal(bucketReport.ok, false);
  assert.equal(bucketReport.failures[0].chemin, '$.response.aggregations[0].doc_count');

  const headerReport = compareCaptures(
    captureOf([aggCase(aggResponse(7))]),
    captureOf([
      {
        ...aggCase(aggResponse(7)),
        headers: { 'content-type': 'application/json', 'total-results-sex': '3' },
      },
    ]),
  );
  assert.equal(headerReport.ok, false);
  assert.equal(headerReport.failures[0].category, 'entete.valeur');
});

test('retirer une ligne CSV fait échouer avec l’octet et la ligne', () => {
  const csv = 'prenoms,nom,date_naissance\r\nJEAN,DUPONT,01/01/1930\r\nMARIE,CURIE,02/02/1931\r\n';
  const shorter = 'prenoms,nom,date_naissance\r\nJEAN,DUPONT,01/01/1930\r\n';
  const csvCase = (text) => ({
    id: 'search_q_csv',
    kind: 'search',
    method: 'POST',
    path: '/deces/api/v1/search',
    status: 200,
    headers: {
      'content-type': 'text/csv',
      'content-disposition': 'attachment; filename=download.csv',
      'total-results': '2',
    },
    bodyBase64: b64(text),
  });
  const report = compareOne(csvCase(csv), csvCase(shorter));
  assert.equal(report.ok, false);
  const [failure] = report.failures;
  assert.equal(failure.category, 'corps.octet');
  assert.equal(typeof failure.octetReference, 'number');
  assert.equal(failure.ligne, 3);
});

test('un total-results différent sur un export CSV fait échouer', () => {
  const csvCase = (total) => ({
    id: 'search_q_csv',
    kind: 'search',
    method: 'POST',
    path: '/deces/api/v1/search',
    status: 200,
    headers: { 'content-type': 'text/csv', 'total-results': total },
    bodyBase64: b64('a,b\r\n1,2\r\n'),
  });
  const report = compareOne(csvCase('2'), csvCase('3'));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].entete, 'total-results');
});

test('une erreur moteur cachée sous un HTTP 200 fait échouer', () => {
  const empty = {
    request: { q: 'JEAN DUPONT' },
    response: { total: 0, maxScoreES: 0, size: 10, page: 1, delay: 0, persons: [] },
  };
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(empty) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'erreur.moteur');
});

test('deux réponses vides sur un témoin positif font échouer', () => {
  const empty = {
    request: { q: 'MARIE CURIE' },
    response: { total: 0, maxScoreES: 0, size: 10, page: 1, delay: 0, persons: [] },
  };
  const emptyCase = (kindOfControl) => ({
    id: 'control_positive',
    kind: 'search',
    method: 'GET',
    path: '/deces/api/v1/search?q=MARIE%20CURIE',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: jsonBody(empty),
    control: 'positive',
  });
  const report = compareOne(emptyCase(), emptyCase());
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'temoin.vide');

  const positive = searchResponse();
  const populated = compareOne(
    { ...emptyCase(), bodyBase64: jsonBody(positive) },
    { ...emptyCase(), bodyBase64: jsonBody(positive) },
  );
  assert.equal(populated.ok, true);
});

test('un flux tronqué fait échouer', () => {
  const report = compareOne(searchCase(), searchCase({ truncated: true }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'flux.tronque');
});

test('les en-têtes de transport sont exclus, les en-têtes métier comparés', () => {
  const withTransport = (headers) => searchCase({ headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
  assert.equal(
    compareOne(
      withTransport({ date: 'Tue, 03 Dec 2026 10:00:00 GMT', etag: 'W/"a"', 'content-length': '12', connection: 'keep-alive' }),
      withTransport({ date: 'Tue, 03 Dec 2026 10:00:01 GMT', etag: 'W/"b"', 'content-length': '13', connection: 'close' }),
    ).ok,
    true,
  );
  const report = compareOne(withTransport({}), withTransport({ 'content-type': 'text/csv' }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'entete.valeur');
});

test('le Job d’un téléchargement ne compare que rows et columns', () => {
  const jobCase = (job, body = 'a,b\r\n1,2\r\n') => ({
    id: 'bulk_download_csv',
    kind: 'bulk-download',
    method: 'GET',
    path: '/deces/api/v1/search/csv/abc',
    status: 200,
    headers: { 'content-type': 'text/csv', job: JSON.stringify(job) },
    bodyBase64: b64(body),
  });
  const refJob = { id: 'abc', rows: 50, columns: 3, waiting_time: 1, processing_rate: 25, processing_time: 2 };
  const candJob = { id: 'def', rows: 50, columns: 3, waiting_time: 9, processing_rate: 11, processing_time: 4.5 };
  assert.equal(compareOne(jobCase(refJob), jobCase(candJob)).ok, true);

  const rowsReport = compareOne(jobCase(refJob), jobCase({ ...candJob, rows: 49 }));
  assert.equal(rowsReport.ok, false);
  assert.equal(rowsReport.failures[0].category, 'entete.job');
  assert.equal(rowsReport.failures[0].champ, 'rows');

  const columnsReport = compareOne(jobCase(refJob), jobCase({ ...candJob, columns: 2 }));
  assert.equal(columnsReport.ok, false);
  assert.equal(columnsReport.failures[0].champ, 'columns');
});

test('l’identifiant de job masqué ne fait pas échouer, le statut de soumission oui', () => {
  const submitCase = (id) => ({
    id: 'bulk_submit',
    kind: 'bulk-submit',
    method: 'POST',
    path: '/deces/api/v1/search/csv',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: jsonBody({ msg: 'started', id }),
  });
  assert.equal(compareOne(submitCase('a1b2'), submitCase('f9e8')).ok, true);
  assert.equal(compareOne(submitCase('a1b2'), { ...submitCase('f9e8'), status: 429 }).ok, false);
});

test('un job expiré côté surch est classé et échoue', () => {
  const download = (body) => ({
    id: 'bulk_download_csv',
    kind: 'bulk-download',
    method: 'GET',
    path: '/deces/api/v1/search/csv/abc',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: b64(body),
  });
  const report = compareOne(
    download('{"msg":"a,b\\r\\n1,2\\r\\n"}'),
    download(JSON.stringify({ msg: 'Job succeeded but results expired' })),
  );
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'job.inexploitable');
});

test('un cas manquant, un statut ou un chemin différent échouent', () => {
  const missing = compareCaptures(
    captureOf([searchCase(), searchCase({ id: 'search_id_get', path: '/deces/api/v1/id/ins_1' })]),
    captureOf([searchCase()]),
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.failures[0].category, 'case.absent');

  const status = compareOne(searchCase(), { ...searchCase(), status: 500 });
  assert.equal(status.failures[0].category, 'statut');

  const path = compareOne(searchCase(), { ...searchCase(), path: '/deces/api/v1/search?q=autre' });
  assert.equal(path.failures[0].category, 'requete.chemin');

  const method = compareOne(searchCase(), { ...searchCase(), method: 'GET' });
  assert.equal(method.failures[0].category, 'requete.methode');
});

test('le curseur de scroll du chemin de requête est masqué', () => {
  const scrollCase = (scrollId) => ({
    id: 'search_scroll',
    kind: 'search',
    method: 'GET',
    path: `/deces/api/v1/search?scroll=1m&scrollId=${encodeURIComponent(scrollId)}`,
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: jsonBody(searchResponse({ response: { scrollId: 'next:' + scrollId } })),
  });
  assert.equal(compareOne(scrollCase('es:AA=='), scrollCase('surch:BB==')).ok, true);
});

test('le rapport résume les cas et nomme le premier écart', () => {
  const cand = searchResponse({ response: { total: 9 } });
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.summary.cas, 1);
  assert.equal(report.summary.ecarts, 1);
  assert.equal(report.summary.parCategorie['corps.octet'], 1);
  const text = formatReport(report);
  assert.match(text, /ECHEC search_q_post/);
  assert.match(text, /\$\.response\.total/);
});

test('le CLI sort 0 à l’identique, 1 sur écart et écrit le rapport', () => {
  // Temporaires dans le cache du banc, jamais dans /tmp (chemins.mjs).
  const dir = dossierTemporaire('compare-cli-');
  try {
    const refPath = join(dir, 'es.json');
    const candOkPath = join(dir, 'surch-ok.json');
    const candBadPath = join(dir, 'surch-bad.json');
    const outPath = join(dir, 'rapport.json');
    writeFileSync(refPath, JSON.stringify(captureOf([searchCase()])));

    const delayed = searchResponse({ response: { delay: 55 } });
    writeFileSync(candOkPath, JSON.stringify(captureOf([searchCase({ bodyBase64: jsonBody(delayed) })], 'surch')));

    const shifted = searchResponse({ response: { total: 4 } });
    writeFileSync(candBadPath, JSON.stringify(captureOf([searchCase({ bodyBase64: jsonBody(shifted) })], 'surch')));

    const okRun = spawnSync(process.execPath, [join(HERE, 'compare.mjs'), '--es', refPath, '--surch', candOkPath], {
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
    assert.match(okRun.stdout, /1\/1 cas identiques/);

    const badRun = spawnSync(
      process.execPath,
      [join(HERE, 'compare.mjs'), '--es', refPath, '--surch', candBadPath, '--out', outPath],
      { encoding: 'utf8' },
    );
    assert.equal(badRun.status, 1, badRun.stderr || badRun.stdout);
    assert.match(badRun.stdout, /ECHEC/);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(written.ok, false);
    assert.equal(written.failures[0].chemin, '$.response.total');

    const usage = spawnSync(process.execPath, [join(HERE, 'compare.mjs'), '--es', refPath], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Barrières de la revue point 6 : statut attendu, job inexploitable des deux
// côtés, JSON illisible, masque obligatoire, cohérence interne.
// ---------------------------------------------------------------------------

test('deux 401/429 identiques échouent : le statut attendu par cas est exigé', () => {
  const refus = (status) => ({
    ...searchCase(),
    status,
    bodyBase64: jsonBody({ msg: 'temporary anonymous usage expired' }),
  });

  const identiques = compareOne(refus(429), refus(429));
  assert.equal(identiques.ok, false);
  assert.equal(identiques.failures[0].category, 'statut.attendu');
  assert.match(identiques.failures[0].message, /sans attendu déclaré/);

  const declare = compareOne({ ...refus(401), statutAttendu: 401, erreurAttendue: true }, { ...refus(401), statutAttendu: 401, erreurAttendue: true });
  assert.equal(declare.ok, true, formatReport(declare));

  const nonTenue = compareOne(searchCase({ statutAttendu: 201 }), searchCase({ statutAttendu: 201 }));
  assert.equal(nonTenue.ok, false);
  assert.equal(nonTenue.failures[0].category, 'statut.attendu');
  assert.equal(nonTenue.failures[0].statutAttendu, 201);

  const erreurAssumee = compareOne(
    { ...refus(400), statutAttendu: 400, erreurAttendue: true },
    { ...refus(400), statutAttendu: 400, erreurAttendue: true },
  );
  assert.equal(erreurAssumee.ok, true, formatReport(erreurAssumee));
});

test('un job inexploitable des deux côtés échoue, seul le succès est un accord', () => {
  const download = (body) => ({
    id: 'bulk_download_json',
    kind: 'bulk-download',
    method: 'GET',
    path: '/deces/api/v1/search/json/abc',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: b64(body),
  });
  const deux = compareOne(
    download(JSON.stringify({ msg: 'Job succeeded but results expired' })),
    download(JSON.stringify({ msg: 'Job succeeded but results expired' })),
  );
  assert.equal(deux.ok, false);
  assert.equal(deux.failures[0].category, 'job.inexploitable');
  assert.match(deux.failures[0].message, /les deux piles/);
});

test('un JSON illisible identique sur une route JSON échoue, un CSV identique passe', () => {
  const tronque = '{ "response": { "total": 3, "persons": [';
  const illisible = compareOne(
    searchCase({ bodyBase64: b64(tronque), control: undefined }),
    searchCase({ bodyBase64: b64(tronque), control: undefined }),
  );
  assert.equal(illisible.ok, false);
  assert.equal(illisible.failures[0].category, 'corps.json');

  const csvCase = (texte) => ({
    id: 'search_q_csv',
    kind: 'search',
    method: 'POST',
    path: '/deces/api/v1/search',
    status: 200,
    headers: { 'content-type': 'text/csv', 'total-results': '2' },
    bodyBase64: b64(texte),
  });
  const csv = 'a,b\r\n1,2\r\n3,4\r\n';
  assert.equal(compareOne(csvCase(csv), csvCase(csv)).ok, true);
});

test('une valeur masquée exigée absente des deux côtés échoue', () => {
  const sansDelai = searchResponse({ response: { delay: undefined } });
  const body = JSON.stringify(sansDelai).replace(',"delay":null', '');
  assert.equal(body.includes('"delay"'), false);

  const report = compareOne(searchCase({ bodyBase64: b64(body) }), searchCase({ bodyBase64: b64(body) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'masque.absent');
  assert.match(report.failures[0].message, /absente des deux côtés/);
  assert.equal(report.failures[0].chemin, '$.response.delay');

  // Un cas de scroll doit porter un curseur de chaque côté.
  const scrollBody = JSON.stringify(searchResponse());
  const sansCurseur = compareOne(
    { ...searchCase({ bodyBase64: b64(scrollBody) }), scroll: true },
    { ...searchCase({ bodyBase64: b64(scrollBody) }), scroll: true },
  );
  assert.equal(sansCurseur.ok, false);
  assert.equal(sansCurseur.failures[0].chemin, '$.response.scrollId');
});

test('un export CSV incohérent avec son total-results échoue, même identique', () => {
  const csvCase = (texte) => ({
    id: 'search_csv_export',
    kind: 'search',
    method: 'POST',
    path: '/deces/api/v1/search',
    status: 200,
    headers: { 'content-type': 'text/csv', 'total-results': '3' },
    bodyBase64: b64(texte),
    invariants: { csvLignes: 'total-results' },
  });
  const deuxLignes = 'nom,prenom\r\nA,B\r\nC,D\r\n';
  const incoherent = compareOne(csvCase(deuxLignes), csvCase(deuxLignes));
  assert.equal(incoherent.ok, false);
  assert.equal(incoherent.failures[0].category, 'coherence.csvLignes');
  assert.equal(incoherent.failures[0].lignesCsv, 2);
  assert.equal(incoherent.failures[0].totalResults, 3);

  const troisLignes = 'nom,prenom\r\nA,B\r\nC,D\r\nE,F\r\n';
  assert.equal(compareOne(csvCase(troisLignes), csvCase(troisLignes)).ok, true);

  // Sans la déclaration, l'invariant n'est pas inventé : le contrat octet suffit.
  const sansInvariant = compareOne({ ...csvCase(deuxLignes), invariants: undefined }, { ...csvCase(deuxLignes), invariants: undefined });
  assert.equal(sansInvariant.ok, true);
});

// ---------------------------------------------------------------------------
// Barrières de la revue point 7 : cas exclus, version.updateDate masquée.
// ---------------------------------------------------------------------------

test('un cas exclu des deux côtés est compté sans être comparé, un seul côté échoue', () => {
  const authCase = (exclu) => ({
    id: 'auth_exclu',
    kind: 'auth',
    method: 'POST',
    path: '/deces/api/v1/auth',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    exclu,
    ...(exclu ? {} : { bodyBase64: jsonBody({ access_token: 'jeton-de-test' }) }),
  });

  const deux = compareOne(authCase(true), authCase(true));
  assert.equal(deux.ok, true);
  assert.equal(deux.summary.exclu, 1);
  assert.equal(deux.cases[0].exclu, true);
  assert.equal(deux.cases[0].detail, undefined);

  const unSeul = compareOne(authCase(true), authCase(false));
  assert.equal(unSeul.ok, false);
  assert.equal(unSeul.failures[0].category, 'case.exclusion');
});

test('version.updateDate masquée est reportée en clair, jamais tue', () => {
  const versionCase = (updateDate) => ({
    id: 'version',
    kind: 'version',
    method: 'GET',
    path: '/deces/api/v1/version',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: jsonBody({
      backend: 'ref10k',
      uniqRecordsCount: 10000,
      lastRecordDate: '30/01/2024',
      lastDataset: 'INSEE',
      updateDate,
    }),
  });

  const memeJour = compareOne(versionCase('03/12/2026'), versionCase('03/12/2026'));
  assert.equal(memeJour.ok, true, formatReport(memeJour));
  assert.equal(memeJour.cases[0].masques[0].identique, true);

  const jourDifferent = compareOne(versionCase('03/12/2026'), versionCase('04/12/2026'));
  assert.equal(jourDifferent.ok, true, formatReport(jourDifferent));
  const [masque] = jourDifferent.cases[0].masques;
  assert.equal(masque.chemin, '$.updateDate');
  assert.equal(masque.reference, '03/12/2026');
  assert.equal(masque.candidat, '04/12/2026');
  assert.equal(masque.identique, false);
  assert.match(formatReport(jourDifferent), /MASQUE version — \$\.updateDate : référence="03\/12\/2026" surch="04\/12\/2026"/);

  // Le reste du corps reste comparé octet par octet.
  const autreEcart = compareOne(
    versionCase('03/12/2026'),
    { ...versionCase('03/12/2026'), bodyBase64: jsonBody({ backend: 'ref10k', uniqRecordsCount: 9999, lastRecordDate: '30/01/2024', lastDataset: 'INSEE', updateDate: '03/12/2026' }) },
  );
  assert.equal(autreEcart.ok, false);
  assert.equal(autreEcart.failures[0].chemin, '$.uniqRecordsCount');
});

test('un flux bulk incohérent avec son en-tête Job échoue, même identique', () => {
  // `processStream.ts:575-576` : l'export d'un flux bulk n'a pas de
  // `total-results`, son total est dans `Job.rows` qui compte l'en-tête CSV.
  const bulkCase = (texte, rows) => ({
    id: 'bulk_49_csv',
    kind: 'bulk-download',
    method: 'GET',
    path: '/deces/api/v1/search/csv/<id>',
    status: 200,
    headers: { 'content-type': 'text/csv', job: JSON.stringify({ id: 'x'.repeat(64), rows, columns: 3 }) },
    bodyBase64: b64(texte),
    invariants: { csvLignes: 'job-rows' },
  });

  // 49 identités -> rows 50 -> 49 lignes de données attendues.
  const entete = 'Prenom,Nom,Date,score,id\n';
  const lignes = Array.from({ length: 49 }, (_, i) => `P,N,19301001,1,ins_${i}\n`).join('');
  const coherent = compareOne(bulkCase(entete + lignes, 50), bulkCase(entete + lignes, 50));
  assert.equal(coherent.ok, true, formatReport(coherent));

  // Le bord de chunk constaté en smoke (50 identités, export vide) : les deux
  // côtés sont identiques, le cas échoue quand même — la cohérence est interne.
  const vide = compareOne(bulkCase('', 51), bulkCase('', 51));
  assert.equal(vide.ok, false);
  assert.equal(vide.failures[0].category, 'coherence.csvLignes');
  assert.equal(vide.failures[0].lignesCsv, 0);
  assert.equal(vide.failures[0].totalResults, 50);

  // En-tête `Job` illisible : pas d'invariant inventé, échec explicite.
  const sansJob = compareOne(
    { ...bulkCase(entete + lignes, 50), headers: { 'content-type': 'text/csv' } },
    { ...bulkCase(entete + lignes, 50), headers: { 'content-type': 'text/csv' } },
  );
  assert.equal(sansJob.ok, false);
  assert.equal(sansJob.failures[0].category, 'coherence.csvLignes');
  assert.match(sansJob.failures[0].message, /sans total exploitable/);
});

// ---------------------------------------------------------------------------
// Exception owner du 04/12 : cardinalité exacte côté surch, estimation HLL++
// côté Elasticsearch 8.6.1. Acceptée sur `total-results-lastname` et
// `response.cardinality.lastName` SEULEMENT (revue exec-fix2 §4).
// ---------------------------------------------------------------------------

const aggCardinalite = ({ lastName = 7787, header, corps = {} } = {}) => {
  const entetes = { 'content-type': 'application/json; charset=utf-8', 'total-results-sex': '2' };
  const valeurEntete = header === undefined ? String(lastName) : header;
  if (valeurEntete !== null) entetes['total-results-lastname'] = valeurEntete;
  const base = {
    request: { aggs: ['sex', 'lastName'] },
    response: {
      total: 100,
      cardinality: { sex: 2, lastName },
      aggregations: [{ key: 'M', doc_count: 50 }, { key: 'F', doc_count: 50 }],
      delay: 7,
    },
  };
  const fusion = {
    ...base,
    ...corps,
    response: {
      ...base.response,
      ...(corps.response || {}),
      cardinality: { ...base.response.cardinality, ...((corps.response || {}).cardinality || {}) },
    },
  };
  return {
    id: 'agg_post_sex_lastname',
    kind: 'agg',
    method: 'POST',
    path: '/deces/api/v1/agg',
    status: 200,
    headers: entetes,
    bodyBase64: b64(JSON.stringify(fusion)),
  };
};

test('la cardinalité exacte de surch est acceptée sur les deux champs de l’exception, et reportée', () => {
  const report = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 7751 }));
  assert.equal(report.ok, true, formatReport(report));
  assert.equal(report.summary.exceptions, 2);
  const champs = report.cases[0].exceptions.map((exception) => exception.champ).sort();
  assert.deepEqual(champs, ['response.cardinality.lastName', 'total-results-lastname']);
  const parChamp = Object.fromEntries(report.cases[0].exceptions.map((e) => [e.champ, e]));
  assert.equal(parChamp['total-results-lastname'].decision, 'owner 04/12');
  assert.equal(parChamp['total-results-lastname'].reference, '7787');
  assert.equal(parChamp['total-results-lastname'].candidat, '7751');
  assert.equal(parChamp['response.cardinality.lastName'].reference, 7787);
  assert.equal(parChamp['response.cardinality.lastName'].candidat, 7751);
  assert.match(
    formatReport(report),
    /EXCEPTION agg_post_sex_lastname — total-results-lastname : référence="7787" surch="7751"/,
  );
});

test('un autre champ qui diffère sur le même cas fait échouer malgré l’exception', () => {
  const reference = aggCardinalite({ lastName: 7787 });
  // Même défaut de cardinalité (en-tête et corps), plus un autre en-tête.
  const surchAutreEntete = aggCardinalite({ lastName: 7751, header: '7787' });
  surchAutreEntete.headers['total-results-sex'] = '3';
  const autreEntete = compareOne(reference, surchAutreEntete);
  assert.equal(autreEntete.ok, false);
  assert.equal(autreEntete.failures[0].category, 'entete.valeur');
  assert.equal(autreEntete.failures[0].entete, 'total-results-sex');

  // Autre champ de cardinalité.
  const autreCardinalite = compareOne(
    reference,
    aggCardinalite({ lastName: 7751, corps: { response: { cardinality: { sex: 3 } } } }),
  );
  assert.equal(autreCardinalite.ok, false);
  assert.equal(autreCardinalite.failures[0].chemin, '$.response.cardinality.sex');

  // Autre total.
  const autreTotal = compareOne(reference, aggCardinalite({ lastName: 7751, corps: { response: { total: 101 } } }));
  assert.equal(autreTotal.ok, false);
  assert.equal(autreTotal.failures[0].chemin, '$.response.total');

  // Un bucket d'agrégation.
  const autreBucket = compareOne(
    reference,
    aggCardinalite({
      lastName: 7751,
      corps: { response: { aggregations: [{ key: 'M', doc_count: 51 }, { key: 'F', doc_count: 50 }] } },
    }),
  );
  assert.equal(autreBucket.ok, false);
  assert.equal(autreBucket.failures[0].chemin, '$.response.aggregations[0].doc_count');
});

test('un champ d’exception absent d’un côté échoue : la présence reste exigée', () => {
  const entete = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 7751, header: null }));
  assert.equal(entete.ok, false);
  assert.equal(entete.failures[0].category, 'entete.presence');
  assert.equal(entete.failures[0].entete, 'total-results-lastname');

  const corps = aggCardinalite({ lastName: 7787 });
  const sansCardinalite = {
    ...corps,
    bodyBase64: b64(
      '{"request":{"aggs":["sex","lastName"]},"response":{"total":100,"cardinality":{"sex":2},"aggregations":[{"key":"M","doc_count":50},{"key":"F","doc_count":50}],"delay":7}}',
    ),
  };
  const rapportCorps = compareOne(corps, sansCardinalite);
  assert.equal(rapportCorps.ok, false);
  assert.match(rapportCorps.failures[0].category, /masque\.(presence|type)/);
});

test('l’exception ne couvre pas un autre cas : un écart de cardinalité sur la recherche échoue', () => {
  const recherche = (total) => searchCase({ bodyBase64: jsonBody(searchResponse({ response: { total } })) });
  const report = compareOne(recherche(3), recherche(4));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].chemin, '$.response.total');
});

test('l’exception owner est bornée en valeur : au-delà de 2 % l’écart de cardinalité échoue', () => {
  // Le motif de l'owner est l'estimation HLL++ (environ 0,5 %), pas n'importe
  // quel écart : 7 787 contre 1 doit être un rouge, pas une simple exception.
  const horsBorne = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 1 }));
  assert.equal(horsBorne.ok, false, formatReport(horsBorne));
  assert.equal(horsBorne.failures[0].category, 'exception.ecart');
  assert.match(horsBorne.failures[0].message, /2 %/);
  assert.equal(horsBorne.failures[0].reference, 7787);
  assert.equal(horsBorne.failures[0].candidat, 1);

  // La borne est relative à la référence : 154 noms d'écart passent (1,98 %),
  // 157 échouent (2,02 %).
  const dansBorne = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 7633 }));
  assert.equal(dansBorne.ok, true, formatReport(dansBorne));
  assert.equal(dansBorne.summary.exceptions, 2);

  const justeAuDela = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 7630 }));
  assert.equal(justeAuDela.ok, false);
  assert.equal(justeAuDela.failures[0].category, 'exception.ecart');
});

test('l’exception owner exige un nombre des deux côtés et un en-tête égal au corps par pile', () => {
  // En-tête à 0 pour un corps à 7 787 côté surch : l'en-tête n'est pas recoupé
  // avec le corps, donc l'exception ne peut pas s'appliquer.
  const enteteIncoherent = compareOne(
    aggCardinalite({ lastName: 7787 }),
    aggCardinalite({ lastName: 7787, header: '0' }),
  );
  assert.equal(enteteIncoherent.ok, false, formatReport(enteteIncoherent));
  assert.equal(enteteIncoherent.failures[0].category, 'exception.coherence');
  assert.match(enteteIncoherent.failures[0].message, /surch/);

  // Même recoupement côté référence.
  const referenceIncoherente = compareOne(
    aggCardinalite({ lastName: 7787, header: '0' }),
    aggCardinalite({ lastName: 7787 }),
  );
  assert.equal(referenceIncoherente.ok, false);
  assert.equal(referenceIncoherente.failures[0].category, 'exception.coherence');
  assert.match(referenceIncoherente.failures[0].message, /référence/);

  // Un corps qui n'est pas un nombre ne peut pas entrer dans une borne relative.
  // D'un seul côté, la barrière de type du masque tranche déjà.
  const corpsTexteUnCote = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: '7787' }));
  assert.equal(corpsTexteUnCote.ok, false, formatReport(corpsTexteUnCote));
  assert.equal(corpsTexteUnCote.failures[0].category, 'masque.type');

  // Des deux côtés, le type est identique : c'est la borne qui doit refuser.
  const corpsTexteDeuxCotes = compareOne(aggCardinalite({ lastName: '7787' }), aggCardinalite({ lastName: '7787' }));
  assert.equal(corpsTexteDeuxCotes.ok, false, formatReport(corpsTexteDeuxCotes));
  assert.equal(corpsTexteDeuxCotes.failures[0].category, 'exception.coherence');

  // Un en-tête illisible non plus.
  const enteteTexte = compareOne(aggCardinalite({ lastName: 7787 }), aggCardinalite({ lastName: 7787, header: 'environ 7 787' }));
  assert.equal(enteteTexte.ok, false, formatReport(enteteTexte));
  assert.equal(enteteTexte.failures[0].category, 'exception.coherence');

  // Un cas sans champ d'exception n'est pas concerné : rien n'est inventé.
  assert.equal(compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(searchResponse({ response: { delay: 12 } })) })).ok, true);
});

// ---------------------------------------------------------------------------
// Échec attendu strict (revue exec §2) : un défaut connu doit échouer, et son
// succès devient un écart bloquant.
// ---------------------------------------------------------------------------

const bulkCsv = (texte, rows, extra = {}) => ({
  id: 'bulk_50_csv',
  kind: 'bulk-download',
  method: 'GET',
  path: '/deces/api/v1/search/csv/<id>',
  status: 200,
  headers: { 'content-type': 'text/csv', job: JSON.stringify({ id: 'x'.repeat(64), rows, columns: 3 }) },
  bodyBase64: b64(texte),
  invariants: { csvLignes: 'job-rows' },
  ...extra,
});

test('un échec attendu est toléré quand le défaut est interne, bloquant s’il disparaît ou change de nature', () => {
  const declaration = 'défaut ProcessStream (test) : export vide à N multiple de 50';
  const entete = 'Prenom,Nom,Date,score,id\n';
  const cinquante = entete + Array.from({ length: 50 }, (_, i) => `P,N,19301001,1,ins_${i}\n`).join('');

  // Défaut observé : export vide des deux côtés, en-tête Job annonçant 51 lignes.
  const defaut = bulkCsv('', 51, { echecAttendu: declaration });
  const tolere = compareOne(defaut, defaut);
  assert.equal(tolere.ok, true, formatReport(tolere));
  assert.equal(tolere.summary.echecsAttendus, 1);
  assert.equal(tolere.summary.identiques, 0);
  assert.equal(tolere.summary.ecarts, 0);
  assert.equal(tolere.cases[0].echecAttendu.divergence.category, 'coherence.csvLignes');
  assert.match(formatReport(tolere), /ATTENDU bulk_50_csv — coherence\.csvLignes/);

  // Défaut corrigé : le cas passe, la déclaration devient bloquante.
  const corrige = bulkCsv(entete + cinquante.slice(entete.length), 51, { echecAttendu: declaration });
  const rouge = compareOne(corrige, corrige);
  assert.equal(rouge.ok, false);
  assert.equal(rouge.failures[0].category, 'attendu.echec');
  assert.match(rouge.failures[0].message, /déclaration doit être révisée/);
  // Le rapport lisible rend le cas bloquant en `ECHEC`, sans ligne `ATTENDU`.
  assert.match(formatReport(rouge), /ECHEC bulk_50_csv — attendu\.echec/);

  // Écart réel entre piles sur un cas déclaré : l'échec n'est pas toléré.
  const ecart = compareOne(defaut, { ...defaut, bodyBase64: b64(entete + cinquante.slice(entete.length)) });
  assert.equal(ecart.ok, false);
  assert.match(ecart.failures[0].message, /écart réel sur un cas déclaré en échec attendu/);
});

// ---------------------------------------------------------------------------
// Invariant de l'export JSON bulk et job inachevé (revue exec-fix2 §1.3).
// ---------------------------------------------------------------------------

const bulkJson = (entrees, rows, extra = {}) => ({
  id: 'bulk_49_json',
  kind: 'bulk-download',
  method: 'GET',
  path: '/deces/api/v1/search/json/<id>',
  status: 200,
  headers: { 'content-type': 'application/json', job: JSON.stringify({ id: 'x'.repeat(64), rows, columns: 3 }) },
  bodyBase64: b64(JSON.stringify(entrees)),
  invariants: { jsonLignes: 'job-rows' },
  ...extra,
});

test('un export JSON bulk doit compter Job.rows entrées, une sortie tronquée échoue', () => {
  const entrees = (n) => Array.from({ length: n }, (_, i) => ({ metadata: { sourceLineNumber: i } }));

  const coherent = bulkJson(entrees(50), 50);
  assert.equal(compareOne(coherent, coherent).ok, true);

  // Sortie tronquée mais valide, identique des deux côtés : c'est le cas que
  // l'invariant doit attraper (avant, il passait pour un accord).
  const tronque = bulkJson(entrees(1), 50);
  const rapportTronque = compareOne(tronque, tronque);
  assert.equal(rapportTronque.ok, false);
  assert.equal(rapportTronque.failures[0].category, 'coherence.jsonLignes');
  assert.equal(rapportTronque.failures[0].entreesJson, 1);
  assert.equal(rapportTronque.failures[0].totalResults, 50);

  // Des longueurs différentes restent un écart d'octets, pas un faux accord.
  const longueurs = compareOne(coherent, tronque);
  assert.equal(longueurs.ok, false);
  assert.equal(longueurs.failures[0].category, 'corps.octet');

  const sansJob = compareOne(
    { ...coherent, headers: { 'content-type': 'application/json' } },
    { ...coherent, headers: { 'content-type': 'application/json' } },
  );
  assert.equal(sansJob.ok, false);
  assert.match(sansJob.failures[0].message, /sans total exploitable/);

  const pasTableau = compareOne(bulkJson({ msg: 'x' }, 50), bulkJson({ msg: 'x' }, 50));
  assert.equal(pasTableau.ok, false);
  assert.match(pasTableau.failures[0].message, /n'est pas un tableau/);
});

test('un export JSON bulk vide des deux côtés échoue au lieu de passer', () => {
  // `bulk_*_json` avec un corps vide des deux côtés et `Job.rows = 51` : le
  // contrôle de forme JSON de `compareBodies` est sauté quand les deux corps
  // sont vides, et l'invariant `jsonLignes` supposait ce contrôle déjà passé.
  // Le cas restait donc vert (revue finale §3-A).
  const vide = { ...bulkJson([], 51), bodyBase64: b64('') };
  const rapport = compareOne(vide, vide);
  assert.equal(rapport.ok, false, formatReport(rapport));
  assert.equal(rapport.failures[0].category, 'coherence.jsonLignes');
  assert.match(rapport.failures[0].message, /vide/);

  // Un corps blanc sans contenu JSON n'est pas un tableau non plus (corps non
  // vide : le contrôle de forme `corps.json` tranche déjà en amont).
  const blanc = { ...bulkJson([], 51), bodyBase64: b64('   \n') };
  const rapportBlanc = compareOne(blanc, blanc);
  assert.equal(rapportBlanc.ok, false, formatReport(rapportBlanc));
  assert.equal(rapportBlanc.failures[0].category, 'corps.json');

  // Un export vide d'un seul côté reste un corps illisible, pas cet invariant.
  const partiel = compareOne(vide, bulkJson([], 51));
  assert.equal(partiel.ok, false);
  assert.equal(partiel.failures[0].category, 'corps.json');
});

test('un job non terminé à l’échéance échoue, même identique', () => {
  const suivi = (inacheve) => ({
    id: 'bulk_49_csv',
    kind: 'bulk-download',
    method: 'GET',
    path: '/deces/api/v1/search/csv/<id>',
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyBase64: jsonBody({ status: 'active', id: 'masqué', progress: 40 }),
    ...(inacheve ? { inacheve: true } : {}),
  });

  const deux = compareOne(suivi(true), suivi(true));
  assert.equal(deux.ok, false);
  assert.equal(deux.failures[0].category, 'job.inacheve');
  assert.match(deux.failures[0].message, /référence et surch/);

  const unSeul = compareOne(suivi(false), suivi(true));
  assert.equal(unSeul.ok, false);
  assert.equal(unSeul.failures[0].category, 'job.inacheve');
  assert.match(unSeul.failures[0].message, /\(surch\)/);
});
