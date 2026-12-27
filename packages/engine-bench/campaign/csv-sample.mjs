// Offline only. Project just the columns used by the frozen rehearsal pool.
// Fail closed on other input layouts. Never print any source or UID.
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { check, digest, sha } from './reframe.mjs';
import { selectPool } from './sample-pool.mjs';
import { materialize, plan, seal } from './u100-plan.mjs';
import { histograms } from './f16-projection.mjs';

const ascii = (s) => s.normalize('NFKD').replace(/[^\x00-\x7F]/g, '');
const title = (s) =>
  s.toLowerCase().replace(/(?:^|[^a-z])[a-z]/g, (x) => x.toUpperCase());
const fields = (line) => {
  let offset = 0;
  return [80, 1, 8, 5, 30, 30, 8, 5, 10].map((width) =>
    line.slice(offset, (offset += width)).trim(),
  );
};

// All nine fields in this version are strings containing printable ASCII.
// Tuple representation quotes apostrophes with double quotes.
const uid = (blake3, row) => {
  const tuple =
    '(' +
    row
      .map((s) => (s.includes("'") ? '"' + s + '"' : "'" + s + "'"))
      .join(', ') +
    ')';
  return Buffer.from(blake3(Buffer.from(tuple)))
    .toString('base64url')
    .slice(0, 12);
};

async function table(parse, text, delimiter, consume) {
  const stream = parse({ headers: true, delimiter, ignoreEmpty: true });
  stream.end(text);
  for await (const row of stream) consume(row);
}

export async function sample(stage, work, parse, blake3) {
  const unzip = (name) => gunzipSync(readFileSync(stage + '/input/' + name));
  const refs = new Map(),
    excluded = new Set();
  await table(
    parse,
    readFileSync(
      work + '/matchID/referential_data/2017_communes_fr_com_code.csv',
      'utf8',
    ),
    ',',
    (r) => {
      check(!refs.has(r.insee_code));
      refs.set(r.insee_code, r);
    },
  );
  await table(
    parse,
    unzip(
      readdirSync(stage + '/input').find((s) => s.endsWith('.csv.gz')),
    ).toString('utf8'),
    ';',
    (r) => {
      const tuple = [
        r['Code du lieu de décès'],
        r['Date de décès'],
        r["Numéro d'acte de décès"],
      ];
      check(tuple.every((s) => typeof s === 'string'));
      if (tuple[2]) excluded.add(JSON.stringify(tuple));
    },
  );
  const lines = unzip('deces-1970.txt.gz')
    .toString('latin1')
    .split(/\r?\n/)
    .filter(Boolean);
  check(lines.length === 27006);
  const sources = new Map();
  for (const line of lines) {
    check(line.length === 198 && !/[^\x20-\x7e]|["\\]|\s\?/.test(line));
    const row = fields(line);
    const [full, sex, birth, code, raw, , death, place, num] = row;
    if (excluded.has(JSON.stringify([place, death, num.slice(0, 9).trimEnd()])))
      continue;
    // No legacy remap codes in this file. Other non-local codes do not join.
    check(!/^98|^9.352/.test(code));
    const ref = /^99/.test(code) ? undefined : refs.get(code);
    const name = ref?.name ?? '',
      latest = ref?.newest_name ?? '';
    const original = title(raw).replace(/^(.*)\s*\((\w+)\)$/, '$2 $1');
    let label =
      original === title(ascii(name))
        ? name
        : name
          ? original + '/' + name
          : original;
    if (name !== latest && original !== title(ascii(latest)))
      label += '/' + latest;
    if (name.includes('Arrondissement'))
      label = name.replace(/^(\p{L}+)\s.*$/u, '$1') + '/' + name;
    const department =
      ref?.dep_code ||
      (/^(?:[0-8]|9[0-5]|97[1-6])/.test(code) ? code.slice(0, -3) : '');
    const match = /^(.*)\*(.*)\/$/.exec(full);
    check(match);
    const key = uid(blake3, row);
    sources.set(key, {
      UID: key,
      NOM: title(match[1]),
      PRENOM: title(match[2].split(/\s/)[0]),
      SEXE: sex === '2' ? 'F' : 'M',
      DATE_NAISSANCE: birth,
      DATE_DECES: death,
      COMMUNE_NAISSANCE: label.includes('/') ? label.split('/') : label,
      DEPARTEMENT_NAISSANCE: department,
    });
  }
  check(sources.size === 27005);
  // Independent aggregate controls from the original F16 receipt.
  const labels = [...sources.values()].map((x) => [x.COMMUNE_NAISSANCE].flat());
  const fold = (v) =>
    ascii(
      v
        .replace(/[^\p{L}\d]/gu, ' ')
        .toLowerCase()
        .replace(/œ/g, 'oe')
        .replace(/æ/g, 'ae')
        .replace(/ø/g, 'o')
        .replace(/ß/g, 'ss'),
    );
  const norm = new Map(
    [...new Set(labels.flat())].map((v) => [v, digest(fold(v))]),
  );
  const h = histograms(labels, norm);
  const counts = {
    records: sources.size,
    multiple: h.multiple,
    repeated: h.repeated,
    all: h.all.length,
    last: h.last.length,
    first: h.first.length,
  };
  const root = sha(
    readFileSync(new URL('rehearsal-input.sha256', import.meta.url)),
  );
  const p = plan(7, root),
    key = randomBytes(32);
  const hits = [...sources.keys()]
    .sort()
    .slice(0, 2000)
    .map((id) => ({ _source: sources.get(id) }));
  const pool = selectPool(hits, root);
  const { csv } = materialize(p, seal(p, pool, key), key);
  return { csv, counts, planHash: digest(p) };
}
