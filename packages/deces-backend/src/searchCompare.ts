/**
 * Compares one Elasticsearch response with the surch response to the same search.
 *
 * The rules are those of packages/engine-bench/campaign/criteres.json, ratified on 2026-12-05:
 * - ratification.regles.parite: same totals, same sort keys, same number of results per tie group, UIDs compared as a
 *   set within a group; the order inside a tie group is free;
 * - scores are equal when their f32 bits are equal, as in resultats.json (bits_f32_des_27_cibles). No tolerance;
 * - c2.cardinalite_ecart_relatif_max_pct: a cardinality aggregation, which is approximate, may differ by 2%.
 */
export const maxCardinalityGapPercent = 2;

export const gapClasses = [
  'total', 'count', 'score', 'sortKey', 'groupOrder', 'groupSize', 'groupMembers',
  'aggregationMissing', 'bucketKeys', 'bucketCounts', 'bucketOrder', 'afterKey', 'cardinality',
] as const;
export type GapClass = typeof gapClasses[number];

interface ObservedHit {
  uid: string;
  key: string;
  score: string;
}

interface ObservedAggregation {
  value?: number;
  buckets?: {key: string; count: number}[];
  afterKey?: string;
}

// Everything the comparison needs: no field of a person other than the UID, which never leaves the process.
export interface Observation {
  total?: string;
  totalValue?: number;
  hits: ObservedHit[];
  aggregations: Record<string, ObservedAggregation>;
}

export interface Comparison {
  verdict: 'identical' | 'different' | 'inconclusive';
  gaps: GapClass[];
  // Differences the criteria allow. They are counted, not hidden.
  tieOrder: boolean;
  cardinalityWithinLimit: boolean;
}

const asList = (value: unknown): unknown[] => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];

// f32 bits of a number that travelled as decimal text.
export const scoreBits = (score: unknown): string => {
  if (typeof score !== 'number') return 'none';
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, score);
  return view.getUint32(0).toString(16).padStart(8, '0');
};

const sortNames = (sort: unknown): string[] =>
  asList(sort).flatMap(item => typeof item === 'string' ? [item] : Object.keys(item as object));

const stableJson = (value: unknown): string => JSON.stringify(value, (_key, nested: unknown) =>
  typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a < b ? -1 : 1)) : nested) ?? 'none';

const observeAggregation = (aggregation: any): ObservedAggregation => ({
  value: typeof aggregation?.value === 'number' ? aggregation.value : undefined,
  buckets: Array.isArray(aggregation?.buckets)
    ? aggregation.buckets.map((bucket: any) => ({key: stableJson(bucket.key), count: bucket.doc_count})) : undefined,
  afterKey: aggregation?.after_key === undefined ? undefined : stableJson(aggregation.after_key),
});

/** Throws when the response has no list of results, so that it counts as a failure and not as a difference. */
export const observe = (response: any, sort: unknown): Observation => {
  if (!Array.isArray(response?.hits?.hits)) throw new SyntaxError('no hits');
  const names = sortNames(sort);
  const byScoreOnly = names.every(name => name === '_score');
  const {total} = response.hits;
  const totalValue = typeof total === 'number' ? total : total?.value;
  return {
    total: totalValue === undefined ? undefined : `${total?.relation ?? 'eq'}:${totalValue}`,
    totalValue,
    hits: response.hits.hits.map((hit: any) => {
      const score = scoreBits(hit._score);
      return {
        uid: String(hit._source?.UID ?? hit._id),
        score,
        key: byScoreOnly ? score : asList(hit.sort)
          .map((value, position) => names[position] === '_score' ? scoreBits(value) : stableJson(value)).join('|'),
      };
    }),
    aggregations: Object.fromEntries(Object.entries(response.aggregations ?? {})
      .map(([name, aggregation]) => [name, observeAggregation(aggregation)])),
  };
};

const groupTies = (hits: ObservedHit[]) => {
  const groups: {key: string; uids: string[]}[] = [];
  for (const {key, uid} of hits) {
    const last = groups[groups.length - 1];
    if (last?.key === key) last.uids.push(uid);
    else groups.push({key, uids: [uid]});
  }
  return groups;
};

const sameList = (a: unknown[], b: unknown[]): boolean => a.length === b.length && a.every((item, i) => item === b[i]);
const sameSet = (a: string[], b: string[]): boolean => sameList([...a].sort(), [...b].sort());

const compareHits = (es: Observation, surch: Observation, offset: number, size: number | undefined, gaps: Set<GapClass>) => {
  if (es.hits.length !== surch.hits.length) gaps.add('count');
  const surchByUid = new Map(surch.hits.map(hit => [hit.uid, hit]));
  for (const hit of es.hits) {
    const other = surchByUid.get(hit.uid);
    if (other && other.score !== hit.score) gaps.add('score');
    // Without a sort on a field, the key is the score itself.
    else if (other && other.key !== hit.key) gaps.add('sortKey');
  }

  const esGroups = groupTies(es.hits);
  const surchGroups = groupTies(surch.hits);
  const esKeys = esGroups.map(({key}) => key);
  const surchKeys = surchGroups.map(({key}) => key);
  if (!sameList(esKeys, surchKeys)) {
    if (sameSet(esKeys, surchKeys)) gaps.add('groupOrder');
    // With the same people on both sides, the different keys are already reported as 'score' or 'sortKey'.
    else if (!sameSet(es.hits.map(({uid}) => uid), surch.hits.map(({uid}) => uid))) gaps.add('groupMembers');
    return {tieOrder: false, cut: false};
  }
  let cut = false;
  const last = esGroups.length - 1;
  // A page can start or end in the middle of a tie group. Which of its members are on the page is then free.
  // The last group can only continue past the page when the page is full: with the requested size known,
  // a short page means the results are exhausted, whatever a remaining or lower-bound total suggests.
  // An exact total already reached leaves no next hit in any case, full page or not.
  // Bounded sub-case: a full page whose exact total lies beyond it also cuts its last group at an
  // unobservable key: a legitimate choice of members at the cut (the order inside a tie group is
  // free) and a real replacement (next hit at a lower key on both sides) slice to identical pages,
  // so a member disagreement confined to that last group is undecidable from the page and stays
  // inconclusive unless another gap decides. The presumption applies only where the neighbouring
  // key is not observable from the page: requested size unknown, total absent or only a lower
  // bound (gte), exact total beyond a full page — and, for the first group below, a page that
  // starts inside a group (offset > 0). Those cases stay inconclusive.
  const exhausted = es.totalValue !== undefined && es.total?.startsWith('eq:') &&
    offset + es.hits.length >= es.totalValue;
  const exactTotal = es.totalValue !== undefined && es.total?.startsWith('eq:');
  const fullBeyondExactTotal = exactTotal && size !== undefined && es.hits.length >= size &&
    es.totalValue !== undefined && offset + es.hits.length < es.totalValue;
  const continues = exhausted ? false : size === undefined
    ? es.totalValue === undefined || es.total?.startsWith('gte') || offset + es.hits.length < es.totalValue
    : (es.hits.length >= size && !exactTotal) || fullBeyondExactTotal;
  esGroups.forEach(({uids}, i) => {
    const others = surchGroups[i].uids;
    if (uids.length !== others.length) gaps.add('groupSize');
    else if (!sameSet(uids, others)) {
      if ((i === 0 && offset > 0) || (i === last && continues)) cut = true;
      else gaps.add('groupMembers');
    }
  });
  return {tieOrder: !sameList(es.hits.map(({uid}) => uid), surch.hits.map(({uid}) => uid)), cut};
};

const compareAggregation = (es: ObservedAggregation, surch: ObservedAggregation | undefined, gaps: Set<GapClass>): boolean => {
  if (!surch || (es.value === undefined) !== (surch.value === undefined) || Boolean(es.buckets) !== Boolean(surch.buckets)) {
    gaps.add('aggregationMissing');
    return false;
  }
  if (es.afterKey !== surch.afterKey) gaps.add('afterKey');
  if (es.buckets) {
    const surchCounts = new Map(surch.buckets.map(({key, count}) => [key, count]));
    if (!sameSet(es.buckets.map(({key}) => key), surch.buckets.map(({key}) => key))) gaps.add('bucketKeys');
    else if (es.buckets.some(({key, count}) => surchCounts.get(key) !== count)) gaps.add('bucketCounts');
    else if (!sameList(es.buckets.map(({key}) => key), surch.buckets.map(({key}) => key))) gaps.add('bucketOrder');
  }
  if (es.value === surch.value) return false;
  const withinLimit = Math.abs(surch.value - es.value) * 100 <= es.value * maxCardinalityGapPercent;
  if (!withinLimit) gaps.add('cardinality');
  return withinLimit;
};

/**
 * `offset` is the number of results before this page.
 * `size` is the requested page size when known: it proves whether the page is full, hence cut inside a tie group.
 */
export const compareSearch = (es: Observation, surch: Observation, offset = 0, size?: number): Comparison => {
  const gaps = new Set<GapClass>();
  // No total when the search asked not to count (track_total_hits: false, as blocked batch searches do):
  // equal totals cannot be proven, so the comparison stays inconclusive unless another gap decides it.
  const totalUnknown = es.total === undefined;
  if (!totalUnknown && es.total !== surch.total) gaps.add('total');
  const {tieOrder, cut} = compareHits(es, surch, offset, size, gaps);
  let cardinalityWithinLimit = false;
  for (const [name, aggregation] of Object.entries(es.aggregations)) {
    if (compareAggregation(aggregation, surch.aggregations[name], gaps)) cardinalityWithinLimit = true;
  }
  return {
    verdict: gaps.size ? 'different' : cut || totalUnknown ? 'inconclusive' : 'identical',
    gaps: gapClasses.filter(gap => gaps.has(gap)),
    tieOrder: tieOrder && !gaps.size && !cut,
    cardinalityWithinLimit,
  };
};
