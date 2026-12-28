import { P, digest } from './reframe.mjs';
import { settings } from './serving.mjs';
// A virtual full-size restore. It proves the sequence, never an engine.
export function native(seconds = 120) {
  let now = 0,
    engines = [];
  const h = digest(1),
    index = 'deces-test';
  const g = {
    slot: 'E21',
    immutable: true,
    engine: 'ES',
    prefix: 'run/snap/ES/w30/E21/',
    codec: '8.6.1',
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
  return {
    pin: { ...g, index, reference: 'E21' },
    now: () => now,
    generation: () => g,
    engines: () => engines,
    isolated: () => true,
    disk: () => ({ volume: 'v', block: 'b', blank: true, fresh: true }),
    drop: () => true,
    native() {
      engines = ['ES'];
    },
    reopen() {
      engines = ['ES'];
    },
    inspect: () => ({
      ...g,
      index,
      green: true,
      readOnly: true,
      uuid: 'uuid',
      segments: h,
      settings: { [index]: { settings } },
    }),
    counts: () =>
      Array.from({ length: 7 }, (_, i) => ({
        t: 5 * i,
        docs: P.docs,
        shards: 1,
        writes: 0,
      })),
    firstQuery: () => {
      now = seconds;
      return true;
    },
    controls: () => true,
    baseline: () => ({
      request_cache_enabled: false,
      query_cache_enabled: false,
      query_cache_hits: 0,
      request_cache_hits: 0,
    }),
  };
}
