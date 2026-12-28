import { P, check, hash, digest } from './reframe.mjs';
import { controls, fixture, pages } from './contracts.mjs';
import { coverage } from './comparison.mjs';
import { code } from './evidence.mjs';
import { cacheDetected, repeatUncached } from './timed-search.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
export const classes = [...P.forms, 'id', 'scroll', 'csv', 'HEAD'];
export const regressions = ['F2', 'F7', 'F12', 'F9', 'F10', 'F11', 'F13'];
export const sizes = ['oracle', 'pressure'];
export const repeated = ['F6', 'F16', 'F17', 'csv'];
export const variants = (form) => (form === 'F16' ? 7 : form === 'F17' ? 5 : 2);
function contract(x) {
  const r = x.request ?? x;
  return Boolean(r.expected && equal(r.expected, r.observed));
}
export function sortProof(rows) {
  check(rows.length === 4);
  return controls.map(({ field, direction }, i) => {
    const r = rows[i];
    check(
      r.field === field &&
        r.direction === direction &&
        Number.isSafeInteger(r.delta) &&
        r.delta >= 0 &&
        typeof r.eligible === 'boolean' &&
        (!r.delta || r.eligible),
    );
    if (field === 'SEXE') check(r.delta > 0);
    return { field, direction, eligible: r.eligible, walk: r.delta > 0 };
  });
}
export function classify(form, cases) {
  const faults = cases.filter((x) => x.http !== 200 || x.errors !== 0);
  const compared = cases.filter((x) => ['PASS', 'FAIL'].includes(x.result));
  const bad =
    cases.some((x) => x.fixture === false) ||
    coverage(
      cases.length,
      cases.map((x) => x.result),
    ) === 'FAIL' ||
    (['F6', 'F16', 'F17', 'csv'].includes(form) &&
      cases.some((x) => x.result === 'FAIL'));
  return {
    form,
    planned: cases.length,
    attempted: cases.length,
    completed: cases.length - faults.length,
    compared: compared.length,
    errors: faults.map((x) => (Number.isInteger(x.http) ? x.http : 0)),
    status: bad
      ? 'WRONG'
      : faults.length
        ? 'UNSUPPORTED'
        : !cases.length ||
            compared.length !== cases.length ||
            cases.some((x) => !x.fixture || !contract(x))
          ? 'OPEN'
          : 'SUPPORTED',
  };
}
export function allowed(rows, exclusions, release) {
  return classes.filter((form) => {
    const group = rows.filter((r) => r.form === form);
    check(group.length && group.every((r) => r.status !== 'OPEN'));
    if (group.every((r) => r.status === 'SUPPORTED')) return true;
    check(
      exclusions.some(
        (x) =>
          x.form === form &&
          x.feature &&
          x.reason &&
          x.release === release &&
          hash(x.owner),
      ),
    );
    return false;
  });
}
export const negatives = [
  'missing-key',
  'nonadvancing-key',
  'missing-terminal',
  'unmapped-department',
];
// Read what the control observed. Each must fail in its own way, on a walk
// that is otherwise sound, or on an answer that is a success without a bucket.
function refused(control, x) {
  if (control === 'unmapped-department')
    return x?.http === 200 && x.errors === 0 && equal(x.buckets, []);
  const { ledger, n, format } = x ?? {};
  if (!Array.isArray(ledger) || !(n > 1000)) return false;
  const full = ledger.filter((p) => p.size > 0),
    keys = full.map((p) => p.after_key);
  const held = {
    'missing-key': keys.some((k) => !k),
    'nonadvancing-key': keys.some((k, i) => i && k && equal(k, keys[i - 1])),
    'missing-terminal': ledger.length > 0 && full.length === ledger.length,
  };
  if (negatives.slice(0, 3).some((k) => held[k] !== (k === control)))
    return false;
  try {
    pages(ledger, n, format);
    return false;
  } catch {
    return true;
  }
}
const percentile = (list, p) =>
  [...list].sort((a, b) => a - b)[Math.ceil(list.length * p) - 1];
export async function run(io, pins, exclusions = []) {
  const receipt = {
    pins,
    exclusions: [],
    matrix: [],
    rows: [],
    sorts: [],
    cache: [],
    negatives: [],
    latency: [],
    decision: 'NO-GO',
    full: 'deferred',
  };
  try {
    for (const x of exclusions)
      check(
        classes.includes(x.form) &&
          [x.feature, x.reason].every(
            (v) => typeof v === 'string' && code.test(v),
          ) &&
          hash(x.owner) &&
          x.release === pins.release &&
          Object.keys(x).length === 5,
      );
    receipt.exclusions = exclusions;
    let reset = async (engine, size) => {
      const r = await io.restart(engine, size);
      check(r.clean === true && equal(r.limits, P.limits));
    };
    check(io.context === 'kiri' && hash(pins.release));
    for (const size of [...sizes, ...(io.full ? ['full'] : [])]) {
      let source;
      for (const engine of ['ES', 'surch']) {
        const f = await io.restore(
          engine,
          size,
          size === 'full' ? undefined : fixture(size),
        );
        check(
          f.docs === { oracle: 3200, pressure: 2000000, full: P.docs }[size] &&
            hash(f.source) &&
            hash(f.snapshot) &&
            (!source || source === f.source) &&
            equal(f.limits, P.limits) &&
            f.clean === true,
        );
        source = f.source;
        if (engine === 'surch')
          receipt.sorts.push(sortProof(await io.controls()));
        for (const form of classes) {
          const cases = [];
          for (const positive of [true, false])
            for (let variant = 0; variant < variants(form); variant++) {
              const mode =
                form === 'F17'
                  ? [
                      'empty',
                      'json-single',
                      'csv-single',
                      'json-multi',
                      'csv-multi',
                    ][variant]
                  : form === 'F16' && variant === 6
                    ? 'size10000'
                    : 'standard';
              const entry = { size, engine, form, positive, variant, mode };
              try {
                const x = await io.probe({
                  size,
                  engine,
                  form,
                  positive,
                  variant,
                  mode,
                });
                if (form === 'F17') {
                  const { ledger, n, format } = x.pagination;
                  check(
                    format === (mode.startsWith('csv') ? 'csv' : 'json') &&
                      (mode === 'empty'
                        ? n === 0
                        : mode.endsWith('single')
                          ? n === 1
                          : n > 1000),
                  );
                  pages(ledger, n, format);
                }
                const matched = contract(x);
                cases.push(x);
                receipt.matrix.push({ ...entry, matched });
              } catch {
                // An attempt without an answer still belongs to the matrix.
                cases.push({ http: 0 });
                receipt.matrix.push({ ...entry, matched: false, threw: true });
                await reset(engine, size);
              }
            }
          receipt.rows.push({ size, engine, ...classify(form, cases) });
        }
        // The control enables the cache on this disposable fixture, then the
        // adapter restores the policy that every snapshot below reads back.
        for (const control of negatives) {
          const x = await io.negative(engine, size, control);
          check(refused(control, x));
          receipt.negatives.push({
            size,
            engine,
            control,
            pages: x.ledger?.length ?? null,
            buckets: x.buckets?.length ?? null,
          });
        }
        const name = engine.toLowerCase(),
          control = await io.cacheControl(engine, size);
        check(cacheDetected(name, control.before, control.after));
        for (const route of repeated) {
          const x = await repeatUncached(
            name,
            () => io.cacheSnapshot(engine, size),
            () => io.repeat({ size, engine, form: route }),
          );
          check(x.valid);
          receipt.cache.push({
            size,
            engine,
            route,
            control: true,
            calls: x.calls,
            request: x.request_cache_hit_delta,
            query: engine === 'ES' ? x.query_cache_hit_delta : null,
          });
        }
        await io.stop();
      }
      if (size === 'full') receipt.full = 'verified';
    }
    receipt.authorized = allowed(receipt.rows, exclusions, pins.release);
    for (const [kind, limit] of [
      ['negative', 3072],
      ['pressure', 224],
      ['fault', 1],
      ['recovery', 224],
      ['recovery', 3072],
    ]) {
      const r = await io.pressure(kind, limit, ['F7', 'F16', 'F17']);
      check(
        r.limit === limit * 1048576 &&
          r.cgroup === 10737418240 &&
          r.rejections === (kind === 'fault' ? 1 : 0) &&
          (kind === 'fault' ? r.http === 429 : r.correct === true) &&
          r.retries === 0,
      );
      if (kind === 'fault') await reset('surch', 'pressure');
    }
    receipt.pressure = true;
    const samples = Object.fromEntries(regressions.map((f) => [f, [[], []]]));
    for (let i = 0; i < 200; i++)
      for (const f of regressions)
        for (const side of [i % 2, 1 - (i % 2)]) {
          const v = await io.warm(['ES', 'surch'][side], f, i);
          check(
            v.ms > 0 &&
              Number.isFinite(v.ms) &&
              v.errors === 0 &&
              v.retries === 0,
          );
          samples[f][side].push(v);
        }
    for (const [j, form] of regressions.entries()) {
      const [e, s] = samples[form],
        p = j < 3 ? 0.5 : 0.95;
      const [es, surch] = [e, s].map((values) =>
        percentile(
          values.map((x) => x.ms),
          p,
        ),
      );
      check(e.every((v, i) => v.case === s[i].case && v.case !== undefined));
      check(new Set(e.map((v) => v.case)).size >= 2);
      receipt.latency.push({
        form,
        p,
        es,
        surch,
        n: e.length,
        distinct: new Set(e.map((x) => x.case)).size,
      });
    }
    if (receipt.latency.every((x) => x.surch / x.es <= 1.05))
      receipt.decision = 'GO';
  } catch {
    receipt.fault = receipt.pressure
      ? 'latency'
      : receipt.authorized
        ? 'pressure'
        : 'contract';
    receipt.decision = 'NO-GO';
  } finally {
    await io.stop();
  }
  return { ...receipt, id: digest(receipt) };
}
