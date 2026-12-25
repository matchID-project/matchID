import { digest, hash, check } from './reframe.mjs';
import {
  sizes,
  variants,
  classes,
  regressions,
  repeated,
  negatives,
  allowed,
} from './phase-0.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function verify(receipt, release, work = []) {
  const { id, ...r } = receipt;
  check(
    hash(release.receipt) &&
      id === digest(r) &&
      id === release.receipt &&
      digest(r.pins) === digest(release.pins) &&
      ['release', 'backend', 'mapping', 'ES', 'surch', 'plan'].every((k) =>
        hash(r.pins[k]),
      ),
  );
  check(
    r.decision === 'GO' &&
      r.pressure === true &&
      digest(r.exclusions) === digest(release.exclusions),
  );
  check(
    ['verified', 'deferred'].includes(r.full) &&
      (!release.full || release.full === r.full),
  );
  check(
    r.matrix.length === r.rows.reduce((n, x) => n + x.attempted, 0) &&
      new Set(
        r.matrix.map((x) =>
          [x.size, x.engine, x.form, x.positive, x.variant].join(),
        ),
      ).size === r.matrix.length &&
      r.matrix.every(
        (x) =>
          // A probe that threw has no contract to match. It can only belong to
          // a form that this receipt records as failed and its owner excludes.
          (x.matched === true && x.threw === undefined) ||
          (x.matched === false &&
            x.threw === true &&
            r.exclusions.some((e) => e.form === x.form) &&
            r.rows.some(
              (y) =>
                y.size === x.size &&
                y.engine === x.engine &&
                y.form === x.form &&
                ['WRONG', 'UNSUPPORTED'].includes(y.status),
            )),
      ),
  );
  const required = r.full === 'verified' ? [...sizes, 'full'] : sizes;
  check(
    r.rows.length === required.length * 2 * classes.length &&
      r.sorts.length === required.length,
  );
  for (const controls of r.sorts) {
    check(controls.length === 4);
    for (const field of ['SEXE', 'DATE_NAISSANCE_NORM'])
      for (const direction of ['asc', 'desc']) {
        check(
          controls.some(
            (c) =>
              c.field === field &&
              c.direction === direction &&
              typeof c.eligible === 'boolean' &&
              typeof c.walk === 'boolean' &&
              (!c.walk || c.eligible) &&
              (field !== 'SEXE' || c.walk),
          ),
        );
      }
  }
  check(r.negatives.length === required.length * 2 * negatives.length);
  for (const size of required)
    for (const engine of ['ES', 'surch'])
      for (const control of negatives)
        check(
          r.negatives.filter(
            (x) =>
              x.size === size &&
              x.engine === engine &&
              x.control === control &&
              (control === 'unmapped-department'
                ? x.buckets === 0
                : x.pages > 0),
          ).length === 1,
        );
  check(r.cache.length === required.length * 2 * repeated.length);
  for (const size of required)
    for (const engine of ['ES', 'surch'])
      for (const route of repeated)
        check(
          r.cache.filter(
            (x) =>
              x.size === size &&
              x.engine === engine &&
              x.route === route &&
              x.control === true &&
              x.calls >= 2 &&
              x.request === 0 &&
              x.query === (engine === 'ES' ? 0 : null),
          ).length === 1,
        );
  for (const size of required)
    for (const engine of ['ES', 'surch'])
      for (const form of classes) {
        const rows = r.rows.filter(
          (x) => x.form === form && x.size === size && x.engine === engine,
        );
        check(rows.length === 1);
        const x = rows[0];
        check(
          x.planned === variants(form) * 2 &&
            x.attempted === x.planned &&
            ['SUPPORTED', 'WRONG', 'UNSUPPORTED'].includes(x.status),
        );
        if (x.status === 'SUPPORTED')
          check(
            !x.errors.length &&
              x.completed === x.planned &&
              x.compared === x.planned,
          );
      }
  check(
    r.latency.length === 7 &&
      regressions.every((f, i) =>
        r.latency.some(
          (x) =>
            x.form === f &&
            x.n === 200 &&
            Number.isSafeInteger(x.distinct) &&
            x.distinct >= 2 &&
            x.distinct <= 200 &&
            Number.isFinite(x.es) &&
            Number.isFinite(x.surch) &&
            x.es > 0 &&
            x.surch > 0 &&
            x.p === (i < 3 ? 0.5 : 0.95) &&
            x.surch / x.es <= 1.05,
        ),
      ),
  );
  const set = allowed(r.rows, r.exclusions, r.pins.release);
  check(
    digest(set) === digest(r.authorized) && work.every((f) => set.includes(f)),
  );
  return set;
}
export function preflight(env = process.env) {
  const read = (file) => JSON.parse(readFileSync(file));
  const release = read(env.REFRAME_RELEASE);
  check(digest(release) === env.REFRAME_RELEASE_SHA);
  check(Array.isArray(release.work) && release.work.length > 0);
  return verify(read(env.REFRAME_RECEIPT), release, release.work);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const forms = preflight();
    if (process.argv[2] === '--verify') {
      process.stdout.write(JSON.stringify(forms) + '\n');
    } else throw Error();
  } catch {
    console.error('Reframe gated. No live dispatch.');
    process.exitCode = 2;
  }
}
