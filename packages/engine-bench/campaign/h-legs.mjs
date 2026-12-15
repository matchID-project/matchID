#!/usr/bin/env node
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readBodies } from './g-cpu.mjs';
import { lireNdjson } from './realq.mjs';
import { postSearch, timedSearchUrl } from './timed-search.mjs';

const CONCURRENCIES = [1, 4, 8, 16];
const BATCH_SIZE = 50;
const NESTED_COUNT = 200;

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

async function extraBodies(file) {
  privateFile(file);
  const { objets, illisibles } = await lireNdjson(file);
  const nested = objets.filter((row) => row?.kind === 'nested-msm');
  const fuzzy = objets.filter((row) => row?.kind === 'low-selectivity-fuzzy');
  if (illisibles || nested.length !== NESTED_COUNT || fuzzy.length < 1 ||
      nested.length + fuzzy.length !== objets.length ||
      nested.some(({ body }) => !nestedMsm(body?.query)) || !fuzzy.every(validFuzzy)) throw new Error();
  return [...nested, ...fuzzy].map(({ body }) => ({ body: JSON.stringify(body) }));
}

async function select([parityFile, fuzzyFile, output]) {
  privateFile(parityFile);
  privateFile(fuzzyFile);
  const raw = readFileSync(parityFile, 'utf8').trim();
  const corpus = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').map((line) => JSON.parse(line));
  const nested = corpus.map((row) => row?.body ?? row).filter((body) => nestedMsm(body?.query));
  const { objets: fuzzy, illisibles } = await lireNdjson(fuzzyFile);
  if (nested.length !== NESTED_COUNT || illisibles || fuzzy.length < 1 ||
      fuzzy.some((row) => row?.kind !== 'low-selectivity-fuzzy' || !validFuzzy(row))) throw new Error();
  const extra = nested.map((body) => ({ kind: 'nested-msm', body })).concat(fuzzy);
  writeFileSync(output, extra.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
}

async function gSample(file) {
  privateFile(file);
  const g = await readBodies(file);
  const median = g.filter(({ kind }) => kind === 'median');
  if (g.length !== 88 || median.length !== 62) throw new Error();
  return { g, median };
}

async function inputs(file, extra) {
  const { g, median } = await gSample(file);
  return { all: [...g, ...await extraBodies(extra)], median };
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

function resultShape(response) {
  const { hits } = response ?? {};
  const total = hits?.total;
  if (response?._shards?.failed > 0 || !Number.isSafeInteger(total?.value) || total.value < 0 ||
      !['eq', 'gte'].includes(total.relation) ||
      !Array.isArray(hits?.hits) || hits.hits.some((hit) => typeof hit?._id !== 'string')) return null;
  return [total.value, total.relation, hits.hits.map((hit) => hit._id)];
}

async function request(url, body, timeout, ndjson = false) {
  const signal = AbortSignal.timeout(timeout);
  try {
    const { status, text } = await postSearch(url, body, signal, ndjson);
    if (status !== 200) return { error: 'http' };
    const response = JSON.parse(text);
    if (response?.timed_out === true) return { error: 'timeout' };
    return { response };
  } catch {
    return { error: signal.aborted ? 'timeout' : 'invalid_or_transport' };
  }
}

async function parity(rows, ctx, deadline) {
  const signatures = Array(rows.length).fill(null);
  for (const [i, { body }] of rows.entries()) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    const { response } = await request(ctx.search, body, Math.min(remaining, ctx.timeout));
    const shape = resultShape(response);
    if (shape) signatures[i] = createHmac('sha256', ctx.key).update(JSON.stringify(shape)).digest('hex');
  }
  writeFileSync(join(ctx.privateDir, `parity-${ctx.engine}.json`), JSON.stringify(signatures), { mode: 0o600 });
  return signatures.filter(Boolean).length;
}

function batchBody(rows) {
  // ES also accepts request_cache in each msearch header. Surch's msearch
  // executes items directly through its search executor.
  return rows.map(({ body }) => `{"request_cache":false}\n${body}\n`).join('');
}

async function batches(rows, ctx, deadline) {
  let completed = 0;
  let errors = 0;
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) break;
    const part = rows.slice(start, start + BATCH_SIZE);
    const body = batchBody(part);
    const cpu = cpuUsage(ctx.cgroup);
    const sent = performance.now();
    const { response, error } = await request(ctx.multi, body, Math.min(remaining, ctx.timeout), true);
    const wall = performance.now() - sent;
    const cpu_us = cpuDelta(cpu, cpuUsage(ctx.cgroup));
    const items = response?.responses;
    const itemErrors = Array.isArray(items) && items.length === part.length
      ? items.filter((item) => item?.error || item?.timed_out || !resultShape(item)).length : part.length;
    errors += itemErrors;
    completed++;
    appendFileSync(join(ctx.out, 'h-msearch.jsonl'), `${JSON.stringify({
      engine: ctx.engine, envelope: 'P1', batch: completed - 1, start_index: start,
      queries: part.length, wall_ms: wall, cpu_us, item_errors: itemErrors, request_error: error ?? null,
    })}\n`);
    if (cpu_us === null) return { completed, errors, cpu: false };
  }
  return { completed, errors, cpu: true };
}

const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;

export async function throughput(connection, rows, concurrency, duration, timeout, cgroup) {
  const latencies = [];
  const errors = { http: 0, timeout: 0, invalid_or_transport: 0 };
  const drainErrors = { ...errors };
  let next = 0;
  const cpu = cpuUsage(cgroup);
  const start = performance.now();
  const end = start + duration;
  const timer = sleep(duration).then(() => ({
    cpu: cpuUsage(cgroup), wall: performance.now() - start,
  }));

  async function client() {
    while (performance.now() < end) {
      const row = rows[next++ % rows.length];
      const sent = performance.now();
      const { response, error } = await request(connection, row.body, timeout);
      const elapsed = performance.now() - sent;
      const failure = error ?? (resultShape(response) ? null : 'invalid_or_transport');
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
  return {
    concurrency, duration_ms: duration, cpu_sample_elapsed_ms: window.wall, cpu_us: cpuDelta(cpu, window.cpu),
    attempted: next, completed: successes + failed, successes, errors,
    in_flight_at_end: next - successes - failed, drain_errors: drainErrors,
    req_s: successes * 1000 / duration,
    p50_ms: percentile(latencies, 0.5), p95_ms: percentile(latencies, 0.95),
    p99_ms: percentile(latencies, 0.99),
  };
}

export function saturation(stages) {
  if (stages.length !== CONCURRENCIES.length) return { concurrency: null, status: 'incomplete' };
  const errorRate = (stage) => stage.completed > 0 ? (stage.completed - stage.successes) / stage.completed : 1;
  if (stages.some((stage) => errorRate(stage) > 0.01)) return { concurrency: null, status: 'errors' };
  const plateau = stages.find((stage, i) => i < stages.length - 1 &&
    stages.slice(i + 1).every((later) => later.req_s < stage.req_s * 1.10));
  return plateau ? { concurrency: plateau.concurrency, status: 'observed' } :
    { concurrency: null, status: 'not_observed' };
}

async function measure([file, extra, out, privateDir, engine, url, index, cgroup, budgetMs, timeoutMs, durationMs]) {
  const deadline = performance.now() + Number(budgetMs);
  const timeout = Number(timeoutMs);
  const duration = Number(durationMs);
  const { all, median } = await inputs(file, extra);
  const ctx = { out, privateDir, engine, cgroup, timeout, key: readFileSync(join(privateDir, 'parity.key')),
    search: timedSearchUrl(url, index), multi: timedSearchUrl(url, index, '_msearch', engine) };
  // Give each phase a separate ceiling so a slow parity run leaves time to
  // exercise batching and throughput. Reserve one timeout to drain each stage.
  const throughputReserve = CONCURRENCIES.length * (duration + timeout);
  const parityDeadline = Math.min(deadline - throughputReserve - 120_000, performance.now() + 480_000);
  const compared = await parity(all, ctx, parityDeadline);
  const batchDeadline = Math.min(deadline - throughputReserve, performance.now() + 120_000);
  const batch = await batches(all, ctx, batchDeadline);
  const stages = [];
  for (const concurrency of CONCURRENCIES) {
    if (deadline - performance.now() < duration + timeout) break;
    stages.push(await throughput(ctx.search, median, concurrency, duration, timeout, cgroup));
  }
  const finish = { engine, envelope: 'P1', stages, saturation: saturation(stages) };
  writeFileSync(join(out, `h-throughput-${engine}.json`), `${JSON.stringify(finish, null, 2)}\n`);
  if (compared !== all.length || batch.completed !== Math.ceil(all.length / BATCH_SIZE) ||
      batch.errors > 0 || !batch.cpu || stages.length !== CONCURRENCIES.length || stages.some((stage) =>
        stage.cpu_us === null || stage.successes === 0 || Object.values(stage.errors).some(Boolean) ||
        Object.values(stage.drain_errors).some(Boolean))) process.exitCode = 1;
}

function summarize([privateDir, output, expected]) {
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
  const report = { reference: 'es', expected: Number(expected), compared: 0, diverging_indices: [], incomplete_indices: [] };
  for (let index = 0; index < report.expected; index++) {
    if (!reference[index] || !candidate[index]) report.incomplete_indices.push(index);
    else {
      report.compared++;
      if (reference[index] !== candidate[index]) report.diverging_indices.push(index);
    }
  }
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
    else throw new Error();
  } catch {
    console.error('[h-legs] input, measurement or output failed');
    process.exitCode = 1;
  }
}
