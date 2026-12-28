// Run only inside the private rehearsal network. Stdout is the receipt.
// No server-provided string is logged, except a full engine error body
// conserved on the private phase failure line (see failScale).
import { readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { restoreBody } from './native-restore.mjs';
import { readback } from './serving.mjs';
import { selectPool } from './sample-pool.mjs';
import { probe, compareProbe, csvPhases, metrics, pathDelta } from './csv-probe.mjs';
import {
  chooseFilters,
  chooseScaleFilter,
  compareWide,
  runWideProbe,
  wideSearch,
  widePhases,
} from './wide-probe.mjs';
import { plan, seal, materialize } from './u100-plan.mjs';
import { api as requestShape } from './contracts.mjs';
import { csvCandidateNumber, issue, download } from './link-client.mjs';
import { observe, redisReader, joinQueues } from './attempts.mjs';
import { Worker, MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { lookup } from 'node:dns/promises';
import { cacheSnapshot, cacheEvidence, servingCacheSnapshot, servingCacheCheck, preserveEngineError, engineErrorDetail } from './timed-search.mjs';
import { createSinkServer } from '../smtp-sink.mjs';
import { check, digest, sha } from './reframe.mjs';
import { measurePhase, checkSearchLimit } from './phase-client.mjs';
import { driverFailure, httpErrorType, safeDriverReason } from './phase-diagnosis.mjs';
import {
  probeAliasMs, probeDeadlines, probeLookupMs, wideFilterMs, wideSearchMs,
  scaleBulkMs, scaleHttpMs, scaleIdScanMs, scaleWideFilterMs, scaleWideSearchMs,
} from './probe-deadlines.mjs';
import {
  scan,
  observe as observeF16,
  compare as compareF16,
} from './f16-projection.mjs';
const [mode, side, speed, leg] = process.argv.slice(2);
const optional = mode === 'wide' || mode === 'csv';
const reference = side === (process.env.PAIR_FIRST || 'es');
let engine = 'http://engine:9200';
let api = 'http://backend:8080/deces/api/v1';
const full = process.env.REHEARSAL_PROFILE === 'monthly';
const scale = process.env.REHEARSAL_PROFILE === 'scale';
const csvProbe = process.env.PAIR_CSV_PROBE === '1';
const countSignal = scale && mode === 'count' ? AbortSignal.timeout(scaleIdScanMs) : undefined;
const expected = scale ? Number(process.env.REHEARSAL_DOCS) : full ? 29357141 : 27005;
// Stop the driver even if the host timeout severs docker exec first.
if (optional || scale) {
  const deadline = new DOMException('probe deadline', 'TimeoutError');
  setTimeout(() => {
    if (scale) failScale(deadline, 124);
    if (optional) failProbe('deadline', 124);
  }, probeDeadlines(mode, scale).driver).unref();
}
const seed = plan(7, process.env.INPUT_ROOT);
const key = Buffer.from(process.env.BACKEND_TOKEN_KEY, 'hex');
function failure(e) {
  if (e.message === 'meter missing') return 'meter missing';
  if (/^HTTP \d+$/.test(e.message)) return e.message;
  if (scale && safeDriverReason(e.message)) return e.message;
  if (e.name === 'TimeoutError') return 'deadline';
  if (scale && e.cause?.name === 'TimeoutError') return 'deadline';
  if (scale && e.message === 'link deadline') return 'deadline';
  if (e.message === 'invalid evidence') return 'validation';
  const code = e.cause?.code || e.code;
  return [
    'ECONNRESET',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'ENOTFOUND',
    'EPIPE',
    'ENOENT',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'ETIMEDOUT',
  ].includes(code)
    ? code
    : 'other';
}
function failProbe(code, status, error) {
  const phase = (mode === 'wide' ? widePhases : csvPhases).includes(leg) ? leg : mode;
  writeSync(2, 'optional probe failed ' + phase + ' ' + code + '\n');
  const detail = engineErrorDetail(error);
  if (detail) writeSync(2, 'engine error ' + JSON.stringify(detail) + '\n');
  process.exit(status);
}
function failScale(error, status) {
  writeSync(2, driverFailure(error, failure(error)) + '\n');
  const detail = engineErrorDetail(error);
  if (detail) writeSync(2, 'engine error ' + JSON.stringify(detail) + '\n');
  process.exit(status);
}
const send = (url, init) =>
  fetch(url, {
    signal: AbortSignal.timeout(scale ? scaleHttpMs.engine : probeAliasMs),
    redirect: 'error',
    ...init,
    // Each independent API call and cursor close has its own socket.
    // No retries, including on a reset at an idle keepalive boundary.
    headers: { ...init?.headers, connection: 'close' },
  });
const endpointOf = (u) => {
  try { return new URL(u).pathname; } catch { return String(u).split('?')[0]; }
};
const json = async (url, body, method = body ? 'POST' : 'GET', signal) => {
  const res = await send(url, {
    method,
    ...(scale && url.includes('?wait_for_completion=true') && (mode === 'snapshot' || mode === 'restore') && {
      signal: AbortSignal.timeout(scaleHttpMs[mode]),
    }),
    ...(scale && url.startsWith(engine) && ['count', 'reopen', 'pool'].includes(mode) &&
      !url.includes('/_search') && {
      signal: countSignal
        ? AbortSignal.any([countSignal, AbortSignal.timeout(scaleHttpMs.indexedRead)])
        : AbortSignal.timeout(scaleHttpMs.indexedRead),
    }),
    ...(full &&
      url.startsWith(engine) &&
      ['indexed', 'snapshot', 'restore', 'count', 'reopen', 'pool'].includes(mode) && {
        signal: AbortSignal.timeout(
          url.includes('/_snapshot/') ? 900000 : 120000,
        ),
      }),
    ...(signal && { signal }),
    ...(body && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  // Classify known limits locally. The response can contain request values,
  // so its full text never enters the message; it is conserved only as the
  // phase failure detail, with the endpoint path (never query values).
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (scale && res.status === 429) {
      const direct = url.startsWith(engine + '/');
      const type = httpErrorType(text, direct ? 'engine' : 'backend');
      throw preserveEngineError(Error('HTTP 429 ' + (direct ? 'engine' : type === 'backend_job_limit' ? 'backend' : 'unknown') + ' ' + type), text, { phase, endpoint: endpointOf(url) });
    }
    if (scale) {
      try { checkSearchLimit(text); } catch (error) {
        throw preserveEngineError(error, text, { phase, endpoint: endpointOf(url) });
      }
    }
    throw preserveEngineError(Error('HTTP ' + res.status), text, { phase, endpoint: endpointOf(url) });
  }
  return res.json();
};
const save = (file, data) =>
  writeFileSync('/ram/' + file, JSON.stringify(data), { mode: 0o600 });
const read = (file) => JSON.parse(readFileSync('/ram/' + file));
let phase = 'connect';
async function ready(url) {
  for (let i = 0; i < (scale ? 25 : 80); i++) {
    try {
      return await json(url);
    } catch (error) {
      if (scale && /^HTTP 429\b/.test(error.message)) throw error;
      await sleep(750);
    }
  }
  throw Error('unready');
}
const count = async () => {
  const result = await json(engine + '/deces/_count');
  if (scale) check(!result._shards?.failed && !result.terminated_early, 'unstable or invalid indexed count');
  return result.count;
};
async function countIndexed() {
  phase = 'refresh';
  await json(engine + '/deces/_refresh', null, 'POST');
  phase = 'count';
  const docs = await count();
  check(scale && mode === 'count' ? Number.isSafeInteger(docs) && docs >= 0 : docs === expected,
    scale ? 'unstable or invalid indexed count' : undefined);
  await stable(docs);
  if (scale && mode === 'count') {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const { scanIndexIds } = await import('./scale-index-validation.mjs');
      const ids = readFileSync('/ram/expected-uids');
      const coverage = await scanIndexIds((path, body, signal) =>
        json(engine + path, body, 'POST', signal), ids, countSignal);
      check(await count() === docs, 'unstable or invalid indexed count');
      return { docs, ...coverage, scanElapsedMs: elapsed() };
    } catch (error) {
      if (/^HTTP 429\b/.test(error.message)) throw error;
      return { docs, scanFailure: failure(error), scanElapsedMs: elapsed() };
    }
  }
  return { docs };
}
async function stable(docs) {
  for (let i = 0; i < (full ? 6 : 1); i++) {
    await sleep(full ? 5000 : 2000);
    check((await count()) === docs, scale ? 'unstable or invalid indexed count' : undefined);
  }
}
async function pool() {
  phase = 'pool';
  if (scale && !reference) {
    check(readOptional('pool-count'), 'no shared query pool');
    return read('pool-count');
  }
  const hits = (
    await json(engine + '/deces/_search?request_cache=false', {
      size: 2000,
      sort: ['UID'],
      query: { match_all: {} },
    })
  ).hits.hits;
  const rows = selectPool(hits, seed.root);
  if (reference)
    writeFileSync('/ram/pool', seal(seed, rows, key), { mode: 0o600 });
  const receipt = { selected: rows.length, examined: hits.length };
  if (scale) save('pool-count', receipt);
  return receipt;
}
async function snapshot() {
  phase = 'register';
  await json(
    engine + '/_snapshot/bench',
    { type: 'fs', settings: { location: '/snap' } },
    'PUT',
  );
  phase = 'snapshot';
  const snap = await measurePhase('snapshot', () =>
    json(
      engine + '/_snapshot/bench/build?wait_for_completion=true',
      { indices: 'deces', include_global_state: false },
      'PUT',
    ),
  );
  check(snap.snapshot?.state === 'SUCCESS', scale ? 'incomplete snapshot' : undefined);
  return { snapshot: true };
}
async function restore() {
  phase = 'restore';
  const dst = 'deces-rehearsal';
  const body = restoreBody(dst);
  if (side === 'surch') delete body.index_settings;
  const r = await measurePhase('restore', () =>
    json(
      engine + '/_snapshot/bench/build/_restore?wait_for_completion=true',
      body,
    ),
  );
  check(!r.snapshot?.shards?.failed, scale ? 'incomplete restore' : undefined);
  phase = 'restored count';
  check((await json(engine + '/' + dst + '/_count')).count === expected);
  if (side === 'es')
    readback(
      await json(engine + '/' + dst + '/_settings?flat_settings=true'),
      dst,
    );
  phase = 'alias';
  await json(engine + '/deces', null, 'DELETE');
  await json(engine + '/_aliases', {
    actions: [{ add: { index: dst, alias: 'deces' } }],
  });
  check((await count()) === expected);
  await stable(expected);
  return { restore: true };
}
async function indexed() {
  const { docs } = await countIndexed();
  await pool();
  await snapshot();
  await restore();
  return {
    side,
    docs,
    threads: 30,
    chunk: 500,
    subchunks: Number(process.argv[4]),
    snapshot: true,
    restore: true,
  };
}
async function wire(index) {
  const { port1: port, port2 } = new MessageChannel();
  const worker = new Worker(
    new URL('./rehearsal-observer.mjs', import.meta.url),
    {
      workerData: { port: port2, index, engine, csvProbe, ...(scale && { csvBatches: 22, scale }) },
      transferList: [port2],
    },
  );
  const fail = () => {
    if (scale) failScale(Error('observer worker failed'), 1);
    console.error('observer failed');
    process.exit(1);
  };
  worker.on('error', fail).on('exit', fail);
  // A single outstanding request at each barrier, including the CSV join.
  const ask = async (op) => {
    const signal = AbortSignal.timeout(10000);
    const reply = once(port, 'message', { signal });
    if (op) port.postMessage(op);
    const [r] = await reply;
    check(!r.fault, scale ? 'observer rejected an engine response' : undefined);
    return r;
  };
  check((await ask()).ready);
  return {
    drain: async () => (await ask('drain')).rows,
    batches: async () => (await ask('batches')).rows,
    csv: async () => (await ask('csv')).batches,
    http429: async () => (await ask('http429')).diagnosis,
  };
}
async function interactive(data, origin) {
  const cursors = new Map(),
    results = [],
    latencies = [],
    lag = [],
    search = [],
    post = [];
  let closed = 0,
    active = 0,
    failed = false,
    matchedSearches = 0,
    requestError;
  const tasks = [];
  for (const row of seed.calls) {
    const due = origin + row.offset * (speed === '--fast' ? 0.12 : 1);
    if (due > performance.now()) await sleep(due - performance.now());
    if (failed) break;
    const start = performance.now();
    lag.push(start - due);
    check(++active <= 32);
    tasks.push(
      (async () => {
        const { route, form, chain, ordinal, open } = row;
        const body = { ...data.calls[ordinal] };
        if (form === 'scroll') {
          check(cursors.has(chain));
          body.scrollId = cursors.get(chain);
          delete body.chain;
          cursors.delete(chain);
        }
        let response, elapsed;
        if (route === 'version') {
          const v = await json(api + '/version');
          check(v.uniqRecordsCount === expected && !v.error);
          results[ordinal] = v.uniqRecordsCount;
        } else {
          if (route === 'GET') {
            if (body.sort) body.sort = JSON.stringify(body.sort);
            response = await json(api + '/search?' + new URLSearchParams(body));
          } else if (route === 'id')
            response = await json(api + '/id/' + encodeURIComponent(body.id));
          else
            response = await json(
              api + (route === 'agg' ? '/agg' : '/search'),
              body,
            );
          elapsed = performance.now() - start;
          const x = response.response;
          if (scale && response.error) {
            try { checkSearchLimit(JSON.stringify(response.error)); } catch (error) {
              throw preserveEngineError(error, JSON.stringify(response.error));
            }
          }
          if (response.error)
            throw preserveEngineError(Error(scale ? 'backend rejected search' : 'invalid evidence'), JSON.stringify(response.error));
          check(Number.isInteger(x?.total), scale ? 'backend rejected search' : undefined);
          if (route === 'agg') {
            check(Array.isArray(x.aggregations));
            const buckets = x.aggregations.map(({ key, doc_count }) => {
              check(
                key != null &&
                  Number.isSafeInteger(doc_count) &&
                  doc_count >= 0,
              );
              return [digest(key), doc_count];
            });
            results[ordinal] = {
              total: x.total,
              order: digest(buckets),
              set: digest(
                buckets
                  .slice()
                  .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x - y)),
              ),
              keys: digest(buckets.map((r) => r[0]).sort()),
              raw: digest(x.aggregations),
            };
          } else {
            check(Array.isArray(x.persons));
            if (route === 'id')
              check(x.persons.length === 1 && x.persons[0].id === body.id);
            const ids = x.persons.map((x) => x.id);
            results[ordinal] = {
              total: x.total,
              order: digest(ids),
              set: digest(ids.sort()),
            };
          }
          if (open || form === 'scroll') {
            check(typeof x.scrollId === 'string' && x.scrollId.length);
            if (open && chain !== undefined) cursors.set(chain, x.scrollId);
            else {
              const clear = await json(
                engine + '/_search/scroll',
                { scroll_id: [x.scrollId] },
                'DELETE',
              );
              check(clear.succeeded === true);
              closed++;
            }
          }
        }
        elapsed ??= performance.now() - start;
        latencies.push(elapsed);
        if (route === 'POST' || route === 'GET') {
          search.push(elapsed);
          if (scale && response.response.total > 0) matchedSearches++;
        }
        if (route === 'POST') post.push(elapsed);
      })()
        .catch((e) => {
          failed = true;
          preserveEngineError(e, undefined, { phase, ordinal: row.ordinal, route: row.route, form: row.form });
          if (scale) requestError ??= e;
          if (!scale) console.error(
            'request failed',
            row.route,
            row.form,
            row.ordinal,
            failure(e),
            Math.round(performance.now() - start),
            e.stack?.match(/live-rehearsal\.mjs:\d+:\d+/g)?.slice(0, 3),
          );
          return false;
        })
        .finally(() => active--),
    );
  }
  const outcomes = await Promise.all(tasks);
  if (requestError) throw requestError;
  check(!outcomes.includes(false));
  check(
    cursors.size === 0 &&
      closed === 151 &&
      latencies.length === 466 &&
      Math.max(...latencies) <= (scale ? 30000 : 10000),
  );
  check(
    search.length === 213 &&
      post.length === 165 &&
      performance.now() - origin <= (scale ? 135000 : 110000),
  );
  const p95 = (xs) =>
    Math.round(xs.sort((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1]);
  return {
    results,
    requests: latencies.length,
    cursorsClosed: closed,
    searchP95Ms: p95(search),
    postP95Ms: p95(post),
    maxLagMs: Math.round(Math.max(...lag)),
    ...(scale && { matchedSearches }),
  };
}
async function arm() {
  const Redis = createRequire('/ram/root/app/package.json')('ioredis');
  const controller = new AbortController();
  const readers = ['jobs', 'chunks'].map((queue) => {
    const client = new Redis({ host: 'redis', maxRetriesPerRequest: 1 });
    let ready;
    const started = new Promise((resolve) => {
      ready = resolve;
    });
    const done = observe(redisReader(client), queue, ready, controller.signal)
      .catch(() => {
        ready();
        return null;
      })
      .finally(() => client.disconnect());
    return { started, done };
  });
  await Promise.all(readers.map((r) => r.started));
  return async () => {
    controller.abort();
    return Promise.all(readers.map((r) => r.done));
  };
}
async function bulk(data, index, observer, stop) {
  const loopback = 'http://127.0.0.1:8080/deces/api/v1';
  const sendBulk = (url, init) => send(api + url.slice(loopback.length), init);
  const { result, wall, id } = await download({
    base: loopback,
    token: issue(key.toString('hex')),
    index,
    rows: data.csv,
    ...(scale && { timeoutMs: scaleBulkMs }),
    send: scale ? async (url, init) => {
      const response = await sendBulk(url, init);
      if (response.status === 429) {
        const text = await response.text().catch(() => '');
        const type = httpErrorType(text, 'backend');
        throw preserveEngineError(Error('HTTP 429 ' + (type === 'backend_job_limit' ? 'backend' : 'unknown') + ' ' + type), text, { phase, endpoint: endpointOf(url) });
      }
      return response;
    } : sendBulk,
    wire: async () =>
      (await observer.batches()).map((r, batch) => ({
        ...r,
        batch,
        index,
        failed: 0,
        attempt: 1,
      })),
  });
  const [jobs, chunks] = await stop();
  if (scale) check(jobs && chunks, 'bulk queue observation unavailable');
  const parent = sha(id);
  joinQueues(
    jobs,
    chunks,
    parent,
    Array.from({ length: 22 }, (_, i) => ({ chunk: parent + '-' + i })),
  );
  check(result[0]?.metadata?.header?.includes('ordinal'));
  const rows = Array.from({ length: 1100 }, () => []);
  const inputs = scale && csvProbe ? Array(rows.length) : null;
  for (const item of result.slice(1)) {
    const n = item.metadata.sourceLineNumber;
    check(
      Number.isInteger(n) &&
        n >= 1 &&
        n <= 1100 &&
        +item.metadata.source.ordinal === n,
    );
    if (item.id != null)
      check(
        typeof item.id === 'string' &&
          item.id.length &&
          Number.isFinite(item.score),
      );
    if (inputs && !rows[n - 1].length) inputs[n - 1] = item.metadata.source;
    rows[n - 1].push(item.id == null ? null : [item.id, item.score]);
  }
  check(
    rows.every(
      (r) =>
        r.length >= 1 && r.length <= csvCandidateNumber && (inputs || r.length === 1 || r.every(Boolean)),
    ),
  );
  const matched = rows.filter((r) => r.some(Boolean)).length;
  check(matched > 0 && matched < 1100);
  return {
    rows: rows.length,
    matched,
    wallMs: Math.round(wall),
    batches: chunks.length / 2,
    ...(inputs && { csvOutput: { inputs, rows, mapping: result[0].metadata.mapping } }),
    results: rows.map((row) => ({
      order: digest(row.map((x) => x?.[0])),
      scores: digest(row),
    })),
  };
}
// Repeat all six terms fields outside the timed legs. Persist only counts and
// the schema field. The temporary per-bucket identities stay on the driver.
async function termsPanel(observer) {
  const panel = {};
  for (let ordinal = 0; ordinal < 6; ordinal++) {
    const body = requestShape('F16', ordinal);
    const field = body.aggs[0];
    let response;
    try {
      response = await json(api + '/agg', body);
      if (response.error)
        throw preserveEngineError(Error('invalid evidence'), typeof response.error === 'string' ? response.error : JSON.stringify(response.error));
    } catch (error) {
      throw preserveEngineError(error, undefined, { phase, ordinal, field });
    }
    check(Array.isArray(response.response?.aggregations));
    const buckets = response.response.aggregations;
    const attempts = await observer.drain();
    check(attempts.filter((x) => x.op === '_search').length === 1);
    const keys = new Map();
    let ordered = true;
    for (const [i, b] of buckets.entries()) {
      const { key, doc_count: count } = b;
      const id = digest(key);
      check(
        key != null &&
          !keys.has(id) &&
          Number.isSafeInteger(count) &&
          count > 0,
      );
      keys.set(id, count);
      const prior = buckets[i - 1];
      if (
        i &&
        !(
          prior.doc_count > count ||
          (prior.doc_count === count && prior.key < key)
        )
      )
        ordered = false;
    }
    const rows = [...keys],
      file = 'terms-' + field;
    panel[field] = { buckets: rows.length, ordered };
    if (reference) save(file, rows);
    else {
      const prior = scale ? readOptional(file) : read(file);
      if (!prior) continue;
      const ref = new Map(prior);
      const missing = [...ref].filter(([k]) => !keys.has(k));
      const extra = rows.filter(([k]) => !ref.has(k));
      const changed = rows.filter(([k, v]) => ref.has(k) && ref.get(k) !== v);
      panel[field] = {
        ...panel[field],
        missing: missing.length,
        extra: extra.length,
        changed: changed.length,
        boundaryTie:
          !!missing.length &&
          missing.length === extra.length &&
          !changed.length &&
          [...missing, ...extra].every(
            ([, v]) => v === rows.at(-1)?.[1] && v === [...ref].at(-1)?.[1],
          ),
        sameOrder: digest([...ref]) === digest(rows),
      };
    }
  }
  return panel;
}
// This untimed diagnostic runs independently of U/B/M. It never repairs,
// canonicalizes or discounts a real business difference in the main pass.
async function diagnoseTerms(observer) {
  const request = requestShape('F16', 5);
  const viaApi = (await json(api + '/agg', request)).response.aggregations;
  const events = await observer.drain();
  check(events.filter((x) => x.op === '_search').length === 1);
  const raw = async (name, field, size) => {
    let result;
    try {
      result = await json(
        engine + '/' + name + '/_search?request_cache=false',
        {
          size: 0,
          aggs: { termsTest: { terms: { field, size } } },
        },
      );
    } catch (error) {
      throw preserveEngineError(error, undefined, { phase, index: name, field, size });
    }
    check(!result._shards?.failed && !result.timed_out);
    return result.aggregations.termsTest.buckets;
  };
  const direct = await raw('deces', 'COMMUNE_NAISSANCE.raw', 250);
  const project = (rows) => rows.map((x) => [x.key, x.doc_count]);
  check(digest(project(viaApi)) === digest(project(direct)));
  const variants = {
    exact: (k) => k,
    spaces: (k) => k.replace(/[^\p{L}\d]/gu, ' '),
    trim: (k) => k.trim(),
    collapse: (k) => k.replace(/\s+/gu, ' ').trim(),
    strip: (k) => k.replace(/[^\p{L}\d]/gu, ''),
    folded: (k) => k.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(),
    letters: (k) =>
      k
        .normalize('NFD')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, ''),
  };
  const report = { side, speed, directMatchesApi: true, keys: direct.length };
  for (const [name, fn] of Object.entries(variants)) {
    // Investigate equivalence without leaking a city name or its digest.
    const ids = direct.map((x) => digest([fn(x.key), x.doc_count])).sort();
    if (reference) save(name, ids);
    else {
      const remaining = read(name);
      for (const id of ids) {
        const pos = remaining.indexOf(id);
        if (pos >= 0) remaining.splice(pos, 1);
      }
      report[name] = remaining.length;
    }
  }
  const expanded = await raw('deces', 'COMMUNE_NAISSANCE.raw', 10000);
  const ids = (rows) => rows.map((x) => [digest(x.key), x.doc_count]);
  const wide = new Map(ids(expanded));
  const narrow = ids(direct);
  report.wideBuckets = wide.size;
  report.prefixStable = digest(narrow) === digest(ids(expanded.slice(0, 250)));
  report.narrowOutsideWide = narrow.filter(
    ([k, v]) => wide.get(k) !== v,
  ).length;
  if (reference) {
    save('wide', [...wide]);
    save('narrow', narrow);
  } else {
    const reference = new Map(read('wide'));
    report.wideMissing = [...reference.keys()].filter(
      (k) => !wide.has(k),
    ).length;
    report.wideExtra = [...wide.keys()].filter((k) => !reference.has(k)).length;
    report.wideDifferentCounts = [...wide].filter(
      ([k, v]) => reference.has(k) && reference.get(k) !== v,
    ).length;
    report.referenceTopOutsideWide = read('narrow').filter(
      ([k, v]) => wide.get(k) !== v,
    ).length;
    report.candidateTopOutsideReference = narrow.filter(
      ([k, v]) => reference.get(k) !== v,
    ).length;
  }
  // Hash every restored UID and its unmodified city field on the small
  // sample. A matching _count alone does not prove identical input records.
  check(!full);
  const { source } = await scan(engineRequest, expected);
  report.sourceRecords = source.size;
  check(source.size === expected);
  if (reference) save('source', [...source]);
  else {
    const reference = new Map(read('source'));
    report.sourceUidMissing = [...reference.keys()].filter(
      (k) => !source.has(k),
    ).length;
    report.sourceCityChanged = [...source].filter(
      ([k, v]) => reference.has(k) && reference.get(k) !== v,
    ).length;
  }
  // Known synthetic tokens isolate the monthly char_filter from the backend,
  // opposition processing, ranking and cutoff ties.
  const index = 'synthetic-normalizer';
  await json(
    engine + '/' + index,
    {
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        analysis: {
          normalizer: {
            norm: {
              type: 'custom',
              char_filter: ['alphanum'],
              filter: ['asciifolding', 'lowercase'],
            },
          },
          char_filter: {
            alphanum: {
              type: 'pattern_replace',
              pattern: '[^\\p{L}\\d]',
              replacement: ' ',
            },
          },
        },
      },
      mappings: {
        properties: {
          probe: {
            type: 'text',
            fields: {
              raw: { type: 'keyword', normalizer: 'norm', ignore_above: 256 },
            },
          },
        },
      },
    },
    'PUT',
  );
  const cases = {
    dash: 'QX-ZA',
    quote: "QY'ZB",
    period: 'QZ.ZC',
    accent: 'ÁQZD',
    double: 'QA--ZE',
    trailing: 'QBZF ',
    leading: ' QCZG',
    ligature: 'QŒZH',
    space: 'QD ZI',
    collision: 'qx za',
    repeated: 'QX-ZA',
    greek: 'ΩΛΞ',
    atLimit: 'T'.repeat(256),
    tooLong: 'Z'.repeat(257),
  };
  for (const [id, probe] of Object.entries(cases))
    await json(engine + '/' + index + '/_doc/' + id, { probe }, 'PUT');
  await json(engine + '/' + index + '/_refresh', null, 'POST');
  const expectedCounts = new Map();
  for (const v of Object.values(cases)) {
    if (v.length > 256) continue;
    const target = variants.folded(variants.spaces(v)).replace('œ', 'oe');
    expectedCounts.set(target, (expectedCounts.get(target) || 0) + 1);
  }
  const compare = async (name) => {
    const buckets = await raw(name, 'probe.raw', 32);
    const got = new Map(buckets.map((x) => [x.key, x.doc_count]));
    const failures = [];
    for (const [id, v] of Object.entries(cases)) {
      const target = variants.folded(variants.spaces(v)).replace('œ', 'oe');
      if (got.get(target) !== expectedCounts.get(target)) failures.push(id);
    }
    return {
      buckets: buckets.length,
      unexpected: buckets.filter((x) => !expectedCounts.has(x.key)).length,
      failures,
    };
  };
  report.controls = {
    docs: Object.keys(cases).length,
    expectedBuckets: expectedCounts.size,
    before: await compare(index),
  };
  const snap = await json(
    engine + '/_snapshot/bench/controls?wait_for_completion=true',
    { indices: index, include_global_state: false },
    'PUT',
  );
  check(snap.snapshot?.state === 'SUCCESS');
  const dst = index + '-restored';
  const restored = await json(
    engine + '/_snapshot/bench/controls/_restore?wait_for_completion=true',
    {
      indices: index,
      rename_pattern: index,
      rename_replacement: dst,
      include_global_state: false,
    },
  );
  check(!restored.snapshot?.shards?.failed);
  check(
    (await json(engine + '/' + dst + '/_count')).count ===
      Object.keys(cases).length,
  );
  report.controls.after = await compare(dst);
  return report;
}

const engineRequest = (path, body, method) => json(engine + path, body, method);

// Separate invocation after the measured driver and backend have exited.
async function project() {
  phase = 'F16 projection';
  check(!full);
  engine =
    'http://' + (await lookup('engine', { family: 4 })).address + ':9200';
  if (scale && !reference)
    check(readOptional('projection-ready'), 'cross-engine F16 baseline unavailable');
  const current = await observeF16(engineRequest, side, expected, scale);
  if (reference) {
    save('projection', current);
    if (scale) {
      save('projection-ready', true);
      return { records: expected, reference: true };
    }
    return;
  }
  const result = compareF16(read('projection'), current);
  if (scale) {
    // Free the reference before serving the diagnostic probes.
    unlinkSync('/ram/projection');
    unlinkSync('/ram/projection-ready');
  }
  return result;
}

function readOptional(file) {
  try {
    return read(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function probeEngine() {
  check(!full && speed === '--u100');
  const timer = new AbortController();
  try {
    const { address } = await Promise.race([
      lookup('engine', { family: 4 }),
      sleep(probeLookupMs, undefined, { signal: timer.signal }).then(() => {
        throw new DOMException('probe deadline', 'TimeoutError');
      }),
    ]);
    engine = 'http://' + address + ':9200';
  } finally {
    timer.abort();
  }
  if (scale && mode === 'wide') {
    const aliases = await json(engine + '/_alias/deces').catch((error) => {
      if (error.message !== 'HTTP 404') throw error;
      return null;
    });
    const index = aliases ? Object.keys(aliases).join() : 'deces';
    check(['deces-rehearsal', 'deces'].includes(index) && (await count()) === expected);
    return index;
  }
  const index = 'deces-rehearsal';
  check(Object.keys(await json(engine + '/_alias/deces')).join() === index);
  return index;
}

const probeSnapshot = (index) => scale
  ? servingCacheSnapshot(engine, index, side)
  : cacheSnapshot(engine, index, side);

async function probeCache(index, before) {
  const after = await probeSnapshot(index);
  if (scale) {
    const delta = (key) => {
      const a = before.counters[key], b = after.counters[key];
      return Number.isSafeInteger(a) && Number.isSafeInteger(b) && b >= a ? b - a : null;
    };
    return { cacheHits: { query: delta('query'), request: delta('request') },
      cacheCheck: servingCacheCheck(before, after, side) };
  }
  const cache = cacheEvidence(
    side,
    before,
    after,
  );
  return {
    cacheHits: { query: cache.query_cache_hit_delta, request: cache.request_cache_hit_delta },
  };
}

async function wide() {
  phase = 'wide probe';
  check(widePhases.includes(leg));
  const index = await probeEngine();
  const before = await probeSnapshot(index);
  const filterFile = scale
    ? leg === 'narrowCity' ? 'narrow-filter' : 'wide-filter'
    : 'wide-filters';
  let filters = leg === 'openCity' ? {} : readOptional(filterFile);
  if (!filters && reference && scale) {
    filters = { term: await chooseScaleFilter(
      wideSearch(engine, performance.now() + scaleWideFilterMs, fetch, 1024, scaleHttpMs.engine),
      expected, leg === 'narrowCity',
    ) };
    save(filterFile, filters);
  } else if (!filters && reference) {
    filters = await chooseFilters(
      wideSearch(engine, performance.now() + wideFilterMs, fetch, 1024),
    );
    save('wide-filters', filters);
  }
  check(filters, scale ? 'no shared wide probe filter' : undefined);
  // Each leg gets fresh time and its own range of raw-body cache keys.
  let deadline = performance.now() + (scale ? scaleWideSearchMs : wideSearchMs);
  const search = wideSearch(
    engine, () => deadline, fetch, 128 * widePhases.indexOf(leg), scale ? scaleHttpMs.engine : 10000,
  );
  let paths;
  const measure = async (name, work) => {
    const metricsStart = performance.now();
    const before = scale ? await metrics(engine, side) : null;
    deadline += performance.now() - metricsStart;
    const waitingSince = performance.now();
    const result = await measurePhase(name, () => {
      // The host's start acknowledgment has its own budget.
      deadline += performance.now() - waitingSince;
      return work();
    });
    if (scale) paths = pathDelta(before, await metrics(engine, side));
    return result;
  };
  const { legs, comparison } = await runWideProbe(search, filters, measure, [leg],
    expected, scale ? 65536 : undefined, scale);
  if (scale) {
    legs[leg].paths = paths;
    legs[leg].source = index === 'deces' ? 'original' : 'restored';
  }
  const receipt = { legs, ...await probeCache(index, before) };
  if (reference) save('wide-' + leg, comparison);
  else {
    const prior = readOptional('wide-' + leg);
    if (prior) {
      receipt.differences =
        side === 'es'
          ? compareWide(comparison, prior)
          : compareWide(prior, comparison);
    }
  }
  return receipt;
}

async function csv() {
  phase = 'CSV probe';
  check(csvPhases.includes(leg));
  const index = await probeEngine();
  const before = await probeSnapshot(index);
  const all = leg === 'csvAll' ? null : readOptional(side + '-csvAll');
  const scoringWire = scale ? Object.fromEntries(['B', 'M'].map((phase) =>
    [phase, readOptional(side + '-' + phase + '-wire')])) : null;
  const wire = scale
    ? Object.values(scoringWire).filter(Boolean).flat()
    : read(side + '-csv-wire');
  check(wire.length, 'no CSV capture');
  const { report, comparison } = await probe(engine, side, wire, leg, all, scale);
  if (scale && leg === 'csvAll') report.scoringLegs = Object.keys(scoringWire)
    .filter((phase) => scoringWire[phase] && digest(scoringWire[phase]) === comparison.batchHash);
  Object.assign(report, await probeCache(index, before));
  if (reference || leg === 'csvAll') save(side + '-' + leg, comparison);
  if (!reference) {
    const prior = readOptional((side === 'es' ? 'surch' : 'es') + '-' + leg);
    if (prior?.batchHash === comparison.batchHash) {
      if (scale) report.differenceFields = {};
      if (scale && leg === 'csvAll') report.scoreRows = [];
      report.differences = compareProbe(prior, comparison, report.differenceFields, report.scoreRows);
    } else if (scale) report.comparisonUnavailable = prior ? 'CSV requests differ' : 'CSV reference unavailable';
  }
  return report;
}

async function csvDecisions(leg, observer, output) {
  const { backendScorer, inspectCsvRows, compareCsvDecisions, csvReplayIssues, csvReplayLocation } =
    await import('./scale-csv-decision.mjs');
  let batches, checkName = 'CSV capture';
  try {
    batches = await observer.csv();
    check(batches?.length === 22);
    checkName = 'CSV request receipt';
    save(side + '-' + leg + '-wire', batches.map(({ request }) => request));
    checkName = 'archived scorer setup';
    let score, setupIssue;
    try {
      score = backendScorer();
    } catch (error) {
      setupIssue = csvReplayLocation(error);
      score = () => { throw error; };
    }
    checkName = 'CSV scoring replay';
    const rows = inspectCsvRows(batches, output, score);
    const diagnostics = { issues: csvReplayIssues(rows), ...(setupIssue && { setupIssue }) };
    checkName = 'CSV scoring receipt';
    const file = 'es-' + leg + '-csv-decisions';
    if (reference) {
      save(file, rows);
      return { status: 'reference', unreproduced: rows.rows.filter((row) => !row.reproduced).length, ...diagnostics };
    }
    const prior = readOptional(file);
    if (!prior) return { status: 'unavailable', reason: 'Elasticsearch CSV scoring evidence unavailable', ...diagnostics };
    checkName = 'CSV scoring comparison';
    return { status: 'compared', ...compareCsvDecisions(prior, rows), ...diagnostics };
  } catch (error) {
    return { status: 'unavailable', reason: checkName + ' at ' + csvReplayLocation(error),
      batches: batches?.length ?? 0, outputRows: output.rows.length };
  }
}

async function serve() {
  // Docker's network aliases are stable for this engine lifetime. Resolve
  // once outside all legs, again after each engine and backend replacement.
  phase = 'resolve';
  const address = async (name) => (await lookup(name, { family: 4 })).address;
  engine = 'http://' + (await address('engine')) + ':9200';
  api = 'http://' + (await address('backend')) + ':8080/deces/api/v1';
  phase = 'alias';
  const index = 'deces-rehearsal';
  check(Object.keys(await json(engine + '/_alias/deces')).join() === index);
  const observer = await wire(index);
  try {
    return await serveBackend(index, observer);
  } catch (error) {
    if (scale) {
      const diagnosis = await observer.http429().catch(() => null);
      const detail = engineErrorDetail(error);
      if (diagnosis?.engine) {
        const status = /^HTTP ([1-5]\d{2})\b/.exec(error.message)?.[1];
        throw preserveEngineError(Error('HTTP 429 engine ' + diagnosis.engine + (status ? ' via HTTP ' + status : '')), detail?.engineErrorText, detail?.searchIdentity);
      }
      if (diagnosis?.complete && /^HTTP 429 unknown /.test(error.message))
        throw preserveEngineError(Error(error.message.replace('unknown', 'backend')), detail?.engineErrorText, detail?.searchIdentity);
    }
    throw error;
  }
}

async function serveBackend(index, observer) {
  createSinkServer().listen();
  phase = 'backend';
  const v = await ready(api + '/version');
  check(v.uniqRecordsCount === expected && !v.error);
  await observer.drain();
  if (mode === 'terms') {
    phase = 'F16 API terms';
    return termsPanel(observer);
  }
  if (speed === '--terms') {
    phase = 'diagnostic';
    return measurePhase('diagnostic', () => diagnoseTerms(observer));
  }
  phase = 'pool';
  const sealedPool = scale && !readOptional('pool-count') ? null : readFileSync('/ram/pool');
  check(sealedPool, 'no shared query pool');
  const data = materialize(seed, sealedPool, key);
  // Functional sequence. Take one identical untimed request before U.
  phase = 'warmup';
  const warm = seed.calls.find((r) => r.route === 'POST' && !r.open);
  check(!(await json(api + '/search', data.calls[warm.ordinal])).error);
  check((await observer.drain()).filter((x) => x.interactive).length === 1);
  const report = { side, speed, plan: digest(seed), warmup: 1 };
  const before = scale
    ? await servingCacheSnapshot(engine, index, side)
    : await cacheSnapshot(engine, index, side);
  if (!scale) report.before = before;
  for (const leg of scale ? [process.argv[5]] : ['U', 'B', 'M']) {
    phase = leg;
    if (!scale) console.error(side, leg, 'start');
    const stop = leg === 'U' ? null : await arm();
    let origin;
    const streams = await measurePhase(leg, () => {
      origin = performance.now();
      return Promise.allSettled([
        leg !== 'B' && interactive(data, origin),
        leg !== 'U' && bulk(data, index, observer, stop),
      ]);
    });
    for (const s of streams) if (s.status === 'rejected') throw s.reason;
    const [u, b] = streams.map((s) => s.value);
    const attempts = await observer.drain();
    const ms = attempts.filter((x) => x.op === '_msearch');
    const searches = attempts.filter((x) => x.interactive);
    const identifiers = attempts.filter((x) => x.id).length;
    check(identifiers === (u ? 21 : 0));
    const overlap = searches.filter((x) =>
      ms.some((m) => m.start < x.end && x.start < m.end),
    ).length;
    if (!scale) console.error('wire', searches.length, ms.length, overlap);
    check(ms.length === (b ? 22 : 0) && searches.length === (u ? 213 : 0));
    const quarters = Array.from(
      { length: 4 },
      (_, i) =>
        ms.filter((m) => Math.floor((m.end - origin) / 25000) === i).length,
    );
    const metrics = {
      attempts: attempts.length,
      searches: searches.length,
      identifiers,
      overlap,
      batchesByQuarter: quarters,
    };
    if (leg === 'M') check(overlap > 0);
    if (scale) {
      const after = await servingCacheSnapshot(engine, index, side);
      report.cacheCheck = servingCacheCheck(before, after, side);
      check(report.cacheCheck.status !== 'failed', report.cacheCheck.reason);
    }
    for (const [kind, res] of Object.entries({ unitary: u, bulk: b })) {
      if (!res) continue;
      const { results, csvOutput, ...stats } = res;
      if (csvOutput) report.csvDecisions = await csvDecisions(leg, observer, csvOutput);
      const name = leg + '-' + kind;
      if (scale && report.cacheCheck.status !== 'verified') {
        metrics[kind] = stats;
        continue;
      }
      if (reference) save(name, results);
      else {
        const baseline = scale ? readOptional(name) : read(name);
        if (!baseline) {
          metrics[kind] = { ...stats, referenceAvailable: false };
          continue;
        }
        const discrepancies = {};
        for (const [i, v] of results.entries()) {
          const ref = baseline[i];
          if (digest(v) === digest(ref)) continue;
          const form = kind === 'bulk' ? 'csv' : seed.calls[i].form;
          const reason =
            typeof v !== 'object'
              ? 'value'
              : v.total !== ref.total
                ? 'total'
                : v.keys !== ref.keys
                  ? 'keys'
                  : v.set !== ref.set
                    ? v.keys
                      ? 'counts'
                      : 'members'
                    : v.order !== ref.order
                      ? 'order'
                      : v.scores !== ref.scores
                        ? 'scores'
                        : 'representation';
          const label =
            (form === 'F16' ? form + '-' + data.calls[i].aggs[0] : form) +
            '-' +
            reason;
          discrepancies[label] = (discrepancies[label] || 0) + 1;
        }
        stats.differences = discrepancies;
      }
      metrics[kind] = stats;
    }
    report[leg] = metrics;
    if (!scale) console.error('completed', leg, JSON.stringify(metrics));
  }
  if (scale) return report;
  report.after = await cacheSnapshot(engine, index, side);
  for (const key of ['request_cache_hits', 'query_cache_hits']) {
    if (side === 'es')
      check(report.before[key] === 0 && report.after[key] === 0);
    else {
      // An unregistered counter is unknown, never evidence of zero hits.
      for (const reading of [report.before[key], report.after[key]])
        if (reading !== null) check(reading === 0);
    }
  }
  phase = 'terms';
  report.terms = await termsPanel(observer);
  report.comparison = reference
    ? 'reference'
    : Object.values(report.terms).some((x) => !x.sameOrder || !x.ordered) ||
        Object.values(report).some((m) =>
          [m.unitary, m.bulk].some(
            (x) => x && Object.keys(x.differences).length,
          ),
        )
      ? 'differences'
      : 'sample-aligned';
  if (csvProbe) {
    try {
      save(side + '-csv-wire', await observer.csv());
    } catch {
      // The separate probe records missing input without affecting U/B/M.
      console.error('CSV probe input unavailable');
    }
  }
  return report;
}
try {
  const receipt = await {
    indexed, serve, terms: serve, project, wide, csv,
    count: countIndexed, reopen: countIndexed, pool, snapshot, restore,
  }[mode]();
  if (receipt)
    await new Promise((resolve) =>
      process.stdout.write(JSON.stringify(receipt) + '\n', resolve),
    );
  process.exit(0);
} catch (err) {
  if (scale) failScale(err, err.name === 'TimeoutError' ? 124 : 1);
  if (optional) failProbe(failure(err), err.name === 'TimeoutError' ? 124 : 1, err);
  console.error(
    'failed',
    phase,
    err.stack?.match(/live-rehearsal\.mjs:\d+:\d+/)?.[0],
    failure(err),
  );
  const detail = engineErrorDetail(err);
  if (detail) console.error('engine error ' + JSON.stringify(detail));
  process.exit(1);
}
