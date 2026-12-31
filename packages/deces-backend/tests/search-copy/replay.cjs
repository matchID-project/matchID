// Runs inside the backend container: replays synthetic searches on both engines, straight from the compiled backend.
// Elasticsearch is asked twice (ES, then ES'), to tell its own instability from a gap with surch.
// Reads [{label, params}] on standard input and writes the gaps found.
const { buildRequest } = require('/deces-backend/dist/buildRequest');
const { RequestInput } = require('/deces-backend/dist/models/requestInput');
const { compareSearch, observe } = require('/deces-backend/dist/searchCompare');

const ask = async (engine, body) => {
  const response = await fetch(`http://${engine}:9200/deces/_search`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${engine}: ${response.status}`);
  return observe(await response.json(), body.sort);
};

// How each engine computed the score of one result, for the engines that can tell.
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
  view.setUint32(0, parseInt(bits, 16));
  return view.getFloat32(0);
};

const main = async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const searches = JSON.parse(input);
  const result = { searches: searches.length, unstableElasticsearch: 0, identical: 0, gaps: [] };
  for (const { label, params } of searches) {
    const body = buildRequest(new RequestInput(params));
    const [es, surch] = await Promise.all([ask('elasticsearch', body), ask('surch', body)]);
    const again = await ask('elasticsearch', body);
    if (compareSearch(es, again).verdict !== 'identical') result.unstableElasticsearch++;
    const { verdict, gaps } = compareSearch(es, surch, body.from ?? 0);
    if (verdict === 'identical') result.identical++;
    if (verdict !== 'different') continue;
    const surchHits = new Map(surch.hits.map(hit => [hit.uid, hit]));
    const scores = es.hits.filter(hit => surchHits.has(hit.uid) && surchHits.get(hit.uid).score !== hit.score).map(({ uid, score }) => ({
      uid, es: scoreOf(score), surch: scoreOf(surchHits.get(uid).score), steps: steps(score, surchHits.get(uid).score),
    }));
    const explained = scores.length ? {
      es: await explain('elasticsearch', body, scores[0].uid), surch: await explain('surch', body, scores[0].uid),
    } : undefined;
    result.gaps.push({ label, params, gaps, results: es.hits.length, scores, body, explained });
  }
  process.stdout.write(JSON.stringify(result));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
