// Private driver only. All work here starts after the ordinary serving legs.
// Retain the original envelope boundaries and pair order even for a subset.
import { check, digest } from './reframe.mjs';
import { classify, encode, offlineMatch, summarize } from './csv-shapes.mjs';
import { measurePhase, checkSearchLimit } from './phase-client.mjs';
import { csvBatchMs, scaleCsvBatchMs } from './probe-deadlines.mjs';
import { httpErrorType } from './phase-diagnosis.mjs';

export const csvPhases = ['csvAll', 'csvZero', 'csvOther', 'csvOne'];

export function partition(batch) {
  const zero = [],
    other = [],
    one = [],
    indices = [];
  for (let i = 0; i < batch.length; i += 2) {
    const head = batch[i],
      body = batch[i + 1];
    const original = classify(body);
    if (original.zero) {
      check(original.groups === 1);
      const variant = structuredClone(body);
      check(classify(variant, true).groups === 1);
      zero.push(head, body);
      one.push(head, variant);
      indices.push(i / 2);
    } else other.push(head, body);
  }
  return {
    csvAll: batch,
    csvZero: zero,
    csvOther: other,
    csvOne: one,
    indices,
  };
}

// No arbitrary Prometheus labels cross the boundary. Missing series are unknown.
export function pathCounters(text) {
  const counts = {
    paths: null,
    general: null,
    topkExactBool: null,
    fullScanFallback: null,
  };
  const add = (k, v) => (counts[k] = (counts[k] ?? 0) + v);
  for (const line of text.split('\n')) {
    const r =
      /^surch_(search_path_total|dbg_full_scan_fallback_total)(?:\{([^}]*)\})?\s+([0-9.eE+-]+)(?:\s+\d+)?$/.exec(
        line,
      );
    if (!r || !Number.isSafeInteger(+r[3])) continue;
    const v = +r[3];
    if (r[1] === 'search_path_total') {
      add('paths', v);
      if (/\bpath="general"/.test(r[2])) add('general', v);
      if (/\bpath="topk_exact_bool"/.test(r[2])) add('topkExactBool', v);
    } else add('fullScanFallback', v);
  }
  return counts;
}

export async function metrics(engine, side) {
  if (side === 'surch') {
    try {
      const r = await fetch(engine + '/_prometheus_metrics', {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (r.ok) return pathCounters(await r.text());
    } catch {
      /* Optional counters never replace a measured CPU delta. */
    }
  }
  return pathCounters('');
}
export function pathDelta(a, b) {
  return Object.fromEntries(
    Object.keys(a).map((k) => [
      k,
      a[k] === null || b[k] === null || b[k] < a[k] ? null : b[k] - a[k],
    ]),
  );
}

export function csvReplyFingerprint(total, hits, scale = false) {
  const raw = digest([total, hits.map((h) => [h._id, h._score, h.sort])]);
  if (!scale) return raw;
  // Occurrence order makes repeated IDs comparable without dropping them.
  const occurrences = new Map();
  const rows = hits.map((hit) => {
    const id = digest(hit._id);
    const occurrence = (occurrences.get(id) ?? 0) + 1;
    occurrences.set(id, occurrence);
    return [id + ':' + occurrence,
      digest([Object.hasOwn(hit, '_score'), hit._score]),
      digest([Object.hasOwn(hit, 'sort'), hit.sort]), hit._score];
  });
  return {
    raw, rows,
    total: digest([typeof total, total?.value ?? total]),
    relation: digest([Object.hasOwn(total ?? {}, 'relation'), total?.relation]),
    representation: digest([total && typeof total === 'object' ? Object.entries(total)
      .map(([key, value]) => ['value', 'relation'].includes(key) ? [key] : [key, value]) : total == null]),
  };
}

const replyFields = ['total', 'relation', 'members', 'order', 'scores', 'sort', 'representation'];

export function csvReplyDifferences(a, b) {
  const left = new Map(a.rows.map(([id, ...values]) => [id, values]));
  const right = new Map(b.rows.map(([id, ...values]) => [id, values]));
  const leftShared = [...left.keys()].filter((id) => right.has(id));
  const rightShared = [...right.keys()].filter((id) => left.has(id));
  const differences = {
    total: a.total !== b.total,
    relation: a.relation !== b.relation,
    members: leftShared.length !== left.size || rightShared.length !== right.size,
    order: leftShared.some((id, i) => id !== rightShared[i]),
    scores: leftShared.some((id) => left.get(id)[0] !== right.get(id)[0]),
    sort: leftShared.some((id) => left.get(id)[1] !== right.get(id)[1]),
    representation: a.representation !== b.representation,
  };
  if (a.raw !== b.raw && !Object.values(differences).some(Boolean)) differences.representation = true;
  return differences;
}

const changedReply = (a, b) => Object.values(csvReplyDifferences(a, b)).some(Boolean);

export function csvEngineScoreDeltas(a, b) {
  const right = new Map(b.rows.map(([id, hash, , score]) => [id, { hash, score }]));
  return a.rows.flatMap(([id, hash, , score]) => {
    const peer = right.get(id);
    if (!peer || peer.hash === hash) return [];
    return [Number.isFinite(score) && Number.isFinite(peer.score) ? peer.score - score : null];
  });
}

function results(bytes, count, scale) {
  const { responses } = JSON.parse(bytes);
  check(responses.length === count);
  return responses.map((r) => {
    if (scale && r.status === 429) throw Error('HTTP 429 engine ' + httpErrorType(JSON.stringify(r), 'engine'));
    if (r.timed_out === true) throw new DOMException('probe deadline', 'TimeoutError');
    if (scale && r.error) checkSearchLimit(JSON.stringify(r.error));
    check(
      !r.error &&
        !r.timed_out &&
        (r.status ?? 200) === 200 &&
        r._shards?.successful > 0 &&
        !r._shards.failed,
    );
    const { total, hits } = r.hits;
    check(
      Array.isArray(hits) &&
        hits.every((h) => h._index === 'deces-rehearsal' && h._id != null),
    );
    return csvReplyFingerprint(total, hits, scale);
  });
}

export async function probe(engine, side, wire, phase, all = null, scale = false) {
  check(wire.length === 44 || (scale && wire.length === 22));
  const batches = wire.slice(0, 22);
  const shape = summarize(batches);
  const batchHash = digest(batches);
  const sameMixed = wire.length === 44 && batchHash === digest(wire.slice(22));
  if (!scale) check(sameMixed);
  const report = {
    shape,
    offlineMatch: Number(offlineMatch(batches)),
    sameMixed: Number(sameMixed),
    legs: {},
  };
  const parts = batches.map(partition);
  const hashes = [];
  const fingerprints = { [phase]: hashes };
  const requests = parts.map((p) => encode(p[phase]));
  check(requests.every((x) => x.length > 1));
  const before = await metrics(engine, side);
  // No CSV parsing, Redis, backend scoring, proxy or result comparison in
  // this client clock. Always consume the entire response before advancing.
  const replies = await measurePhase(phase, async () => {
    const out = [];
    for (const body of requests) {
      const r = await fetch(engine + '/_msearch', {
        method: 'POST',
        body,
        redirect: 'error',
        headers: {
          'content-type': 'application/x-ndjson',
          'accept-encoding': 'identity',
        },
        signal: AbortSignal.timeout(scale ? scaleCsvBatchMs : csvBatchMs),
      });
      if (scale && !r.ok) {
        if (r.status === 429) throw Error('HTTP 429 engine ' + httpErrorType(await r.text().catch(() => ''), 'engine'));
        checkSearchLimit(await r.text());
      }
      check(r.ok, 'HTTP ' + r.status);
      out.push(Buffer.from(await r.arrayBuffer()));
    }
    return out;
  });
  const paths = pathDelta(before, await metrics(engine, side));
  let changed = phase === 'csvAll' || all ? 0 : null;
  for (const [i, bytes] of replies.entries()) {
    const p = parts[i];
    const selected = results(bytes, p[phase].length / 2, scale);
    if (phase !== 'csvAll' && all) {
      check(all.batchHash === batchHash);
      const expected = all.fingerprints.csvAll
        .slice(i * 50, i * 50 + 50)
        .filter((_, j) => p.indices.includes(j) === (phase !== 'csvOther'));
      check(expected.length === selected.length);
      changed += expected.filter((h, k) => scale ? changedReply(h, selected[k]) : h !== selected[k]).length;
    }
    hashes.push(...selected);
  }
  report.legs[phase] = {
    items: hashes.length,
    batches: replies.length,
    changed,
    paths,
  };
  // The caller keeps only this comparison material in private driver tmpfs.
  return { report, comparison: { batchHash, fingerprints } };
}

export function compareProbe(a, b, fields, scoreRows) {
  check(a.batchHash === b.batchHash);
  return Object.fromEntries(
    csvPhases.filter((p) => a.fingerprints[p] && b.fingerprints[p]).map((p) => {
      const left = a.fingerprints[p],
        right = b.fingerprints[p];
      check(left.length === right.length);
      if (fields) {
        const counts = Object.fromEntries(replyFields.map((field) => [field, 0]));
        let changed = 0;
        for (const [i, reply] of left.entries()) {
          const differences = csvReplyDifferences(reply, right[i]);
          if (Object.values(differences).some(Boolean)) changed++;
          for (const field of replyFields) counts[field] += Number(differences[field]);
          if (scoreRows && p === 'csvAll' && differences.scores)
            scoreRows.push({ ordinal: i + 1, deltas: csvEngineScoreDeltas(reply, right[i]) });
        }
        fields[p] = counts;
        return [p, changed];
      }
      return [p, left.filter((v, i) => v !== right[i]).length];
    }),
  );
}
