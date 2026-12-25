import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { createHash } from 'node:crypto';
export function check(condition, code = 'invalid evidence') {
  if (!condition) throw Error(code);
}
export const sha = (data) => createHash('sha256').update(data).digest('hex');
export const digest = (x) => sha(JSON.stringify(x));
export const hash = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const pinned = JSON.parse(
  readFileSync(new URL('./criteres.json', import.meta.url)),
).reframe;
export function timeline(p, state, rows) {
  let start = 0;
  const required = {
    boot: 300,
    restoreE: 660,
    restoreS: 360,
    S: 690,
    E: 690,
    proof: 240,
    seal: 210,
    reap: 150,
    ...(state === 'PASS'
      ? { switchS: 90, switchProof: 90, reopen: 120 }
      : { wait: 1230, switchE: 90 }),
  };
  const phases =
    state === 'PASS'
      ? 'boot restoreE E switchS restoreS S switchProof reopen proof seal reap'
      : 'boot wait restoreS S switchE restoreE E proof seal reap';
  check(Object.keys(p[state].serve).join(' ') === phases, 'phases');
  const expected = Object.entries(p[state].serve).map(([phase, duration]) => {
    check(duration === required[phase], 'phase duration');
    return { phase, start, end: (start += duration) };
  });
  if (rows) check(equal(expected, rows), 'overlap or gap');
  return expected;
}
export function profile(p = structuredClone(pinned)) {
  check(p.version === 'reframe-1', 'version');
  check(
    p.files === 224 &&
      p.bytes === 1222304503 &&
      p.zone === 'fr-par-2' &&
      p.ceiling === 7,
    'inputs',
  );
  check(
    p.routes.POST + p.routes.GET === p.searches &&
      Object.values(p.routes).reduce((a, b) => a + b, 0) === 466 &&
      p.routes.id === 21 &&
      p.routes.agg === 11 &&
      p.routes.HEAD === 0 &&
      p.routes.version === 221 &&
      p.origins === 151 &&
      p.continuations === 10 &&
      p.csv.join() === '22,50',
    'population',
  );
  check(
    equal(
      p.forms,
      Array.from({ length: 18 }, (_, i) => 'F' + (i + 1)),
    ),
    'forms',
  );
  const l = p.limits;
  check(
    l.backend.join() === '1.5,2048' &&
      l.redis.join() === '0.1,512' &&
      l.proxy.join() === '0.25,256' &&
      l.heapMiB === 3072 &&
      l.workers.join() === '6,3' &&
      l.anonymous === 1e6 &&
      l.engine.join() === '3.5,10240',
    'caps',
  );
  const { warm, U, B, M, panel, barrier, spare } = p.block;
  check(
    p.docs === 29357141 &&
      p.searches === 213 &&
      p.routes.POST === 165 &&
      p.routes.GET === 48,
    'population',
  );
  const whole = (n) => Number.isSafeInteger(n) && n > 0;
  check(
    Object.keys(p.roles).join() === 'builder,replacement,serve,driver' &&
      Object.values(p.roles).every(
        ([flavor, ...disks]) =>
          typeof flavor === 'string' && disks.length && disks.every(whole),
      ) &&
      p.roles.builder[0] === 'PRO2-L' &&
      p.roles.replacement[0] === 'PRO2-L',
    'roles',
  );
  const workers = [1, 8, 30],
    allowance = workers.map((w) => p.scale[w]);
  check(
    Object.keys(p.scale).join() === workers.join() &&
      allowance.every(whole) &&
      allowance[0] > allowance[1] &&
      allowance[1] > allowance[2],
    'scale',
  );
  // The clock record of a build: rows, freshness in s, drift allowance.
  check(
    p.clock.samples === 32 && p.clock.age === 300 && p.clock.ppm === 500,
    'clock',
  );
  const rotations = ['S-A', 'S-B', 'S-C'].map((slot) =>
    p.builds[slot]?.slice(1),
  );
  check(
    Object.keys(p.builds).join() === 'S-A,S-B,S-C,E-new' &&
      Object.values(p.builds).every(
        ([trigger]) => whole(trigger) && trigger >= 300,
      ) &&
      p.builds['E-new'].length === 1 &&
      rotations.every((r) => r.length === 3) &&
      // Each worker count takes each position once.
      [0, 1, 2].every((i) =>
        workers.every(
          (w) =>
            rotations.filter((r) => r[i] === w).length === 1 &&
            rotations[i].includes(w),
        ),
      ),
    'builds',
  );
  check(
    p.handoff.join() === '1470,1530' &&
      p.FAIL.serve.boot + p.FAIL.serve.wait === p.handoff[1],
    'handoff',
  );
  check(
    warm + U + B + M + panel + 5 * barrier + spare === 690 &&
      [warm, U, B, M, panel, barrier].every(whole) &&
      Number.isSafeInteger(spare) &&
      spare >= 0,
    'block',
  );
  check(
    p.PASS.seconds === 3600 &&
      p.FAIL.seconds === 4620 &&
      p.PASS.serve.reopen === 120,
    'expiry',
  );
  const [build, serve, driver, disk, ip, storage] = p.rates;
  const disks = (role) => p.roles[role].slice(1).reduce((a, b) => a + b);
  for (const state of ['PASS', 'FAIL']) {
    const { seconds, cost } = p[state],
      k = Number(state === 'FAIL');
    const total = (h) =>
      (3 + k) * (build + ip) +
      (3 * disks('builder') + k * disks('replacement')) * disk +
      h *
        (serve +
          driver +
          (disks('serve') + disks('driver')) * disk +
          2 * ip) +
      14 * storage;
    check(
      timeline(p, state).at(-1).end === seconds &&
        [seconds / 3600, Math.ceil(seconds / 3600)].every(
          (h, i) =>
            Number(total(h).toFixed(2)) === cost[i] && total(h) <= p.ceiling,
        ),
      'cost',
    );
  }
  check(equal(p, pinned), 'profile drift');
  return p;
}
export const P = profile();
