import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './physical.mjs';
import { digest } from './reframe.mjs';
const c = {
  id: 1,
  restarts: 0,
  oom: 0,
  saturated: false,
  quota: 'max',
  rss: 1,
  anon: 1,
  file: 1,
  memory: 2,
  peak: 3,
  cpuUs: 2,
  throttled: 0,
  faults: 0,
  io: 1,
  psi: 1,
};
const p = {
  engine: 'S',
  block: 'a',
  providerBlock: 'a',
  freshBlock: true,
  volume: 1,
  freshVolume: true,
  iops: 5000,
  type: 'sbs_5k',
  occupancy: 'measured',
  free: 2,
  used: 1,
  drop: true,
  residency: 0,
  root: 'a',
  device: 'b',
  cache: [{ hits: 0 }],
  quotas: { engine: 'max', producer: 'max' },
  samples: [0, 2].map((t) => ({
    inventory: digest(t),
    t,
    engines: ['S'],
    available: 2e9,
    swap: 0,
    steal: 1,
    engine: { ...c, cpuUs: 1e6 * t },
    producer: c,
  })),
};
test('phase delta', () => assert.equal(m.physical(p).engine.cpuSeconds, 2));
for (const x of [
  { freshBlock: false },
  { occupancy: 'estimated' },
  { cache: [] },
  { iops: 1 },
  { drop: false },
  { samples: [p.samples[0], { ...p.samples[1], t: 11 }] },
  { quotas: { engine: '1' } },
])
  test('reject ' + Object.keys(x), () =>
    assert.throws(() => m.physical({ ...p, ...x })),
  );
