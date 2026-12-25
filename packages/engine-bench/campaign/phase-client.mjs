// The host samples a warm container before acknowledging a start. No Docker
// round trip inside a leg. Only fixed phase names and durations cross here.
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { check } from './reframe.mjs';

let channel;
async function signal(line) {
  channel ??= createInterface({ input: process.stdin });
  const response = once(channel, 'line', {
    signal: AbortSignal.timeout(30000),
  });
  process.stdout.write('@' + line + '\n');
  check((await response)[0] === 'ok', 'meter missing');
}

export async function measurePhase(name, work) {
  await signal('start ' + name);
  const start = process.hrtime.bigint();
  const result = await work();
  const us = Number((process.hrtime.bigint() - start) / 1000n);
  await signal('end ' + name + ' ' + us);
  return result;
}
