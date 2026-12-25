// Private sample driver only. The first engine's hashed maps stay on the
// driver's tmpfs. Only the final comparison of counts may leave the driver.
import { check, digest } from './reframe.mjs';

const field = 'COMMUNE_NAISSANCE';
const restored = '/deces-rehearsal';
const size = 10000;

// Use the existing sample scroll. Bind identity to the unmodified field,
// including order, repetitions, explicit null and absence. The model needs
// the source of just one engine, conditional on this cross-check.
export async function scan(request, expected, keepValues = false) {
  const source = new Map();
  const records = [];
  let cursor;
  try {
    for (let page = 0; page <= Math.ceil(expected / 1000); page++) {
      const res = cursor
        ? await request('/_search/scroll', { scroll: '60s', scroll_id: cursor })
        : await request('/deces/_search?scroll=60s&request_cache=false', {
            size: 1000,
            sort: ['UID'],
            query: { match_all: {} },
            _source: ['UID', field],
          });
      check(!res._shards?.failed && !res.timed_out);
      if (res._scroll_id) cursor = res._scroll_id;
      if (!res.hits.hits.length) break;
      for (const { _source: x } of res.hits.hits) {
        check(typeof x.UID === 'string' && x.UID.length);
        const uid = digest(x.UID);
        check(!source.has(uid));
        source.set(uid, digest([Object.hasOwn(x, field), x[field]]));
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
  check(source.size === expected);
  return { source, records };
}

// Ask the actual restored keyword normalizer once per distinct scalar. No
// JS approximation of Lucene folding, whitespace trimming or 256-char cutoff.
// The batches never cross the private network. The reduction below uses no
// buckets, doc values, rankings or engine counts.
export async function normalize(request, records) {
  const mapping = await request(restored + '/_mapping');
  const raw = mapping[restored.slice(1)].mappings.properties[field].fields.raw;
  check(
    raw.type === 'keyword' &&
      raw.normalizer === 'norm' &&
      raw.ignore_above === undefined &&
      raw.null_value === undefined,
  );
  const labels = [...new Set(records.flat())];
  const normalized = new Map();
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

export function buckets(response, expected) {
  check(!response.timed_out && !response._shards?.failed);
  const agg = response.aggregations.termsTest;
  check(
    agg.buckets.length > 0 &&
      agg.buckets.length < size &&
      (agg.sum_other_doc_count ?? 0) === 0 &&
      (agg.doc_count_error_upper_bound ?? 0) === 0,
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

export async function observe(request, side, expected) {
  check(['es', 'surch'].includes(side) && expected === 27005);
  const { source, records } = await scan(request, expected, side === 'es');
  const models =
    side === 'es'
      ? histograms(records, await normalize(request, records))
      : undefined;
  const actual = buckets(
    await request('/deces/_search?request_cache=false', {
      size: 0,
      aggs: { termsTest: { terms: { field: field + '.raw', size } } },
    }),
    expected,
  );
  return { side, source: [...source], actual, models };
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
  const eSource = new Map(es.source),
    sSource = new Map(surch.source);
  check(eSource.size === sSource.size && eSource.size > 0);
  let sourceUidMissing = 0,
    sourceCityChanged = 0;
  for (const [uid, value] of eSource) {
    if (!sSource.has(uid)) sourceUidMissing++;
    else if (sSource.get(uid) !== value) sourceCityChanged++;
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
    !sourceUidMissing && !sourceCityChanged && !comparisons.allVsEs.mismatches;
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
    records: eSource.size,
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
    supportsLast: Number(supportsLast),
    refutesLast: Number(refutesLast),
  };
}
