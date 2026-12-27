import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as m from './clock-probe.mjs';
import { clockError } from './monthly.mjs';
import { P, digest, hash, timeline } from './reframe.mjs';
const run = digest('run'),
  far = digest('driver'),
  host = '127.0.0.1';
const ms = (...rows) => Math.round(m.bound(rows) * 1000 - 720);
test('the bound is the larger end of the offset interval', () => {
  for (const [name, row, want] of [
    ['zeros', [0, 0, 0, 0], 1],
    ['delay 20+20', [0, 20, 20, 40], 21],
    ['offset +500', [0, 520, 520, 40], 521],
    ['offset -500', [1000, 520, 520, 1040], 521],
    ['all 40 on the reply, +500', [0, 500, 500, 40], 501],
    ['all 40 on the request, -500', [1000, 540, 540, 1040], 501],
    // 50 ms spent in the driver are no transit time.
    ['processing', [0, 20, 70, 90], 21],
    ['processing, +500', [0, 520, 570, 90], 521],
    ['processing, -500', [1000, 520, 570, 1090], 521],
    // Truncation can make the round trip one ms short.
    ['rtt -1', [10, 10, 11, 10], 1],
    ['rtt -1, +500', [0, 500, 501, 0], 501],
    ['rtt -1, -500', [1000, 500, 501, 1000], 500],
  ]) {
    assert.equal(ms(row), want, name);
    // The published formula, in the same integer ms.
    const [t1, t2, t3, t4] = row,
      offset = (t2 - t1 + (t3 - t4)) / 2,
      rtt = t4 - t1 - (t3 - t2);
    assert.equal(Math.abs(offset) + rtt / 2 + 1, want, name);
  }
});
test('the worst row counts and the result is one exact division', () => {
  assert.equal(ms([0, 20, 20, 40], [50, 50, 50, 50]), 21);
  assert.equal(ms([0, 0, 0, 0], [50, 70, 70, 90]), 21);
  // 0.059 + 0.72 is 0.7789999999999999.
  assert.equal(m.bound([[0, 58, 58, 58]]), 0.779);
  assert.equal(m.bound([[0, 0, 0, 0]], { age: 0, ppm: 500 }), 0.421);
});
test('the true offset never leaves the bound', () => {
  let seed = 7;
  const random = (n) =>
    (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20000; i++) {
    const offset = random(2000) - 1000 + random(1000) / 1000,
      times = [5000 + random(1000) / 1000];
    for (const n of [50, 20, 50]) times.push(times.at(-1) + random(n * 1000) / 1000);
    const row = times.map((t, j) => Math.floor(j % 3 ? t + offset : t));
    assert.ok(Math.abs(offset) <= ms(row));
    assert.ok(row[3] - row[0] - (row[2] - row[1]) >= -1);
  }
});
const n = P.clock.samples,
  // Exchanges 100 ms apart, 10 ms each way.
  rows = Array.from({ length: n }, (_, i) => {
    const t = 1000 + 100 * i;
    return [t, t + 10, t + 11, t + 21];
  }),
  base = { run, builder: digest('builder'), reference: far, takenAt: 5, samples: rows };
const signed = (change = {}) => m.record({ ...base, ...change });
const altered = (change) => {
  const samples = structuredClone(rows);
  change(samples);
  return samples;
};
test('a record recomputes and holds nothing else', () => {
  const x = signed();
  assert.equal(m.recompute(x), 0.731);
  assert.equal(m.recompute(JSON.parse(JSON.stringify(x))), 0.731);
  assert.deepEqual(Object.keys(x), [
    'error',
    'proof',
    'run',
    'builder',
    'reference',
    'takenAt',
    'samples',
  ]);
  assert.equal(
    x.proof,
    digest(['clock-1', run, base.builder, far, 5, rows]),
  );
  for (const error of [0, 0.73, 0.732, NaN, '0.731', undefined])
    assert.equal(m.recompute({ ...x, error }), null, String(error));
  for (const proof of [undefined, digest('claimed'), x.proof.toUpperCase()])
    assert.equal(m.recompute({ ...x, proof }), null);
});
test('each field is covered by the digest', () => {
  for (const change of [
    { run: digest('other') },
    { builder: digest('other') },
    { reference: digest('other') },
    { takenAt: 6 },
    // Same worst row, hence the same error.
    { samples: altered((s) => (s[3] = [1300, 1301, 1301, 1302])) },
  ]) {
    assert.equal(m.recompute({ ...signed(), ...change }), null);
    assert.equal(m.recompute(signed(change)), 0.731, Object.keys(change)[0]);
  }
});
test('signed records with a wrong shape prove nothing', () => {
  for (const [name, change] of [
    ...['run', 'builder', 'reference'].flatMap((k) =>
      [undefined, null, 'tag', 42, digest(k).toUpperCase(), [digest(k)]].map(
        (v) => [k + ' ' + v, { [k]: v }],
      ),
    ),
    ['self probe', { reference: base.builder }],
    ...[undefined, null, NaN, Infinity, -1, -0.001, '5'].map((takenAt) => [
      'takenAt ' + takenAt,
      { takenAt },
    ]),
    ...[
      ['none', () => []],
      ['31 rows', (s) => s.slice(1)],
      ['33 rows', (s) => [...s, [9000, 9000, 9000, 9000]]],
      ['short row', (s) => (s[4].pop(), s)],
      ['long row', (s) => (s[4].push(0), s)],
      ['fraction', (s) => ((s[4][1] += 0.5), s)],
      ['string', (s) => ((s[4][1] = '1410'), s)],
      ['unsafe', (s) => ((s[4][1] = s[4][2] = 2 ** 53), s)],
      ['negative time', (s) => ((s[0] = [-1, 0, 0, 0]), s)],
      ['negative driver', (s) => ((s[4] = [1400, -5, -5, 1421]), s)],
      ['t4 < t1', (s) => ((s[4] = [1401, 1400, 1400, 1400]), s)],
      ['t3 < t2', (s) => ((s[4] = [1400, 1411, 1410, 1421]), s)],
      ['rtt -2', (s) => ((s[4] = [1400, 1400, 1402, 1400]), s)],
      ['overlap', (s) => ((s[4][0] = s[3][3] - 1), s)],
      ['order', (s) => s.reverse()],
      ['repeated row', (s) => ((s[4] = s[5]), s)],
      ['too long', (s) => ((s[31] = [31001, 31001, 31001, 31001]), s)],
    ].map(([k, f]) => [k, { samples: f(structuredClone(rows)) }]),
  ])
    assert.equal(m.recompute(signed(change)), null, name);
  // The limits themselves are accepted.
  for (const samples of [
    altered((s) => (s[4] = [1400, 1400, 1401, 1400])),
    altered((s) => (s[4][0] = s[3][3])),
    altered((s) => (s[31] = [31000, 31000, 31000, 31000])),
  ])
    assert.notEqual(m.recompute(signed({ samples })), null);
  assert.equal(m.span, 30000);
  assert.notEqual(m.recompute(signed({ takenAt: 0 })), null);
});
test('no shape makes the verifier throw', () => {
  const good = signed(),
    loop = {};
  loop.self = loop;
  const cycle = [];
  cycle.push(cycle);
  for (const clock of [
    undefined,
    null,
    42,
    'x',
    1n,
    true,
    [],
    {},
    loop,
    Object.assign([], good),
    () => good,
    { error: 0.731, proof: good.proof },
    { ...good, samples: null },
    { ...good, samples: { length: n } },
    { ...good, samples: Array(n) },
    { ...good, samples: Array(n).fill(null) },
    { ...good, samples: Array(n).fill(7) },
    { ...good, samples: Array(n).fill(Array(4)) },
    { ...good, samples: Array(n).fill([0n, 0n, 0n, 0n]) },
    { ...good, samples: Array(100000).fill([0, 0, 0, 0]) },
    { ...good, samples: cycle },
    { ...good, samples: Array(n).fill(cycle) },
    { ...good, takenAt: 5n },
    { ...good, run: loop },
    { ...good, proof: 1n },
    { ...good, error: 1n },
    {
      ...good,
      get samples() {
        throw Error('getter');
      },
    },
  ])
    assert.equal(m.recompute(clock), null);
  // One hole among valid rows. every() would skip it.
  const sparse = structuredClone(rows);
  delete sparse[7];
  assert.equal(
    m.recompute({ ...good, samples: sparse, proof: digest(['clock-1', run, base.builder, far, 5, sparse]) }),
    null,
  );
});
test('the listener covers the window and stops before any serving leg', () => {
  const [ready, window] = [295, 290];
  // Started at T0 at the earliest and at the readiness cap at the latest.
  assert.ok(m.life >= window);
  for (const state of ['PASS', 'FAIL'])
    for (const { phase, start } of timeline(P, state))
      if (['E', 'S'].includes(phase)) assert.ok(ready + m.life < start, phase);
  assert.ok(m.limits.exchange < m.limits.probe && m.limits.probe <= m.span);
});
test('the kernel is asked by absolute path and answers without PATH', async (t) => {
  const { PATH } = process.env;
  t.after(() => (process.env.PATH = PATH));
  process.env.PATH = '';
  assert.equal(typeof (await m.synchronized()), 'boolean');
  assert.ok(hash(m.bootId()));
  for (const file of ['clock-probe.mjs', 'run-j.sh'])
    assert.doesNotMatch(
      readFileSync(new URL(file, import.meta.url), 'utf8'),
      /(?<!\/usr\/bin\/)timedatectl\b/,
    );
});
function scratch(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.clock-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'plan.json'), '{"root":"r","threads":30}');
  return dir;
}
function pair(dir, { cert, key }, cn) {
  execFileSync(
    '/usr/bin/openssl',
    [
      ...'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1'.split(' '),
      ...['-nodes', '-subj', '/CN=' + cn, '-days', '1'],
      ...['-addext', 'subjectAltName=IP:' + host],
      ...['-keyout', join(dir, key + '.pem'), '-out', join(dir, cert + '.pem')],
    ],
    { stdio: 'ignore' },
  );
  return readFileSync(join(dir, cert + '.pem'), 'utf8');
}
// The driver's directory: both roles, five names, no collision.
function credentials(dir, { cn = run, trusted = true } = {}) {
  const server = pair(dir, m.PEM.server, 'driver'),
    client = pair(dir, m.PEM.client, cn);
  writeFileSync(join(dir, 'ca.pem'), server + (trusted ? client : ''));
  return dir;
}
// Answers for timedatectl in a child, and only at its absolute path.
const stub =
  'data:text/javascript,' +
  encodeURIComponent(`import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
cp.execFile = (file, args, { timeout }, done) =>
  setImmediate(() =>
    file === '/usr/bin/timedatectl' && args.join() === 'show,-p,NTPSynchronized' && timeout > 0
      ? done(null, 'NTPSynchronized=' + process.env.FIXTURE_SYNC + '\\n')
      : done(Error('ENOENT')));
syncBuiltinESMExports();`);
// The child gets no PATH. `shell` goes through the dispatch of run-j.sh.
function cli(args, { dir, sync = 'yes', shell = true, env = {} } = {}) {
  const file = (name) => fileURLToPath(new URL(name, import.meta.url));
  const child = spawn(
    shell ? '/bin/bash' : process.execPath,
    [file(shell ? 'run-j.sh' : 'clock-probe.mjs'), ...args],
    {
      env: {
        PATH: '',
        BENCH_PROFILE: 'reframe',
        REFRAME_NODE: process.execPath,
        REFRAME_RUN: run,
        ...(dir ? { REFRAME_TLS: dir } : {}),
        NODE_OPTIONS: '--import=' + stub,
        FIXTURE_SYNC: sync,
        ...env,
      },
      timeout: 25000,
    },
  );
  let out = '',
    err = '';
  child.stdout.on('data', (x) => (out += x));
  child.stderr.on('data', (x) => (err += x));
  const end = once(child, 'close').then(([code]) => ({ code, out, err }));
  return { child, end };
}
async function driver(t, dir, options = {}) {
  const x = await m.serve(0, {
    run,
    dir,
    host,
    boot: far,
    synced: async () => true,
    ...options,
  });
  t.after(x.close);
  return { ...x, url: 'https://' + host + ':' + x.port };
}
const refused = async (t, dir, url, options) => {
  const out = join(dir, 'out.json'),
    { code, out: text, err } = await cli(
      ['--probe', join(dir, 'plan.json'), url, out],
      { dir, ...options },
    ).end;
  assert.deepEqual([code, text, err], [2, '', 'Clock probe failed\n']);
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.startsWith('out.json')),
    [],
  );
};
describe('process', { concurrency: 8 }, () => {
  for (const shell of [true, false])
    test('a builder completes its plan over mTLS, shell ' + shell, async (t) => {
      const dir = credentials(scratch(t)),
        { url } = await driver(t, dir),
        out = join(dir, 'out.json');
      const x = await cli(['--probe', join(dir, 'plan.json'), url, out], {
        dir,
        shell,
      }).end;
      assert.equal(x.code, 0, x.err);
      const { clock, ...plan } = JSON.parse(readFileSync(out));
      assert.deepEqual(plan, { root: 'r', threads: 30 });
      assert.equal(m.recompute(clock), clock.error);
      assert.equal(clock.run, run);
      assert.equal(clock.builder, m.bootId());
      assert.equal(clock.reference, far);
      // One host on loopback: the offset is zero and lies in every interval.
      assert.ok(clock.samples.every(([a, b, c, d]) => a <= b && c <= d));
      // The trigger of another process of this boot reads the same timer.
      const echo = {
        run,
        boot: m.bootId(),
        error: clock.error,
        clockProof: clock.proof,
      };
      const trigger = m.seconds();
      assert.ok(trigger - clock.takenAt < 60);
      assert.equal(clockError({ ...echo, trigger }, { clock }), clock.error);
      assert.equal(
        clockError({ ...echo, trigger: clock.takenAt - 0.001 }, { clock }),
        null,
      );
    });
  test('the driver CLI serves mTLS, refuses its own host and stops', async (t) => {
    const dir = credentials(scratch(t)),
      { child, end } = cli(['--serve', '0'], { dir });
    t.after(() => child.kill('SIGKILL'));
    const [line] = await once(child.stdout, 'data'),
      { port } = JSON.parse(line),
      url = 'https://' + host + ':' + port;
    const options = { run, dir, synced: async () => true };
    const clock = await m.probe(url, { ...options, boot: far });
    assert.equal(clock.reference, m.bootId());
    assert.notEqual(m.recompute(clock), null);
    // Same boot on both sides, so nothing is written.
    await refused(t, dir, url);
    child.kill('SIGTERM');
    assert.equal((await end).code, 0);
    await refused(t, dir, url);
  });
  test('the listener ends by itself', async (t) => {
    const dir = credentials(scratch(t)),
      { server, url } = await driver(t, dir, { lifetime: 0.3 });
    await once(server, 'close');
    await assert.rejects(
      m.probe(url, { run, dir, synced: async () => true }),
      { code: 'ECONNREFUSED' },
    );
  });
  for (const shell of [true, false])
    test('--local rehearses on one host, shell ' + shell, async () => {
      const x = await cli(['--local'], { shell }).end;
      assert.equal(x.code, 0, x.err);
      const { clock, error, samples } = JSON.parse(x.out);
      assert.deepEqual([clock, samples], ['local', n]);
      assert.ok(error >= 0.721 && error < 5);
    });
  test('a local record is refused by the verifier', async () => {
    const clock = await m.local({ synced: async () => true });
    assert.equal(clock.builder, clock.reference);
    assert.equal(m.recompute(clock), null);
  });
  test('client certificates: wrong CN, untrusted, missing', async (t) => {
    const good = credentials(scratch(t)),
      { url, port } = await driver(t, good);
    const wrong = credentials(scratch(t), { cn: digest('other run') });
    // Trusted by the driver, so only its CN can refuse it.
    const both = scratch(t);
    credentials(both);
    writeFileSync(
      join(both, 'ca.pem'),
      readFileSync(join(both, 'ca.pem')) +
        readFileSync(join(wrong, 'client.pem')),
    );
    const other = await driver(t, both);
    writeFileSync(join(wrong, 'ca.pem'), readFileSync(join(both, 'server.pem')));
    await refused(t, wrong, other.url);
    const status = await new Promise((resolve, reject) =>
      https
        .get(other.url + '/clock', {
          agent: false,
          ca: readFileSync(join(wrong, 'ca.pem')),
          cert: readFileSync(join(wrong, 'client.pem')),
          key: readFileSync(join(wrong, 'client-key.pem')),
        })
        .on('response', (r) => resolve((r.resume(), r.statusCode)))
        .on('error', reject),
    );
    assert.equal(status, 403);
    // A right CN signed by nobody the driver knows.
    const forged = credentials(scratch(t));
    writeFileSync(join(forged, 'ca.pem'), readFileSync(join(good, 'server.pem')));
    await refused(t, forged, url);
    await assert.rejects(
      once(
        https.get({ host, port, path: '/clock', agent: false, ca: readFileSync(join(good, 'server.pem')) }),
        'response',
      ),
    );
    // A driver that the builder does not trust.
    const blind = credentials(scratch(t));
    await refused(t, blind, url);
    rmSync(join(good, 'client.pem'));
    await refused(t, good, url);
  });
  test('an unsynchronized kernel on either side', async (t) => {
    const dir = credentials(scratch(t)),
      good = await driver(t, dir),
      bad = await driver(t, dir, { synced: async () => false });
    await refused(t, dir, bad.url);
    for (const sync of ['no', '']) await refused(t, dir, good.url, { sync });
  });
  test('a hung driver costs one exchange and leaves no file', async (t) => {
    const dir = credentials(scratch(t)),
      { url } = await driver(t, dir, { synced: () => new Promise(() => {}) });
    const start = m.seconds();
    await refused(t, dir, url);
    assert.ok(m.seconds() - start < m.limits.probe);
  });
  test('each limit ends a probe alone', async (t) => {
    const dir = credentials(scratch(t)),
      hung = await driver(t, dir, { synced: () => new Promise(() => {}) }),
      good = await driver(t, dir),
      options = { run, dir, synced: async () => true };
    for (const [url, limit] of [
      [hung.url, { exchange: 200, probe: 60000 }],
      [hung.url, { exchange: 60000, probe: 200 }],
      // Every exchange answers in time. Only the total can stop this one.
      [good.url, { exchange: 60000, probe: 600 }],
    ]) {
      const start = m.seconds();
      await assert.rejects(m.probe(url, { ...options, limit }), {
        name: 'AbortError',
      });
      assert.ok(m.seconds() - start < 5);
    }
  });
  test('an existing output is refused and kept', async (t) => {
    const dir = credentials(scratch(t)),
      { url } = await driver(t, dir),
      out = join(dir, 'taken.json');
    writeFileSync(out, 'old');
    const x = await cli(['--probe', join(dir, 'plan.json'), url, out], { dir })
      .end;
    assert.equal(x.code, 2);
    assert.equal(readFileSync(out, 'utf8'), 'old');
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.startsWith('taken')),
      ['taken.json'],
    );
  });
  // A driver without TLS whose reply number `i` is chosen here.
  const scripted = async (t, reply) => {
    let i = 0;
    const server = http.createServer((req, res) => {
      const now = Date.now();
      const x = { boot: far, synced: true, t2: now, t3: now, ...reply(i++, res) };
      res.end(JSON.stringify(x));
    });
    server.listen(0, host);
    await once(server, 'listening');
    t.after(() => (server.close(), server.closeAllConnections()));
    return 'http://' + host + ':' + server.address().port;
  };
  for (const [name, reply, code] of [
    ['reboots', (i) => i > 3 && { boot: digest('second boot') }, 'driver changed'],
    ['loses its source', (i) => i > 3 && { synced: false }, 'driver changed'],
    ['drops the connection', (i, res) => { if (i === 3) res.setHeader('connection', 'close'); }, 'driver changed'],
    ['names no boot', () => ({ boot: 'x' }), 'driver clock'],
    ['never had a source', () => ({ synced: false }), 'driver clock'],
    ['floods', () => ({ pad: 'x'.repeat(2000) }), 'reply'],
    ['refuses', (i, res) => { res.statusCode = 403; }, 'refused'],
    ['steps back', (i) => i > 3 && { t2: 9, t3: 8 }, 'record'],
    ['sends no time', () => ({ t2: null }), 'record'],
  ])
    test('a driver that ' + name, async (t) => {
      const url = await scripted(t, reply),
        dir = scratch(t),
        out = join(dir, 'out.json');
      await assert.rejects(
        m.complete(join(dir, 'plan.json'), url, out, {
          run,
          secure: false,
          boot: base.builder,
          synced: async () => true,
        }),
        { message: code },
      );
      assert.ok(!existsSync(out));
    });
  test('bad arguments exit 2 and help states the window', async (t) => {
    const dir = credentials(scratch(t)),
      plan = join(dir, 'plan.json');
    const wrong = await Promise.all(
      [
        [['--serve']],
        [['--serve', 'x']],
        [['--serve', '0', '1']],
        [['--serve', '0'], { REFRAME_RUN: 'tag' }],
        [['--serve', '0'], { REFRAME_TLS: join(dir, 'none') }],
        [['--local', '16']],
        [['--probe', plan]],
        [['--probe', plan, 'http://' + host + ':1', join(dir, 'o')]],
        [['--probe', join(dir, 'none'), 'https://' + host + ':1', join(dir, 'o')]],
        [['--probe', plan, 'https://' + host + ':1', join(dir, 'o')], { REFRAME_RUN: '' }],
        // Nobody listens there.
        [['--probe', plan, 'https://' + host + ':1', join(dir, 'o')]],
      ].map(([args, env]) => cli(args, { dir, env, shell: false }).end),
    );
    for (const x of wrong)
      assert.deepEqual([x.code, x.out, x.err], [2, '', 'Clock probe failed\n']);
    const help = await cli(['--help'], { shell: false }).end;
    assert.equal(help.code, 0);
    assert.equal(help.out, m.usage);
    for (const x of ['01:05', '04:35', '06:00', 'After staging'])
      assert.ok(m.usage.includes(x), x);
  });
});
