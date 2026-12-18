import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// File order is arbitrary. A successful pipeline supplies the exact row count,
// including jobs ending in a full batch. Never infer completion from silence.
async function check(directory) {
  const jobs = new Map();
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.ndjson$/.test(name)) continue;
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 1024 * 1024) throw new Error();
    const data = await readFile(path);
    if (createHash('sha256').update(data).digest('hex') + '.ndjson' !== name) throw new Error();
    for (const line of data.toString().trimEnd().split('\n')) {
      const entry = JSON.parse(line);
      if (entry.v !== 2) throw new Error();
      if (entry.type === 'stats' || !entry.jobId) continue;
      const {jobId, batch, items, rows} = entry;
      if (!/^[a-f0-9]{64}$/.test(jobId)) throw new Error();
      const job = jobs.get(jobId) ?? {batches: new Map(), invalid: false};
      jobs.set(jobId, job);
      if (entry.type === 'jobEnd') {
        if (job.rows !== undefined || !Number.isSafeInteger(rows) || rows < 1) job.invalid = true;
        job.rows = rows;
      } else if (entry.type === 'capture') {
        if (job.batches.has(batch) || !Number.isSafeInteger(batch) || batch < 0 ||
            !Number.isSafeInteger(items) || items < 1 || items > 50 ||
            entry.body.trimEnd().split('\n').length !== items * 2) job.invalid = true;
        job.batches.set(batch, items);
      } else throw new Error();
    }
  }

  let complete = 0;
  for (const [sha256, {batches, rows, invalid}] of jobs) {
    if (invalid || !rows || batches.size !== Math.ceil(rows / 50)) continue;
    if ([...batches].some(([batch, items]) => items !== Math.min(50, rows - 50 * batch))) continue;
    console.log(`rows=${rows} captures=${batches.size} sha256=${sha256}`);
    complete++;
  }
  console.log(`jobs=${jobs.size} complete=${complete}`);
  if (!complete) process.exitCode = 2;
}

check(process.argv[2]).catch(() => { process.exitCode = 1; });
