// Checks the copy of searches to surch against real engines, and measures what it costs users.
// Every person, search and name below is generated: no real data.
import { execFile, execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { findUnrecordedGaps } from './known-gaps.mjs';

const reportDir = process.argv[2];
const engines = { es: 'http://127.0.0.1:19200', surch: 'http://127.0.0.1:19201' };
const api = 'http://127.0.0.1:18080/deces/api/v1';
const people = 100_000;
const requestsPerSecond = 30;
const roundSeconds = 10;
// Each share is measured at four moments, in both orders, so that a drift of the runner affects them all.
const rounds = [0, 5, 25, 100, 100, 25, 5, 0, 0, 5, 25, 100, 100, 25, 5, 0];

// Gaps recorded in the backend README and known-gaps.mjs, by form, clause and amplitude.
// They stay counted as different. Any proven gap beyond them fails the job.

const problems = [];
const check = (condition, message) => { if (!condition) problems.push(message); };

// Same sequence at every run.
const random = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const syllables = ['ba', 'co', 'du', 'fe', 'gi', 'lo', 'ma', 'ne', 'pi', 'ro', 'su', 'ta', 'vi', 'zo', 'cha', 'bri'];
const names = (count, length, seed) => {
  const rand = random(seed);
  return [...new Set(Array.from({ length: count }, () => {
    const name = Array.from({ length }, () => pick(rand, syllables)).join('');
    return name[0].toUpperCase() + name.slice(1);
  }))];
};
const firstNames = names(300, 2, 1);
const lastNames = names(4000, 3, 2);
const cities = names(200, 4, 3);
const pad = (value, length = 2) => String(value).padStart(length, '0');
const date = (rand, from, to) =>
  `${from + Math.floor(rand() * (to - from))}${pad(1 + Math.floor(rand() * 12))}${pad(1 + Math.floor(rand() * 28))}`;
const slashDate = text => `${text.slice(6)}/${text.slice(4, 6)}/${text.slice(0, 4)}`;

const person = i => {
  const rand = random(1000 + i);
  const first = [pick(rand, firstNames), pick(rand, firstNames)];
  const last = pick(rand, lastNames);
  const birth = date(rand, 1900, 1990);
  const death = date(rand, 1991, 2024);
  const place = suffix => {
    const city = Math.floor(rand() * cities.length);
    const code = pad(1000 + city, 5);
    return {
      [`COMMUNE_${suffix}`]: cities[city], [`CODE_INSEE_${suffix}`]: code, [`CODE_POSTAL_${suffix}`]: code,
      [`DEPARTEMENT_${suffix}`]: code.slice(0, 2), [`PAYS_${suffix}`]: city % 20 ? 'France' : 'Exampleland',
      [`PAYS_${suffix}_CODEISO3`]: city % 20 ? 'FRA' : 'XXX', [`GEOPOINT_${suffix}`]: `POINT (${city / 40} ${43 + city / 40})`,
    };
  };
  return {
    UID: `synthetic${pad(i, 6)}`, SOURCE: `${death.slice(0, 4)}`, SOURCE_LINE: i, NUM_DECES: String(i),
    NOM: last, PRENOM: first[0], PRENOMS: first.join(' '), PRENOM_NOM: `${first[0]} ${last}`, PRENOMS_NOM: `${first.join(' ')} ${last}`,
    SEXE: rand() < 0.5 ? 'M' : 'F', DATE_NAISSANCE: birth, DATE_NAISSANCE_NORM: birth, DATE_DECES: death, DATE_DECES_NORM: death,
    AGE_DECES: Number(death.slice(0, 4)) - Number(birth.slice(0, 4)), ...place('NAISSANCE'), ...place('DECES'),
  };
};

const call = async (url, options = {}) => {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${new URL(url).pathname}: ${response.status} ${text.slice(0, 300)}`);
  return text;
};
const json = async (url, body, method = 'POST', headers = {}) => JSON.parse(await call(url, body === undefined ? { headers } : {
  method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
}));
const waitFor = async (label, attempt, seconds = 120) => {
  const end = performance.now() + seconds * 1000;
  for (;;) {
    try {
      const result = await attempt();
      if (result) return result;
    } catch (error) {
      if (performance.now() > end) throw new Error(`${label}: ${error.message}`);
    }
    if (performance.now() > end) throw new Error(`${label}: timed out`);
    await sleep(500);
  }
};

const token = (() => {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const content = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    user: 'ci@example.test', scopes: ['user', 'admin'], iat: now, exp: now + 3600,
  })}`;
  return `${content}.${createHmac('sha256', process.env.BACKEND_TOKEN_KEY).update(content).digest('base64url')}`;
})();
const auth = { authorization: `Bearer ${token}` };
const copyStats = async () => (await json(`${api}/search-split`, undefined, 'GET', auth)).copy;
const setCopy = percent => json(`${api}/search-split/copy`, { percent }, 'PUT', auth);
const idle = () => waitFor('copies still running', async () => {
  const { inFlight, queued } = await copyStats();
  return inFlight + queued === 0;
});

const load = async () => {
  const definition = JSON.parse(readFileSync(`${reportDir}/index.json`, 'utf8'));
  // The calibration index holds the same people, sent in other batches: its segments differ.
  const targets = [['es', 'deces', 5000], ['surch', 'deces', 5000], ['es', 'deces_calibration', 3700]];
  await Promise.all(targets.map(async ([name, index, batch]) => {
    const url = engines[name];
    await waitFor(`${name} did not start`, () => call(url));
    await json(`${url}/${index}`, definition, 'PUT');
    for (let start = 0; start < people; start += batch) {
      const lines = Array.from({ length: Math.min(batch, people - start) }, (_, i) => person(start + i))
        .flatMap(doc => [JSON.stringify({ index: { _index: index, _id: doc.UID } }), JSON.stringify(doc)]);
      const result = JSON.parse(await call(`${url}/_bulk`, {
        method: 'POST', headers: { 'content-type': 'application/x-ndjson' }, body: `${lines.join('\n')}\n`,
      }));
      if (result.errors) throw new Error(`${name}: ${JSON.stringify(result.items.find(item => item.index?.error)).slice(0, 400)}`);
    }
    await call(`${url}/${index}/_refresh`, { method: 'POST' });
    const { count } = await json(`${url}/${index}/_count`, undefined, 'GET');
    if (count !== people) throw new Error(`${name}: ${count} documents instead of ${people}`);
  }));
};

const search = params => call(`${api}/search`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(params),
});
const aggregate = params => call(`${api}/agg`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(params),
});

// Searches of every form, on people who exist.
const searches = {
  'full text': p => ({ q: `${p.PRENOM} ${p.NOM}` }),
  'full text with a date': p => ({ q: `${p.PRENOM} ${p.NOM} ${slashDate(p.DATE_NAISSANCE)}` }),
  'full text, page 3': p => ({ q: p.NOM, page: 3 }),
  'name': p => ({ firstName: p.PRENOM, lastName: p.NOM }),
  'exact name': p => ({ firstName: p.PRENOM, lastName: p.NOM, fuzzy: 'false' }),
  'name with a typing error': p => ({ firstName: p.PRENOM, lastName: `${p.NOM.slice(0, -1)}x` }),
  'name and birth date': p => ({ lastName: p.NOM, birthDate: slashDate(p.DATE_NAISSANCE) }),
  'name, date and place': p => ({ lastName: p.NOM, birthDate: slashDate(p.DATE_NAISSANCE), birthCity: p.COMMUNE_NAISSANCE }),
  'birth date': p => ({ birthDate: slashDate(p.DATE_NAISSANCE) }),
  'birth year': p => ({ lastName: p.NOM, birthDate: p.DATE_NAISSANCE.slice(0, 4) }),
  'birth date range': p => ({ lastName: p.NOM, birthDate: `01/01/${p.DATE_NAISSANCE.slice(0, 4)}-31/12/${p.DATE_NAISSANCE.slice(0, 4)}` }),
  'sex and place': p => ({ sex: p.SEXE, deathCity: p.COMMUNE_DECES }),
  'age': p => ({ lastName: p.NOM, deathAge: p.AGE_DECES }),
  'around a point': p => ({ lastName: p.NOM, birthGeoPoint: { latitude: 45, longitude: 2, distance: '80km' } }),
  'sort by name': p => ({ firstName: p.PRENOM, sort: [{ lastName: 'asc' }] }),
  'sort by birth date': p => ({ firstName: p.PRENOM, sort: [{ birthDate: 'asc' }] }),
  'sort by score then death date': p => ({ firstName: p.PRENOM, sort: [{ score: 'desc' }, { deathDate: 'desc' }] }),
};
const aggregations = [['sex'], ['deathAge'], ['lastName'], ['birthCity'], ['deathDate'], ['birthDate'], ['sex', 'deathDepartment'], ['birthDepartment', 'deathDate']];

// Searches made by checkForms, to replay those that differ.
const replayed = [];
// The default blocking of bulk matching, defaultBlock in processStream.ts.
const block = { scope: ['name', 'birthDate'], minimum_match: 1, should: true };

const checkForms = async () => {
  await setCopy(100);
  const rand = random(42);
  const someone = () => person(Math.floor(rand() * people));
  // One at a time, so that every search is compared and none is dropped.
  const compared = async send => {
    await send();
    await idle();
  };
  for (const [label, build] of Object.entries(searches)) {
    for (let i = 0; i < 25; i++) {
      const params = build(someone());
      replayed.push({ label, params });
      await compared(() => search(params));
    }
  }
  for (const aggs of aggregations) {
    await compared(() => aggregate({ firstName: someone().PRENOM, aggs }));
    await compared(() => aggregate({ lastName: someone().NOM, aggs }));
  }
  for (let i = 0; i < 10; i++) {
    const params = { firstName: someone().PRENOM, scroll: '1m', size: 20 };
    let scrollId;
    for (let page = 0; page < 4; page++) {
      await compared(async () => { scrollId = JSON.parse(await search({ ...params, scrollId })).response.scrollId; });
    }
  }
  for (let i = 0; i < 10; i++) await compared(() => call(`${api}/id/${someone().UID}`));
  await compared(() => call(`${api}/version`));
  await compared(() => call(`${api}/search`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/csv', ...auth },
    body: JSON.stringify({ firstName: someone().PRENOM, lastName: someone().NOM }),
  }));

  const form = new FormData();
  for (const [name, value] of Object.entries({ firstName: 'first', lastName: 'last', birthDate: 'birth', sep: ',', chunkSize: '50' })) form.append(name, value);
  const matched = Array.from({ length: 500 }, someone);
  const rows = matched.map(p => [p.PRENOM, p.NOM, slashDate(p.DATE_NAISSANCE)].join(','));
  replayed.push(...matched.map(p => ({
    label: 'bulk matching', batch: true,
    params: { firstName: p.PRENOM, lastName: p.NOM, birthDate: slashDate(p.DATE_NAISSANCE), block },
  })));
  form.append('fileName', new Blob([['first,last,birth', ...rows].join('\n')], { type: 'text/csv' }), 'people.csv');
  const { id } = JSON.parse(await call(`${api}/search/csv`, { method: 'POST', headers: auth, body: form }));
  const csv = await waitFor('bulk matching did not finish', async () => {
    const text = await call(`${api}/search/csv/${id}`, { headers: auth });
    return text.startsWith('{') ? undefined : text;
  });
  check(csv.trim().split('\n').length >= 500, 'the bulk matching result is incomplete');
  await idle();
  return copyStats();
};

const percentile = (values, part) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(part * sorted.length) - 1] * 100) / 100 : null;
};
const summary = values => ({ count: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), p99: percentile(values, 0.99) });

// Arrivals at a fixed rate: a slow response delays no other request, as with real users.
const round = async (seed, seconds) => {
  const rand = random(seed);
  const builders = Object.values(searches);
  const pending = [];
  const start = performance.now();
  for (let i = 0; i < seconds * requestsPerSecond; i++) {
    await sleep(Math.max(0, start + i * 1000 / requestsPerSecond - performance.now()));
    const p = person(Math.floor(rand() * people));
    const send = i % 25 === 24 ? () => aggregate({ lastName: p.NOM, aggs: pick(rand, aggregations) }) : () => search(builders[i % builders.length](p));
    const sentAt = performance.now();
    pending.push(send().then(() => performance.now() - sentAt, () => null));
  }
  return Promise.all(pending);
};

const measureUsers = async () => {
  await setCopy(100);
  await round(7, 10);
  await idle();
  const times = new Map();
  for (const [i, percent] of rounds.entries()) {
    await setCopy(percent);
    // The four shares of a series get the same searches. Each series has its own, so none is only warm for one share.
    times.set(percent, [...times.get(percent) ?? [], ...await round(100 + Math.floor(i / 4), roundSeconds)]);
    await idle();
  }
  return Object.fromEntries([...times].map(([percent, values]) => {
    check(!values.includes(null), `${values.filter(value => value === null).length} user requests failed with ${percent}% copied`);
    return [percent, summary(values.filter(value => value !== null))];
  }));
};

const measureOutage = async () => {
  const copies = stats => Object.values(stats.byForm).reduce((sum, form) => sum + form.copies, 0);
  await setCopy(100);
  execFileSync('docker', ['pause', 'search-copy-surch']);
  const users = await round(900, 6);
  const during = await copyStats();
  check(during.inFlight > 0 && during.queued > 0, 'no copy was running or queued while surch was frozen');
  const cutAt = performance.now();
  const cut = await setCopy(0);
  check(cut.percent === 0 && cut.queued === 0, 'the cut-off left copies in the queue');
  await idle();
  const cutMs = Math.round(performance.now() - cutAt);
  const sent = copies(await copyStats());
  users.push(...await round(901, 2));
  check(copies(await copyStats()) === sent, 'copies were sent after the cut-off');

  // Long enough for the first copies to time out.
  await setCopy(100);
  users.push(...await round(902, 14));
  const { breakerState } = await copyStats();
  check(breakerState === 'open', `the circuit of the copies is ${breakerState} after repeated timeouts`);
  await setCopy(0);
  execFileSync('docker', ['unpause', 'search-copy-surch']);
  await idle();
  check(!users.includes(null), 'user requests failed while surch was frozen');
  return { users: summary(users.filter(value => value !== null)), dropped: during.inFlight + during.queued, cutMs };
};

// Asynchronous: blocking this process for that long would leave it with connections the backend has closed.
const replay = () => new Promise((resolve, reject) => {
  const script = readFileSync(fileURLToPath(new URL('replay.cjs', import.meta.url)), 'utf8');
  const child = execFile('docker', ['exec', '-i', 'search-copy-backend', 'node', '-e', script], { maxBuffer: 64 * 1024 * 1024 },
    (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout.slice(stdout.lastIndexOf('\n') + 1))));
  child.stdin.end(JSON.stringify(replayed));
});

const table = (header, rows) => [header, header.map(() => '---'), ...rows].map(row => `| ${row.join(' | ')} |`).join('\n');

const main = async () => {
  await load();
  await waitFor('the backend did not start', () => call(`${api}/healthcheck`));
  const forms = await checkForms();
  const gaps = await replay();
  const users = await measureUsers();
  const server = (await copyStats()).userResponseMs;
  const outage = await measureOutage();
  writeFileSync(`${reportDir}/report.json`, JSON.stringify({ people, requestsPerSecond, rounds, forms, gaps, users, server, outage }, null, 2));

  const byForm = Object.entries(forms.byForm);
  const total = key => byForm.reduce((sum, [, form]) => sum + form[key], 0);
  for (const name of ['agg.terms', 'agg.date_histogram', 'agg.cardinality+composite', 'scroll_next_page', 'id_lookup', 'name_only.fuzzy.sorted_date', 'name_only.fuzzy.scroll']) {
    check(forms.byForm[name]?.compared > 0, `no comparison for ${name}`);
  }
  check(byForm.some(([name, form]) => name.startsWith('msearch.') && form.compared > 0), 'no comparison for batches');
  for (const [name, { notCompared }] of byForm) check(!Object.keys(notCompared).length, `${name} was not always compared: ${JSON.stringify(notCompared)}`);

  const delta = percent => `${(users[percent].p50 - users[0].p50).toFixed(2)} / ${(users[percent].p95 - users[0].p95).toFixed(2)}`;
  // Live gaps by form, and replayed gaps proven against surch by the ES/ES' calibration.
  for (const problem of findUnrecordedGaps(forms.byForm, gaps.gaps)) problems.push(problem);
  const report = [
    '## Copy of searches to surch',
    `${people} synthetic people; Elasticsearch, surch and the backend limited to 1 CPU each, on the same runner.`,
    `### User response time (${requestsPerSecond} requests per second)`,
    table(['Copied share', 'Requests', 'p50 ms', 'p95 ms', 'p99 ms', 'Change of p50 / p95, ms'], [
      ...Object.entries(users).map(([percent, { count, p50, p95, p99 }]) => [`${percent}%`, count, p50, p95, p99, percent === '0' ? '' : delta(percent)]),
      ['surch frozen', outage.users.count, outage.users.p50, outage.users.p95, outage.users.p99, ''],
    ]),
    `With surch frozen, the cut-off dropped ${outage.dropped} running and queued copies in ${outage.cutMs} ms, measured through the API.`,
    `### Comparison by form: ${total('identical')} identical, ${total('different')} different, ${total('inconclusive')} inconclusive`,
    table(['Form', 'Identical', 'Different', 'Inconclusive', 'Allowed', 'Gaps', 'surch errors', 'surch first / ES first', 'Gap median / p95 ms'],
      byForm.map(([name, form]) => [name, form.identical, form.different, form.inconclusive,
        Object.entries(form.allowed).filter(([, count]) => count).map(([kind, count]) => `${kind} ${count}`).join(', '),
        Object.entries(form.gaps).map(([gap, { count }]) => `${gap} ${count}`).join(', '),
        Object.entries(form.surchErrors).map(([error, count]) => `${error} ${count}`).join(', '),
        `${form.surchFirst} / ${form.esFirst}`, `${form.gapMs.median} / ${form.gapMs.p95}`])),
    ...byForm.flatMap(([name, form]) => Object.entries(form.gaps).map(([gap, { example }]) => `- ${name}, ${gap}: \`${JSON.stringify(example)}\``)),
    "### Replay, calibrated with a second Elasticsearch index (ES')",
    `${gaps.searches} searches replayed: ${gaps.identical} identical, ${gaps.inconclusive} inconclusive, ${gaps.gaps.length} different. Elasticsearch differed from its second index on ${gaps.unstable.length}, including ${gaps.gaps.filter(gap => gap.elasticsearchUnstable).length} of the gaps with surch.`,
    gaps.gaps.length ? table(['Search', 'Synthetic input', 'Gaps', 'Results with another score', 'Elasticsearch', 'surch', 'Largest gap, in f32 values'],
      gaps.gaps.map(({ label, params, gaps: kinds, results, scores }) => [label, `\`${JSON.stringify(params)}\``, kinds.join(', '),
        `${scores.length} / ${results}`, scores[0]?.es ?? '', scores[0]?.surch ?? '', Math.max(0, ...scores.map(({ steps }) => steps))])) : '',
    gaps.unstable.length ? table(["ES / ES' search", 'Synthetic input', 'Gaps', 'ES', "ES'", 'surch differs from ES', "surch identical to ES'"],
      gaps.unstable.map(({ label, params, gaps: kinds, es, other, surchDiffers, surchMatchesOther }) =>
        [label, `\`${JSON.stringify(params)}\``, kinds.join(', '), es, other, surchDiffers ? 'yes' : 'no', surchMatchesOther ? 'yes' : 'no'])) : '',
    ...gaps.gaps.map(({ params, isolated }) => [
      `- \`${JSON.stringify(params)}\`: ${isolated.different.length} of ${isolated.clauses} clauses differ on their own.`,
      ...isolated.different.map(({ query, gaps: kinds, es, surch }) =>
        `  - \`${JSON.stringify(query)}\`: ${kinds.join(', ')}. Elasticsearch ${es.join(', best score ')}; surch ${surch.join(', best score ')}.`),
    ].join('\n')),
    ...problems.map(problem => `- **Failed check**: ${problem}`),
  ].join('\n\n').replaceAll('|\n\n|', '|\n|');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (problems.length) process.exitCode = 1;
};

await main();
