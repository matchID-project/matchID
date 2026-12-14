import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { parseArgs, promisify } from 'node:util';

const key = 'matchid:bulk-msearch:capture:v1';
const exec = promisify(execFile);
const usage = 'Usage: node scripts/extract-bulk-capture.mjs --context CONTEXT [--delete] OUTPUT.ndjson';

const deleteSnapshot = `
local key = KEYS[1]
if redis.call('LLEN', key) ~= tonumber(ARGV[1]) then return 0 end
local first = redis.call('LINDEX', key, 0)
local last = redis.call('LINDEX', key, -1)
if not first or not last or redis.sha1hex(first) ~= ARGV[2] or redis.sha1hex(last) ~= ARGV[3] then
  return 0
end
return redis.call('DEL', key)
`;

const fingerprint = line => createHash('sha1').update(line, 'utf8').digest('hex');

async function readSnapshot(args, output, expectedCount) {
  const file = await open(output, 'wx', 0o600);
  let verified = false;
  try {
    await file.chmod(0o600);
    const child = spawn('kubectl', [...args, 'LRANGE', key, '0', '-1'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise(resolve => {
      child.once('error', () => resolve(false));
      child.once('close', code => resolve(code === 0));
    });
    const decoder = new StringDecoder('utf8');
    let remainder = '';
    let bytes = 0;
    let count = 0;
    let first;
    let last;
    try {
      for await (const chunk of child.stdout) {
        await file.writeFile(chunk);
        bytes += chunk.length;
        const lines = (remainder + decoder.write(chunk)).split('\n');
        remainder = lines.pop();
        for (const line of lines) {
          // Some redis-cli versions emit a delimiter for an empty result.
          if (line === '' && expectedCount === 0 && bytes === 1) continue;
          const entry = JSON.parse(line);
          if (entry?.v !== 1 || (!Array.isArray(entry.body) && typeof entry.body !== 'string')) {
            throw new Error('Invalid record');
          }
          if (count === 0) first = line;
          last = line;
          count++;
        }
      }
      if (!await exited) throw new Error('LRANGE failed');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }

    if (remainder + decoder.end() || count !== expectedCount) throw new Error('Unexpected record count');
    if (count === 0 && bytes === 1) {
      await file.truncate(0);
      bytes = 0;
    }
    if ((await file.stat()).size !== bytes) throw new Error('Unexpected file size');
    await file.sync();
    await file.close();
    verified = true;
    return {count, bytes, first: first && fingerprint(first), last: last && fingerprint(last)};
  } finally {
    if (!verified) {
      await file.close().catch(() => {});
      await unlink(output).catch(() => {});
    }
  }
}

async function main() {
  let args;
  let output;
  try {
    const { values, positionals } = parseArgs({
      options: {context: {type: 'string'}, delete: {type: 'boolean'}},
      allowPositionals: true,
    });
    if (positionals.length !== 1 || !values.context) throw new Error('Invalid arguments');
    [output] = positionals;
    args = values;
  } catch {
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const redisArgs = [
    '--context', args.context, '--namespace', 'matchid-prod', 'exec', 'redis-0',
    '-c', 'redis', '--', 'redis-cli', '-e', '--raw',
  ];
  let snapshot;
  try {
    const {stdout} = await exec('kubectl', [...redisArgs, 'LLEN', key]);
    const count = Number(stdout.trim());
    if (!/^\d+$/.test(stdout.trim()) || !Number.isSafeInteger(count)) throw new Error('Invalid count');
    snapshot = await readSnapshot(redisArgs, output, count);
  } catch {
    console.error('Bulk capture export failed or its count did not verify.');
    process.exitCode = 1;
    return;
  }

  console.log(`records=${snapshot.count} bytes=${snapshot.bytes}`);
  if (args.delete && snapshot.count > 0) {
    try {
      const {stdout} = await exec('kubectl', [
        ...redisArgs, 'EVAL', deleteSnapshot, '1', key,
        String(snapshot.count), snapshot.first, snapshot.last,
      ]);
      if (stdout.trim() !== '1') throw new Error('Snapshot changed');
      console.log(`deleted=${snapshot.count}`);
    } catch {
      console.error('Bulk capture deletion could not be confirmed. The verified export was retained.');
      process.exitCode = 1;
    }
  }
}

await main();
