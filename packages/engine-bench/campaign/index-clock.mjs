// Runs in the producer's outer Node runtime. Never export log lines. Read
// only new bytes, including across a split terminal marker and new files.
import { openSync, closeSync, fstatSync, readSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { check } from './reframe.mjs';
import { measurePhase } from './phase-client.mjs';

export function terminalReader(dir, recipe = 'deces_dataprep') {
  const seen = new Map(),
    buf = Buffer.alloc(65536);
  const marker = 'end of all';
  let bytes = 0,
    terminal = false;
  return {
    get bytes() {
      return bytes;
    },
    poll() {
      if (terminal) return true;
      for (const file of readdirSync(dir)) {
        if (!file.includes(recipe)) continue;
        const fd = openSync(dir + '/' + file, 'r');
        try {
          const { size, ino } = fstatSync(fd);
          const cursor = seen.get(file) ?? { ino, pos: 0, tail: '' };
          check(cursor.ino === ino && cursor.pos <= size, 'log changed');
          while (cursor.pos < size) {
            const n = readSync(
              fd,
              buf,
              0,
              Math.min(size - cursor.pos, buf.length),
              cursor.pos,
            );
            check(n > 0);
            bytes += n;
            cursor.pos += n;
            const text = cursor.tail + buf.toString('latin1', 0, n);
            if (text.includes(marker)) {
              seen.set(file, cursor);
              terminal = true;
              return true;
            }
            cursor.tail = text.slice(1 - marker.length);
          }
          seen.set(file, cursor);
        } finally {
          closeSync(fd);
        }
      }
      return false;
    },
  };
}

const nowUs = () => Number(process.hrtime.bigint() / 1000n);
export async function timeIndex(
  reader,
  trigger,
  deadline,
  now = nowUs,
  delay = sleep,
) {
  const pollMs = 50;
  let polls = 0,
    maxGapUs = 0,
    lastNegativeUs = 0,
    pollCpuUs = 0,
    pollReadUs = 0;
  const startedAtMs = Date.now();
  const start = now();
  const request = trigger();
  // Observe terminal progress even if the PUT doesn't return immediately.
  let failed = false;
  request.catch(() => {
    failed = true;
  });
  for (;;) {
    const before = now() - start;
    const cpu = process.cpuUsage();
    const done = reader.poll();
    const wallUs = now() - start;
    const cost = process.cpuUsage(cpu);
    pollCpuUs += cost.user + cost.system;
    pollReadUs += wallUs - before;
    maxGapUs = Math.max(maxGapUs, wallUs - lastNegativeUs);
    polls++;
    check(!failed, 'producer PUT failed');
    check(wallUs <= deadline * 1e6, 'index deadline');
    if (done)
      return {
        request,
        clock: {
          startedAtMs,
          wallUs,
          lastNegativeUs,
          maxGapUs,
          polls,
          pollMs,
          bytesRead: reader.bytes,
          pollCpuUs,
          pollReadUs,
        },
      };
    lastNegativeUs = before;
    await delay(pollMs);
  }
}

async function run() {
  const deadline = Number(process.argv[2]);
  check(process.env.REHEARSAL_PROFILE === 'scale'
    ? Number.isInteger(deadline) && deadline >= 600 && deadline <= 1200
    : [180, 600, 1200, 2700].includes(deadline));
  const api = 'http://127.0.0.1:8081/matchID/api/v0';
  let c;
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(api + '/connectors/', {
        signal: AbortSignal.timeout(10000),
        redirect: 'error',
      });
      if (res.ok) {
        c = await res.json();
        break;
      }
    } catch {}
    await sleep(750);
  }
  check(
    +c.upload.chunk === 75000 &&
      +c.elasticsearch.thread_count === 30 &&
      +c.elasticsearch.chunk === 500,
  );
  const reader = terminalReader('/ram/root/matchID/log');
  check(!reader.poll(), 'old marker');
  const trigger = async () => {
    // The control-plane response can trail a successful trigger. Never
    // retry this PUT. Polling and the recipe deadline start immediately.
    const res = await fetch(api + '/recipes/deces_dataprep/run', {
      method: 'PUT',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    check(res.ok, 'producer PUT failed');
    await res.arrayBuffer();
  };
  const { request, clock } = await measurePhase('indexing', () =>
    timeIndex(reader, trigger, deadline),
  );
  await request.catch(() => {
    throw Error('producer PUT failed');
  });
  await new Promise((resolve) =>
    process.stdout.write(JSON.stringify(clock) + '\n', resolve),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run().then(
    () => process.exit(0),
    (error) => {
      const safe = [
        'index deadline',
        'log changed',
        'meter missing',
        'old marker',
        'producer PUT failed',
      ];
      console.error(
        safe.includes(error.message)
          ? error.message
          : 'producer trigger or terminal measurement failed',
      );
      process.exit(1);
    },
  );
}
