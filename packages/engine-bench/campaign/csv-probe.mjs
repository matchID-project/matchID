// Private driver only. All work here starts after the ordinary serving legs.
// Retain the original envelope boundaries and pair order even for a subset.
import { check, digest } from './reframe.mjs';
import { classify, encode, offlineMatch, summarize } from './csv-shapes.mjs';
import { measurePhase, checkSearchLimit } from './phase-client.mjs';
import { csvBatchMs, scaleCsvBatchMs } from './probe-deadlines.mjs';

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

function results(bytes, count, scale) {
  const { responses } = JSON.parse(bytes);
  check(responses.length === count);
  return responses.map((r) => {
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
    return digest([total, hits.map((h) => [h._id, h._score, h.sort])]);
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
      if (scale && !r.ok) checkSearchLimit(await r.text());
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
      changed += expected.filter((h, k) => h !== selected[k]).length;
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

export function compareProbe(a, b) {
  check(a.batchHash === b.batchHash);
  return Object.fromEntries(
    csvPhases.filter((p) => a.fingerprints[p] && b.fingerprints[p]).map((p) => {
      const left = a.fingerprints[p],
        right = b.fingerprints[p];
      check(left.length === right.length);
      return [p, left.filter((v, i) => v !== right[i]).length];
    }),
  );
}
