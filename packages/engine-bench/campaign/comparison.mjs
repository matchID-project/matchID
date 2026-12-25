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
    [e, s, repeat].some(
      (x) =>
        !x || x.error || x.timed_out || (x._shards && x._shards.failed !== 0),
    ) ||
    !Array.isArray(e.hits) ||
    !Array.isArray(repeat.hits) ||
    e.hits.length !== repeat.hits.length ||
    !eq(e.total ?? null, repeat.total ?? null) ||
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
      return { ...p, size: p.buckets.length };
    });
    pages(ledger, n, x.format ?? 'csv');
    return true;
  } catch {
    return false;
  }
}
export function buckets(e, s) {
  return !!(
    ordered(e) &&
    ordered(s) &&
    eq(e.pages, s?.pages) &&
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
