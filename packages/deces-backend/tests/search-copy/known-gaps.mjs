// Gaps between Elasticsearch and surch that are recorded in the backend README.
// They stay counted as different. Anything else fails the search-copy job.
//
// A record binds three things at once: the form of the search, the clause kind behind the
// score gap (signatures are built in replay.cjs, e.g. 'match+fuzziness'), and the largest
// relative score gap ('about 0.4%' in the README). A replayed gap only counts as proven
// against surch when Elasticsearch agrees with its second index (ES') on the same search:
// when ES/ES' already differ, the gap is calibration noise, reported as unstable.
// A live score gap is bound the same way: its measured amplitude must stay within the record,
// its example must carry the recorded clause, and a stable recorded replay of the same form
// in this run must prove the cause — otherwise the live gap is not tied to the record.
export const recordedScoreGaps = [
  { form: 'fulltext.fuzzy', clause: 'match+fuzziness', maxRelativeScoreGap: 0.004 },
  { form: 'msearch.name_date.fuzzy', clause: 'match+fuzziness', maxRelativeScoreGap: 0.004 },
];

// Clause kinds of a search behind a gap, as 'match+fuzziness' when a clause carries a fuzziness.
// Same signatures as replay.cjs, here over the synthetic example stored by the live copy.
const clauseSignatures = query => {
  const found = new Set();
  const visit = node => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (['match', 'match_phrase', 'prefix', 'term', 'terms', 'fuzzy'].includes(key) &&
        typeof value === 'object' && value !== null) {
        const fuzzy = Object.values(value).some(spec => typeof spec === 'object' && spec !== null && 'fuzziness' in spec);
        found.add(fuzzy ? `${key}+fuzziness` : key);
      } else visit(value);
    }
  };
  visit(query);
  return [...found];
};

/**
 * Problems for every gap that is not recorded, live (byForm counters) or replayed (replay.cjs gaps).
 * `liveForms` maps a form to counters with a `gaps` object (a live score gap also carries its
 * `maxRelativeScoreGap` and synthetic `example`); replay gaps carry
 * {form, gaps, clauses, maxRelativeScoreGap, elasticsearchUnstable}.
 */
export const findUnrecordedGaps = (liveForms, replayGaps) => {
  const problems = [];
  for (const [form, counters] of Object.entries(liveForms)) {
    for (const [gap, entry] of Object.entries(counters.gaps ?? {})) {
      const record = gap === 'score' ? recordedScoreGaps.find(record => record.form === form) : undefined;
      if (!record) {
        problems.push(`${form} has a gap that is not recorded: ${gap}`);
        continue;
      }
      const label = `${form} live score`;
      const amplitude = entry?.maxRelativeScoreGap;
      if (amplitude === null || amplitude === undefined || amplitude > record.maxRelativeScoreGap) {
        problems.push(`${label} gap is not recorded: amplitude ${amplitude} beyond ${record.maxRelativeScoreGap}`);
      }
      if (!clauseSignatures(entry?.example?.query).includes(record.clause)) {
        problems.push(`${label} gap comes from an unrecorded clause: ${clauseSignatures(entry?.example?.query).join(', ') || 'none'}`);
      }
      const tied = replayGaps.some(replayed => replayed.form === form && !replayed.elasticsearchUnstable &&
        replayed.gaps?.length > 0 && replayed.gaps.every(kind => kind === 'score') &&
        replayed.clauses?.length > 0 && replayed.clauses.every(clause => clause === record.clause) &&
        replayed.maxRelativeScoreGap !== null && replayed.maxRelativeScoreGap !== undefined &&
        replayed.maxRelativeScoreGap <= record.maxRelativeScoreGap);
      if (!tied) problems.push(`${label} gap is not tied to a recorded replayed gap`);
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
