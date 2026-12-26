import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { check } from './reframe.mjs';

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
const input = / : run_chunk - proceed (\d+) rows from deces_src with recipe deces_dataprep$/;
const output = / : write - wrote (\d+) to deces_index after recipe deces_dataprep$/;

export async function scanDataprep(dir, startedAtMs) {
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
    if (!file.endsWith('.log') || !file.includes('deces_dataprep')) continue;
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

export async function scanIndexIds(request, docs, { baseline, baselineDigest, retain = false } = {}) {
  const invalid = 'incomplete or invalid indexed identifier scan';
  check(Number.isSafeInteger(docs) && docs > 0 && docs <= 969803, invalid);
  check(!baseline || (baseline.length % idWidth === 0 && /^[0-9a-f]{64}$/.test(baselineDigest)), invalid);
  const hash = createHash('sha256');
  const ids = retain ? Buffer.allocUnsafe(docs * idWidth) : null;
  let cursor, previous = '', scanned = 0, matched = 0, offset = 0, failure;
  try {
    while (scanned < docs) {
      const res = cursor
        ? await request('/_search/scroll', { scroll: '60s', scroll_id: cursor })
        : await request('/deces/_search?scroll=60s&request_cache=false', {
            size: idPageSize, sort: ['UID'], query: { match_all: {} }, _source: ['UID'],
          });
      if (res._scroll_id) cursor = res._scroll_id;
      const hits = res.hits?.hits;
      check(!res.timed_out && !res.terminated_early && !res._shards?.failed &&
        Array.isArray(hits) && hits.length > 0 && hits.length <= idPageSize &&
        scanned + hits.length <= docs, invalid);
      const page = Buffer.allocUnsafe(hits.length * idWidth);
      for (const [i, hit] of hits.entries()) {
        const uid = hit._id;
        check(typeof uid === 'string' && /^[A-Za-z0-9_-]{12}$/.test(uid) &&
          hit._source?.UID === uid && uid > previous, invalid);
        previous = uid;
        page.write(uid, i * idWidth, idWidth, 'ascii');
        if (!baseline) continue;
        let peer;
        while (offset < baseline.length &&
          (peer = baseline.toString('ascii', offset, offset + idWidth)) < uid)
          offset += idWidth;
        if (peer === uid) matched++;
      }
      hash.update(page);
      ids?.set(page, scanned * idWidth);
      scanned += hits.length;
      check(scanned === docs || cursor, invalid);
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (cursor) {
      try {
        await request('/_search/scroll', { scroll_id: [cursor] }, 'DELETE');
      } catch (error) {
        if (!failure) throw error;
      }
    }
  }
  const digest = hash.digest('hex');
  if (!baseline) return { ids, digest, comparison: null };
  const missingFromBaseline = docs - matched;
  const missingFromCurrent = baseline.length / idWidth - matched;
  const agreement = digest === baselineDigest;
  check(agreement === (missingFromBaseline === 0 && missingFromCurrent === 0), invalid);
  return { digest, comparison: { agreement, missingFromBaseline, missingFromCurrent } };
}

export function indexPair(first, second) {
  const comparison = second?.count?.comparison;
  const es = first?.side === 'es' ? first : second;
  const surch = first?.side === 'surch' ? first : second;
  const esRows = es?.recipe?.expectedRows ?? null, surchRows = surch?.recipe?.expectedRows ?? null;
  const expectedRows = esRows !== null && surchRows !== null
    ? esRows === surchRows ? esRows : null
    : esRows ?? surchRows;
  const validCount = (engine) => Number.isSafeInteger(engine?.count?.docs) && engine.count.docs > 0;
  const shortfall = (engine) => validCount(engine) && expectedRows !== null
    ? Math.max(0, expectedRows - engine.count.docs) : null;
  const agreement = comparison?.agreement ?? null;
  const bySide = (side) => comparison?.[first?.side === side ? 'missingFromBaseline' : 'missingFromCurrent'] ?? null;
  const missingIdsVsPeer = { es: bySide('es'), surch: bySide('surch') };
  const missingRows = { es: shortfall(es), surch: shortfall(surch) };
  const failures = [];
  if (agreement !== true) failures.push(agreement === false
    ? 'indexed identifier sets disagree' : 'indexed identifier agreement unavailable');
  for (const engine of [es, surch])
    if (engine?.count?.scanFailure) failures.push(engine.side + ' scan ' + engine.count.scanFailure);
  if (esRows === null || surchRows === null) failures.push('recipe row count unavailable');
  else if (esRows !== surchRows) failures.push('recipe row counts disagree');
  if (![es, surch].every(validCount)) failures.push('indexed count unavailable');
  if (expectedRows !== null && [es, surch].some((engine) => validCount(engine) && engine.count.docs !== expectedRows))
    failures.push('indexed count differs from recipe output rows (missing records or duplicate input UIDs)');
  if ([es, surch].some((engine) => engine?.recipe?.retries > 0)) failures.push('dataprep retried');
  if ([es, surch].some((engine) => !engine?.indexed)) failures.push('indexing evidence failed');
  return { agreement, expectedRows, expectedRowsByEngine: { es: esRows, surch: surchRows },
    expectedRecords: agreement && !failures.length ? expectedRows : null,
    missingRows, missingIdsVsPeer,
    failure: failures.join(', ') || null };
}

export function pairReceipt(dir, pass, firstSide) {
  check(/^[1-9]\d?$/.test(pass) && ['es', 'surch'].includes(firstSide));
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
  return indexPair(evidence(firstSide), evidence(firstSide === 'es' ? 'surch' : 'es'));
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
      mode === 'pair' ? pairReceipt(arg, start, wait) : await engineCounters(arg);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error('dataprep log evidence unavailable');
    process.exitCode = 1;
  }
}
