import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './native-restore.mjs';
import { P, digest, sha } from './reframe.mjs';
const h = digest(1),
  g = {
    slot: 'S-A',
    immutable: true,
    closedFailure: h,
    index: 'deces-test',
    engine: 'surch',
    prefix: 'p',
    codec: 'v1',
    success: true,
    shards: 1,
    failed: 0,
    docs: P.docs,
    alias: 'deces',
    generation: h,
    root: h,
    image: h,
    recipe: h,
    inventory: h,
  };
test('no global state', () => {
  assert.equal(m.restoreBody('deces-test').include_global_state, false);
  assert.throws(() => m.restoreBody('deces'));
  m.snapshot(g, g);
});
for (const patch of [
  { slot: 'S-B' },
  { codec: 'v2' },
  { shards: 0 },
  { failed: 1 },
  { prefix: 'q' },
  { docs: 1 },
  { root: null },
])
  test('reject ' + Object.keys(patch), () =>
    assert.throws(() => m.snapshot({ ...g, ...patch }, g)),
  );
test('absent generation never builds', () =>
  assert.rejects(m.restore({ now: () => 1, generation: () => null }, g)));
import { settings } from './serving.mjs';
import { controls } from './contracts.mjs';
import { sortProof, run as phase0 } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
import { engine as double } from './engine.fixture.mjs';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const walks = (delta = 1) =>
  controls.map((c) => ({ ...c, eligible: true, delta }));
// A complete host for one engine. `wall` is spent by the first query.
function host(engine = 'surch', { wall = 100, ...patch } = {}) {
  let now = 0,
    running = [];
  const calls = [];
  const index = 'deces-test';
  const gen = {
    ...g,
    engine,
    slot: engine === 'ES' ? 'E21' : 'S-A',
  };
  const io = {
    calls,
    pin: { ...gen, index, reference: 'E21', sorts: sortProof(walks()) },
    now: () => now,
    generation: () => gen,
    engines: () => running,
    isolated: () => true,
    disk: () => ({ block: 'b', volume: 'v', blank: true, fresh: true }),
    drop: () => calls.push('drop') > 0,
    native(_, body) {
      calls.push('native');
      io.body = body;
      running = [engine];
    },
    reopen() {
      calls.push('reopen');
      running = [engine];
    },
    inspect: () => ({
      alias: 'deces',
      image: h,
      index,
      green: true,
      readOnly: true,
      generation: h,
      uuid: 'uuid',
      segments: h,
      dateMetadata: true,
      settings: { [index]: { settings } },
    }),
    counts: (name) => {
      calls.push('count ' + name);
      return Array.from({ length: 7 }, (_, i) => ({
        t: 5 * i,
        docs: P.docs,
        shards: 1,
        writes: 0,
      }));
    },
    firstQuery: () => {
      now = wall;
      return true;
    },
    controls: () => {
      calls.push('controls');
      return engine === 'ES' ? true : walks();
    },
    baseline: () =>
      calls.push('baseline') && {
        request_cache_hits: 0,
        query_cache_hits: 0,
        request_cache_enabled: false,
        query_cache_enabled: false,
      },
    ...patch,
  };
  return io;
}
const run = (io, previous) => m.restore(io, io.pin, previous);
test('both engines restore in order with their own generation', async () => {
  const s = host();
  const x = await run(s);
  assert.equal(x.uuid, 'uuid');
  assert.deepEqual(s.calls, [
    'drop',
    'native',
    'count deces-test',
    'count deces',
    'controls',
    'baseline',
  ]);
  assert.equal(s.body, undefined);
  const e = host('ES');
  await run(e);
  assert.deepEqual(e.body, m.restoreBody('deces-test'));
  assert.ok(e.calls.includes('controls'));
});
const live = (engine, change) => ({
  inspect: () => ({ ...host(engine).inspect(), ...change }),
});
const count = (row) => ({
  counts: () =>
    host()
      .counts('x')
      .map((r) => ({ ...r, ...row })),
});
for (const [name, engine, patch] of [
  ['idle engine', 'surch', { engines: () => ['ES'] }],
  ['idle engine of the same kind', 'ES', { engines: () => ['ES'] }],
  ['unproved isolation', 'surch', { isolated: () => false }],
  [
    'reused Block',
    'surch',
    { disk: () => ({ block: 'b', volume: 'v', blank: true, fresh: false }) },
  ],
  [
    'occupied volume',
    'surch',
    { disk: () => ({ block: 'b', volume: 'v', blank: false, fresh: true }) },
  ],
  [
    'missing Block identity',
    'surch',
    { disk: () => ({ volume: 'v', blank: true, fresh: true }) },
  ],
  ['failed cache drop', 'surch', { drop: () => false }],
  [
    'ES request cache on',
    'ES',
    live('ES', {
      settings: {
        'deces-test': {
          settings: { ...settings, 'index.requests.cache.enable': true },
        },
      },
    }),
  ],
  [
    'ES query cache on',
    'ES',
    live('ES', {
      settings: {
        'deces-test': {
          settings: { ...settings, 'index.queries.cache.enabled': true },
        },
      },
    }),
  ],
  ['ES settings absent', 'ES', live('ES', { settings: {} })],
  ['wrong live generation', 'surch', live('surch', { generation: digest(2) })],
  ['wrong concrete index', 'surch', live('surch', { index: 'deces-other' })],
  ['writable index', 'surch', live('surch', { readOnly: false })],
  ['missing date metadata', 'surch', live('surch', { dateMetadata: false })],
  ['wrong count', 'surch', count({ docs: P.docs - 1 })],
  ['failed shard', 'surch', count({ shards: 0 })],
  ['concurrent writes', 'surch', count({ writes: 1 })],
  ['invalid first query', 'surch', { firstQuery: () => false }],
  [
    'changed sort eligibility',
    'surch',
    {
      controls: () =>
        walks().map((c) =>
          c.field === 'SEXE' ? c : { ...c, eligible: false, delta: 0 },
        ),
    },
  ],
  ['missing SEXE walk', 'surch', { controls: () => walks(0) }],
  ['surch past 360 s', 'surch', { wall: 361 }],
  ['ES past 660 s', 'ES', { wall: 661 }],
  ['unmeasured wall', 'surch', { wall: 29 }],
])
  test('restore refuses ' + name, async () => {
    const { wall, ...rest } = patch;
    const io = host(engine, wall ? { wall } : {});
    await run(host(engine));
    await assert.rejects(run(Object.assign(io, rest)));
    assert.ok(!io.calls.includes('baseline'));
  });
test('an extra or missing engine after the restore is refused', async () => {
  for (const after of [[], ['ES'], ['surch', 'ES']]) {
    let n = 0;
    await assert.rejects(
      run(host('surch', { engines: () => (n++ ? after : []) })),
    );
  }
});
test('restore limits differ by engine', async () => {
  await run(host('surch', { wall: 360 }));
  await run(host('ES', { wall: 660 }));
});
test('serving snapshot is S-A whatever its speed and never ES on S-A', () => {
  for (const slot of ['S-B', 'S-C'])
    assert.throws(() =>
      m.snapshot({ ...g, slot }, { ...g, slot, reference: slot }),
    );
  const es = { ...g, engine: 'ES' };
  for (const slot of ['E21', 'E-new'])
    m.snapshot(
      { ...es, slot },
      { ...es, slot, reference: slot, closedFailure: h },
    );
  for (const slot of ['S-A', 'other'])
    assert.throws(() =>
      m.snapshot({ ...es, slot }, { ...es, slot, reference: slot }),
    );
  assert.throws(() =>
    m.snapshot({ ...es, slot: 'E-new' }, { ...es, reference: 'E21' }),
  );
});
test('proof reopen keeps volume, UUID, segments and cache policy', async () => {
  const previous = await run(host('ES', { wall: 600 }));
  const next = host('ES', { wall: 120 });
  await run(next, previous);
  assert.ok(next.calls.includes('reopen') && !next.calls.includes('native'));
  for (const patch of [
    { engines: () => ['surch'] },
    { disk: () => ({ block: 'other', volume: 'v' }) },
    { disk: () => ({ block: 'b', volume: 'other' }) },
    live('ES', { uuid: 'other' }),
    live('ES', { segments: digest(2) }),
    live('ES', {
      settings: {
        'deces-test': {
          settings: { ...settings, 'index.requests.cache.enable': true },
        },
      },
    }),
  ])
    await assert.rejects(run(Object.assign(host('ES'), patch), previous));
  await assert.rejects(run(host('ES', { wall: 121 }), previous));
  await assert.rejects(run(host('surch'), previous));
  await assert.rejects(run(host('ES'), { ...previous, generation: digest(2) }));
});
// Live reopen adapter against an HTTP engine and a recording container client.
async function reopenable(t) {
  const e = await double({ index: 'deces-test', docs: P.docs });
  t.after(() => e.close());
  let time = 0,
    running = false;
  const commands = [],
    extra = [],
    pin = host('ES').pin;
  const system = {
    now: () => time,
    sleep: async (s) => {
      time += s;
    },
    docker(args) {
      commands.push(args[0]);
      if (args[0] === 'start') running = true;
      if (args[2] === '{{.Image}}') return 'sha256:' + h;
      if (args[0] === 'inspect') return 'v\n\n';
      return (
        extra.map((x) => x + '\n').join('') +
        'engine-bench-ext-surch-proxy\tnode\n' +
        'engine-bench-ext-es-backend\tmatchid/deces-backend:ref10k\n' +
        'engine-bench-ext-es-redis\tredis:7.2-alpine\n' +
        (running ? 'bench-es\tdocker.elastic.co/elasticsearch@sha256:0\n' : '')
      );
    },
  };
  const request = {
    url: e.url,
    container: 'bench-es',
    generation: host('ES').generation(),
    previous: {
      disk: { block: 'b', volume: 'v' },
      index: 'deces-test',
      generation: h,
      uuid: 'uuid-1',
      segments: digest([['0', [[['_0', P.docs, 1]]]]]),
    },
  };
  // What the pinned adapter reads from the provider and the supervisor.
  const evidence = {
    isolated: true,
    disk: { block: 'b', volume: 'v' },
    previous: digest(request.previous),
  };
  return { e, system, request, evidence, pin, commands, extra };
}
test('live reopen rereads both cache settings from the engine', async (t) => {
  const { e, system, request, evidence, pin, commands } = await reopenable(t);
  const x = await m.reopen(request, evidence, pin, system);
  assert.equal(x.wall, 60);
  assert.equal(x.baseline.request_cache_enabled, false);
  assert.equal(x.baseline.query_cache_enabled, false);
  assert.ok(commands.indexOf('ps') < commands.indexOf('start'));
  assert.equal(commands.filter((c) => c === 'start').length, 1);
  assert.match(e.state.requests[0].url, /request_cache=false/);
});
for (const [name, change] of Object.entries({
  'request cache enabled': ({ e }) =>
    (e.state.settings['index.requests.cache.enable'] = true),
  'query cache enabled': ({ e }) =>
    (e.state.settings['index.queries.cache.enabled'] = true),
  'cache setting absent': ({ e }) =>
    delete e.state.settings['index.requests.cache.enable'],
  'changed UUID': ({ e }) => (e.state.settings['index.uuid'] = 'uuid-2'),
  'changed segments': ({ e }) =>
    (e.state.segments._1 = { num_docs: 1, size_in_bytes: 1 }),
  'writable index': ({ e }) => delete e.state.settings['index.blocks.write'],
  'second alias target': ({ e }) => e.state.alias.push('deces-other'),
  'missing document': ({ e }) => e.state.docs--,
  'never green': ({ e }) => (e.state.status = 'red'),
  'unreadable counters': ({ e }) => (e.state.scrape = false),
  'other volume': ({ evidence }) => (evidence.disk.volume = 'w'),
  'other Block': ({ evidence }) => (evidence.disk.block = 'c'),
  'volume absent from the container': ({ request, evidence }) => {
    evidence.disk.volume = request.previous.disk.volume = 'w';
    evidence.previous = digest(request.previous);
  },
  'missing isolation': ({ evidence }) => delete evidence.isolated,
  'host facts from the caller': ({ request, evidence }) =>
    (request.host = structuredClone(evidence)),
  'an earlier restore the host never saw': ({ request }) =>
    (request.previous.wall = 1),
  'absent host evidence': (x) => (x.evidence = undefined),
  'remote endpoint': ({ request }) => (request.url = 'http://example.invalid'),
  ...Object.fromEntries(
    [
      'bench-surch\tx',
      'other\tghcr.io/rhanka/surch@sha256:0',
      // The stack prefix is no pass. Only its declared members are.
      'engine-bench-ext-surch\tx',
      'engine-bench-ext-es\tx',
      'engine-bench-ext-es\tdocker.elastic.co/elasticsearch:8.6.1',
      'engine-bench-ext-surch-proxy2\tnode',
      'engine-bench-ext-surch-proxy\tghcr.io/rhanka/surch:1',
      'engine-bench-ext-es-backend\tdocker.elastic.co/elasticsearch:8.6.1',
    ].map((line) => [
      'idle ' + line.replace('\t', ' on '),
      ({ extra }) => extra.push(line),
    ]),
  ),
}))
  test('live reopen refuses ' + name, async (t) => {
    const x = await reopenable(t);
    change(x);
    await assert.rejects(m.reopen(x.request, x.evidence, x.pin, x.system));
    if (name.startsWith('idle')) assert.deepEqual(x.commands, ['ps']);
  });
test('live reopen counts writes on the concrete index and sorts shards', async (t) => {
  const x = await reopenable(t),
    seen = [];
  const shards = { 1: [{ segments: {} }], 0: [{ segments: {} }] };
  const request = async (url, options) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path.endsWith('/_segments'))
      return Response.json({ indices: { 'deces-test': { shards } } });
    return fetch(url, options);
  };
  const live = m.proof(
    { ...x.request, host: x.evidence },
    { ...x.system, request },
  );
  await live.counts('deces');
  const stats = seen.filter((p) => p.includes('_stats'));
  assert.ok(stats.length > 1);
  for (const p of stats) assert.equal(p, '/deces-test/_stats/indexing');
  const list = Object.entries;
  try {
    const { segments } = await live.inspect();
    // Another listing order of the same shards is the same index.
    Object.entries = (o) => (o === shards || o?.[1]?.[0]?.segments ? list(o).reverse() : list(o));
    assert.equal((await live.inspect()).segments, segments);
  } finally {
    Object.entries = list;
  }
});
test('failed ES sort controls stop the restore', async () => {
  const ok = { ok: true };
  await run(host('ES', { controls: () => [ok, ok, ok, ok] }));
  for (const controls of [
    false,
    null,
    undefined,
    [],
    [ok, ok, ok],
    [ok, ok, ok, { ok: false }],
    [ok, ok, ok, ok, ok],
  ]) {
    const x = host('ES', { controls: () => controls });
    await assert.rejects(run(x), JSON.stringify(controls));
    assert.ok(!x.calls.includes('baseline'));
  }
  await assert.rejects(
    run(
      host('ES', {
        controls: () => {
          throw Error('shard failure');
        },
      }),
    ),
  );
});
test('run-b dispatches the reopen and denies it without a release', (t) => {
  const dir = mkdtempSync(
    fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
  );
  t.after(() => rmSync(dir, { recursive: true }));
  const log = join(dir, 'docker'),
    node = join(dir, 'node');
  writeFileSync(node, '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'request.json'), '{}');
  const call = (REFRAME_NODE) =>
    spawnSync(
      '/bin/bash',
      [
        fileURLToPath(new URL('run-b.sh', import.meta.url)),
        '--reopen',
        join(dir, 'request.json'),
      ],
      {
        env: {
          BENCH_PROFILE: 'reframe',
          PATH: '',
          REFRAME_NODE,
          REFRAME_DOCKER: log,
        },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
  const [script, ...args] = call(node).stdout.trim().split('\n');
  assert.equal(
    readFileSync(script, 'utf8'),
    readFileSync(new URL('native-restore.mjs', import.meta.url), 'utf8'),
  );
  assert.deepEqual(args, ['--reopen', join(dir, 'request.json')]);
  const denied = call(process.execPath);
  assert.equal(denied.status, 2);
  assert.equal(denied.stderr, 'Restore gated\n');
});
test('a verified release reaches restore() and its live inventory', async (t) => {
  const { request, evidence, pin } = await reopenable(t);
  const dir = mkdtempSync(
    fileURLToPath(new URL('./.rehearsal-', import.meta.url)),
  );
  t.after(() => rmSync(dir, { recursive: true }));
  const save = (name, x) => {
    writeFileSync(join(dir, name), JSON.stringify(x));
    return join(dir, name);
  };
  const pins = Object.fromEntries(
    ['release', 'backend', 'mapping', 'ES', 'surch', 'plan'].map((k) => [
      k,
      digest(k),
    ]),
  );
  const receipt = await phase0(io, pins);
  const code =
    'export const open = (role, release, file) => ({ host: () => (role === "reopen" && file.endsWith("request.json") ? ' +
    JSON.stringify(evidence) +
    ' : null) });';
  const adapter = join(dir, 'adapter.mjs');
  writeFileSync(adapter, code);
  const release = {
    pins,
    exclusions: [],
    receipt: receipt.id,
    restore: pin,
    work: receipt.authorized,
    adapters: { reopen: sha(code) },
  };
  const docker = join(dir, 'docker'),
    log = join(dir, 'log');
  // An idle engine stops the reopen before any container is started.
  writeFileSync(
    docker,
    '#!/bin/bash\necho "$1" >> ' + log + '\nprintf "bench-surch\\tx\\n"\n',
    { mode: 0o700 },
  );
  const call = (body = request) =>
    spawnSync(
      '/bin/bash',
      [
        fileURLToPath(new URL('run-b.sh', import.meta.url)),
        '--reopen',
        save('request.json', body),
      ],
      {
        env: {
          BENCH_PROFILE: 'reframe',
          PATH: '',
          REFRAME_NODE: process.execPath,
          REFRAME_DOCKER: docker,
          REFRAME_RELEASE: save('release.json', release),
          REFRAME_RELEASE_SHA: digest(release),
          REFRAME_RECEIPT: save('receipt.json', receipt),
          REFRAME_ADAPTER: adapter,
        },
        timeout: 5000,
      },
    );
  assert.equal(call().status, 2);
  assert.equal(readFileSync(log, 'utf8'), 'ps\n');
  // Host facts in the request, or bytes the release did not approve, stop
  // before the first container command.
  rmSync(log);
  assert.equal(call({ ...request, host: evidence }).status, 2);
  assert.ok(!existsSync(log));
  writeFileSync(adapter, code + ' ');
  assert.equal(call().status, 2);
  assert.ok(!existsSync(log));
});

for (const engine of ['surch', 'ES'])
  test('strict baseline and timed first query ' + engine, async () => {
    for (const baseline of [
      null,
      { request_cache_hits: 0, request_cache_enabled: true },
      { request_cache_hits: 1 },
    ])
      await assert.rejects(run(host(engine, { baseline: () => baseline })));
    const x = host(engine);
    let path;
    const first = x.firstQuery;
    x.firstQuery = (p) => {
      path = p;
      return first(p);
    };
    await run(x);
    assert.equal(path, '/deces/_search?request_cache=false');
    assert.ok(x.calls.includes('controls'));
  });
test('immutable generation and live digest required', async () => {
  assert.throws(() => m.snapshot({ ...g, immutable: false }, g));
  await assert.rejects(run(host('surch', live('surch', { image: digest(2) }))));
});
test('nested settings readback through both shell runners', () => {
  for (const script of ['run-b.sh', 'run-j.sh']) {
    const input = JSON.stringify({
      'deces-test': {
        settings: {
          index: {
            number_of_replicas: 0,
            requests: { cache: { enable: false } },
            queries: { cache: { enabled: false } },
          },
        },
      },
    });
    const file = fileURLToPath(new URL('./' + script, import.meta.url));
    const invoke = (input) =>
      spawnSync('/bin/bash', [file, '--readback', 'deces-test'], {
        input,
        env: {
          BENCH_PROFILE: 'reframe',
          PATH: '',
          REFRAME_NODE: process.execPath,
        },
      });
    assert.equal(invoke(input).status, 0);
    for (const [from, to] of [
      ['"enable":false', '"enable":true'],
      ['"enabled":false', '"enabled":true'],
      ['"number_of_replicas":0', '"number_of_replicas":1'],
      ['deces-test', 'deces-other'],
    ]) {
      assert.ok(input.includes(from));
      assert.equal(invoke(input.replace(from, to)).status, 2, from);
    }
  }
});
