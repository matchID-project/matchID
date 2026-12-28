// Shared by the paired collector and the release's physical evidence checker.
// Times are monotonic seconds. cpuUs and throttled are cumulative microseconds.
import { check } from './reframe.mjs';

const number = (n) => Number.isFinite(n) && n >= 0;
const counter = (n) => Number.isSafeInteger(n) && n >= 0;

export function continuity(previous, c) {
  for (const key of ['faults', 'psi', 'io', 'periods', 'throttledPeriods']) {
    if (previous[key] == null && c[key] == null) continue;
    check(
      counter(previous[key]) && counter(c[key]) && c[key] >= previous[key],
      'resource counter reset',
    );
  }
  check(
    c.id === previous.id &&
      c.quota === previous.quota &&
      c.limit === previous.limit &&
      c.cpuUs >= previous.cpuUs &&
      c.throttled >= previous.throttled &&
      c.peak >= previous.peak,
    'resource counter reset',
  );
}

export function consumption(samples, role) {
  check(samples.length >= 2);
  const cores = [];
  let previous,
    first,
    last,
    maxGapSeconds = 0;
  let maxRss = 0,
    maxMemory = 0,
    maxAnon = 0,
    maxFile = 0;
  for (const sample of samples) {
    const c = sample[role];
    const t = c?.at ?? sample.t;
    check(c && c.id && number(t));
    for (const field of [
      'cpuUs',
      'throttled',
      'rss',
      'anon',
      'file',
      'memory',
      'peak',
    ])
      check(counter(c[field]), 'missing resource counter');
    check(c.memory > 0 && c.peak > 0);
    if (previous) {
      const dt = t - last;
      check(dt > 0 && dt <= 10, 'resource sampling gap');
      continuity(previous, c);
      cores.push((c.cpuUs - previous.cpuUs) / (dt * 1e6));
      maxGapSeconds = Math.max(maxGapSeconds, dt);
    } else first = t;
    last = t;
    previous = c;
    maxRss = Math.max(maxRss, c.rss);
    maxMemory = Math.max(maxMemory, c.memory);
    maxAnon = Math.max(maxAnon, c.anon);
    maxFile = Math.max(maxFile, c.file);
  }
  const a = samples[0][role],
    z = previous;
  const elapsedSeconds = last - first;
  const cpuSeconds = (z.cpuUs - a.cpuUs) / 1e6;
  const sorted = [...cores].sort((x, y) => x - y);
  const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return {
    cores,
    elapsedSeconds,
    maxGapSeconds,
    cpuSeconds,
    meanCores: cpuSeconds / elapsedSeconds,
    p50Cores: percentile(0.5),
    p95Cores: percentile(0.95),
    maxCores: percentile(1),
    throttledSeconds: (z.throttled - a.throttled) / 1e6,
    startMemory: a.memory,
    endMemory: z.memory,
    maxMemory,
    maxRss,
    maxAnon,
    maxFile,
    lifetimePeak: z.peak,
  };
}

// All rates use one window, including BOTH streams in mixed. Attribution of
// the whole engine's CPU to only one stream in M would be misleading.
export function rates(seconds, units, cpuSeconds) {
  check(number(seconds) && seconds > 0 && number(cpuSeconds));
  const entries = Object.entries(units);
  check(entries.length > 0);
  const perSecond = {};
  for (const [key, count] of entries) {
    check(
      ['docs', 'requests', 'searches', 'rows'].includes(key) && counter(count),
    );
    perSecond[key] = count / seconds;
  }
  const unit = units.docs ? 'docs' : units.requests ? 'requests' : 'rows';
  check(units[unit] > 0);
  const single = !(units.rows && units.requests);
  return {
    units,
    perSecond,
    ...(single && {
      cpuUnit: unit,
      cpuSecondsPerUnit: cpuSeconds / units[unit],
    }),
  };
}

const fixed = (x) => (x == null ? '—' : x.toFixed(3));
const mib = (x) => fixed(x / 1048576);
export function resourceTable(rows, failures = []) {
  const table = [
    '## Engine resources and completed work',
    '',
    'Wall time sets the rate denominator. CPU time and mean cores cover the counter window. Mixed rates share the full phase wall time.',
    '',
    '| Engine | Phase | Wall s | Counter s | CPU s | Mean cores | Throttled s | End MiB | Phase max MiB | Lifetime peak MiB | RSS max MiB | Docs/s | Requests/s | Searches/s | Rows/s |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const {
    engine,
    phase,
    slot,
    writers,
    wallSeconds,
    usage: u,
    perSecond: r,
  } of rows) {
    check(
      ['es', 'ES', 'surch'].includes(engine) &&
        [
          'indexing',
          'snapshot',
          'restore',
          'U',
          'B',
          'M',
          'diagnostic',
          'scale',
        ].includes(phase),
    );
    table.push(
      '| ' +
        [
          engine,
          [phase, slot, writers && writers + ' writers']
            .filter(Boolean)
            .join(' '),
          fixed(wallSeconds),
          fixed(u.elapsedSeconds),
          fixed(u.cpuSeconds),
          fixed(u.meanCores),
          fixed(u.throttledSeconds),
          mib(u.endMemory),
          mib(u.maxMemory),
          mib(u.lifetimePeak),
          mib(u.maxRss),
          ...['docs', 'requests', 'searches', 'rows'].map((k) => fixed(r[k])),
        ].join(' | ') +
        ' |',
    );
  }
  for (const { engine, phase, pass, reason } of failures) {
    const label = pass ? phase + ' (pass ' + pass + ')' : phase;
    table.push('| ' + [engine, label, 'Failed (' + reason + ')', ...Array(12).fill('—')].join(' | ') + ' |');
  }
  table.push(
    '',
    'U is unitary, B is bulk and M is mixed. End and phase maximum use sampled memory.current. Lifetime peak is memory.peak since container creation. RSS sums processes and can double-count shared pages.',
    '',
    'Storage rates count the documents represented by the snapshot or restore. Searches are a subset of interactive requests. Rows count completed CSV inputs.',
    '',
  );
  return table.join('\n');
}
