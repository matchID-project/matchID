// Runs inside the backend container: replays synthetic searches on both engines, straight from the compiled backend.
// Elasticsearch is asked on two indices of the same people, built separately (ES and ES'), to tell its own instability
// from a gap with surch.
// Reads [{label, params}] on standard input and writes the gaps found.
const { buildRequest } = require('/deces-backend/dist/buildRequest');
const { RequestInput } = require('/deces-backend/dist/models/requestInput');
const { compareSearch, observe } = require('/deces-backend/dist/searchCompare');

const ask = async (engine, body, index = 'deces') => {
  const response = await fetch(`http://${engine}:9200/${index}/_search`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${engine}: ${response.status}`);
  return observe(await response.json(), body.sort);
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
    const { gaps } = compareSearch(es, surch);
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
  const result = { searches: searches.length, identical: 0, gaps: [], unstable: [] };
  for (const { label, params } of searches) {
    const body = buildRequest(new RequestInput(params));
    const [es, surch] = await Promise.all([ask('elasticsearch', body), ask('surch', body)]);
    const other = await ask('elasticsearch', body, 'deces_calibration');
    const { verdict, gaps } = compareSearch(es, surch, body.from ?? 0);
    const calibration = compareSearch(es, other, body.from ?? 0);
    if (calibration.verdict === 'different') {
      const otherHits = new Map(other.hits.map(hit => [hit.uid, hit.score]));
      const first = es.hits.find(hit => otherHits.has(hit.uid) && otherHits.get(hit.uid) !== hit.score);
      result.unstable.push({
        label, params, gaps: calibration.gaps, es: scoreOf(first?.score), other: scoreOf(otherHits.get(first?.uid)), surchDiffers: verdict === 'different',
        surchMatchesOther: compareSearch(other, surch, body.from ?? 0).verdict === 'identical',
      });
    }
    if (verdict === 'identical') result.identical++;
    if (verdict !== 'different') continue;
    const surchHits = new Map(surch.hits.map(hit => [hit.uid, hit]));
    const scores = es.hits.filter(hit => surchHits.has(hit.uid) && surchHits.get(hit.uid).score !== hit.score).map(({ uid, score }) => ({
      uid, es: scoreOf(score), surch: scoreOf(surchHits.get(uid).score), steps: steps(score, surchHits.get(uid).score),
    }));
    const explained = scores.length ? await explain('elasticsearch', body, scores[0].uid) : undefined;
    result.gaps.push({
      label, params, gaps, elasticsearchUnstable: calibration.verdict === 'different',
      results: es.hits.length, scores, isolated: await isolate(body), body, explained,
    });
  }
  process.stdout.write(JSON.stringify(result));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
