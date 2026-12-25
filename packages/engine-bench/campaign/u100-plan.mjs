import { repartir } from '../profil.mjs';
import { P, digest, hash, check } from './reframe.mjs';
import { api, displayDate } from './contracts.mjs';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
const limit = 16 * 1024 ** 2;
const census = {
  POST: 5946,
  GET: 1714,
  id: 748,
  agg: 394,
  version: 7941,
  HEAD: 6,
};
// Past the opener's 10 s deadline and inside its 60 s cursor lifetime.
export const lifetime = (gap) => gap > 10000 && gap < 60000;
export function plan(seed, root, { version = 1, extraction = 1 } = {}) {
  check([version, extraction].every((x) => Number.isSafeInteger(x) && x > 0));
  check(Number.isInteger(seed) && hash(root));
  const routes = Object.keys(census),
    counts = repartir(Object.values(census), 466).planifies;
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
  // ES rejects a scroll with a non-zero from. F18 exercises page depth,
  // so reserve a different opener while retaining both population counts.
  const hits = P.forms.filter((f) => !['F6', 'F16', 'F17'].includes(f));
  const formAt = (k) => hits[((k + seed) >>> 0) % hits.length];
  const opener = (chain) => 16 * chain + Number(formAt(16 * chain) === 'F18');
  const reserved = new Set(Array.from({ length: 10 }, (_, i) => opener(i)));
  for (let chain = 0; chain < 10; chain++) {
    const first = opener(chain),
      next = searches.findIndex(
        (i, k) =>
          !reserved.has(k) &&
          !continuations.has(k) &&
          lifetime(offset(i) - offset(searches[first])),
      );
    check(next > first);
    openers.set(first, chain);
    continuations.set(next, chain);
  }
  let s = 0,
    a = 0,
    opens = 0;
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
      row.form = formAt(k);
      if (openers.has(k)) row.chain = openers.get(k);
      row.open = row.chain !== undefined || (row.form !== 'F18' && opens < 141);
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
    version,
    extraction,
    seed,
    root,
    weights: 'synthetic',
    unclassified: 0,
    calls,
    csv,
  };
}
// Compact public dates. The source writes an unknown month or day as 00.
function compact(date) {
  if (!/^\d{8}$/.test(date)) return false;
  const [year, month, day] = [
    date.slice(0, 4),
    date.slice(4, 6),
    date.slice(6),
  ];
  return (
    month <= '12' &&
    day <= '31' &&
    (month === '00' ||
      day === '00' ||
      Number(day) <= new Date(Date.UTC(+year, +month, 0)).getUTCDate())
  );
}
export function seal(p, records, key, versions) {
  // A release states how many records its thinnest stratum must hold.
  const least = versions?.least ?? 1;
  check(Number.isSafeInteger(least) && least > 0);
  check(digest(p) === digest(plan(p.seed, p.root, versions)));
  const pool = Array.from({ length: 6 }, () => []);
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
      row.root === p.root &&
        Number.isInteger(stratum) &&
        stratum >= 0 &&
        stratum < 6,
    );
    const item = {
      firstName,
      lastName,
      birthDate,
      deathDate,
      uid,
      birthDepartment,
      birthCity,
      sex,
    };
    check(Object.values(item).every((v) => typeof v === 'string' && v.trim()));
    check(compact(birthDate) && compact(deathDate));
    check(pool[stratum].push(item) <= 1100);
  }
  check(pool.every((x) => x.length >= least));
  const plain = Buffer.from(JSON.stringify(pool));
  try {
    check(plain.length <= limit - 28);
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(digest(p)));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  } finally {
    plain.fill(0);
  }
}
export function materialize(p, bytes, key, versions) {
  check(
    bytes.length <= limit &&
      digest(p) === digest(plan(p.seed, p.root, versions)),
  );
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
      strata: pool.map((x) => x.length),
      calls: p.calls.map((r) => {
        const group = pool[r.stratum],
          x = group[Math.floor(r.ordinal / 6) % group.length];
        if (r.form === 'scroll') return { scroll: '60s', chain: r.chain };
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
        const group = pool[stratum],
          x = group[Math.floor((ordinal - 1) / 6) % group.length];
        const { lastName, firstName, birthDate } = x;
        return {
          ordinal,
          lastName:
            stratum === 4
              ? 'NoSuchFixture'
              : stratum === 5
                ? lastName + '-' + firstName
                : lastName,
          birthCity: stratum === 0 ? x.birthCity : '',
          birthDepartment: stratum === 2 ? x.birthDepartment : '',
          sex: stratum === 0 ? x.sex : '',
          deathDate: stratum === 5 ? displayDate(x.deathDate) : '',
          prune: stratum === 3,
          multiple: stratum === 1,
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
