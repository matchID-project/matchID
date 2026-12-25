import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './reframe.mjs';
test('locked schedules', () => {
  for (const s of ['PASS', 'FAIL'])
    assert.equal(m.timeline(m.P, s).at(-1).end, m.P[s].seconds);
});
for (const key of Object.keys(m.P))
  test('reject drift ' + key, () =>
    assert.throws(() => m.profile({ ...m.P, [key]: null })),
  );

test('semantic guards run before the frozen profile check', () => {
  for (const [code, change] of [
    ['population', (p) => (p.docs = 28917511)],
    ['population', (p) => p.routes.GET++],
    ['caps', (p) => (p.limits.engine = [1, 4608])],
    ['block', (p) => (p.block.spare = -1)],
    // The sum still holds. Only the sign is wrong.
    ['block', (p) => ((p.block.warm -= 60), (p.block.spare += 60))],
    ['block', (p) => ((p.block.panel += 0.5), (p.block.spare -= 0.5))],
    ['handoff', (p) => p.handoff.pop()],
    ['cost', (p) => (p.FAIL.cost[1] = 4)],
    ['cost', (p) => (p.rates[0] = 7)],
    ['expiry', (p) => p.PASS.seconds++],
    ['phase duration', (p) => (p.PASS.serve.E--, p.PASS.serve.S++)],
    ['phases', (p) => delete p.FAIL.serve.proof],
    ['version', (p) => (p.version = 'reframe-0')],
    ['roles', (p) => (p.roles.replacement[0] = 'PRO2-S')],
    ['roles', (p) => (p.roles.serve[2] = 0)],
    ['roles', (p) => delete p.roles.driver],
    ['cost', (p) => (p.roles.builder[2] += 100)],
    ['builds', (p) => delete p.builds['S-C']],
    ['builds', (p) => (p.builds['S-A'] = [300, 1, 8])],
    ['builds', (p) => (p.builds['S-B'] = [330, 1, 8, 30])],
    ['builds', (p) => (p.builds['S-A'][0] = 290)],
    ['builds', (p) => p.builds['E-new'].push(30)],
    ['scale', (p) => (p.scale[8] = 700)],
    ['scale', (p) => (p.scale[30] = 0)],
    ['scale', (p) => delete p.scale[1]],
    ['clock', (p) => (p.clock.samples = 31)],
    ['clock', (p) => (p.clock.age = 301)],
    ['clock', (p) => (p.clock.ppm = 0)],
    ['clock', (p) => delete p.clock.age],
  ]) {
    const p = structuredClone(m.P);
    change(p);
    assert.throws(() => m.profile(p), { message: code }, String(change));
  }
  const rows = m.timeline(m.P, 'PASS');
  rows[1].start--;
  assert.throws(() => m.timeline(m.P, 'PASS', rows));
});
