import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import {
  chooseFilters,
  chooseScaleFilter,
  compareWide,
  runWideProbe,
  widePhases,
  wideSearch,
} from './wide-probe.mjs';

const bucket = (key, doc_count) => ({ key, doc_count });
const reply = (n, aggregations) =>
  Buffer.from(
    JSON.stringify({
      _shards: { successful: 1, failed: 0 },
      hits: { total: { value: n, relation: 'eq' } },
      aggregations,
    }),
  );

test('selects the largest eligible buckets with stable ties', async () => {
  const filters = await chooseFilters(async (body) => {
    assert.equal(body.size, 0);
    assert.equal(body.aggs.sex.terms.field, 'SEXE');
    assert.equal(body.aggs.department.terms.field, 'DEPARTEMENT_NAISSANCE');
    return reply(27005, {
      sex: { buckets: [bucket('wide-b', 10000), bucket('wide-a', 10000)] },
      department: {
        buckets: [bucket('too-wide', 2049), bucket('narrow', 2048)],
      },
    });
  });
  assert.deepEqual(filters, { sex: 'wide-a', department: 'narrow' });
  await assert.rejects(
    chooseFilters(async () =>
      reply(27005, {
        sex: { buckets: [bucket('too-small', 2048)] },
        department: { buckets: [] },
      }),
    ),
  );
});

test('scale filters use the indexed count and a bounded city-code fallback', async () => {
  const fields = [];
  const search = async (body) => {
    const { field, size } = body.aggs.filter.terms;
    fields.push(field);
    const candidates = {
      SEXE: [bucket('fixture-wide', 330000)],
      DEPARTEMENT_NAISSANCE: [bucket('fixture-oversize', 2049)],
      CODE_INSEE_NAISSANCE: [bucket('fixture-code', 2048), bucket('fixture-smaller', 2047)],
    };
    assert.equal(size, field === 'SEXE' ? 10 : field === 'DEPARTEMENT_NAISSANCE' ? 256 : 65536);
    return reply(940000, { filter: { buckets: candidates[field] } });
  };
  assert.deepEqual(await chooseScaleFilter(search, 940000, true),
    { CODE_INSEE_NAISSANCE: 'fixture-code' });
  assert.deepEqual(await chooseScaleFilter(search, 940000, false), { SEXE: 'fixture-wide' });
  assert.deepEqual(fields, ['DEPARTEMENT_NAISSANCE', 'CODE_INSEE_NAISSANCE', 'SEXE']);
  await assert.rejects(chooseScaleFilter(search, 939999, false));
});

test('scale refuses a full fallback bucket response even without a truncation flag', async () => {
  await assert.rejects(chooseScaleFilter(async ({ aggs }) => {
    const { field, size } = aggs.filter.terms;
    return reply(969803, {
      filter: { buckets: field === 'CODE_INSEE_NAISSANCE'
        ? Array(size).fill(bucket('invented', 1))
        : [bucket('too-wide', 5000)] },
    });
  }, 969803, true), /bucket limit or truncated aggregation/);
});

test('scale accepts complete SEXE and department results at their request sizes', async () => {
  const search = async ({ aggs }) => {
    const { size, field } = aggs.filter.terms;
    const count = field === 'SEXE' ? 10000 : 2000;
    return reply(100000, {
      filter: { buckets: Array.from({ length: size }, (_, index) => bucket(String(index), index ? 1 : count)) },
    });
  };
  assert.deepEqual(await chooseScaleFilter(search, 100000, false), { SEXE: '0' });
  assert.deepEqual(await chooseScaleFilter(search, 100000, true), { DEPARTEMENT_NAISSANCE: '0' });
});

test('warms and measures serial alias searches with the same parsed body per leg', async () => {
  const bodies = [];
  let phaseIndex = 0;
  let active = false;
  const search = wideSearch(
    'http://unused',
    performance.now() + 10000,
    async (url, init) => {
      assert.equal(url, 'http://unused/deces/_search?request_cache=false');
      const phase = widePhases[phaseIndex];
      bodies.push(init.body);
      const body = JSON.parse(init.body);
      assert.equal(body.size, 0);
      assert.equal(body.track_total_hits, true);
      const filter = body.query?.bool.filter[0].term;
      assert.deepEqual(
        filter,
        phase === 'openCity'
          ? undefined
          : phase === 'narrowCity'
            ? { DEPARTEMENT_NAISSANCE: 'test-narrow' }
            : { SEXE: 'test-wide' },
      );
      const agg = body.aggs.probe;
      assert.deepEqual(
        agg,
        phase === 'wideCount'
          ? { cardinality: { field: 'COMMUNE_NAISSANCE.raw' } }
          : {
              terms: {
                field:
                  phase === 'wideReference'
                    ? 'CODE_INSEE_NAISSANCE'
                    : 'COMMUNE_NAISSANCE.raw',
                size: 10000,
              },
            },
      );
      const docs =
        phase === 'openCity' ? 27005 : phase === 'narrowCity' ? 1 : 7500;
      return new Response(
        reply(docs, {
          probe:
            phase === 'wideCount'
              ? { value: 2 }
              : { buckets: [bucket('private-key', 1)] },
        }),
      );
    },
  );
  const fixtureSearch = async (body) => {
    assert.equal(active, bodies.length % 105 >= 5);
    return search(body);
  };
  const { legs, comparison } = await runWideProbe(
    fixtureSearch,
    { sex: 'test-wide', department: 'test-narrow' },
    async (phase, work) => {
      assert.equal(phase, widePhases[phaseIndex]);
      active = true;
      const result = await work();
      active = false;
      phaseIndex++;
      return result;
    },
  );
  assert.equal(new Set(bodies).size, 525);
  for (const phase of widePhases) {
    const leg = legs[phase];
    assert.equal(leg.requests, 100);
    assert.ok(
      leg.p50Ms > 0 && leg.p50Ms <= leg.p95Ms && leg.p95Ms <= leg.maxMs,
    );
    assert.equal(leg.buckets ?? leg.cardinality, phase === 'wideCount' ? 2 : 1);
  }
  assert.doesNotMatch(
    JSON.stringify({ legs, comparison }),
    /test-wide|test-narrow|private-key/,
  );
});

test('retains only directional differences and equality of bucket totals', () => {
  const terms = widePhases.filter((p) => p !== 'wideCount');
  const data = (rows) =>
    Object.fromEntries(terms.map((phase) => [phase, rows]));
  const es = data([
    ['missing', 3],
    ['shared', 1],
  ]);
  const surch = data([
    ['shared', 2],
    ['new-1', 1],
    ['new-2', 1],
  ]);
  assert.deepEqual(compareWide(es, surch).wideCity, {
    missing: 1,
    extra: 2,
    changed: 1,
    equalBucketTotals: 1,
  });
});

test('rejects truncated terms during filter discovery and in earlier measured replies', async () => {
  const truncated = { buckets: [bucket('invented', 7500)], sum_other_doc_count: 2 };
  await assert.rejects(chooseFilters(async () => reply(27005, {
    sex: truncated,
    department: { buckets: [bucket('invented-narrow', 7)] },
  })));
  let calls = 0;
  await assert.rejects(runWideProbe(
    async () => reply(7500, {
      probe: ++calls === 6 ? truncated : { buckets: truncated.buckets },
    }),
    { sex: 'invented' },
    async (_phase, work) => work(),
    ['wideCity'],
  ));
});

test('an expired search budget leaves a separate leg budget usable', async () => {
  const send = async () => new Response('invented');
  const expired = wideSearch('http://unused', performance.now() - 1, send);
  await assert.rejects(expired({}), { name: 'TimeoutError' });
  const next = wideSearch('http://unused', performance.now() + 1000, send);
  assert.equal((await next({})).toString(), 'invented');
});

test('wide search uses the remaining budget after the host acknowledgment', async () => {
  let deadline = performance.now() - 1;
  const search = wideSearch('http://unused', () => deadline, async () => new Response('invented'));
  await assert.rejects(search({}), { name: 'TimeoutError' });
  deadline = performance.now() + 1000;
  assert.equal((await search({})).toString(), 'invented');
});
