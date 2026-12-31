// Gaps between Elasticsearch and surch that are recorded in the backend README.
// They stay counted as different. Anything else fails the search-copy job.
//
// A record binds three things at once: the form of the search, the clause kind behind the
// score gap (signatures are built in replay.cjs, e.g. 'match+fuzziness'), and the largest
// relative score gap ('about 0.4%' in the README). A replayed gap only counts as proven
// against surch when Elasticsearch agrees with its second index (ES') on the same search:
// when ES/ES' already differ, the gap is calibration noise, reported as unstable.
// A live score gap is bound divergence by divergence, to its own replay: the copy records each
// divergence under its own synthetic example (its request) with its measured amplitude — or as
// unmeasurable — and every recorded divergence must stay within the record amplitude, carry the
// recorded clause in its example, and match a stable recorded replay of the same form, clause,
// request example and amplitude bound in this run. An aggregate example or maximum cannot cover
// a divergence from another clause or request, nor an unmeasurable amplitude.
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

// Canonical form of a synthetic example for request equality: keys sorted, and the totals
// observation flag dropped (the batch replay asks for totals the live batch body does not;
// hits, scores and order are unchanged by it).
const canonicalExample = value => {
  if (Array.isArray(value)) return value.map(canonicalExample);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.keys(value).filter(key => key !== 'track_total_hits').sort()
      .map(key => [key, canonicalExample(value[key])]));
  }
  return value;
};
const sameExample = (a, b) => a !== undefined && b !== undefined &&
  JSON.stringify(canonicalExample(a)) === JSON.stringify(canonicalExample(b));

/**
 * Problems for every gap that is not recorded, live (byForm counters) or replayed (replay.cjs gaps).
 * `liveForms` maps a form to counters with a `gaps` object (a live score gap also carries the
 * divergences recorded by the copy: per synthetic `example`, its `maxRelativeScoreGap` or its
 * `unmeasurable` count); replay gaps carry
 * {form, gaps, clauses, maxRelativeScoreGap, elasticsearchUnstable, example}.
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
      const divergences = entry?.divergences;
      if (!Array.isArray(divergences) || !divergences.length) {
        problems.push(`${label} gap is not tied per request: no divergence recorded`);
        continue;
      }
      if (entry?.divergencesOverflow > 0) {
        problems.push(`${label} gap is not tied per request: ${entry.divergencesOverflow} divergence(s) not recorded`);
      }
      for (const divergence of divergences) {
        const amplitude = divergence?.maxRelativeScoreGap;
        if (divergence?.unmeasurable > 0) {
          problems.push(`${label} gap is not recorded: amplitude not measurable`);
        } else if (amplitude === null || amplitude === undefined || amplitude > record.maxRelativeScoreGap) {
          problems.push(`${label} gap is not recorded: amplitude ${amplitude} beyond ${record.maxRelativeScoreGap}`);
        }
        if (!clauseSignatures(divergence?.example?.query).includes(record.clause)) {
          problems.push(`${label} gap comes from an unrecorded clause: ${clauseSignatures(divergence?.example?.query).join(', ') || 'none'}`);
        }
        const tied = replayGaps.some(replayed => replayed.form === form && !replayed.elasticsearchUnstable &&
          replayed.gaps?.length > 0 && replayed.gaps.every(kind => kind === 'score') &&
          replayed.clauses?.length > 0 && replayed.clauses.every(clause => clause === record.clause) &&
          replayed.maxRelativeScoreGap !== null && replayed.maxRelativeScoreGap !== undefined &&
          replayed.maxRelativeScoreGap <= record.maxRelativeScoreGap &&
          sameExample(replayed.example, divergence?.example));
        if (!tied) problems.push(`${label} gap is not tied to a recorded replayed gap of its request`);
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
