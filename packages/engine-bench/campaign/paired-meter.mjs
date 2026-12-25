// One host-side wrapper per Docker exec. Read cgroup files directly. Acknowledge
// both boundaries, including for sub-second work. Never parse application logs.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { check } from './reframe.mjs';
import { capture, memoryPoint, resolveRole } from './linux-counters.mjs';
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
const phases = (mode, arg, probe) =>
  ({
    ingest: ['indexing'],
    indexed: ['snapshot', 'restore'],
    wide: widePhases,
    serve:
      arg === '--terms'
        ? ['diagnostic']
        : ['U', 'B', 'M', ...(probe ? csvPhases : [])],
  })[mode];
const roles = (mode) =>
  mode === 'serve'
    ? ['engine', 'backend', 'redis', 'driver']
    : mode === 'wide'
      ? ['engine', 'driver']
      : ['engine', 'dataprep', 'driver'];

export async function supervise(child, expected, take, memory) {
  const events = createInterface({ input: child.stdout });
  const exit = once(child, 'close').catch(() => [null]);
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
  child.stdin.on('error', abort);
  try {
    for await (const line of events) {
      check(!failed && !receipt);
      if (line.startsWith('@start ')) {
        const name = line.slice(7);
        check(!active && expected[Object.keys(windows).length] === name);
        active = name;
        const samples = [await take(true)];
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
        active = null;
      } else {
        check(!active && expected.length === Object.keys(windows).length);
        receipt = JSON.parse(line);
        child.stdin.end();
        continue;
      }
      child.stdin.write('ok\n');
    }
    const [code] = await exit;
    if (failed) throw failed;
    check(
      code === 0 && !failed && !active && receipt,
      'incomplete measured command',
    );
    return { windows, receipt };
  } finally {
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
  wide: 'wide-probe',
};

async function run(dir, tag, side, mode, arg) {
  check(/^bench-[a-f0-9-]{36}$/.test(tag) && ['es', 'surch'].includes(side));
  const groups = Object.fromEntries(
    roles(mode).map((k) => [k, resolveRole(tag, k)]),
  );
  const program =
    mode === 'ingest'
      ? [groups.dataprep.id, 'node', '/bench/campaign/index-clock.mjs', arg]
      : [
          groups.driver.id,
          'node',
          '/bench/campaign/live-rehearsal.mjs',
          mode,
          side,
          arg,
        ];
  const runConfig = load(dir, 'run');
  if (mode === 'wide')
    check(
      runConfig.wideProbe === true &&
        runConfig.profile === 'sample' &&
        arg === '--u100',
    );
  const expected = phases(mode, arg, runConfig.csvProbe);
  const child = spawn('docker', ['exec', '-i', ...program], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const { windows, receipt } = await supervise(
    child,
    expected,
    (first) => capture(groups, first),
    () => memoryPoint(groups.engine),
  );
  for (const group of Object.values(groups)) group.verify();
  if (mode === 'indexed')
    receipt.wallMs = load(dir, side + '-clock').wallUs / 1000;
  save(dir, side + '-' + mode + '-samples', windows);
  save(dir, side + '-' + output[mode], receipt);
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
    ...rates(wallSeconds, units, usage.cpuSeconds),
  };
}

function overhead(results) {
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
    wideProbes = {};
  const identity = load(dir, 'surch-identity');
  check(
    /^sha256:[a-f0-9]{64}$/.test(identity.digest) &&
      /^sha256:[a-f0-9]{64}$/.test(identity.imageId) &&
      /^[0-9a-f]{64}$/.test(identity.containerId) &&
      identity.platform === 'linux/amd64' &&
      surch === 'ghcr.io/rhanka/surch@' + identity.digest &&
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
    if (csvProbe) probes[side] = search.csvProbe;
    if (wideProbe) wideProbes[side] = read('wide-probe');
    for (const mode of [
      'ingest',
      'indexed',
      'serve',
      ...(wideProbe ? ['wide'] : []),
    ]) {
      const raw = read(mode + '-samples');
      const expected = phases(mode, speed, csvProbe);
      check(Object.keys(raw).length === expected.length);
      for (const phase of expected) {
        const window = raw[phase];
        const units = {};
        if (mode === 'wide') {
          Object.assign(units, wideUnits(wideProbes[side].legs[phase], phase));
        } else if (mode !== 'serve') {
          units.docs = index.docs;
          if (phase === 'indexing') {
            check(window.wallUs >= clock.wallUs - 1);
            window.wallUs = clock.wallUs;
          }
        } else if (phase === 'diagnostic') {
          check(search.sourceRecords === index.docs);
          units.docs = search.sourceRecords;
        } else if (csvPhases.includes(phase)) {
          Object.assign(units, csvUnits(probes[side], phase));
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
        } else if (csvPhases.includes(phase)) {
          const { changed, paths, batches } = probes[side].legs[phase];
          extra.push({ ...result, changed, paths, batches });
        } else results.push(result);
      }
    }
  }
  const probe = csvProbe ? contrast(first, probes, extra, results) : null;
  const wide = wideProbe ? wideSummary(first, wideProbes, wideResults) : null;
  const table =
    'surch ' +
    surch +
    ' revision ' +
    surchRevision +
    '\n\n' +
    resourceTable(results.map((r) => ({ ...r, usage: r.groups.engine }))) +
    '\n' +
    overhead([...results, ...extra]) +
    (probe ? csvTable(probe) : '') +
    (wide ? wideTable(wide) : '');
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
    const safe = [
      'container state',
      'container changed',
      'surch image mismatch',
      'overlapping windows',
      'meter missing',
      'cgroup lookup',
      'counter unavailable',
      'process RSS unavailable',
      'empty process list',
      'swap or OOM',
      'incomplete measured command',
      'boundary skew',
      'missing resource counter',
      'missing wide probe measurement',
      'resource sampling gap',
      'resource counter reset',
      'resource summary mismatch',
      'resource table mismatch',
    ];
    const reason = safe.includes(error.message)
      ? error.message
      : ['ENOENT', 'EACCES', 'EPERM', 'EEXIST'].includes(error.code)
        ? error.code
        : 'invalid evidence';
    const mode = ['ingest', 'indexed', 'serve', 'wide'].includes(args[1])
      ? args[1]
      : 'report';
    console.error('phase measurement failed', mode, reason);
    process.exitCode = 1;
  }
}
