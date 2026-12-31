import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareSearch, gapClasses, maxCardinalityGapPercent, observe, scoreBits } from './searchCompare';
import { requestFingerprint, searchForm, syntheticExample } from './searchForm';

type Hit = [uid: string, score: number | null, sort?: unknown[]];
const byScore = [{ _score: 'desc' }];
const byDate = [{ DATE_DECES_NORM: 'asc' }];
const response = (hits: Hit[], total: unknown = { value: hits.length, relation: 'eq' }, aggregations?: unknown) => ({
  hits: { total, hits: hits.map(([UID, _score, sort]) => ({ _id: UID, _score, _source: { UID }, sort })) }, aggregations,
});
const compare = (es: unknown, surch: unknown, sort: unknown = byScore, offset = 0, size?: number) =>
  compareSearch(observe(es, sort), observe(surch, sort), offset, size);
const identical = { verdict: 'identical', gaps: [] as string[], tieOrder: false, cardinalityWithinLimit: false };
// The next f32 after a score: the smallest difference that must be reported.
const nextF32 = (score: number) => {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, score);
  view.setUint32(0, view.getUint32(0) + 1);
  return view.getFloat32(0);
};

describe('ISO comparison', () => {
  const hits: Hit[] = [['a', 3], ['b', 2], ['c', 2], ['d', 1]];

  it('accepts the same response', () => expect(compare(response(hits), response(hits))).toEqual(identical));

  it('accepts another order inside a tie group, and says so', () => {
    expect(compare(response(hits), response([hits[0], hits[2], hits[1], hits[3]]))).toEqual({ ...identical, tieOrder: true });
  });

  it('compares scores by their f32 bits, with no tolerance', () => {
    // The same f32 written with fewer decimals.
    expect(scoreBits(12.345678)).toBe(scoreBits(Math.fround(12.345678)));
    expect(compare(response([['a', 12.345678]]), response([['a', Math.fround(12.345678)]]))).toEqual(identical);
    expect(compare(response([['a', 12.345678]]), response([['a', nextF32(12.345678)]]))).toMatchObject({ verdict: 'different', gaps: ['score'] });
  });

  it.each<[string, Hit[], unknown, string[]]>([
    ['another total', hits, { value: 5, relation: 'eq' }, ['total']],
    ['a lower-bound total', hits, { value: 4, relation: 'gte' }, ['total']],
    ['no total', hits, null, ['total']],
    ['a missing result', hits.slice(0, 3), { value: 4, relation: 'eq' }, ['count', 'groupMembers']],
    ['a tie group with fewer results', [hits[0], hits[1], hits[3]], { value: 4, relation: 'eq' }, ['count', 'groupSize']],
    ['another person', [['a', 3], ['b', 2], ['x', 2], ['d', 1]], { value: 4, relation: 'eq' }, ['groupMembers']],
    ['another score', [['a', 3], ['b', 2], ['c', 2], ['d', 0.5]], { value: 4, relation: 'eq' }, ['score']],
    ['groups in another order', [hits[3], hits[1], hits[2], hits[0]], { value: 4, relation: 'eq' }, ['groupOrder']],
  ])('reports %s', (_label, surchHits, total, gaps) => {
    expect(compare(response(hits), response(surchHits, total))).toMatchObject({ verdict: 'different', gaps });
  });

  it('compares the sort keys of a search sorted on a field', () => {
    const sorted: Hit[] = [['a', null, [1]], ['b', null, [2]], ['c', null, [2]]];
    expect(compare(response(sorted), response([sorted[0], sorted[2], sorted[1]]), byDate)).toEqual({ ...identical, tieOrder: true });
    expect(compare(response(sorted), response([sorted[0], sorted[1], ['c', null, [3]]]), byDate).gaps).toEqual(['sortKey']);
    expect(compare(response(sorted), response(sorted.map(([uid, score]): Hit => [uid, score])), byDate).gaps).toEqual(['sortKey']);
  });

  it('compares the score part of a mixed sort by its f32 bits', () => {
    const sort = [{ _score: 'desc' }, { 'NOM.raw': 'asc' }];
    expect(compare(response([['a', 1.1, [1.1, 'n']]]), response([['a', 1.1, [Math.fround(1.1), 'n']]]), sort)).toEqual(identical);
  });

  it.each<[string, Hit[], Hit[], number, string]>([
    ['ends', [['a', 2], ['b', 1]], [['a', 2], ['c', 1]], 0, 'inconclusive'],
    ['starts', [['b', 2], ['a', 1]], [['c', 2], ['a', 1]], 98, 'inconclusive'],
    ['neither starts nor ends', [['a', 3], ['b', 2], ['d', 1]], [['a', 3], ['c', 2], ['d', 1]], 0, 'different'],
  ])('when the page %s inside a tie group, does not conclude on its members', (_label, es, surch, offset, verdict) => {
    const total = { value: 100, relation: 'eq' };
    expect(compare(response(es, total), response(surch, total), byScore, offset).verdict).toBe(verdict);
  });

  it('does not conclude identical when the search asked not to count', () => {
    // track_total_hits: false (blocked batch searches): no total is observable, so a same page is not proof.
    expect(compare(response(hits, null), response(hits, null)))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
    expect(compare(response(hits, null), response(hits)))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
  });

  it('reports a replacement in the last tie group when the short page proves it complete', () => {
    const total = { value: 3, relation: 'eq' };
    const es: Hit[] = [['a', 2], ['b', 1]];
    const surch: Hit[] = [['a', 2], ['c', 1]];
    // The page asked for 10 results and got 2: the group of score 1 is complete, its member differs.
    expect(compare(response(es, total), response(surch, total), byScore, 0, 10))
      .toMatchObject({ verdict: 'different', gaps: ['groupMembers'] });
    // The same page, full (size 2) with the exact total beyond it (3): the score-1 group may
    // continue past the page at an unknown key, so a member disagreement confined to it is
    // undecidable — a legitimate cut and a replacement slice to these same pages (bounded
    // sub-case in the indistinguishability test below).
    expect(compare(response(es, total), response(surch, total), byScore, 0, 2))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
  });

  it('reports a replacement in the last tie group when the exact total is exhausted', () => {
    const total = { value: 2, relation: 'eq' };
    const es: Hit[] = [['a', 2], ['b', 1]];
    const surch: Hit[] = [['a', 2], ['c', 1]];
    // The page is full, but the exact total leaves no next hit: the group of score 1 is complete.
    expect(compare(response(es, total), response(surch, total), byScore, 0, 2))
      .toMatchObject({ verdict: 'different', gaps: ['groupMembers'] });
  });

  it('does not conclude on the last tie group of a full page whose exact total lies beyond it', () => {
    const total = { value: 3, relation: 'eq' };
    const es: Hit[] = [['a', 2], ['b', 1]];
    const surch: Hit[] = [['a', 2], ['c', 1]];
    // Bounded sub-case: full page (size 2), exact total 3 beyond the page, disagreement confined
    // to the last group (score 1). The neighbouring key is unobservable: a legitimate cut of the
    // group and a replacement (next hit d at 0.5 on both sides) slice to identical pages, so
    // observation cannot decide — inconclusive, unless another gap decides.
    expect(compare(response(es, total), response(surch, total), byScore, 0, 2))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
    // A deciding gap elsewhere (here the total) still decides the same pages.
    expect(compare(response(es, total), response(surch, { value: 4, relation: 'eq' }), byScore, 0, 2))
      .toMatchObject({ verdict: 'different', gaps: ['total'] });
  });

  it('does not conclude on a cut tie group when the neighbouring key is outside the page', () => {
    const total = { value: 3, relation: 'eq' };
    // Bounded subcase, proved by slicing two different full rankings to their first page:
    // a legitimate cut (the score-1 group continues with its other member) and a replacement
    // (the next hit is d at 0.5 on both sides) give identical page observations. With the
    // requested size passed (full page of 2, exact total 3 beyond it), nothing in the page
    // proves whether the group continues past it, so neither world is decidable from the
    // page: both stay inconclusive instead of one being called a divergence.
    const firstPage = (full: Hit[]) => response(full.slice(0, 2), total);
    const legitEs = firstPage([['a', 2], ['b', 1], ['c', 1]]);
    const legitSurch = firstPage([['a', 2], ['c', 1], ['b', 1]]);
    const replacedEs = firstPage([['a', 2], ['b', 1], ['d', 0.5]]);
    const replacedSurch = firstPage([['a', 2], ['c', 1], ['d', 0.5]]);
    expect(observe(replacedEs, byScore)).toEqual(observe(legitEs, byScore));
    expect(observe(replacedSurch, byScore)).toEqual(observe(legitSurch, byScore));
    expect(compare(legitEs, legitSurch, byScore, 0, 2)).toMatchObject({ verdict: 'inconclusive', gaps: [] });
    expect(compare(replacedEs, replacedSurch, byScore, 0, 2)).toMatchObject({ verdict: 'inconclusive', gaps: [] });
  });

  it('keeps a replacement inconclusive when the total is only a lower bound or absent', () => {
    const es: Hit[] = [['a', 2], ['b', 1]];
    const surch: Hit[] = [['a', 2], ['c', 1]];
    // A lower-bound (gte) total does not prove the remaining hits: the neighbouring key is unobserved.
    const gte = { value: 3, relation: 'gte' };
    expect(compare(response(es, gte), response(surch, gte), byScore, 0, 2))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
    // No total at all: the verdict stays inconclusive, as before.
    expect(compare(response(es, null), response(surch, null), byScore, 0, 2))
      .toMatchObject({ verdict: 'inconclusive', gaps: [] });
  });

  it('rejects a response without results', () => expect(() => observe({ hits: {} }, byScore)).toThrow(SyntaxError));
});

describe('ISO comparison of aggregations', () => {
  const withAggs = (aggregations: unknown) => response([], { value: 9, relation: 'eq' }, aggregations);
  const buckets = (...counts: [unknown, number][]) => ({ byName: { buckets: counts.map(([key, doc_count]) => ({ key, doc_count })) } });

  it.each<[string, unknown, unknown, string[]]>([
    ['the same buckets', buckets(['a', 5], ['b', 4]), buckets(['a', 5], ['b', 4]), []],
    ['composite keys written in another order', buckets([{ x: 1, y: 2 }, 5]), buckets([{ y: 2, x: 1 }, 5]), []],
    ['another key', buckets(['a', 5], ['b', 4]), buckets(['a', 5], ['c', 4]), ['bucketKeys']],
    ['another count', buckets(['a', 5]), buckets(['a', 6]), ['bucketCounts']],
    ['another order', buckets(['a', 5], ['b', 5]), buckets(['b', 5], ['a', 5]), ['bucketOrder']],
    ['a missing aggregation', buckets(['a', 5]), undefined, ['aggregationMissing']],
    ['another next page key', { all: { buckets: [], after_key: { x: 1 } } }, { all: { buckets: [], after_key: { x: 2 } } }, ['afterKey']],
    ['a cardinality beyond the limit', { n: { value: 100 } }, { n: { value: 103 } }, ['cardinality']],
  ])('compares %s', (_label, es, surch, gaps) => {
    expect(compare(withAggs(es), withAggs(surch))).toMatchObject({ verdict: gaps.length ? 'different' : 'identical', gaps });
  });

  it('accepts and reports a cardinality within the ratified limit', () => {
    expect(compare(withAggs({ n: { value: 100 } }), withAggs({ n: { value: 102 } }))).toEqual({ ...identical, cardinalityWithinLimit: true });
  });
});

it('uses the limit of the campaign criteria', () => {
  let criteria: any;
  try {
    criteria = JSON.parse(readFileSync(`${__dirname}/../../engine-bench/campaign/criteres.json`, 'utf8'));
  } catch {
    return; // The test image only contains the backend package.
  }
  expect(maxCardinalityGapPercent).toBe(criteria.c2.cardinalite_ecart_relatif_max_pct);
});

describe('form names and examples', () => {
  const query = { bool: { must: [{ match: { NOM: { query: 'PrivateName', fuzziness: 'auto' } } }] } };

  it.each<[string, unknown]>([
    ['name_only.fuzzy', { query, sort: byScore }],
    ['name_only.fuzzy.sorted', { query, sort: [{ 'NOM.raw': 'asc' }] }],
    ['name_only.fuzzy.sorted_date', { query, sort: byDate }],
    ['agg.terms', { query, aggs: { sex: { terms: { field: 'SEXE' } } } }],
    ['agg.cardinality+composite', { query, aggs: { a_count: { cardinality: {} }, bucketResults: { composite: {} } } }],
    ['agg.other', { query, aggs: { PrivateName: { PrivateName: {} } } }],
  ])('names %s', (form, body) => expect(searchForm(body)).toBe(form));

  it('keeps the structure of a search and none of its values', () => {
    const example = syntheticExample({
      _source: ['NOM'], min_score: 5, size: 20, from: 40, sort: [{ 'NOM.raw': 'desc' }, { _score: 'PrivateOrder' }],
      query: { bool: { must: [
        { match: { NOM: { query: 'PrivateName', fuzziness: 'auto' } } }, { match: { NOM: 'and' } }, { match: { PrivateField: 'x' } },
        { range: { DATE_NAISSANCE: { gte: '18991231', lte: '18991231' } } }, { range: { AGE_DECES: { gte: 77 } } },
        { geo_distance: { distance: '7km', GEOPOINT_NAISSANCE: { lat: 1.234, lon: 5.678 } } },
      ], minimum_should_match: 1 } },
      aggs: { sex: { terms: { field: 'SEXE', size: 7 } }, all: { terms: { field: 'PrivateField' } } },
    });
    expect(example).toEqual({
      min_score: 5, size: 20, from: 40, sort: [{ 'NOM.raw': 'desc' }, { _score: 'asc' }],
      query: { bool: { must: [
        { match: { NOM: { query: 'ari exemple', fuzziness: 'auto' } } }, { match: { NOM: 'ari exemple' } }, { match: { unknown_key: 'ari exemple' } },
        { range: { DATE_NAISSANCE: { gte: '19010203', lte: '19010203' } } }, { range: { AGE_DECES: { gte: 45 } } },
        { geo_distance: { distance: '10km', GEOPOINT_NAISSANCE: { lat: 45, lon: 45 } } },
      ], minimum_should_match: 1 } },
      aggs: { sex: { terms: { field: 'SEXE', size: 7 } }, unknown_key: { terms: { field: 'ari exemple' } } },
    });
  });

  it('fingerprints requests by identity, without keeping their texts', () => {
    const ari = { query: { bool: { must: [{ match: { PRENOMS_NOM: { query: 'Ari Exemplet', fuzziness: 'auto' } } }] } } };
    const zora = { query: { bool: { must: [{ match: { PRENOMS_NOM: { query: 'Zora Exemplet', fuzziness: 'auto' } } }] } } };
    // Same form and structure, different typed text: synthetic examples collapse, fingerprints differ.
    expect(syntheticExample(ari)).toEqual(syntheticExample(zora));
    expect(requestFingerprint(ari)).not.toBe(requestFingerprint(zora));
    expect(requestFingerprint(ari)).toBe(requestFingerprint(JSON.parse(JSON.stringify(ari))));
    // Key order and the totals observation flag do not change identity (batch replay asks for
    // totals the live batch body does not).
    expect(requestFingerprint({ ...ari, track_total_hits: false }))
      .toBe(requestFingerprint({ ...ari, track_total_hits: true }));
    expect(requestFingerprint(ari)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('names every gap once', () => expect(new Set(gapClasses).size).toBe(gapClasses.length));
});
