import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  // Include staged archives, private input, merge space, and up to three
  // copies for the serving engine plus the other engine's unopened index.
  return {
    disk: (step === "small" ? 2 : indexOnly ? 4 : 6) * GiB,
    memory: 10.5 * GiB,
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

function cleanupDocker(dir) {
  const tag = receipt(join(dir, "run-label.txt"));
  const teardown = join(dir, "teardown.txt");
  if (!tag || receipt(teardown) === "1") return;
  const docker = (...args) => {
    const result = spawnSync("docker", args, {
      encoding: "utf8", timeout: 4500, killSignal: "SIGKILL",
    });
    if (result.status !== 0) throw Error("Docker cleanup command failed");
    return result.stdout.trim().split(/\s+/).filter(Boolean);
  };
  let cleaned = false;
  try {
    if (!/^bench-[a-f0-9-]{36}$/.test(tag)) throw Error("invalid cleanup label");
    const filter = ["--filter", "label=matchid.rehearsal=" + tag];
    for (const [list, remove] of [
      [["ps", "-aq"], ["rm", "-fv"]],
      [["volume", "ls", "-q"], ["volume", "rm"]],
      [["network", "ls", "-q"], ["network", "rm"]],
    ]) {
      const ids = docker(...list, ...filter);
      if (ids.length) docker(...remove, ...ids);
      if (docker(...list, ...filter).length) throw Error("Docker objects remain");
    }
    cleaned = true;
  } catch (error) {
    console.error(error.message);
  }
  writeFileSync(teardown, Number(cleaned) + "\n", { mode: 0o600 });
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
  const marker = join(root, "scale-stop");
  const child = spawn(command[0], command.slice(1), {
    detached: true, stdio: "inherit",
    env: { ...process.env, PAIR_SCALE_GUARD_PID: String(process.pid) },
  });
  let reason, escalation, escalated;
  const signalGroup = (signal) => {
    if (!child.pid) return false;
    try { return process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; return false; }
  };
  const stop = (why) => {
    if (reason) return;
    reason = why;
    signalGroup("SIGTERM");
    escalated = new Promise((resolve) => {
      escalation = setTimeout(() => { signalGroup("SIGKILL"); resolve(); }, 3000);
    });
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
      const hit = limit(capacities());
      if (hit) stop(hit + " below floor");
    } catch {
      stop("host resource check unavailable");
    }
  }, 1000);
  let code;
  try {
    [code] = await once(child, "exit");
    if (escalated && signalGroup(0)) await escalated;
  } finally {
    clearInterval(timer);
    clearTimeout(slot);
    clearTimeout(escalation);
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt).off("SIGUSR1", breach);
  }
  // Private evidence is also generated for an interrupted or refused run.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  reason = receipt(marker) ?? reason;
  if (reason) writeFileSync(join(dir, "stop.txt"), reason + "\n", { mode: 0o600 });
  cleanupDocker(dir);
  for (const path of ["stage", "scratch", "run/paired/input", "scale-stop"])
    rmSync(join(root, path), { recursive: true, force: true });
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
      const breached = limit(host);
      if (breached) {
        process.exitCode = 12;
        writeFileSync(join(process.env.BENCH_ROOT, "scale-stop"), breached + " below floor\n", { mode: 0o600 });
        process.kill(Number(process.env.PAIR_SCALE_GUARD_PID), "SIGUSR1");
      }
      if (hit) throw Error(hit + " would cross its floor (free " + Math.floor(host.disk / MiB) +
        " MiB, available " + Math.floor(host.memory / MiB) + " MiB" +
        (mode === "admit" ? ", estimated additional " + reserve.disk / MiB +
          " MiB disk and " + reserve.memory / MiB + " MiB memory" : "") + ")");
    } else if (mode === "run") process.exitCode = await supervise(args[0], args.slice(1));
    else throw Error("unknown guard mode");
  } catch (error) {
    console.error("scale guard: " + error.message);
    process.exitCode ||= 1;
  }
}
