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
