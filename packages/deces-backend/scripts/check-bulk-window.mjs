import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { clocksAgree, privateFile, readWindow, replayable, validateSearch } from './capture-window.mjs';

const minute = 60_000;
const hour = 60 * minute;
const losses = ['busySkips', 'oversizeDrops', 'engineFailures', 'representationFailures', 'writeErrors'];
const count = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error();
  return value;
};
const time = value => count(Date.parse(value));

function checkHour(job, ticks, searches, missingRecords, verifiedThrough) {
  if (!ticks.length) {
    console.log('snapshots=0 hourComplete=0');
    return false;
  }
  const since = time(ticks[0].search.since);
  // Center on engine activity, shifting forward if the job began near startup.
  const start = Math.max(since, Math.floor((job.start + job.last - hour) / 2));
  const end = start + hour;
  const before = ticks.filter(s => s.at < start).at(-1);
  // A continuation can start inside the hour and settle after it. Wait
  // for the first idle snapshot so its outcome is included in the evidence.
  const after = ticks.find(s => s.at >= end && s.search.scrollInFlight === 0);
  const latest = after ?? ticks.at(-1);
  if (after && !clocksAgree(after.at - (before?.at ?? since), after.elapsedMs - (before?.elapsedMs ?? 0))) {
    throw new Error();
  }
  const minutes = Array(60).fill(0);
  const low = before ? count(before.search.eligible) : 0;
  const high = count(latest.search.eligible);
  let observed = 0;
  let verified = true;
  for (const [seq, {at}] of searches) {
    if (seq > low && seq <= high) observed++;
    if (at >= start && at < end) {
      if (seq <= low || seq > high) {
        verified = false;
        continue;
      }
      minutes[Math.floor((at - start) / minute)]++;
    }
  }
  const missing = count(high - low - observed);
  const total = minutes.reduce((a, b) => a + b, 0);
  console.log(`interactive=${total} perMinute=${minutes.join(',')} missing=${missing}`);
  let clean = true;
  for (const stream of ['bulk', 'search']) {
    const from = stream === 'bulk' ? before : before?.search;
    const to = stream === 'bulk' ? latest : latest.search;
    const report = (stream === 'bulk' ? [...losses, 'lostMarkers'] : losses).map(key => {
      const delta = count(count(to[key]) - (from ? count(from[key]) : 0));
      // Failed interactive attempts still have their own replayable records.
      if (delta && !(stream === 'search' && key === 'engineFailures')) clean = false;
      return `${key}=${delta}`;
    });
    console.log(`${stream} ${report.join(' ')}`);
  }
  // Hourly deltas exclude setup. Require every admission since startup,
  // including a trailing loss with no subsequent sequence to expose it.
  if (latest.search.writesOk !== high || verifiedThrough < high || latest.search.scrollOverlap !== 0 ||
      (latest.at >= end && latest.search.scrollInFlight !== 0)) {
    console.log('incompleteInteractive=1');
    clean = false;
  }
  const complete = Boolean(verified && after && total && !missing && !missingRecords && clean);
  console.log(`hourComplete=${Number(complete)}`);
  return complete;
}

// Return the last verified sequence so later uncertainty cannot invalidate
// an earlier snapshot. Include all setup from the start of the series.
function verifyScrolls(ordered, limit) {
  const live = new Map();
  const lastEnd = new Map();
  let previous = 0;
  for (const [seq, {at, engineMs, status, cursorIn, cursorOut}] of ordered) {
    // Stop at the first gap. No live mapping can cross an unseen page.
    if (seq > limit || seq !== previous + 1) break;
    if (cursorIn) {
      // Completion order can reverse start order. Check every attempt,
      // even if a success already rotated the input out of the live map.
      const end = lastEnd.get(cursorIn) ?? 0;
      if (end > at - engineMs + 1 || live.get(cursorIn) === null) break;
      lastEnd.set(cursorIn, Math.max(end, at));
      // A failed read may have advanced the engine. Reject dependent reuse.
      if (status === 0 && live.has(cursorIn)) live.set(cursorIn, null);
    }
    previous = seq;
    if (status < 200 || status >= 300) continue;
    if (cursorIn) {
      if (!live.has(cursorIn) || live.get(cursorIn) > at - engineMs + 1) return false;
      live.delete(cursorIn);
    }
    if (cursorOut) {
      if (live.has(cursorOut)) return false;
      live.set(cursorOut, at);
    }
  }
  return previous;
}

// Compare each snapshot with the records ahead of it in the writer FIFO.
// The bulk stream can have calls in flight. Interactive admission is at settlement.
function verifyCounters(stats, searches, batches, missingRecords) {
  const ordered = [...searches].sort((a, b) => a[1].recordSeq - b[1].recordSeq);
  batches.sort((a, b) => a - b);
  stats.sort((a, b) => a.recordSeq - b.recordSeq);
  let previous;
  let limit = Infinity;
  let lastSeq = 0;
  const since = stats.length ? time(stats[0].search.since) : 0;
  let written = 0;
  let bulk = 0;
  for (const tick of stats) {
    const wallGap = tick.at - (previous?.at ?? since);
    const elapsedGap = tick.elapsedMs - (previous?.elapsedMs ?? 0);
    if (wallGap > 90_000 || elapsedGap > 90_000 || !clocksAgree(wallGap, elapsedGap) ||
        !clocksAgree(tick.at - since, tick.elapsedMs)) throw new Error();
    for (const stream of ['bulk', 'search']) {
      const current = stream === 'bulk' ? tick : tick.search;
      const prior = stream === 'bulk' ? previous : previous?.search;
      for (const key of ['eligible', 'sampled', 'writesOk', ...losses, ...(stream === 'bulk' ? ['lostMarkers'] : [])]) {
        if (count(current[key]) < (prior?.[key] ?? 0)) throw new Error();
      }
      if (current.sampled !== current.eligible || current.writesOk > current.sampled ||
          current.engineFailures > current.eligible) throw new Error();
    }
    const s = tick.search;
    // Older snapshots lack both fields and cannot establish an idle close.
    if (s.scrollOverlap !== undefined || s.scrollInFlight !== undefined || previous?.search.scrollOverlap !== undefined) {
      count(s.scrollInFlight);
      if (count(s.scrollOverlap) < (previous?.search.scrollOverlap ?? 0)) throw new Error();
    }
    // A known race can itself cause a broken chain, even within the 1 ms
    // tolerance. Only earlier snapshots can still certify a cursor history.
    if (s.scrollOverlap > 0 && limit === Infinity) limit = previous?.search.eligible ?? 0;
    if (s.writesOk + s.busySkips + s.oversizeDrops + s.representationFailures + s.writeErrors !== s.eligible) throw new Error();
    while (written < ordered.length && ordered[written][1].recordSeq < tick.recordSeq) {
      const [seq] = ordered[written++];
      if (seq <= lastSeq || seq > s.eligible) throw new Error();
      lastSeq = seq;
    }
    while (bulk < batches.length && batches[bulk] < tick.recordSeq) bulk++;
    if (!missingRecords && (written !== s.writesOk || bulk !== tick.writesOk)) throw new Error();
    lastSeq = s.eligible;
    previous = tick;
  }
  for (; written < ordered.length; written++) {
    const [seq] = ordered[written];
    if (seq <= lastSeq) throw new Error();
    lastSeq = seq;
  }
  const verifiedThrough = verifyScrolls(ordered, limit);
  if (verifiedThrough === false) {
    console.error('invalidInteractive=1');
    throw new Error();
  }
  return verifiedThrough;
}

// File order is arbitrary. A successful pipeline supplies the exact row count,
// including jobs ending in a full batch. Never infer completion from silence.
async function check(directory, windowId, target) {
  if (!/^window-[a-zA-Z0-9]{12}$/.test(windowId) || basename(directory) !== windowId ||
      (target !== undefined && !/^[a-f0-9]{64}$/.test(target))) throw new Error();
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) throw new Error();
  // The production window has one backend process. Count from startup, so
  // even a whole segment evicted before the first list leaves a visible gap.
  const binding = await readWindow(directory);
  const bulk = [];
  const sequences = new Map();
  const since = time(binding.since);
  let highest = 0;
  const jobs = new Map();
  const stats = [];
  const searches = new Map();
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.ndjson$/.test(name)) continue;
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!privateFile(stat) || stat.size > 1024 * 1024) throw new Error();
    const data = await readFile(path);
    if (createHash('sha256').update(data).digest('hex') + '.ndjson' !== name) throw new Error();
    for (const line of data.toString().trimEnd().split('\n')) {
      const entry = JSON.parse(line);
      if (entry.v !== 2 || !entry.series || !count(entry.recordSeq) || sequences.has(entry.recordSeq)) throw new Error();
      const at = time(entry.at);
      if (entry.series !== binding.series || at < since || at >= time(binding.until)) throw new Error();
      sequences.set(entry.recordSeq, at);
      highest = Math.max(highest, entry.recordSeq);
      if (entry.type === 'stats') {
        if (entry.search.since !== binding.since) throw new Error();
        stats.push({...entry, at});
      }
      if (entry.type === 'search') {
        try {
          validateSearch(entry);
        } catch {
          console.error('invalidInteractive=1');
          throw new Error();
        }
        if (!count(entry.seq) || searches.has(entry.seq)) throw new Error();
        const {recordSeq, status, cursorIn, cursorOut, engineMs} = entry;
        if (at - engineMs < since - 1) throw new Error();
        searches.set(entry.seq, {at, recordSeq, status, cursorIn, cursorOut, engineMs});
      } else if (entry.type === 'capture') {
        if (!Number.isFinite(entry.engineMs) || entry.engineMs < 0 || at - entry.engineMs < since - 1) throw new Error();
        bulk.push(entry.recordSeq);
      } else if (entry.type !== 'stats' && entry.type !== 'jobEnd') throw new Error();
      if (!entry.jobId) continue;
      const {jobId, batch, items, rows} = entry;
      if (!/^[a-f0-9]{64}$/.test(jobId)) throw new Error();
      const job = jobs.get(jobId) ?? {batches: new Map(), invalid: false, start: Infinity, last: 0};
      jobs.set(jobId, job);
      if (entry.type === 'jobEnd') {
        if (entry.singleAttempt !== true || job.rows !== undefined || !Number.isSafeInteger(rows) || rows < 1) job.invalid = true;
        job.rows = rows;
        job.end = at;
        job.markerSeq = entry.recordSeq;
      } else if (entry.type === 'capture') {
        job.lastSeq = Math.max(job.lastSeq ?? 0, entry.recordSeq);
        job.start = Math.min(job.start, at - entry.engineMs);
        job.last = Math.max(job.last, at);
        if (entry.attempt !== 1 || entry.transportRetries !== 0 || job.batches.has(batch) || !Number.isSafeInteger(batch) || batch < 0 ||
            !Number.isSafeInteger(items) || items < 1 || items > 50 ||
            !replayable(entry.body, items)) job.invalid = true;
        job.batches.set(batch, items);
      } else throw new Error();
    }
  }

  // Use a high-water mark so millisecond rounding cannot hide a long reversal.
  let latest = since;
  for (const seq of [...sequences.keys()].sort((a, b) => a - b)) {
    const at = sequences.get(seq);
    if (at < latest - 1) throw new Error();
    latest = Math.max(latest, at);
  }
  const missingRecords = highest - sequences.size;
  const verifiedThrough = verifyCounters(stats, searches, bulk, missingRecords);
  console.log(`missingRecords=${missingRecords}`);
  let complete = 0;
  let selected;
  for (const [sha256, job] of jobs) {
    const {batches, rows, invalid} = job;
    if (job.lastSeq >= job.markerSeq || job.last > job.end + 1) continue;
    if (invalid || !rows || batches.size !== Math.ceil(rows / 50)) continue;
    if ([...batches].some(([batch, items]) => items !== Math.min(50, rows - 50 * batch))) continue;
    console.log(`rows=${rows} captures=${batches.size} sha256=${sha256}`);
    if (target ? sha256 === target : (!selected || job.end < selected.end)) selected = {...job, sha256};
    complete++;
  }
  console.log(`jobs=${jobs.size} complete=${complete}`);
  if (selected) console.log(`selectedSha256=${selected.sha256}`);
  if (!selected || !checkHour(selected, stats, searches, missingRecords, verifiedThrough) || !target) process.exitCode = 2;
}

check(...process.argv.slice(2)).catch(() => { process.exitCode = 1; });
