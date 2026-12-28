import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, reference } from './rehearsal.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { P, sha, digest } from './reframe.mjs';
import { expected, backend } from './backend-contract.mjs';
import { request } from './contracts.mjs';
import { proxy } from './attempts.mjs';
import { receive } from './observer-worker.mjs';
import { link, issue } from './link-client.mjs';
import { arm, Reaper } from './reaper.mjs';
import { schedule, wave } from './wave.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
for (const branch of ['PASS', 'FAIL'])
  test(branch + ' fixture path', async () => {
    const x = await simulate(branch);
    assert.equal(x.seconds, branch === 'PASS' ? 3600 : 4620);
    assert.deepEqual(
      x.engines.map((r) => r.phase),
      branch === 'PASS' ? ['E', 'S'] : ['S', 'E'],
    );
    assert.equal(x.ordering, false);
  });
for (const [key, fault] of Object.entries({
  delta: { mutate: (t) => t.files.shift() },
  duplicate: {
    mutate: (t) => t.images.push({ ...t.images[0], config: sha('wrong') }),
  },
  occupied: { list: () => ({ ok: true, keys: ['stale'], truncated: false }) },
  patch: { mutate: (t) => (t.slots.serve.userData += 'changed') },
  slow: { boot: { ready: 296 } },
  disk: { boot: { device: 'root' } },
  denied: { list: () => ({ ok: false }) },
}))
  test('stop ' + key, () => assert.rejects(simulate('PASS', fault)));
for (const form of P.forms)
  test('backend ' + form, () => {
    for (let i = 0; i < (form === 'F16' ? 6 : 2); i++) {
      const body = expected(form, i);
      assert.equal(body.track_total_hits, true);
      assert.equal(
        body.from,
        body.size === 0 ? undefined : form === 'F18' ? (i + 1) * 10 : 0,
      );
      if (['F6', 'F16', 'F17'].includes(form)) assert.equal(body.size, 0);
      if (form === 'F7')
        assert.equal(body.sort[0].DATE_NAISSANCE_NORM, i ? 'desc' : 'asc');
      if (['F1', 'F2', 'F3', 'F4', 'F5'].includes(form))
        assert.ok(
          JSON.stringify(body.query).includes(
            +form.slice(1) < 4 ? 'DATE_NAISSANCE' : 'DATE_DECES',
          ),
        );
    }
  });
test('three policies and F17 continuation', () => {
  assert.equal(
    request('F10', 0, {}, backend, 'blocked').track_total_hits,
    false,
  );
  assert.equal(
    request('F10', 0, {}, backend, 'direct').track_total_hits,
    undefined,
  );
  const after = { lastName: 'Z', firstName: 'A' };
  assert.deepEqual(
    Object.keys(request('F17', 0, {}, backend, 'interactive', after).aggs),
    ['bucketResults'],
  );
});
for (const script of [
  'run-j.sh',
  'run-b.sh',
  'supervise-m.sh',
  'bundle.sh',
  'bootstrap.sh',
  'collect.sh',
  'pack.sh',
  'replay-report.mjs',
  'replay-run.mjs',
  'verdict.mjs',
]) {
  test('empty PATH denies unverified ' + script, () => {
    const path = fileURLToPath(new URL(script, import.meta.url));
    const x = spawnSync(
      script.endsWith('.sh') ? '/bin/bash' : process.execPath,
      [path],
      {
        env: {
          BENCH_PROFILE: 'reframe',
          PATH: '',
          REFRAME_NODE: process.execPath,
        },
        timeout: 5000,
      },
    );
    assert.equal(x.status, 2);
  });
}
async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}
test('wire policy, bounded projection and hidden 429', async (t) => {
  let path, body;
  const upstream = await listen(
    createServer(async (req, res) => {
      path = req.url;
      body = '';
      for await (const b of req) body += b;
      res.end(
        JSON.stringify({
          responses: [{ status: 429, error: { reason: 'canary' } }],
        }),
      );
    }),
    t,
  );
  const events = [];
  const base = await listen(
    proxy(
      new URL(upstream),
      (e) => {
        const x = receive(e);
        if (x) events.push(x);
        return true;
      },
      'test',
    ),
    t,
  );
  const csv = '{"index":"test"}\n{}\n'.repeat(50);
  for (const [url, data, want] of [
    ['/_search?scroll=60s', '{}', '/_search?scroll=60s&request_cache=false'],
    ['/_msearch', csv, '/_msearch'],
  ]) {
    await (await fetch(base + url, { method: 'POST', body: data })).text();
    assert.equal(path, want);
    assert.equal(body, data);
  }
  assert.equal(
    events.filter((e) => e.kind === 'end' && e.results[0].failed).length,
    2,
  );
  assert.ok(!JSON.stringify(events).includes('canary'));
  assert.equal(
    (await fetch(base + '/__bench_proxy/stats', { method: 'DELETE' })).status,
    403,
  );
});
test('one multipart job with active poll and no-match download', async (t) => {
  let submitted = 0,
    polls = 0;
  const rows = Array.from({ length: 1100 }, (_, i) => ({
      ordinal: i + 1,
      candidates: [],
    })),
    id = sha('job'),
    token = issue(Buffer.alloc(32));
  const base = await listen(
    createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401);
        return res.end();
      }
      if (req.method === 'POST') {
        submitted++;
        const data = await new Response(req, {
          headers: req.headers,
        }).formData();
        assert.equal(data.get('chunkSize'), '50');
        assert.equal(data.get('candidateNumber'), '3');
        const csv = (await data.get('file').text()).trimEnd().split('\n');
        assert.equal(csv.length, 1101);
        assert.match(csv[0], /^ordinal,lastName,firstName,birthDate,/);
        csv
          .slice(1)
          .forEach((line, i) =>
            assert.equal(line.split(',')[0], '"' + (i + 1) + '"'),
          );
        return res.end(JSON.stringify({ msg: 'started', id }));
      }
      res.end(JSON.stringify(polls++ ? rows : { id, status: 'active' }));
    }),
    t,
  );
  await link({
    base: base + '/deces/api/v1',
    token,
    index: 'deces-test',
    rows,
    expected: rows,
    score: (x) => x,
    sleep: async () => {},
    wire: () =>
      Array.from({ length: 22 }, (_, batch) => ({
        batch,
        index: 'deces-test',
        items: 50,
        failed: 0,
        start: batch,
        end: batch + 1,
        attempt: 1,
      })),
  });
  assert.equal(submitted, 1);
  assert.equal(polls, 2);
});
test('no order without detached receipt and total cleanup after third builder refusal', async () => {
  const scope = {
    project: 'fixture',
    run: digest(7),
    zone: P.zone,
    expiry: 1790003600,
  };
  const a = await arm(
    {
      install: () => digest(1),
      active: () => true,
      independent: () => true,
      elapses: () => scope.expiry,
    },
    scope,
  );
  scope.arm = a.id;
  const ref = reference('PASS'),
    pins = Object.fromEntries(
      ['release', 'ES', 'surch', 'backend', 'mapping', 'plan'].map((k) => [
        k,
        digest(k),
      ]),
    );
  const receipt = await run(io, pins);
  const release = {
    ...ref,
    t0: 1790000000,
    run: scope.run,
    zone: scope.zone,
    project: scope.project,
    receipt: receipt.id,
    pins,
    exclusions: [],
    rehearsed: digest(schedule(ref.audit, ref.snapshot)),
  };
  let resources = [],
    orders = 0;
  const provider = {
    record() {},
    freeze() {},
    inventory: () => ({ complete: true, pending: 0, resources }),
    remove: (x) => (resources = resources.filter((y) => y.id !== x.id)),
    pause() {},
    independent: ({ run, zone, project }) => ({
      ...{ run, zone, project },
      complete: true,
      pending: 0,
      at: release.t0,
      server: 0,
      ip: 0,
      volume: 0,
      rule: 0,
    }),
  };
  const adapter = {
    now: () => release.t0,
    until: async () => {},
    async create(slot) {
      await new Promise((resolve) => setImmediate(resolve));
      orders++;
      if (slot === 'S-C') throw Error('stock');
      const server = {
        ...scope,
        id: slot,
        temporary: true,
        kind: 'server',
        slot,
      };
      resources.push(server);
      return [server];
    },
  };
  const reaper = new Reaper(provider, a, scope, adapter.now);
  await assert.rejects(wave(adapter, release, receipt, { scope }));
  assert.equal(orders, 0);
  await assert.rejects(wave(adapter, { ...release, arm: a }, receipt, reaper));
  assert.ok(orders >= 3);
  assert.equal(resources.length, 0);
});

import { restore } from './native-restore.mjs';
import { native } from './native.fixture.mjs';
import { claim } from './es-audit.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mirror, pack, publish } from './handoff.mjs';
import { writeFileSync, readFileSync } from 'node:fs';
const scratch = () =>
  mkdtempSync(fileURLToPath(new URL('./.rehearsal-', import.meta.url)));
test('claim is exclusive and a PASS never permits a new order', () => {
  const dir = scratch();
  try {
    const path = join(dir, 'claim');
    assert.throws(() => claim(reference('PASS').audit, path));
    claim(reference('FAIL').audit, path, dir);
    assert.throws(() => claim(reference('FAIL').audit, path, dir));
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test('mirror nested checksums offline', () => {
  const dir = scratch();
  try {
    const identity = {
      run: digest(1),
      host: digest(2),
      role: 'build',
      slot: 'S-A',
      phase: 0,
    };
    const part = pack(
      identity,
      { terminal: [{ status: 'PARTIAL', end: 5 }] },
      true,
    );
    const src = join(dir, 'archive'),
      dst = join(dir, 'mirror');
    publish(src, part);
    mirror(src, { identity, root: part.root }, dst, 5);
    assert.equal(
      readFileSync(join(dst, 'SHA256SUMS'), 'utf8'),
      part.archive.sums,
    );
    assert.throws(() =>
      mirror(
        src,
        { identity: { ...identity, host: digest(3) }, root: part.root },
        dst + '-other',
        5,
      ),
    );
    assert.ok(!existsSync(dst + '-other'));
  } finally {
    const dst = join(dir, 'mirror');
    if (existsSync(dst)) chmodSync(dst, 0o700);
    rmSync(dir, { recursive: true });
  }
});
import { existsSync, chmodSync } from 'node:fs';
test('restore, reopen and isolation negatives', async () => {
  const first = native(660),
    previous = await restore(first, first.pin);
  const next = native();
  await restore(next, next.pin, previous);
  for (const patch of [
    native(121),
    { ...native(), engines: () => ['idle'] },
    { ...native(), disk: () => ({ block: 'other', volume: 'v' }) },
  ])
    await assert.rejects(restore(patch, next.pin, previous));
  for (const change of [
    { uuid: 'other' },
    { segments: digest(2) },
    { settings: {} },
  ]) {
    const f = native(),
      live = f.inspect();
    await assert.rejects(
      restore(
        { ...f, inspect: () => ({ ...live, ...change }) },
        next.pin,
        previous,
      ),
    );
  }
});

import { fixture } from './contracts.mjs';
import { stack } from './serving.mjs';
test('pressure generator reaches every UID and bounded composite', () => {
  let count = 0;
  const groups = new Set();
  for (const row of fixture('pressure')) {
    if (row.UID !== String(count++)) assert.fail('UID gap');
    if (row.DEPARTEMENT_NAISSANCE === '75')
      groups.add(row.NOM + '/' + row.PRENOM);
  }
  assert.equal(count, 2000000);
  assert.equal(groups.size, 1517);
});
test('stack caps and isolation', () => {
  const s = {
    upstreams: ['test'],
    targets: ['deces-concrete'],
    index: 'deces-concrete',
    smtp: { logging: 'none' },
    alias: 'elasticsearch',
    online: true,
    mail: 'discard',
    address: '127.0.0.1',
    mtls: true,
  };
  for (const k of ['engine', 'redis', 'backend', 'proxy']) {
    const [cpu, memory] = P.limits[k];
    s[k] = {
      cpu,
      memory: memory * 1048576,
      swap: 0,
      logging: 'none',
      id: 'test',
      device: 'crypt',
    };
  }
  Object.assign(s.redis, {
    maxmemory: 384 * 1048576,
    policy: 'noeviction',
    fsync: 'everysec',
    empty: true,
  });
  Object.assign(s.backend, { quota: 1000000, workers: [6, 3], level: 'error' });
  stack(s);
  for (const patch of [
    { address: '0.0.0.0' },
    { upstreams: ['test', 'shadow'] },
    { online: false },
    { alias: 'wrong' },
    { mtls: false },
    { backend: { ...s.backend, level: 'info' } },
    { redis: { ...s.redis, device: 'root' } },
    { proxy: { ...s.proxy, swap: 1 } },
  ])
    assert.throws(() => stack({ ...s, ...patch }));
});

import { spawn } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { compiler } from './backend-contract.mjs';
import * as proof from './launch-proof.mjs';
import { adapter, faults } from './data-path.mjs';
const s3 = await proof.store();
test.after(async () => {
  await s3.close();
  assert.equal(existsSync(s3.root), false);
  await assert.rejects(fetch(s3.base));
});
for (const slot of proof.roles)
  test('launch bytes boot ' + slot + ' from the store', async () => {
    const x = await proof.launch(s3, slot);
    assert.equal(x.status, 0);
    assert.ok(x.files >= 8);
  });
for (const name of Object.keys(proof.negatives))
  test('launch refuses ' + name, () => proof.refuse(s3, name));
test('a negative that boots is reported as accepted', async () => {
  proof.negatives.none = ['serve', {}, /./];
  try {
    await assert.rejects(proof.refuse(s3, 'none'), /accepted none/);
  } finally {
    delete proof.negatives.none;
  }
});
test('the boot closure holds every relative dependency', () => {
  const files = proof.closure('campaign/boot-check.mjs');
  for (const name of [
    'campaign/reframe.mjs',
    'campaign/criteres.json',
    'campaign/u100-plan.mjs',
    'profil.mjs',
  ])
    assert.ok(files.has(name));
});
for (const [name, form, status] of [
  [undefined],
  ['request field changed on one engine', 'F10', 'WRONG'],
  ['missing totals option', 'F8', 'WRONG'],
  ['hidden 429', 'F7', 'UNSUPPORTED'],
  ['hidden failed shard', 'F7', 'UNSUPPORTED'],
  ['cached CSV items'],
])
  test('data path ' + (name ?? 'without fault'), async (t) => {
    const wired = await adapter(faults[name]);
    t.after(() => wired.close());
    const r = await run(wired, { release: digest(1) });
    assert.equal(r.decision, name ? 'NO-GO' : 'GO');
    const failed = r.rows.filter((x) => x.status !== 'SUPPORTED');
    if (!name) {
      assert.equal(r.rows.length, 88);
      assert.equal(failed.length, 0);
      assert.ok(r.cache.every((x) => x.request === 0));
      assert.ok(wired.requests() > 350);
    } else if (form) {
      assert.ok(failed.some((x) => x.form === form && x.status === status));
      if (name.includes('one engine'))
        assert.ok(failed.every((x) => x.engine === 'surch' && x.form === form));
    } else {
      // Phase 0 stopped at the first cached route, before any other size.
      assert.equal(failed.length, 0);
      assert.deepEqual(
        r.cache.map((x) => x.route),
        ['F6', 'F16', 'F17'],
      );
    }
  });
const script = async (name, args, env = {}) => {
  const child = spawn(
    '/bin/bash',
    [fileURLToPath(new URL(name, import.meta.url)), ...args],
    {
      cwd: '/',
      env: {
        BENCH_PROFILE: 'reframe',
        PATH: '',
        REFRAME_NODE: process.execPath,
        REFRAME_TYPESCRIPT: compiler,
        ...env,
      },
      timeout: 60000,
    },
  );
  const [stdout, stderr, [status]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, 'close'),
  ]);
  return {
    status,
    stderr,
    rows: stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  };
};
test('empty PATH runs the three rehearsal scripts to a verified end', async () => {
  const [full, slot, data] = await Promise.all([
    script('bootstrap.rehearsal.sh', ['--fixtures']),
    script('bootstrap-slot.rehearsal.sh', ['--fixtures', '--slot=driver']),
    script('dataprep-surch.rehearsal.sh', ['--fixtures']),
  ]);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(
    full.rows.filter((x) => x.proof === 'launch').map((x) => x.slot),
    proof.roles,
  );
  assert.deepEqual(
    full.rows.filter((x) => x.proof === 'refusal').map((x) => x.name),
    Object.keys(proof.negatives),
  );
  assert.equal(slot.status, 0, slot.stderr);
  assert.deepEqual(
    slot.rows.map((x) => x.slot),
    ['driver'],
  );
  assert.equal(data.status, 0, data.stderr);
  assert.deepEqual(
    data.rows.filter((x) => x.proof === 'data-path').map((x) => x.seconds),
    [3600, 4620],
  );
  assert.equal(
    data.rows.filter((x) => x.proof === 'refusal').length,
    Object.keys(faults).length,
  );
  for (const x of [...full.rows, ...slot.rows, ...data.rows]) {
    assert.equal(x.fixture, true);
    assert.equal(x.ordering, false);
  }
});
test('rehearsal scripts explain a refusal and exit 2', async () => {
  const cases = [
    ['bootstrap.rehearsal.sh', []],
    ['bootstrap.rehearsal.sh', ['--fixtures', '--live']],
    ['bootstrap-slot.rehearsal.sh', ['--fixtures', '--slot=other']],
    ['dataprep-surch.rehearsal.sh', []],
    ['dataprep-surch.rehearsal.sh', ['--fixtures', '--slot=driver']],
    [
      'dataprep-surch.rehearsal.sh',
      ['--fixtures'],
      { REFRAME_TYPESCRIPT: '/missing/typescript.js' },
    ],
  ];
  for (const x of await Promise.all(cases.map((c) => script(...c)))) {
    assert.equal(x.status, 2);
    assert.equal(x.rows.length, 0);
    assert.match(x.stderr, /^Rehearsal failed: /);
  }
});
test('slot shorthand, offline decision and native timing proof', async () => {
  const slot = await script('bootstrap.rehearsal.sh', ['--slot=S-A']);
  assert.equal(slot.status, 0, slot.stderr);
  assert.equal(slot.rows[0].slot, 'S-A');
  const { verdict } = await simulate('PASS');
  assert.equal(verdict.decision, 'OPEN');
  assert.equal(verdict.U.planned, 466);
  assert.equal(verdict.M.planned, 466);
  assert.equal(verdict.B.planned, 1100);
  assert.equal(verdict.panel.planned, 144);
});
test('full-size native rehearsal requires a verified reopen within 120 s', async () => {
  const { nativePair } = await import('./rehearsal.mjs');
  for (const n of [120, 121]) {
    const first = native(660),
      io = {
        ...first,
        stop() {
          Object.assign(io, native(n));
        },
      };
    if (n === 120) assert.equal((await nativePair(io, first.pin)).reopen, 120);
    else await assert.rejects(nativePair(io, first.pin));
  }
  // The same pair through its script, with the adapter the release pins.
  const dir = scratch();
  try {
    const pins = Object.fromEntries(
        ['release', 'ES', 'surch', 'backend', 'mapping', 'plan'].map((k) => [
          k,
          digest(k),
        ]),
      ),
      receipt = await run(io, pins);
    const pair = async (reopen, { role = 'rehearsal', args = [] } = {}) => {
      const code =
        'export async function open(role, { fixture, reopen }) {' +
        " if (role !== 'rehearsal') throw Error('role');" +
        ' const { native } = await import(fixture);' +
        ' const io = native(660);' +
        ' io.stop = () => Object.assign(io, native(reopen));' +
        ' return io; }';
      const release = {
        pins,
        exclusions: [],
        receipt: receipt.id,
        work: receipt.authorized,
        restore: native().pin,
        adapters: { [role]: sha(code) },
        fixture: new URL('./native.fixture.mjs', import.meta.url).href,
        reopen,
      };
      const save = (name, body) => {
        writeFileSync(join(dir, name), body);
        return join(dir, name);
      };
      return script('bootstrap.rehearsal.sh', ['--native-pair', ...args], {
        REFRAME_RELEASE: save('release', JSON.stringify(release)),
        REFRAME_RELEASE_SHA: digest(release),
        REFRAME_RECEIPT: save('receipt', JSON.stringify(receipt)),
        REFRAME_ADAPTER: save('adapter', code),
      });
    };
    const good = await pair(120);
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(good.rows, [
      {
        proof: 'native-pair',
        ordering: false,
        generation: digest(1),
        restore: 660,
        reopen: 120,
      },
    ]);
    for (const x of [
      await pair(121),
      await pair(120, { role: 'restore' }),
      await pair(120, { args: ['--slot=S-A'] }),
      await script('bootstrap.rehearsal.sh', ['--native-pair']),
    ]) {
      assert.equal(x.status, 2);
      assert.equal(x.rows.length, 0);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
  for (const patch of [
    { drop: () => false },
    { counts: () => [] },
    { inspect: () => ({ ...native().inspect(), settings: {} }) },
  ]) {
    const f = native();
    await assert.rejects(restore({ ...f, ...patch }, f.pin));
  }
});
test('mirror verifies DONE and rejects interrupted and altered uploads', async () => {
  const { files } = await import('./handoff.mjs');
  const root = scratch(),
    identity = {
      run: digest(1),
      host: digest(2),
      role: 'build',
      slot: 'S-A',
      phase: 0,
    };
  const part = pack(identity, {
    ...Object.fromEntries(files.build.map((k) => [k, [{ status: 'OPEN' }]])),
    terminal: [{ status: 'DONE', end: 5 }],
  });
  const src = join(root, 'archive'),
    dst = join(root, 'mirror'),
    pin = { identity, root: part.root };
  try {
    for (const body of [
      JSON.stringify(part).slice(0, -5),
      JSON.stringify(part).replace('OPEN', 'FAIL'),
    ]) {
      writeFileSync(src, body);
      writeFileSync(src + '.sha256', sha(body) + '  archive\n');
      assert.throws(() => mirror(src, pin, dst, 5));
      assert.equal(existsSync(dst), false);
    }
    rmSync(src);
    rmSync(src + '.sha256');
    publish(src, part);
    mirror(src, pin, dst, 5);
    assert.equal(
      readFileSync(join(dst, 'SHA256SUMS'), 'utf8'),
      part.archive.sums,
    );
  } finally {
    if (existsSync(dst)) chmodSync(dst, 0o700);
    rmSync(root, { recursive: true });
  }
});
test('unmapped department negative fails on an engine error', async (t) => {
  const a = await adapter({
    engines: {
      surch: {
        respond: (b) =>
          b.aggs?.department ? { error: 'unmapped' } : undefined,
      },
    },
  });
  t.after(() => a.close());
  assert.deepEqual(
    await a.negative('surch', 'oracle', 'unmapped-department'),
    { http: 200, errors: 1 },
  );
  const { decision, fault } = await run(a, { release: digest(1) });
  assert.deepEqual([decision, fault], ['NO-GO', 'contract']);
});
test('staged boot materializes the driver seed in the guest and checks its slot', async () => {
  const driver = await proof.launch(s3, 'driver');
  assert.deepEqual(driver.ready, { slot: 'driver', calls: 466, csv: 1100 });
  await assert.rejects(
    proof.launch(s3, 'serve', { boot: { slot: 'S-A' } }),
    /Boot gated/,
  );
});
