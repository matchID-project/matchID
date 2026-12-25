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
    targets: ['i'],
    index: 'i',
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
});
