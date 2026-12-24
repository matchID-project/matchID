import { expected } from './backend-contract.mjs';
import { P, digest } from './reframe.mjs';
import { controls } from './contracts.mjs';
const h = digest(1);
// Counters move only when a request reaches an enabled cache.
const hits = { ES: 0, surch: 0 };
const snapshot = (engine, enabled = false) => ({
  request_cache_hits: hits[engine],
  ...(engine === 'ES'
    ? {
        request_cache_enabled: enabled,
        query_cache_enabled: false,
        query_cache_hits: 0,
      }
    : { query_cache_enabled: null, query_cache_hits: null }),
});
export const io = {
  context: 'kiri',
  restore: (engine, size) => ({
    docs: size === 'oracle' ? 3200 : 2000000,
    source: h,
    snapshot: h,
    clean: true,
    limits: P.limits,
  }),
  controls: () => controls.map((x) => ({ ...x, eligible: true, delta: 1 })),
  probe: ({ form, variant, positive }) => {
    const body = P.forms.includes(form)
      ? expected(form, variant, positive)
      : { form };
    return {
      http: 200,
      errors: 0,
      result: 'PASS',
      fixture: true,
      expected: body,
      observed: structuredClone(body),
    };
  },
  cacheControl(engine) {
    const before = snapshot(engine, true);
    hits[engine]++;
    return { before, after: snapshot(engine, true) };
  },
  cacheSnapshot: (engine) => snapshot(engine),
  repeat: ({ form }) => digest(form),
  stop() {},
  pressure: (kind, n) => ({
    limit: n * 1048576,
    cgroup: 10737418240,
    rejections: +(kind === 'fault'),
    correct: true,
    retries: 0,
  }),
  warm: (engine, f, i) => ({ case: i, ms: 2, errors: 0, retries: 0 }),
};
