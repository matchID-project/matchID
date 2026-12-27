import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contrast, csvTable, csvUnits } from "./csv-report.mjs";
import { csvPhases } from "./csv-probe.mjs";
import { overhead, phaseResult, roles } from "./paired-meter.mjs";
import { phaseLocation } from "./phase-diagnosis.mjs";
import { pairReceipt } from "./scale-index-validation.mjs";
import { scaleIdPageMs, scaleIdScanMs } from "./probe-deadlines.mjs";
import { resourceTable } from "./phase-resources.mjs";
import { widePhases, wideResult, wideTable, wideUnits } from "./wide-probe.mjs";

const engines = ["es", "surch"];
const memoryPhases = ["indexing", "count", "reopen", "pool", "snapshot", "restore",
  "backend-startup", "U", "B", "M", "terms", "F16", "probe-start",
  ...csvPhases, ...widePhases, "probe-end"];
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

function recordedLimits(dir) {
  const lines = read(dir, "limits.txt") ?? "";
  return Object.fromEntries([...lines.matchAll(/^(?:both|es|surch) (\w+) \d+ (\d+) \d+$/gm)]
    .map(([, role, memory]) => [role, Number(memory)]));
}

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
  const lines = { small: 100000, medium: 300000, full: 969803 }[step];
  const input = json(dir, "scale-input");
  const raw = input ?? json(dir, "scale-input-raw");
  const results = [], csv = [], wide = [], passes = [], states = [];
  const indexPairs = [];
  const csvDiff = {}, csvDifferenceFields = {}, wideDiff = {};
  const csvDecisions = {};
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
    const savedPair = json(dir, "pass-" + pass + "-pair");
    // A stop can arrive after a scan completes and before the runner compares
    // the receipts. Preserve any evidence written up to that point.
    const pair = savedPair ?? pairReceipt(dir, pass);
    indexPairs.push({ pass, ...pair });
    if (pair.agreement !== true || pair.failure)
      state(pass, "pair", "indexed identifier validation", savedPair || pair.agreement !== null ? "failed" : "not measured",
        pair?.failure ?? "identifier validation receipt unavailable");
    for (const engine of pass % 2 ? engines : [...engines].reverse()) {
      const path = join(dir, "pass-" + pass + "-" + engine);
      const load = (file) => json(path, engine + "-" + file);
      const docs = countFor(pass, engine);
      const scanElapsedMs = load("count")?.scanElapsedMs ?? null;
      const size = Number(read(path, "index-bytes.txt")) || null;
      const dataprep = load("dataprep");
      const dataprepPatch = load("dataprep-patch");
      const subchunks = dataprep?.subchunks ?? null;
      const before = load("index-counters-before"), after = load("index-counters-after");
      const engineCounters = Object.fromEntries(["writeRejected", "indexingPressureRejected", "bulkAdmitted"]
        .map((key) => [key, counterDelta(before, after, key)]));
      const identity = json(path, "surch-identity");
      const servingIdentity = json(path, "surch-serving-identity");
      const memory = Object.fromEntries(memoryPhases.flatMap((phase) => {
        const values = load(phase + "-failure")?.roleMemory ?? load(phase + "-memory");
        return values ? [[phase, values]] : [];
      }));
      passes.push({ pass, engine, docs, indexBytes: size, subchunks, dataprep, dataprepPatch, engineCounters, scanElapsedMs,
        memory, memoryLimits: { ...recordedLimits(dir), ...recordedLimits(path) },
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
      const verifiedDocs = index && counted && docs !== null && pair?.agreement === true &&
        pair.failure === null && pair.expectedRecords === docs && engines.every((side) =>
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
        state(pass, engine, "indexing rate", "not measured", "validated index coverage and identifier agreement required");
      }
      if (index && docs && !size) state(pass, engine, "index size", "not measured", "volume size unavailable");
      if (indexOnly) continue;
      receipt("reopen", "validated index coverage and identifier agreement required");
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
          if (phase === "B" || phase === "M") {
            const decision = serving?.csvDecisions;
            csvDecisions[phase] ??= {};
            if (decision) csvDecisions[phase][engine] = decision;
            if (!decision || decision.status === "unavailable")
              state(pass, engine, phase + " CSV scoring replay", "not measured",
                decision?.reason ? decision.reason + (decision.batches == null ? "" :
                  " (" + decision.batches + " batches, " + decision.outputRows + " output rows)") :
                  "CSV scoring replay receipt unavailable");
            else if (decision.setupIssue || decision.unreproduced || decision.sameRequests === false)
              state(pass, engine, phase + " CSV scoring replay", "failed",
                decision.setupIssue ? "archived scorer setup at " + decision.setupIssue :
                  decision.unreproduced ? "CSV scoring replay failed for " + decision.unreproduced + " rows" :
                    "CSV requests differ");
            else state(pass, engine, phase + " CSV scoring replay", "measured");
          }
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
          if (mode === "csv") {
            csvProbes[engine] = probe;
            Object.assign(csvDifferenceFields, probe.differenceFields);
          }
          for (const [phase, cache] of Object.entries(probe.cacheChecks ?? {}))
            state(pass, engine, phase + " cache check", cache.status === "verified" ? "measured" : cache.status,
              cache.reason ?? "verified");
          for (const [phase, detail] of Object.entries(probe.comparisonUnavailable ?? {}))
            state(pass, engine, phase + " comparison", detail === "CSV requests differ" ? "failed" : "not measured", detail);
          for (const [counter, count] of Object.entries(probe.cacheHits))
            if (count > 0) state(pass, engine, mode + " probe cache", "failed",
              "cache hits " + counter + " " + count);
        }
        for (const phase of phases) {
          const leg = probe?.legs[phase];
          if (!leg) {
            const diagnosis = load(phase + "-failure");
            const detail = diagnosis?.reason ?? probe?.reasons?.[phase] ?? (mode === "csv" && !restore && read(path, "restore.status")
              ? "restored index required"
              : stopReason ?? read(path, "probe-start.status") ?? (mode === "csv"
                ? "restored index and CSV capture required" : "live engine and validated index required"));
            state(pass, engine, phase, (diagnosis || probe?.failures[phase]) && !unavailableProbe(detail) ? "failed" : "not measured",
              detail, diagnosis);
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
      const backendStartup = load("backend-startup-failure");
      if (backendStartup)
        state(pass, engine, "backend startup", "failed", backendStartup.reason, backendStartup);
      const probeEnd = load("probe-end-failure");
      for (const fault of load("probe-health") ?? [])
        state(pass, engine, "probe engine health", "failed", probeEnd?.reason ?? fault, probeEnd);
    }
  }
  const counts = passes.map((p) => p.docs);
  const agreement = counts.every((n) => n !== null) && new Set(counts).size === 1 &&
    passes.every((p) => p.verifiedDocs !== null);
  if (!agreement) state(null, "pair", "indexed-record agreement", counts.every(Boolean) ? "failed" : "not measured",
    !counts.every(Boolean) ? "one or more counts unavailable" :
      new Set(counts).size !== 1 ? "engine counts differ" : "index coverage or identifier agreement unverified");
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
    csvProbes[side].sameMixed && csvPhases.every((phase) =>
      csvProbes[side].cacheChecks?.[phase]?.status === "verified") && results.some((r) =>
      r.engine === side && r.phase === "B" && r.cacheCheck?.status === "verified"))) {
    try {
      csvSummary = contrast("es", csvProbes, csv, results);
    } catch {
      state(1, "pair", "CSV comparison", "failed", "CSV shape or comparison evidence disagrees");
    }
  }
  csvSummary.differenceFields = csvDifferenceFields;
  const csvAllScoreRows = (csvProbes.surch?.scoreRows ?? []).map((row) => {
    const matchOnOneSide = {};
    for (const phase of ["B", "M"]) {
      const comparison = csvDecisions[phase]?.surch;
      if (!comparison?.sameRequests || !engines.every((engine) => csvProbes[engine]?.scoringLegs?.includes(phase)))
        continue;
      const result = comparison.rows.find(({ ordinal }) => ordinal === row.ordinal);
      if (result?.changed.includes("match")) matchOnOneSide[phase] = result.selected.es ? "ES" : "surch";
      else if (comparison.compared === 1100) matchOnOneSide[phase] = "neither side only";
    }
    return { ...row, matchOnOneSide };
  });
  csvSummary.scoreRows = csvAllScoreRows;
  const surch429 = states.filter((s) => s.engine === "surch" && s.status === "failed" &&
    (s.diagnosis?.httpStatus === 429 || /^(?:failed )?HTTP 429\b/.test(s.reason)))
    .map((s) => ({ ...s, reason: s.reason.replace(/^failed /, "") }));

  const document = [
    "surch local and unpublished image ID " + surch + " revision " + surchRevision,
    "",
    "Scale " + step + " has " + (raw?.inputRows ?? lines) + " input lines.",
    "Extra copies of identical raw lines " + (raw?.rawExtraCopies ?? "unknown") +
      ". Additional copies collapsed by parsing, normalization or the truncated UID hash " +
      (input?.additionalUidCopies ?? "unknown") + ". UIDs excluded by opposition " +
      (input?.oppositionExcludedUids ?? "unknown") + ". Expected distinct records " +
      (input?.expectedRecords ?? "unknown") + ".",
    agreement ? "All passes agreed on " + counts[0] + " indexed records." : "Indexed-record coverage is unconfirmed.",
    ...(stopReason ? ["", "The run stopped (" + stopReason + ")."] : []),
    "",
  ];
  const patches = new Map();
  for (const { pass, engine, dataprepPatch: patch } of passes) {
    if (!patch) continue;
    const key = patch.originalSha256 + " → " + patch.patchedSha256;
    if (!patches.has(key)) patches.set(key, []);
    patches.get(key).push(engine + " pass " + pass);
  }
  if (patches.size) {
    document.push("Scale patched the private dataprep recipes.py before startup. " +
      "Each writer opens its own Elasticsearch client with transport retries disabled. " +
      "The recipe keeps 75,000-record chunks and its 30-writer limit. Any retry rejects the pass.", "",
      "Original → patched recipes.py SHA-256", "");
    for (const [digests, legs] of patches) document.push("- " + digests + " (" + legs.join(", ") + ")");
    document.push("");
  } else document.push("No dataprep source patch receipt was recorded.", "");
  const scoped = (rows) => rows.map((r) => ({
    ...r, engine: repeats > 1 ? r.engine + " (pass " + r.pass + ")" : r.engine,
  }));
  const resourceRows = results.filter((r) => !surch429.some((failure) =>
    failure.pass === r.pass && failure.engine === r.engine && failure.phase === r.phase));
  document.push(resourceTable(resourceRows.map((r) => ({
    ...r, slot: repeats > 1 ? "pass " + r.pass : undefined, usage: r.groups.engine,
  })), surch429.filter((s) => !csvPhases.includes(s.phase) && !widePhases.includes(s.phase))
    .map((s) => ({ ...s, pass: repeats > 1 ? s.pass : null }))),
    overhead(scoped([...results, ...csv, ...wide])));
  document.push("## Indexing passes", "",
    "Both engines use verified distinct indexed records as the numerator for indexing rates.", "",
    "The recipe bounds the requested sleep below 4 s on the first retry " +
      "and below 16 s on the second. Actual sleep and wall time without it are unknown for retried passes. " +
      "Subchunks run in parallel, so some or all of a sleep may overlap other work. " +
      "A small rate gap on a pass with a retry is insufficient to distinguish engine performance.", "",
    "| Pass | Engine | Indexed records | Distinct records/s | Wall s | Input chunks | Inserted subchunks | Retries on inserted subchunks | Requested retry sleep bound (s) | Wall s without retry sleep | Cause | CPU s | Throttled s | Throttled periods | Sampled max MiB | Index bytes on disk |",
    "|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|");
  for (const entry of passes) {
    const r = results.find((row) => row.phase === "indexing" && row.pass === entry.pass && row.engine === entry.engine);
    const c = r?.groups.engine;
    const retry = entry.dataprep;
    const sleepBound = retry && !retry.failure ?
      retry.retries ? "0 to <" + retry.retryWaitUpperSeconds : "0" : "unknown";
    const causes = [...new Set(retry?.retryPositions?.map((item) => item.cause))].join(", ");
    document.push("| " + [entry.pass, entry.engine, entry.docs, fixed(r?.perSecond.docs), fixed(entry.wallSeconds),
      retry?.chunks, entry.subchunks, retry?.retries, sleepBound, entry.wallWithoutRetryWaitSeconds == null ?
        "unknown" : fixed(entry.wallWithoutRetryWaitSeconds), retry?.retries === 0 ? "—" : causes || "unknown",
      fixed(c?.cpuSeconds), fixed(c?.throttledSeconds), c?.throttledPeriods,
      fixed(c ? c.maxMemory / 1048576 : null), entry.indexBytes].map((v) => v ?? "—").join(" | ") + " |");
  }
  document.push("", "### Container memory", "",
    ...(config.dataprepLimitGiB == null ? [] : [
      "Configured scale dataprep cap " + config.dataprepLimitGiB + " GiB per pass. " +
      "The table shows the observed container limits.", "",
    ]),
    "Caps apply equally to both engines' passes. Peak is kernel memory.peak since container creation. " +
    "OOM columns are lifetime event counters. A dash means the reading is unavailable.", "",
    "| Pass | Engine | Phase | Role | Peak MiB | Limit MiB | oom | oom_kill | Swap current B | Swap peak B | Swap sampled max B | Docker OOMKilled | Source |",
    "|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|");
  for (const { pass, engine, memory, memoryLimits } of passes) {
    const indexing = Object.fromEntries(roles("ingest").map((role) => [role, memory.indexing?.[role] ?? {}]));
    for (const phase of memoryPhases) {
      const values = phase === "indexing" ? indexing : memory[phase];
      if (!values) continue;
      for (const [role, c] of Object.entries(values)) {
        const limit = c.limit ?? memoryLimits[role];
        document.push("| " + [pass, engine, phase, role, fixed(c.peak == null ? null : c.peak / 1048576),
          typeof limit === "number" ? fixed(limit / 1048576) : limit,
          c.oom, c.oomKill, c.swapCurrent, c.swapPeak, c.swapObserved, c.dockerOomKilled,
          c.source ?? "unavailable"].map((value) => value ?? "—").join(" | ") + " |");
      }
    }
  }
  document.push("", "### Indexing diagnostics", "");
  document.push("The private input count uses the recipe's fixed-width parser, Unicode normalization, " +
    "UID generation and opposition join. The raw duplicate count compares bytes. " +
    "The additional collapse count includes any collisions in the 72-bit UID.", "",
    "Each engine is checked against the complete input UID set in batches of 5,000. " +
    "At FULL there are at most 194 keyed lookup batches, with " + scaleIdPageMs / 1000 +
    " s per batch and " + scaleIdScanMs / 1000 + " s total per engine including refresh and stable counts. " +
    "Each found document must carry the requested UID. The number found is the intersection with the input. " +
    "Subtract it from the input and engine totals to count missing and unexpected identifiers. " +
    "Both checks together are capped at " + 2 * scaleIdScanMs / 60000 +
    " min within the run supervisor's slot.", "");
  for (const p of indexPairs) {
    const number = (value) => value ?? "unknown";
    document.push("- Pass " + p.pass + ". Expected identifier coverage " +
      (p.agreement === true ? "complete" : p.agreement === false ? "incomplete" : "unknown") +
      ". Expected distinct records " + number(p.expectedRecords) +
      ". Recipe rows ES " + number(p.expectedRowsByEngine?.es) + ", surch " + number(p.expectedRowsByEngine?.surch) +
      ". Count shortfall ES " + number(p.missingRows?.es) + ", surch " + number(p.missingRows?.surch) +
      ". Expected IDs missing on ES " + number(p.missingIds?.es) +
      ", surch " + number(p.missingIds?.surch) +
      ". Unexpected IDs on ES " + number(p.unexpectedIds?.es) +
      ", surch " + number(p.unexpectedIds?.surch) + ".");
  }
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
      (p.scanElapsedMs !== null ? ". Identifier scan " + fixed(p.scanElapsedMs / 1000) + " s" : "") +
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
      const cell = (phase, format) => {
        const failed = surch429.find((s) => s.engine === engine && s.phase === phase);
        return failed ? "Failed (" + failed.reason + ")" : format(match(phase));
      };
      document.push("| " + [engine, cell("U", unitary), cell("M", unitary),
        cell("B", bulk), cell("M", bulk)].join(" | ") + " |");
    }
    const csvFailures = surch429.filter((s) => csvPhases.includes(s.phase));
    if (csv.length || csvFailures.length) document.push(csvTable(csvSummary, csvFailures));
    if (Object.values(csvDecisions).some(({ surch }) => surch?.status === "compared")) {
      document.push("", "### CSV rows with different backend results or shared engine scores", "",
        "Candidate counts cover the returned search page. Gaps are signed hundredths relative to the " +
        "backend pruning threshold. A dash means the gap was unavailable. The decision comes from " +
        "replaying the archived backend scorer on the original candidates after the timed leg.", "",
        "| Phase | Row ordinal | Backend differences | Search reply differences | Selected ES / surch | Candidates ES / surch / shared | Same candidate members | Same shared order | Engine score differences (surch minus ES) | Decision | ES gap | surch gap |",
        "|---|---:|---|---|---|---|---|---|---:|---|---:|---:|");
      for (const [phase, { surch: comparison }] of Object.entries(csvDecisions)) {
        if (comparison?.status !== "compared") continue;
        for (const row of comparison.rows) {
          const { candidates: c, selected, gapHundredths: gap } = row;
          document.push("| " + [phase, row.ordinal, row.changed.join(", ") || "—", row.searchChanged.join(", ") || "none",
            (selected.es ?? "—") + " / " + (selected.surch ?? "—"),
            [c.es, c.surch, c.shared].join(" / "), c.sameMembers ? "yes" : "no",
            c.sameSharedOrder ? "yes" : "no", row.engineScoreDeltas?.map((delta) => delta ?? "unknown").join(", ") || "—",
            row.decision.join(", "), gap.es ?? "—", gap.surch ?? "—"].join(" | ") + " |");
        }
      }
      document.push("");
      for (const [phase, { surch: comparison }] of Object.entries(csvDecisions))
        if (comparison?.status === "compared") document.push("- " + phase + " compared " + comparison.compared +
          " rows. Different backend results for " + (comparison.backendDifferences ?? comparison.rows.length) +
          ". Scoring replay failed for " + comparison.unreproduced + ". Same submitted search requests " +
          (comparison.sameRequests ? "yes" : "no") + "." +
          (comparison.matched ? " Rows matched on ES " + comparison.matched.es +
            ", surch " + comparison.matched.surch + "." : ""));
    }
    for (const [phase, sides] of Object.entries(csvDecisions)) {
      for (const [engine, decision] of Object.entries(sides)) {
        const checks = new Map();
        for (const { at, reason, ordinal } of decision.issues ?? []) {
          const key = reason + " at " + at;
          if (!checks.has(key)) checks.set(key, []);
          checks.get(key).push(ordinal);
        }
        for (const [key, ordinals] of checks) document.push(
          "- " + phase + " " + engine + " " + key + ". Row ordinals " + ordinals.join(", ") + ".");
      }
    }
    if (Object.keys(csvDifferenceFields).length) {
      document.push("", "CSV cross-engine differences by field. Each reply can contribute to several counts.", "",
        "| Phase | Total | Relation | Members | Order | Scores | Sort | Representation |",
        "|---|---:|---:|---:|---:|---:|---:|---:|");
      for (const [phase, fields] of Object.entries(csvDifferenceFields))
        document.push("| " + [phase, fields.total, fields.relation, fields.members, fields.order,
          fields.scores, fields.sort, fields.representation].join(" | ") + " |");
    }
    if (csvAllScoreRows.length) {
      document.push("", "### Raw CSV probe score differences", "",
        "| Row ordinal | Engine score differences (surch minus ES) | B matched on one side | M matched on one side |",
        "|---:|---:|---|---|");
      for (const { ordinal, deltas, matchOnOneSide } of csvAllScoreRows)
        document.push("| " + [ordinal, deltas.map((delta) => delta ?? "unknown").join(", "),
          matchOnOneSide.B ?? "unknown", matchOnOneSide.M ?? "unknown"].join(" | ") + " |");
    }
    const esCount = wide.find((r) => r.phase === "wideCount" && r.engine === "es");
    const esCity = wide.find((r) => r.phase === "wideCity" && r.engine === "es");
    const wideFailures = surch429.filter((s) => widePhases.includes(s.phase));
    if (wide.length || wideFailures.length) document.push(wideTable({
      results: wide, differences: wideDiff, cacheHits: wideCache,
      exactCityCount: esCount && esCount.matchingDocuments === esCity?.matchingDocuments ? esCity.buckets : null,
    }, wideFailures));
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
    [s.pass ?? "—", s.engine, s.phase, s.status, s.reason +
      (s.diagnosis?.file ? " [" + s.diagnosis.file + ":" + s.diagnosis.line + "]" : "")].join(" | ") + " |");
  save(dir, "resources.md", document.join("\n") + "\n");
  save(dir, "resources.json", JSON.stringify({
    profile: "scale", ...config, inputLines: raw?.inputRows ?? lines, input: input ?? raw,
    indexedRecords: agreement ? counts[0] : null,
    stop: stopReason, teardown, cleanup, indexPairs, passes, results, csv, csvSummary, csvDecisions, wide, wideDifferences: wideDiff, states,
  }) + "\n");
  return Boolean(stopReason || states.some((s) => s.status !== "measured"));
}
