import { driver, queues } from './load.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './load-window.mjs';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan } from './u100-plan.mjs';
import { P, digest, sha } from './reframe.mjs';
import { run } from './phase-0.mjs';
import { io as adapter } from './phase-adapter.fixture.mjs';
import { clock } from './clock.fixture.mjs';
const root = digest(1),
  work = plan(7, root),
  pins = Object.fromEntries(
    ['release', 'backend', 'mapping', 'ES', 'surch'].map((k) => [k, digest(k)]),
  );
pins.plan = digest(work);
const receipt = await run(adapter, pins),
  release = { pins, exclusions: [], receipt: receipt.id };
const drained = {
  upstream: 0,
  clients: 0,
  jobs: 0,
  retries: 0,
  cursors: 0,
  gaps: 0,
  errors: 0,
  misses: 0,
  reconciled: true,
  isolated: true,
};
const counters = {
  request_cache_hits: 4,
  query_cache_hits: 2,
  request_cache_enabled: false,
  query_cache_enabled: false,
};
// Wire times are relative to the phase origin, as overlap() expects.
// Service times are milliseconds. `batch` is the duration of one CSV chunk.
function host({ service = () => 5, batch = () => 4500, ...patch } = {}) {
  const c = clock();
  let cursor = 0,
    origin = 0;
  const log = [],
    io = {
      ...c,
      engine: 'es',
      index: 'deces-test',
      seed: driver,
      redis: queues,
      log,
      sent: [],
      signals: [],
      closed: [],
      uploads: 0,
      cache: () => log.push('cache') && counters,
      arm(phase) {
        origin = c.now();
        log.push('arm ' + phase);
      },
      paths: [],
      warm(path) {
        io.paths.push(path);
        return { ok: true, path };
      },
      direct: async (f, i, path) => {
        io.paths.push(path);
        await c.sleep(10);
        return { ok: true, cold: i === 0, path };
      },
      async request(call, id, signal) {
        const start = c.now() - origin;
        io.signals.push(signal);
        io.sent.push({ ordinal: call.ordinal, at: start, id });
        await c.sleep(service(call));
        return {
          ok: true,
          start: start + origin,
          end: c.now(),
          cursor:
            call.open || call.form === 'scroll' ? 'c' + ++cursor : undefined,
        };
      },
      close: (ids) => io.closed.push(...ids),
      async upload(rows, at) {
        io.uploads++;
        assert.equal(at, origin);
        assert.ok(rows.every((r) => r.lastName));
        const wire = [];
        for (let i = 0; i < 22; i++) {
          const start = c.now() - origin;
          await c.sleep(batch(i));
          wire.push({
            batch: i,
            chunk: String(i),
            index: io.index,
            items: 50,
            failed: 0,
            attempt: 1,
            start: start + origin,
            end: c.now(),
          });
        }
        return { wall: c.now() - origin, valid: 1100, parent: '0', wire };
      },
      drain: () => log.push('drain') && drained,
      seal: () => log.push('seal'),
      reset: () => log.push('reset'),
      fresh: () => log.push('fresh') > 0,
      cancel() {
        log.push('cancel');
        io.cancelled = c.now();
      },
      ...patch,
    };
  return io;
}
const interactive = (io, calls = work.calls) =>
  io.drive(m.interactive(io, calls, 0));
const block = (io) => io.drive(m.block(io, work, receipt, release));
const missed = (reasons) => (e) => {
  assert.equal(e.message, 'missed issue');
  assert.deepEqual(e.missed, reasons);
  return true;
};
const pair = (gap, change) => [
  { offset: 0, chain: 0, ordinal: 0, open: true },
  { offset: gap, chain: 0, ordinal: 1, form: 'scroll', ...change },
];
test('identical order and schedule whatever the service time', async () => {
  const runs = [];
  for (const service of [() => 5, () => 915, (c) => (c.open ? 5900 : 10)]) {
    const io = host({ service });
    const rows = await interactive(io);
    assert.equal(rows.length, 466);
    assert.ok(rows.every((r) => r.lag === 0));
    runs.push(io.sent.map(({ ordinal, at }) => [ordinal, at]));
  }
  assert.deepEqual(
    runs[0],
    work.calls.map((c) => [c.ordinal, c.offset]),
  );
  for (const r of runs) assert.deepEqual(r, runs[0]);
});
test('each continuation carries the live cursor of its own opener', async () => {
  const io = host({ service: () => 915 });
  const cursors = new Map();
  const request = io.request;
  io.request = async (c, id) => {
    const r = await request(c, id);
    if (c.form === 'scroll') assert.equal(id, cursors.get(c.chain));
    else if (c.chain !== undefined) cursors.set(c.chain, r.cursor);
    return r;
  };
  await interactive(io);
  assert.equal(cursors.size, 10);
  assert.equal(new Set(io.closed).size, 161);
});
test('a slow opener is a counted miss, never an orphan on the wire', async () => {
  const io = host({ service: () => 500 });
  await assert.rejects(
    interactive(io, [...pair(214), { offset: 300, ordinal: 2 }]),
    missed([{ ordinal: 1, reason: 'orphan' }]),
  );
  // Independent traffic still ran and the live cursor was closed.
  assert.deepEqual(
    io.sent.map((x) => x.ordinal),
    [0, 2],
  );
  assert.deepEqual(io.closed, ['c1']);
});
test('expired cursors are never sent', async () => {
  const io = host();
  await interactive(io, pair(59999));
  assert.equal(io.sent.length, 2);
  const late = host();
  await assert.rejects(
    interactive(late, pair(60005)),
    missed([{ ordinal: 1, reason: 'expired' }]),
  );
  assert.equal(late.sent.length, 1);
});
test('late dispatch counts from the schedule and stops at 100 s', async () => {
  const delayed = (ms) => {
    const io = host(),
      { until } = io;
    io.until = (t) => until(t + ms);
    return io;
  };
  const [row] = await interactive(delayed(300), [{ ordinal: 0, offset: 100 }]);
  assert.equal(row.lag, 300);
  assert.equal(row.client, 305);
  assert.equal(row.service, 5);
  const io = delayed(300);
  await assert.rejects(
    interactive(io, [
      { ordinal: 0, offset: 99699 },
      { ordinal: 1, offset: 99700 },
    ]),
    missed([{ ordinal: 1, reason: 'late' }]),
  );
  assert.equal(io.sent.length, 1);
});
test('the 32-call ceiling counts the excess', async () => {
  const io = host({ service: () => 9000 });
  const calls = Array.from({ length: 34 }, (_, ordinal) => ({
    ordinal,
    offset: ordinal,
  }));
  await assert.rejects(
    interactive(io, calls),
    missed([32, 33].map((ordinal) => ({ ordinal, reason: 'ceiling' }))),
  );
  assert.equal(io.sent.length, 32);
});
test('a response after the 10 s user deadline fails', async () => {
  const one = [{ ordinal: 0, offset: 0 }];
  await interactive(host({ service: () => 10000 }), one);
  await assert.rejects(interactive(host({ service: () => 10001 }), one));
});
test('genuine overlap', () => {
  for (const end of [1, 2])
    assert.equal(
      m.overlap([{ start: 0, end }], [{ start: 1, end: 3 }]).intersections,
      end - 1,
    );
});
test('block runs five phases with one upload per job', async () => {
  const io = host({ service: () => 915, batch: (i) => 1000 + 137 * i });
  const out = await block(io);
  assert.equal(io.uploads, 2);
  assert.equal(out.U.job, null);
  assert.equal(out.B.rows, null);
  assert.equal(out.U.rows.length, 466);
  assert.equal(out.M.rows.length, 466);
  // Nothing paces the job. Each chunk starts when the previous one ends.
  for (const { wire } of [out.B.job, out.M.job])
    wire.forEach((b, i) => {
      assert.equal(b.start, i ? wire[i - 1].end : 0);
      assert.equal(b.end - b.start, 1000 + 137 * i);
    });
  assert.ok(out.M.mix.intersections > 0);
  for (const phase of ['warm', 'U', 'B', 'M', 'panel'])
    assert.deepEqual(out[phase].cache, { before: counters, after: counters });
  assert.deepEqual(
    io.log,
    ['warm', 'U', 'B', 'M', 'panel'].flatMap((p) => [
      'arm ' + p,
      'cache',
      'drain',
      'cache',
      'seal',
      'reset',
      'fresh',
    ]),
  );
});
test('an early finish neither moves the next phase nor adds samples', async () => {
  const io = host({ batch: () => 100 }),
    starts = {};
  const { arm } = io;
  io.arm = (phase) => {
    starts[phase] = io.now();
    arm(phase);
  };
  const out = await block(io);
  assert.equal(out.M.job.wall, 2200);
  assert.equal(out.M.mix.sustained, false);
  assert.deepEqual(starts, {
    warm: 0,
    U: 50000,
    B: 180000,
    M: 350000,
    panel: 520000,
  });
  assert.equal(io.uploads, 2);
});
test('mixed traffic without wire intersection is refused', async () => {
  const io = host(),
    { upload } = io;
  io.upload = async (...args) => {
    const job = await upload(...args);
    if (io.uploads === 2)
      job.wire = job.wire.map((b, i) => ({
        ...b,
        start: 200000 + i,
        end: 200000 + i,
      }));
    return job;
  };
  await assert.rejects(block(io));
  assert.ok(io.log.includes('arm M') && !io.log.includes('arm panel'));
});
test('a job past 150 s or with a retried chunk stops the block', async () => {
  for (const patch of [
    { batch: () => 6819 },
    {
      upload: () => ({
        wall: 1,
        valid: 1100,
        wire: Array.from({ length: 22 }, (_, batch) => ({
          batch,
          items: 50,
          failed: 0,
          attempt: 2,
          start: batch,
          end: batch + 1,
        })),
      }),
    },
  ]) {
    const io = host(patch);
    await assert.rejects(block(io));
    assert.equal(io.log.at(-1), 'cancel');
    assert.ok(!io.log.includes('arm M'));
  }
});
test('reconciliation precedes seal and reset', async () => {
  const io = host();
  await m.barrier(io, counters);
  assert.deepEqual(io.log, ['drain', 'cache', 'seal', 'reset', 'fresh']);
  await assert.rejects(m.barrier(host({ fresh: () => false }), counters));
});
for (const key of Object.keys(drained))
  test('no reset with outstanding ' + key, async () => {
    for (const value of [
      typeof drained[key] === 'number' ? 1 : false,
      undefined,
    ]) {
      const io = host({ drain: () => ({ ...drained, [key]: value }) });
      await assert.rejects(m.barrier(io, counters));
      assert.ok(!io.log.includes('seal') && !io.log.includes('reset'));
    }
  });
test('a retry in one phase never reaches the next', async () => {
  const io = host();
  io.drain = () => ({
    ...drained,
    retries: Number(io.log.includes('arm B')),
  });
  await assert.rejects(block(io));
  assert.deepEqual(io.log.slice(-3), ['arm B', 'cache', 'cancel']);
});
test('cache evidence is recomputed for each leg', async () => {
  for (const [engine, after] of [
    ['es', { ...counters, request_cache_hits: 5 }],
    ['es', { ...counters, query_cache_hits: 3 }],
    ['es', { ...counters, request_cache_enabled: undefined }],
    ['es', { ...counters, query_cache_enabled: true }],
    ['surch', { ...counters, request_cache_hits: 5 }],
    ['surch', { ...counters, request_cache_hits: null }],
    ['surch', { ...counters, request_cache_hits: 3 }],
  ]) {
    const io = host({ engine, cache: () => after });
    await assert.rejects(m.barrier(io, counters), /cache evidence/);
    assert.ok(!io.log.includes('reset'));
  }
  for (const bad of [
    { ...counters, request_cache_enabled: true },
    { ...counters, request_cache_hits: null },
  ]) {
    const io = host({ cache: () => bad });
    await assert.rejects(block(io), /cache evidence/);
    assert.deepEqual(io.log, ['arm warm', 'cancel']);
  }
});
test('an altered plan never starts', async () => {
  const io = host();
  await assert.rejects(m.block(io, { ...work, seed: 8 }, receipt, release));
  assert.equal(io.log.length, 0);
});
const proofs = (each, disputes, capacity, reconcile = 0) => {
  const c = clock(),
    done = [];
  return {
    done,
    result: c.drive(
      m.proofs(
        {
          now: c.now,
          prove: async (x) => {
            await c.sleep(each);
            done.push(x);
            return 'PASS';
          },
          reconcile: () => c.sleep(reconcile),
        },
        Array(15).fill('control'),
        disputes,
        capacity,
      ),
    ),
  };
};
test('proof budget covers every control and dispute', async () => {
  const full = proofs(10000, Array(6).fill('dispute'), 21, 30000);
  await full.result;
  assert.equal(full.done.length, 21);
  for (const [each, disputes, capacity, reconcile, count] of [
    [1, 1, 14, 0, 0],
    [10001, 6, 21, 0, 21],
    [20000, 0, 15, 0, 11],
    [10000, 6, 21, 30001, 21],
  ]) {
    const x = proofs(
      each,
      Array(disputes).fill('dispute'),
      capacity,
      reconcile,
    );
    await assert.rejects(x.result);
    assert.equal(x.done.length, count);
  }
});
test('reported job wall and valid rows are checked', async () => {
  for (const change of [{ wall: 150001 }, { valid: 1099 }]) {
    const io = host(),
      { upload } = io;
    io.upload = async (...args) => ({ ...(await upload(...args)), ...change });
    await assert.rejects(block(io));
    assert.equal(io.log.at(-1), 'cancel');
  }
});

test('expiry starts at issue, rejection stops admission', async () => {
  await assert.rejects(
    interactive(host({ service: () => 9000 }), pair(65000)),
    /missed/,
  );
  let n = 0;
  const io = host({
    request() {
      n++;
      throw Error('first');
    },
  });
  await assert.rejects(interactive(io), /first/);
  assert.equal(n, 1);
});
test('quarters last 25 s and drain is counted apart', () => {
  const at = (...ends) => ends.map((end) => ({ start: end - 1, end }));
  const x = m.overlap(
    at(1, 24999, 25000, 74999, 75000, 99999, 100000, 101000),
    at(10, 30000, 60000, 149000),
  );
  assert.deepEqual(x.quarters, [
    [2, 1],
    [1, 1],
    [1, 1],
    [2, 0],
  ]);
  assert.deepEqual(x.drain, [2, 1]);
  // Tail work after admission stops is no sustained contention.
  assert.equal(x.sustained, false);
  assert.equal(
    m.overlap(at(1, 25000, 50000, 75000), at(1, 25000, 50000, 75000)).sustained,
    true,
  );
  for (const bad of [
    { end: 5 },
    { start: 0 },
    { start: NaN, end: 5 },
    { start: 0, end: Infinity },
    { start: 6, end: 5 },
    { start: -1, end: 5 },
  ]) {
    assert.throws(() => m.overlap([bad], at(5)));
    assert.throws(() => m.overlap(at(5), [bad]));
  }
});
test('invalid panel, missing observer, and unresolved proof', async () => {
  await assert.rejects(block(host({ direct: () => false })));
  for (const redis of [null, undefined, {}]) {
    const io = host({ redis });
    await assert.rejects(block(io));
    // Refused before the first phase, not when B first needs the reader.
    assert.deepEqual(io.log, []);
  }
  assert.equal((await proofs(1, ['x'], 15).result).status, 'OPEN');
});
test('materialized requests and enforced path', async () => {
  const io = host();
  const request = io.request;
  io.request = (call, ...args) => {
    assert.ok(call.body);
    return request(call, ...args);
  };
  await block(io);
  assert.equal(io.paths.length, 145);
  assert.deepEqual(
    [...new Set(io.paths)],
    ['/deces-test/_search?request_cache=false'],
  );
  for (const warm of [
    () => undefined,
    () => ({ ok: false, path: '/deces-test/_search?request_cache=false' }),
    () => ({ ok: true, path: '/deces-test/_search' }),
  ]) {
    const io = host({ warm });
    await assert.rejects(block(io), /warm/);
    assert.ok(!io.log.includes('arm U'));
  }
});
test('a failed job stops interactive admission and its requests', async () => {
  const io = host(),
    { upload } = io;
  io.upload = async (...args) => {
    if (!io.uploads) return upload(...args);
    await io.sleep(30000);
    throw Error('job lost');
  };
  const { request } = io;
  io.request = (call, id, signal) => {
    io.signals.push(signal);
    if (!io.log.includes('arm M') || io.now() < 379000)
      return request(call, id, signal);
    // Held open until the phase is cancelled.
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    );
  };
  await assert.rejects(block(io), /job lost/);
  assert.equal(io.cancelled, 380000);
  assert.ok(io.signals.at(-1).aborted);
  const due = work.calls.filter((c) => c.offset < 30000).length;
  const issued = io.signals.length - io.sent.length - 466;
  assert.ok(issued > 0 && issued <= due);
  // Every live cursor is closed before the stack is cancelled.
  assert.equal(
    new Set(io.closed).size,
    161 +
      io.sent.slice(466).filter(({ ordinal }) => {
        const c = work.calls.find((x) => x.ordinal === ordinal);
        return c.open || c.form === 'scroll';
      }).length,
  );
});
test('an observer fault stops the phase when it happens', async () => {
  for (const [phase, uploads] of [
    ['B', 1],
    ['M', 2],
  ])
    for (const broken of ['jobs', 'chunks']) {
      const io = host();
      let start;
      io.redis = (queue, signal) => {
        const reader = queues(queue, signal);
        if (queue !== broken || !io.log.includes('arm ' + phase)) return reader;
        start = io.now();
        return {
          ...reader,
          async xread() {
            await io.sleep(20000);
            throw Error('reader lost');
          },
        };
      };
      await assert.rejects(block(io), /reader lost/);
      assert.equal(io.uploads, uploads);
      assert.equal(io.cancelled, start + 20000);
      assert.equal(io.log.at(-1), 'cancel');
    }
});
test('service times come from inside the call', async () => {
  const one = [{ ordinal: 0, offset: 10 }];
  for (const change of [
    { start: undefined },
    { end: undefined },
    { start: NaN },
    { start: 9 },
    { end: 11 },
    { end: 16 },
    { start: '10' },
  ]) {
    const io = host(),
      { request } = io;
    io.request = async (...args) => ({
      ...(await request(...args)),
      start: 12,
      end: 14,
      ...change,
    });
    await assert.rejects(interactive(io, one), JSON.stringify(change));
  }
});
test('the panel returns its rows and ends within 120 s', async () => {
  const { panel } = await block(host());
  assert.equal(panel.rows.length, 144);
  panel.rows.forEach((r, i) => {
    assert.equal(r.ordinal, i);
    assert.equal(r.form, P.forms[i % 18]);
    assert.equal(r.end - r.start, 10);
  });
  const paced = (last) => {
    const io = host();
    let n = 0;
    io.direct = async (f, i, path) => {
      await io.sleep(++n === 144 ? last : 833);
      return { ok: true, cold: i === 0, path };
    };
    return block(io);
  };
  await paced(120000 - 143 * 833);
  await assert.rejects(paced(120001 - 143 * 833));
});
test('a block persists what the offline decision needs', async (t) => {
  const dir = mkdtempSync(
    fileURLToPath(new URL('./.window-', import.meta.url)),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = await block(host()),
    to = join(dir, 'es');
  m.reserve(to);
  assert.equal(statSync(to).mode & 0o777, 0o700);
  assert.throws(() => m.reserve(to));
  m.persist(to, 'es', release, out);
  assert.deepEqual(readdirSync(to).sort(), [
    'batches.ndjson',
    'block.json',
    'cache-stats.json',
    'requests.ndjson',
  ]);
  const read = (name) => {
    assert.equal(statSync(join(to, name)).mode & 0o777, 0o600);
    return readFileSync(join(to, name), 'utf8');
  };
  const rows = (name) => read(name).trimEnd().split('\n').map(JSON.parse);
  const requests = rows('requests.ndjson');
  for (const [phase, n] of [
    ['U', 466],
    ['M', 466],
    ['panel', 144],
  ]) {
    const mine = requests.filter((r) => r.phase === phase);
    assert.equal(mine.length, n);
    assert.deepEqual(
      mine.map(({ phase, ...r }) => r),
      out[phase].rows,
    );
  }
  assert.equal(rows('batches.ndjson').length, 44);
  assert.deepEqual(JSON.parse(read('cache-stats.json')), {
    engine: 'ES',
    legs: Object.fromEntries(
      ['warm', 'U', 'B', 'M', 'panel'].map((p) => [
        p,
        { before: counters, after: counters },
      ]),
    ),
  });
  const block_ = JSON.parse(read('block.json'));
  assert.equal(block_.release, digest(release));
  assert.equal(block_.phaseMs.B, 99000);
  assert.equal(
    block_.phaseMs.M,
    Math.max(...out.M.rows.map((r) => r.complete), out.M.job.wall),
  );
  assert.equal(
    block_.phaseMs.U,
    Math.max(...out.U.rows.map((r) => r.complete)),
  );
  assert.deepEqual(block_.B, { wall: 99000, valid: 1100 });
  assert.equal(block_.M.overlap, out.M.mix.intersections);
  assert.deepEqual(block_.M.quarters, out.M.mix.quarters);
  for (const [name, hash] of Object.entries(block_.files))
    assert.equal(hash, sha(read(name)));
  // Nothing outside the allowlist is written, and no half block looks whole.
  const leak = structuredClone(out);
  leak.U.rows[0].form = 'DUPONT';
  const other = join(dir, 'leak');
  m.reserve(other);
  assert.throws(() => m.persist(other, 'es', release, leak));
  assert.deepEqual(readdirSync(other), []);
  assert.throws(() => m.persist(to, 'es', release, out));
});
