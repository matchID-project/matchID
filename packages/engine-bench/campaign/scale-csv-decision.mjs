// Replay the pinned backend scorer in the private driver after the timed leg.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { csvReplyDifferences, csvReplyFingerprint } from './csv-probe.mjs';
import { csvCandidateNumber } from './link-client.mjs';
import { check, digest } from './reframe.mjs';

const scoreSource = '874a713c411cd7451fea1081d899d1fddc7333f4daa78cd4e8dd96b0525ae5fd';
const scoreFields = ['lastName', 'firstName', 'birthDate', 'deathDate', 'birthDepartment', 'birthCity', 'sex'];
const thresholdFilter = '.filter((result) => result.score >= pruneScore)';

export function backendScorer(path = '/ram/root/app/dist/score.js') {
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === scoreSource);
  const source = bytes.toString('utf8').split(thresholdFilter);
  check(source.length === 3);
  const trace = (stage) => '.filter((result) => { trace("' + stage + '", result, pruneScore); ' +
    'return result.score >= pruneScore; })';
  const instrumented = source[0] + trace('beforePenalty') + source[1] + trace('afterPenalty') + source[2];
  const require = createRequire(path);
  // These modules attach metadata or log errors. They supply no scoring inputs.
  for (const [name, exports] of [
    ['./logger', { write() {} }], ['./wikidata', { wikidata: {} }], ['./updatedIds', { updatedFields: {} }],
  ]) {
    const id = require.resolve(name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  const exports = {};
  let record;
  compileFunction(instrumented, ['require', 'exports', 'trace'], { filename: path })(
    require, exports, (...args) => record(...args),
  );
  const { buildResultSingle } = require('./models/result');
  return (input, hits, traceScore) => {
    record = traceScore;
    try {
      return exports.scoreResults(input, hits.map(buildResultSingle), { candidateNumber: csvCandidateNumber })
        .slice(0, csvCandidateNumber);
    } finally {
      record = undefined;
    }
  };
}

export function inspectCsvRows(batches, output, score) {
  const batchHash = digest(batches.map(({ request }) => request));
  const repliesByRow = batches.flatMap(({ replies }) => {
    check(replies.length === 50);
    return replies;
  });
  check(repliesByRow.length === 1100 && output.rows.length === repliesByRow.length);
  check(scoreFields.every((field) => output.mapping[field] === field));
  const rows = output.rows.map((items, i) => {
    const source = output.inputs[i];
    check(Number(source.ordinal) === i + 1);
    const input = Object.fromEntries(scoreFields.map((field) => [field, source[field]]));
    const { hits, total } = repliesByRow[i];
    const candidates = new Map(hits.map((hit) => {
      check(hit._source?.UID === hit._id && Number.isFinite(hit._score));
      return [hit._id, { engineScore: hit._score }];
    }));
    check(candidates.size === hits.length);
    const selected = items.filter(Boolean);
    let threshold, best;
    const rescored = score(input, hits, (stage, result, limit) => {
      check(Number.isFinite(result.score) && Number.isFinite(limit) && candidates.has(result.id));
      threshold = limit;
      candidates.get(result.id)[stage] = result.score;
    }).map(({ id, score }) => [id, score]);
    for (const candidate of candidates.values()) {
      const value = candidate.afterPenalty ?? candidate.beforePenalty;
      if (value !== undefined) best = best === undefined ? value : Math.max(best, value);
      candidate.eligible = candidate.afterPenalty !== undefined && candidate.afterPenalty >= threshold;
    }
    return {
      selected: selected.map(([id, value]) => [digest(id), value]),
      candidates: [...candidates].map(([id, candidate]) => [digest(id), candidate]),
      searchReply: csvReplyFingerprint(total, hits, true),
      reproduced: digest(rescored) === digest(selected),
      gap: best === undefined ? null : Math.round(100 * (best - threshold)),
    };
  });
  return { batchHash, rows };
}

function sameMembers(a, b) {
  return a.size === b.size && [...a.keys()].every((id) => b.has(id));
}

function selectionDecision(es, surch, left, right, selectedEs, selectedSurch, orderChanged) {
  if (selectedEs.size === 0 || selectedSurch.size === 0) {
    const rejected = selectedEs.size === 0 ? left : right;
    if (!rejected.size) return ['no candidates'];
    return [[...rejected.values()].some((candidate) => candidate.beforePenalty !== undefined)
      ? 'backend threshold' : 'engine score gate'];
  }

  const decisions = new Set();
  for (const [accepted, peer] of [[selectedEs, right], [selectedSurch, left]]) {
    for (const id of accepted.keys()) {
      const candidate = peer.get(id);
      if (!candidate) decisions.add('candidate membership');
      else if (!candidate.eligible)
        decisions.add(candidate.beforePenalty === undefined ? 'engine score gate' : 'backend threshold');
    }
  }
  if (orderChanged) {
    // Compare ranks only where both candidates passed both backends' filters.
    // Stable sorting preserves engine order when the backend scores tie.
    const ids = [...new Set([...selectedEs.keys(), ...selectedSurch.keys()])];
    const rank = (row, selected) => {
      const ordered = [...selected.keys()];
      const rest = row.candidates.filter(([id, c]) => c.eligible && !selected.has(id))
        .sort(([, a], [, b]) => b.beforePenalty - a.beforePenalty);
      return new Map([...ordered, ...rest.map(([id]) => id)].map((id, i) => [id, i]));
    };
    const lRank = rank(es, selectedEs), rRank = rank(surch, selectedSurch);
    for (const [i, a] of ids.entries()) {
      for (const b of ids.slice(i + 1)) {
        if (![a, b].every((id) => lRank.has(id) && rRank.has(id))) continue;
        if ((lRank.get(a) < lRank.get(b)) === (rRank.get(a) < rRank.get(b))) continue;
        decisions.add(left.get(a).beforePenalty === left.get(b).beforePenalty ||
          right.get(a).beforePenalty === right.get(b).beforePenalty ? 'backend score tie' : 'backend score order');
      }
    }
  }
  if (!decisions.size) decisions.add('backend score');
  return [...decisions];
}

export function compareCsvDecisions(es, surch) {
  check(es.rows.length === surch.rows.length);
  const rows = [];
  let unreproduced = 0;
  for (const [i, a] of es.rows.entries()) {
    const b = surch.rows[i];
    if (!a.reproduced || !b.reproduced) unreproduced++;
    const selectedEs = new Map(a.selected), selectedSurch = new Map(b.selected);
    const left = new Map(a.candidates), right = new Map(b.candidates);
    const shared = [...left.keys()].filter((id) => right.has(id));
    const sameCandidateMembers = sameMembers(left, right);
    const changed = {
      match: Boolean(selectedEs.size) !== Boolean(selectedSurch.size),
      members: !sameMembers(selectedEs, selectedSurch),
      order: digest([...selectedEs.keys()].filter((id) => selectedSurch.has(id))) !==
        digest([...selectedSurch.keys()].filter((id) => selectedEs.has(id))),
      scores: [...selectedEs].some(([id, score]) => selectedSurch.has(id) && selectedSurch.get(id) !== score),
    };
    if (!Object.values(changed).some(Boolean)) continue;
    const searchChanged = a.searchReply && b.searchReply
      ? Object.entries(csvReplyDifferences(a.searchReply, b.searchReply))
        .flatMap(([part, differs]) => differs ? [part] : []) : [];
    rows.push({
      ordinal: i + 1,
      changed: Object.keys(changed).filter((part) => changed[part]),
      searchChanged,
      selected: { es: selectedEs.size, surch: selectedSurch.size },
      candidates: {
        es: left.size, surch: right.size, shared: shared.length, sameMembers: sameCandidateMembers,
        sameSharedOrder: digest(shared) === digest([...right.keys()].filter((id) => left.has(id))),
        sharedEngineScoresChanged: shared.filter((id) => left.get(id).engineScore !== right.get(id).engineScore).length,
      },
      decision: a.reproduced && b.reproduced
        ? selectionDecision(a, b, left, right, selectedEs, selectedSurch, changed.order || changed.members)
        : ['backend replay disagreed'],
      gapHundredths: { es: a.reproduced ? a.gap : null, surch: b.reproduced ? b.gap : null },
    });
  }
  return { compared: es.rows.length, sameRequests: es.batchHash === surch.batchHash, unreproduced, rows };
}
