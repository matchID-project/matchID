#!/usr/bin/env node
// Replays the queries captured on surch in benchmark cycle 5 against the
// Elasticsearch index `deces` and compares both answers. Read-only: one
// `_search` at a time, with a fixed pause between two requests.
//
//   node scripts/parity-compare.mjs
//     Checks the captures and prints the sending plan. Sends nothing.
//   PARITY_ES_URL=http://127.0.0.1:19200 node scripts/parity-compare.mjs --send
//     Sends the plan and writes a JSON report.
//
// Two rules judge the same answers. Owner rule R1 decides: it gives the verdict
// of each form and the exit code. The strict rule is reported for information.
//
// Exit code: 0 if the plan is valid or every form is MET under R1, 1 for any
// other verdict (NOT_MET, PARTIAL, NOT_COVERED, none with --no-tie-check) or a
// stopped run, 2 if refused before the first request.

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = 'deces';
const THRESHOLD = 0.995;
const MIN_DELAY_MS = 500; // 2 requests per second at most
const TIMEOUT_MS = 15_000;
// `_count` of the captured surch index (cycle 5, 2026-12-24).
const SURCH_DOCS = 29_357_141;

// The labels name the rules in the console and in the report.
const RULES = {
  r1: {
    label: 'décisionnel (R1)',
    definition:
      'Same total and, at every rank, the surch id has in ES the rank key of the id ES returned there. Ids missing from the ES page are looked up with an `ids` filter. Owner rule R1 of 2026-12-05: a tie cut by the page edge may show other members.',
  },
  strict: {
    label: 'informatif (stricte)',
    definition:
      'Same total, same set of top ids, same order except between ids with the same rank key in ES (_score, or the sort values of a sorted query).',
  },
};

const range = (field, gte, lte) => ({ range: { [field]: { gte, lte } } });
const match = (field, text) => ({ match: { [field]: text } });
const multiMatch = (query, ...fields) => ({ multi_match: { query, fields } });
const every = (...must) => ({ bool: { must } });
const page = (query, options) => ({ size: 10, query, ...options });

// The captures do not store the query. `value` reads the captured label and
// `body` rebuilds what the capture script sent to surch (parity.py, sha256
// 37d18391...). Aggregations return no hits to compare: they are never sent.
export const FORMS = {
  F1: { label: 'birth date, exact day', value: /^(\d{8})$/, body: (day) => page(range('DATE_NAISSANCE_NORM', day, day)) },
  F2: { label: 'birth date, year', value: /^(\d{4})$/, body: (year) => page(range('DATE_NAISSANCE_NORM', `${year}0101`, `${year}1231`)) },
  F3: {
    label: 'birth date, decade',
    value: /^(\d{4})s$/,
    body: (year) => page(range('DATE_NAISSANCE_NORM', `${year}0101`, `${Number(year) + 9}1231`)),
  },
  F4: { label: 'death date, exact day', value: /^(\d{8})$/, body: (day) => page(range('DATE_DECES', day, day)) },
  F5: { label: 'death date, year', value: /^(\d{4})$/, body: (year) => page(range('DATE_DECES', `${year}0101`, `${year}1231`)) },
  F6: {
    label: 'date histogram',
    aggregation: true,
    value: /^([A-Z_]+)\/([a-z]+)(\/min1)?$/,
    body: (field, interval, min1) => ({
      size: 0,
      aggs: { h: { date_histogram: { field, calendar_interval: interval, ...(min1 && { min_doc_count: 1 }) } } },
    }),
  },
  F7: {
    label: 'last name, sorted by birth date',
    value: /^([^/]+)\/(asc|desc)$/,
    body: (name, order) => page(match('NOM', name), { sort: [{ DATE_NAISSANCE_NORM: { order } }] }),
  },
  F8: { label: 'last name', value: /^(.+)$/, body: (name) => page(match('NOM', name)) },
  F9: { label: 'first name', value: /^(.+)$/, body: (name) => page(match('PRENOM', name)) },
  F10: { label: 'first and last name', value: /^(.+)$/, body: (text) => page(multiMatch(text, 'NOM', 'PRENOM')) },
  F11: { label: 'free text, last name and birth date', value: /^(.+)$/, body: (text) => page(multiMatch(text, 'NOM', 'PRENOM', 'PRENOM_NOM')) },
  F12: {
    label: 'last name and exact birth date',
    value: /^([^+]+)\+(\d{8})$/,
    body: (name, day) => page(every(match('NOM', name), range('DATE_NAISSANCE_NORM', day, day))),
  },
  F13: {
    // A town stored as a list was captured as "['Town', 'New town']+Name". The
    // query then held an array, which surch rejects: it is not rebuilt.
    label: 'birth town and last name',
    value: /^(?!\[)([^+]+)\+([^+]+)$/,
    body: (town, name) => page(every(match('COMMUNE_NAISSANCE', town), match('NOM', name))),
  },
  F14: {
    label: 'birth department and last name',
    value: /^([^+]+)\+([^+]+)$/,
    body: (department, name) => page(every(match('DEPARTEMENT_NAISSANCE', department), match('NOM', name))),
  },
  F15: {
    label: 'sex and last name',
    value: /^([FM])\+([^+]+)$/,
    body: (sex, name) => page(every({ term: { SEXE: sex } }, match('NOM', name))),
  },
  F16: {
    label: 'terms aggregation',
    aggregation: true,
    value: /^([A-Z_]+\.raw)\/size(\d+)$/,
    body: (field, size) => ({ size: 0, aggs: { a: { terms: { field, size: Number(size) } } } }),
  },
  F17: {
    // Later slices need the `after` key, which the capture does not store.
    label: 'composite aggregation, first slice',
    aggregation: true,
    value: /^slice-0$/,
    body: () => ({
      size: 0,
      aggs: {
        c: { composite: { size: 10, sources: [{ nom: { terms: { field: 'NOM.raw' } } }, { prenom: { terms: { field: 'PRENOM.raw' } } }] } },
      },
    }),
  },
  F18: {
    // The capture only stores the offset. The name is fixed in the capture script.
    label: 'last name "Martin", page by page',
    value: /^from(\d+)$/,
    body: (from) => ({ from: Number(from), size: 10, query: match('NOM', 'Martin') }),
  },
};
const DEFAULT_FORMS = Object.keys(FORMS).filter((form) => !FORMS[form].aggregation);

const USAGE = `Usage: node scripts/parity-compare.mjs [options]

Without PARITY_ES_URL, checks the captures, prints the plan and sends nothing.

  --captures DIR   folder with F1.json to F18.json (default: tmp/parity/captures)
  --forms LIST     forms to compare (default: ${DEFAULT_FORMS.join(',')})
  --out FILE       report to create (default: tmp/parity/report-<time>.json)
  --delay-ms N     pause between two requests, at least ${MIN_DELAY_MS} (default: 1000)
  --send           refuse to start when PARITY_ES_URL is not set
  --dry-run        send nothing even when PARITY_ES_URL is set
  --no-tie-check   send the captured queries only, without the \`ids\` lookups that
                   R1 needs: no verdict, exit code 1
  --verbose        print every query of the plan
  --help`;

/** Refused before the first request. */
export class Refusal extends Error {}

/** An unusable ES answer. `stop` ends the run. */
class EsError extends Error {
  constructor(message, { stop = true } = {}) {
    super(message);
    this.stop = stop;
  }
}

/** The query behind a captured label, or null when the label is not recognized. */
export function buildBody(form, value) {
  const parts = typeof value === 'string' ? FORMS[form].value.exec(value) : null;
  return parts && FORMS[form].body(...parts.slice(1));
}

// What ES ranked a hit on: hits with equal keys are tied. Sorted queries have
// no `_score`, their sort values decide.
const rankKey = ({ sort, _score }) => JSON.stringify(sort ?? _score);

/**
 * Compares a captured page with the ES answer to the same query. `reason` is
 * null when they are identical under the strict rule. `lookup` is set when a tie
 * cut by the page edge may explain other ids: it lists them with the key that
 * ES must give them.
 */
export function comparePages(surch, es, from = 0) {
  const { total, hits } = es.hits;
  const ids = surch.top_ids;
  if (surch.total !== total.value) return { reason: 'total' };
  if (ids.length !== hits.length) return { reason: 'page_length' };
  if (new Set(ids).size !== ids.length) return { reason: 'duplicate_id' };

  const keys = hits.map(rankKey);
  const keyById = new Map(hits.map((hit, rank) => [hit._id, keys[rank]]));
  const misplaced = ids.some((id, rank) => keyById.has(id) && keyById.get(id) !== keys[rank]);
  const missing = ids.map((id, rank) => ({ id, key: keys[rank] })).filter(({ id }) => !keyById.has(id));
  if (missing.length === 0) return { reason: misplaced ? 'order' : null };

  const cutByStart = from > 0;
  const cutByEnd = total.relation === 'gte' || total.value > from + hits.length;
  const inCutTie = ({ key }) => (cutByStart && key === keys[0]) || (cutByEnd && key === keys.at(-1));
  return { reason: 'set', ...(!misplaced && missing.every(inCutTie) && { lookup: missing }) };
}

/** True when ES finds every looked-up id with the expected key. */
export function confirmTies(lookup, es) {
  const keyById = new Map(es.hits.hits.map((hit) => [hit._id, rankKey(hit)]));
  return lookup.every(({ id, key }) => keyById.get(id) === key);
}

function summarizeRule({ label }, compared, captured, isIdentical) {
  const different = compared.filter((result) => !isIdentical(result));
  const identical = compared.length - different.length;
  const rate = compared.length ? identical / compared.length : null;
  let verdict = compared.length < captured ? 'PARTIAL' : 'MET';
  if (rate === null) verdict = 'NOT_COVERED';
  else if (rate < THRESHOLD) verdict = 'NOT_MET';
  return {
    rule: label,
    identical,
    different: different.length,
    identical_rate: rate,
    verdict,
    different_values: different.map(({ value, strict_reason }) => ({ value, reason: strict_reason })),
  };
}

/**
 * Counts and verdict of one form under R1, then under the strict rule in
 * `strict`. PARTIAL: threshold met, but some values were not compared. Without
 * the tie check R1 is not computed and its verdict is null.
 */
export function summarizeForm(results, { tieCheck = true } = {}) {
  const compared = results.filter(({ skipped }) => !skipped);
  const summarize = (rule, isIdentical) => summarizeRule(rule, compared, results.length, isIdentical);
  return {
    captured: results.length,
    compared: compared.length,
    ...(tieCheck ? summarize(RULES.r1, ({ r1_identical }) => r1_identical) : { rule: RULES.r1.label, verdict: null }),
    not_compared_values: results.filter(({ skipped }) => skipped).map(({ value, skipped }) => ({ value, reason: skipped })),
    // Both engines stop counting at 10,000: these totals only match as "10,000 or more".
    capped_totals: compared.filter(({ es }) => es.total.relation === 'gte').length,
    strict: summarize(RULES.strict, ({ strict_reason }) => strict_reason === null),
  };
}

/** 0 when every form is MET under R1, else 1. The strict verdicts are not read. */
export const exitCode = (forms) => (Object.values(forms).every(({ verdict }) => verdict === 'MET') ? 0 : 1);

function captureProblem(form, capture) {
  if (capture?.form !== undefined && capture.form !== form) return `holds form ${capture.form}`;
  if (typeof capture?.image_digest !== 'string') return 'has no image_digest';
  if (!Array.isArray(capture.results) || capture.results.length === 0) return 'has no results';
  if (capture.count !== capture.results.length) return `announces ${capture.count} results and holds ${capture.results.length}`;
  const usable = (result) =>
    Number.isInteger(result?.http) &&
    (result.http !== 200 ||
      (Number.isSafeInteger(result.total) && Array.isArray(result.top_ids) && result.top_ids.every((id) => typeof id === 'string')));
  const bad = capture.results.findIndex((result) => !usable(result));
  return bad === -1 ? null : `results[${bad}] has no usable http, total or top_ids`;
}

function readCaptures(dir, forms) {
  const captures = forms.map((form) => {
    const file = join(dir, `${form}.json`);
    let capture;
    try {
      capture = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Refusal(`cannot read ${file}: ${error.message}`);
    }
    const problem = captureProblem(form, capture);
    if (problem) throw new Refusal(`${file} ${problem}`);
    return { form, capture };
  });
  const digests = [...new Set(captures.map(({ capture }) => capture.image_digest))];
  if (digests.length > 1) throw new Refusal(`the captures come from several surch images: ${digests.join(', ')}`);
  return { digest: digests[0], captures };
}

function planValue(form, { value, http, total, top_ids }) {
  if (http !== 200) return { value, skipped: `surch answered HTTP ${http}` };
  const body = buildBody(form, value);
  if (!body) return { value, skipped: 'label not recognized, query not rebuilt' };
  if (FORMS[form].aggregation) return { value, body, skipped: 'aggregation, no hits to compare' };
  return { value, body, surch: { total, top_ids } };
}

function printPlan({ digest, plan }, { captures, delayMs, tieCheck, verbose }, print) {
  print(`Captures: ${captures}\nsurch image: ${digest}\n`);
  for (const { form, values } of plan) {
    const toSend = values.filter(({ skipped }) => !skipped);
    print(`${form} ${FORMS[form].label}: ${values.length} captured, ${toSend.length} to send`);
    const rebuilt = values.filter(({ body }) => body);
    for (const { value, body } of verbose ? rebuilt : rebuilt.slice(0, 1)) print(`  ${value} -> ${JSON.stringify(body)}`);
    for (const { value, skipped } of values.filter((entry) => entry.skipped)) print(`  not sent: ${value} (${skipped})`);
  }
  const queries = plan.flatMap(({ values }) => values).filter(({ skipped }) => !skipped);
  if (queries.length === 0) throw new Refusal('none of these values can be compared');
  // A lookup is only useful when the page can cut a tie.
  const lookups = tieCheck ? queries.filter(({ body, surch }) => body.from > 0 || surch.total > surch.top_ids.length).length : 0;
  const minutes = (requests) => ((requests * delayMs) / 60_000).toFixed(1);
  print(`\nRequests: 1 document count, ${queries.length} captured queries, up to ${lookups} tie lookups.`);
  print(`Pauses: ${delayMs} ms each, ${minutes(queries.length)} to ${minutes(queries.length + lookups)} min in total, plus ES response times.`);
  if (!tieCheck) print('--no-tie-check: R1 is not computed. The run gives no verdict and ends with exit code 1.');
}

function createSearch(origin, { delayMs, fetchImpl, sleepImpl, signal }) {
  let sent = 0;
  const search = async (body) => {
    let status;
    let text;
    try {
      if (sent > 0) await sleepImpl(delayMs, undefined, { signal });
      sent += 1;
      const response = await fetchImpl(`${origin}/${INDEX}/_search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if (signal.aborted) throw new EsError('interrupted by the operator');
      throw new EsError(`no answer from ES (${error.cause?.code ?? error.name})`);
    }
    let answer = null;
    try {
      answer = JSON.parse(text);
    } catch {
      // Not JSON: refused below.
    }
    // Only a rejected query (400) concerns a single value.
    if (status !== 200) throw new EsError(`ES answered HTTP ${status} (${answer?.error?.type ?? 'no error type'})`, { stop: status !== 400 });
    if (answer?.timed_out !== false || answer._shards?.failed !== 0) throw new EsError('ES returned a partial answer');
    const { total, hits } = answer.hits ?? {};
    const ranked = (hit) => typeof hit?._id === 'string' && (typeof hit._score === 'number' || Array.isArray(hit.sort));
    if (!Number.isSafeInteger(total?.value) || !['eq', 'gte'].includes(total.relation) || !Array.isArray(hits) || !hits.every(ranked)) {
      throw new EsError('the answer is not an ES search result');
    }
    return answer;
  };
  return { search, sentCount: () => sent };
}

const evidence = (answer) => ({
  total: answer.hits.total,
  took: answer.took,
  hits: answer.hits.hits.map(({ _id, _score, sort }) => (sort ? { id: _id, sort } : { id: _id, score: _score })),
});

async function compareWithEs({ value, body, surch }, search, tieCheck) {
  // `_source: false` leaves ranking and total unchanged and brings back no personal data.
  const es = await search({ ...body, _source: false });
  const { reason, lookup } = comparePages(surch, es, body.from);
  // Pages identical under the strict rule are identical under R1 too.
  const result = { value, r1_identical: tieCheck ? reason === null : null, strict_reason: reason, body, surch, es: evidence(es) };
  if (!tieCheck || !lookup) return result;
  const found = await search({
    size: lookup.length,
    _source: false,
    query: { bool: { must: [body.query], filter: [{ ids: { values: lookup.map(({ id }) => id) } }] } },
    ...(body.sort && { sort: body.sort }),
  });
  return { ...result, r1_identical: confirmTies(lookup, found), lookup: evidence(found) };
}

const row = (...cells) => cells.map((cell, column) => String(cell).padEnd([6, 10, 10, 18, 11, 22, 0][column])).join('');

async function replay({ digest, plan }, options, { print, fetchImpl, sleepImpl, signal }) {
  const { origin, out, delayMs, tieCheck } = options;
  try {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, '', { flag: 'wx' });
  } catch (error) {
    throw new Refusal(`cannot create the report: ${error.message}`);
  }
  const { search, sentCount } = createSearch(origin, { delayMs, fetchImpl, sleepImpl, signal });
  const report = {
    schema: 'campaign-v1/parity-es',
    status: 'running',
    stop_reason: null,
    started_at: new Date().toISOString(),
    finished_at: null,
    rules: RULES,
    threshold: THRESHOLD,
    surch: { image_digest: digest, docs: SURCH_DOCS },
    es: { origin, index: INDEX, docs: null, same_doc_count: null },
    delay_ms: delayMs,
    requests_sent: 0,
    forms: {},
    evidence: {},
  };
  const save = () => {
    report.requests_sent = sentCount();
    writeFileSync(out, `${JSON.stringify(report, null, 1)}\n`);
  };

  print(`\nSending to ${origin}/${INDEX}/_search. Ctrl-C stops the run and keeps the report.`);
  try {
    const count = await search({ size: 0, track_total_hits: true });
    report.es.docs = count.hits.total.value;
    report.es.same_doc_count = report.es.docs === SURCH_DOCS;
    if (!report.es.same_doc_count) {
      print(`WARNING: ES holds ${report.es.docs} documents, the captured surch index ${SURCH_DOCS}. Totals may differ for this reason alone.`);
    }
  } catch (error) {
    if (!(error instanceof EsError)) throw error;
    report.stop_reason = error.message;
  }

  print(`\n${row('form', 'captured', 'compared', RULES.r1.label, 'identical', RULES.strict.label, 'identical')}`);
  for (const { form, values } of plan) {
    const results = [];
    for (const entry of values) {
      const skipped = entry.skipped ?? (report.stop_reason && 'not sent, the run had stopped');
      if (skipped) {
        results.push({ ...entry, skipped });
        continue;
      }
      try {
        results.push(await compareWithEs(entry, search, tieCheck));
      } catch (error) {
        if (!(error instanceof EsError)) throw error;
        if (error.stop) report.stop_reason = error.message;
        results.push({ ...entry, skipped: error.message });
      }
    }
    const summary = summarizeForm(results, { tieCheck });
    report.forms[form] = { label: FORMS[form].label, ...summary };
    report.evidence[form] = results;
    save();
    const { captured, compared, verdict, identical, strict } = summary;
    print(row(form, captured, compared, verdict ?? '-', identical ?? '-', strict.verdict, strict.identical));
  }

  report.status = report.stop_reason ? 'stopped' : 'complete';
  report.finished_at = new Date().toISOString();
  save();
  print(`\n${report.stop_reason ? `STOPPED: ${report.stop_reason}` : 'Complete'}, ${sentCount()} requests sent. Report: ${out}`);
  return exitCode(report.forms);
}

/** The ES origin. The value is never printed: it could hold credentials. */
export function parseEsUrl(text) {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new Refusal('PARITY_ES_URL must look like http://host:port, without credentials, path or parameters');
  }
  return url.origin;
}

function readOptions(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        captures: { type: 'string', default: join(ROOT, 'tmp/parity/captures') },
        forms: { type: 'string', default: DEFAULT_FORMS.join(',') },
        out: { type: 'string', default: join(ROOT, `tmp/parity/report-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}.json`) },
        'delay-ms': { type: 'string', default: '1000' },
        send: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'no-tie-check': { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw new Refusal(error.message);
  }
  if (values.send && values['dry-run']) throw new Refusal('--send and --dry-run contradict each other');
  if (values.send && !env.PARITY_ES_URL) {
    throw new Refusal('PARITY_ES_URL is not set, nothing was sent. Set it only once the owner has agreed to these reads.');
  }
  const forms = [...new Set(values.forms.split(','))];
  const unknown = forms.filter((form) => !Object.hasOwn(FORMS, form));
  if (unknown.length) throw new Refusal(`unknown form: ${unknown.join(', ')}`);
  const delayMs = Number(values['delay-ms']);
  if (!Number.isInteger(delayMs) || delayMs < MIN_DELAY_MS) throw new Refusal(`--delay-ms must be a whole number, at least ${MIN_DELAY_MS}`);
  return {
    captures: resolve(values.captures),
    forms,
    out: resolve(values.out),
    delayMs,
    tieCheck: !values['no-tie-check'],
    verbose: values.verbose,
    help: values.help,
    origin: values['dry-run'] || !env.PARITY_ES_URL ? null : parseEsUrl(env.PARITY_ES_URL),
  };
}

export async function main(argv, dependencies = {}) {
  const { env = process.env, print = console.log, fetchImpl = fetch, sleepImpl = sleep, signal = new AbortController().signal } = dependencies;
  const options = readOptions(argv, env);
  if (options.help) {
    print(USAGE);
    return 0;
  }
  const { digest, captures } = readCaptures(options.captures, options.forms);
  const plan = captures.map(({ form, capture }) => ({ form, values: capture.results.map((result) => planValue(form, result)) }));
  printPlan({ digest, plan }, options, print);
  if (!options.origin) {
    print(`\n${env.PARITY_ES_URL ? '--dry-run' : 'PARITY_ES_URL is not set'}: nothing was sent.`);
    return 0;
  }
  return replay({ digest, plan }, options, { print, fetchImpl, sleepImpl, signal });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop.abort());
  try {
    process.exitCode = await main(process.argv.slice(2), { signal: stop.signal });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`parity-compare: ${error.message}`);
    process.exitCode = 2;
  }
}
