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
