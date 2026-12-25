import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { digest, check } from './reframe.mjs';
export function inventory(
  dir,
  time,
  run = (cmd, ...args) =>
    execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }),
  read = (p) => readFileSync(p, 'utf8'),
) {
  const write = (file, row) =>
    appendFileSync(
      dir + '/' + file + '.ndjson',
      JSON.stringify({ time, ...row }) + '\n',
      { mode: 0o600 },
    );
  const ports = run('ss', '-H', '-lntu')
    .trim()
    .split('\n')
    .map((s) => Number(s.split(/\s+/)[4]?.split(':').at(-1)))
    .filter(Number.isInteger);
  write('processes', {
    ports,
    io: digest(read('/proc/diskstats')),
    cacheKiB: Number(read('/proc/meminfo').match(/^Cached:\s+(\d+)/m)[1]),
  });
  for (const row of run('ps', '-eo', 'pid=,ppid=,rss=,comm=,cgroup=')
    .trim()
    .split('\n')) {
    const [pid, parent, rss, ...identity] = row.trim().split(/\s+/);
    write('processes', {
      pid: +pid,
      parent: +parent,
      rssKiB: +rss,
      identity: digest(identity),
    });
  }
  for (const id of run('docker', 'ps', '-aq', '--no-trunc')
    .trim()
    .split('\n')
    .filter(Boolean)) {
    check(/^[a-f0-9]{64}$/.test(id));
    const [image, restarts, state] = run(
      'docker',
      'inspect',
      '--format',
      '{{.Image}} {{.RestartCount}} {{.State.Status}}',
      id,
    )
      .trim()
      .split(' ');
    check(/^sha256:[a-f0-9]{64}$/.test(image));
    write('containers', { id, image, restarts: +restarts, state });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
)
  inventory(...process.argv.slice(2));
