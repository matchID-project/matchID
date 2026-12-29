#!/usr/bin/env node
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readBodies } from './g-cpu.mjs';
import { lireNdjson } from './realq.mjs';
import { cacheEvidence, cacheReady, cacheSnapshot, postSearch, searchResult, timedSearchUrl } from './timed-search.mjs';

const CONCURRENCIES = [1, 4, 8, 16];
const BATCH_SIZE = 50;
const ENVELOPES_IN_FLIGHT = 3;
// Up to two 3 s cache probes before the concurrent window and one after it.
const CACHE_PROBE_RESERVE_MS = 10_000;
export const NESTED_COUNT = 200;
export const FUZZY_COUNT = 4;
export const G_COUNT = 88;
export const PARITY_COUNT = G_COUNT + NESTED_COUNT + FUZZY_COUNT;
export const BATCH_SIZES = [50, 50, 50, 50, 50, 42];
export const MATCH_RULE = 'Count a valid input row once when its returned candidate page is nonempty. Application scoring and CSV acceptance are outside this metric.';

export function nestedMsm(value) {
  if (!value || typeof value !== 'object') return false;
  const bool = value.bool;
  if (Number(bool?.minimum_should_match) >= 2 && Array.isArray(bool.should) &&
      bool.should.some((clause) => clause?.bool?.should !== undefined)) return true;
  return Object.values(value).some(nestedMsm);
}

// This shape has no filters or exact clause in its required path. ES hit
// counts from the source run, supplied privately, establish low selectivity.
export function fuzzyOnly(body) {
  function required(query) {
    if (query?.function_score) return required(query.function_score.query);
    const bool = query?.bool;
    if (bool) {
      if (bool.filter || bool.must_not || (Number(bool.minimum_should_match) > 0 && bool.must)) return false;
      const clauses = bool.must ?? bool.should;
      return Array.isArray(clauses) ? clauses.length > 0 && clauses.every(required) : required(clauses);
    }
    const match = Object.values(query?.match ?? {});
    return Boolean(query?.fuzzy) || (match.length > 0 && match.every((field) => field?.fuzziness != null));
  }
  return required(body.query);
}

function privateFile(file) {
  const stat = statSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error();
}

function validFuzzy({ body, es_total }) {
  return body && fuzzyOnly(body) && Number.isSafeInteger(es_total) && es_total >= 100_000;
}

function validateExtra(rows) {
  const nested = rows.slice(0, NESTED_COUNT);
  const fuzzy = rows.slice(NESTED_COUNT);
  if (nested.length !== NESTED_COUNT || fuzzy.length !== FUZZY_COUNT ||
      nested.some((row) => row?.kind !== 'nested-msm' || !nestedMsm(row.body?.query)) ||
      fuzzy.some((row) => row?.kind !== 'low-selectivity-fuzzy' || !validFuzzy(row))) throw new Error();
  const bodies = rows.map(({ body }) => ({ body: JSON.stringify(body) }));
  if (new Set(bodies.map(({ body }) => body)).size !== bodies.length) throw new Error();
  return bodies;
}

async function select([parityFile, fuzzyFile, output]) {
  privateFile(parityFile);
  privateFile(fuzzyFile);
  const raw = readFileSync(parityFile, 'utf8').trim();
  const corpus = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').map((line) => JSON.parse(line));
  const nested = corpus.map((row) => row?.body ?? row).filter((body) => nestedMsm(body?.query));
  const { objets: fuzzy, illisibles } = await lireNdjson(fuzzyFile);
  const extra = nested.map((body) => ({ kind: 'nested-msm', body })).concat(fuzzy);
  if (illisibles) throw new Error();
  validateExtra(extra);
  writeFileSync(output, extra.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
}

export async function gSample(file) {
  privateFile(file);
  const g = await readBodies(file);
  const median = g.filter(({ kind }) => kind === 'median');
  if (g.length !== G_COUNT || median.length !== 62) throw new Error();
  return { g, median };
}

export async function inputs(file, extra) {
  const { g, median } = await gSample(file);
  privateFile(extra);
  const { objets, illisibles } = await lireNdjson(extra);
  if (illisibles) throw new Error();
  return { all: [...g, ...validateExtra(objets)], median };
}

function cpuUsage(dir) {
  try {
    return Number(readFileSync(join(dir, 'cpu.stat'), 'utf8').match(/^usage_usec (\d+)$/m)?.[1]);
  } catch {
    return NaN;
  }
}

function cpuDelta(before, after) {
  return Number.isFinite(before) && Number.isFinite(after) && after >= before ? after - before : null;
}

// Monotonic stamps (CLOCK_MONOTONIC via hrtime) per envelope window. Values
// are comparable only within this process: c1 lines, then the c3 window.
const nowNs = () => Number(process.hrtime.bigint());

// Idle adjustment mirrors g-cpu.mjs: raw delta minus background rate times
// wall, negative estimates retained. Null rate or delta stays null.
function cpuAdjusted(deltaUs, rateUsPerMs, wallMs) {
  return deltaUs !== null && rateUsPerMs !== null ? Math.round(deltaUs - rateUsPerMs * wallMs) : null;
}

function idleMs() {
  const value = Number(process.env.H_LEGS_IDLE_MS);
  return Number.isFinite(value) && value >= 0 ? value : 1000;
}

async function sampleIdleRate(dir) {
  const before = cpuUsage(dir);
  if (!Number.isFinite(before)) return null;
  const start = performance.now();
  await sleep(idleMs());
  const elapsed = performance.now() - start;
  const after = cpuUsage(dir);
  return Number.isFinite(after) && after >= before && elapsed > 0 ? (after - before) / elapsed : null;
}

// Socket-level parallelism inside the engine for one envelope window. Surch
// reads max_concurrent_searches from the _msearch query string (msearch.rs);
// the value used is journalled in every emitted window/line.
function withConcurrency(url, value) {
  return `${url}${url.includes('?') ? '&' : '?'}max_concurrent_searches=${value}`;
}

export async function request(url, body, timeout, ndjson = false) {
  const signal = AbortSignal.timeout(timeout);
  try {
    const { status, text } = await postSearch(url, body, signal, ndjson);
    if (status !== 200) return { error: 'http', status };
    let response;
    try { response = JSON.parse(text); } catch { return { error: 'invalid_response', status }; }
    if (response?.timed_out === true) return { error: 'timeout' };
    return { response };
  } catch {
    return { error: signal.aborted ? 'timeout' : 'transport' };
  }
}

async function parity(rows, ctx, deadline) {
  const signatures = Array(rows.length).fill(null);
  let unsafeToContinue = false;
  for (const [i, { body }] of rows.entries()) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    const { response, error } = await request(ctx.search, body, Math.min(remaining, ctx.timeout));
    if (error === 'timeout' || error === 'transport') {
      unsafeToContinue = true;
      break;
    }
    const hits = searchResult(response);
    if (hits) {
      const shape = [hits.total.value, hits.total.relation, hits.hits.map((hit) => hit._id)];
      signatures[i] = createHmac('sha256', ctx.key).update(JSON.stringify(shape)).digest('hex');
    }
  }
  return { signatures, unsafeToContinue };
}

function writeSignatures(ctx, signatures) {
  writeFileSync(join(ctx.privateDir, `parity-${ctx.engine}.json`), JSON.stringify(signatures), { mode: 0o600 });
}

function batchBody(rows) {
  // ES also accepts request_cache in each msearch header. Surch's msearch
  // executes items directly through its search executor.
  return rows.map(({ body }) => `{"request_cache":false}\n${body}\n`).join('');
}

function batchOutcome(part, response, error) {
  const items = response?.responses;
  const requestError = error ?? (Array.isArray(items) && items.length === part.length ? null : 'invalid_response');
  let matched = 0;
  let zero = 0;
  let itemErrors = 0;
  let itemTimeouts = 0;
  if (requestError === null) {
    for (const item of items) {
      const hits = searchResult(item);
      if (item?.status != null && item.status !== 200 || !hits) {
        itemErrors++;
        itemTimeouts += Number(item?.timed_out === true);
      } else if (hits.hits.length) matched++;
      else zero++;
    }
  }
  const unsafeToContinue = ['timeout', 'transport'].includes(requestError) || itemTimeouts > 0;
  return { requestError, matched, zero, itemErrors, itemTimeouts, unsafeToContinue };
}

async function batches(rows, ctx, deadline) {
  const parts = [];
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    parts.push({ start, part: rows.slice(start, start + BATCH_SIZE) });
  }
  const envelopes = { offered: parts.length, answered: 0, unsent: 0,
    errors: { http: 0, timeout: 0, invalid_response: 0, transport: 0 } };
  const counts = { offered: rows.length, matched: 0, zero_match: 0, item_errors: 0, item_timeouts: 0,
    in_failed_envelopes: 0, unsent: 0 };
  const url = withConcurrency(ctx.multi, 1);
  let completed = 0;
  let dispatchedRows = 0;
  let failed = false;
  let unsafeToContinue = false;
  let inFlight = 0;
  let clientPeak = 0;
  let cpuTotal = 0;
  let cpuComplete = true;
  const tOpen = nowNs();
  const windowStart = performance.now();
  for (const { start, part } of parts) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    const body = batchBody(part);
    const cpu = cpuUsage(ctx.cgroup);
    const sent = performance.now();
    const tDispatch = nowNs();
    inFlight++;
    clientPeak = Math.max(clientPeak, inFlight);
    const { response, error, status } = await request(url, body, Math.min(remaining, ctx.timeout), true);
    inFlight--;
    const tDone = nowNs();
    const wall = performance.now() - sent;
    const cpuUs = cpuAdjusted(cpuDelta(cpu, cpuUsage(ctx.cgroup)), ctx.idleRate ?? null, wall);
    const { requestError, matched, zero, itemErrors, itemTimeouts, unsafeToContinue: unsafe } = batchOutcome(part, response, error);
    failed ||= Boolean(requestError || itemErrors || cpuUs === null);
    completed++;
    dispatchedRows += part.length;
    if (cpuUs === null) cpuComplete = false;
    else cpuTotal += cpuUs;
    if (requestError) {
      envelopes.errors[requestError]++;
      counts.in_failed_envelopes += part.length;
    } else envelopes.answered++;
    counts.matched += matched;
    counts.zero_match += zero;
    counts.item_errors += itemErrors;
    counts.item_timeouts += itemTimeouts;
    appendFileSync(join(ctx.out, `${ctx.prefix}-msearch.jsonl`), `${JSON.stringify({
      engine: ctx.engine, envelope: 'P1', batch: completed - 1, start_index: start,
      queries: part.length, wall_ms: wall, cpu_us: cpuUs, matched_rows: matched, zero_match_rows: zero,
      item_errors: itemErrors, item_timeouts: itemTimeouts, request_error: requestError,
      request_status: status ?? (response ? 200 : null), match_rule: MATCH_RULE,
      t_open_ns: tDispatch, t_close_ns: tDone, max_concurrent_searches: 1,
      client_peak_in_flight: clientPeak, server_peak_in_flight: null,
    })}\n`);
    if (unsafe) {
      unsafeToContinue = true;
      break;
    }
  }
  envelopes.unsent = parts.length - completed;
  counts.unsent = rows.length - dispatchedRows;
  const window = { window_id: 'msearch', envelopes_in_flight: 1, client_peak_in_flight: clientPeak,
    server_peak_in_flight: null, max_concurrent_searches: 1, t_open_ns: tOpen, t_close_ns: nowNs(),
    wall_ms: performance.now() - windowStart, cpu_us: cpuComplete && completed > 0 ? cpuTotal : null,
    idle_cpu_us_per_ms: ctx.idleRate ?? null, envelopes, rows: counts };
  return { completed, failed, unsafeToContinue, window };
}

// Backend chunks overlap here, so CPU is sampled once around the whole window:
// per-envelope deltas would charge the shared work to every open envelope.
// The window delta is idle-adjusted; server peak has no recorder on the
// direct-engine path (test doubles observe it), so it is journalled null.
async function concurrentBatches(rows, ctx, deadline) {
  const parts = [];
  for (let start = 0; start < rows.length; start += BATCH_SIZE) parts.push(rows.slice(start, start + BATCH_SIZE));
  const envelopes = { offered: parts.length, answered: 0, unsent: 0,
    errors: { http: 0, timeout: 0, invalid_response: 0, transport: 0 } };
  const counts = { offered: rows.length, matched: 0, zero_match: 0, item_errors: 0, item_timeouts: 0,
    in_failed_envelopes: 0, unsent: 0 };
  const url = withConcurrency(ctx.multi, ENVELOPES_IN_FLIGHT);
  let next = 0;
  let inFlight = 0;
  let clientPeak = 0;
  let unsafeToContinue = false;

  async function client() {
    while (!unsafeToContinue && next < parts.length) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) break;
      const part = parts[next++];
      inFlight++;
      clientPeak = Math.max(clientPeak, inFlight);
      let response;
      let error;
      try {
        ({ response, error } = await request(url, batchBody(part), Math.min(remaining, ctx.timeout), true));
      } finally {
        inFlight--;
      }
      const outcome = batchOutcome(part, response, error);
      unsafeToContinue ||= outcome.unsafeToContinue;
      if (outcome.requestError) {
        envelopes.errors[outcome.requestError]++;
        counts.in_failed_envelopes += part.length;
      } else envelopes.answered++;
      counts.matched += outcome.matched;
      counts.zero_match += outcome.zero;
      counts.item_errors += outcome.itemErrors;
      counts.item_timeouts += outcome.itemTimeouts;
    }
  }

  const cpu = cpuUsage(ctx.cgroup);
  const tOpen = nowNs();
  const sent = performance.now();
  await Promise.all(Array.from({ length: ENVELOPES_IN_FLIGHT }, client));
  const wall = performance.now() - sent;
  const cpuUs = cpuAdjusted(cpuDelta(cpu, cpuUsage(ctx.cgroup)), ctx.idleRate ?? null, wall);
  envelopes.unsent = parts.length - next;
  counts.unsent = parts.slice(next).reduce((sum, part) => sum + part.length, 0);
  // A window that only returns empty pages is not evidence of matching work.
  const complete = envelopes.answered === envelopes.offered && counts.matched > 0 &&
    counts.matched + counts.zero_match === counts.offered && cpuUs !== null;
  return { status: complete ? 'complete' : 'partial',
    window: { window_id: 'msearch_concurrent', envelopes_in_flight: ENVELOPES_IN_FLIGHT,
      client_peak_in_flight: clientPeak, server_peak_in_flight: null,
      max_concurrent_searches: ENVELOPES_IN_FLIGHT, t_open_ns: tOpen, t_close_ns: nowNs(),
      wall_ms: wall, cpu_us: cpuUs, idle_cpu_us_per_ms: ctx.idleRate ?? null, envelopes, rows: counts } };
}

const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;

export async function throughput(connection, rows, concurrency, duration, timeout, cgroup, idleRate = null) {
  const latencies = [];
  const errors = { http: 0, timeout: 0, invalid_response: 0, transport: 0 };
  const drainErrors = { ...errors };
  let unsafeToContinue = false;
  let next = 0;
  const cpu = cpuUsage(cgroup);
  const tOpen = nowNs();
  const start = performance.now();
  const end = start + duration;
  const timer = sleep(duration).then(() => ({
    cpu: cpuUsage(cgroup), wall: performance.now() - start,
  }));

  async function client() {
    while (!unsafeToContinue && performance.now() < end) {
      const row = rows[next++ % rows.length];
      const sent = performance.now();
      const { response, error } = await request(connection, row.body, timeout);
      const elapsed = performance.now() - sent;
      const failure = error ?? (searchResult(response) ? null : 'invalid_response');
      if (failure === 'timeout' || failure === 'transport') unsafeToContinue = true;
      if (performance.now() <= end) {
        if (failure) errors[failure]++;
        else latencies.push(elapsed);
      } else {
        if (failure) drainErrors[failure]++;
      }
    }
  }

  const clients = Promise.all(Array.from({ length: concurrency }, client));
  const window = await timer;
  await clients;
  const successes = latencies.length;
  const failed = Object.values(errors).reduce((sum, count) => sum + count, 0);
  latencies.sort((a, b) => a - b);
  const cpuRaw = cpuDelta(cpu, window.cpu);
  return {
    concurrency, duration_ms: duration, cpu_sample_elapsed_ms: window.wall,
    cpu_us: idleRate === null ? cpuRaw : cpuAdjusted(cpuRaw, idleRate, window.wall), cpu_us_raw: cpuRaw,
    idle_cpu_us_per_ms: idleRate, t_open_ns: tOpen, t_close_ns: nowNs(),
    attempted: next, completed: successes + failed, successes, errors,
    in_flight_at_end: next - successes - failed, drain_errors: drainErrors, unsafe_to_continue: unsafeToContinue,
    req_s: successes * 1000 / duration,
    p50_ms: percentile(latencies, 0.5), p95_ms: percentile(latencies, 0.95),
    p99_ms: percentile(latencies, 0.99),
  };
}

export function saturation(stages) {
  if (stages.some((stage) => stage.unsafe_to_continue || Object.values(stage.drain_errors ?? {}).some(Boolean))) {
    return { concurrency: null, status: 'timeout_or_drain_failure' };
  }
  if (stages.length !== CONCURRENCIES.length) return { concurrency: null, status: 'incomplete' };
  const errorRate = (stage) => stage.completed > 0 ? (stage.completed - stage.successes) / stage.completed : 1;
  if (stages.some((stage) => stage.cpu_us === null || errorRate(stage) > 0.01)) return { concurrency: null, status: 'errors' };
  const plateau = stages.find((stage, i) => i < stages.length - 1 &&
    stages.slice(i + 1).every((later) => later.req_s < stage.req_s * 1.10));
  return plateau ? { concurrency: plateau.concurrency, status: 'observed' } :
    { concurrency: null, status: 'not_observed' };
}

async function measure([file, extra, out, privateDir, engine, url, index, cgroup, budgetMs, timeoutMs, durationMs, prefix = 'h']) {
  const deadline = performance.now() + Number(budgetMs);
  const timeout = Number(timeoutMs);
  const duration = Number(durationMs);
  const { all, median } = await inputs(file, extra);
  const ctx = { out, privateDir, engine, cgroup, timeout, prefix, idleRate: null,
    key: readFileSync(join(privateDir, 'parity.key')),
    search: timedSearchUrl(url, index), multi: timedSearchUrl(url, index, '_msearch', engine) };
  const legs = {};
  async function withCache(name, run) {
    const before = await cacheSnapshot(url, index, engine);
    if (!cacheReady(engine, before)) {
      legs[name] = { status: 'cache_policy_invalid', cache: cacheEvidence(engine, before, null) };
      return null;
    }
    const result = await run();
    const cache = cacheEvidence(engine, before, await cacheSnapshot(url, index, engine, { settings: false }));
    legs[name] = { status: cache.valid ? result.status : 'cache_policy_invalid', cache };
    return result;
  }
  // Give each phase a separate ceiling so a slow parity run leaves time to
  // exercise batching and throughput. Reserve one timeout to drain each stage.
  const throughputReserve = CONCURRENCIES.length * (duration + timeout);
  const parityDeadline = Math.min(deadline - throughputReserve - 120_000, performance.now() + 480_000);
  const parityResult = await withCache('parity', async () => {
    const result = await parity(all, ctx, parityDeadline);
    return { ...result, status: result.signatures.every(Boolean) ? 'complete' : 'partial' };
  });
  if (legs.parity.cache.valid && parityResult) writeSignatures(ctx, parityResult.signatures);
  const batchDeadline = Math.min(deadline - throughputReserve, performance.now() + 120_000);
  // Idle rate for the envelope windows, sampled between legs while the
  // engine is untouched. A failed sample nulls every adjusted CPU below.
  if (!parityResult?.unsafeToContinue) ctx.idleRate = await sampleIdleRate(cgroup);
  const batch = parityResult?.unsafeToContinue ? null : await withCache('msearch', async () => {
    const result = await batches(all, ctx, batchDeadline);
    return { ...result, status: !result.failed && result.completed === BATCH_SIZES.length ? 'complete' : 'partial' };
  });
  if (batch) legs.msearch.window = batch.window;
  legs.msearch ??= { status: 'skipped_after_timeout_or_transport', cache: null };
  const stages = [];
  if (!(parityResult?.unsafeToContinue || batch?.unsafeToContinue)) {
    await withCache('throughput', async () => {
      for (const concurrency of CONCURRENCIES) {
        if (deadline - performance.now() < duration + timeout) break;
        const stage = await throughput(ctx.search, median, concurrency, duration, timeout, cgroup, ctx.idleRate);
        stages.push(stage);
        if (stage.unsafe_to_continue) break;
      }
      const complete = stages.length === CONCURRENCIES.length && stages.every((stage) =>
        stage.cpu_us !== null && stage.successes > 0 && !Object.values(stage.errors).some(Boolean) &&
        !Object.values(stage.drain_errors).some(Boolean));
      return { status: complete ? 'complete' : 'partial' };
    });
  }
  legs.throughput ??= { status: 'skipped_after_timeout_or_transport', cache: null };
  // This leg runs last and only spends what the other legs left of the budget.
  const concurrentDeadline = deadline - CACHE_PROBE_RESERVE_MS;
  if (!(parityResult?.unsafeToContinue || batch?.unsafeToContinue || stages.some((stage) => stage.unsafe_to_continue))) {
    if (performance.now() >= concurrentDeadline) {
      legs.msearch_concurrent = { status: 'skipped_insufficient_budget', cache: null };
    } else {
      const concurrent = await withCache('msearch_concurrent', () => concurrentBatches(all, ctx, concurrentDeadline));
      if (concurrent) legs.msearch_concurrent.window = concurrent.window;
    }
  }
  legs.msearch_concurrent ??= { status: 'skipped_after_timeout_or_transport', cache: null };
  const finish = { engine, envelope: 'P1', stages, saturation: legs.throughput.cache?.valid ? saturation(stages) :
    { concurrency: null, status: legs.throughput.status } };
  writeFileSync(join(out, `${prefix}-throughput-${engine}.json`), `${JSON.stringify(finish, null, 2)}\n`);
  writeFileSync(join(out, `${prefix}-p1-${engine}.json`), `${JSON.stringify(legs, null, 2)}\n`);
  if (Object.values(legs).some(({ status }) => status !== 'complete')) process.exitCode = 1;
}

function summarize([privateDir, output]) {
  function read(engine) {
    try {
      return JSON.parse(readFileSync(join(privateDir, `parity-${engine}.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  const reference = read('es');
  const candidate = read('surch');
  const report = { reference: 'es', expected: PARITY_COUNT, compared: 0, equal: 0,
    diverging: 0, incomplete: 0, diverging_indices: [], incomplete_indices: [] };
  for (let index = 0; index < report.expected; index++) {
    if (!reference[index] || !candidate[index]) report.incomplete_indices.push(index);
    else {
      report.compared++;
      if (reference[index] !== candidate[index]) report.diverging_indices.push(index);
    }
  }
  report.diverging = report.diverging_indices.length;
  report.incomplete = report.incomplete_indices.length;
  report.equal = report.compared - report.diverging;
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  if (report.incomplete_indices.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, ...args] = process.argv.slice(2);
  try {
    if (verb === 'select') await select(args);
    else if (verb === 'check-g') await gSample(args[0]);
    else if (verb === 'check') console.log((await inputs(...args)).all.length);
    else if (verb === 'key') writeFileSync(join(args[0], 'parity.key'), randomBytes(32), { mode: 0o600, flag: 'wx' });
    else if (verb === 'measure') await measure(args);
    else if (verb === 'summary') summarize(args);
    else if (verb === 'restore-cache') {
      const [url, index, before] = args;
      const now = await cacheSnapshot(url, index, 'surch');
      console.log(JSON.stringify(before ? cacheEvidence('surch', JSON.parse(before), now) : now));
    }
    else throw new Error();
  } catch {
    console.error('[h-legs] input, measurement or output failed');
    process.exitCode = 1;
  }
}
