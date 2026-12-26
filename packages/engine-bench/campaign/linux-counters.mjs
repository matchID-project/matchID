// Host only. Resolve the immutable container ID once, outside every timed leg.
// Do not expose the daemon socket or host /proc inside a measured container.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { check } from './reframe.mjs';

const read = (p) => readFileSync(p, 'utf8').trim();
const now = () => Number(process.hrtime.bigint()) / 1e9;
function docker(...args) {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (error) {
    error.meterOperation = 'docker inspect';
    throw error;
  }
}

export function cgroupPath(id, root = '/sys/fs/cgroup') {
  check(/^[0-9a-f]{64}$/.test(id));
  const candidates = [
    'kiri/' + id,
    'docker/' + id,
    'system.slice/docker-' + id + '.scope',
  ];
  const dirs = candidates
    .map((p) => root + '/' + p)
    .filter((p) => existsSync(p + '/cpu.stat'));
  check(dirs.length === 1, 'cgroup lookup');
  return dirs[0];
}

function inspectRole(tag, role) {
  return docker(
    'inspect',
    '-f',
    '{{.Id}} {{index .Config.Labels "matchid.rehearsal"}} {{.RestartCount}} {{.State.Running}} {{.State.OOMKilled}} {{.State.StartedAt}}',
    tag + '-' + role,
  );
}

export const engineFaultReasons = [
  'engine stopped',
  'engine OOM killed',
  'engine restarted',
  'engine used swap',
  'engine OOM',
];

export function probeEngineState(line, tag, baseline) {
  const [id, label, restarts, running, killed, started] = line.split(' ');
  check(
    /^[a-f0-9]{64}$/.test(id) && label === tag && /^\d+$/.test(restarts) &&
      [running, killed].every((flag) => ['true', 'false'].includes(flag)) &&
      Number.isFinite(Date.parse(started)),
    'container state',
  );
  const identity = id + ' ' + started;
  const reason = killed === 'true' ? 'engine OOM killed'
    : restarts !== '0' || (baseline && identity !== baseline) ? 'engine restarted'
    : running === 'false' ? 'engine stopped'
    : null;
  return { id, identity, reason };
}

export function probeEngineBaseline(tag) {
  const { id, identity, reason } = probeEngineState(inspectRole(tag, 'engine'), tag);
  check(!reason, 'container state');
  checkProbeEngineMemory(cgroupPath(id), true);
  return identity;
}

class ProbeEngineFault extends Error {}

export function probeEngineFaultReason(error) {
  return error instanceof ProbeEngineFault ? error.message : null;
}

export function inspectProbeEngineFault(tag, baseline) {
  const inspect = () => probeEngineState(inspectRole(tag, 'engine'), tag, baseline);
  const { id, reason } = inspect();
  if (reason) return reason;
  try {
    checkProbeEngineMemory(cgroupPath(id), true);
    return null;
  } catch (error) {
    const fault = probeEngineFaultReason(error) ?? inspect().reason;
    if (fault) return fault;
    throw error;
  }
}

export function resolveRole(tag, role, baseline) {
  const inspect = () => {
    const line = inspectRole(tag, role);
    if (baseline) {
      const { reason } = probeEngineState(line, tag, baseline);
      if (reason) throw new ProbeEngineFault(reason);
    }
    return line;
  };
  const line = inspect();
  const [id, label, restarts, running, killed] = line.split(' ');
  check(label === tag && restarts === '0' && running === 'true' && killed === 'false', 'container state');
  const dir = cgroupPath(id),
    inode = statSync(dir).ino;
  return {
    id,
    dir,
    probeEngine: Boolean(baseline),
    verify() {
      check(
        inspect() === line && statSync(dir).ino === inode,
        'container changed',
      );
    },
  };
}

function bytes(s) {
  check(/^\d+$/.test(s) && Number.isSafeInteger(+s), 'counter unavailable');
  return +s;
}

function fields(text) {
  return Object.fromEntries(text.split('\n').map((line) => line.split(/\s+/)));
}

function checkProbeMemoryEvents(swap, events) {
  if (bytes(events.oom_kill) > 0) throw new ProbeEngineFault('engine OOM killed');
  if (bytes(events.oom) > 0) throw new ProbeEngineFault('engine OOM');
  if (swap > 0) throw new ProbeEngineFault('engine used swap');
}

export function checkProbeEngineMemory(dir, includePeak = false) {
  const swap = bytes(read(dir + '/memory.swap.current'));
  const peakPath = dir + '/memory.swap.peak';
  const peak = includePeak && existsSync(peakPath) ? bytes(read(peakPath)) : 0;
  checkProbeMemoryEvents(Math.max(swap, peak), fields(read(dir + '/memory.events')));
}

// A PID namespace can hide the daemon's PIDs (including cgroup.procs = 0).
// Docker filters ps by the PID column. Drop that column before saving anything.
const exec = promisify(execFile);
async function dockerTop(...args) {
  try {
    const { stdout } = await exec('docker', args, {
      timeout: 1250,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    });
    return stdout;
  } catch (error) {
    error.meterOperation = 'docker top';
    throw error;
  }
}
export async function resident({ dir, id }, proc = '/proc', top = dockerTop) {
  const pids = read(dir + '/cgroup.procs').split(/\s+/);
  if (pids.every((p) => /^[1-9]\d*$/.test(p))) {
    let total = 0;
    for (const pid of pids) {
      try {
        const match = read(proc + '/' + pid + '/status').match(
          /^VmRSS:\s+(\d+)\s+kB$/m,
        );
        if (match) total += bytes(match[1]) * 1024;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (total) return { rss: total, rssSource: 'proc' };
  }
  const [title, ...rows] = (await top('top', id, '-eo', 'pid,rss'))
    .trim()
    .split('\n');
  check(
    /^PID\s+RSS$/.test(title.trim()) && rows.length,
    'process RSS unavailable',
  );
  const rss = rows.reduce(
    (sum, v) => sum + bytes(/^\d+\s+(\d+)$/.exec(v.trim())?.[1]) * 1024,
    0,
  );
  check(rss > 0, 'empty process list');
  return { rss, rssSource: 'docker-top' };
}

export function memoryPoint({ dir, probeEngine }) {
  const at = now(),
    cpu = process.cpuUsage();
  const memory = bytes(read(dir + '/memory.current'));
  if (probeEngine) checkProbeEngineMemory(dir);
  const cost = process.cpuUsage(cpu);
  return {
    at,
    memory,
    sampleMs: (now() - at) * 1000,
    samplerCpuUs: cost.user + cost.system,
  };
}

export function counters({ dir, id, probeEngine }) {
  const file = (name) => read(dir + '/' + name);
  const at = now();
  const cpu = fields(file('cpu.stat'));
  const memory = bytes(file('memory.current'));
  const peak = bytes(file('memory.peak'));
  const stat = fields(file('memory.stat'));
  const events = fields(file('memory.events'));
  const quota = file('cpu.max'),
    limit = file('memory.max');
  check(/^(max|\d+) \d+$/.test(quota), 'invalid CPU quota');
  // A delegated group can have CPU and memory controllers without io.
  const io = existsSync(dir + '/io.stat')
    ? [...file('io.stat').matchAll(/\b[wr]bytes=(\d+)/g)].reduce(
        (n, m) => n + bytes(m[1]),
        0,
      )
    : null;
  const psi = bytes(file('memory.pressure').match(/^full .*total=(\d+)/m)?.[1]);
  const swap = bytes(file('memory.swap.current'));
  const oom = bytes(events.oom) + bytes(events.oom_kill);
  if (probeEngine) checkProbeMemoryEvents(swap, events);
  check(swap === 0 && oom === 0, 'swap or OOM');
  return {
    id,
    at,
    quota,
    limit: limit === 'max' ? limit : bytes(limit),
    cpuUs: bytes(cpu.usage_usec),
    throttled: bytes(cpu.throttled_usec),
    periods: bytes(cpu.nr_periods),
    throttledPeriods: bytes(cpu.nr_throttled),
    memory,
    peak,
    anon: bytes(stat.anon),
    file: bytes(stat.file),
    faults: bytes(stat.pgmajfault),
    io,
    psi,
    swap,
    oom,
  };
}

function host() {
  const ticks = read('/proc/stat')
    .split('\n')[0]
    .split(/\s+/)
    .slice(1, 9)
    .map(bytes);
  const mem = fields(read('/proc/meminfo'));
  return {
    ticks: ticks.reduce((s, n) => s + n, 0),
    stealTicks: ticks[7],
    available: bytes(mem['MemAvailable:']) * 1024,
    swapUsed: (bytes(mem['SwapTotal:']) - bytes(mem['SwapFree:'])) * 1024,
  };
}

export async function capture(groups, first, readResident = resident) {
  const started = now();
  const cpu = process.cpuUsage();
  const roles = Object.keys(groups);
  const values = {};
  // Concurrent bounded fallbacks leave the fast memory timer free to run.
  const getRss = async () =>
    Object.fromEntries(
      await Promise.all(
        roles.map(async (k) => [k, await readResident(groups[k])]),
      ),
    );
  // Keep engine CPU boundaries innermost even with the slower RSS fallback.
  const before = first && (await getRss());
  const system = first && host();
  for (const role of first ? [...roles].reverse() : roles)
    values[role] = counters(groups[role]);
  const rss = before || (await getRss());
  for (const role of roles) Object.assign(values[role], rss[role]);
  const machine = system || host();
  const cost = process.cpuUsage(cpu);
  return {
    t: values.engine.at,
    ...machine,
    ...values,
    sampleMs: (now() - started) * 1000,
    samplerCpuUs: cost.user + cost.system,
  };
}
