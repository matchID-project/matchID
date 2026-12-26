import { isDeepStrictEqual } from 'node:util';
import { check } from './reframe.mjs';
import { csvPhases } from './csv-probe.mjs';

const count = (n) => Number.isSafeInteger(n) && n >= 0;
export function csvUnits(probe, phase, scale = false) {
  const { shape, legs } = probe;
  const leg = legs[phase];
  const n =
    phase === 'csvAll'
      ? shape.items
      : phase === 'csvOther'
        ? shape.other
        : shape.zero;
  check(
    shape.batches === 22 &&
      shape.items === 1100 &&
      shape.itemsByBatch.length === 22 &&
      shape.itemsByBatch.every((x) => x === 50) &&
      shape.zeroByBatch.length === 22 &&
      shape.zeroByBatch.every((x) => count(x) && x > 0 && x < 50) &&
      shape.zeroByBatch.reduce((a, b) => a + b, 0) === shape.zero &&
      shape.other === 1100 - shape.zero,
  );
  check(
    (probe.sameMixed === 1 || (scale && probe.sameMixed === 0)) &&
      [0, 1].includes(probe.offlineMatch) &&
      leg.batches === 22 &&
      leg.items === n &&
      (leg.changed === null || (count(leg.changed) && leg.changed <= n)) &&
      (phase !== 'csvAll' || leg.changed === 0),
  );
  for (const key of ['paths', 'general', 'topkExactBool', 'fullScanFallback'])
    check(leg.paths[key] === null || count(leg.paths[key]));
  return { requests: n };
}

export function contrast(first, probes, results, base, partial = false) {
  const second = first === 'es' ? 'surch' : 'es';
  const { shape, offlineMatch } = probes[first].shape ? probes[first] : probes[second];
  if (!partial || (probes[first].shape && probes[second].shape)) check(
    isDeepStrictEqual(shape, probes[second].shape) &&
      probes[first].offlineMatch === probes[second].offlineMatch,
  );
  const differences = {};
  const cacheHits = { es: probes.es.cacheHits, surch: probes.surch.cacheHits };
  for (const hits of Object.values(cacheHits))
    for (const key of ['request', 'query'])
      check(hits[key] === null || count(hits[key]));
  const cacheConflict =
    cacheHits.es.query !== 0 ||
    cacheHits.es.request !== 0 ||
    cacheHits.surch.request > 0 ||
    cacheHits.surch.query > 0;
  for (const phase of csvPhases) {
    if (!probes[first].legs[phase] || !probes[second].legs[phase]) continue;
    const cross = probes[second].differences[phase];
    check(count(cross) && cross <= probes[first].legs[phase].items);
    differences[phase] = cross;
  }
  if (partial) return { ...(shape && { shape, offlineMatch }), differences, cacheHits, results };
  check(Object.values(probes).every((p) => csvPhases.every((phase) => p.legs[phase].changed !== null)));
  const cpu = (engine, phase) =>
    [...base, ...results].find((r) => r.engine === engine && r.phase === phase)
      .groups.engine.cpuSeconds;
  const gap = Object.fromEntries(
    ['B', ...csvPhases].map((p) => [p, cpu('surch', p) - cpu('es', p)]),
  );
  const splitChanged = Object.values(probes).reduce(
    (n, p) => n + p.legs.csvZero.changed + p.legs.csvOther.changed,
    0,
  );
  const dominantGroup =
    !offlineMatch ||
    cacheConflict ||
    splitChanged ||
    gap.B <= 0 ||
    gap.csvAll <= 0 ||
    gap.csvZero + gap.csvOther <= 0 ||
    gap.csvZero === gap.csvOther
      ? 'inconclusive'
      : gap.csvZero > gap.csvOther
        ? 'csvZero'
        : 'csvOther';
  return {
    shape,
    offlineMatch,
    differences,
    cacheHits,
    results,
    excessCpuSeconds: gap,
    splitResidualSeconds: gap.csvZero + gap.csvOther - gap.csvAll,
    zeroMinusOneSeconds: gap.csvZero - gap.csvOne,
    splitChanged,
    dominantGroup,
  };
}

export function csvTable(probe, failures = []) {
  const {
    shape,
    offlineMatch,
    results,
    differences,
    excessCpuSeconds: g,
  } = probe;
  const f = (x) => x.toFixed(3);
  const lines = [
    '',
    '## CSV probe after measured search',
    '',
    ...(shape ? ['The zero group has ' +
      shape.zero +
      ' searches. The other group has ' +
      shape.other +
      '. Offline set match = ' +
      offlineMatch +
      '.'] : []),
    'Each measured window uses 22 sequential _msearch calls. csvOne replays csvZero with only the local threshold set to 1. Changed counts compare ordered IDs, scores, sort values and totals with the same engine in csvAll. Cross counts compare the engines.',
    'Cache hits during the probe (query / request). ' +
      ['es', 'surch']
        .map(
          (k) =>
            k +
            ' ' +
            (probe.cacheHits[k].query ?? 'unknown') +
            ' / ' +
            (probe.cacheHits[k].request ?? 'unknown'),
        )
        .join(', ') +
      '.',
    '',
    '| Engine | Phase | Items | Wall s | CPU s | CPU ms/item | Mean cores | Throttled s | End MiB | Peak MiB | Items/s | Changed | Cross | Paths | General | Exact bool | Fallback |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of results) {
    const u = r.groups.engine,
      p = r.paths;
    lines.push(
      '| ' +
        [
          r.engine,
          r.phase,
          r.units.requests,
          f(r.wallSeconds),
          f(u.cpuSeconds),
          f(r.cpuSecondsPerUnit * 1000),
          f(u.meanCores),
          f(u.throttledSeconds),
          f(u.endMemory / 1048576),
          f(u.maxMemory / 1048576),
          f(r.perSecond.requests),
          r.changed,
          differences[r.phase],
          p.paths,
          p.general,
          p.topkExactBool,
          p.fullScanFallback,
        ]
          .map((x) => x ?? '—')
          .join(' | ') +
        ' |',
    );
  }
  for (const { engine, phase, reason } of failures)
    lines.push('| ' + [engine, phase, 'Failed (' + reason + ')', ...Array(13).fill('—')].join(' | ') + ' |');
  lines.push(
    '',
    'Peak is sampled memory.current. Missing path or fallback series are unknown. General does not establish how many records were read.',
    '',
  );
  if (g) lines.push(
    'Surch minus ES in CPU seconds. B ' +
      f(g.B) +
      ', direct all ' +
      f(g.csvAll) +
      ', zero ' +
      f(g.csvZero) +
      ', other ' +
      f(g.csvOther) +
      ', threshold one ' +
      f(g.csvOne) +
      '.',
    'Larger measured contribution = ' +
      probe.dominantGroup +
      '. Split minus direct excess = ' +
      f(probe.splitResidualSeconds) +
      ' s. Zero minus one excess = ' +
      f(probe.zeroMinusOneSeconds) +
      ' s.',
    'Compare B with direct all and the split residual before attributing the gap. Check changed and cross counts before considering the threshold control.',
    '',
  );
  return lines.join('\n');
}
