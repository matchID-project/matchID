// Runs inside the backend container: replays synthetic searches on both engines, straight from the compiled backend.
// Elasticsearch is asked on two indices of the same people, built separately (ES and ES'), to tell its own instability
// from a gap with surch.
// Reads [{label, params}] on standard input and writes the gaps found.
const { buildRequest } = require('/deces-backend/dist/buildRequest');
const { RequestInput } = require('/deces-backend/dist/models/requestInput');
const { compareSearch, observe } = require('/deces-backend/dist/searchCompare');
const { requestFingerprint, searchForm, syntheticExample } = require('/deces-backend/dist/searchForm');

const ask = async (engine, body, index = 'deces') => {
  const response = await fetch(`http://${engine}:9200/${index}/_search`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${engine}: ${response.status}`);
  return observe(await response.json(), body.sort);
};

// Batch searches through _msearch itself, the path bulk matching takes.
const askBatch = async (engine, bodies, index = 'deces') => {
  const lines = bodies.flatMap(body => [JSON.stringify({ index }), JSON.stringify(body)]);
  const response = await fetch(`http://${engine}:9200/_msearch`, {
    method: 'POST', headers: { 'content-type': 'application/x-ndjson' }, body: `${lines.join('\n')}\n`,
  });
  if (!response.ok) throw new Error(`${engine} msearch: ${response.status}`);
  const { responses } = await response.json();
  return responses.map((item, i) => observe(item, bodies[i].sort));
};

// Clause kinds behind a gap, as 'match+fuzziness' when a clause carries a fuzziness.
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

// Clauses of a search that compute a part of the score.
const leaves = node => {
  if (Array.isArray(node)) return node.flatMap(leaves);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => key === 'match' || key === 'prefix' ? [{ [key]: value }] : leaves(value));
};

// The clauses that score differently on their own: the smallest searches that reproduce the gap.
const isolate = async body => {
  const clauses = new Map(leaves(body.query).map(clause => [JSON.stringify(clause), clause]));
  const different = [];
  for (const query of clauses.values()) {
    const alone = { query, size: 1, sort: body.sort, track_total_hits: true, _source: ['UID'] };
    const [es, surch] = await Promise.all([ask('elasticsearch', alone), ask('surch', alone)]);
    const { gaps } = compareSearch(es, surch, 0, alone.size);
    if (gaps.length) different.push({ query, gaps, es: [es.total, scoreOf(es.hits[0]?.score)], surch: [surch.total, scoreOf(surch.hits[0]?.score)] });
  }
  return { clauses: clauses.size, different };
};

// How Elasticsearch computed the score of one result. surch does not explain its scores.
const explain = async (engine, body, uid) => {
  const response = await fetch(`http://${engine}:9200/deces/_search`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, explain: true }),
  });
  if (!response.ok) return `http_${response.status}`;
  return (await response.json()).hits.hits.find(hit => hit._source.UID === uid)?._explanation ?? 'not available';
};

// Number of f32 values between two scores.
const steps = (a, b) => a === 'none' || b === 'none' ? null : Math.abs(parseInt(a, 16) - parseInt(b, 16));
const scoreOf = bits => {
  const view = new DataView(new ArrayBuffer(4));
  if (!bits || bits === 'none') return null;
  view.setUint32(0, parseInt(bits, 16));
  return view.getFloat32(0);
};

const main = async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const searches = JSON.parse(input);
  const result = { searches: searches.length, identical: 0, inconclusive: 0, gaps: [], unstable: [] };
  const examine = async ({ label, params }, body, form, es, surch, other) => {
    const { verdict, gaps } = compareSearch(es, surch, body.from ?? 0, body.size);
    const calibration = compareSearch(es, other, body.from ?? 0, body.size);
    if (calibration.verdict === 'different') {
      const otherHits = new Map(other.hits.map(hit => [hit.uid, hit.score]));
      const first = es.hits.find(hit => otherHits.has(hit.uid) && otherHits.get(hit.uid) !== hit.score);
      result.unstable.push({
        label, params, form, gaps: calibration.gaps, es: scoreOf(first?.score), other: scoreOf(otherHits.get(first?.uid)), surchDiffers: verdict === 'different',
        surchMatchesOther: compareSearch(other, surch, body.from ?? 0, body.size).verdict === 'identical',
      });
    }
    if (verdict === 'identical') result.identical++;
    if (verdict === 'inconclusive') result.inconclusive++;
    if (verdict !== 'different') return;
    const surchHits = new Map(surch.hits.map(hit => [hit.uid, hit]));
    const scores = es.hits.filter(hit => surchHits.has(hit.uid) && surchHits.get(hit.uid).score !== hit.score).map(({ uid, score }) => ({
      uid, es: scoreOf(score), surch: scoreOf(surchHits.get(uid).score), steps: steps(score, surchHits.get(uid).score),
    }));
    const explained = scores.length ? await explain('elasticsearch', body, scores[0].uid) : undefined;
    const isolated = await isolate(body);
    // Only clauses whose solo search has a score gap can explain this one.
    const clauses = [...new Set(isolated.different
      .filter(({ gaps: soloGaps }) => soloGaps.includes('score'))
      .flatMap(({ query }) => clauseSignatures(query)))];
    const maxRelativeScoreGap = scores.length &&
      scores.every(({ es: score, surch: otherScore }) => score !== null && otherScore !== null && score !== 0)
      ? Math.max(...scores.map(({ es: score, surch: otherScore }) => Math.abs(otherScore - score) / Math.abs(score))) : null;
    result.gaps.push({
      label, params, form, gaps, elasticsearchUnstable: calibration.verdict === 'different',
      results: es.hits.length, scores, maxRelativeScoreGap, clauses, isolated, body, explained,
      // The request as the live copy records it (synthetic example), and its hashed fingerprint,
      // so a live divergence is tied to this replay of its own request.
      example: syntheticExample(body),
      requestFingerprint: requestFingerprint(body),
    });
  };
  for (const entry of searches.filter(({ batch }) => !batch)) {
    const body = buildRequest(new RequestInput(entry.params));
    const [es, surch] = await Promise.all([ask('elasticsearch', body), ask('surch', body)]);
    const other = await ask('elasticsearch', body, 'deces_calibration');
    // Same full-text flag as the live copy: a q search is fulltext, whatever its fields are.
    await examine(entry, body, searchForm(body, Boolean(entry.params?.q)), es, surch, other);
  }
  // Batch searches are replayed through _msearch, the path bulk matching takes in production.
  const batches = searches.filter(({ batch }) => batch);
  for (let start = 0; start < batches.length; start += 50) {
    const chunk = batches.slice(start, start + 50);
    // Totals are observation only (hits, scores and order unchanged): asking for them turns the
    // blocked bodies (track_total_hits: false) into real verdicts on the _msearch path.
    const bodies = chunk.map(({ params }) => ({ ...buildRequest(new RequestInput(params)), track_total_hits: true }));
    const es = await askBatch('elasticsearch', bodies);
    const other = await askBatch('elasticsearch', bodies, 'deces_calibration');
    const surch = await askBatch('surch', bodies);
    for (let i = 0; i < chunk.length; i++) {
      await examine(chunk[i], bodies[i], `msearch.${searchForm(bodies[i])}`, es[i], surch[i], other[i]);
    }
  }
  process.stdout.write(JSON.stringify(result));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
