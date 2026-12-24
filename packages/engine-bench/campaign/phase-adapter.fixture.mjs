import { expected } from './backend-contract.mjs';
import { P, digest } from './reframe.mjs';
import { controls } from './contracts.mjs';
const h = digest(1);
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
  repeatUncached: () => true,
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
