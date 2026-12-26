import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const MiB = 1048576;
const GiB = 1024 * MiB;
export const floors = { disk: 47500 * MiB, memory: 6000000000 };

export function capacities() {
  const root = statfsSync("/");
  const memory = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
  if (!memory) throw Error("host MemAvailable unavailable");
  return { disk: root.bavail * root.bsize, memory: Number(memory[1]) * 1024 };
}

export function limit(host, reserve = {}) {
  return Object.keys(floors)
    .filter((key) => !(host[key] >= floors[key] + (reserve[key] ?? 0)))
    .map((key) => key === "disk" ? "free disk on /" : "host MemAvailable")
    .join(" and ");
}

export function estimate(step, indexOnly) {
  if (step !== "small" && step !== "full") throw Error("invalid scale step");
  // Include staged archives, private input, merge space, and concurrent data,
  // snapshot and restored copies. Index-only reuses the space between passes.
  return {
    disk: (step === "small" ? 2 : indexOnly ? 4 : 6) * GiB,
    memory: 9.5 * GiB,
  };
}

export function progress(...phase) {
  const { disk, memory } = capacities();
  console.error(phase.join(" ") + " | / free " + Math.floor(disk / MiB) +
    " MiB | MemAvailable " + Math.floor(memory / MiB) + " MiB");
}

async function supervise(root, command) {
  const minutes = Number(process.env.PAIR_SCALE_MAX_MINUTES ?? 60);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60)
    throw Error("PAIR_SCALE_MAX_MINUTES must be greater than 0 and at most 60");
  const config = {
    step: process.env.PAIR_SCALE_STEP,
    repeats: Number(process.env.PAIR_SCALE_REPEATS),
    indexOnly: process.env.PAIR_SCALE_INDEX_ONLY === "1",
    surch: process.env.PAIR_SURCH_IMAGE_ID,
    surchRevision: process.env.PAIR_SURCH_REVISION,
  };
  const dir = join(root, "run/paired/evidence");
  const started = performance.now();
  const child = spawn(command[0], command.slice(1), {
    detached: true, stdio: "inherit",
    env: { ...process.env, PAIR_SCALE_GUARD_PID: String(process.pid) },
  });
  let reason;
  const stop = (why) => {
    if (reason) return;
    reason = why;
    // Kill in-flight host work too. The runner keeps the lock through its
    // EXIT trap, which only removes Docker objects under this run label.
    try { process.kill(-child.pid, "SIGTERM"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    console.error("scale stopped: " + reason);
  };
  const interrupt = () => stop("operator interrupt");
  process.on("SIGINT", interrupt).on("SIGTERM", interrupt);
  const timer = setInterval(() => {
    try {
      const hit = limit(capacities());
      if (hit) stop(hit + " below floor");
      else if (performance.now() - started >= minutes * 60000) stop("slot deadline");
    } catch {
      stop("host resource check unavailable");
    }
  }, 1000);
  let code;
  try {
    [code] = await once(child, "exit");
  } finally {
    clearInterval(timer);
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
  }
  // Private evidence is also generated for an interrupted or refused run.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(join(root, "stage"), { recursive: true, force: true });
  if (reason) appendFileSync(join(dir, "stop.txt"), reason + "\n", { mode: 0o600 });
  const { scaleReport } = await import("./scale-report.mjs");
  const incomplete = scaleReport(dir, config, reason ?? (code === 0 ? null : "runner exited early"));
  return reason ? 12 : code || (incomplete ? 10 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === "progress") progress(...args);
    else if (mode === "check" || mode === "admit") {
      const host = capacities();
      const reserve = mode === "admit"
        ? estimate(process.env.PAIR_SCALE_STEP, process.env.PAIR_SCALE_INDEX_ONLY === "1")
        : {};
      const hit = limit(host, reserve);
      if (hit && mode === "check") {
        const dir = join(process.env.BENCH_ROOT, "run/paired/evidence");
        try { appendFileSync(join(dir, "stop.txt"), hit + " below floor\n", { mode: 0o600 }); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      if (hit) throw Error(hit + " would cross its floor (free " + Math.floor(host.disk / MiB) +
        " MiB, available " + Math.floor(host.memory / MiB) + " MiB" +
        (mode === "admit" ? ", estimated additional " + reserve.disk / MiB +
          " MiB disk and " + reserve.memory / MiB + " MiB memory" : "") + ")");
    } else if (mode === "run") process.exitCode = await supervise(args[0], args.slice(1));
    else throw Error("unknown guard mode");
  } catch (error) {
    console.error("scale guard: " + error.message);
    process.exitCode = 1;
  }
}
