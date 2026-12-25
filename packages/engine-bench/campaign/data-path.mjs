// Data path proof. Phase 0 probes cross the real proxy to an HTTP double and
// are compared with what that double received. Pressure and latency samples
// come from the synthetic adapter, so this receipt never licenses a launch.
import { isDeepStrictEqual as equal } from 'node:util';
import { createHash } from 'node:crypto';
import { pages } from './contracts.mjs';
import { P, digest } from './reframe.mjs';
import { expected } from './backend-contract.mjs';
import { headers, outcome, proxy } from './attempts.mjs';
import { cacheSnapshot } from './timed-search.mjs';
import { engine as double, serve } from './engine.fixture.mjs';
import { io as synthetic, pagination } from './phase-adapter.fixture.mjs';
const restored = new Map();
// Serializes, counts and hashes every generated record.
function restore(size, rows) {
  if (restored.has(size)) return restored.get(size);
  const hash = createHash('sha256');
  let docs = 0,
    chunk = '';
  for (const row of rows) {
    chunk += JSON.stringify(row) + '\n';
    if (chunk.length > 65536) {
      hash.update(chunk);
      chunk = '';
    }
    if (row.UID === String(docs)) docs++;
  }
  hash.update(chunk);
  const result = { docs, source: hash.digest('hex') };
  restored.set(size, result);
  return result;
}
export async function adapter({ tamper, engines = {} } = {}) {
  const sides = {};
  for (const name of ['ES', 'surch']) {
    const e = await double({ kind: name.toLowerCase(), ...engines[name] });
    sides[name] = {
      e,
      p: await serve(proxy(new URL(e.url), () => true, e.index)),
      lazyProved: false,
    };
  }
  let requests = 0;
  async function send(base, path, body, method = 'POST') {
    requests++;
    const r = await fetch(base + path, { method, body });
    const text = await r.text();
    return { http: r.status, data: text ? JSON.parse(text) : null };
  }
  const csv = (index, id) =>
    Array.from(
      { length: 50 },
      (_, i) =>
        JSON.stringify({ index }) +
        '\n' +
        JSON.stringify({ size: 3, query: { term: { UID: id + i } } }) +
        '\n',
    ).join('');
  async function probe({ engine, form, positive, variant, mode }) {
    const { e, p } = sides[engine],
      path = '/' + e.index;
    let want, sent, operation;
    if (P.forms.includes(form)) {
      // Undefined options never reach the wire.
      want = JSON.parse(JSON.stringify(expected(form, variant, positive)));
      operation = path + '/_search';
    } else if (form === 'csv') {
      want = csv(e.index, String(variant));
      operation = '/_msearch';
    } else if (form === 'scroll') {
      want = { scroll: '60s', scroll_id: 'cursor-' + variant };
      operation = '/_search/scroll';
    } else if (form === 'id') {
      want = { size: 1, query: { term: { UID: String(variant) } } };
      operation = path + '/_search';
    } else {
      const { http } = await send(p.url, path, undefined, 'HEAD');
      return {
        http,
        errors: 0,
        result: 'PASS',
        fixture: true,
        expected: { form },
        observed: { form },
      };
    }
    sent = structuredClone(want);
    sent = tamper?.({ engine, form, body: sent }) ?? sent;
    const { http, data } = await send(
      p.url,
      operation,
      typeof sent === 'string' ? sent : JSON.stringify(sent),
    );
    let errors = 0;
    try {
      outcome(data, e.index, form === 'csv' ? 50 : 1);
    } catch {
      errors = 1;
    }
    const { url, body } = e.state.requests.at(-1);
    if (form === 'csv') headers(body, e.index);
    const observed = form === 'csv' ? body : JSON.parse(body);
    const policy = operation.endsWith('/_search')
      ? url === operation + '?request_cache=false'
      : url === operation;
    return {
      pagination: pagination(mode),
      http,
      errors,
      result: policy && equal(want, observed) ? 'PASS' : 'FAIL',
      fixture: true,
      expected: want,
      observed,
    };
  }
  const snapshot = (name) => {
    const { e, lazyProved } = sides[name];
    return cacheSnapshot(e.url, e.index, e.kind, {
      profile: 'reframe',
      lazyProved,
    });
  };
  return {
    ...synthetic,
    requests: () => requests,
    restore: (engine, size, rows) => {
      const { docs, source } = restore(size, rows);
      return { ...synthetic.restore(engine, size), docs, source };
    },
    probe,
    async negative(name, size, control) {
      if (control === 'unmapped-department') {
        const { p, e } = sides[name];
        const body = {
          size: 0,
          aggs: {
            department: {
              terms: { field: 'DEPARTEMENT_NAISSANCE.raw', size: 10 },
            },
          },
        };
        const { http, data } = await send(
          p.url,
          '/' + e.index + '/_search',
          JSON.stringify(body),
        );
        if (http !== 200 || data?.error) return false;
        const [result] = outcome(data, e.index);
        return equal(result.aggregations?.department?.buckets, []);
      }
      const { ledger, n, format } = pagination('json');
      pages(ledger, n, format);
      if (control === 'missing-key') delete ledger[0].after_key;
      else if (control === 'nonadvancing-key')
        ledger[1].after_key = ledger[0].after_key;
      else if (control === 'missing-terminal') ledger.pop();
      else return false;
      try {
        pages(ledger, n, format);
        return false;
      } catch {
        return true;
      }
    },
    restart: synthetic.restart,
    async cacheControl(name) {
      const side = sides[name],
        { settings } = side.e.state,
        policy = 'index.requests.cache.enable';
      settings[policy] = true;
      const before = await snapshot(name);
      for (let i = 0; i < 2; i++)
        await send(
          side.e.url,
          '/' + side.e.index + '/_search',
          JSON.stringify({ size: 0, control: true }),
        );
      const after = await snapshot(name);
      settings[policy] = false;
      side.lazyProved = after.request_cache_hits > 0;
      return { before, after };
    },
    cacheSnapshot: snapshot,
    async repeat({ engine, form }) {
      const { e } = sides[engine];
      const r = await probe({ engine, form, positive: true, variant: 0 });
      return r.http === 200 && !r.errors && digest(e.state.requests.at(-1));
    },
    async close() {
      for (const { e, p } of Object.values(sides)) {
        await p.close();
        await e.close();
      }
    },
  };
}
const reply = (change) => ({
  respond: (body) =>
    body.query && body.sort
      ? {
          status: 200,
          timed_out: false,
          _shards: { total: 1, successful: 1, failed: 0 },
          hits: { total: { value: 0, relation: 'eq' }, hits: [] },
          ...change,
        }
      : undefined,
});
export const faults = {
  'request field changed on one engine': {
    tamper: ({ engine, form, body }) =>
      engine === 'surch' && form === 'F10' ? { ...body, size: 9 } : body,
  },
  'missing totals option': {
    tamper({ form, body }) {
      if (form !== 'F8') return body;
      const { track_total_hits: _, ...rest } = body;
      return rest;
    },
  },
  'hidden 429': { engines: { surch: reply({ status: 429 }) } },
  'hidden failed shard': {
    engines: {
      surch: reply({ _shards: { total: 1, successful: 0, failed: 1 } }),
    },
  },
  'cached CSV items': { engines: { ES: { cacheMsearch: true } } },
};
