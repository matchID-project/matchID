// node --test scripts/parity-compare.test.mjs
// No network: `fetch` is replaced, and every answer below is made up.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FORMS, Refusal, buildBody, comparePages, confirmTies, exitCode, main, parseEsUrl, summarizeForm } from './parity-compare.mjs';

globalThis.fetch = () => {
  throw new Error('a test tried to use the network');
};

const dir = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), '.parity-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const DIGEST = 'sha256:4cb1c8ac';
const ES_URL = 'http://es.test:9200';

/** An ES answer. Each hit is [id, score], or [id, null, sortValue] for a sorted query. */
function es(total, hits, relation = 'eq') {
  return {
    took: 1,
    timed_out: false,
    _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
    hits: { total: { value: total, relation }, hits: hits.map(([_id, _score, sort]) => ({ _id, _score, ...(sort !== undefined && { sort: [sort] }) })) },
  };
}
const surch = (total, ...top_ids) => ({ total, top_ids });

// The four cases requested for the strict rule.

test('identical: same total, same ids, same order', () => {
  assert.deepEqual(comparePages(surch(3, 'a', 'b', 'c'), es(3, [['a', 9], ['b', 5], ['c', 5]])), { reason: null });
});

test('different: another order outside a tie', () => {
  assert.deepEqual(comparePages(surch(3, 'b', 'a', 'c'), es(3, [['a', 9], ['b', 5], ['c', 5]])), { reason: 'order' });
});

test('identical: another order inside a tie', () => {
  assert.deepEqual(comparePages(surch(3, 'a', 'c', 'b'), es(3, [['a', 9], ['b', 5], ['c', 5]])), { reason: null });
});

test('different: another total', () => {
  assert.deepEqual(comparePages(surch(4, 'a', 'b'), es(3, [['a', 9], ['b', 5]])), { reason: 'total' });
});

// Other differences, and ties cut by the page edge.

test('different: page length, repeated id, id from outside the page', () => {
  assert.equal(comparePages(surch(3, 'a', 'b'), es(3, [['a', 9], ['b', 5], ['c', 5]])).reason, 'page_length');
  assert.equal(comparePages(surch(2, 'a', 'a'), es(2, [['a', 9], ['b', 9]])).reason, 'duplicate_id');
  assert.deepEqual(comparePages(surch(2, 'a', 'x'), es(2, [['a', 9], ['b', 5]])), { reason: 'set' });
});

test('sorted queries are ranked on their sort values, not on their null score', () => {
  const page = es(3, [['a', null, 1], ['b', null, 2], ['c', null, 2]]);
  assert.equal(comparePages(surch(3, 'b', 'a', 'c'), page).reason, 'order');
  assert.equal(comparePages(surch(3, 'a', 'c', 'b'), page).reason, null);
});

test('a tie cut by the page end is strictly different and must be looked up', () => {
  const page = es(50, [['a', 9], ['b', 5], ['c', 5]]);
  const { reason, lookup } = comparePages(surch(50, 'a', 'x', 'b'), page);
  assert.equal(reason, 'set');
  assert.deepEqual(lookup, [{ id: 'x', key: '5' }]);
  assert.equal(confirmTies(lookup, es(1, [['x', 5]])), true);
  assert.equal(confirmTies(lookup, es(1, [['x', 4]])), false, 'ES ranks this id lower');
  assert.equal(confirmTies(lookup, es(0, [])), false, 'ES does not match this id');
});

test('no lookup when a cut tie cannot explain the difference', () => {
  const page = es(50, [['a', 9], ['b', 5], ['c', 5]]);
  assert.deepEqual(comparePages(surch(50, 'x', 'b', 'c'), page), { reason: 'set' }, 'rank of a higher score');
  assert.deepEqual(comparePages(surch(50, 'b', 'a', 'x'), page), { reason: 'set' }, 'known ids out of order');
  assert.deepEqual(comparePages(surch(3, 'a', 'x', 'b'), es(3, page.hits.hits.map((hit) => [hit._id, hit._score]))), { reason: 'set' }, 'nothing after the page');
});

test('a tie cut by the page start is looked up only when `from` is above 0', () => {
  const page = es(12, [['a', 9], ['b', 5]]);
  assert.deepEqual(comparePages(surch(12, 'x', 'b'), page, 10), { reason: 'set', lookup: [{ id: 'x', key: '9' }] });
  assert.deepEqual(comparePages(surch(12, 'x', 'b'), page, 0), { reason: 'set' });
});

// Expected bodies are copied from the scripts that queried surch in cycle 5
// (f1c5.sh, f2f3c5.sh, f4c5.sh and parity.py), not from the code under test.
const BODIES = {
  F1: ['19220109', '{"size":10,"query":{"range":{"DATE_NAISSANCE_NORM":{"gte":"19220109","lte":"19220109"}}}}'],
  F2: ['1873', '{"size":10,"query":{"range":{"DATE_NAISSANCE_NORM":{"gte":"18730101","lte":"18731231"}}}}'],
  F3: ['1900s', '{"size":10,"query":{"range":{"DATE_NAISSANCE_NORM":{"gte":"19000101","lte":"19091231"}}}}'],
  F4: ['19701210', '{"size":10,"query":{"range":{"DATE_DECES":{"gte":"19701210","lte":"19701210"}}}}'],
  F5: ['1970', '{"size":10,"query":{"range":{"DATE_DECES":{"gte":"19700101","lte":"19701231"}}}}'],
  F6: ['DATE_NAISSANCE_NORM/month', '{"size":0,"aggs":{"h":{"date_histogram":{"field":"DATE_NAISSANCE_NORM","calendar_interval":"month"}}}}'],
  F7: ['Martin/asc', '{"size":10,"query":{"match":{"NOM":"Martin"}},"sort":[{"DATE_NAISSANCE_NORM":{"order":"asc"}}]}'],
  F8: ['Ducret', '{"size":10,"query":{"match":{"NOM":"Ducret"}}}'],
  F9: ['Marie', '{"size":10,"query":{"match":{"PRENOM":"Marie"}}}'],
  F10: ['Marie Ducret', '{"size":10,"query":{"multi_match":{"query":"Marie Ducret","fields":["NOM","PRENOM"]}}}'],
  F11: ['Ducret 09/01/1922', '{"size":10,"query":{"multi_match":{"query":"Ducret 09/01/1922","fields":["NOM","PRENOM","PRENOM_NOM"]}}}'],
  F12: ['Ducret+19220109', '{"size":10,"query":{"bool":{"must":[{"match":{"NOM":"Ducret"}},{"range":{"DATE_NAISSANCE_NORM":{"gte":"19220109","lte":"19220109"}}}]}}}'],
  F13: ['Amberieu+Ducret', '{"size":10,"query":{"bool":{"must":[{"match":{"COMMUNE_NAISSANCE":"Amberieu"}},{"match":{"NOM":"Ducret"}}]}}}'],
  F14: ['01+Ducret', '{"size":10,"query":{"bool":{"must":[{"match":{"DEPARTEMENT_NAISSANCE":"01"}},{"match":{"NOM":"Ducret"}}]}}}'],
  F15: ['F+Ducret', '{"size":10,"query":{"bool":{"must":[{"term":{"SEXE":"F"}},{"match":{"NOM":"Ducret"}}]}}}'],
  F16: ['NOM.raw/size10', '{"size":0,"aggs":{"a":{"terms":{"field":"NOM.raw","size":10}}}}'],
  F17: ['slice-0', '{"size":0,"aggs":{"c":{"composite":{"size":10,"sources":[{"nom":{"terms":{"field":"NOM.raw"}}},{"prenom":{"terms":{"field":"PRENOM.raw"}}}]}}}}'],
  F18: ['from90', '{"from":90,"size":10,"query":{"match":{"NOM":"Martin"}}}'],
};

test('rebuilds the 18 captured queries', () => {
  assert.deepEqual(Object.keys(BODIES), Object.keys(FORMS));
  for (const [form, [value, body]] of Object.entries(BODIES)) assert.deepEqual(buildBody(form, value), JSON.parse(body), form);
  assert.equal(buildBody('F6', 'DATE_NAISSANCE_NORM/year/min1').aggs.h.date_histogram.min_doc_count, 1);
});

test('does not guess a query from an unexpected label', () => {
  const labels = { F1: '1922', F2: '1870s', F3: '1870', F7: 'Martin', F12: 'Ducret+', F13: "['Bellegarde', 'Valserhone']+Husson", F14: '+Ducret', F15: 'X+Ducret', F17: 'slice-1', F18: '90' };
  for (const [form, value] of Object.entries(labels)) assert.equal(buildBody(form, value), null, `${form} ${value}`);
  assert.equal(buildBody('F9', ['Marie']), null);
});

/** Made-up results: identical under both rules, under R1 only, under neither, or not compared. */
const results = ({ same = 0, tied = 0, other = 0, skipped = 0 }) => [
  ...Array(same).fill({ value: 'same', r1_identical: true, strict_reason: null, es: { total: { relation: 'eq' } } }),
  ...Array(tied).fill({ value: 'tied', r1_identical: true, strict_reason: 'set', es: { total: { relation: 'gte' } } }),
  ...Array(other).fill({ value: 'other', r1_identical: false, strict_reason: 'total', es: { total: { relation: 'eq' } } }),
  ...Array(skipped).fill({ value: 'unknown', skipped: 'surch answered HTTP 429' }),
];

test('R1 and strict verdicts at the 99.5% threshold', () => {
  const verdicts = (counts) => {
    const { verdict, strict } = summarizeForm(results(counts));
    return [verdict, strict.verdict];
  };
  assert.deepEqual(verdicts({ same: 20 }), ['MET', 'MET']);
  assert.deepEqual(verdicts({ same: 19, other: 1 }), ['NOT_MET', 'NOT_MET'], '20 values leave no room for a difference');
  assert.deepEqual(verdicts({ same: 199, other: 1 }), ['MET', 'MET']);
  assert.deepEqual(verdicts({ same: 198, other: 2 }), ['NOT_MET', 'NOT_MET']);
  assert.deepEqual(verdicts({ same: 19, tied: 1 }), ['MET', 'NOT_MET'], 'a cut tie only counts against the strict rule');
  assert.deepEqual(verdicts({ same: 19, skipped: 1 }), ['PARTIAL', 'PARTIAL']);
  assert.deepEqual(verdicts({ same: 18, tied: 1, skipped: 1 }), ['PARTIAL', 'NOT_MET']);
  assert.deepEqual(verdicts({ skipped: 20 }), ['NOT_COVERED', 'NOT_COVERED']);
});

test('a form reports R1 at the top and the strict rule under `strict`', () => {
  assert.deepEqual(summarizeForm(results({ same: 2, tied: 1, other: 1, skipped: 1 })), {
    captured: 5,
    compared: 4,
    rule: 'décisionnel (R1)',
    identical: 3,
    different: 1,
    identical_rate: 0.75,
    verdict: 'NOT_MET',
    different_values: [{ value: 'other', reason: 'total' }],
    not_compared_values: [{ value: 'unknown', reason: 'surch answered HTTP 429' }],
    capped_totals: 1,
    strict: {
      rule: 'informatif (stricte)',
      identical: 2,
      different: 2,
      identical_rate: 0.5,
      verdict: 'NOT_MET',
      different_values: [{ value: 'tied', reason: 'set' }, { value: 'other', reason: 'total' }],
    },
  });
});

test('the exit code is 0 only when every form is MET under R1', () => {
  const met = summarizeForm(results({ same: 19, tied: 1 }));
  assert.equal(exitCode({ F1: met, F2: met }), 0, 'both forms are NOT_MET under the strict rule');
  const others = {
    NOT_MET: summarizeForm(results({ other: 1 })),
    PARTIAL: summarizeForm(results({ same: 1, skipped: 1 })),
    NOT_COVERED: summarizeForm(results({ skipped: 1 })),
    null: summarizeForm(results({ same: 1 }), { tieCheck: false }),
  };
  for (const [verdict, form] of Object.entries(others)) {
    assert.equal(String(form.verdict), verdict);
    assert.equal(exitCode({ F1: met, F2: form }), 1, verdict);
  }
});

test('R1 NOT_MET, strict MET: the exit code is 1', () => {
  // Forced: no run gives this pair. Both rules judge the same values against the
  // same threshold, and R1 accepts every page that the strict rule accepts (see
  // the 125 pages below).
  const forced = summarizeForm([{ value: 'forced', r1_identical: false, strict_reason: null, es: { total: { relation: 'eq' } } }]);
  assert.deepEqual([forced.verdict, forced.strict.verdict], ['NOT_MET', 'MET']);
  assert.equal(exitCode({ F1: forced }), 1);
});

let folders = 0;
/** Writes a captures folder. Each form is a list of [value, total, ids, http]. */
function captures(forms, change = {}) {
  folders += 1;
  const folder = mkdtempSync(join(dir, `captures-${folders}-`));
  for (const [form, values] of Object.entries(forms)) {
    const list = values.map(([value, total, top_ids, http = 200]) => ({ value, total, top_ids, http, latency_ms: 1, took: 1 }));
    writeFileSync(join(folder, `${form}.json`), JSON.stringify({ image_digest: DIGEST, count: list.length, results: list, ...change[form] }));
  }
  return folder;
}

/** Runs the script on fake ES answers: a function of the request number and body. */
async function run(folder, forms, answer, { args = [], env = { PARITY_ES_URL: ES_URL } } = {}) {
  const out = join(folder, 'report.json');
  const calls = [];
  const pauses = [];
  const lines = [];
  const code = await main(['--captures', folder, '--forms', forms, '--out', out, ...args], {
    env,
    print: (line) => lines.push(line),
    sleepImpl: async (ms) => pauses.push(ms),
    fetchImpl: async (url, { method, body }) => {
      calls.push({ url, method, body: JSON.parse(body) });
      const { status = 200, payload } = answer(calls.length, JSON.parse(body));
      return new Response(JSON.stringify(payload), { status });
    },
  });
  return { code, calls, pauses, text: lines.join('\n'), report: () => JSON.parse(readFileSync(out, 'utf8')) };
}

const COUNT = { payload: es(29_357_141, []) };

test('without PARITY_ES_URL, prints the plan and sends nothing', async () => {
  const folder = captures({ F8: [['Ducret', 1, ['a']], ['Martin', null, [], 429]] });
  for (const options of [{ env: {} }, { env: { PARITY_ES_URL: '' } }, { args: ['--dry-run'] }]) {
    const { code, calls, text, report } = await run(folder, 'F8', () => assert.fail('sent'), options);
    assert.equal(code, 0);
    assert.equal(calls.length, 0);
    assert.match(text, /F8 last name: 2 captured, 1 to send/);
    assert.match(text, /Ducret -> \{"size":10,"query":\{"match":\{"NOM":"Ducret"\}\}\}/);
    assert.match(text, /not sent: Martin \(surch answered HTTP 429\)/);
    assert.match(text, /nothing was sent/);
    assert.throws(report, { code: 'ENOENT' });
  }
});

test('refuses to send without an explicit, plain PARITY_ES_URL', async () => {
  const refused = (env, message) => assert.rejects(main(['--send'], { env, print: () => {} }), (error) => error instanceof Refusal && message.test(error.message));
  await refused({}, /PARITY_ES_URL is not set/);
  await refused({ PARITY_ES_URL: '' }, /PARITY_ES_URL is not set/);
  for (const url of ['es:9200', 'ftp://es', 'http://es:9200/deces', 'http://es:9200/?a=1', 'http://user:secret@es:9200']) {
    assert.throws(() => parseEsUrl(url), (error) => error instanceof Refusal && !error.message.includes('secret'), url);
  }
  assert.equal(parseEsUrl('http://127.0.0.1:19200/'), 'http://127.0.0.1:19200');
});

test('sends one read-only search at a time, with a fixed pause, and writes the report', async () => {
  const folder = captures({
    F1: [['19220109', 50, ['x', 'y']], ['19220110', 2, ['a', 'b']]],
    F7: [['Martin/asc', 50, ['a', 'x']]],
  });
  const { code, calls, pauses, report } = await run(folder, 'F1,F7', (_, body) => {
    if (body.track_total_hits) return COUNT;
    const lookedUp = body.query.bool?.filter[0].ids.values;
    if (body.sort) return { payload: lookedUp ? es(1, [['x', null, 9]]) : es(50, [['a', null, 1], ['b', null, 2]]) };
    if (lookedUp) return { payload: es(2, lookedUp.map((id) => [id, 1])) };
    return { payload: body.query.range.DATE_NAISSANCE_NORM.gte === '19220109' ? es(50, [['a', 1], ['b', 1]]) : es(2, [['b', 1], ['a', 1]]) };
  });
  const range = { range: { DATE_NAISSANCE_NORM: { gte: '19220109', lte: '19220109' } } };
  const sort = [{ DATE_NAISSANCE_NORM: { order: 'asc' } }];
  assert.ok(calls.every(({ url, method }) => url === `${ES_URL}/deces/_search` && method === 'POST'));
  assert.deepEqual(calls.map(({ body }) => body).filter((_, index) => index !== 3), [
    { size: 0, track_total_hits: true },
    { size: 10, query: range, _source: false },
    { size: 2, _source: false, query: { bool: { must: [range], filter: [{ ids: { values: ['x', 'y'] } }] } } },
    { size: 10, query: { match: { NOM: 'Martin' } }, sort, _source: false },
    { size: 1, _source: false, query: { bool: { must: [{ match: { NOM: 'Martin' } }], filter: [{ ids: { values: ['x'] } }] } }, sort },
  ]);
  assert.deepEqual(pauses, Array(5).fill(1000), 'one pause before every request but the first');

  const { status, requests_sent, es: target, forms, evidence } = report();
  assert.deepEqual([code, status, requests_sent, target.same_doc_count], [1, 'complete', 6, true]);
  assert.deepEqual([forms.F1.identical, forms.F1.verdict, forms.F1.different_values], [2, 'MET', []]);
  assert.deepEqual([forms.F1.strict.identical, forms.F1.strict.verdict, forms.F1.strict.different_values], [1, 'NOT_MET', [{ value: '19220109', reason: 'set' }]]);
  assert.deepEqual([forms.F7.identical, forms.F7.verdict], [0, 'NOT_MET'], 'ES sorts x after b');
  assert.deepEqual([evidence.F1[0].r1_identical, evidence.F1[0].strict_reason], [true, 'set']);
  assert.deepEqual(evidence.F1[0].es.hits, [{ id: 'a', score: 1 }, { id: 'b', score: 1 }]);
});

test('R1 MET, strict NOT_MET: the form is MET and the exit code is 0', async () => {
  // The 50 matches of the first day are tied: ES shows a and b, surch x and y.
  const folder = captures({ F1: [['19220109', 50, ['x', 'y']], ['19220110', 2, ['a', 'b']]] });
  const answers = [COUNT, { payload: es(50, [['a', 1], ['b', 1]]) }, { payload: es(2, [['y', 1], ['x', 1]]) }, { payload: es(2, [['b', 1], ['a', 1]]) }];
  const { code, text, report } = await run(folder, 'F1', (n) => answers[n - 1]);
  const { rules, forms } = report();
  assert.equal(code, 0);
  assert.deepEqual([forms.F1.rule, forms.F1.verdict], ['décisionnel (R1)', 'MET']);
  assert.deepEqual([forms.F1.strict.rule, forms.F1.strict.verdict], ['informatif (stricte)', 'NOT_MET']);
  assert.deepEqual([rules.r1.label, rules.strict.label], [forms.F1.rule, forms.F1.strict.rule]);
  assert.match(text, /^form +captured +compared +décisionnel \(R1\) +identical +informatif \(stricte\) +identical$/m);
  assert.match(text, /^F1 +2 +2 +MET +2 +NOT_MET +1$/m);
});

test('a page identical under the strict rule is always identical under R1', async () => {
  // ES ranks five documents and shows a, b and c. Its next one, d, is tied with b
  // and c. Each of the 125 pages surch could show is judged by both definitions.
  const scores = { a: 9, b: 5, c: 5, d: 5, e: 1 };
  const ids = Object.keys(scores);
  const pages = ids.flatMap((first) => ids.flatMap((second) => ids.map((third) => [first, second, third])));
  const folder = captures({ F8: pages.map((page) => [page.join(), 5, page]) });
  const { report } = await run(folder, 'F8', (n, { query }) => {
    if (n === 1) return COUNT;
    const found = query.bool ? query.bool.filter[0].ids.values : ['a', 'b', 'c'];
    return { payload: es(query.bool ? found.length : 5, found.map((id) => [id, scores[id]])) };
  });
  const { forms, evidence } = report();
  for (const { value, r1_identical, strict_reason } of evidence.F8) {
    const page = value.split(',');
    const sameKeys = new Set(page).size === 3 && page.map((id) => scores[id]).join() === '9,5,5';
    assert.equal(r1_identical, sameKeys, value);
    assert.equal(strict_reason === null, sameKeys && !page.includes('d'), value);
  }
  assert.deepEqual([forms.F8.compared, forms.F8.identical, forms.F8.strict.identical], [125, 6, 2]);
});

test('--no-tie-check sends the captured queries only: no R1 verdict, exit code 1', async () => {
  // A tie cut by the page end, then a page identical under both rules.
  for (const [id, strictVerdict] of [['x', 'NOT_MET'], ['a', 'MET']]) {
    const folder = captures({ F1: [['19220109', 50, [id]]] });
    const { code, calls, text, report } = await run(folder, 'F1', (n) => (n === 1 ? COUNT : { payload: es(50, [['a', 1]]) }), { args: ['--no-tie-check'] });
    const { forms, evidence } = report();
    assert.equal(calls.length, 2);
    assert.deepEqual([code, forms.F1.verdict, forms.F1.strict.verdict], [1, null, strictVerdict], 'the strict verdict does not stand in for R1');
    assert.equal(evidence.F1[0].r1_identical, null);
    assert.match(text, /R1 is not computed/);
    assert.match(text, /^F1 +1 +1 +- +- +(NOT_)?MET +[01]$/m);
  }
});

test('exits 0 when every form is met, and warns when the indexes differ in size', async () => {
  const folder = captures({ F8: [['Ducret', 1, ['a']]] });
  const { code, text, report } = await run(folder, 'F8', (n) => ({ payload: n === 1 ? es(29_400_000, []) : es(1, [['a', 7]]) }));
  assert.equal(code, 0);
  assert.match(text, /WARNING: ES holds 29400000 documents/);
  assert.equal(report().es.same_doc_count, false);
});

test('stops at the first ES failure and keeps the report', async () => {
  const unhealthy = {
    'HTTP 503': { status: 503, payload: { error: { type: 'circuit_breaking_exception' } } },
    'HTTP 429': { status: 429, payload: {} },
    'partial answer': { payload: { ...es(1, [['a', 7]]), timed_out: true } },
    'partial answer ': { payload: { ...es(1, [['a', 7]]), _shards: { failed: 1 } } },
    'not an ES search result': { payload: es(1, [['a', null]]) },
  };
  for (const [message, failure] of Object.entries(unhealthy)) {
    const folder = captures({ F8: [['Ducret', 1, ['a']], ['Martin', 1, ['b']], ['Simon', 1, ['c']]] });
    const { code, calls, report } = await run(folder, 'F8', (n) => [COUNT, { payload: es(1, [['a', 7]]) }, failure][n - 1] ?? assert.fail('sent after a failure'));
    const { status, stop_reason, forms } = report();
    assert.deepEqual([code, calls.length, status], [1, 3, 'stopped'], message);
    assert.match(stop_reason, new RegExp(message.trim()));
    assert.deepEqual([forms.F8.compared, forms.F8.identical, forms.F8.verdict, forms.F8.not_compared_values.length], [1, 1, 'PARTIAL', 2]);
  }
});

test('a query rejected by ES only skips its value', async () => {
  const folder = captures({ F8: [['Ducret', 1, ['a']], ['Martin', 1, ['b']]] });
  const { calls, report } = await run(folder, 'F8', (n) => [COUNT, { status: 400, payload: { error: { type: 'parsing_exception' } } }, { payload: es(1, [['b', 7]]) }][n - 1]);
  assert.equal(calls.length, 3);
  assert.equal(report().status, 'complete');
  assert.deepEqual(report().forms.F8.not_compared_values, [{ value: 'Ducret', reason: 'ES answered HTTP 400 (parsing_exception)' }]);
});

test('checks captures and options before the first request', async () => {
  const one = [['Ducret', 1, ['a']]];
  const refused = (folder, forms, message, args) => assert.rejects(run(folder, forms, () => assert.fail('sent'), { args }), (error) => error instanceof Refusal && message.test(error.message));
  await refused(captures({ F8: one }), 'F8,F9', /cannot read .*F9\.json/);
  await refused(captures({ F8: one }, { F8: { count: 2 } }), 'F8', /announces 2 results and holds 1/);
  await refused(captures({ F8: one }, { F8: { form: 'F9' } }), 'F8', /holds form F9/);
  await refused(captures({ F8: [['Ducret', null, ['a']]] }), 'F8', /results\[0\] has no usable/);
  await refused(captures({ F8: one, F9: one }, { F9: { image_digest: 'sha256:other' } }), 'F8,F9', /several surch images/);
  await refused(captures({ F16: [['NOM.raw/size10', 10_000, []]] }), 'F16', /none of these values can be compared/);
  await refused(captures({ F8: one }), 'F19', /unknown form: F19/);
  await refused(captures({ F8: one }), 'F8', /at least 500/, ['--delay-ms', '499']);
  await refused(captures({ F8: one }), 'F8', /contradict/, ['--send', '--dry-run']);
  const existing = captures({ F8: one });
  writeFileSync(join(existing, 'report.json'), 'earlier report');
  await refused(existing, 'F8', /cannot create the report/);
  assert.equal(readFileSync(join(existing, 'report.json'), 'utf8'), 'earlier report');
});
