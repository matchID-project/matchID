import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { check } from './reframe.mjs';
import { scaleIdPageMs } from './probe-deadlines.mjs';

const patterns = {
  recipeError: /Ooops/,
  serializationError: /SerializationError/,
  connectionTimeout: /ConnectionTimeout/,
  bulkIndexError: /BulkIndexError/,
  failedAfter: /failed after/,
  http429: /HTTP\s+429|TransportError\(429\b/,
  circuitBreaker: /\bcircuit_breaking_exception\b/,
  rejectedExecution: /es_rejected_execution_exception/,
  tooManyRequests: /Too Many Requests/,
  failedSubchunk: /elasticsearch bulk of subchunk .* (?:failed|aborted)/,
  jsonDecodeError: /elasticsearch JSONDecodeError but found no error/,
};
const inserted = / : \w+ - inserted subchunk (\d+), (\d+) lines to \S+(?: on (\d+)(?:st|nd|rd|th) try)?$/;
const prefix = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?) - .*? - chunk (\d+)\b/;
const success = / - end : run.*successfully/;
export async function scanDataprep(dir, startedAtMs, { recipe = 'deces_dataprep', dataset = 'deces_index' } = {}) {
  const input = new RegExp(' : run_chunk - proceed (\\d+) rows from deces_src with recipe ' + recipe + '$');
  const output = new RegExp(' : write - wrote (\\d+) to ' + dataset + ' after recipe ' + recipe + '$');
  const counts = Object.fromEntries(Object.keys(patterns).map((name) => [name, 0]));
  const inputs = new Map(), outputs = new Map(), subchunks = new Map();
  let repeatedFrame = false, repeatedAck = false;
  const record = (map, key, value) => {
    const duplicate = map.has(key);
    map.set(key, value);
    return duplicate;
  };
  const receipt = {
    files: 0, terminalSuccess: 0, subchunks: 0, insertedLines: 0,
    retries: 0, retriedSubchunks: 0, retryWaitUpperSeconds: 0,
    counts, retryPositions: [],
  };
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.log') || !file.includes(recipe)) continue;
    receipt.files++;
    const lines = createInterface({ input: createReadStream(join(dir, file)), crlfDelay: Infinity });
    let lineNumber = 0;
    for await (const line of lines) {
      lineNumber++;
      if (success.test(line)) receipt.terminalSuccess++;
      for (const [name, pattern] of Object.entries(patterns))
        if (pattern.test(line)) counts[name]++;
      const context = prefix.exec(line);
      const chunk = context && Number(context[2]);
      const read = input.exec(line), wrote = output.exec(line);
      if (read && chunk !== null) repeatedFrame = record(inputs, chunk - 1, Number(read[1])) || repeatedFrame;
      if (wrote && chunk !== null) repeatedFrame = record(outputs, chunk, Number(wrote[1])) || repeatedFrame;
      const match = inserted.exec(line);
      if (!match) continue;
      receipt.subchunks++;
      receipt.insertedLines += Number(match[2]);
      if (chunk !== null) repeatedAck = record(subchunks, chunk + '/' + match[1], Number(match[2])) || repeatedAck;
      if (!match[3]) continue;
      const retries = Number(match[3]) - 1;
      receipt.retries += retries;
      receipt.retriedSubchunks++;
      // ES_MAX_TRIES=3. The recipe sleeps U[0,4) and then U[0,16).
      receipt.retryWaitUpperSeconds += retries === 1 ? 4 : 20;
      const completedMs = context && Date.parse(context[1].replace(' ', 'T') + 'Z');
      receipt.retryPositions.push({
        log: receipt.files, line: lineNumber, chunk: context ? Number(context[2]) : null,
        subchunk: Number(match[1]), lines: Number(match[2]), retries,
        successElapsedMs: Number.isFinite(completedMs) && startedAtMs > 0 && completedMs >= startedAtMs ?
          completedMs - startedAtMs : null,
        firstFailureElapsedMs: null, cause: 'unknown',
      });
    }
  }
  // The writer's final log reports df.shape[0], independent of the outcome
  // of helpers.bulk. Require coverage of every input chunk before using it.
  const sum = (map) => [...map.values()].reduce((total, rows) => total + rows, 0);
  receipt.inputRows = sum(inputs);
  receipt.chunks = inputs.size;
  receipt.outputRows = receipt.terminalSuccess === 1 && !repeatedFrame &&
    inputs.size > 0 && inputs.size === outputs.size &&
    Array.from({ length: inputs.size }, (_, chunk) => inputs.has(chunk) && outputs.has(chunk)).every(Boolean)
    ? sum(outputs) : null;
  const acknowledged = new Map();
  for (const [position, rows] of subchunks) {
    const chunk = Number(position.split('/')[0]);
    acknowledged.set(chunk, (acknowledged.get(chunk) ?? 0) + rows);
  }
  receipt.completeAcknowledgements = !repeatedAck && subchunks.size === receipt.subchunks &&
    [...outputs].every(([chunk, rows]) => (acknowledged.get(chunk) ?? 0) === rows) &&
    [...acknowledged.keys()].every((chunk) => outputs.has(chunk));
  return receipt;
}

export function indexingFailure(receipt, inputLines) {
  if (!receipt?.files) return 'failed dataprep log evidence unavailable';
  if (receipt.counts.circuitBreaker || receipt.counts.http429)
    return 'failed HTTP 429 engine ' + (receipt.counts.circuitBreaker ? 'circuit_breaking_exception' : 'unclassified');
  const flagged = Object.entries(receipt.counts)
    .filter(([, count]) => count > 0).map(([pattern, count]) => pattern + ' ' + count);
  if (flagged.length) return 'failed dataprep log validation (' + flagged.join(', ') + ')';
  if (!receipt.terminalSuccess) return 'failed dataprep terminal success marker missing';
  if (!receipt.subchunks) return 'failed dataprep inserted no subchunks';
  if (receipt.retries > 0 || receipt.retriedSubchunks > 0)
    return 'failed dataprep retry budget exceeded (' + receipt.retries + ' retries, limit 0)';
  if (receipt.inputRows !== inputLines || receipt.outputRows == null)
    return 'failed recipe row evidence incomplete';
  if (!receipt.completeAcknowledgements) return 'failed dataprep subchunk acknowledgements disagree with recipe rows';
  return null;
}

async function logReceipt(dir, startedAtMs, waitMs, inputLines) {
  const deadline = performance.now() + waitMs;
  let receipt = await scanDataprep(dir, startedAtMs);
  while (!receipt.terminalSuccess && performance.now() < deadline) {
    await sleep(250);
    receipt = await scanDataprep(dir, startedAtMs);
  }
  const expectedRows = receipt.inputRows === inputLines && !receipt.counts.recipeError
    ? receipt.outputRows : null;
  return { ...receipt, expectedRows, failure: indexingFailure(receipt, inputLines) };
}

const idWidth = 12;
const idPageSize = 5000;

export async function scanIndexIds(request, expectedIds, signal) {
  const invalid = 'incomplete or invalid indexed identifier scan';
  const count = expectedIds.length / idWidth;
  check(Number.isSafeInteger(count) && count > 0 && count <= 969803, invalid);
  let missingIds = 0, previous = '';
  // Probe each distinct input UID once. Both engines resolve _mget by key,
  // so each bounded batch avoids walking or sorting the full index.
  for (let start = 0; start < count; start += idPageSize) {
    const size = Math.min(idPageSize, count - start);
    const docs = Array.from({ length: size }, (_, index) => {
      const offset = (start + index) * idWidth;
      const uid = expectedIds.toString('latin1', offset, offset + idWidth);
      check(/^[A-Za-z0-9_-]{12}$/.test(uid) && uid > previous, invalid);
      previous = uid;
      return { _id: uid, _source: ['UID'] };
    });
    const page = AbortSignal.timeout(scaleIdPageMs);
    const requestSignal = signal ? AbortSignal.any([page, signal]) : page;
    requestSignal.throwIfAborted();
    const response = await request('/deces/_mget', { docs }, requestSignal);
    requestSignal.throwIfAborted();
    check(Array.isArray(response.docs) && response.docs.length === size, invalid);
    for (const [i, doc] of response.docs.entries()) {
      check(doc._id === docs[i]._id && !doc.error &&
        (doc.found === false || (doc.found === true && doc._source?.UID === doc._id)), invalid);
      if (!doc.found) missingIds++;
    }
  }
  return { checkedIds: count, missingIds };
}

export function indexPair(es, surch, input) {
  const expectedRecords = input?.expectedRecords ?? null;
  const counts = Object.fromEntries([es, surch].map(({ side, count }) => [side, count]));
  const expectedRowsByEngine = { es: es.recipe?.expectedRows ?? null, surch: surch.recipe?.expectedRows ?? null };
  const expectedRows = expectedRowsByEngine.es === expectedRowsByEngine.surch ? expectedRowsByEngine.es : null;
  const validCount = (count) => Number.isSafeInteger(count?.docs) && count.docs >= 0;
  const checked = (count) => expectedRecords !== null && count?.checkedIds === expectedRecords &&
    validCount(count) && Number.isSafeInteger(count.missingIds) && count.missingIds >= 0 &&
    count.missingIds <= expectedRecords && expectedRecords - count.missingIds <= count.docs;
  const missingIds = Object.fromEntries(Object.entries(counts).map(([side, count]) =>
    [side, checked(count) ? count.missingIds : null]));
  // The found keys form the intersection with the input. Subtract it from
  // each exact engine total to count unexpected documents, including substitutions.
  const unexpectedIds = Object.fromEntries(Object.entries(counts).map(([side, count]) =>
    [side, checked(count) ? count.docs - (expectedRecords - count.missingIds) : null]));
  const missingRows = Object.fromEntries(Object.entries(counts).map(([side, count]) =>
    [side, validCount(count) && expectedRecords !== null ? Math.max(0, expectedRecords - count.docs) : null]));

  const failures = [];
  if (!Number.isSafeInteger(expectedRecords) || expectedRecords <= 0)
    failures.push('input distinct record count unavailable');
  if (Object.values(expectedRowsByEngine).includes(null)) failures.push('recipe row count unavailable');
  else if (expectedRows === null) failures.push('recipe row counts disagree');
  else if (input && expectedRows !== input.eligibleRows) failures.push('recipe row count differs from eligible input rows');
  if (![es, surch].every((engine) => engine.indexed && engine.recipe?.retries === 0))
    failures.push('indexing evidence failed or dataprep retried');
  for (const [side, count] of Object.entries(counts)) {
    if (count?.scanFailure) failures.push(side + ' scan ' + count.scanFailure);
    if (!validCount(count)) failures.push(side + ' indexed count unavailable');
    else if (expectedRecords !== null && count.docs !== expectedRecords)
      failures.push(side + ' indexed count differs from expected distinct records');
    if (!checked(count)) failures.push(side + ' input identifier coverage unavailable');
    else if (count.missingIds !== 0) failures.push(side + ' is missing input identifiers');
  }
  const agreement = Object.values(counts).every(checked)
    ? Object.values(counts).every((count) => count.missingIds === 0 && count.docs === expectedRecords)
    : null;
  return { agreement, expectedRows, expectedRowsByEngine, expectedRecords, missingRows, missingIds, unexpectedIds,
    failure: failures.join(', ') || null };
}

export function pairReceipt(dir, pass) {
  check(/^[1-9]\d?$/.test(pass));
  const read = (file) => {
    try {
      return readFileSync(join(dir, file), 'utf8').trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  };
  const readJson = (file) => {
    try {
      return JSON.parse(read(file));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  };
  const evidence = (side) => {
    const prefix = 'pass-' + pass + '-' + side + '/';
    return { side, indexed: read(prefix + 'indexing.status') === 'measured',
      recipe: readJson(prefix + side + '-dataprep.json'),
      count: readJson(prefix + side + '-count.json') };
  };
  return indexPair(evidence('es'), evidence('surch'), readJson('scale-input.json'));
}

async function engineCounters(side) {
  const counters = { writeRejected: null, indexingPressureRejected: null, bulkAdmitted: null, httpStatus: null };
  const get = (path) => fetch('http://engine:9200' + path, {
    signal: AbortSignal.timeout(3000), redirect: 'error',
  });
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  try {
    const response = await get(side === 'es' ?
      '/_nodes/_local/stats/thread_pool,indexing_pressure?filter_path=nodes.*.thread_pool.write.rejected,nodes.*.indexing_pressure.memory.total.*_rejections' :
      '/_prometheus_metrics');
    counters.httpStatus = response.status;
    if (!response.ok) return counters;
    if (side === 'es') {
      const [node] = Object.values((await response.json()).nodes);
      counters.writeRejected = count(node.thread_pool.write.rejected);
      const pressure = node.indexing_pressure.memory.total;
      counters.indexingPressureRejected = count(pressure.coordinating_rejections +
        pressure.primary_rejections + pressure.replica_rejections);
    } else {
      const metric = /^surch_bulk_queue_wait_seconds_count (\d+)\s*$/m.exec(await response.text());
      if (metric) counters.bulkAdmitted = count(Number(metric[1]));
    }
  } catch {
    // The counters describe the engine as a whole and may be unavailable.
  }
  return counters;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, arg, start, wait, lines] = process.argv.slice(2);
  try {
    if (!['scan', 'counters', 'pair'].includes(mode)) throw Error('invalid evidence mode');
    const receipt = mode === 'scan' ? await logReceipt(arg, Number(start), Number(wait), Number(lines)) :
      mode === 'pair' ? pairReceipt(arg, start) : await engineCounters(arg);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error('dataprep log evidence unavailable');
    process.exitCode = 1;
  }
}
