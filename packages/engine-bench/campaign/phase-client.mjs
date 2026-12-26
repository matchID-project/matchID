// The host samples a warm container before acknowledging a start. No Docker
// round trip inside a leg. Only fixed phase names and durations cross here.
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { check } from './reframe.mjs';
import { phaseAckMs } from './probe-deadlines.mjs';

export function checkSearchLimit(details) {
  if (/max_result_window|result window is too large/i.test(details))
    throw Error('result window limit');
  if (/too_many_buckets_exception|search.max_buckets/i.test(details))
    throw Error('search bucket limit');
}

let channel;
async function signal(line) {
  if (!channel) {
    channel = createInterface({ input: process.stdin });
    // docker exec owns the pipe. Stop the actual worker on sampler failure.
    channel.on('line', (value) => {
      if (value === 'abort') process.exit(1);
    });
    channel.on('close', () => {
      if (active) process.exit(1);
    });
  }
  const response = once(channel, 'line', {
    signal: AbortSignal.timeout(phaseAckMs),
  });
  process.stdout.write('@' + line + '\n');
  check((await response.catch(() => []))[0] === 'ok', 'meter missing');
}

let active = false;
export async function measurePhase(name, work) {
  active = true;
  await signal('start ' + name);
  const start = process.hrtime.bigint();
  const result = await work();
  const us = Number((process.hrtime.bigint() - start) / 1000n);
  await signal('end ' + name + ' ' + us);
  active = false;
  return result;
}
