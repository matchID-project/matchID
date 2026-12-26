import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contrast, csvTable, csvUnits } from "./csv-report.mjs";
import { csvPhases } from "./csv-probe.mjs";
import { overhead, phaseResult, roles } from "./paired-meter.mjs";
import { phaseLocation } from "./phase-diagnosis.mjs";
import { resourceTable } from "./phase-resources.mjs";
import { widePhases, wideResult, wideTable, wideUnits } from "./wide-probe.mjs";

const engines = ["es", "surch"];
const cityRows = [
  ["narrowCity", "City statistics on a narrow selection"],
  ["wideCity", "City statistics on a wide selection"],
  ["wideCount", "City count on a wide selection"],
];
const fixed = (n) => n == null ? "—" : n.toFixed(3);
const emptyCache = () => ({ query: null, request: null });

function read(dir, file) {
  try {
    return readFileSync(join(dir, file), "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}
function json(dir, name) {
  try {
    return JSON.parse(read(dir, name + ".json"));
  } catch (error) {
    // A stop can interrupt a receipt write. Preserve other completed phases.
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}
const save = (dir, name, text) => writeFileSync(join(dir, name), text, { mode: 0o600 });

function counterDelta(before, after, key) {
  const a = before?.[key], b = after?.[key];
  return Number.isSafeInteger(a) && Number.isSafeInteger(b) && b >= a ? b - a : null;
}

function reason(log) {
  return log?.split("\n").find((line) => line && !line.startsWith("phase measurement failed")) ??
    "phase validation or resource counter failed";
}

function serviceUnits(search, phase) {
  if (phase !== "B" && (search.unitary.requests !== 466 || search.searches !== 213 ||
    search.identifiers !== 21 || search.unitary.cursorsClosed !== 151))
    throw Error("invalid unitary counts");
  if (phase !== "U" && (search.bulk.rows !== 1100 || search.bulk.batches !== 22))
    throw Error("invalid bulk counts");
  if (phase === "M" && !(search.overlap > 0)) throw Error("no mixed overlap");
  return {
    ...(phase !== "B" && { requests: search.unitary.requests, searches: search.searches }),
    ...(phase !== "U" && { rows: search.bulk.rows }),
  };
}

const unavailableProbe = (detail) => [
  "search bucket limit", "bucket limit or truncated aggregation",
  "no shared wide probe filter", "cross-engine F16 baseline unavailable",
].includes(detail);

function cityExactness(phase, row, esCity, differences) {
  if (phase === "wideCount") {
    const estimate = (row.engine === "es" ? "ES estimate " : "surch count ") + row.cardinality;
    if (esCity?.matchingDocuments !== row.matchingDocuments ||
        (row.engine === "surch" && !differences.wideCount?.equalMatchingDocuments))
      return estimate + ". Exact ES terms count unavailable for this selection";
    const exact = esCity.buckets;
    if (row.engine === "es") return estimate + ". Exact ES terms count " + exact;
    return estimate + (row.cardinality === exact ? " agrees with " : " differs from ") +
      "exact ES terms count " + exact;
  }
  if (row.engine === "es") return "complete ES terms";
  const comparison = differences[phase];
  if (!comparison) return "pair parity unknown";
  return comparison.equalMatchingDocuments && comparison.equalBucketTotals &&
    !comparison.missing && !comparison.extra && !comparison.changed
    ? "agrees with ES terms" : "differs from ES terms";
}

export function scaleReport(dir, config, stop) {
  const { step, repeats, indexOnly, surch, surchRevision } = config;
  const lines = step === "small" ? 100000 : 969803;
  const results = [], csv = [], wide = [], passes = [], states = [];
  const csvDiff = {}, wideDiff = {};
  const csvCache = { es: emptyCache(), surch: emptyCache() };
  const wideCache = { es: emptyCache(), surch: emptyCache() };
  const csvProbes = {};
  const stopReceipt = read(dir, "stop.txt");
  const stopReason = stopReceipt ? [...new Set(stopReceipt.split("\n"))].join(", ") : stop ?? null;
  const countFor = (pass, engine) => {
    const count = json(join(dir, "pass-" + pass + "-" + engine), engine + "-count")?.docs;
    return Number.isSafeInteger(count) && count > 0 && count <= lines ? count : null;
  };
  const state = (pass, engine, phase, status, reason = "", diagnosis) => {
    if (status === "failed" && !diagnosis) {
      const source = {};
      Error.captureStackTrace(source, state);
      const [file, line] = (phaseLocation(source) ?? "").split(":");
      diagnosis = { phase, file: file || null, line: Number(line) || null, code: reason, reason };
    }
    states.push({ pass, engine, phase, status, reason, ...(diagnosis && { diagnosis }) });
  };
  for (let pass = 1; pass <= repeats; pass++) {
    for (const engine of pass % 2 ? engines : [...engines].reverse()) {
      const path = join(dir, "pass-" + pass + "-" + engine);
      const load = (file) => json(path, engine + "-" + file);
      const docs = countFor(pass, engine);
      const size = Number(read(path, "index-bytes.txt")) || null;
      const dataprep = load("dataprep");
      const subchunks = dataprep?.subchunks ?? null;
      const before = load("index-counters-before"), after = load("index-counters-after");
      const engineCounters = Object.fromEntries(["writeRejected", "indexingPressureRejected", "bulkAdmitted"]
        .map((key) => [key, counterDelta(before, after, key)]));
      const identity = json(path, "surch-identity");
      const servingIdentity = json(path, "surch-serving-identity");
      passes.push({ pass, engine, docs, indexBytes: size, subchunks, dataprep, engineCounters,
        counterHttpStatus: { before: before?.httpStatus ?? null, after: after?.httpStatus ?? null },
        ...(identity && { identity }), ...(servingIdentity && { servingIdentity }) });
      const receipt = (phase, prerequisite) => {
        const status = read(path, phase + ".status");
        if (status === "measured") {
          state(pass, engine, phase, status);
          return true;
        }
        const diagnosis = status?.startsWith("failed") ? load(phase + "-failure") : null;
        const detail = status === "failed" ? diagnosis?.reason ?? reason(read(path, phase + ".log")) :
          status ?? stopReason ?? prerequisite;
        state(pass, engine, phase, status?.startsWith("failed") && !unavailableProbe(detail)
          ? "failed" : "not measured", detail, diagnosis);
        return false;
      };
      const measured = (mode, phase, part, units, add = {}, wallUs) => {
        const window = load(part + "-samples")?.[phase];
        if (wallUs !== undefined) {
          if (window.wallUs < wallUs - 1) throw Error("invalid indexing clock");
          window.wallUs = wallUs;
        }
        const result = phaseResult(engine, phase, window, roles(mode), units);
        const image = phase === "indexing" ? identity : servingIdentity;
        if (engine === "surch" && (image?.imageId !== surch ||
          image.ociRevision !== surchRevision ||
          window.samples[0].engine.id !== image.containerId)) throw Error("surch image mismatch");
        return { ...result, pass, ...add };
      };
      const index = receipt("indexing", "engine or dataprep did not reach the indexing clock");
      const counted = receipt("count", "successful indexing required");
      if (counted && !docs) state(pass, engine, "count validation", "failed", "invalid indexed-record count");
      const clock = load("clock");
      const verifiedDocs = index && counted && docs !== null && engines.every((side) =>
        countFor(pass, side) === docs && read(join(dir, "pass-" + pass + "-" + side), "count.status") === "measured");
      const wallSeconds = clock?.wallUs == null ? null : clock.wallUs / 1e6;
      Object.assign(passes.at(-1), {
        verifiedDocs: verifiedDocs ? docs : null,
        wallSeconds,
        wallWithoutRetryWaitSeconds: index && dataprep?.retries === 0 ? wallSeconds : null,
      });
      if (clock) {
        try {
          const row = measured("ingest", "indexing", "ingest", verifiedDocs ? { docs } : null, {
            indexBytes: size,
            pollCpuMs: clock.pollCpuUs / 1000,
            pollReadMs: clock.pollReadUs / 1000,
            completionGapMs: (clock.wallUs - clock.lastNegativeUs) / 1000,
            upperDocsPerSecond: verifiedDocs && clock.lastNegativeUs > 0 ? (docs * 1e6) / clock.lastNegativeUs : null,
          }, clock.wallUs);
          results.push(row);
        } catch {
          state(pass, engine, "indexing metrics", "failed", "invalid clock, container identity or resource evidence");
        }
      }
      if (index && !verifiedDocs) {
        state(pass, engine, "indexing rate", "not measured", "validated, equal counts from both engines required");
      }
      if (index && docs && !size) state(pass, engine, "index size", "not measured", "volume size unavailable");
      if (indexOnly) continue;
      receipt("reopen", "validated, equal counts from both engines required");
      receipt("pool", "validated reopened index and first-engine query pool required");
      const snapshot = receipt("snapshot", "validated reopened index required");
      const restore = receipt("restore", "successful snapshot required");
      const pool = load("pool");
      if (pool) passes.at(-1).pool = pool;
      for (const [phase, mode, ok] of [
        ["snapshot", "snapshot", snapshot], ["restore", "restore", restore],
        ...["U", "B", "M"].map((phase) => [phase, "serve",
          receipt(phase, "restored index, backend and shared query pool required")]),
      ]) {
        if (!ok) continue;
        try {
          const serving = load(phase);
          const search = serving?.[phase];
          const units = mode === "serve" ? serviceUnits(search, phase) : { docs };
          const add = search ? {
            matches: {
              ...(search.unitary && { searches: search.unitary.matchedSearches,
                searched: search.searches, identifiers: search.identifiers }),
              ...(search.bulk && { rows: search.bulk.matched, submitted: search.bulk.rows }),
            },
            ...(search.bulk && { jobRowsPerSecond: search.bulk.rows * 1000 / search.bulk.wallMs }),
          } : {};
          if (mode === "serve") {
            const cache = serving.cacheCheck;
            add.cacheCheck = cache?.status === "verified" ? cache : {
              status: "unknown",
              reason: cache?.status === "unknown" ? cache.reason : "cache check receipt unavailable",
            };
            state(pass, engine, phase + " cache check",
              add.cacheCheck.status === "verified" ? "measured" : "unknown",
              add.cacheCheck.reason ?? "verified");
          }
          results.push(measured(mode, phase, phase, units, add));
        } catch {
          state(pass, engine, phase + " metrics", "failed", "invalid resource evidence");
        }
      }
      receipt("terms", "restored index and backend required");
      receipt("F16", "restored index and ES reference required");
      const project = load("project");
      if (project) {
        passes.at(-1).F16 = project;
        for (const [panel, value] of Object.entries(project.other ?? {}))
          if (value.limitation) state(pass, "pair", "F16 " + panel, "not measured", value.limitation);
      }
      if (load("terms")) passes.at(-1).terms = load("terms");
      for (const phase of ["probe-start", "probe-end"])
        if (read(path, phase + ".status")) receipt(phase);
      for (const [mode, phases, rows, caches, diffs] of [
        ["csv", csvPhases, csv, csvCache, csvDiff], ["wide", widePhases, wide, wideCache, wideDiff],
      ]) {
        const probe = load(mode + "-probe");
        if (probe) {
          caches[engine] = probe.cacheHits;
          Object.assign(diffs, probe.differences);
          if (mode === "csv") csvProbes[engine] = probe;
          for (const [counter, count] of Object.entries(probe.cacheHits))
            if (count > 0) state(pass, engine, mode + " probe cache", "failed",
              "cache hits " + counter + " " + count);
        }
        for (const phase of phases) {
          const leg = probe?.legs[phase];
          if (!leg) {
            const detail = probe?.reasons?.[phase] ?? (mode === "csv" && !restore && read(path, "restore.status")
              ? "restored index required"
              : stopReason ?? read(path, "probe-start.status") ?? (mode === "csv"
                ? "restored index and CSV capture required" : "live engine and validated index required"));
            state(pass, engine, phase, probe?.failures[phase] && !unavailableProbe(detail) ? "failed" : "not measured",
              detail, load(phase + "-failure"));
            continue;
          }
          try {
            const units = mode === "csv" ? csvUnits(probe, phase, true) : wideUnits(leg, phase, docs, 65536);
            const row = measured(mode, phase, mode, units);
            rows.push(mode === "csv" ? { ...row, changed: leg.changed, paths: leg.paths, batches: leg.batches } :
              { ...wideResult(row, leg), paths: leg.paths, source: leg.source });
            state(pass, engine, phase, "measured");
          } catch {
            state(pass, engine, phase, "failed", "invalid probe resource evidence");
          }
        }
      }
      for (const fault of load("probe-health") ?? [])
        state(pass, engine, "probe engine health", "failed", fault);
    }
  }
  const counts = passes.map((p) => p.docs);
  const agreement = counts.every((n) => n !== null) && new Set(counts).size === 1;
  if (!agreement) state(null, "pair", "indexed-record agreement", counts.every(Boolean) ? "failed" : "not measured",
    counts.every(Boolean) ? "engine counts differ" : "one or more counts unavailable");
  const teardown = read(dir, "teardown.txt");
  const cleanup = json(dir, "cleanup");
  if (teardown === "0") {
    const remaining = ["containers", "volumes", "networks"].map((kind) =>
      kind + " " + (cleanup?.[kind] ?? "unknown")).join(", ");
    state(null, "pair", "teardown", "failed", "Run-labelled Docker objects remain or could not be verified (" + remaining + ")");
  }
  const csvReference = csvProbes.es ?? csvProbes.surch;
  let csvSummary = { results: csv, differences: csvDiff, cacheHits: csvCache,
    shape: csvReference?.shape, offlineMatch: csvReference?.offlineMatch };
  if (csv.length === 2 * csvPhases.length && engines.every((side) =>
    csvProbes[side].sameMixed && results.some((r) =>
      r.engine === side && r.phase === "B" && r.cacheCheck?.status === "verified"))) {
    try {
      csvSummary = contrast("es", csvProbes, csv, results);
    } catch {
      state(1, "pair", "CSV comparison", "failed", "CSV shape or comparison evidence disagrees");
    }
  }

  const document = [
    "surch local and unpublished image ID " + surch + " revision " + surchRevision,
    "",
    "Scale " + step + " has " + lines + " input lines. " +
      (agreement ? "All passes agreed on " + counts[0] + " indexed records." : "Indexed-record agreement is unconfirmed."),
    ...(stopReason ? ["", "The run stopped (" + stopReason + ")."] : []),
    "",
  ];
  const scoped = (rows) => rows.map((r) => ({
    ...r, engine: repeats > 1 ? r.engine + " (pass " + r.pass + ")" : r.engine,
  }));
  document.push(resourceTable(results.map((r) => ({
    ...r, slot: repeats > 1 ? "pass " + r.pass : undefined, usage: r.groups.engine,
  }))),
    overhead(scoped([...results, ...csv, ...wide])));
  document.push("## Indexing passes", "",
    "Retries include a random sleep. The recipe bounds the requested sleep below 4 s on the first retry " +
      "and below 16 s on the second. Actual sleep and wall time without it are unknown for retried passes. " +
      "Subchunks run in parallel, so some or all of a sleep may overlap other work. " +
      "A small rate gap on a pass with a retry is insufficient to distinguish engine performance.", "",
    "| Pass | Engine | Verified indexed records | Records/s | Wall s | Inserted subchunks | Retries on inserted subchunks | Requested retry sleep bound (s) | Wall s without retry sleep | Cause | CPU s | Throttled s | Throttled periods | Peak MiB | Index bytes on disk |",
    "|---:|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const entry of passes) {
    const r = results.find((row) => row.phase === "indexing" && row.pass === entry.pass && row.engine === entry.engine);
    const c = r?.groups.engine;
    const retry = entry.dataprep;
    const sleepBound = retry && !retry.failure ?
      retry.retries ? "0 to <" + retry.retryWaitUpperSeconds : "0" : "unknown";
    const causes = [...new Set(retry?.retryPositions?.map((item) => item.cause))].join(", ");
    document.push("| " + [entry.pass, entry.engine, entry.verifiedDocs, fixed(r?.perSecond.docs), fixed(entry.wallSeconds),
      entry.subchunks, retry?.retries, sleepBound, entry.wallWithoutRetryWaitSeconds == null ?
        "unknown" : fixed(entry.wallWithoutRetryWaitSeconds), retry?.retries === 0 ? "—" : causes || "unknown",
      fixed(c?.cpuSeconds), fixed(c?.throttledSeconds), c?.throttledPeriods,
      fixed(c ? c.maxMemory / 1048576 : null), entry.indexBytes].map((v) => v ?? "—").join(" | ") + " |");
  }
  document.push("", "### Indexing diagnostics", "");
  for (const p of passes) {
    const counters = p.engineCounters;
    const retryLogs = p.dataprep?.retryPositions?.map((x) =>
      "chunk " + (x.chunk ?? "unknown") + " subchunk " + x.subchunk + " (log " + x.log + " line " +
      x.line + ", first failure elapsed ms " + (x.firstFailureElapsedMs ?? "unknown") +
      ", success elapsed ms " + (x.successElapsedMs ?? "unknown") + ")") ?? [];
    const logged = p.dataprep?.counts;
    document.push("- Pass " + p.pass + " " + p.engine +
      ". Recipe log lines with HTTP 429 " + (logged?.http429 ?? "unknown") +
      ", ConnectionTimeout " + (logged?.connectionTimeout ?? "unknown") +
      ", SerializationError " + (logged?.serializationError ?? "unknown") +
      (p.engine === "es" ? ". Engine write queue rejections " + (counters.writeRejected ?? "unknown") +
        ", indexing pressure rejections " + (counters.indexingPressureRejected ?? "unknown") :
        ". Engine bulk admissions " + (counters.bulkAdmitted ?? "unknown")) +
      (retryLogs.length ? ". Retried positions " + retryLogs.join(", ") : "") + ".");
  }
  if (!indexOnly) {
    document.push("The F16, narrow-filter fallback and wide terms requests use a 65,536-bucket bound. " +
      "Elasticsearch restore uses zero replicas and disables the query and request caches.");
    document.push("", "## Workload matches", "",
      "Both engines use the same pool selected from the scale index on Elasticsearch. Bulk submits 1,100 CSV rows per job.",
      "",
      "| Engine | Positive unitary searches in U | Positive unitary searches in M | CSV rows with a match in B | CSV rows with a match in M |",
      "|---|---|---|---|---|");
    for (const engine of engines) {
      const match = (phase) => results.find((r) => r.engine === engine && r.phase === phase)?.matches;
      const unitary = (m) => m?.searches == null ? "—" :
        m.searches + " / " + m.searched + " (" + m.identifiers + " ID lookups verified)";
      const bulk = (m) => m?.rows == null ? "—" : m.rows + " / " + m.submitted;
      document.push("| " + [engine, unitary(match("U")), unitary(match("M")),
        bulk(match("B")), bulk(match("M"))].join(" | ") + " |");
    }
    if (csv.length) document.push(csvTable(csvSummary));
    const esCount = wide.find((r) => r.phase === "wideCount" && r.engine === "es");
    const esCity = wide.find((r) => r.phase === "wideCity" && r.engine === "es");
    if (wide.length) document.push(wideTable({
      results: wide, differences: wideDiff, cacheHits: wideCache,
      exactCityCount: esCount && esCount.matchingDocuments === esCity?.matchingDocuments ? esCity.buckets : null,
    }));
  }
  document.push("", "## City probes", "",
    "| Probe | Elasticsearch (matches, CPU ms/request, p95 ms, exactness) | surch (matches, CPU ms/request, p95 ms, exactness, search paths) |",
    "|---|---|---|");
  const ref = wide.find((r) => r.phase === "wideCity" && r.engine === "es");
  for (const [phase, label] of cityRows) {
    const cells = engines.map((engine) => {
      const row = wide.find((r) => r.phase === phase && r.engine === engine);
      if (!row) {
        const s = states.find((s) => s.phase === phase && s.engine === engine);
        return "—, —, —, " + (s ? s.status + " (" + s.reason + ")" : "not measured (indexing-only)");
      }
      return [row.matchingDocuments, fixed(row.cpuMsPerRequest), fixed(row.p95Ms),
        cityExactness(phase, row, ref, wideDiff),
        ...(engine === "surch" ? [row.paths?.paths ?? "unknown"] : []),
        ...(row.source === "original" ? ["original index"] : []),
      ].join(", ");
    });
    document.push("| " + [label, ...cells].join(" | ") + " |");
  }
  document.push("", "## Phase status", "", "| Pass | Engine | Phase | Status | Reason |", "|---:|---|---|---|---|");
  for (const s of states) document.push("| " +
    [s.pass ?? "—", s.engine, s.phase, s.status, s.reason].join(" | ") + " |");
  save(dir, "resources.md", document.join("\n") + "\n");
  save(dir, "resources.json", JSON.stringify({
    profile: "scale", ...config, inputLines: lines, indexedRecords: agreement ? counts[0] : null,
    stop: stopReason, teardown, cleanup, passes, results, csv, csvSummary, wide, wideDifferences: wideDiff, states,
  }) + "\n");
  return Boolean(stopReason || states.some((s) => s.status !== "measured"));
}
