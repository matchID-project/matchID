import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './evidence.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
import { P, digest, hash as isHash } from './reframe.mjs';
for (const k of 'profil.json identite top_ids different_values not_compared_values error url bodySha caseSha sample dsl cursor seed redis jwt'.split(
  ' ',
))
  test('deny ' + k, () => {
    for (const status of ['PASS', 'FAIL', 'PARTIAL', 'READY'])
      assert.throws(() => m.encode([{ status, [k]: 'canary' }]));
  });
test('key disposal after failure', async () => {
  let saved;
  await assert.rejects(
    m.driver(async (x) => {
      saved = x;
      const s = m.encode([{ candidate: x.token('id', 'canary') }]);
      assert.ok(!s.includes('canary'));
      throw Error();
    }),
  );
  assert.throws(() => saved.token('id', 1));
});

import { statSync, rmSync, mkdtempSync } from 'node:fs';
test('token domains, invalid JSON values and disposal', async () => {
  let saved;
  await m.driver((x) => {
    saved = x;
    x.joins.set('a', 2);
    for (const v of [NaN, null, undefined, Infinity])
      assert.throws(() => x.token('id', v));
    assert.throws(() => x.token('', 2));
    assert.notEqual(x.token('id', 2), x.token('rank', 2));
  });
  assert.equal(saved.joins.size, 0);
  assert.throws(() => saved.token('id', 2));
});
const h = digest('evidence');
const audits = Object.fromEntries(
  'archive manifest settings logs counts inventory reviewer monthly identity clock recipe count isolation'
    .split(' ')
    .map((k) => [k, true]),
);
const group = {
  cores: [1.5],
  cpuSeconds: 3,
  maxRss: 4,
  maxMemory: 5,
  elapsedSeconds: 2,
  maxGapSeconds: 2,
  meanCores: 1.5,
  p50Cores: 1.5,
  p95Cores: 1.5,
  maxCores: 1.5,
  throttledSeconds: 0,
  startMemory: 4,
  endMemory: 5,
  maxAnon: 3,
  maxFile: 2,
  lifetimePeak: 6,
};
// One complete value per non-marker artifact. Each reaches the content check.
const documents = {
  'es-audit.json': {
    run: 'E21',
    reviewer: h,
    details: Object.fromEntries(
      Object.keys(audits).map((k) => [
        k,
        { observed: true, expected: true, reason: 'verified' },
      ]),
    ),
    checks: audits,
    status: 'PASS',
    failure: null,
    wall: 690.758,
    L: null,
    root: h,
    engine: { platform: h, config: h },
    handoff: h,
    id: h,
  },
  'pass-manifest.json': {
    bootId: '11111111-2222-3333-4444-555555555555',
    zone: P.zone,
    flavor: 'PRO2-L',
    kernel: '6.8.0-31-generic',
    fsUuid: '11111111-2222-3333-4444-666666666666',
    mountOptions: 'rw,noatime,commit=30',
    phase: 'U',
    phaseHash: h,
    inventoryHash: h,
    inodes: 1,
    latency: 1,
    queueDepth: 1,
    dirtyBytes: 0,
    iops: 5000,
    source: h,
    summary: { engine: group, producer: group },
    windows: {},
    sealed: h,
  },
  'phase-0.json': await run(io, {
    release: h,
    backend: h,
    mapping: h,
    ES: h,
    surch: h,
    plan: h,
  }),
  'decision.json': {
    decision: 'PASS',
    P3: 'OPEN',
    forms: ['F1', 'csv'],
    excluded: [
      {
        form: 'F5',
        feature: 'sort',
        reason: 'unsupported',
        release: h,
        owner: h,
      },
    ],
    index: {
      P4: 'PASS',
      strict: 'OPEN',
      dispersion: 'not measured',
      ratio: 1.1,
      ratios: [1, 1, 1],
      es: { n: 1, wall: 1, rate: 1 },
      surch: {
        n: 3,
        walls: [1, 1, 1],
        rates: [1, 1, 1],
        mean: 1,
        median: 1,
        range: 0,
        sd: 0,
        cv: 0,
        spread: 0,
      },
    },
    scale: 'PASS',
    U: {
      planned: 1,
      omitted: 0,
      P1: 'PASS',
      report: {
        search: {
          e: { client: [1, 1, 1], service: [1, 1, 1], n: 1 },
          s: { client: [1, 1, 1], service: [1, 1, 1], n: 1 },
          status: 'PASS',
        },
      },
    },
    B: { planned: 1, omitted: 0, P2: 'PASS' },
  },
};
// Every object of a document, with the path that reaches it.
function* objects(x, path = []) {
  if (x === null || typeof x !== 'object') return;
  if (!Array.isArray(x)) yield path;
  // Array members share one shape. The first one stands for all of them.
  for (const [k, v] of Object.entries(x).slice(0, Array.isArray(x) ? 1 : 99))
    yield* objects(v, [...path, k]);
}
const at = (x, path) => path.reduce((y, k) => y[k], x);
test('non-marker artifacts pass only their own fields', () => {
  for (const [name, value] of Object.entries(documents))
    assert.deepEqual(JSON.parse(m.artifact(name, value)), value, name);
});
test('prohibited keys never reach a non-marker artifact, at any depth', () => {
  for (const [name, value] of Object.entries(documents))
    for (const path of [[], [...objects(value)].at(-1)])
      for (const key of 'bodySha caseSha top_ids identite cursor seed redis dsl sample error birthDate uid NOM PRENOM after_key scroll_id jobId __proto'.split(
        ' ',
      ))
        for (const canary of [h, 'canary', 1, null, {}]) {
          const x = structuredClone(value);
          at(x, path)[key] = canary;
          assert.throws(
            () => m.artifact(name, x),
            /artifact/,
            [name, ...path, key].join('.'),
          );
        }
});
test('allowed fields refuse free text, unlabelled hashes and non-values', () => {
  for (const [name, value] of Object.entries(documents))
    for (const path of objects(value))
      for (const key of Object.keys(at(value, path)))
        for (const canary of [
          'Dupont Marie',
          'https://example.invalid',
          'eyJabc.def.ghi',
          '1980-01-01',
          'sha256:' + h,
          ...(isHash(at(value, path)[key]) ? [] : [h]),
          NaN,
          undefined,
          new Date(0),
        ]) {
          const x = structuredClone(value);
          at(x, path)[key] = canary;
          assert.throws(
            () => m.artifact(name, x),
            /artifact/,
            [name, ...path, key, String(canary)].join(' '),
          );
        }
});
test('artifacts need a value, a known name and a matching marker', () => {
  for (const name of [...Object.keys(documents), 'READY.json'])
    for (const value of [undefined, null, [], 'PASS', 1, {}])
      assert.throws(() => m.artifact(name, value), name);
  assert.throws(() => m.artifact('profil.json', {}));
  assert.throws(() => m.artifact('READY.json', { status: 'DONE' }));
  assert.equal(
    m.artifact('READY.json', { status: 'READY' }),
    '{"status":"READY"}',
  );
});
test('counts are integers, run is an identifier, tokens take plain JSON', async () => {
  for (const key of 'ordinal group bytes items retries failures'.split(' '))
    assert.throws(() => m.encode([{ [key]: 1.5 }]), key);
  for (const run of [1, 1.5, 'E21', 'canary'])
    assert.throws(() => m.encode([{ run }]));
  m.encode([{ run: h }]);
  await m.driver(({ token }) => {
    for (const v of [
      new Date(0),
      { at: new Date(0) },
      [new Date(0)],
      { toJSON: () => 'x' },
      new (class {
        toJSON() {
          return 'x';
        }
      })(),
      () => 1,
    ])
      assert.throws(() => token('id', v));
    assert.match(token('id', { a: [1, 'x', { b: true }] }), /^h1_/);
  });
});
test('exclusive private publication', (t) => {
  const dir = mkdtempSync('./.evidence-'),
    p = dir + '/a.ndjson';
  t.after(() => rmSync(dir, { recursive: true }));
  const rows = [{ status: 'N/A', fault: 'cursor' }];
  m.publish(p, rows);
  assert.equal(statSync(p).mode & 511, 384);
  assert.throws(() => m.publish(p, rows));
  assert.throws(() => m.encode([]));
});
