import { isDeepStrictEqual as eq } from 'node:util';
const rank = (h) => h.sort ?? h._score;
const valid = (h) =>
  typeof h._id === 'string' &&
  ((Array.isArray(h.sort) && h.sort.length) || Number.isFinite(h._score));
export function r1(
  e,
  s,
  { policy = 'exact', from = 0, repeat, proof, endCut = false } = {},
) {
  if (!e || !s || e.error || s.error || !repeat || !eq(e, repeat))
    return 'OPEN';
  if (
    !eq(e.total, s.total) ||
    !(policy === 'disabled'
      ? e.total == null
      : Number.isInteger(e.total?.value) &&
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
  return {
    ...body,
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
  !planned ||
  statuses.length !== planned ||
  statuses.some((s) => !['PASS', 'FAIL'].includes(s))
    ? 'OPEN'
    : statuses.filter((x) => x === 'PASS').length * 1000 >= 995 * planned
      ? 'PASS'
      : 'FAIL';
export function buckets(e, s) {
  return !!(
    e?.pages?.length &&
    eq(e.pages, s?.pages) &&
    eq(e.total, s.total) &&
    eq(
      Object.keys(e.cardinality ?? {}).sort(),
      Object.keys(s.cardinality ?? {}).sort(),
    ) &&
    Object.entries(e.cardinality ?? {}).every(
      ([k, n]) => n >= 0 && Math.abs(n - s.cardinality[k]) <= 0.02 * n,
    )
  );
}
export function business(expected, actual) {
  return (
    expected.length > 0 &&
    actual.length === expected.length &&
    [expected, actual].every((rows) =>
      rows.every((r, i) => r.ordinal === i + 1 && Array.isArray(r.candidates)),
    ) &&
    eq(expected, actual)
  );
}
