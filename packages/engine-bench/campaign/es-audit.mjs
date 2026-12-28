import { artifact } from './evidence.mjs';
import { join } from 'node:path';
import { P, digest, hash, check, sha } from './reframe.mjs';
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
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
  if (
    Number.isFinite(t.lastNegative) &&
    t.lastNegative >= 0 &&
    t.lastNegative <= t.wall
  )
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
      t.wall -
        t.error -
        ['checks', 'sleep', 'stats', 'counts', 'scheduling'].reduce(
          (a, k) => a + t.interval[k],
          0,
        ),
    );
  if (
    Number.isFinite(t.log) &&
    hash(t.containmentProof) &&
    t.log > 0 &&
    t.log <= t.wall
  )
    return Math.max(0, t.log - t.error);
  return null;
}
const exported = [
  'archive',
  'manifest',
  'logs',
  'settings',
  'counts',
  'inventory',
];
// The ledger holds the only proof that this claim was granted once.
function granted(prior, claim, ledger) {
  try {
    return equal(
      JSON.parse(readFileSync(join(ledger, prior.id + '.claim'))),
      claim,
    );
  } catch {
    return false;
  }
}
function inspect(trace, pins, ledger) {
  const replacement = pins.run === 'E-new';
  const t = trace ?? {},
    checks = {};
  for (const k of exported)
    checks[k] =
      hash(pins.artifacts?.[k]) &&
      pins.artifacts[k] === t.artifacts?.[k] &&
      // One file cannot stand for two of the six exports.
      exported.every((x) => x === k || pins.artifacts[x] !== pins.artifacts[k]);
  checks.reviewer = hash(pins.reviewer);
  try {
    checks.monthly = monthly(pins.files, pins.deps) === pins.root;
  } catch {
    checks.monthly = false;
  }
  checks.identity =
    (replacement
      ? t.run === 'E-new' &&
        closedFailure(pins.prior) &&
        pins.prior.root === pins.root &&
        pins.claim?.id === t.claim &&
        digest(reservation(pins.prior)) === t.claim &&
        granted(pins.prior, pins.claim, ledger)
      : t.run === 'E21') &&
    hash(pins.root) &&
    pins.root === t.root &&
    ['engine', 'producer'].every((k) =>
      ['platform', 'config'].every(
        (d) => hash(t[k]?.[d]) && t[k][d] === pins[k]?.[d],
      ),
    );
  checks.clock =
    t.continuous === true &&
    Number.isFinite(t.startMs) &&
    Number.isFinite(t.endMs) &&
    (t.endMs - t.startMs) / 1000 === t.wall &&
    (replacement ? t.wall > 0 && t.wall <= 840 : t.wall === 690.758) &&
    Number.isFinite(t.log) &&
    t.log > 0 &&
    t.log <= t.wall &&
    t.terminal === 'success';
  checks.recipe =
    conforms(t.settings) &&
    t.lost === 0 &&
    t.failed === 0 &&
    t.heap === 62000 &&
    t.xms === 62000 &&
    t.translog === 'request' &&
    Number.isSafeInteger(t.retries) &&
    t.retries >= 0 &&
    t.retries === t.recovered &&
    t.oom === 0;
  checks.count =
    t.refreshed === true &&
    t.quiet === true &&
    Array.isArray(t.counts) &&
    ((t.counts.length >= 2 &&
      t.counts.at(-1)?.time - t.counts[0]?.time >= 30) ||
      (t.counts.length >= 1 &&
        t.flushed === true &&
        hash(t.reopenProof) &&
        t.reopenProof === pins.reopenProof)) &&
    t.counts.every(
      (c, i) =>
        Number.isFinite(c?.time) &&
        c.time >= 0 &&
        c.docs === P.docs &&
        c.shards === 1 &&
        (!i || c.time > t.counts[i - 1].time),
    );
  checks.isolation =
    t.host === 'PRO2-L' &&
    t.coverage === true &&
    Array.isArray(t.engines) &&
    t.engines.length === 1 &&
    t.engines.join() === 'ES';
  return checks;
}
// Each reason names what the trace itself must show. Bad pins show nothing.
const shown = {
  lost: (t, checks) => exported.some((k) => !hash(t?.artifacts?.[k])),
  corrupt: (t, checks) =>
    Boolean(t) &&
    (!checks.clock ||
      exported.some((k) => hash(t.artifacts?.[k]) && !checks[k])),
  incompatible: (t, checks) =>
    exported.every((k) => checks[k]) &&
    !['identity', 'recipe', 'count', 'isolation'].every((k) => checks[k]),
};
// What a reviewer signs off: this trace, this root and these failed checks.
export function failureEvidence(trace, pins, reason) {
  const checks = inspect(trace, pins);
  return digest({
    run: 'E21',
    reason,
    root: pins.root,
    trace: digest(trace ?? null),
    failed: Object.keys(checks).filter((k) => !checks[k]),
  });
}
export function audit(trace, pins, ledger = process.env.REFRAME_LEDGER) {
  const replacement = pins.run === 'E-new';
  const t = trace ?? {},
    checks = inspect(trace, pins, ledger);
  const pass =
    Object.values(checks).every(Boolean) &&
    hash(pins.handoff) &&
    digest(t) === pins.handoff;
  const f = pins.failure,
    closed =
      !replacement &&
      !pass &&
      checks.reviewer &&
      checks.monthly &&
      hash(pins.root) &&
      f?.run === 'E21' &&
      f.reconciled === true &&
      hash(f.proof) &&
      Object.hasOwn(shown, f.reason) &&
      shown[f.reason](trace, checks) &&
      f.evidence === failureEvidence(trace, pins, f.reason);
  const receipt = {
    run: replacement ? 'E-new' : 'E21',
    ...(replacement ? { claim: hash(t.claim) ? t.claim : null } : {}),
    reviewer: checks.reviewer ? pins.reviewer : null,
    details: Object.fromEntries(
      Object.entries(checks).map(([k, v]) => [
        k,
        {
          observed: Boolean(v),
          expected: true,
          reason: v ? 'verified' : 'missing-or-mismatch',
        },
      ]),
    ),
    checks,
    status: pass ? 'PASS' : closed ? 'FAIL' : 'OPEN',
    failure: closed
      ? {
          run: f.run,
          proof: f.proof,
          reconciled: true,
          reason: f.reason,
          evidence: f.evidence,
        }
      : null,
    wall: pass ? t.wall : null,
    L: pass ? lower(t) : null,
    root: hash(pins.root) ? pins.root : null,
    engine: pass
      ? { platform: t.engine.platform, config: t.engine.config }
      : null,
    handoff: hash(pins.handoff) ? pins.handoff : null,
  };
  return { ...receipt, id: digest(receipt) };
}
export function verifiedReference(ref) {
  if (!ref) return false;
  const { id, ...body } = ref;
  return (
    id === digest(body) &&
    hash(ref.reviewer) &&
    ref.checks?.monthly === true &&
    ref.status === 'PASS' &&
    (ref.run === 'E21'
      ? ref.wall === 690.758
      : ref.run === 'E-new' &&
        hash(ref.claim) &&
        Number.isFinite(ref.wall) &&
        ref.wall > 0 &&
        ref.wall <= 840) &&
    hash(ref.root) &&
    hash(ref.handoff) &&
    hash(ref.engine?.platform) &&
    hash(ref.engine.config) &&
    [
      ...exported,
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
    g.engine?.platform === ref.engine.platform &&
    g.engine.config === ref.engine.config &&
    hash(g.generation) &&
    hash(g.inventory) &&
    g.count === P.docs &&
    g.shards === 1 &&
    g.immutable === true
  );
}
export function closedFailure(ref) {
  if (!ref) return false;
  const { id, ...body } = ref,
    f = body.failure;
  return (
    digest(body) === id &&
    body.run === 'E21' &&
    body.status === 'FAIL' &&
    hash(body.root) &&
    hash(body.reviewer) &&
    f?.run === 'E21' &&
    f.reconciled === true &&
    hash(f.proof) &&
    hash(f.evidence) &&
    ['corrupt', 'lost', 'incompatible'].includes(f.reason)
  );
}
function reservation(ref) {
  return {
    run: 'E-new',
    audit: ref.id,
    root: ref.root,
    snapshot: 'snap/E-new/' + ref.id,
  };
}
export const replacementClaim = (ref) => digest(reservation(ref));
export function claim(ref, file, ledger = process.env.REFRAME_LEDGER) {
  check(closedFailure(ref));
  const body = reservation(ref),
    result = { ...body, id: digest(body) };
  const line = JSON.stringify(result),
    options = { flag: 'wx', mode: 0o600, flush: true };
  // The link into the ledger comes last and is atomic. A failure before it
  // leaves the only claim available. A failure on it withdraws the output.
  writeFileSync(file, line, options);
  const draft = join(ledger, '.' + randomUUID());
  try {
    writeFileSync(draft, line, options);
    // One canonical slot regardless of the output filename.
    linkSync(draft, join(ledger, ref.id + '.claim'));
  } catch (e) {
    rmSync(file);
    throw e;
  } finally {
    rmSync(draft, { force: true });
  }
  return result;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [, , file, pinFile, out] = process.argv;
    // Missing or malformed evidence is OPEN. Any other fault is the operator's.
    const read = (f) => {
      try {
        return JSON.parse(readFileSync(f)) ?? undefined;
      } catch (e) {
        if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      }
    };
    let t = read(file);
    const pins = read(pinFile) ?? {};
    if (t) {
      const observed = {};
      for (const name of exported)
        try {
          if (pins.paths?.[name])
            observed[name] = sha(readFileSync(pins.paths[name]));
        } catch (e) {
          if (!['ENOENT', 'EACCES'].includes(e.code)) throw e;
        }
      // The files decide. A trace that disagrees no longer has its handoff.
      if (!exported.every((k) => t.artifacts?.[k] === observed[k]))
        t = { ...t, artifacts: observed };
    }
    writeFileSync(out, artifact('es-audit.json', audit(t, pins)), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch {
    console.error('Audit unreadable');
    process.exitCode = 2;
  }
}
