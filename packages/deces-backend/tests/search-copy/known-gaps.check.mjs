// Checks that the recorded-gaps filter of measure.mjs only lets the recorded score gaps through.
// Run by run.sh before measure.mjs. Synthetic counters and gaps only: no search, no person.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findUnrecordedGaps } from './known-gaps.mjs';

const fuzzyExample = {
  query: { bool: { must: [{ match: { PRENOMS_NOM: { query: 'ari exemple', fuzziness: 'auto' } } }] } },
};

const recordedReplay = {
  form: 'msearch.name_date.fuzzy', gaps: ['score'], clauses: ['match+fuzziness'],
  maxRelativeScoreGap: 0.004, elasticsearchUnstable: false, example: fuzzyExample,
  requestFingerprint: 'fp-recorded',
};

const liveRecorded = (amplitude = 0.003) => ({
  gaps: { score: {
    count: 1, example: fuzzyExample, maxRelativeScoreGap: amplitude,
    divergences: [{ example: fuzzyExample, count: 1, maxRelativeScoreGap: amplitude, requestFingerprint: 'fp-recorded' }],
  } },
});

// The recorded gap passes, live and replayed: the live gap carries its amplitude and fuzzy example
// and is tied to the recorded replayed gap of the same form.
assert.deepEqual(findUnrecordedGaps(
  { 'msearch.name_date.fuzzy': liveRecorded() }, [recordedReplay],
), []);

// A full-text (q) search is named fulltext.fuzzy by the live copy: the replay must name it the same way,
// or this recorded gap is rejected as unrecorded under name_only.fuzzy (run 52921515696).
const recordedFulltext = { ...recordedReplay, form: 'fulltext.fuzzy' };
assert.deepEqual(findUnrecordedGaps(
  { 'fulltext.fuzzy': liveRecorded() }, [recordedFulltext],
), []);
assert.equal(findUnrecordedGaps({}, [{ ...recordedFulltext, form: 'name_only.fuzzy' }]).length, 1);
const replaySource = readFileSync(new URL('./replay.cjs', import.meta.url), 'utf8');
assert.match(replaySource, /searchForm\(body, Boolean\(entry\.params\?\.q\)\)/,
  'replay.cjs must pass the full-text flag of a q search, like the live copy');

// Batch bodies built from blocked params carry track_total_hits: false (buildRequest), which makes every
// live batch comparison inconclusive by construction. The replay asks both engines for totals (observation
// only: hits, scores and order are unchanged), so batch verdicts on the _msearch path are real verdicts.
assert.match(replaySource, /track_total_hits: true \}\)/,
  'replay.cjs must ask for totals on batch searches so their verdicts are not all inconclusive');

// A score gap on an exact form is new: it fails, live and replayed.
assert.equal(findUnrecordedGaps({ 'name_only.exact': { gaps: { score: { count: 1 } } } }, []).length, 1);
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, form: 'name_only.exact' }]).length, 1);

// A score gap from another clause, or beyond the recorded amplitude, fails.
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, clauses: ['term'] }]).length, 1);
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, maxRelativeScoreGap: 0.02 }]).length, 1);
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, clauses: [] }]).length, 1);

// A live score gap on a recorded form is bound like a replayed one: amplitude present and within the
// record, the recorded clause in its example, and a stable recorded replay of the same form to tie to.
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': { gaps: { score: { count: 1, example: fuzzyExample } } } }, [recordedFulltext],
).length, 1, 'a live score gap without a measured amplitude is not recorded');
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': liveRecorded(0.02) }, [recordedFulltext],
).length, 1, 'a live score gap beyond the recorded amplitude is not recorded');
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': liveRecorded() }, [],
).length, 1, 'a live score gap with no recorded replayed gap to tie to is not recorded');
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': liveRecorded() }, [{ ...recordedFulltext, elasticsearchUnstable: true }],
).length, 1, 'an unstable replayed gap proves nothing about the live gap');
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': { gaps: { score: {
    count: 1, maxRelativeScoreGap: 0.003,
    example: { query: { bool: { must: [{ term: { SEXE: 'F' } }] } } },
  } } } }, [recordedFulltext],
).length, 1, 'a live score gap whose example has no fuzzy clause is not recorded');

// A non-score gap fails even on a recorded form.
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, gaps: ['total'] }]).length, 1);

// When Elasticsearch disagrees with its second index, the gap is not proven against surch.
assert.deepEqual(findUnrecordedGaps({}, [{ ...recordedReplay, form: 'name_only.exact', elasticsearchUnstable: true }]), []);

// Each live divergence is tied to its own replay — request, clause and amplitude. A second
// divergence on another clause of the same form, hidden under the first example and maximum
// (0.003 known + 0.002 on another clause), is a new divergence: the recorded replay of the
// first request does not cover it.
const otherClauseExample = { query: { bool: { must: [{ term: { SEXE: 'F' } }] } } };
assert.ok(findUnrecordedGaps({ 'fulltext.fuzzy': { gaps: { score: {
  count: 2, example: fuzzyExample, maxRelativeScoreGap: 0.003,
  divergences: [
    { example: fuzzyExample, count: 1, maxRelativeScoreGap: 0.003, requestFingerprint: 'fp-recorded' },
    { example: otherClauseExample, count: 1, maxRelativeScoreGap: 0.002, requestFingerprint: 'fp-other-clause' },
  ],
} } } }, [recordedFulltext]).length >= 1,
'a second live divergence on another clause is not covered by the first recorded replay');

// Same recorded clause on another request still needs the replay of that request.
const otherRequestExample = {
  query: { bool: { must: [{ match: { NOM: { query: 'ari exemple', fuzziness: 'auto' } } }] } },
};
assert.equal(findUnrecordedGaps({ 'fulltext.fuzzy': { gaps: { score: {
  count: 2, example: fuzzyExample, maxRelativeScoreGap: 0.003,
  divergences: [
    { example: fuzzyExample, count: 1, maxRelativeScoreGap: 0.003, requestFingerprint: 'fp-recorded' },
    { example: otherRequestExample, count: 1, maxRelativeScoreGap: 0.002, requestFingerprint: 'fp-other-request' },
  ],
} } } }, [recordedFulltext]).length, 1,
'a live divergence on another request is not tied to the replay of a different request');

// An amplitude that could not be measured is not covered by the maximum of another divergence.
assert.equal(findUnrecordedGaps({ 'fulltext.fuzzy': { gaps: { score: {
  count: 2, example: fuzzyExample, maxRelativeScoreGap: 0.003,
  divergences: [
    { example: fuzzyExample, count: 1, maxRelativeScoreGap: 0.003, requestFingerprint: 'fp-recorded' },
    { example: fuzzyExample, count: 1, unmeasurable: 1, requestFingerprint: 'fp-recorded' },
  ],
} } } }, [recordedFulltext]).length, 1,
'an unmeasurable live amplitude is not covered by another divergence maximum');

// Same form, same structure, two real requests differing only by their typed text: their
// synthetic examples collapse to the same constant (fuzzyExample), so only the hashed
// fingerprint of each request tells them apart. Amplitudes 0.003 and 0.002, one stable
// replay bounded at 0.004 for the first request only: the second divergence is rejected.
// With both requests replayed, both divergences are accepted. Bound 0.004 unchanged.
const ariReplay = { ...recordedFulltext, requestFingerprint: 'fp-ari' };
const twinLive = { gaps: { score: {
  count: 2, example: fuzzyExample, maxRelativeScoreGap: 0.003,
  divergences: [
    { example: fuzzyExample, count: 1, maxRelativeScoreGap: 0.003, requestFingerprint: 'fp-ari' },
    { example: fuzzyExample, count: 1, maxRelativeScoreGap: 0.002, requestFingerprint: 'fp-zora' },
  ],
} } };
assert.equal(findUnrecordedGaps(
  { 'fulltext.fuzzy': twinLive }, [ariReplay],
).length, 1, 'a second divergence on an unreplayed request is not covered by the replay of its synthetic twin');
assert.deepEqual(findUnrecordedGaps(
  { 'fulltext.fuzzy': twinLive }, [ariReplay, { ...ariReplay, requestFingerprint: 'fp-zora' }],
), [], 'both divergences are recorded once each request is replayed');

console.log('known-gaps check passed');
