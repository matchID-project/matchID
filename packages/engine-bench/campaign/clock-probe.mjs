// Bounds the clock error of one full builder against the driver, and writes the
// bound with its raw samples into that builder's own build plan.
import { execFile } from 'node:child_process';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { P, check, digest, hash, sha } from './reframe.mjs';
// Watchdog of a full build in seconds, as `allowance()` in monthly.mjs.
const recipe = 840;
// First request to last reply, in ms. The freshness limit is read after the last
// reply, so an unbounded probe could hide a first row of any age.
export const span = 30_000;
// Emitter only, in ms. A hung driver costs at most `probe`, whatever it does.
export const limits = { exchange: 3_000, probe: 15_000 };
const interval = 100;
// Seconds the listener lives. It has no T0, so the bound must hold for any start
// from T0 to the 295 s readiness cap. It then covers the whole window, up to
// 04:50, and stops at 09:55 at the latest. The first serving leg starts at
// 16:00, so no serving measurement ever shares the driver with this listener.
export const life = P.PASS.serve.boot;
// Files of the TLS directory, without `.pem`. The server names are those that
// `listen()` in attempts.mjs reads on the serving host. The driver plays both
// roles: client of the serving host on 9443, server of the builders here. Its
// two key pairs therefore have distinct names in one directory.
//   serving host  ca, server, key
//   builder       ca, client, client-key
//   driver        ca, server, key, client, client-key
// Every client certificate carries the run id as its CN.
export const PEM = {
  ca: 'ca',
  server: { cert: 'server', key: 'key' },
  client: { cert: 'client', key: 'client-key' },
};
const directory = () => process.env.REFRAME_TLS || '/run/tls';
function credentials(role, dir) {
  const load = (name) => readFileSync(dir + '/' + name + '.pem');
  return {
    ca: load(PEM.ca),
    cert: load(PEM[role].cert),
    key: load(PEM[role].key),
  };
}
// CLOCK_MONOTONIC in seconds. It has one origin per boot, shared by every
// process, unlike performance.now().
export const seconds = () => Number(process.hrtime.bigint()) / 1e9;
export const bootId = () =>
  sha(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
// Reads the kernel's STA_UNSYNC flag, and nothing else. It rejects a host that
// no daemon synchronizes. It does not bound the remaining offset: a daemon that
// is still slewing two seconds away also answers yes. The assumption that the
// driver is within 0.15 s of its source (A2) is therefore accepted, not checked,
// and only because the strict claim is informational.
export const synchronized = () =>
  new Promise((done) => {
    execFile(
      '/usr/bin/timedatectl',
      ['show', '-p', 'NTPSynchronized'],
      { timeout: 2_000, killSignal: 'SIGKILL' },
      (error, out) =>
        done(!error && String(out).trim() === 'NTPSynchronized=yes'),
    );
  });
// Seconds. A row [t1, t2, t3, t4] in ms has
//   offset = ((t2 - t1) + (t3 - t4)) / 2 and rtt = (t4 - t1) - (t3 - t2),
// and |offset| + rtt / 2 is exactly max(t2 - t1, t4 - t3). One more ms covers
// the truncation of Date.now(). The drift reserve runs from the probe to the
// trigger on two clocks, then through the recipe on one. Everything stays in
// integer ms until the single division.
export function bound(samples, { age, ppm } = P.clock) {
  const reserve = (ppm * (2 * age + recipe)) / 1000;
  let worst = -Infinity;
  for (const [t1, t2, t3, t4] of samples)
    worst = Math.max(worst, Math.max(t2 - t1, t4 - t3) + 1);
  return (worst + reserve) / 1000;
}
const proof = ({ run, builder, reference, takenAt, samples }) =>
  digest(['clock-1', run, builder, reference, takenAt, samples]);
export const record = (x) => ({
  error: bound(x.samples),
  proof: proof(x),
  run: x.run,
  builder: x.builder,
  reference: x.reference,
  takenAt: x.takenAt,
  samples: x.samples,
});
// An index loop, because every() skips the holes of a sparse array.
function measured(samples) {
  const n = P.clock.samples;
  if (!Array.isArray(samples) || samples.length !== n) return false;
  let end = 0;
  for (let i = 0; i < n; i++) {
    const row = samples[i];
    if (!Array.isArray(row) || row.length !== 4) return false;
    for (let j = 0; j < 4; j++)
      if (!Number.isSafeInteger(row[j]) || row[j] < 0) return false;
    const [t1, t2, t3, t4] = row;
    if (t1 < end || t4 < t1 || t3 < t2 || t4 - t1 - (t3 - t2) < -1)
      return false;
    end = t4;
  }
  return end - samples[0][0] <= span;
}
// The bound that the samples of a record prove, or null. It never throws, since
// the P4 wall is computed by the same caller. Types come before the digest:
// JSON.stringify() throws on a BigInt or on a cycle.
export function recompute(clock) {
  try {
    if (
      clock === null ||
      typeof clock !== 'object' ||
      Array.isArray(clock) ||
      !hash(clock.run) ||
      !hash(clock.builder) ||
      !hash(clock.reference) ||
      // One host cannot vouch for its own clock. This refuses `--local`.
      clock.builder === clock.reference ||
      !Number.isFinite(clock.takenAt) ||
      clock.takenAt < 0 ||
      !measured(clock.samples)
    )
      return null;
    const error = bound(clock.samples);
    return clock.error === error && clock.proof === proof(clock) ? error : null;
  } catch {
    return null;
  }
}
// The driver's listener. `secure: false` is only for `--local`, on loopback. It
// ends by itself after `lifetime` seconds, or on SIGTERM as in attempts.mjs.
export async function serve(
  port,
  {
    run = process.env.REFRAME_RUN,
    dir = directory(),
    host,
    secure = true,
    lifetime = life,
    boot = bootId(),
    synced = synchronized,
  } = {},
) {
  check(!secure || hash(run), 'run');
  // One kernel query a second at most, shared by every builder.
  let state;
  const kernel = () => {
    const at = seconds();
    if (!state || at - state.at >= 1) state = { at, value: synced() };
    return state.value;
  };
  const answer = async (req, res) => {
    const t2 = Date.now();
    if (
      req.method !== 'GET' ||
      req.url !== '/clock' ||
      (secure && req.socket.getPeerCertificate()?.subject?.CN !== run)
    ) {
      res.writeHead(403);
      return res.end();
    }
    // Time spent here lies between t2 and t3, so it is not in the bound.
    const synced = await kernel();
    res.end(JSON.stringify({ boot, synced, t2, t3: Date.now() }));
  };
  const server = secure
    ? https.createServer(
        {
          ...credentials('server', dir),
          requestCert: true,
          rejectUnauthorized: true,
        },
        answer,
      )
    : http.createServer(answer);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const timer = setTimeout(close, lifetime * 1000);
  function close() {
    clearTimeout(timer);
    for (const sig of ['SIGTERM', 'SIGINT']) process.off(sig, close);
    server.close();
    server.closeAllConnections();
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, close);
  return { server, port: server.address().port, close };
}
// The profile fixes the number of samples. No argument can lower it. The first
// request opens the connection and names the driver. It reads no clock, so no
// handshake enters a row and no measured row is ever dropped.
export async function probe(
  endpoint,
  {
    run = process.env.REFRAME_RUN,
    dir = directory(),
    secure = true,
    boot = bootId(),
    synced = synchronized,
    limit = limits,
  } = {},
) {
  check(hash(run), 'run');
  const url = new URL('/clock', endpoint),
    client = secure ? https : http;
  check(url.protocol === (secure ? 'https:' : 'http:'), 'endpoint');
  const agent = new client.Agent({
    keepAlive: true,
    maxSockets: 1,
    ...(secure ? credentials('client', dir) : {}),
  });
  // One expired exchange ends the probe, so both limits share one signal.
  const abort = new AbortController(),
    { signal } = abort,
    stop = () => abort.abort();
  const total = setTimeout(stop, limit.probe);
  const get = async () => {
    const timer = setTimeout(stop, limit.exchange);
    try {
      return await new Promise((resolve, reject) => {
        const t1 = Date.now();
        const req = client.get(url, { agent, signal }, async (res) => {
          const t4 = Date.now();
          try {
            let text = '';
            for await (const chunk of res) {
              text += chunk;
              check(text.length <= 1024, 'reply');
            }
            check(res.statusCode === 200, 'refused');
            resolve({ t1, t4, reused: req.reusedSocket, ...JSON.parse(text) });
          } catch (e) {
            reject(e);
          }
        });
        req.on('error', reject);
      });
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    check((await synced()) === true, 'builder clock');
    const { boot: reference, synced: ready } = await get();
    check(hash(reference) && ready === true, 'driver clock');
    const samples = [];
    while (samples.length < P.clock.samples) {
      await sleep(interval, undefined, { signal });
      const x = await get();
      check(
        x.reused === true && x.boot === reference && x.synced === true,
        'driver changed',
      );
      samples.push([x.t1, x.t2, x.t3, x.t4]);
    }
    return record({
      run,
      builder: boot,
      reference,
      takenAt: seconds(),
      samples,
    });
  } finally {
    clearTimeout(total);
    agent.destroy();
  }
}
// Writes the completed plan to a new file, or nothing. The link is atomic and
// refuses an existing name.
export async function complete(planFile, endpoint, out, options) {
  const plan = JSON.parse(readFileSync(planFile));
  check(plan?.constructor === Object, 'plan');
  const clock = await probe(endpoint, options);
  check(recompute(clock) !== null, 'record');
  const draft = out + '.' + process.pid;
  try {
    writeFileSync(draft, JSON.stringify({ ...plan, clock }), {
      flag: 'wx',
      mode: 0o600,
    });
    linkSync(draft, out);
  } finally {
    rmSync(draft, { force: true });
  }
  return clock;
}
// Phase 0 rehearsal on one host. Both ends read one clock, so zero must lie in
// every interval. Its record names one boot twice and proves nothing.
export async function local(options = {}) {
  const host = '127.0.0.1',
    { port, close } = await serve(0, { secure: false, host, ...options });
  try {
    const clock = await probe('http://' + host + ':' + port, {
      secure: false,
      run: digest('local'),
      ...options,
    });
    check(
      clock.samples.every(([t1, t2, t3, t4]) => t1 <= t2 && t3 <= t4),
      'zero outside',
    );
    return clock;
  } finally {
    close();
  }
}
export const usage = `Usage:
  clock-probe.mjs --serve <port>                          driver
  clock-probe.mjs --probe <plan.json> <endpoint> <out.json>  S-A S-B S-C E-new
  clock-probe.mjs --local                                 phase 0, one host

--serve and --probe need REFRAME_RUN and the TLS files in /run/tls, or in
REFRAME_TLS. <endpoint> is https://<driver>:<port>.

When to probe, from T0:
  - After staging, and never before 01:05. A record expires ${P.clock.age} s after its
    last reply and S-C triggers at 06:00. A probe that
    ends at 00:59 is too old for S-C. The clock then gives no bound.
  - Start by 04:35. A probe ends within ${limits.probe / 1000} s, even with a hung driver.
  - Before the page-cache drop. A failed probe may be run again until then.
A failed probe exits 2 and writes nothing. It never gates readiness and never
delays a trigger: the build keeps its static plan and strict gain stays OPEN.

--serve ends by itself after ${life} s, or on SIGTERM.
`;
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === '--help') process.stdout.write(usage);
    else if (mode === '--serve') {
      check(args.length === 1 && /^\d{1,5}$/.test(args[0]), 'usage');
      const { port } = await serve(Number(args[0]));
      console.log(JSON.stringify({ clock: 'listening', port }));
    } else if (mode === '--probe') {
      check(args.length === 3, 'usage');
      const { error, takenAt } = await complete(...args);
      console.log(JSON.stringify({ clock: 'recorded', error, takenAt }));
    } else {
      check(mode === '--local' && !args.length, 'usage');
      const { error, samples } = await local();
      console.log(
        JSON.stringify({ clock: 'local', error, samples: samples.length }),
      );
    }
  } catch {
    console.error('Clock probe failed');
    process.exitCode = 2;
  }
}
