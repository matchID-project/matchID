import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const MiB = 1048576;
const GiB = 1024 * MiB;
export const floors = { disk: 47500 * MiB, memory: 6000000000 };
// Conductor decision 2026-12-27 (swarm-approved): local small trial only;
// medium/full, rented machines and production keep the 47,500 MiB floor.
const smallDiskFloor = 44032 * MiB;
// At 100,000 records, ES used 143,626,240 bytes and surch 62,431,232 bytes.
// Assuming linear growth and index-sized snapshot and restored copies, the ES
// restore peak at 300,000 is 3 * (3 * 143626240 + 62431232), or 1,411 MiB.
// Use the full run's rounded 646 MiB staging and input estimate as the medium
// run-file allowance, including receipts. This leaves about 1,015 MiB for
// merges and filesystem variation. Revisit after measuring the small peak.
const mediumDiskReserve = 3 * GiB;
// The scale recipe overlaps several transforms and writers at larger inputs.
// Reserve their memory in admission before either engine starts.
const dataprepGiB = { small: 4, medium: 7, full: 10 };

export function capacities() {
  const root = statfsSync("/");
  const memory = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  if (!memory) throw Error("host MemAvailable unavailable");
  return { disk: root.bavail * root.bsize, memory: Number(memory[1]) * 1024 };
}

export function limit(host, reserve = {}, step) {
  const diskFloor = step === "small" ? smallDiskFloor : floors.disk;
  return Object.keys(floors)
    .filter((key) => !(host[key] >= (key === "disk" ? diskFloor : floors[key]) + (reserve[key] ?? 0)))
    .map((key) => key === "disk" ? "free disk on /" : "host MemAvailable")
    .join(" and ");
}

export function estimate(step, indexOnly) {
  if (step !== "small" && step !== "medium" && step !== "full") throw Error("invalid scale step");
  // Include staged archives, private input, merge space, and up to three
  // copies for the serving engine plus the other engine's unopened index.
  return {
    disk: step === "medium" ? mediumDiskReserve : (step === "small" ? 2 : indexOnly ? 4 : 6) * GiB,
    // Reserve both engine and driver caps and 0.5 GiB for host-side work.
    memory: (dataprepGiB[step] + 6.5) * GiB,
  };
}

export function progress(...phase) {
  const { disk, memory } = capacities();
  console.error(phase.join(" ") + " | / free " + Math.floor(disk / MiB) +
    " MiB | MemAvailable " + Math.floor(memory / MiB) + " MiB");
}

function receipt(path) {
  try { return readFileSync(path, "utf8").trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

const cleanupBudgetMs = 30000;
const cleanupGraceMs = cleanupBudgetMs + 10000;

async function cleanupDocker(dir, recheck = false) {
  const tag = receipt(join(dir, "run-label.txt"));
  const teardown = join(dir, "teardown.txt");
  if (!tag) return true;
  if (!recheck && receipt(teardown) === "1") return true;
  const deadline = performance.now() + cleanupBudgetMs;
  const objects = [
    ["containers", ["ps", "-aq"], ["rm", "-f"]],
    ["volumes", ["volume", "ls", "-q"], ["volume", "rm"]],
    ["networks", ["network", "ls", "-q"], ["network", "rm"]],
  ];
  const remaining = Object.fromEntries(objects.map(([kind]) => [kind, null]));
  const docker = (...args) => {
    const timeout = Math.min(8000, Math.floor(deadline - performance.now()));
    if (timeout <= 0) return null;
    const result = spawnSync("docker", args, {
      encoding: "utf8", timeout, killSignal: "SIGKILL",
    });
    return result.status === 0 ? result.stdout.trim().split(/\s+/).filter(Boolean) : null;
  };
  let cleaned = false;
  if (/^bench-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tag)) {
    const filter = ["--filter", "label=matchid.rehearsal=" + tag];
    for (let attempt = 0; attempt < 3 && performance.now() < deadline; attempt++) {
      for (const [, list, remove] of objects) {
        const ids = docker(...list, ...filter);
        if (ids?.length) docker(...remove, "--", ...ids);
      }
      // On interruption, allow a Docker create already accepted by the daemon
      // to settle before trusting even an empty list.
      if (recheck || attempt > 0) await sleep(Math.max(0, Math.min(1000, deadline - performance.now())));
      for (const [kind, list] of objects)
        remaining[kind] = docker(...list, ...filter)?.length ?? null;
      cleaned = Object.values(remaining).every((count) => count === 0);
      if (cleaned) break;
    }
  }
  if (!cleaned) console.error("could not clear all run-labelled Docker objects");
  writeFileSync(join(dir, "cleanup.json"), JSON.stringify(remaining) + "\n", { mode: 0o600 });
  writeFileSync(teardown, Number(cleaned) + "\n", { mode: 0o600 });
  return cleaned;
}

async function supervise(root, command) {
  const minutes = Number(process.env.PAIR_SCALE_MAX_MINUTES ?? 60);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60)
    throw Error("PAIR_SCALE_MAX_MINUTES must be greater than 0 and at most 60");
  const config = {
    step: process.env.PAIR_SCALE_STEP,
    repeats: Number(process.env.PAIR_SCALE_REPEATS),
    indexOnly: process.env.PAIR_SCALE_INDEX_ONLY === "1",
    dataprepLimitGiB: dataprepGiB[process.env.PAIR_SCALE_STEP],
    surch: process.env.PAIR_SURCH_IMAGE_ID,
    surchRevision: process.env.PAIR_SURCH_REVISION,
  };
  const dir = join(root, "run/paired/evidence");
  const marker = join(root, "scale-stop");
  const child = spawn(command[0], command.slice(1), {
    detached: true, stdio: "inherit",
    env: { ...process.env, PAIR_SCALE_GUARD_PID: String(process.pid) },
  });
  let reason, escalation, escalated, runnerExited;
  const signalGroup = (signal) => {
    if (!child.pid) return false;
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; return false; }
  };
  const stop = (why) => {
    if (reason) return;
    reason = why;
    if (!runnerExited) {
      signalGroup("SIGTERM");
      escalation = setTimeout(() => {
        signalGroup("SIGKILL");
        escalated = true;
      }, cleanupGraceMs);
    }
    console.error("scale stopped: " + reason);
  };
  const interrupt = () => stop("operator interrupt");
  const breach = () => {
    const hit = receipt(marker);
    if (hit) stop(hit);
  };
  process.on("SIGINT", interrupt).on("SIGTERM", interrupt).on("SIGUSR1", breach);
  const slot = setTimeout(() => stop("slot deadline"), minutes * 60000);
  const timer = setInterval(() => {
    try {
      breach();
      const hit = limit(capacities(), {}, config.step);
      if (hit) stop(hit + " below floor");
    } catch {
      stop("host resource check unavailable");
    }
  }, 1000);
  try {
    let code;
    try {
      [code] = await once(child, "exit");
      runnerExited = true;
      while (escalation && !escalated && signalGroup(0)) await sleep(100);
    } finally {
      clearInterval(timer);
      clearTimeout(slot);
      clearTimeout(escalation);
    }
    // Keep handling interrupts while final labelled cleanup and reporting run.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    reason = receipt(marker) || reason;
    await cleanupDocker(dir, Boolean(reason));
    if (reason) writeFileSync(join(dir, "stop.txt"), reason + "\n", { mode: 0o600 });
    for (const path of ["stage", "scratch", "run/paired/input", "scale-stop"])
      rmSync(join(root, path), { recursive: true, force: true });
    const { scaleReport } = await import("./scale-report.mjs");
    const incomplete = scaleReport(dir, config, reason ?? (code === 0 ? null : "runner exited early"));
    return reason ? 12 : code || (incomplete ? 10 : 0);
  } finally {
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt).off("SIGUSR1", breach);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === "progress") progress(...args);
    else if (mode === "dataprep-limit") {
      const cap = dataprepGiB[process.env.PAIR_SCALE_STEP];
      if (!Number.isInteger(cap)) throw Error("invalid scale step");
      console.log(cap + "g");
    } else if (mode === "check" || mode === "admit") {
      const host = capacities();
      const step = process.env.PAIR_SCALE_STEP;
      const reserve = mode === "admit"
        ? estimate(step, process.env.PAIR_SCALE_INDEX_ONLY === "1")
        : {};
      const hit = limit(host, reserve, step);
      const breached = limit(host, {}, step);
      if (breached) {
        process.exitCode = 12;
        writeFileSync(join(process.env.BENCH_ROOT, "scale-stop"), breached + " below floor\n", { mode: 0o600 });
        process.kill(Number(process.env.PAIR_SCALE_GUARD_PID), "SIGUSR1");
      }
      if (hit) throw Error(hit + " would cross its floor (free " + Math.floor(host.disk / MiB) +
        " MiB, available " + Math.floor(host.memory / MiB) + " MiB" +
        (mode === "admit" ? ", estimated additional " + reserve.disk / MiB +
          " MiB disk and " + reserve.memory / MiB + " MiB memory" : "") + ")");
    } else if (mode === "cleanup") process.exitCode = Number(!(await cleanupDocker(args[0], args[1] === "interrupted")));
    else if (mode === "run") process.exitCode = await supervise(args[0], args.slice(1));
    else throw Error("unknown guard mode");
  } catch (error) {
    console.error("scale guard: " + error.message);
    process.exitCode ||= 1;
  }
}
