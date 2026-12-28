#!/usr/bin/env node
import { createHmac } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FUZZY_COUNT, G_COUNT, NESTED_COUNT, PARITY_COUNT, inputs, request } from './h-legs.mjs';
import { legacyEvidence as cacheEvidence, legacyReady as cacheReady, legacySnapshot as cacheSnapshot, searchResult, timedSearchUrl } from './timed-search.mjs';

const DEFAULT_SIZE = 10;
const SCORE_EPS = 1e-9;
const CLASSES = ['equal', 'total_diff', 'order_tie', 'order_score', 'score_diff', 'set_diff', 'incomplete'];
const FAMILIES = ['g', 'nested-msm', 'fuzzy'];

export function familyForIndex(index) {
  if (index < G_COUNT) return 'g';
  if (index < G_COUNT + NESTED_COUNT) return 'nested-msm';
  if (index < G_COUNT + NESTED_COUNT + FUZZY_COUNT) return 'fuzzy';
  throw new RangeError(`Parity index out of range: ${index}`);
}

export function queryPagination(body) {
  const parsed = typeof body === 'string' ? JSON.parse(body) : body;
  const from = Number.isSafeInteger(parsed?.from) && parsed.from >= 0 ? parsed.from : 0;
  const size = Number.isSafeInteger(parsed?.size) && parsed.size >= 0 ? parsed.size : DEFAULT_SIZE;
  return { from, size };
}

function shardCounts(shards) {
  if (!shards || typeof shards !== 'object') return null;
  const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  return {
    total: count(shards.total),
    successful: count(shards.successful),
    skipped: count(shards.skipped),
    failed: count(shards.failed),
  };
}

function hmacId(key, id) {
  return createHmac('sha256', key).update(String(id)).digest('hex');
}

export function extractHits(response, key = null) {
  const hits = searchResult(response);
  if (!hits) return null;
  return {
    total: { value: hits.total.value, relation: hits.total.relation },
    shards: shardCounts(response._shards),
    hits: hits.hits.map((hit) => ({
      id: key ? hmacId(key, hit._id) : hit._id,
      score: typeof hit._score === 'number' && Number.isFinite(hit._score) ? hit._score : null,
    })),
  };
}

function scoreGroups(hits) {
  const groups = [];
  for (const hit of hits) {
    const score = hit.score ?? null;
    const prev = groups[groups.length - 1];
    if (prev && prev.score === score) {
      prev.ids.add(hit.id);
      prev.size += 1;
    } else {
      groups.push({ score, ids: new Set([hit.id]), size: 1 });
    }
  }
  return groups;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

/**
 * Surch tie-equivalence rule: split each page into contiguous groups of equal
 * returned _score; require same group order (scores) and same ID set per group;
 * tolerating the last group cut by `size` (same size and score on both sides)
 * and, when allowFromCut is true and from > 0, the first group cut by `from`.
 */
function checkTieEquivalence(esRec, suRec, { from = 0, size = DEFAULT_SIZE, allowFromCut = true } = {}) {
  if (!esRec || !suRec) return false;
  if (esRec.hits.length !== suRec.hits.length) return false;
  const pageSize = esRec.hits.length;
  if (pageSize === 0) return true;

  const gEs = scoreGroups(esRec.hits);
  const gSu = scoreGroups(suRec.hits);
  if (gEs.length !== gSu.length) return false;

  const esCut = pageSize > 0 && pageSize === size &&
    (esRec.total.relation === 'gte' || esRec.total.value > from + pageSize);
  const suCut = pageSize > 0 && pageSize === size &&
    (suRec.total.relation === 'gte' || suRec.total.value > from + pageSize);
  const cutBySize = esCut && suCut;
  const cutByFrom = allowFromCut && Number.isSafeInteger(from) && from > 0;

  for (let i = 0; i < gEs.length; i += 1) {
    if (gEs[i].score !== gSu[i].score) return false;
    if (gEs[i].size !== gSu[i].size) return false;
    if (!sameSet(gEs[i].ids, gSu[i].ids)) {
      const tolerated = (i === 0 && cutByFrom) || (i === gEs.length - 1 && cutBySize);
      if (!tolerated) return false;
    }
  }
  return true;
}

export function isTieEquivalentV1(esRec, suRec, opts = {}) {
  return checkTieEquivalence(esRec, suRec, { ...opts, allowFromCut: false });
}

export function isTieEquivalent(esRec, suRec, opts = {}) {
  return checkTieEquivalence(esRec, suRec, { ...opts, allowFromCut: true });
}

function maxScoreRelDiff(esHits, suHits) {
  if (esHits.length === 0 && suHits.length === 0) return 0;
  const suScores = new Map(suHits.map((hit) => [hit.id, hit.score ?? null]));
  let common = 0;
  let maxDiff = 0;
  for (const hit of esHits) {
    if (!suScores.has(hit.id)) continue;
    common += 1;
    const esScore = hit.score ?? null;
    const suScore = suScores.get(hit.id);
    if (esScore === null && suScore === null) continue;
    const a = esScore ?? 0;
    const b = suScore ?? 0;
    const rel = Math.abs(a - b) / Math.max(Math.abs(a), SCORE_EPS);
    if (rel > maxDiff) maxDiff = rel;
  }
  return common > 0 ? maxDiff : null;
}

export function comparePosition(esRec, suRec, meta) {
  const { index, family, from = 0, size = DEFAULT_SIZE } = meta;
  if (!esRec || !suRec) {
    return {
      index,
      family,
      class: 'incomplete',
      tie_equivalent: null,
      tie_equivalent_v1: null,
      score_max_rel_diff: null,
      page_size_es: esRec ? esRec.hits.length : null,
      page_size_surch: suRec ? suRec.hits.length : null,
      total_es: esRec ? esRec.total.value : null,
      total_surch: suRec ? suRec.total.value : null,
      relation_es: esRec ? esRec.total.relation : null,
      relation_surch: suRec ? suRec.total.relation : null,
      shards_es: esRec?.shards ?? null,
      shards_surch: suRec?.shards ?? null,
    };
  }

  const pageSizeEs = esRec.hits.length;
  const pageSizeSu = suRec.hits.length;
  const totalEs = esRec.total.value;
  const totalSu = suRec.total.value;
  const relationEs = esRec.total.relation;
  const relationSu = suRec.total.relation;
  const tieEquivalent = isTieEquivalent(esRec, suRec, { from, size });
  const tieEquivalentV1 = isTieEquivalentV1(esRec, suRec, { from, size });
  const scoreMaxRelDiff = maxScoreRelDiff(esRec.hits, suRec.hits);

  let cls;
  if (totalEs !== totalSu || relationEs !== relationSu) {
    cls = 'total_diff';
  } else if (pageSizeEs === pageSizeSu && esRec.hits.every((hit, i) => hit.id === suRec.hits[i].id)) {
    const allScoresEqual = esRec.hits.every((hit, i) => (hit.score ?? null) === (suRec.hits[i].score ?? null));
    cls = allScoresEqual ? 'equal' : 'score_diff';
  } else if (pageSizeEs === pageSizeSu && sameSet(new Set(esRec.hits.map((h) => h.id)), new Set(suRec.hits.map((h) => h.id)))) {
    const suScoreById = new Map(suRec.hits.map((h) => [h.id, h.score ?? null]));
    const allScoresEqual = esRec.hits.every((hit, i) =>
      (hit.score ?? null) === (suRec.hits[i].score ?? null) &&
      (hit.score ?? null) === suScoreById.get(hit.id),
    );
    cls = allScoresEqual ? 'order_tie' : 'order_score';
  } else {
    cls = 'set_diff';
  }

  let boundary = null;
  if (cls !== 'equal') {
    const gEs = scoreGroups(esRec.hits);
    const gSu = scoreGroups(suRec.hits);
    boundary = {
      from,
      size,
      es: {
        first_score: esRec.hits[0]?.score ?? null,
        last_score: esRec.hits[esRec.hits.length - 1]?.score ?? null,
        group_sizes: gEs.map((g) => g.size),
      },
      surch: {
        first_score: suRec.hits[0]?.score ?? null,
        last_score: suRec.hits[suRec.hits.length - 1]?.score ?? null,
        group_sizes: gSu.map((g) => g.size),
      },
    };
  }

  return {
    index,
    family,
    class: cls,
    tie_equivalent: tieEquivalent,
    tie_equivalent_v1: tieEquivalentV1,
    score_max_rel_diff: scoreMaxRelDiff,
    page_size_es: pageSizeEs,
    page_size_surch: pageSizeSu,
    total_es: totalEs,
    total_surch: totalSu,
    relation_es: relationEs,
    relation_surch: relationSu,
    shards_es: esRec.shards ?? null,
    shards_surch: suRec.shards ?? null,
    ...(boundary ? { boundary } : {}),
  };
}

export function summarizeComparisons({ esRecords, surchRecords, metas, esMeta = null, surchMeta = null, manifest = null, schema = 'campaign-v1/i-parity' }) {
  const results = metas.map((meta, i) => comparePosition(esRecords[i] ?? null, surchRecords[i] ?? null, meta));
  const counts = Object.fromEntries(CLASSES.map((c) => [c, 0]));
  const byFamily = Object.fromEntries(FAMILIES.map((f) => [f, {
    expected: 0, compared: 0,
    ...Object.fromEntries(CLASSES.map((c) => [c, 0])),
    tie_equivalent_page_count: 0,
    tie_equivalent_parity: 0,
    tie_equivalent_v1_page_count: 0,
    tie_equivalent_v1_parity: 0,
  }]));

  const divergingIndices = [];
  const totalDiffIndices = [];
  const orderTieIndices = [];
  const orderScoreIndices = [];
  const scoreDiffIndices = [];
  const setDiffIndices = [];
  const orderScoreNonzeroIndices = [];
  const scoreDiffNonzeroIndices = [];
  const setDiffNonzeroIndices = [];
  const orderScoreOrSetDiffNonzeroIndices = [];
  const incompleteIndices = [];
  let tieEquivalentPageCount = 0;
  let tieEquivalentParity = 0;
  let tieEquivalentV1PageCount = 0;
  let tieEquivalentV1Parity = 0;

  for (const row of results) {
    counts[row.class] += 1;
    const fam = byFamily[row.family];
    if (fam) {
      fam.expected += 1;
      fam[row.class] += 1;
      if (row.class !== 'incomplete') fam.compared += 1;
    }
    if (row.class === 'incomplete') {
      incompleteIndices.push(row.index);
      continue;
    }
    if (row.tie_equivalent === true) {
      tieEquivalentPageCount += 1;
      if (fam) fam.tie_equivalent_page_count += 1;
      if (row.class !== 'total_diff') {
        tieEquivalentParity += 1;
        if (fam) fam.tie_equivalent_parity += 1;
      }
    }
    if (row.tie_equivalent_v1 === true) {
      tieEquivalentV1PageCount += 1;
      if (fam) fam.tie_equivalent_v1_page_count += 1;
      if (row.class !== 'total_diff') {
        tieEquivalentV1Parity += 1;
        if (fam) fam.tie_equivalent_v1_parity += 1;
      }
    }
    if (row.class !== 'equal') divergingIndices.push(row.index);
    if (row.class === 'total_diff') totalDiffIndices.push(row.index);
    else if (row.class === 'order_tie') orderTieIndices.push(row.index);
    else if (row.class === 'order_score') {
      orderScoreIndices.push(row.index);
      if (row.score_max_rel_diff !== null && row.score_max_rel_diff > 0) {
        orderScoreNonzeroIndices.push(row.index);
        orderScoreOrSetDiffNonzeroIndices.push(row.index);
      }
    } else if (row.class === 'score_diff') {
      scoreDiffIndices.push(row.index);
      if (row.score_max_rel_diff !== null && row.score_max_rel_diff > 0) scoreDiffNonzeroIndices.push(row.index);
    } else if (row.class === 'set_diff') {
      setDiffIndices.push(row.index);
      if (row.score_max_rel_diff !== null && row.score_max_rel_diff > 0) {
        setDiffNonzeroIndices.push(row.index);
        orderScoreOrSetDiffNonzeroIndices.push(row.index);
      }
    }
  }

  return {
    schema,
    reference: 'es',
    expected: results.length,
    compared: results.length - counts.incomplete,
    counts,
    by_family: byFamily,
    tie_equivalent_page_count: tieEquivalentPageCount,
    tie_equivalent_parity: tieEquivalentParity,
    tie_equivalent_v1_page_count: tieEquivalentV1PageCount,
    tie_equivalent_v1_parity: tieEquivalentV1Parity,
    diverging_indices: divergingIndices,
    total_diff_indices: totalDiffIndices,
    order_tie_indices: orderTieIndices,
    order_score_indices: orderScoreIndices,
    score_diff_indices: scoreDiffIndices,
    set_diff_indices: setDiffIndices,
    order_score_nonzero_score_indices: orderScoreNonzeroIndices,
    score_diff_nonzero_score_indices: scoreDiffNonzeroIndices,
    set_diff_nonzero_score_indices: setDiffNonzeroIndices,
    order_score_or_set_diff_nonzero_score_indices: orderScoreOrSetDiffNonzeroIndices,
    incomplete_indices: incompleteIndices,
    engines: {
      es: {
        version: esMeta?.version ?? null,
        image: manifest?.es?.image ?? null,
        digest: manifest?.es?.digest ?? null,
        number_of_shards: esMeta?.number_of_shards ?? null,
        doc_count: esMeta?.doc_count ?? null,
      },
      surch: {
        version: surchMeta?.version ?? null,
        compat_version: surchMeta?.compat_version ?? null,
        image: manifest?.surch?.image ?? null,
        digest: manifest?.surch?.pinnedDigest ?? manifest?.surch?.digest ?? null,
        revision: manifest?.surch?.revisionLabel ?? null,
        doc_count: surchMeta?.doc_count ?? null,
      },
    },
    cache: {
      es: esMeta?.cache ?? null,
      surch: surchMeta?.cache ?? null,
    },
    results,
  };
}

async function fetchJson(url, timeoutMs = 5000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function readEngineMeta(url, index, engine) {
  const origin = url.replace(/\/$/, '');
  const root = await fetchJson(`${origin}/`);
  const rawVersion = typeof root?.version?.number === 'string'
    ? root.version.number
    : (typeof root?.version === 'string' ? root.version : null);
  const surchVersion = typeof root?.surch_version === 'string' ? root.surch_version : null;
  const version = surchVersion ?? rawVersion;
  const compatVersion = surchVersion ? rawVersion : null;
  const countResp = await fetchJson(`${origin}/${encodeURIComponent(index)}/_count`);
  const docCount = Number.isSafeInteger(countResp?.count) && countResp.count >= 0 ? countResp.count : null;
  let numberOfShards = null;
  if (engine === 'es') {
    const settingsResp = await fetchJson(`${origin}/${encodeURIComponent(index)}/_settings?flat_settings=true&include_defaults=true`);
    const entry = settingsResp?.[index];
    const rawShards = entry?.settings?.['index.number_of_shards'] ?? entry?.defaults?.['index.number_of_shards'];
    const parsed = typeof rawShards === 'string' ? Number(rawShards) : rawShards;
    if (Number.isSafeInteger(parsed) && parsed > 0) numberOfShards = parsed;
  }
  return {
    version,
    ...(compatVersion ? { compat_version: compatVersion } : {}),
    doc_count: docCount,
    ...(engine === 'es' ? { number_of_shards: numberOfShards } : {}),
  };
}

async function measure([gFile, extraFile, out, privateDir, engine, url, index, budgetMs, timeoutMs, prefix = 'i']) {
  const deadline = performance.now() + Number(budgetMs);
  const timeout = Number(timeoutMs);
  const { all } = await inputs(gFile, extraFile);
  const key = readFileSync(join(privateDir, 'parity.key'));
  const endpoint = timedSearchUrl(url, index);

  const meta = await readEngineMeta(url, index, engine);
  const beforeCache = await cacheSnapshot(url, index, engine);
  const records = Array(all.length).fill(null);
  let unsafeToContinue = false;
  let completed = 0;
  let status = 'complete';

  if (!cacheReady(engine, beforeCache)) {
    const cache = cacheEvidence(engine, beforeCache, null);
    writeFileSync(join(out, `${prefix}-p1-${engine}.json`), `${JSON.stringify({
      schema: `campaign-v1/${prefix}-engine`, engine, envelope: 'P1', status: 'cache_policy_invalid',
      ...meta, cache, completed: 0, expected: all.length, unsafe_to_continue: false,
    }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  for (let i = 0; i < all.length; i += 1) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) {
      status = 'partial';
      break;
    }
    const { response, error } = await request(endpoint, all[i].body, Math.min(remaining, timeout));
    if (error === 'timeout' || error === 'transport') {
      unsafeToContinue = true;
      status = 'partial';
      break;
    }
    const extracted = extractHits(response, key);
    if (extracted) {
      records[i] = extracted;
      completed += 1;
    } else {
      status = 'partial';
    }
  }

  const afterCache = await cacheSnapshot(url, index, engine, { settings: false });
  const cache = cacheEvidence(engine, beforeCache, afterCache);
  if (!cache.valid) status = 'cache_policy_invalid';

  if (cache.valid) {
    writeFileSync(join(privateDir, `parity-${engine}.json`), JSON.stringify(records), { mode: 0o600 });
  }
  writeFileSync(join(out, `${prefix}-p1-${engine}.json`), `${JSON.stringify({
    schema: `campaign-v1/${prefix}-engine`,
    engine,
    envelope: 'P1',
    status,
    ...meta,
    cache,
    completed,
    expected: all.length,
    unsafe_to_continue: unsafeToContinue,
  }, null, 2)}\n`);
  if (status !== 'complete') process.exitCode = 1;
}

function readJsonOptional(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

async function summarize([gFile, extraFile, privateDir, outDir, outputJson, manifestFile, prefix = 'i']) {
  const { all } = await inputs(gFile, extraFile);
  if (all.length !== PARITY_COUNT) throw new Error(`Expected ${PARITY_COUNT} parity queries, got ${all.length}`);
  const metas = all.map(({ body }, index) => ({
    index,
    family: familyForIndex(index),
    ...queryPagination(body),
  }));
  const esRecords = readJsonOptional(join(privateDir, 'parity-es.json')) ?? [];
  const surchRecords = readJsonOptional(join(privateDir, 'parity-surch.json')) ?? [];
  const esMeta = readJsonOptional(join(outDir, `${prefix}-p1-es.json`));
  const surchMeta = readJsonOptional(join(outDir, `${prefix}-p1-surch.json`));
  const manifest = manifestFile ? readJsonOptional(manifestFile) : null;
  const schema = prefix === 'i' ? 'campaign-v1/i-parity' : `campaign-v1/${prefix.replace(/-parity$/, '')}-parity`;

  const report = summarizeComparisons({ esRecords, surchRecords, metas, esMeta, surchMeta, manifest, schema });
  writeFileSync(outputJson, `${JSON.stringify(report, null, 2)}\n`);

  const cachesOk = esMeta?.cache?.valid === true && surchMeta?.cache?.valid === true;
  if (report.incomplete_indices.length > 0 || (esMeta && surchMeta && !cachesOk)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, ...args] = process.argv.slice(2);
  try {
    if (verb === 'measure') await measure(args);
    else if (verb === 'summary') await summarize(args);
    else throw new Error(`Unknown verb: ${verb}`);
  } catch {
    console.error('[i-parity] input, measurement or summary failed');
    process.exitCode = 1;
  }
}
