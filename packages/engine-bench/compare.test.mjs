import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCaptures, DELAI_CLIENT_DEFAUT_MS, delaiClientDepasse, scanJson, formatReport } from './compare.mjs';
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

test('inverser deux ex aequo passe, et le rapport dit combien d’ex aequo ont bougé', () => {
  const cand = searchResponse();
  [cand.response.persons[1], cand.response.persons[2]] = [cand.response.persons[2], cand.response.persons[1]];
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, true, formatReport(report));
  // L'ordre interne des ex aequo n'est pas un contrat (décision owner 05/12, R1)…
  assert.equal(report.summary.exaquo, 1);
  // …mais il est reporté, jamais tu.
  const entree = report.cases.find((cas) => cas.exaquo);
  assert.equal(entree.tolerance.ordre_different, true);
  assert.equal(entree.tolerance.exaquo, 1);
  assert.deepEqual(entree.tolerance.ids_reference, ['ins_0000001', 'ins_0000002', 'ins_0000003']);
});

test('inverser deux scores différents reste un écart : l’ordre demandé est le contrat', () => {
  const cand = searchResponse();
  [cand.response.persons[0], cand.response.persons[1]] = [cand.response.persons[1], cand.response.persons[0]];
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'exa.ordre');
  assert.equal(report.summary.exaquo, 0);
});

test('un ex aequo avec un contenu différent échoue, localisé à l’octet', () => {
  const cand = searchResponse();
  cand.response.persons[2].scores.name.score = 0.5;
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
  // Le contenu n'est pas couvert par l'équivalence : le chemin octet reste le
  // plus précis, et le rapport ne se replie pas sur « persons ».
  assert.equal(report.failures[0].category, 'corps.octet');
  assert.equal(report.failures[0].chemin, '$.response.persons[2].scores.name.score');
});

test('un ex aequo manquant ou en trop échoue : les tailles doivent coïncider', () => {
  const cand = searchResponse();
  cand.response.persons.push(person('ins_0000004', 18.25));
  cand.response.total = 4;
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, false);
});

test('le tri par un champ : deux dates égales peuvent permuter, deux dates différentes non', () => {
  const avecTri = { response: { persons: null } };
  const corps = (persons) => {
    const base = searchResponse();
    return {
      request: { lastName: 'DUPONT', sort: [{ birthDate: 'asc' }] },
      response: { ...base.response, persons, ...avecTri.response, persons },
    };
  };
  const tiers = [
    { score: 12.5, id: 'ins_0000001', name: { last: 'DUPONT' }, birth: { date: '19000101' } },
    { score: 9.5, id: 'ins_0000002', name: { last: 'DUPONT' }, birth: { date: '19500101' } },
    { score: 8.0, id: 'ins_0000003', name: { last: 'DUPONT' }, birth: { date: '19500101' } },
  ];
  const permute = [tiers[0], tiers[2], tiers[1]];
  const inverse = [tiers[1], tiers[0], tiers[2]];
  assert.equal(compareOne(searchCase({ bodyBase64: jsonBody(corps(tiers)) }), searchCase({ bodyBase64: jsonBody(corps(permute)) })).ok, true);
  const report = compareOne(searchCase({ bodyBase64: jsonBody(corps(tiers)) }), searchCase({ bodyBase64: jsonBody(corps(inverse)) }));
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'exa.ordre');
});

test('un ex aequo avec un délai différent des deux côtés reste un accord', () => {
  const cand = searchResponse({ response: { delay: 91 } });
  [cand.response.persons[1], cand.response.persons[2]] = [cand.response.persons[2], cand.response.persons[1]];
  const report = compareOne(searchCase(), searchCase({ bodyBase64: jsonBody(cand) }));
  assert.equal(report.ok, true, formatReport(report));
  assert.equal(report.summary.exaquo, 1);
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

// ---------------------------------------------------------------------------
// exec-rehearsal §7 : export CSV de recherche à ex aequo près (règle owner 1 de
// l'addendum du 05/12 : mêmes totaux, mêmes clés de tri par groupe d'égalité,
// ordre libre dans un ex aequo) et groupe de bord tronqué par la pagination.

// Personne rendue par la recherche JSON (forme de `result.ts`) et la ligne que
// `search.controller.ts:172-227` en tire : score, scores et id retirés, date de
// naissance au format JJ/MM/AAAA, champs à virgule entre guillemets.
const personneExport = (uid, nom, prenoms, naissance, score) => ({
  score,
  source: 'INSEE',
  scores: { score },
  id: uid,
  name: { first: prenoms, last: nom },
  sex: 'F',
  birth: { date: naissance, location: { city: 'PARIS', code: '75056', departmentCode: '75' } },
});
const champCsv = (valeur) => (/[",\n]/.test(valeur) ? `"${valeur.replace(/"/g, '""')}"` : valeur);
const dateExport = (compacte) => compacte.replace(/(\d{4})(\d{2})(\d{2})/, '$3/$2/$1');
const ligneExport = (p) =>
  ['INSEE', p.name.last, p.name.first.join(', '), p.sex, dateExport(p.birth.date), p.birth.location.city].map(champCsv).join(',');
const ENTETE_EXPORT = 'source,name last,name first,sex,birth date,birth city';
const csvExport = (personnes) => `${[ENTETE_EXPORT, ...personnes.map(ligneExport)].join('\n')}\n`;

// Compagnon de tri tel que `replay.mjs` le capture (schéma
// `bench.compagnon-tri.v1`) : la même requête en JSON donne la clé de tri de
// chaque ligne (groupes contigus) et une empreinte nom/prénoms/sexe/date qui
// relie chaque groupe aux lignes du CSV de la même pile. Construit ici
// indépendamment de `compare.mjs`, pour que le format soit un contrat testé.
const compagnonDe = (personnes) => {
  const runs = [];
  for (const p of personnes) {
    const cle = JSON.stringify([p.score]);
    const dernier = runs[runs.length - 1];
    if (dernier && dernier.cle === cle) dernier.effectif += 1;
    else runs.push({ cle, effectif: 1 });
  }
  return {
    schema: 'bench.compagnon-tri.v1',
    tri: [{ champ: 'score', ordre: 'desc' }],
    total: personnes.length,
    pages: 1,
    runs,
    empreintes: personnes.map((p) => [p.name.last, p.name.first.join(', '), p.sex, dateExport(p.birth.date)].join('\t')),
  };
};

const exportCase = (personnes, { compagnon = compagnonDe(personnes), total = personnes.length } = {}) => ({
  id: 'search_csv_export',
  kind: 'search',
  method: 'POST',
  path: '/deces/api/v1/search',
  status: 200,
  headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename=download.csv', 'total-results': String(total) },
  bodyBase64: b64(csvExport(personnes)),
  invariants: { csvLignes: 'total-results' },
  statutAttendu: 200,
  ...(compagnon ? { compagnonTri: compagnon } : {}),
});

const EA = personneExport('ins_A', 'MARTIN', ['MARIE', 'LOUISE'], '19300101', 0.9);
const EB = personneExport('ins_B', 'DURAND', ['JEANNE'], '19310202', 0.8);
const EC = personneExport('ins_C', 'PETIT', ['ANNE', 'MARIE'], '19320303', 0.8);
const ED = personneExport('ins_D', 'MOREAU', ['ODETTE'], '19330404', 0.8);
const EE = personneExport('ins_E', 'LEROY', ['SUZANNE'], '19340505', 0.5);
const REF_EXPORT = [EA, EB, EC, ED, EE];

test('export CSV : des ex aequo permutés passent (mêmes lignes, mêmes groupes de score)', () => {
  const permute = [EA, ED, EB, EC, EE];
  const report = compareOne(exportCase(REF_EXPORT), exportCase(permute));
  assert.equal(report.ok, true, formatReport(report));
  assert.equal(report.summary.exaquo, 1);
  const entree = report.cases[0];
  assert.equal(entree.tolerance.csv, true);
  assert.equal(entree.tolerance.groupes, 3);
  assert.equal(entree.tolerance.exaquo, 2);
  assert.equal(entree.tolerance.lignes, 5);
  assert.match(formatReport(report), /EXAEQUO search_csv_export — export CSV/);

  // Le compagnon d'une pile peut ranger ses ex aequo autrement que son propre
  // CSV : seul compte qu'un groupe couvre les mêmes lignes.
  const desordonne = exportCase(permute, { compagnon: compagnonDe(REF_EXPORT) });
  assert.equal(compareOne(exportCase(REF_EXPORT), desordonne).ok, true);
});

test('export CSV : une ligne manquante ou en trop échoue', () => {
  // Total annoncé inchangé : c'est le corps seul qui manque une ligne.
  const manquante = compareOne(exportCase(REF_EXPORT), exportCase([EA, ED, EB, EE], { total: 5 }));
  assert.equal(manquante.ok, false);
  assert.equal(manquante.failures[0].category, 'corps.octet');
  assert.equal(manquante.failures[0].csv.seulement_reference, 1);
  assert.equal(manquante.failures[0].csv.seulement_candidat, 0);

  const EF = personneExport('ins_F', 'GARNIER', ['ROSE'], '19350606', 0.8);
  const enTrop = compareOne(exportCase(REF_EXPORT), exportCase([EA, EB, EC, ED, EF, EE], { total: 5 }));
  assert.equal(enTrop.ok, false);
  assert.equal(enTrop.failures[0].csv.seulement_candidat, 1);

  // Même total des deux côtés et même nombre de lignes, une ligne remplacée.
  const remplacee = compareOne(exportCase(REF_EXPORT), exportCase([EA, EB, EF, ED, EE]));
  assert.equal(remplacee.ok, false);
  assert.equal(remplacee.failures[0].csv.seulement_reference, 1);
  assert.equal(remplacee.failures[0].csv.seulement_candidat, 1);
});

test('export CSV : une ligne différente hors ex aequo échoue', () => {
  // Contenu différent sur la seule ligne de score 0.9 : localisé à l'octet.
  const autreA = personneExport('ins_A', 'MARTIN', ['MARIE', 'LOUISE'], '19300102', 0.9);
  const contenu = compareOne(exportCase(REF_EXPORT), exportCase([autreA, EB, EC, ED, EE]));
  assert.equal(contenu.ok, false);
  assert.equal(contenu.failures[0].category, 'corps.octet');
  assert.equal(contenu.failures[0].ligne, 2);

  // Deux lignes de scores différents échangées : les groupes ne coïncident plus.
  const echange = compareOne(exportCase(REF_EXPORT), exportCase([EB, EA, EC, ED, EE]));
  assert.equal(echange.ok, false);
  assert.equal(echange.failures[0].category, 'exa.ordre');

  // Score faux côté candidat : B passe à 0.9, A à 0.8. Mêmes lignes, mêmes
  // clés et mêmes effectifs de groupes, mais pas les mêmes lignes par groupe.
  const bHaut = { ...EB, score: 0.9 };
  const aBas = { ...EA, score: 0.8 };
  const score = compareOne(exportCase(REF_EXPORT), exportCase([bHaut, aBas, EC, ED, EE]));
  assert.equal(score.ok, false);
  assert.equal(score.failures[0].category, 'exa.contenu');
  assert.equal(score.failures[0].details.groupe, 0);
});

test('export CSV : sans compagnon valide, un ordre différent échoue ; des octets identiques passent', () => {
  const sans = compareOne(exportCase(REF_EXPORT, { compagnon: null }), exportCase([EA, ED, EB, EC, EE], { compagnon: null }));
  assert.equal(sans.ok, false);
  assert.equal(sans.failures[0].category, 'exa.csv.cles');
  assert.match(sans.failures[0].message, /compagnon de tri absent/);

  assert.equal(compareOne(exportCase(REF_EXPORT, { compagnon: null }), exportCase(REF_EXPORT, { compagnon: null })).ok, true);

  // Un compagnon qui ne décrit pas les lignes de son CSV est refusé.
  const faux = exportCase([EA, ED, EB, EC, EE], { compagnon: compagnonDe([EB, EA, EC, ED, EE]) });
  const incoherent = compareOne(exportCase(REF_EXPORT), faux);
  assert.equal(incoherent.ok, false);
  assert.equal(incoherent.failures[0].category, 'exa.csv.cles');

  // Un compagnon qui compte moins de lignes que le CSV aussi.
  const court = exportCase([EA, ED, EB, EC, EE], { compagnon: compagnonDe([EA, ED, EB, EC]) });
  assert.equal(compareOne(exportCase(REF_EXPORT), court).failures[0].category, 'exa.csv.cles');
});

test('export CSV : un en-tête différent échoue à la ligne 1', () => {
  const cand = exportCase([EA, ED, EB, EC, EE]);
  cand.bodyBase64 = b64(csvExport([EA, ED, EB, EC, EE]).replace('birth city', 'birth town'));
  const report = compareOne(exportCase(REF_EXPORT), cand);
  assert.equal(report.ok, false);
  assert.equal(report.failures[0].category, 'corps.octet');
  assert.equal(report.failures[0].ligne, 1);
});

const pageDe = (persons, { total, size, page }) => jsonBody(searchResponse({ response: { total, size, page, persons } }));

test('page 2 : le premier groupe, tronqué par la pagination, peut différer en UID (même clé, même effectif)', () => {
  const ref = [person('ins_0000011', 0.8), person('ins_0000012', 0.8), person('ins_0000013', 0.5)];
  const cand = [person('ins_0000014', 0.8), person('ins_0000011', 0.8), person('ins_0000013', 0.5)];
  const report = compareOne(
    searchCase({ bodyBase64: pageDe(ref, { total: 9, size: 3, page: 2 }) }),
    searchCase({ bodyBase64: pageDe(cand, { total: 9, size: 3, page: 2 }) }),
  );
  assert.equal(report.ok, true, formatReport(report));
  const bords = report.cases[0].tolerance.groupes_de_bord_tronques;
  assert.equal(bords.length, 1);
  assert.equal(bords[0].groupe, 0);
  assert.deepEqual(bords[0].ids_reference_seuls, ['ins_0000012']);
  assert.deepEqual(bords[0].ids_candidat_seuls, ['ins_0000014']);
  assert.match(formatReport(report), /groupe\(s\) de bord tronqué\(s\)/);
});

test('page suivie d’autres résultats : le dernier groupe peut différer en UID', () => {
  const ref = [person('ins_0000001', 0.9), person('ins_0000002', 0.8), person('ins_0000003', 0.8)];
  const cand = [person('ins_0000001', 0.9), person('ins_0000003', 0.8), person('ins_0000004', 0.8)];
  const report = compareOne(
    searchCase({ bodyBase64: pageDe(ref, { total: 10, size: 3, page: 1 }) }),
    searchCase({ bodyBase64: pageDe(cand, { total: 10, size: 3, page: 1 }) }),
  );
  assert.equal(report.ok, true, formatReport(report));
  assert.equal(report.cases[0].tolerance.groupes_de_bord_tronques[0].groupe, 1);
});

test('groupe de bord : effectif ou clé différents, groupe intérieur, contenu commun ou page complète restent des écarts', () => {
  const ref = [person('ins_0000001', 0.9), person('ins_0000002', 0.8), person('ins_0000003', 0.8)];
  const comparer = (cand, pagination, candPagination = pagination) =>
    compareOne(searchCase({ bodyBase64: pageDe(ref, pagination) }), searchCase({ bodyBase64: pageDe(cand, candPagination) }));
  const suivie = { total: 10, size: 3, page: 1 };

  // Effectif du dernier groupe différent (une clé 0.85 s'intercale).
  const effectif = comparer([person('ins_0000001', 0.9), person('ins_0000005', 0.85), person('ins_0000003', 0.8)], suivie);
  assert.equal(effectif.ok, false);
  assert.equal(effectif.failures[0].category, 'exa.ordre');

  // Clé du dernier groupe différente : même effectif, autre score.
  const cle = comparer([person('ins_0000001', 0.9), person('ins_0000002', 0.7), person('ins_0000006', 0.7)], suivie);
  assert.equal(cle.ok, false);

  // Groupe intérieur (le premier d'une page 1) : ses UID restent exigés.
  const interieur = compareOne(
    searchCase({ bodyBase64: pageDe([person('ins_0000001', 0.9), person('ins_0000002', 0.9), person('ins_0000003', 0.8)], suivie) }),
    searchCase({ bodyBase64: pageDe([person('ins_0000001', 0.9), person('ins_0000007', 0.9), person('ins_0000003', 0.8)], suivie) }),
  );
  assert.equal(interieur.ok, false);

  // Une personne présente des deux côtés garde exactement son contenu.
  const commun = comparer([person('ins_0000001', 0.9), person('ins_0000003', 0.8, { sex: 'M' }), person('ins_0000004', 0.8)], suivie);
  assert.equal(commun.ok, false);

  // Un UID rendu deux fois dans le groupe de bord n'est pas un membre de l'ex aequo.
  const doublon = comparer([person('ins_0000001', 0.9), person('ins_0000003', 0.8), person('ins_0000003', 0.8)], suivie);
  assert.equal(doublon.ok, false);

  // Page qui porte tout le résultat (total = taille rendue) : rien n'est tronqué.
  const complete = comparer([person('ins_0000001', 0.9), person('ins_0000003', 0.8), person('ins_0000004', 0.8)], { total: 3, size: 10, page: 1 });
  assert.equal(complete.ok, false);
});

test('page de scroll suivante : son premier groupe prolonge la page précédente', () => {
  const ref = [person('ins_0000021', 0.8), person('ins_0000022', 0.8), person('ins_0000023', 0.5)];
  const cand = [person('ins_0000024', 0.8), person('ins_0000021', 0.8), person('ins_0000023', 0.5)];
  // `deces-backend` rend page 1 et la taille par défaut sur une page de scroll :
  // seul le chemin (`scrollId=`) dit qu'elle suit d'autres résultats.
  const pagination = { total: 9, size: 20, page: 1 };
  const chemin = '/deces/api/v1/search?scroll=1m&scrollId=CURSEUR';
  const suite = compareOne(
    searchCase({ method: 'GET', path: chemin, bodyBase64: pageDe(ref, pagination) }),
    searchCase({ method: 'GET', path: chemin, bodyBase64: pageDe(cand, pagination) }),
  );
  assert.equal(suite.ok, true, formatReport(suite));
  const premiere = compareOne(
    searchCase({ method: 'GET', path: '/deces/api/v1/search?sex=F&size=3&scroll=1m', bodyBase64: pageDe(ref, pagination) }),
    searchCase({ method: 'GET', path: '/deces/api/v1/search?sex=F&size=3&scroll=1m', bodyBase64: pageDe(cand, pagination) }),
  );
  assert.equal(premiere.ok, false);
});

// analysis-d (F-c) : un délai client dépassé côté surch, la référence ayant
// répondu, est une latence (catégorie distincte), jamais un accord ; une
// référence coupée garde la règle d'avant (flux de référence tronqué).
const aggCase = (overrides = {}) => ({
  id: 'agg_post_sex_lastname_day',
  kind: 'agg',
  method: 'POST',
  path: '/deces/api/v1/agg',
  status: 200,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  bodyBase64: b64(aggResponse()),
  ms: 4774,
  ...overrides,
});
const delaiSurch = (overrides = {}) => aggCase({ status: 0, headers: {}, bodyBase64: '', ms: 120002, truncated: true, note: 'délai dépassé', ...overrides });

test('analysis-d F-c : délai client dépassé côté surch → catégorie latence, écart rapporté, jamais un accord', () => {
  assert.equal(DELAI_CLIENT_DEFAUT_MS, 120000);
  const report = compareOne(aggCase(), delaiSurch());
  assert.equal(report.ok, false);
  const echec = report.failures[0];
  assert.equal(echec.category, 'latence');
  assert.match(echec.message, /délai client dépassé côté surch : 120002 ms ≥ 120000 ms \(délai par défaut du rejeu\) ; référence 200 en 4774 ms/);
  assert.deepEqual(echec.latence, { ms: 120002, timeout_ms: 120000, delai_explicite: false, reference_status: 200, reference_ms: 4774 });
  assert.equal(report.summary.parCategorie.latence, 1);
  assert.equal(report.summary.parCategorie['flux.tronque'], undefined);
});

test('analysis-d F-c : le délai explicite du cas (timeoutMs) borne la latence ; un plantage ou une référence coupée restent flux.tronque', () => {
  // Délai du cas à 300 s : coupé à 120 s, ce n'est pas le délai du cas qui a coupé.
  assert.equal(compareOne(aggCase(), delaiSurch({ timeoutMs: 300000 })).failures[0].category, 'flux.tronque');
  const explicite = compareOne(aggCase(), delaiSurch({ timeoutMs: 300000, ms: 300003 })).failures[0];
  assert.equal(explicite.category, 'latence');
  assert.equal(explicite.latence.delai_explicite, true);
  assert.match(explicite.message, /\(délai du cas\)/);
  // Connexion coupée (moteur tué) au-delà du délai : un plantage, pas une latence.
  assert.equal(compareOne(aggCase(), delaiSurch({ note: 'fetch failed', ms: 130000 })).failures[0].category, 'flux.tronque');
  // Statut non nul (flux coupé en cours de corps) : règle d'avant.
  assert.equal(compareOne(aggCase(), aggCase({ truncated: true, ms: 130000 })).failures[0].category, 'flux.tronque');
  // Référence coupée par le délai, surch aussi : flux de référence tronqué (VM C, inchangé).
  const deux = compareOne(delaiSurch({ ms: 120001 }), delaiSurch()).failures[0];
  assert.equal(deux.category, 'flux.tronque');
  assert.equal(deux.message, 'flux de référence tronqué');
  assert.equal(delaiClientDepasse(delaiSurch()), 120000);
  assert.equal(delaiClientDepasse(delaiSurch({ ms: 119999 })), null);
  assert.equal(delaiClientDepasse(null), null);
  assert.equal(delaiClientDepasse(delaiSurch({ status: 200 })), null);
});
