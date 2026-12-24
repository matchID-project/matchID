import { P, digest, hash, check, sha } from './reframe.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function monthly(files, deps) {
  check(
    files.length === P.files &&
      new Set(files.map((f) => f.path)).size === P.files &&
      files.every(
        (f) =>
          f.path &&
          hash(f.sha) &&
          Number.isSafeInteger(f.bytes) &&
          f.bytes >= 0,
      ) &&
      files.reduce((a, f) => a + f.bytes, 0) === P.bytes,
  );
  return digest([
    files.map((f) => [f.path, f.bytes, f.sha]),
    [
      'filter',
      'selection',
      'opposition',
      'recipe',
      'dataset',
      'connector',
      'mapping',
      'transform',
    ].map((k) => {
      check(hash(deps[k]));
      return deps[k];
    }),
  ]);
}
export const monthlySettings = {
  loader: 'deces_dataprep',
  threads: 30,
  recipeThreads: 32,
  queue: 34,
  chunk: 75000,
  bulk: 500,
  tries: 3,
  timeout: 10,
  refresh: '30s',
  replicas: 0,
  primaries: 1,
  quota: false,
};
export const conforms = (s) =>
  Object.entries(monthlySettings).every(([k, v]) => s?.[k] === v);
export function lower(t) {
  if (!(t.error >= 0 && Number.isFinite(t.error))) return null;
  if (t.lastNegative >= 0 && t.lastNegative <= t.wall)
    return Math.max(0, t.lastNegative - t.error);
  if (
    t.interval &&
    ['checks', 'sleep', 'stats', 'counts', 'scheduling'].every(
      (k) => Number.isFinite(t.interval[k]) && t.interval[k] >= 0,
    ) &&
    t.interval.sleep >= 5 &&
    hash(t.intervalProof)
  )
    return Math.max(
      0,
      t.wall - t.error - Object.values(t.interval).reduce((a, b) => a + b, 0),
    );
  if (hash(t.containmentProof) && t.log > 0 && t.log <= t.wall)
    return Math.max(0, t.log - t.error);
  return null;
}
export function audit(trace, pins) {
  const t = trace ?? {},
    checks = {};
  for (const k of [
    'archive',
    'manifest',
    'logs',
    'settings',
    'counts',
    'inventory',
  ])
    checks[k] =
      hash(pins.artifacts?.[k]) && pins.artifacts[k] === t.artifacts?.[k];
  checks.identity =
    t.run === 'E21' &&
    hash(pins.root) &&
    pins.root === t.root &&
    ['engine', 'producer'].every((k) =>
      ['platform', 'config'].every(
        (d) => hash(t[k]?.[d]) && t[k][d] === pins[k]?.[d],
      ),
    );
  checks.clock =
    t.continuous === true &&
    t.endMs - t.startMs === 690758 &&
    t.wall === 690.758 &&
    t.log > 0 &&
    t.terminal === 'success';
  checks.recipe =
    conforms(t.settings) && t.lost === 0 && t.failed === 0 && t.heap === 62000;
  checks.count =
    t.refreshed === true &&
    t.quiet === true &&
    t.counts?.length >= 2 &&
    t.counts.every(
      (c, i) =>
        c.docs === P.docs &&
        c.shards === 1 &&
        (!i || c.time > t.counts[i - 1].time),
    );
  checks.isolation =
    t.host === 'PRO2-L' && t.coverage === true && t.engines?.join() === 'ES';
  const pass =
    Object.values(checks).every(Boolean) &&
    hash(pins.handoff) &&
    digest(t) === pins.handoff;
  const f = pins.failure,
    closed =
      !pass &&
      f?.run === 'E21' &&
      f.reconciled === true &&
      hash(f.proof) &&
      ['corrupt', 'incompatible', 'lost'].includes(f.reason);
  const receipt = {
    run: 'E21',
    reviewer: pins.reviewer,
    checks,
    status: pass ? 'PASS' : closed ? 'FAIL' : 'OPEN',
    failure: closed ? f : null,
    wall: pass ? t.wall : null,
    L: pass ? lower(t) : null,
    root: pins.root,
    handoff: pins.handoff,
  };
  return { ...receipt, id: digest(receipt) };
}
export function verifiedReference(ref) {
  if (!ref) return false;
  const { id, ...body } = ref;
  return (
    id === digest(body) &&
    ref.run === 'E21' &&
    ref.status === 'PASS' &&
    ref.wall === 690.758 &&
    hash(ref.root) &&
    hash(ref.handoff) &&
    [
      'archive',
      'manifest',
      'settings',
      'logs',
      'counts',
      'inventory',
      'identity',
      'clock',
      'recipe',
      'count',
      'isolation',
    ].every((k) => ref.checks?.[k] === true)
  );
}
export function generation(g, ref) {
  return !!(
    g &&
    verifiedReference(ref) &&
    g.run === ref.run &&
    g.root === ref.root &&
    hash(g.generation) &&
    hash(g.inventory) &&
    g.count === P.docs &&
    g.shards === 1 &&
    g.immutable === true
  );
}
export function claim(ref, file) {
  check(
    ref.status === 'FAIL' && ref.failure?.reconciled && hash(ref.failure.proof),
  );
  writeFileSync(file, ref.id, { flag: 'wx', mode: 0o600 });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , file, pinFile, out] = process.argv;
  const read = (f) => JSON.parse(readFileSync(f));
  let t;
  try {
    t = read(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const pins = read(pinFile);
  if (t) {
    const observed = {};
    for (const name of [
      'archive',
      'manifest',
      'settings',
      'logs',
      'counts',
      'inventory',
    ]) {
      try {
        if (pins.paths?.[name])
          observed[name] = sha(readFileSync(pins.paths[name]));
      } catch (e) {
        if (!['ENOENT', 'EACCES'].includes(e.code)) throw e;
      }
    }
    if (
      Object.keys(observed).some((k) => t.artifacts?.[k] !== observed[k]) ||
      Object.keys(observed).length !== 6
    )
      t = undefined;
  }
  writeFileSync(out, JSON.stringify(audit(t, pins)), { flag: 'wx' });
}
