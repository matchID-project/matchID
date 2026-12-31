// Checks that the recorded-gaps filter of measure.mjs only lets the recorded score gaps through.
// Run by run.sh before measure.mjs. Synthetic counters and gaps only: no search, no person.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findUnrecordedGaps } from './known-gaps.mjs';

const recordedReplay = {
  form: 'msearch.name_date.fuzzy', gaps: ['score'], clauses: ['match+fuzziness'],
  maxRelativeScoreGap: 0.004, elasticsearchUnstable: false,
};

// The recorded gap passes, live and replayed.
assert.deepEqual(findUnrecordedGaps(
  { 'msearch.name_date.fuzzy': { gaps: { score: { count: 1 } } } }, [recordedReplay],
), []);

// A full-text (q) search is named fulltext.fuzzy by the live copy: the replay must name it the same way,
// or this recorded gap is rejected as unrecorded under name_only.fuzzy (run 52921515696).
const recordedFulltext = { ...recordedReplay, form: 'fulltext.fuzzy' };
assert.deepEqual(findUnrecordedGaps(
  { 'fulltext.fuzzy': { gaps: { score: { count: 1 } } } }, [recordedFulltext],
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

// A non-score gap fails even on a recorded form.
assert.equal(findUnrecordedGaps({}, [{ ...recordedReplay, gaps: ['total'] }]).length, 1);

// When Elasticsearch disagrees with its second index, the gap is not proven against surch.
assert.deepEqual(findUnrecordedGaps({}, [{ ...recordedReplay, form: 'name_only.exact', elasticsearchUnstable: true }]), []);

console.log('known-gaps check passed');
