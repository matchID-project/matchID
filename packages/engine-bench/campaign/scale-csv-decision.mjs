// Replay the pinned backend scorer in the private driver after the timed leg.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { csvEngineScoreDeltas, csvReplyDifferences, csvReplyFingerprint } from './csv-probe.mjs';
import { csvCandidateNumber } from './link-client.mjs';
import { phaseLocation } from './phase-diagnosis.mjs';
import { check, digest } from './reframe.mjs';

const scoreSource = '874a713c411cd7451fea1081d899d1fddc7333f4daa78cd4e8dd96b0525ae5fd';
const jsonFields = new Set(['birthGeoPoint', 'deathGeoPoint', 'block']);
const thresholdFilter = '.filter((result) => result.score >= pruneScore)';

export function csvReplayLocation(error) {
  // Skip the message, including any input rendered by a backend exception.
  for (const frame of (typeof error?.stack === 'string' ? error.stack : '').split('\n').slice(1)) {
    const location = frame.match(/^\s+at .*\/app\/dist\/(score\.js|models\/result\.js):(\d+):\d+\)?$/);
    if (location) return location[1] + ':' + location[2];
  }
  return phaseLocation(error) ?? phaseLocation(new Error());
}

export function backendScorer(path = '/ram/root/app/dist/score.js') {
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === scoreSource);
  const source = bytes.toString('utf8').split(thresholdFilter);
  check(source.length === 3);
  const trace = (stage) => '.filter((result) => { trace("' + stage + '", result, pruneScore); ' +
    'return result.score >= pruneScore; })';
  const instrumented = (source[0] + trace('beforePenalty') + source[1] + trace('afterPenalty') + source[2])
    .replace('result.scores = {};', 'trace("fallback", result, pruneScore); result.scores = {};');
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
    const people = hits.map(buildResultSingle);
    const positions = new Map(people.map((person, i) => [person, i]));
    record = (stage, result, limit) => traceScore(stage, result, limit, positions.get(result));
    try {
      return exports.scoreResults(input, people, { candidateNumber: csvCandidateNumber })
        .slice(0, csvCandidateNumber).map(({ id, score }) => ({ id, score }));
    } finally {
      record = undefined;
    }
  };
}

function occurrenceEntries(entries) {
  const counts = new Map();
  return entries.map(([id, value]) => {
    const occurrence = (counts.get(id) ?? 0) + 1;
    counts.set(id, occurrence);
    return [id + ':' + occurrence, value];
  });
}

export function inspectCsvRows(batches, output, score) {
  const batchHash = digest(batches.map(({ request }) => request));
  check(batches.length === 22 && output.rows.length === 1100);
  const rows = output.rows.map((items, i) => {
    const row = { candidates: [], reproduced: false };
    const issue = (at, reason) => ({ ordinal: i + 1, at, reason });
    let reason = 'CSV output row';
    try {
      check(Array.isArray(items));
      const selected = items.filter(Boolean);
      row.selected = selected.map(([id, value]) => [digest(id), value]);
      reason = 'engine reply';
      const { hits, total } = batches[Math.floor(i / 50)].replies[i % 50];
      check(Array.isArray(hits) && hits.every((hit) => typeof hit?._id === 'string'));
      row.searchReply = csvReplyFingerprint(total, hits, true);
      const candidates = hits.map((hit) => ({ engineScore: hit._score,
        ...(hit._source?.UID != null && { uid: digest(hit._source.UID) }) }));
      row.candidates = occurrenceEntries(hits.map((hit, j) => [digest(hit._id), candidates[j]]));
      reason = 'scorer input';
      const source = output.inputs[i];
      check(Number(source?.ordinal) === i + 1 && output.mapping);
      // Mirror ProcessStream.toRequest for the uploaded columns, including
      // omitted keys, explicit empty values and the backend's column mapping.
      const input = Object.fromEntries(Object.entries(source).flatMap(([field, value]) => {
        const name = Object.hasOwn(output.mapping, field) && output.mapping[field];
        return name ? [[name, jsonFields.has(field) ? JSON.parse(value) : value]] : [];
      }));
      reason = 'scorer execution';
      let threshold, best;
      const rescored = (hits.length ? score(input, hits, (stage, result, limit, position) => {
        const candidate = candidates[position ?? hits.findIndex((hit) => hit._source?.UID === result.id)];
        check(candidate && Number.isFinite(limit));
        threshold = limit;
        // A NaN produced by the archived scorer fails its threshold comparison.
        if (stage === 'fallback') candidate.fallback = true;
        else if (Number.isFinite(result.score)) candidate[stage] = result.score;
        else candidate.nonfinite = true;
      }) : []).filter(({ id }) => id != null).map(({ id, score }) => [id, score]);
      for (const candidate of candidates) {
        const value = candidate.afterPenalty ?? candidate.beforePenalty;
        if (value !== undefined) best = best === undefined ? value : Math.max(best, value);
        candidate.eligible = candidate.afterPenalty !== undefined && candidate.afterPenalty >= threshold;
      }
      row.reproduced = digest(rescored) === digest(selected);
      if (!row.reproduced) row.issue = issue(csvReplayLocation(new Error()), 'output differs from replay');
      row.gap = best === undefined ? null : Math.round(100 * (best - threshold));
    } catch (error) {
      row.issue = issue(csvReplayLocation(error), reason);
    }
    return row;
  });
  return { batchHash, rows };
}

function sameMembers(a, b) {
  return a.size === b.size && [...a.keys()].every((id) => b.has(id));
}

function selectionDecision(es, surch, selectedEs, selectedSurch, orderChanged) {
  const left = candidatesByUid(es), right = candidatesByUid(surch);
  const decisions = new Set();
  for (const [accepted, own, peer] of [[selectedEs, left, right], [selectedSurch, right, left]]) {
    for (const key of accepted.keys()) {
      const candidate = peer.get(key);
      if (!candidate) decisions.add('candidate membership');
      else if (!candidate.eligible) {
        if (own.get(key)?.fallback || candidate.fallback) decisions.add('backend engine score fallback');
        if (candidate.nonfinite) decisions.add('nonfinite backend score');
        else if (candidate.beforePenalty !== undefined || candidate.engineScore > 0) decisions.add('backend threshold');
        else decisions.add('engine score gate');
      }
    }
  }
  if (orderChanged) {
    // Compare ranks only where both candidates passed both backends' filters.
    // The pinned score.js sorts stably before applying penalties and pruning again.
    const ids = [...new Set([...selectedEs.keys(), ...selectedSurch.keys()])];
    const rank = (candidates, selected) => {
      const ordered = [...selected.keys()];
      const rest = [...candidates].filter(([id, c]) => c.eligible && !selected.has(id))
        .sort(([, a], [, b]) => b.beforePenalty - a.beforePenalty);
      return new Map([...ordered, ...rest.map(([id]) => id)].map((id, i) => [id, i]));
    };
    const lRank = rank(left, selectedEs), rRank = rank(right, selectedSurch);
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

export const csvReplayIssues = ({ rows }) => rows.flatMap((row) => row.issue ? [row.issue] : []);

function candidatesByUid(row) {
  return new Map(occurrenceEntries(row.candidates.flatMap(([key, candidate]) => {
    const uid = candidate.uid ?? (row.searchReply ? null : key);
    return uid === null ? [] : [[uid, candidate]];
  })));
}

export function compareCsvDecisions(es, surch) {
  check(es.rows.length === surch.rows.length);
  const sameRequests = es.batchHash === surch.batchHash;
  const rows = [];
  let unreproduced = 0, compared = 0, backendDifferences = 0;
  const matched = { es: 0, surch: 0 };
  for (const [i, a] of es.rows.entries()) {
    const b = surch.rows[i];
    if (!a.reproduced || !b.reproduced) unreproduced++;
    if (a.selected?.length) matched.es++;
    if (b.selected?.length) matched.surch++;
    const comparedOutput = a.selected && b.selected;
    if (comparedOutput) compared++;
    const selectedEs = new Map(occurrenceEntries(a.selected ?? []));
    const selectedSurch = new Map(occurrenceEntries(b.selected ?? []));
    const left = new Map(a.candidates), right = new Map(b.candidates);
    const shared = [...left.keys()].filter((id) => right.has(id));
    const sameCandidateMembers = sameMembers(left, right);
    const changed = comparedOutput ? {
      match: Boolean(selectedEs.size) !== Boolean(selectedSurch.size),
      members: !sameMembers(selectedEs, selectedSurch),
      order: digest([...selectedEs.keys()].filter((id) => selectedSurch.has(id))) !==
        digest([...selectedSurch.keys()].filter((id) => selectedEs.has(id))),
      scores: [...selectedEs].some(([id, score]) => selectedSurch.has(id) && selectedSurch.get(id) !== score),
    } : {};
    const backendChanged = Object.values(changed).some(Boolean);
    if (backendChanged) backendDifferences++;
    const comparableSearch = sameRequests && a.searchReply && b.searchReply;
    const engineScoreDeltas = comparableSearch ? csvEngineScoreDeltas(a.searchReply, b.searchReply) : [];
    if (!backendChanged && !engineScoreDeltas.length) continue;
    const searchChanged = comparableSearch
      ? Object.entries(csvReplyDifferences(a.searchReply, b.searchReply))
        .flatMap(([part, differs]) => differs ? [part] : []) : [];
    rows.push({
      ordinal: i + 1,
      changed: Object.keys(changed).filter((part) => changed[part]),
      searchChanged,
      selected: { es: a.selected ? selectedEs.size : null, surch: b.selected ? selectedSurch.size : null },
      candidates: {
        es: left.size, surch: right.size, shared: shared.length, sameMembers: sameCandidateMembers,
        sameSharedOrder: digest(shared) === digest([...right.keys()].filter((id) => left.has(id))),
        sharedEngineScoresChanged: engineScoreDeltas.length,
      },
      ...(engineScoreDeltas.length && { engineScoreDeltas }),
      decision: !sameRequests ? ['different search requests']
        : !a.reproduced || !b.reproduced ? ['backend replay disagreed']
        : backendChanged ? selectionDecision(a, b, selectedEs, selectedSurch, changed.order || changed.members) : [],
      gapHundredths: { es: a.reproduced ? a.gap : null, surch: b.reproduced ? b.gap : null },
    });
  }
  return { compared, backendDifferences, matched, sameRequests, unreproduced, rows };
}
