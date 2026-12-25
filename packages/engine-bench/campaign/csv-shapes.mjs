// A request is one metadata/body pair, never a whole _msearch envelope.
// Only fixed labels and counts leave this module's public summaries.
import { check, digest } from './reframe.mjs';

const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const zeroGroup = (b) =>
  !!(
    b &&
    list(b.should).length &&
    [0, '0'].includes(b.minimum_should_match) &&
    !list(b.must).length &&
    !list(b.filter).length
  );
// The advanced block supplied by the frozen backend. Check the whole path
// instead of inferring an unconstrained ancestor from a nested zero alone.
function withEmptyPeer(query) {
  const outer = query.bool;
  if (list(outer?.must).length !== 1 || list(outer.filter).length) return false;
  const parent = list(outer.must)[0]?.function_score?.query?.bool;
  if (list(parent?.must).length !== 2 || list(parent.filter).length)
    return false;
  const [block, peer] = list(parent.must).map((q) => q.bool);
  return (
    block?.minimum_should_match === 1 &&
    list(block.should).some((x) => zeroGroup(x.bool)) &&
    !list(block.must).length &&
    !list(block.filter).length &&
    peer &&
    Object.keys(peer).length === 1 &&
    Array.isArray(peer.should) &&
    !peer.should.length
  );
}
export function classify(body, requireOne = false) {
  check(body?.query && typeof body.query === 'object');
  const emptyPeer = Boolean(withEmptyPeer(body.query));
  let groups = 0,
    literal = 0,
    single = 0,
    empty = 0,
    fuzzy = false,
    hasFilter = false,
    zeroFuzzy = false;
  function walk(q) {
    if (!q || typeof q !== 'object') return false;
    let fuzz = Boolean(q.fuzzy || (q.fuzziness && q.fuzziness !== '0'));
    for (const child of Object.values(q)) if (walk(child)) fuzz = true;
    if (q.bool) {
      const b = q.bool;
      const should = list(b.should);
      if (list(b.filter).length) hasFilter = true;
      if (
        !should.length &&
        !list(b.must).length &&
        !list(b.filter).length &&
        !list(b.must_not).length
      )
        empty++;
      if (zeroGroup(b)) {
        groups++;
        if (requireOne) b.minimum_should_match = 1;
        if (!Object.hasOwn(b, 'must') && !Object.hasOwn(b, 'filter')) literal++;
        if (should.length === 1) single++;
        if (fuzz) zeroFuzzy = true;
      }
    }
    return fuzz;
  }
  fuzzy = walk(body.query);
  const aggregation = Boolean(body.aggs || body.aggregations);
  const nonScoreSort = list(body.sort).some((s) =>
    typeof s === 'string'
      ? s.split(':')[0] !== '_score'
      : Object.keys(s).some((k) => k !== '_score'),
  );
  return {
    zero: groups > 0,
    groups,
    literal: literal > 0,
    single: single > 0,
    empty: empty > 0,
    emptyPeer,
    hasFilter,
    fuzzy,
    zeroFuzzy,
    scoreSort: !nonScoreSort && list(body.sort).length > 0,
    aggregation,
    nonScoreSort,
    either: aggregation || nonScoreSort,
    sourceFilter: Array.isArray(body._source),
    docValues: Boolean(body.docvalue_fields),
    window20: body.size === 20 && (body.from ?? 0) === 0,
  };
}

export function summarize(batches) {
  check(batches.length === 22);
  const all = {
    batches: batches.length,
    items: 0,
    itemsByBatch: [],
    zeroByBatch: [],
    decodedBytes: 0,
  };
  for (const batch of batches) {
    check(batch.length === 100);
    let zero = 0;
    for (let i = 0; i < batch.length; i += 2) {
      const header = batch[i],
        body = batch[i + 1];
      check(
        header.index === 'deces-rehearsal' && Object.keys(header).length === 1,
      );
      const c = classify(body);
      all.items++;
      zero += Number(c.zero);
      for (const [k, v] of Object.entries(c))
        all[k] = (all[k] ?? 0) + Number(v);
      all.zeroWithEmptyBool =
        (all.zeroWithEmptyBool ?? 0) + Number(c.zero && c.empty);
      all.zeroWithFilter =
        (all.zeroWithFilter ?? 0) + Number(c.zero && c.hasFilter);
    }
    all.itemsByBatch.push(batch.length / 2);
    all.zeroByBatch.push(zero);
    all.decodedBytes += Buffer.byteLength(encode(batch));
  }
  return { ...all, other: all.items - all.zero };
}

export const encode = (batch) =>
  batch.map((x) => JSON.stringify(x)).join('\n') + '\n';
// One commitment to the entire ordered set. No individual item fingerprints.
export const offlineMatch = (batches) =>
  digest(batches) ===
  '01ead1b3ad98819bf0fadd3aa2b70f442d110564c9491c2c08aa8da90c6669ba';
