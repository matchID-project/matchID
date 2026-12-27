import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { engine, observed } from './engine.fixture.mjs';
import { listen } from './attempts.mjs';
import { sha, digest } from './reframe.mjs';
import { plan } from './u100-plan.mjs';
import { run } from './phase-0.mjs';
import { io } from './phase-adapter.fixture.mjs';
import { compiler } from './backend-contract.mjs';
function scratch(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.block-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
for (const kind of ['surch', 'es'])
  test('replay CLI probes real counters on ' + kind, async (t) => {
    const dir = scratch(t);
    let leak = false;
    const e = await engine({
      kind,
      index: 'deces-test',
      respond() {
        if (leak) {
          e.state.hits++;
          e.state.registered = true;
        }
      },
    });
    t.after(() => e.close());
    const wired = await observed(t, e);
    await wired.attach();
    const work = plan(7, digest(1)),
      pins = Object.fromEntries(
        ['release', 'ES', 'surch', 'backend', 'mapping'].map((k) => [
          k,
          digest(k),
        ]),
      );
    pins.plan = digest(work);
    const receipt = await run(io, pins);
    const code = readFileSync(
      new URL('./replay-block.fixture.mjs', import.meta.url),
    );
    writeFileSync(dir + '/receipt', JSON.stringify(receipt));
    writeFileSync(dir + '/adapter', code);
    let runs = 0,
      out;
    async function replay(
      index,
      engine = kind === 'es' ? 'ES' : kind,
      to = dir + '/out-' + runs++,
    ) {
      out = to;
      const release = {
        pins,
        work: receipt.authorized,
        exclusions: [],
        receipt: receipt.id,
        restore: { index, engine },
        adapters: { block: sha(code) },
        engine: kind,
        url: e.url,
        proxy: wired.url,
        plan: work,
        fixture: new URL('./rehearsal.mjs', import.meta.url).href,
      };
      writeFileSync(dir + '/release', JSON.stringify(release));
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('./replay-run.mjs', import.meta.url)),
          '--block',
          ...(out ? ['--out', out] : []),
        ],
        {
          env: {
            PATH: '',
            BENCH_PROFILE: 'reframe',
            REFRAME_TYPESCRIPT: compiler,
            REFRAME_RELEASE: dir + '/release',
            REFRAME_RECEIPT: dir + '/receipt',
            REFRAME_ADAPTER: dir + '/adapter',
            REFRAME_RELEASE_SHA: digest(release),
          },
          timeout: 30000,
          stdio: ['ignore', 'ignore', 'inherit'],
        },
      );
      return (await once(child, 'close'))[0];
    }
    assert.equal(await replay('deces-wrong'), 2);
    assert.equal(await replay(e.index, kind === 'es' ? 'surch' : 'ES'), 2);
    e.state.scrape = false;
    assert.equal(await replay(e.index), 2);
    assert.equal(e.state.requests.length, 0);
    e.state.scrape = true;
    // Without a fresh private directory no request is sent.
    assert.equal(await replay(e.index, undefined, null), 2);
    assert.equal(await replay(e.index, undefined, dir), 2);
    assert.equal(e.state.requests.length, 0);
    assert.equal(await replay(e.index), 0);
    const done = JSON.parse(readFileSync(out + '/block.json'));
    const { legs } = JSON.parse(readFileSync(out + '/cache-stats.json'));
    assert.equal(done.engine, kind === 'es' ? 'ES' : kind);
    assert.equal(done.release, digest(JSON.parse(readFileSync(dir + '/release'))));
    for (const phase of ['warm', 'U', 'B', 'M', 'panel'])
      assert.equal(
        legs[phase].after.request_cache_hits,
        legs[phase].before.request_cache_hits,
      );
    assert.equal(
      readFileSync(out + '/requests.ndjson', 'utf8').trimEnd().split('\n')
        .length,
      466 + 466 + 144,
    );
    // The whole block crossed the proxy, in the form each route needs.
    const searches = work.calls.filter(
      (c) => !['version', 'scroll'].includes(c.form),
    ).length;
    const wire = Object.groupBy(e.state.requests, (x) => x.url);
    assert.deepEqual(
      Object.fromEntries(Object.entries(wire).map(([k, v]) => [k, v.length])),
      {
        '/deces-test/_search?request_cache=false': 145,
        '/deces/_search?request_cache=false':
          2 * (searches - work.calls.filter((c) => c.open).length),
        '/deces/_search?scroll=1m&request_cache=false':
          2 * work.calls.filter((c) => c.open).length,
        '/_search/scroll': 20,
        '/_msearch': 44,
      },
    );
    assert.equal(e.state.hits, 0);
    // The observer saw each of them end once, without a gap or a failure.
    const last = e.state.requests.length;
    for (let n = 0; n < 100; n++) {
      if (wired.events.filter((x) => x.kind === 'end').length >= last) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const ends = wired.events.filter((x) => x.kind === 'end');
    assert.deepEqual(
      ends.map((x) => x.sequence).sort((a, b) => a - b),
      Array.from({ length: last }, (_, i) => i + 1),
    );
    assert.ok(ends.every((x) => x.results?.every((r) => !r.failed) ?? true));
    leak = true;
    assert.equal(await replay(e.index), 2);
    // Refused at the first barrier, before any interactive call.
    assert.equal(e.state.hits, 1);
    assert.deepEqual(readdirSync(out), []);
  });
test(
  'mTLS refuses unobserved searches while allowing startup and preserving faults',
  { timeout: 10000 },
  async (t) => {
    const dir = scratch(t),
      host = '127.0.0.1';
    execFileSync(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-subj',
        '/CN=fixture',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-days',
        '1',
        '-keyout',
        dir + '/key.pem',
        '-out',
        dir + '/server.pem',
      ],
      { stdio: 'ignore' },
    );
    const cert = readFileSync(dir + '/server.pem');
    writeFileSync(dir + '/ca.pem', cert);
    const e = await engine({ respond: () => ({ error: 'failed' }) });
    t.after(() => e.close());
    const { server, tls, close } = listen(e.url, 0, {
      dir,
      host,
      port: 0,
      run: 'fixture',
    });
    t.after(close);
    await Promise.all([once(server, 'listening'), once(tls, 'listening')]);
    const base = 'http://' + host + ':' + server.address().port;
    assert.equal((await fetch(base + '/', { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(base + '/deces/_search')).status, 503);
    assert.equal(e.state.requests.length, 0);
    const client = https.get({
      host,
      port: tls.address().port,
      path: '/attempts',
      cert,
      key: readFileSync(dir + '/key.pem'),
      ca: cert,
    });
    const [stream] = await once(client, 'response');
    assert.equal(stream.statusCode, 200);
    const r = await fetch(base + '/deces/_search', {
      method: 'POST',
      body: '{}',
    });
    assert.equal((await r.json()).error, 'failed');
    assert.equal(e.state.requests[0].url, '/deces/_search?request_cache=false');
    let lines = '';
    for await (const b of stream) {
      lines += b;
      if (lines.includes('"kind":"end"') && lines.endsWith('\n')) break;
    }
    assert.ok(
      lines
        .trimEnd()
        .split('\n')
        .map(JSON.parse)
        .some((event) => event.kind === 'end' && event.results[0].failed),
    );
  },
);
