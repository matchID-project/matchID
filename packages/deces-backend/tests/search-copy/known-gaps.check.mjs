// Checks that the recorded-gaps filter of measure.mjs only lets the recorded score gaps through.
// Run by run.sh before measure.mjs. Synthetic counters and gaps only: no search, no person.
import assert from 'node:assert/strict';
import { findUnrecordedGaps } from './known-gaps.mjs';

const recordedReplay = {
  form: 'msearch.name_date.fuzzy', gaps: ['score'], clauses: ['match+fuzziness'],
  maxRelativeScoreGap: 0.004, elasticsearchUnstable: false,
};

// The recorded gap passes, live and replayed.
assert.deepEqual(findUnrecordedGaps(
  { 'msearch.name_date.fuzzy': { gaps: { score: { count: 1 } } } }, [recordedReplay],
), []);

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
