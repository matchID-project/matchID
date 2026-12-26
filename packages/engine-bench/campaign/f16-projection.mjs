// Private sample driver only. The first engine's hashed maps stay on the
// driver's tmpfs. Only the final comparison of counts may leave the driver.
import { check, digest } from './reframe.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const field = 'COMMUNE_NAISSANCE';
const restored = '/deces-rehearsal';
const size = 10000;
// The five other array-producing branches of the monthly recipe.
export const controls = {
  deathCity: 'COMMUNE_DECES.raw',
  birthPostal: 'CODE_POSTAL_NAISSANCE',
  deathPostal: 'CODE_POSTAL_DECES',
  birthHistory: 'CODE_INSEE_NAISSANCE_HISTORIQUE',
  deathHistory: 'CODE_INSEE_DECES_HISTORIQUE',
};

// Use the existing sample scroll. Bind identity to the unmodified field,
// including order, repetitions, explicit null and absence. The model needs
// the source of just one engine, conditional on this cross-check.
export async function scan(
  request,
  expected,
  keepValues = false,
  additional = [],
  onPage,
) {
  const source = new Map();
  const records = [];
  const extra = [];
  let cursor;
  let scanned = 0;
  try {
    for (let page = 0; page <= Math.ceil(expected / 1000); page++) {
      const res = cursor
        ? await request('/_search/scroll', { scroll: '60s', scroll_id: cursor })
        : await request('/deces/_search?scroll=60s&request_cache=false', {
            size: 1000,
            sort: ['UID'],
            query: { match_all: {} },
            _source: ['UID', field, ...additional],
          });
      check(!res._shards?.failed && !res.timed_out);
      if (res._scroll_id) cursor = res._scroll_id;
      if (!res.hits.hits.length) break;
      scanned += res.hits.hits.length;
      if (onPage) {
        await onPage(res.hits.hits.map((hit) => hit._source));
        if (scanned === expected) break;
        check(scanned < expected && cursor);
        continue;
      }
      for (const { _source: x } of res.hits.hits) {
        check(typeof x.UID === 'string' && x.UID.length);
        const uid = digest(x.UID);
        check(!source.has(uid));
        source.set(uid, digest([Object.hasOwn(x, field), x[field]]));
        if (additional.length)
          extra.push([uid, ...additional.map((name) => x[name])]);
        if (keepValues) {
          const values = [x[field]].flat(Infinity).filter((v) => v != null);
          check(values.every((v) => typeof v === 'string'));
          records.push(values);
        }
      }
      if (source.size === expected) break;
      check(cursor);
    }
  } finally {
    if (cursor)
      await request('/_search/scroll', { scroll_id: [cursor] }, 'DELETE');
  }
  if (onPage) {
    check(scanned === expected);
    return;
  }
  check(source.size === expected);
  // Compare sources independently of engine page order. Only a single
  // digest per extra field survives the scan, never the values themselves.
  extra.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const fields = additional.map((_, i) => {
    const rows = extra.map((row) => row[i + 1]);
    const multiple = rows.filter(
      (v) =>
        Array.isArray(v) &&
        new Set(v.flat(Infinity).filter((x) => x != null)).size > 1,
    ).length;
    return {
      multiple,
      hash: digest(rows.map((v) => (v === undefined ? [] : [v]))),
    };
  });
  return { source, records, fields };
}

// Ask the actual restored keyword normalizer once per distinct scalar. No
// JS approximation of Lucene folding, whitespace trimming or 256-char cutoff.
// The batches never cross the private network. The reduction below uses no
// buckets, doc values, rankings or engine counts.
async function normalizer(request) {
  const mapping = await request(restored + '/_mapping');
  const raw = mapping[restored.slice(1)].mappings.properties[field].fields.raw;
  check(
    raw.type === 'keyword' &&
      raw.normalizer === 'norm' &&
      raw.ignore_above === undefined &&
      raw.null_value === undefined,
  );
  const normalized = new Map();
  return async (records) => {
    const labels = [...new Set(records.flat())].filter((label) => !normalized.has(label));
    for (let i = 0; i < labels.length; i += 256) {
      const text = labels.slice(i, i + 256);
      const { tokens } = await request(restored + '/_analyze', {
        normalizer: raw.normalizer,
        text,
      });
      // A keyword normalizer yields exactly one token per scalar in input order.
      check(tokens.length === text.length);
      for (const [j, t] of tokens.entries()) {
        check(
          typeof t.token === 'string' &&
            Number.isSafeInteger(t.position) &&
            (!j || tokens[j - 1].position < t.position),
        );
        normalized.set(text[j], digest(t.token));
      }
    }
    return normalized;
  };
}

export async function normalize(request, records) {
  return (await normalizer(request))(records);
}

export function histograms(records, normalized) {
  const all = new Map(),
    first = new Map(),
    last = new Map(),
    lastNonempty = new Map();
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  let multiple = 0,
    repeated = 0,
    noValue = 0,
    empty = 0;
  const blank = digest('');
  for (const values of records) {
    const keys = values.map((v) => normalized.get(v));
    check(keys.every((k) => k !== undefined));
    if (!keys.length) {
      noValue++;
      continue;
    }
    const distinct = new Set(keys);
    if (distinct.size > 1) multiple++;
    if (distinct.size < keys.length) repeated++;
    if (distinct.has(blank)) empty++;
    for (const key of distinct) add(all, key);
    // Choose from the original sequence. Deduplication here would turn
    // [A,B,A] into [A,B] and silently select the wrong last projection.
    add(first, keys[0]);
    add(last, keys.at(-1));
    // Distinguish a skipped empty projection from the literal final value.
    const finalToken = keys.findLast((k) => k !== blank);
    if (finalToken !== undefined) add(lastNonempty, finalToken);
  }
  return {
    multiple,
    repeated,
    noValue,
    empty,
    all: [...all],
    first: [...first],
    last: [...last],
    lastNonempty: [...lastNonempty],
  };
}

async function streamSource(request, expected, keepValues, names) {
  // UID is a fixed-width ASCII keyword. Hash its sorted stream and each field
  // separately to check source parity without keeping per-record IDs or rows.
  const namesToHash = ['UID', field, ...names];
  const hashes = namesToHash.map(() => createHash('sha256'));
  const multiple = names.map(() => 0);
  const scalar = { multiple: 0, repeated: 0, noValue: 0, empty: 0 };
  const totals = Object.fromEntries(['all', 'first', 'last', 'lastNonempty'].map((key) => [key, new Map()]));
  const normalizePage = keepValues ? await normalizer(request) : null;
  let previous = '';
  await scan(request, expected, false, names, async (page) => {
    const records = [];
    for (const row of page) {
      check(typeof row.UID === 'string' && /^[A-Za-z0-9_-]+$/.test(row.UID) && row.UID > previous,
        'F16 source order or UID validation failed');
      previous = row.UID;
      for (const [i, name] of namesToHash.entries())
        hashes[i].update(JSON.stringify(Object.hasOwn(row, name) ? [row[name]] : []) + '\n');
      for (const [i, name] of names.entries()) {
        const v = row[name];
        if (Array.isArray(v) && new Set(v.flat(Infinity).filter((x) => x != null)).size > 1)
          multiple[i]++;
      }
      if (keepValues) {
        const values = [row[field]].flat(Infinity).filter((v) => v != null);
        check(values.every((v) => typeof v === 'string'));
        records.push(values);
      }
    }
    if (!normalizePage) return;
    const model = histograms(records, await normalizePage(records));
    for (const key of Object.keys(scalar)) scalar[key] += model[key];
    for (const [key, map] of Object.entries(totals))
      for (const [token, n] of model[key]) map.set(token, (map.get(token) ?? 0) + n);
  });
  const [uids, cities, ...fields] = hashes.map((hash) => hash.digest('hex'));
  return {
    source: { count: expected, uids, cities },
    fields: fields.map((hash, i) => ({ hash, multiple: multiple[i] })),
    models: keepValues ? {
      ...scalar,
      ...Object.fromEntries(Object.entries(totals).map(([key, map]) => [key, [...map]])),
    } : undefined,
  };
}

export function buckets(response, expected, limit = size) {
  check(!response.timed_out && !response._shards?.failed);
  const agg = response.aggregations.termsTest;
  check(Array.isArray(agg?.buckets));
  check(
    (limit !== size || agg.buckets.length > 0) &&
      agg.buckets.length < limit &&
      (agg.sum_other_doc_count ?? 0) === 0 &&
      (agg.doc_count_error_upper_bound ?? 0) === 0,
    limit !== size ? 'bucket limit or truncated aggregation' : undefined,
  );
  const map = new Map();
  for (const { key, doc_count: n } of agg.buckets) {
    check(
      typeof key === 'string' &&
        Number.isSafeInteger(n) &&
        n > 0 &&
        n <= expected,
    );
    const k = digest(key);
    check(!map.has(k));
    map.set(k, n);
  }
  return [...map];
}

export async function observe(request, side, expected, scale = false) {
  check(['es', 'surch'].includes(side) &&
    (scale ? Number.isSafeInteger(expected) && expected > 0 : expected === 27005));
  const limit = scale ? 65536 : size;
  const terms = async (name) =>
    buckets(
      await request('/deces/_search?request_cache=false', {
        size: 0,
        aggs: { termsTest: { terms: { field: name, size: limit } } },
      }),
      expected, limit,
    );
  // Detect a bucket ceiling before the potentially expensive full source scan.
  const early = scale ? await terms(field + '.raw') : null;
  const names = Object.values(controls).map((f) => f.split('.')[0]);
  const { source, records, fields, models: streamed } = scale
    ? await streamSource(request, expected, side === 'es', names)
    : await scan(request, expected, side === 'es', names);
  const models = scale ? streamed :
    side === 'es' ? histograms(records, await normalize(request, records)) : undefined;
  const actual = early ?? await terms(field + '.raw');
  const other = {};
  for (const [i, [key, name]] of Object.entries(controls).entries()) {
    // A missing or truncated auxiliary panel must not discard the main result.
    let limitation;
    const rows = await terms(name).catch((error) => {
      if (scale && ['search bucket limit', 'bucket limit or truncated aggregation'].includes(error.message))
        limitation = error.message;
      return null;
    });
    other[key] = { ...fields[i], rows, ...(limitation && { limitation }) };
  }
  return { side, source: scale ? source : [...source], actual, models, other };
}

// All directions are left -> right, independent of which engine ran first.
export function difference(left, right) {
  let missing = 0,
    lower = 0,
    higher = 0;
  for (const [key, n] of left) {
    if (!right.has(key)) missing++;
    else if (right.get(key) < n) lower++;
    else if (right.get(key) > n) higher++;
  }
  const extra = right.size - left.size + missing;
  const changed = lower + higher;
  return {
    missing,
    extra,
    changed,
    lower,
    higher,
    mismatches: missing + extra + changed,
  };
}

export function compare(a, b) {
  const [es, surch] = a.side === 'es' ? [a, b] : [b, a];
  check(es.side === 'es' && surch.side === 'surch');
  let records;
  let sourceUidMissing = 0,
    sourceCityChanged = 0;
  if (Array.isArray(es.source)) {
    const eSource = new Map(es.source),
      sSource = new Map(surch.source);
    check(eSource.size === sSource.size && eSource.size > 0);
    records = eSource.size;
    for (const [uid, value] of eSource) {
      if (!sSource.has(uid)) sourceUidMissing++;
      else if (sSource.get(uid) !== value) sourceCityChanged++;
    }
  } else {
    records = es.source.count;
    check(Number.isSafeInteger(records) && records > 0 && records === surch.source.count);
    if (es.source.uids !== surch.source.uids) sourceUidMissing = null;
    if (sourceUidMissing === null || es.source.cities !== surch.source.cities) sourceCityChanged = null;
  }
  const e = new Map(es.actual),
    s = new Map(surch.actual);
  const { multiple, repeated, noValue, empty } = es.models;
  const all = new Map(es.models.all),
    last = new Map(es.models.last),
    first = new Map(es.models.first);
  const lastNonempty = new Map(es.models.lastNonempty);
  const comparisons = {
    allVsEs: difference(all, e),
    allVsSurch: difference(all, s),
    lastVsEs: difference(last, e),
    lastVsSurch: difference(last, s),
    firstVsEs: difference(first, e),
    firstVsSurch: difference(first, s),
    lastNonemptyVsSurch: difference(lastNonempty, s),
    esVsSurch: difference(e, s),
    allVsLast: difference(all, last),
  };
  const valid =
    sourceUidMissing === 0 && sourceCityChanged === 0 && !comparisons.allVsEs.mismatches;
  const other = {};
  for (const key of Object.keys(controls)) {
    const left = es.other[key],
      right = surch.other[key];
    if (!left.rows || !right.rows) {
      const limitation = left.limitation ?? right.limitation;
      other[key] = { multiple: left.multiple, incomplete: 1, matchesEs: 0,
        ...(limitation && { limitation }) };
      continue;
    }
    const delta = difference(new Map(left.rows), new Map(right.rows));
    const sameSource = Number(sourceUidMissing === 0 && left.hash === right.hash);
    other[key] = {
      multiple: left.multiple,
      sameSource,
      es: left.rows.length,
      surch: right.rows.length,
      ...delta,
      matchesEs: Number(sameSource && !delta.mismatches),
    };
  }
  const supportsLast =
    valid &&
    multiple > 0 &&
    !comparisons.lastVsSurch.mismatches &&
    comparisons.firstVsSurch.mismatches > 0 &&
    comparisons.allVsSurch.mismatches > 0;
  // If only omission of empty tokens makes the model fit, keep the
  // attribution open. That is a separate projection rule.
  const refutesLast =
    valid &&
    comparisons.lastVsSurch.mismatches > 0 &&
    comparisons.lastNonemptyVsSurch.mismatches > 0;
  return {
    records,
    sourceUidMissing,
    sourceCityChanged,
    multiple,
    repeated,
    noValue,
    empty,
    keys: {
      all: all.size,
      last: last.size,
      first: first.size,
      lastNonempty: lastNonempty.size,
      es: e.size,
      surch: s.size,
    },
    ...comparisons,
    other,
    matchesEs: Number(valid && !comparisons.esVsSurch.mismatches),
    supportsLast: Number(supportsLast),
    refutesLast: Number(refutesLast),
  };
}

// A passing harness and an aggregation match are separate results.
export function parity(f16, first, second) {
  const status = (ok) => (ok ? 'MATCH' : 'DIFFER');
  const api = {};
  for (const field of [
    'birthCity',
    'birthDepartment',
    'sex',
    'deathAge',
    'firstName',
    'lastName',
  ]) {
    const a = first.terms[field],
      b = second.terms[field];
    check(a.buckets > 0 && b.buckets > 0 && typeof b.sameOrder === 'boolean');
    api[field] = status(
      a.ordered &&
        b.ordered &&
        b.sameOrder &&
        b.missing === 0 &&
        b.extra === 0 &&
        b.changed === 0 &&
        a.buckets === b.buckets,
    );
  }
  const timed = {};
  for (const phase of ['U', 'M']) {
    const differences = second[phase].unitary.differences;
    timed[phase] = Object.entries(differences)
      .filter(([name]) => name.startsWith('F16-'))
      .reduce((n, [, count]) => n + count, 0);
  }
  const comparable =
    f16.records === 27005 &&
    f16.sourceUidMissing === 0 &&
    f16.sourceCityChanged === 0 &&
    f16.allVsEs.mismatches === 0;
  const wide = comparable
    ? status(f16.esVsSurch.mismatches === 0)
    : 'INCONCLUSIVE';
  const F16 = !comparable
    ? 'INCONCLUSIVE'
    : status(
        wide === 'MATCH' &&
          Object.values(api).every((v) => v === 'MATCH') &&
          !timed.U &&
          !timed.M,
      );
  const multivalued = {};
  for (const name of Object.keys(controls)) {
    const c = f16.other[name];
    if (!c.sameSource) multivalued[name] = 'INCONCLUSIVE';
    else if (!c.multiple && c.mismatches === 0) multivalued[name] = 'NO_MULTI';
    else multivalued[name] = status(c.mismatches === 0);
  }
  return {
    F16,
    birthCityWide: wide,
    api,
    timedDifferences: timed,
    multivalued,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [dir, mode] = process.argv.slice(2);
  const read = (name) =>
    JSON.parse(readFileSync(dir + '/' + name + '.json', 'utf8'));
  try {
    const { first, surch, surchRevision } = read('run');
    check(['es', 'surch'].includes(first));
    const result = parity(
      read('f16'),
      read(first + '-search'),
      read((first === 'es' ? 'surch' : 'es') + '-search'),
    );
    if (/^sha256:[0-9a-f]{64}$/.test(surch)) {
      result.surchImage = {
        source: 'local',
        publication: 'unpublished',
        imageId: surch,
        ociRevision: surchRevision,
      };
    }
    if (mode === 'verify') {
      check(isDeepStrictEqual(result, read('parity')));
      console.log(JSON.stringify(result));
    } else {
      check(mode === 'report');
      writeFileSync(dir + '/parity.json', JSON.stringify(result) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
    }
  } catch {
    console.error('F16 parity evidence invalid');
    process.exitCode = 1;
  }
}
