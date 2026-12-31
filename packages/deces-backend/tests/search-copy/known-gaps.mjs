// Gaps between Elasticsearch and surch that are recorded in the backend README.
// They stay counted as different. Anything else fails the search-copy job.
//
// A record binds three things at once: the form of the search, the clause kind behind the
// score gap (signatures are built in replay.cjs, e.g. 'match+fuzziness'), and the largest
// relative score gap ('about 0.4%' in the README). A replayed gap only counts as proven
// against surch when Elasticsearch agrees with its second index (ES') on the same search:
// when ES/ES' already differ, the gap is calibration noise, reported as unstable.
export const recordedScoreGaps = [
  { form: 'fulltext.fuzzy', clause: 'match+fuzziness', maxRelativeScoreGap: 0.004 },
  { form: 'msearch.name_date.fuzzy', clause: 'match+fuzziness', maxRelativeScoreGap: 0.004 },
];

/**
 * Problems for every gap that is not recorded, live (byForm counters) or replayed (replay.cjs gaps).
 * `liveForms` maps a form to counters with a `gaps` object; replay gaps carry
 * {form, gaps, clauses, maxRelativeScoreGap, elasticsearchUnstable}.
 */
export const findUnrecordedGaps = (liveForms, replayGaps) => {
  const problems = [];
  for (const [form, counters] of Object.entries(liveForms)) {
    for (const gap of Object.keys(counters.gaps ?? {})) {
      if (gap !== 'score' || !recordedScoreGaps.some(record => record.form === form)) {
        problems.push(`${form} has a gap that is not recorded: ${gap}`);
      }
    }
  }
  for (const gap of replayGaps) {
    if (gap.elasticsearchUnstable) continue;
    const label = `${gap.form} ${gap.gaps.join('+')}`;
    if (gap.gaps.some(kind => kind !== 'score')) {
      problems.push(`${label} replayed gap is not recorded`);
      continue;
    }
    const record = recordedScoreGaps.find(record => record.form === gap.form);
    if (!record) {
      problems.push(`${label} score gap is not recorded for this form`);
      continue;
    }
    if (!gap.clauses?.length || gap.clauses.some(clause => clause !== record.clause)) {
      problems.push(`${label} score gap comes from an unrecorded clause: ${gap.clauses?.join(', ') || 'none'}`);
    }
    if (gap.maxRelativeScoreGap === null || gap.maxRelativeScoreGap === undefined ||
      gap.maxRelativeScoreGap > record.maxRelativeScoreGap) {
      problems.push(`${label} score gap exceeds the recorded amplitude: ${gap.maxRelativeScoreGap}`);
    }
  }
  return problems;
};
