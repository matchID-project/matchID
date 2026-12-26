import { createReadStream, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const patterns = {
  recipeError: /Ooops/,
  serializationError: /SerializationError/,
  connectionTimeout: /ConnectionTimeout/,
  bulkIndexError: /BulkIndexError/,
  failedAfter: /failed after/,
  http429: /HTTP\s+429/,
  rejectedExecution: /es_rejected_execution_exception/,
  tooManyRequests: /Too Many Requests/,
  failedSubchunk: /elasticsearch bulk of subchunk .* (?:failed|aborted)/,
  jsonDecodeError: /elasticsearch JSONDecodeError but found no error/,
};
const inserted = / : \w+ - inserted subchunk (\d+), (\d+) lines to \S+(?: on (\d+)(?:st|nd|rd|th) try)?$/;
const prefix = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?) - .*? - chunk (\d+)\b/;
const success = / - end : run.*successfully/;

// One retry was observed per real small pass. Allow one additional
// isolated retry, but reject any subchunk that needs the 16 s backoff.
export const retryLimit = 2;

export async function scanDataprep(dir, startedAtMs) {
  const counts = Object.fromEntries(Object.keys(patterns).map((name) => [name, 0]));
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
      const match = inserted.exec(line);
      if (!match) continue;
      receipt.subchunks++;
      receipt.insertedLines += Number(match[2]);
      if (!match[3]) continue;
      const retries = Number(match[3]) - 1;
      receipt.retries += retries;
      receipt.retriedSubchunks++;
      // ES_MAX_TRIES=3. The recipe sleeps U[0,4) and then U[0,16).
      receipt.retryWaitUpperSeconds += retries === 1 ? 4 : 20;
      const context = prefix.exec(line);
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
  return receipt;
}

export function indexingFailure(receipt) {
  if (!receipt?.files) return 'failed dataprep log evidence unavailable';
  const flagged = Object.entries(receipt.counts)
    .filter(([, count]) => count > 0).map(([pattern, count]) => pattern + ' ' + count);
  if (flagged.length) return 'failed dataprep log validation (' + flagged.join(', ') + ')';
  if (!receipt.terminalSuccess) return 'failed dataprep terminal success marker missing';
  if (!receipt.subchunks) return 'failed dataprep inserted no subchunks';
  if (receipt.retries > retryLimit || receipt.retryPositions.some((item) => item.retries !== 1))
    return 'failed dataprep retry budget exceeded (' + receipt.retries + ' retries, limit ' +
      retryLimit + ' per pass and one per subchunk)';
  return null;
}

async function logReceipt(dir, startedAtMs, waitMs) {
  const deadline = performance.now() + waitMs;
  let receipt = await scanDataprep(dir, startedAtMs);
  while (!receipt.terminalSuccess && performance.now() < deadline) {
    await sleep(250);
    receipt = await scanDataprep(dir, startedAtMs);
  }
  return { ...receipt, failure: indexingFailure(receipt) };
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
  const [mode, arg, start, wait] = process.argv.slice(2);
  try {
    if (mode !== 'scan' && mode !== 'counters') throw Error('invalid evidence mode');
    const receipt = mode === 'scan' ? await logReceipt(arg, Number(start), Number(wait)) : await engineCounters(arg);
    console.log(JSON.stringify(receipt));
  } catch {
    console.error('dataprep log evidence unavailable');
    process.exitCode = 1;
  }
}
