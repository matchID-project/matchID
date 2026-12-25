import { createServer } from 'node:http';
import { once } from 'node:events';
import { settings } from './serving.mjs';

// A local HTTP double with a real request cache and the counters read by
// cacheSnapshot. It proves the harness, never an engine.
export async function engine({
  kind = 'es',
  index = 'deces-fixture',
  docs = 1,
  cacheMsearch = false,
  respond,
} = {}) {
  const cached = new Set();
  const state = {
    index,
    docs,
    requests: [],
    hits: 0,
    queryHits: 0,
    writes: 0,
    registered: false,
    scrape: true,
    settings: {
      ...settings,
      'index.uuid': 'uuid-1',
      'index.blocks.write': true,
    },
    segments: { _0: { num_docs: docs, size_in_bytes: 1 } },
    alias: [index],
    status: 'green',
  };
  const item = () => ({
    status: 200,
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0 },
    hits: {
      total: { value: 1, relation: 'eq' },
      hits: [{ _index: index, _id: '1', _score: 1 }],
    },
  });
  function lookup(key, use) {
    if (!use) return;
    if (cached.has(key)) {
      state.hits++;
      state.registered = true;
    }
    cached.add(key);
  }
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url, 'http://localhost');
    const send = (data, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const operation = url.pathname.split('/').at(-1);
    if (req.method === 'HEAD') return res.end();
    if (operation === 'scroll') {
      state.requests.push({ url: req.url, body });
      return send(item());
    }
    if (operation === '_search' || operation === '_msearch') {
      state.requests.push({ url: req.url, body });
      if (operation === '_search') {
        const option = url.searchParams.get('request_cache');
        const byDefault =
          kind === 'surch' ||
          String(state.settings['index.requests.cache.enable']) === 'true';
        lookup(body, option === null ? byDefault : option === 'true');
        const query = JSON.parse(body);
        const result = item();
        if (
          query.aggs?.department?.terms?.field === 'DEPARTEMENT_NAISSANCE.raw'
        )
          result.aggregations = { department: { buckets: [] } };
        return send(respond?.(query, req.url) ?? result);
      }
      const lines = body
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l));
      const responses = [];
      for (let i = 0; i < lines.length; i += 2) {
        lookup(
          'm' + JSON.stringify(lines[i + 1]),
          cacheMsearch || lines[i].request_cache === true,
        );
        responses.push(item());
      }
      return send({ responses });
    }
    if (url.pathname === '/_prometheus_metrics') {
      if (!state.scrape) return send({}, 503);
      return res.end(
        '# TYPE surch_up gauge\nsurch_up 1\n' +
          (state.registered
            ? 'surch_search_cache_hit_total ' + state.hits + '\n'
            : ''),
      );
    }
    if (url.pathname.includes('/_stats/'))
      return state.scrape
        ? send({
            indices: {
              [index]: {
                total: {
                  query_cache: { hit_count: state.queryHits },
                  request_cache: { hit_count: state.hits },
                  indexing: { index_total: state.writes },
                },
              },
            },
          })
        : send({}, 503);
    if (operation === '_settings')
      return send({
        [index]: {
          settings: Object.fromEntries(
            Object.entries(state.settings).map(([k, v]) => [k, String(v)]),
          ),
        },
      });
    if (url.pathname === '/_alias/deces')
      return send(
        Object.fromEntries(
          state.alias.map((k) => [k, { aliases: { deces: {} } }]),
        ),
      );
    if (url.pathname.startsWith('/_cluster/health'))
      return send({ status: state.status, timed_out: false });
    if (operation === '_segments')
      return send({
        indices: { [index]: { shards: { 0: [{ segments: state.segments }] } } },
      });
    if (operation === '_count')
      return send({
        count: state.docs,
        _shards: { total: 1, successful: 1, failed: 0 },
      });
    return send({}, 404);
  });
  return { state, index, kind, ...(await serve(server)) };
}
export async function serve(server) {
  // A long synchronous fixture step must not expire an idle connection.
  server.keepAliveTimeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  };
}
