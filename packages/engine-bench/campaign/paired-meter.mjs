// One host-side wrapper per Docker exec. Read cgroup files directly. Acknowledge
// both boundaries, including for sub-second work. Never parse application logs.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { check } from './reframe.mjs';
import {
  capture, engineFaultReasons, inspectProbeEngineFault, inspectRoleMemory, memoryPoint,
  probeEngineBaseline, probeEngineFaultReason, resolveRole, roleMemory, roleMemoryFaults,
} from './linux-counters.mjs';
import { probeDeadlines } from './probe-deadlines.mjs';
import { driverDiagnosis, driverEngineError, meterCause, phaseLocation } from './phase-diagnosis.mjs';
import { csvPhases } from './csv-probe.mjs';
import { csvUnits, contrast, csvTable } from './csv-report.mjs';
import {
  widePhases,
  wideUnits,
  wideResult,
  wideSummary,
  wideTable,
} from './wide-probe.mjs';
import {
  consumption,
  continuity,
  rates,
  resourceTable,
} from './phase-resources.mjs';

export const intervalMs = 2000;
export const memoryIntervalMs = 100;
export const phases = (mode, arg) =>
  ({
    ingest: ['indexing'],
    indexed: ['snapshot', 'restore'],
    wide: widePhases,
    csv: csvPhases,
    snapshot: ['snapshot'],
    restore: ['restore'],
    count: [],
    reopen: [],
    pool: [],
    project: [],
    terms: [],
    serve:
      arg === '--terms'
        ? ['diagnostic']
        : ['U', 'B', 'M'],
  })[mode];
export const roles = (mode) =>
  mode === 'serve' || mode === 'terms'
    ? ['engine', 'backend', 'redis', 'driver']
    : ['wide', 'csv', 'count', 'reopen', 'pool', 'project', 'snapshot', 'restore'].includes(mode)
      ? ['engine', 'driver']
      : ['engine', 'dataprep', 'driver'];

export async function supervise(child, expected, take, memory, timeoutMs, onWindow) {
  const events = createInterface({ input: child.stdout });
  const exit = once(child, 'close').catch((error) => [null, null, error]);
  const windows = {};
  let receipt, active, timer, fast, failed, pending, killTimer;
  const abort = (error) => {
    if (failed) return;
    failed = error ?? Error('meter missing');
    clearInterval(timer);
    clearInterval(fast);
    if (child.stdin.writable) child.stdin.end('abort\n');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    killTimer.unref();
  };
  const watchdog = timeoutMs && setTimeout(
    () => abort(new DOMException('probe deadline', 'TimeoutError')),
    timeoutMs,
  );
  child.stdin.on('error', abort);
  try {
    for await (const line of events) {
      if (failed) throw failed;
      check(!receipt);
      if (line.startsWith('@start ')) {
        const name = line.slice(7);
        check(!active && expected[Object.keys(windows).length] === name);
        active = name;
        let initial;
        try {
          initial = await take(true);
        } catch (error) {
          throw failed ?? error;
        }
        if (failed) throw failed;
        const samples = [initial];
        const engineMemory = [];
        windows[name] = { samples, engineMemory };
        fast = setInterval(() => {
          try {
            engineMemory.push(memory());
          } catch (error) {
            abort(error);
          }
        }, memoryIntervalMs);
        timer = setInterval(() => {
          if (pending) return;
          pending = Promise.resolve()
            .then(() => take(false))
            .then((sample) => samples.push(sample))
            .catch(abort)
            .finally(() => {
              pending = undefined;
            });
        }, intervalMs);
      } else if (line.startsWith('@end ')) {
        clearInterval(timer);
        clearInterval(fast);
        const [, name, micros] = /^@end (\w+) ([1-9]\d*)$/.exec(line) ?? [];
        check(active && active === name && Number.isSafeInteger(+micros));
        // Timestamp the end immediately even if a preceding RSS read is pending.
        const [, last] = await Promise.all([pending, take(false)]);
        if (failed) throw failed;
        windows[name].samples.push(last);
        windows[name].wallUs = +micros;
        onWindow?.(name, windows[name]);
        active = null;
      } else {
        check(!active && expected.length === Object.keys(windows).length);
        try {
          receipt = JSON.parse(line);
        } catch (error) {
          error.meterOperation = 'decode meter receipt';
          throw error;
        }
        child.stdin.end();
        continue;
      }
      child.stdin.write('ok\n');
    }
    const [code, signal, spawnError] = await exit;
    if (spawnError) throw spawnError;
    if (failed) throw failed;
    if (code === 124) throw new DOMException('probe deadline', 'TimeoutError');
    if (code !== 0 || active || !receipt) {
      const error = Error('incomplete measured command');
      error.meterOperation = 'driver process';
      error.status = code;
      error.signal = signal;
      throw error;
    }
    return { windows, receipt };
  } finally {
    clearTimeout(watchdog);
    clearInterval(timer);
    clearInterval(fast);
    if (child.exitCode === null && !child.signalCode) abort();
    await Promise.all([exit, pending]);
    clearTimeout(killTimer);
  }
}

const load = (dir, file) =>
  JSON.parse(readFileSync(dir + '/' + file + '.json', 'utf8'));
const save = (dir, file, data) =>
  writeFileSync(dir + '/' + file + '.json', JSON.stringify(data) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
const output = {
  ingest: 'clock',
  indexed: 'index',
  serve: 'search',
};

export async function optionalLegs(expected, measure, checkpoint) {
  const windows = {};
  const receipt = {
    legs: {},
    failures: {},
    ...(checkpoint && { reasons: {}, cacheChecks: {}, differenceFields: {}, comparisonUnavailable: {} }),
    differences: {},
    cacheHits: { query: null, request: null },
  };
  const engineFaults = new Set();
  const unavailable = new Set();
  const saveProgress = () => {
    if (engineFaults.size) receipt.engineFaults = [...engineFaults];
    checkpoint?.(windows, receipt);
  };
  for (const phase of expected) {
    let result;
    try {
      result = await measure(phase);
    } catch (error) {
      receipt.failures[phase] = error.name === 'TimeoutError' ? 'timed out' : 'failed';
      const reason = probeEngineFaultReason(error);
      if (reason) engineFaults.add(reason);
      if (checkpoint) receipt.reasons[phase] = scaleReason(error);
      saveProgress();
      continue;
    }
    const data = result.receipt;
    windows[phase] = result.windows[phase];
    receipt.legs[phase] = data.legs[phase];
    if (data.shape) {
      receipt.shape = data.shape;
      receipt.offlineMatch = data.offlineMatch;
      receipt.sameMixed = data.sameMixed;
    }
    Object.assign(receipt.differences, data.differences);
    if (checkpoint) {
      if (data.cacheCheck) receipt.cacheChecks[phase] = data.cacheCheck;
      Object.assign(receipt.differenceFields, data.differenceFields);
      if (data.scoringLegs) receipt.scoringLegs = data.scoringLegs;
      if (data.scoreRows) receipt.scoreRows = data.scoreRows;
      if (data.comparisonUnavailable) receipt.comparisonUnavailable[phase] = data.comparisonUnavailable;
    }
    for (const key of ['query', 'request']) {
      const hits = data.cacheHits[key];
      if (hits === null) unavailable.add(key);
      else receipt.cacheHits[key] = (receipt.cacheHits[key] ?? 0) + hits;
    }
    saveProgress();
  }
  if (!Object.keys(receipt.failures).length)
    for (const key of unavailable) receipt.cacheHits[key] = null;
  if (engineFaults.size) receipt.engineFaults = [...engineFaults];
  return { windows, receipt };
}

function replace(dir, file, value) {
  save(dir, file + '.next', value);
  renameSync(dir + '/' + file + '.next.json', dir + '/' + file + '.json');
}

const meterReasons = [
  'container state', 'container changed', 'surch image mismatch', 'overlapping windows',
  'meter missing', 'cgroup lookup', 'counter unavailable', 'process RSS unavailable',
  'empty process list', 'swap or OOM', 'incomplete measured command', 'boundary skew',
  'missing resource counter', 'missing wide probe measurement', 'resource sampling gap',
  'resource counter reset', 'resource summary mismatch', 'resource table mismatch',
];

function meterReason(error) {
  const { errorType, code, operation, syscall, signal, exitCode, timeout } = meterCause(error);
  if (meterReasons.includes(error.message) || error.message === 'invalid CPU quota') return error.message;
  if (error.message === 'invalid evidence') return 'meter validation failed';
  if (operation === 'decode meter receipt') return 'meter receipt parse failure';
  if (operation) return operation + (timeout ? ' timeout' : ' failed') +
    (code ? ' (' + code + ')' : signal ? ' (' + signal + ')' : exitCode !== null ? ' (exit ' + exitCode + ')' : '');
  if (timeout) return 'phase deadline exceeded';
  if (code) return [syscall, code].filter(Boolean).join(' ');
  if (errorType === 'SyntaxError') return 'meter parse failure';
  return 'phase validation or resource counter failed';
}

function memoryFaultReason(roleMemory) {
  return Object.entries(roleMemory ?? {}).flatMap(([role, counters]) => {
    const faults = roleMemoryFaults(counters);
    return faults.length ? [role + ' ' + faults.join(', ') +
      ' (peak ' + (counters.peak ?? 'unknown') + ' B, limit ' + (counters.limit ?? 'unknown') + ' B)'] : [];
  }).join('. ');
}

function scaleReason(error) {
  if (error.driverDiagnosis?.httpStatus === 429) return error.scaleReason ?? error.driverDiagnosis.reason;
  return probeEngineFaultReason(error) ?? error.scaleReason ?? meterReason(error);
}

// Keep a small vocabulary of driver errors. Never save response bodies or
// stderr from an application or Node crash in failure.json — except the
// driver's own `engine error {...}` receipt line, whose full
// engineErrorText and search identity are persisted in the rehearsal
// evidence failure.json (scale). In the non-scale profile the capture
// echoes driver stderr to the meter stderr instead, so the caller's
// $phase.log redirect keeps the line exactly as inherit did.
function driverReason(stderr) {
  if (/JavaScript heap out of memory|Allocation failed -/.test(stderr)) return 'driver heap exhausted';
  if (/^index deadline$/m.test(stderr)) return 'index deadline exceeded';
  if (/^producer PUT failed$/m.test(stderr)) return 'dataprep trigger failed';
}

// Capture driver stderr line by line before any truncation: the rolling
// 8192-char tail feeds the small-vocabulary reasons, while the first
// canonical `scale failure ...` line and the last valid `engine error
// {...}` receipt are kept whole, however long they are. When `echo` is
// true (non-scale), every chunk is also written to the meter stderr,
// preserving the old inherit behaviour for $phase.log callers; a
// function `echo` receives each raw chunk instead.
export function captureDriverStderr(child, echo = false) {
  let tail = '', pending = '', failureLine, detail;
  const onLine = (text) => {
    if (!failureLine && text.startsWith('scale failure ')) failureLine = text;
    detail = driverEngineError(text) ?? detail;
  };
  const flush = () => {
    if (!pending) return;
    onLine(pending.endsWith('\r') ? pending.slice(0, -1) : pending);
    pending = '';
  };
  child.stderr?.on('data', (data) => {
    if (typeof echo === 'function') echo(data);
    else if (echo) process.stderr.write(data);
    const text = String(data);
    tail = (tail + text).slice(-8192);
    pending += text;
    let index;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index);
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      pending = pending.slice(index + 1);
    }
  });
  child.stderr?.on('end', flush);
  return {
    flush,
    tail: () => tail,
    failureText: () => (failureLine ? failureLine + '\n' : tail),
    engineError: () => detail,
  };
}

export function saveDiagnosis(dir, side, phase, error) {
  const memoryFault = memoryFaultReason(error.roleMemory);
  const reason = memoryFault || scaleReason(error);
  const [file, line] = (phaseLocation(error) ?? phaseLocation(new Error()) ?? '').split(':');
  const cause = meterCause(error);
  save(dir, side + '-' + phase + '-failure', {
    phase, file: file || null, line: Number(line) || null, code: reason,
    ...error.driverDiagnosis, reason,
    ...(error.driverEngineError && { engineError: error.driverEngineError }),
    ...(error.roleMemory && { roleMemory: error.roleMemory, memoryFault: Boolean(memoryFault) }),
    ...((!error.driverDiagnosis || cause.code || cause.operation) && { meterCause: cause }),
  });
  return reason;
}

async function run(dir, tag, side, mode, arg, baseline, servingLeg) {
  check(/^bench-[a-f0-9-]{36}$/.test(tag) && ['es', 'surch'].includes(side));
  const optional = mode === 'wide' || mode === 'csv';
  const runConfig = load(dir, 'run');
  const scale = runConfig.profile === 'scale';
  const failureMemory = (roleMode, previous = {}) => Object.fromEntries(roles(roleMode).map((role) =>
    [role, inspectRoleMemory(tag, role, previous[role])]));
  if (scale && mode === 'startup-memory') {
    const startup = {
      engine: ['indexing', 'ingest', 'engine startup failed'],
      dataprep: ['indexing', 'ingest', 'dataprep startup failed'],
      expected: ['indexing', 'ingest', 'expected identifier set failed'],
      backend: ['backend-startup', 'serve', 'backend or Redis startup failed'],
      reopen: ['reopen', 'count', 'engine restart failed'],
    };
    check(Object.hasOwn(startup, arg));
    const [phase, roleMode, reason] = startup[arg];
    const error = Error('container state');
    error.scaleReason = reason;
    error.roleMemory = failureMemory(roleMode);
    saveDiagnosis(dir, side, phase, error);
    return;
  }
  if (mode === 'probe-start' || mode === 'probe-end') {
    try {
      if (mode === 'probe-start') console.log(probeEngineBaseline(tag));
      else {
        const reason = inspectProbeEngineFault(tag, arg);
        save(dir, side + '-probe-health', reason ? [reason] : []);
        if (scale && reason) {
          const error = Error('container state');
          error.scaleReason = reason;
          error.roleMemory = failureMemory('wide');
          saveDiagnosis(dir, side, mode, error);
        }
      }
    } catch (error) {
      if (scale) {
        error.roleMemory = failureMemory('wide');
        saveDiagnosis(dir, side, mode, error);
      }
      throw error;
    }
    return;
  }
  if (!optional) baseline = undefined;
  const records = scale && !['count', 'ingest'].includes(mode) ? Number(arg) : undefined;
  const progress = scale ? (await import('./scale-guard.mjs')).progress : null;
  if (optional)
    check(
      runConfig[mode + 'Probe'] === true &&
        (scale || (runConfig.profile === 'sample' && arg === '--u100')) && baseline,
    );
  if (records !== undefined) check(Number.isSafeInteger(records) && records > 0);
  const expected = scale && mode === 'serve' ? [servingLeg] : phases(mode, arg);
  const measured = async (leg) => {
    const groups = {};
    const lastMemory = {};
    const phase = leg ?? servingLeg ?? ({ ingest: 'indexing', project: 'F16' })[mode] ?? mode;
    try {
      for (const role of roles(mode))
        groups[role] = resolveRole(tag, role, role === 'engine' ? baseline : undefined);
      const result = await measureLeg(leg, groups, scale && ((role, memory) => {
        lastMemory[role] = { ...memory, swapObserved: Math.max(memory.swapCurrent, lastMemory[role]?.swapObserved ?? 0) };
      }));
      if (scale) {
        const memory = Object.fromEntries(Object.entries(groups).map(([role, group]) => {
          const snapshot = roleMemory(group.dir);
          return [role, { ...snapshot, swapObserved: Math.max(snapshot.swapCurrent, lastMemory[role]?.swapObserved ?? 0),
            dockerOomKilled: false, source: 'cgroup' }];
        }));
        if (Object.values(memory).some((counters) => roleMemoryFaults(counters).length))
          throw Error('swap or OOM');
        save(dir, side + '-' + phase + '-memory', memory);
      }
      return result;
    } catch (error) {
      if (scale) error.roleMemory = failureMemory(mode, lastMemory);
      throw error;
    }
  };
  const measureLeg = async (leg, groups, recordMemory) => {
    const program =
      mode === 'ingest'
        ? [groups.dataprep.id, 'node', '/bench/campaign/index-clock.mjs', arg]
        : [
            groups.driver.id,
            'node',
            ...(scale && mode === 'project' ? ['--max-old-space-size=600'] : []),
            '/bench/campaign/live-rehearsal.mjs',
            mode,
            side,
            scale && mode !== 'count' ? '--u100' : arg,
            ...(leg || servingLeg ? [leg ?? servingLeg] : []),
          ];
    const env = records === undefined ? [] : ['-e', 'REHEARSAL_DOCS=' + records];
    const child = spawn('docker', ['exec', '-i', ...env, ...program], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Scale: pipe only, the engine receipt survives in failure.json.
    // Non-scale: pipe plus echo to the meter stderr, as inherit did, so
    // the caller's $phase.log redirect keeps the driver lines.
    const captured = captureDriverStderr(child, !scale);
    let result;
    try {
      result = await supervise(
        child,
        leg ? [leg] : expected,
        (first) => capture(groups, first, undefined, recordMemory),
        () => memoryPoint(groups.engine),
        scale && mode === 'ingest' ? (Number(arg) + 150) * 1000 :
          leg || scale ? probeDeadlines(mode, scale).host : undefined,
        scale ? (name, window) => save(dir, side + '-' + name + '-window', window) : undefined,
      );
    } catch (error) {
      if (scale) {
        captured.flush();
        error.driverDiagnosis = driverDiagnosis(captured.failureText());
        error.driverEngineError = captured.engineError();
        error.scaleReason = error.driverDiagnosis?.reason ?? driverReason(captured.tail());
        try {
          const health = inspectProbeEngineFault(tag, baseline);
          if (health) error.scaleReason = [error.scaleReason ?? meterReason(error), health].join(', ');
        } catch {
          // Preserve the driver reason if the health read itself fails.
        }
      }
      throw error;
    }
    for (const group of Object.values(groups)) group.verify();
    return result;
  };
  if (optional) {
    const checkpoint = scale ? (windows, receipt) => {
      replace(dir, side + '-' + mode + '-samples', windows);
      replace(dir, side + '-' + mode + '-probe', receipt);
    } : undefined;
    const { windows, receipt } = await optionalLegs(expected, async (leg) => {
      progress?.(side, dir.split('/').at(-1).replace(/^(pass)-(\d+)-.*$/, '$1 $2'), leg);
      try {
        const result = await measured(leg);
        const { windows, receipt } = result;
        const units = mode === 'wide'
          ? wideUnits(receipt.legs[leg], leg, records, scale ? 65536 : undefined)
          : csvUnits(receipt, leg, scale);
        const row = phaseResult(side, leg, windows[leg], roles(mode), units);
        if (mode === 'wide') wideResult(row, receipt.legs[leg]);
        for (const hit of Object.values(receipt.cacheHits))
          check(hit === null || (Number.isSafeInteger(hit) && hit >= 0));
        return result;
      } catch (error) {
        if (scale) saveDiagnosis(dir, side, leg, error);
        throw error;
      }
    }, checkpoint);
    if (checkpoint) checkpoint(windows, receipt);
    else {
      save(dir, side + '-' + mode + '-samples', windows);
      save(dir, side + '-' + mode + '-probe', receipt);
    }
    return;
  }
  const part = mode === 'serve' && scale ? servingLeg : mode;
  try {
    const { windows, receipt } = await measured();
    if (mode === 'indexed')
      receipt.wallMs = load(dir, side + '-clock').wallUs / 1000;
    save(dir, side + '-' + part + '-samples', windows);
    save(dir, side + '-' + (scale && mode !== 'ingest' ? part : output[mode]), receipt);
  } catch (error) {
    if (scale) console.error(saveDiagnosis(dir, side,
      ({ ingest: 'indexing', project: 'F16' })[part] ?? part, error));
    throw error;
  }
}

export function phaseResult(engine, phase, window, groupNames, units) {
  const { wallUs, samples, engineMemory } = window;
  check(Number.isSafeInteger(wallUs) && wallUs > 0);
  const groups = {};
  const rssReads = { proc: 0, dockerTop: 0 };
  for (const role of groupNames) {
    const usage = consumption(samples, role);
    for (const sample of samples) {
      const c = sample[role];
      check(
        ['proc', 'docker-top'].includes(c.rssSource) && c.rss > 0,
        'process RSS unavailable',
      );
      rssReads[c.rssSource === 'proc' ? 'proc' : 'dockerTop']++;
    }
    const a = samples[0][role],
      z = samples.at(-1)[role];
    for (const key of ['periods', 'throttledPeriods']) {
      let last = 0;
      for (const sample of samples) {
        const value = sample[role][key];
        check(Number.isSafeInteger(value) && value >= last);
        last = value;
      }
      usage[key] = z[key] - a[key];
    }
    groups[role] = usage;
  }
  const usage = groups.engine;
  let prev = samples[0].engine.at;
  for (const point of engineMemory) {
    check(
      Number.isSafeInteger(point.memory) &&
        point.memory > 0 &&
        point.at > prev &&
        point.at < samples.at(-1).engine.at,
    );
    usage.maxMemory = Math.max(usage.maxMemory, point.memory);
    prev = point.at;
  }
  const readings = [...samples, ...engineMemory];
  for (const point of readings)
    check(
      Number.isSafeInteger(point.samplerCpuUs) &&
        point.samplerCpuUs >= 0 &&
        Number.isFinite(point.sampleMs) &&
        point.sampleMs >= 0,
    );
  const wallSeconds = wallUs / 1e6;
  const boundaryMs = (usage.elapsedSeconds - wallSeconds) * 1000;
  // The host brackets the worker clock. Allow only rounding below zero.
  check(boundaryMs >= -0.01 && boundaryMs < 10000, 'boundary skew');
  return {
    engine,
    phase,
    wallSeconds,
    sampleCount: samples.length,
    groups,
    rssReads,
    boundaryMs,
    extraMemorySamples: engineMemory.length,
    samplerCpuSeconds: readings.reduce((n, s) => n + s.samplerCpuUs, 0) / 1e6,
    sampleReadMs: readings.reduce((n, s) => n + s.sampleMs, 0),
    ...(units ? rates(wallSeconds, units, usage.cpuSeconds) : { units: {}, perSecond: {} }),
  };
}

export function overhead(results) {
  const lines = [
    '### Sampling overhead',
    '',
    'Reads cover all roles. Sampler CPU covers host Node reads only. Docker CLI and shared daemon CPU are unmeasured when top calls are nonzero. Clock CPU measures log polling in dataprep. Boundary time is the counter span minus client wall time.',
    '',
    '| Engine | Phase | Full samples | Extra memory samples | Proc RSS reads | Docker top calls | Reads ms | Sampler CPU ms | Boundary ms | Clock CPU ms | Clock reads ms | Completion gap ms |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of results) {
    const ms = (x) => (x == null ? '—' : x.toFixed(3));
    lines.push(
      '| ' +
        [
          r.engine,
          r.phase,
          r.sampleCount,
          r.extraMemorySamples,
          r.rssReads.proc,
          r.rssReads.dockerTop,
          ms(r.sampleReadMs),
          ms(r.samplerCpuSeconds * 1000),
          ms(r.boundaryMs),
          ms(r.pollCpuMs),
          ms(r.pollReadMs),
          ms(r.completionGapMs),
        ].join(' | ') +
        ' |',
    );
  }
  lines.push(
    '',
    '### Sampled memory and secondary rates',
    '',
    'RSS, anonymous and file memory use full samples at both boundaries and every 2 s. Short spikes can be missed. File charges may persist across this warm sequence. Only the engine memory.current total gets extra 100 ms reads.',
    '',
    '| Engine | Phase | Max anon MiB | Max file MiB | Job rows/s | Upper docs/s |',
    '|---|---|---:|---:|---:|---:|',
  );
  for (const r of results) {
    const u = r.groups.engine;
    lines.push(
      '| ' +
        [
          r.engine,
          r.phase,
          ...[
            u.maxAnon / 1048576,
            u.maxFile / 1048576,
            r.jobRowsPerSecond,
            r.upperDocsPerSecond,
          ].map((x) => (x == null ? '—' : x.toFixed(3))),
        ].join(' | ') +
        ' |',
    );
  }
  return lines.join('\n') + '\n';
}

function probeSummary(probes, results, compare) {
  const failures = [];
  for (const [engine, probe] of Object.entries(probes)) {
    for (const [phase, status] of Object.entries(probe.failures ?? {})) {
      failures.push({
        engine,
        phase,
        status,
        reason: status === 'timed out' ? 'probe deadline exceeded' : 'probe leg failed',
      });
    }
  }
  let summary;
  try {
    summary = compare(failures.length > 0);
  } catch {
    failures.push({ status: 'failed', reason: 'probe comparison failed' });
    summary = {
      results,
      differences: {},
      cacheHits: { es: probes.es.cacheHits, surch: probes.surch.cacheHits },
    };
  }
  return { ...summary, status: failures.length ? 'incomplete' : 'complete', failures };
}

function probeStatusTable({ status, failures }) {
  if (status === 'complete') return '';
  const rows = failures.map(({ engine, phase, status, reason }) =>
    '| ' + [engine ?? 'pair', phase ?? 'comparison', status, reason].join(' | ') + ' |');
  return [
    '',
    'Probe incomplete.',
    '',
    '| Engine | Leg | Status | Reason |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

export function report(dir, speed, verify = false) {
  check(['--u100', '--fast', '--terms'].includes(speed));
  const results = [];
  const {
    first,
    profile,
    surch,
    surchRevision,
    csvProbe = false,
    wideProbe = false,
  } = load(dir, 'run');
  check(
    typeof csvProbe === 'boolean' &&
      typeof wideProbe === 'boolean' &&
      (!(csvProbe || wideProbe) ||
        (profile === 'sample' && speed === '--u100')),
  );
  const extra = [],
    probes = {},
    wideResults = [],
    wideProbes = {},
    engineFaults = [];
  const identity = load(dir, 'surch-identity');
  const local = identity.source === 'local';
  check(
    /^sha256:[a-f0-9]{64}$/.test(identity.imageId) &&
      /^[0-9a-f]{64}$/.test(identity.containerId) &&
      identity.platform === 'linux/amd64' &&
      (local
        ? profile === 'sample' && surch === identity.imageId && !Object.hasOwn(identity, 'digest')
        : /^sha256:[a-f0-9]{64}$/.test(identity.digest) &&
          surch === 'ghcr.io/rhanka/surch@' + identity.digest) &&
      identity.reference === surch &&
      /^[a-f0-9]{40}$/.test(surchRevision) &&
      identity.ociRevision === surchRevision,
    'surch image mismatch',
  );
  check(
    ['es', 'surch'].includes(first) && ['monthly', 'sample'].includes(profile),
  );
  let driver;
  for (const side of [first, first === 'es' ? 'surch' : 'es']) {
    const read = (part) => load(dir, side + '-' + part);
    const clock = read('clock'),
      index = read('index'),
      search = read('search');
    check(
      index.side === side &&
        index.snapshot &&
        index.restore &&
        index.docs === (profile === 'monthly' ? 29357141 : 27005),
    );
    check(Math.abs(clock.wallUs - index.wallMs * 1000) < 0.001);
    for (const key of [
      'lastNegativeUs',
      'maxGapUs',
      'polls',
      'bytesRead',
      'pollCpuUs',
      'pollReadUs',
    ])
      check(Number.isSafeInteger(clock[key]) && clock[key] >= 0);
    check(
      clock.polls > 0 &&
        clock.bytesRead > 0 &&
        clock.lastNegativeUs < clock.wallUs &&
        clock.maxGapUs >= clock.wallUs - clock.lastNegativeUs &&
        clock.pollMs === 50,
    );
    const previous = { driver };
    if (csvProbe) probes[side] = read('csv-probe');
    if (wideProbe) wideProbes[side] = read('wide-probe');
    if (csvProbe || wideProbe) {
      let health = [];
      try {
        health = read('probe-health');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const reasons = [
        health, probes[side]?.engineFaults ?? [], wideProbes[side]?.engineFaults ?? [],
      ];
      check(reasons.every((list) =>
        Array.isArray(list) && list.every((reason) => engineFaultReasons.includes(reason))));
      for (const reason of new Set(reasons.flat())) engineFaults.push({ engine: side, reason });
    }
    for (const mode of [
      'ingest',
      'indexed',
      'serve',
      ...(csvProbe ? ['csv'] : []),
      ...(wideProbe ? ['wide'] : []),
    ]) {
      const raw = read(mode + '-samples');
      const optional = mode === 'wide' ? wideProbes[side] : mode === 'csv' ? probes[side] : null;
      const expected = phases(mode, speed);
      const missing = optional?.failures ?? {};
      check(Object.keys(missing).every((p) =>
        expected.includes(p) && ['failed', 'timed out'].includes(missing[p]) &&
        !Object.hasOwn(raw, p) && !Object.hasOwn(optional.legs, p)));
      check(Object.keys(raw).length + Object.keys(missing).length === expected.length);
      for (const phase of expected) {
        if (missing[phase]) continue;
        const window = raw[phase];
        const units = {};
        if (mode === 'wide') {
          Object.assign(units, wideUnits(wideProbes[side].legs[phase], phase));
        } else if (mode === 'csv') {
          Object.assign(units, csvUnits(probes[side], phase));
        } else if (mode !== 'serve') {
          units.docs = index.docs;
          if (phase === 'indexing') {
            check(window.wallUs >= clock.wallUs - 1);
            window.wallUs = clock.wallUs;
          }
        } else if (phase === 'diagnostic') {
          check(search.sourceRecords === index.docs);
          units.docs = search.sourceRecords;
        } else {
          check(search.side === side && search.speed === speed);
          const leg = search[phase];
          if (phase !== 'B') {
            check(
              leg.unitary.requests === 466 &&
                leg.unitary.cursorsClosed === 151 &&
                leg.searches === 213 &&
                leg.identifiers === 21,
            );
            units.requests = leg.unitary.requests;
            units.searches = leg.searches;
          }
          if (phase !== 'U') {
            check(leg.bulk.rows === 1100 && leg.bulk.batches === 22);
            units.rows = leg.bulk.rows;
          }
          if (phase === 'M') check(leg.overlap > 0);
        }
        const result = phaseResult(side, phase, window, roles(mode), units);
        for (const role of roles(mode)) {
          const start = window.samples[0][role];
          if (role === 'engine' && side === 'surch')
            check(start.id === identity.containerId, 'surch image mismatch');
          if (previous[role]) {
            check(start.at > previous[role].at, 'overlapping windows');
            continuity(previous[role], start);
          }
          previous[role] = window.samples.at(-1)[role];
        }
        driver = previous.driver;
        if (phase === 'indexing') {
          result.pollCpuMs = clock.pollCpuUs / 1000;
          result.pollReadMs = clock.pollReadUs / 1000;
          result.completionGapMs = (clock.wallUs - clock.lastNegativeUs) / 1000;
          result.upperDocsPerSecond =
            clock.lastNegativeUs > 0
              ? (units.docs * 1e6) / clock.lastNegativeUs
              : null;
        }
        if (units.rows) {
          const ms = search[phase].bulk.wallMs;
          check(
            Number.isFinite(ms) &&
              ms > 0 &&
              ms <= result.wallSeconds * 1000 + 1,
          );
          result.jobRowsPerSecond = (units.rows * 1000) / ms;
        }
        if (mode === 'wide') {
          wideResults.push(wideResult(result, wideProbes[side].legs[phase]));
        } else if (mode === 'csv') {
          const { changed, paths, batches } = probes[side].legs[phase];
          extra.push({ ...result, changed, paths, batches });
        } else results.push(result);
      }
    }
  }
  const probe = csvProbe
    ? probeSummary(probes, extra, (partial) => contrast(first, probes, extra, results, partial))
    : null;
  const wide = wideProbe
    ? probeSummary(wideProbes, wideResults, (partial) => wideSummary(first, wideProbes, wideResults, partial))
    : null;
  const table =
    (local ? 'surch local and unpublished image ID ' : 'surch ') +
    surch +
    ' revision ' +
    surchRevision +
    '\n\n' +
    resourceTable(results.map((r) => ({ ...r, usage: r.groups.engine }))) +
    '\n' +
    overhead([...results, ...extra, ...wideResults]) +
    (probe ? csvTable(probe) + probeStatusTable(probe) : '') +
    (wide ? wideTable(wide) + probeStatusTable(wide) : '') +
    (engineFaults.length ? [
      '',
      '## Engine faults during optional probes',
      '',
      '| Engine | Reason |',
      '|---|---|',
      ...engineFaults.map(({ engine, reason }) => '| ' + engine + ' | ' + reason + ' |'),
      '',
    ].join('\n') : '');
  const summary = {
    schema: 2,
    surchIdentity: identity,
    profile,
    speed,
    intervalMs,
    memoryIntervalMs,
    results,
    ...(probe && { csvProbe: probe }),
    ...(wide && { wideProbe: wide }),
    ...(engineFaults.length && { engineFaults }),
  };
  if (verify) {
    check(
      isDeepStrictEqual(load(dir, 'resources'), summary),
      'resource summary mismatch',
    );
    check(
      readFileSync(dir + '/resources.md', 'utf8') === table,
      'resource table mismatch',
    );
  } else {
    save(dir, 'resources', summary);
    writeFileSync(dir + '/resources.md', table, { flag: 'wx', mode: 0o600 });
  }
  return table;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [dir, action, ...args] = process.argv.slice(2);
  try {
    if (action === 'report' || action === 'verify')
      console.log(report(dir, args[0], action === 'verify'));
    else await run(dir, action, ...args);
  } catch (error) {
    // Never forward child output, raw paths or service errors to the log.
    const reason = probeEngineFaultReason(error) ?? (meterReasons.includes(error.message)
      ? error.message
      : ['ENOENT', 'EACCES', 'EPERM', 'EEXIST'].includes(error.code)
        ? error.code
        : 'invalid evidence');
    const mode = ['ingest', 'indexed', 'serve', 'wide'].includes(args[1])
      ? args[1]
      : 'report';
    console.error('phase measurement failed', mode, reason);
    process.exitCode = 1;
  }
}
