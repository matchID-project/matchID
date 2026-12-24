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
export function timeline(p, state) {
  let start = 0;
  return Object.entries(p[state].serve).map(([phase, duration]) => {
    check(duration > 0);
    return { phase, start, end: (start += duration) };
  });
}
export function profile(p = structuredClone(pinned)) {
  check(equal(p, pinned), 'profile drift');
  const { warm, U, B, M, panel, barrier, spare } = p.block;
  check(
    p.docs === 29357141 &&
      p.searches === 213 &&
      p.routes.POST === 165 &&
      p.routes.GET === 48 &&
      p.limits.engine.join() === '3.5,10240',
  );
  check(
    p.handoff.join() === '1470,1530' &&
      p.FAIL.serve.boot + p.FAIL.serve.wait === p.handoff[1],
  );
  check(warm + U + B + M + panel + 5 * barrier + spare === 690 && spare >= 0);
  check(
    p.PASS.seconds === 3600 &&
      p.FAIL.seconds === 4620 &&
      p.PASS.serve.reopen === 120,
  );
  const [build, serve, driver, disk, ip, storage] = p.rates;
  for (const state of ['PASS', 'FAIL']) {
    const { seconds, cost } = p[state],
      k = Number(state === 'FAIL');
    const total = (h) =>
      (3 + k) * (build + ip) +
      (780 + 200 * k) * disk +
      h * (serve + driver + 240 * disk + 2 * ip) +
      14 * storage;
    check(
      timeline(p, state).at(-1).end === seconds &&
        [seconds / 3600, Math.ceil(seconds / 3600)].every(
          (h, i) =>
            Number(total(h).toFixed(2)) === cost[i] && total(h) <= p.ceiling,
        ),
    );
  }
  return p;
}
export const P = profile();
