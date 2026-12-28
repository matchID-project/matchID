import { pages } from './contracts.mjs';
import { isDeepStrictEqual as eq } from 'node:util';
const rank = (h) => h.sort ?? h._score;
const valid = (h) =>
  h &&
  typeof h._id === 'string' &&
  ((Array.isArray(h.sort) && h.sort.length) || Number.isFinite(h._score));
export function r1(
  e,
  s,
  { policy = 'exact', from = 0, repeat, proof, endCut = false } = {},
) {
  if (
    !['exact', 'disabled', 'default'].includes(policy) ||
    !Number.isSafeInteger(from) ||
    from < 0 ||
    [e, s, repeat].some(
      (x) =>
        !x || x.error || x.timed_out || (x._shards && x._shards.failed !== 0),
    ) ||
    !Array.isArray(e.hits) ||
    !Array.isArray(repeat.hits) ||
    e.hits.length !== repeat.hits.length ||
    !eq(e.total ?? null, repeat.total ?? null) ||
    [e, repeat].some(
      (x) => new Set(x.hits.map((h) => h?._id)).size !== x.hits.length,
    ) ||
    !e.hits.every(
      (x, i) =>
        valid(x) &&
        valid(repeat.hits[i]) &&
        eq(rank(x), rank(repeat.hits[i])) &&
        repeat.hits.some(
          (y) => valid(y) && x._id === y._id && eq(rank(x), rank(y)),
        ),
    )
  )
    return 'OPEN';
  if (
    !eq(e.total ?? null, s.total ?? null) ||
    !(policy === 'disabled'
      ? e.total == null
      : Number.isSafeInteger(e.total?.value) &&
        e.total.value >= 0 &&
        (e.total.relation === 'eq' ||
          (policy === 'default' && e.total.relation === 'gte')))
  )
    return 'FAIL';
  const a = e.hits,
    b = s.hits;
  if (
    ![a, b].every(
      (x) =>
        Array.isArray(x) &&
        x.every(valid) &&
        new Set(x.map((h) => h._id)).size === x.length,
    ) ||
    a.length !== b.length
  )
    return 'FAIL';
  let open = false;
  for (let i = 0; i < a.length; i++) {
    const key = rank(a[i]),
      id = b[i]._id;
    if (!eq(key, rank(b[i]))) return 'FAIL';
    const present = a.find((h) => h._id === id);
    if (present) {
      if (!eq(key, rank(present))) return 'FAIL';
      continue;
    }
    const start = from > 0 && eq(key, rank(a[0])),
      end =
        eq(key, rank(a.at(-1))) &&
        (e.total?.relation === 'eq' ? from + a.length < e.total.value : endCut);
    if (!start && !end) return 'FAIL';
    if (!proof?.has(id)) open = true;
    else if (!eq(proof.get(id), key)) return 'FAIL';
  }
  return open ? 'OPEN' : 'PASS';
}
export function tieQuery(body, ids) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((x) => typeof x === 'string' && x)
  )
    throw Error('tie ids');
  const { scroll, scroll_id, aggs, aggregations, search_after, ...query } =
    body;
  return {
    ...query,
    from: 0,
    size: ids.length,
    query: {
      bool: {
        must: [body.query ?? { match_all: {} }],
        filter: [{ ids: { values: ids } }],
      },
    },
  };
}
export const coverage = (planned, statuses) =>
  !Number.isSafeInteger(planned) ||
  planned <= 0 ||
  !Array.isArray(statuses) ||
  statuses.length !== planned ||
  statuses.some((s) => !['PASS', 'FAIL'].includes(s))
    ? 'OPEN'
    : statuses.filter((x) => x === 'PASS').length * 1000 >= 995 * planned
      ? 'PASS'
      : 'FAIL';
function ordered(x) {
  try {
    let n = 0,
      prior;
    const ledger = x.pages.map((p) => {
      for (const { key, doc_count } of p.buckets) {
        if (
          !Number.isSafeInteger(doc_count) ||
          doc_count < 1 ||
          !['firstName', 'lastName'].every((k) => typeof key[k] === 'string') ||
          (prior &&
            !(
              key.lastName > prior.lastName ||
              (key.lastName === prior.lastName &&
                key.firstName > prior.firstName)
            ))
        )
          throw Error();
        prior = key;
        n++;
      }
      if (p.buckets.length && !eq(p.after_key, prior)) throw Error();
      return { ...p, size: p.buckets.length };
    });
    pages(ledger, n, x.format ?? 'csv');
    return true;
  } catch {
    return false;
  }
}
const integer = (n, least = 0) => Number.isSafeInteger(n) && n >= least;
// F6. Months ascend, the first day is spelled yyyyMMdd and gaps may count zero.
function histogram(x) {
  return (
    Array.isArray(x?.buckets) &&
    x.buckets.every((b, i) => {
      if (!Number.isSafeInteger(b?.key) || !integer(b.doc_count)) return false;
      const date = new Date(b.key);
      return (
        !Number.isNaN(date.getTime()) &&
        /^\d{6}01$/.test(b.key_as_string) &&
        date.toISOString() ===
          b.key_as_string.replace(/(....)(..)(..)/, '$1-$2-$3') +
            'T00:00:00.000Z' &&
        (!i || b.key > x.buckets[i - 1].key)
      );
    })
  );
}
// F16. Counts descend, equal counts order by key, one shard has no error.
function terms(x) {
  return (
    Array.isArray(x?.buckets) &&
    integer(x.sum_other_doc_count) &&
    x.doc_count_error_upper_bound === 0 &&
    x.buckets.every((b, i) => {
      const prior = x.buckets[i - 1];
      return (
        (typeof b?.key === 'string' || Number.isSafeInteger(b?.key)) &&
        integer(b.doc_count, 1) &&
        (!i ||
          (typeof b.key === typeof prior.key &&
            (b.doc_count < prior.doc_count ||
              (b.doc_count === prior.doc_count && b.key > prior.key))))
      );
    }) &&
    new Set(x.buckets.map((b) => b.key)).size === x.buckets.length
  );
}
export function buckets(e, s, form = 'F17') {
  if (form === 'F6')
    return histogram(e) && histogram(s) && eq(e.buckets, s.buckets);
  if (form === 'F16')
    return (
      terms(e) &&
      terms(s) &&
      eq(e.buckets, s.buckets) &&
      e.sum_other_doc_count === s.sum_other_doc_count
    );
  return !!(
    form === 'F17' &&
    ordered(e) &&
    ordered(s) &&
    e.format === s.format &&
    eq(e.pages, s.pages) &&
    eq(e.total, s.total) &&
    eq(
      Object.keys(e.cardinality ?? {}).sort(),
      Object.keys(s.cardinality ?? {}).sort(),
    ) &&
    Object.entries(e.cardinality ?? {}).every(
      ([k, n]) =>
        Number.isSafeInteger(n) &&
        Number.isSafeInteger(s.cardinality[k]) &&
        s.cardinality[k] >= 0 &&
        n >= 0 &&
        Math.abs(n - s.cardinality[k]) <= 0.02 * n,
    )
  );
}
export function business(expected, actual) {
  return (
    Array.isArray(expected) &&
    Array.isArray(actual) &&
    expected.length > 0 &&
    actual.length === expected.length &&
    [expected, actual].every((rows) =>
      rows.every((r, i) => r?.ordinal === i + 1 && Array.isArray(r.candidates)),
    ) &&
    eq(expected, actual)
  );
}
