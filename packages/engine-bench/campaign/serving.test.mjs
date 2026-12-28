import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './serving.mjs';
import { readFileSync } from 'node:fs';
test('overlay', () => {
  let spec = readFileSync(
    new URL('compose.reframe.yml', import.meta.url),
    'utf8',
  );
  for (let word of [
    '384mb',
    '127.0.0.1',
    'driver: none',
    'BACKEND_LOG_LEVEL: error',
    '!override',
    '256m',
  ])
    assert.ok(spec.includes(word));
});
// The subset of YAML these two files use: maps, block and flow lists, anchors
// and merges on one key. Anything else throws, so a misplaced key is seen.
function yaml(text) {
  const lines = text
    .split('\n')
    .map((l) => l.replace(/(^|\s)#.*$/, '').trimEnd())
    .filter((l) => l.trim());
  const anchors = {};
  const depth = (l) => l.search(/\S/);
  const scalar = (s) =>
    /^\[.*\]$/.test(s)
      ? s.slice(1, -1).split(/,\s*/).map(scalar)
      : s.replace(/^(["'])(.*)\1$/, '$2');
  function block(indent) {
    const list = lines[0].trim().startsWith('- '),
      out = list ? [] : {};
    while (lines.length && depth(lines[0]) >= indent) {
      assert.equal(depth(lines[0]), indent, lines[0]);
      const line = lines.shift().trim();
      if (list) {
        assert.ok(line.startsWith('- '), line);
        out.push(scalar(line.slice(2)));
        continue;
      }
      const [, key, raw = ''] = /^([\w<.-]+):(?:\s+(.*))?$/.exec(line) ?? [];
      assert.ok(key && !Object.hasOwn(out, key), line);
      const [, anchor, value] = /^(?:&([\w-]+)\s*)?(.*)$/.exec(raw);
      const inner = ['', '!override'].includes(value);
      const deeper = lines.length && depth(lines[0]) > indent;
      const node = value.startsWith('*')
        ? anchors[value.slice(1)]
        : value.startsWith('{')
          ? Object.fromEntries([
              value.slice(1, -1).trim().split(/:\s*/).map(scalar),
            ])
          : inner
            ? deeper
              ? block(depth(lines[0]))
              : null
            : scalar(value);
      if (anchor) anchors[anchor] = node;
      if (key === '<<') Object.assign(out, node);
      else out[key] = value === '!override' ? { override: node } : node;
    }
    return out;
  }
  const tree = block(0);
  assert.equal(lines.length, 0);
  return tree;
}
const read = (f) => yaml(readFileSync(new URL(f, import.meta.url), 'utf8'));
const plain = (x) => x?.override ?? x;
const names = (x) => {
  const n = plain(x) ?? [];
  return Array.isArray(n) ? n : Object.keys(n);
};
test('every published port leaves through a network the host can reach', () => {
  const base = read('compose.ext.yml'),
    over = read('compose.reframe.yml');
  const networks = { ...base.networks };
  for (const [k, v] of Object.entries(over.networks))
    networks[k] = { ...networks[k], ...v };
  assert.equal(networks.interne.internal, 'true');
  let published = 0;
  for (const [name, service] of Object.entries(base.services)) {
    const top = over.services[name];
    const joined = top.networks?.override
      ? names(top.networks)
      : [...new Set([...names(service.networks), ...names(top.networks)])];
    assert.ok(joined.includes('interne'), name);
    // Only the proxy sees the engine network.
    assert.equal(joined.includes('externe'), name === 'proxy', name);
    const ports = [...names(service.ports), ...names(top.ports)];
    published += ports.length;
    for (const p of ports) assert.match(p, /^127\.0\.0\.1:/, name);
    const open = joined.filter((n) => networks[n].internal !== 'true');
    // Docker does not publish a port whose container has only internal networks.
    assert.equal(open.length > 0, ports.length > 0, name);
    for (const n of open.filter((n) => n !== 'externe')) {
      // Nobody else shares it, and it carries no address translation outwards.
      assert.equal(
        networks[n].driver_opts[
          'com.docker.network.bridge.enable_ip_masquerade'
        ],
        'false',
      );
      for (const [other, s] of Object.entries(over.services))
        if (other !== name) assert.ok(!names(s.networks).includes(n), other);
    }
    assert.equal(top.logging.driver, 'none', name);
    assert.equal(top.pull_policy, 'never', name);
  }
  assert.equal(published, 2);
});
test('limits and read-only roots sit on the service they protect', () => {
  const { services } = read('compose.reframe.yml');
  for (const [name, cpus, memory] of [
    ['backend', '1.5', '2g'],
    ['redis', '0.1', '512m'],
    ['proxy', '0.25', '256m'],
  ]) {
    const s = services[name];
    assert.deepEqual(
      [s.cpus, s.mem_limit, s.memswap_limit],
      [cpus, memory, memory],
    );
  }
  for (const name of ['backend', 'redis', 'smtp-sink'])
    assert.equal(services[name].read_only, 'true');
  for (const name of ['init', 'backend', 'redis'])
    assert.match(services[name].volumes.override[0], /^\$\{REFRAME_CRYPT:\?\}/);
});
test('concrete effective settings', () => {
  m.readback({ x: { settings: m.settings } }, 'x');
  for (let k in m.settings)
    assert.throws(() =>
      m.readback({ x: { settings: { ...m.settings, [k]: true } } }, 'x'),
    );
  assert.throws(() => m.readback({}, 'alias'));
});

import { spawnSync } from 'node:child_process';
import { P } from './reframe.mjs';
test('stack admission validates live controls', () => {
  const x = {
    upstreams: ['e'],
    alias: 'elasticsearch',
    targets: ['deces-20250721'],
    index: 'deces-20250721',
    smtp: { logging: 'none' },
    online: true,
    mail: 'discard',
    address: '127.0.0.1',
    mtls: true,
  };
  for (const k of ['engine', 'backend', 'redis', 'proxy'])
    x[k] = {
      cpu: P.limits[k][0],
      memory: P.limits[k][1] * 1048576,
      swap: 0,
      logging: 'none',
      device: 'crypt',
    };
  x.engine.id = 'e';
  Object.assign(x.backend, { workers: [6, 3], quota: 1e6, level: 'error' });
  Object.assign(x.redis, {
    maxmemory: 384 * 1048576,
    fsync: 'everysec',
    empty: true,
    policy: 'noeviction',
  });
  const check = (x) =>
    spawnSync(process.execPath, ['serving.mjs', '--check'], {
      input: JSON.stringify(x),
    }).status;
  assert.equal(check(x), 0);
  for (const patch of [
    { upstreams: ['e', 's'] },
    { redis: { ...x.redis, empty: false } },
    { backend: { ...x.backend, cpu: 3 } },
    { targets: ['other'] },
    { targets: ['deces'], index: 'deces' },
    { targets: ['deces-*'], index: 'deces-*' },
    { smtp: undefined },
    { smtp: { logging: 'json-file' } },
  ])
    assert.equal(check({ ...x, ...patch }), 2);
});
test('compose isolation and recoverable side-specific environment', () => {
  const spec = readFileSync('compose.reframe.yml', 'utf8');
  for (const k of ['backend', 'redis'])
    assert.match(
      spec.split('\n  ' + k + ':')[1].split(/\n  \w/)[0],
      /read_only: true/,
    );
  assert.match(spec, /internal: true/);
  assert.match(spec, /REFRAME_PORT/);
  const state = readFileSync('../stack.sh', 'utf8')
    .split('\n  )\n  export EXT_ENGINE')[0]
    .split('<<EXTE')
    .at(-1);
  assert.match(state, /REFRAME_CRYPT/);
});
test('mail sender never reaches logger', async () => {
  const { createSinkServer } = await import('../smtp-sink.mjs');
  const { connect } = await import('node:net');
  const logs = [],
    sink = createSinkServer({ log: (x) => logs.push(x) });
  await new Promise((r) => sink.server.listen(0, '127.0.0.1', r));
  const s = connect(sink.server.address().port, '127.0.0.1');
  s.resume();
  s.end(
    'EHLO x\r\nMAIL FROM:<canary@test>\r\nRCPT TO:<to@test>\r\nDATA\r\nbody\r\n.\r\nQUIT\r\n',
  );
  await new Promise((r) => s.on('close', r));
  sink.server.close();
  assert.equal(sink.messages(), 1);
  assert.doesNotMatch(JSON.stringify(logs), /canary|recipients/);
  // The envelope is not parsed at all, so no address outlives its line.
  assert.doesNotMatch(readFileSync('../smtp-sink.mjs', 'utf8'), /FROM:|\.from/);
});
