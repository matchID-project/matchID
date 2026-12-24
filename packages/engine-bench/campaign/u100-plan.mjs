import { repartir } from '../profil.mjs';
import { P, digest, hash, check } from './reframe.mjs';
import { api, displayDate } from './contracts.mjs';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
const limit = 16 * 1024 ** 2;
export function plan(seed, root) {
  check(Number.isInteger(seed) && hash(root));
  const routes = Object.keys(P.routes),
    counts = repartir([5946, 1714, 748, 394, 7941, 6], 466).planifies;
  const mix = counts.flatMap((n, i) => Array(n).fill(routes[i]));
  let state = seed;
  for (let i = mix.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [mix[i], mix[j]] = [mix[j], mix[i]];
  }
  const offset = (i) => Math.floor((i * 100000) / mix.length),
    searches = mix.flatMap((r, i) => (['POST', 'GET'].includes(r) ? [i] : []));
  // A continuation starts after its opener's 10 s deadline. By then the opener
  // has returned a cursor or already failed the leg, whatever the engine.
  const openers = new Map(),
    continuations = new Map();
  for (let chain = 0; chain < 10; chain++) {
    const first = 16 * chain,
      next = searches.findIndex(
        (i, k) =>
          k % 16 &&
          !continuations.has(k) &&
          offset(i) > offset(searches[first]) + 10000,
      );
    check(next > first);
    openers.set(first, chain);
    continuations.set(next, chain);
  }
  let s = 0,
    a = 0,
    opens = 0;
  const hits = P.forms.filter((f) => !['F6', 'F16', 'F17'].includes(f));
  const calls = mix.map((route, i) => {
    const row = {
      ordinal: i,
      route,
      offset: offset(i),
      stratum: i % 6,
    };
    if (route === 'POST' || route === 'GET') {
      const k = s++;
      if (continuations.has(k))
        return { ...row, form: 'scroll', chain: continuations.get(k) };
      row.form = hits[((k + seed) >>> 0) % hits.length];
      if (openers.has(k)) row.chain = openers.get(k);
      row.open = row.chain !== undefined || opens < 141;
      if (row.open && row.chain === undefined) opens++;
    } else row.form = route === 'agg' ? ['F6', 'F16', 'F17'][a++ % 3] : route;
    return row;
  });
  const csv = Array.from({ length: 1100 }, (_, i) => ({
    ordinal: i + 1,
    batch: Math.floor(i / 50),
    stratum: i % 6,
  }));
  return {
    version: 1,
    extraction: 1,
    seed,
    root,
    weights: 'synthetic',
    unclassified: 0,
    calls,
    csv,
  };
}
export function seal(plan, records, key) {
  const pool = Array(6).fill(null);
  for (const row of records) {
    const {
      stratum,
      firstName,
      lastName,
      birthDate,
      deathDate,
      uid,
      birthDepartment,
      birthCity,
      sex,
    } = row;
    check(
      row.root === plan.root &&
        Number.isInteger(stratum) &&
        stratum >= 0 &&
        stratum < 6,
    );
    pool[stratum] ??= {
      firstName,
      lastName,
      birthDate,
      deathDate,
      uid,
      birthDepartment,
      birthCity,
      sex,
    };
  }
  check(
    pool.every(
      (p) =>
        p && Object.values(p).every((x) => typeof x === 'string' && x.length),
    ),
  );
  const plain = Buffer.from(JSON.stringify(pool));
  check(plain.length <= limit - 28);
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(digest(plan)));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  plain.fill(0);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
export function materialize(p, bytes, key) {
  check(bytes.length <= limit && digest(p) === digest(plan(p.seed, p.root)));
  const decoder = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decoder.setAAD(Buffer.from(digest(p)));
  decoder.setAuthTag(bytes.subarray(12, 28));
  const plain = Buffer.concat([
    decoder.update(bytes.subarray(28)),
    decoder.final(),
  ]);
  try {
    const pool = JSON.parse(plain);
    return {
      calls: p.calls.map((r) => {
        const x = pool[r.stratum];
        return P.forms.includes(r.form)
          ? {
              ...api(r.form, r.ordinal, x),
              ...(r.open ? { scroll: '60s' } : {}),
            }
          : r.form === 'id'
            ? { id: x.uid }
            : {};
      }),
      csv: p.csv.map(({ ordinal, stratum }) => {
        const { lastName, firstName, birthDate } = pool[stratum];
        return {
          ordinal,
          lastName,
          firstName: stratum === 1 ? '' : firstName,
          birthDate: stratum === 2 ? '' : displayDate(birthDate),
          fuzzy: stratum === 3,
        };
      }),
    };
  } finally {
    plain.fill(0);
  }
}
