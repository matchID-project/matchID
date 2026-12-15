import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ui = fileURLToPath(new URL('../', import.meta.url));
const scratch = resolve(ui, '../../tmp');
const stats = await readFile(join(ui, 'stats/src/parseLogs.pl'), 'utf8');
const [statsRegex] = stats.match(/^\$parse = qr\/.*;$/m);
const cases = [
  [undefined, '-'],
  ['192..2.40', '-'],
  ['192.0.2.', '-'],
  ['192.0.2.40, 198.51.100.5', '192.0.2.40'],
  ['192..2.40, 198.51.100.5', '-'],
  ['2001:DB8::a:1 , 192.0.2.40', '2001:DB8::a:1'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2:3:4:5:6'],
  ['::', '::'],
  ['::ffff:192.0.2.40', '::ffff:192.0.2.40'],
  ['2001:db8:::1', '-'],
  ['2001:db8:1:2:3:4:5::6', '-'],
  ['::ffff:192..2.40', '-'],
  ['fe80::1%eth0', '-'],
  ['192.0.2.040', '-'],
  ['192.0.2.256', '-'],
  ['255.255.255.255', '255.255.255.255'],
];

for (const template of ['run', 'dev']) {
  test(`nginx ${template} forwards only valid addresses to the statistics capture`, async t => {
    await mkdir(scratch, {recursive: true});
    const dir = await mkdtemp(join(scratch, 'nginx-forwarded-'));
    let nginx;
    let exited;
    t.after(async () => {
      if (nginx?.pid && nginx.exitCode === null && nginx.signalCode === null) nginx.kill('SIGQUIT');
      await exited?.catch(() => {});
      await rm(dir, {recursive: true, force: true});
    });
    const slot = createServer().listen(0, '127.0.0.1');
    await once(slot, 'listening');
    const {port} = slot.address();
    slot.close();
    await once(slot, 'close');

    const options = {
      API_USER_SCOPE: 'remote_addr', NGINX_CSP: "default-src 'self'",
      BACKEND_PROXY_PATH: '/deces/api/v1', DATAGOUV_PROXY_PATH: '/datagouv',
    };
    const conf = (await readFile(join(ui, `nginx/nginx-${template}.template`), 'utf8'))
      .replace(/^user .*;\n/m, '')
      .replaceAll('/etc/nginx/', dir + '/')
      .replaceAll('/var/log/nginx/', dir + '/')
      .replace('/dev/stdout', join(dir, 'failure.log'))
      .replace('/var/run/nginx.pid', join(dir, 'nginx.pid'))
      .replace('http {', 'http {\n' + ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']
        .map(kind => `    ${kind}_temp_path ${join(dir, kind)};`).join('\n'))
      .replace(/<([A-Z_]+)>/g, (_, option) => options[option] ??
        (option.endsWith('_LIMIT_RATE') ? '1000r/s' : assert.fail(`Missing ${option}`)));
    await mkdir(join(dir, 'conf.d'));
    await writeFile(join(dir, 'mime.types'), 'types {}\n');
    await writeFile(join(dir, 'conf.d/default.conf'), `server {
      listen 127.0.0.1:${port};
      location = /search { return 200; }
    }`);
    const path = join(dir, 'nginx.conf');
    await writeFile(path, conf);
    nginx = spawn(process.env.NGINX_BIN || 'nginx',
      ['-p', dir, '-c', path, '-e', 'stderr', '-g', 'daemon off; master_process off;']);
    exited = once(nginx, 'exit');
    let errors = '';
    nginx.stderr.on('data', chunk => { errors += chunk; });
    await once(nginx, 'spawn');

    const request = (address, path = '/search') => fetch(`http://127.0.0.1:${port}${path}`, {
      headers: {connection: 'close', 'user-agent': 'Firefox/137.0', ...(address && {'x-forwarded-for': address})},
    });
    let ready = false;
    for (let attempt = 0; attempt < 100 && nginx.exitCode === null; attempt++) {
      const response = await request(undefined, '/').catch(() => undefined);
      if (response) {
        await response.arrayBuffer();
        ready = true;
        break;
      }
      await delay(20);
    }
    assert(ready, errors);
    for (const [address] of cases) {
      const response = await request(address);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    nginx.kill('SIGQUIT');
    await exited;

    const logs = (await readFile(join(dir, 'access.log'), 'utf8')).split('\n')
      .filter(line => line.includes('"GET /search HTTP/1.1"'));
    assert.equal(logs.length, cases.length);
    const captures = spawnSync('perl', ['-e', `my $parse; ${statsRegex}
      while (<STDIN>) {
        /$parse/ or die "Unparsed access record";
        print join("\\t", $1, $4, $5, $8, $10, $12, $13), "\\n";
      }`], {input: logs.join('\n'), encoding: 'utf8'});
    assert.equal(captures.status, 0, captures.stderr);
    assert.equal(captures.stdout.trimEnd().split('\n').length, cases.length);
    captures.stdout.trimEnd().split('\n').forEach((line, index) => {
      const [remote, route, status, browser, address, requestTime, upstreamTime] = line.split('\t');
      assert.deepEqual([remote, route, status, browser, address, upstreamTime],
        ['127.0.0.1', 'GET /search HTTP/1.1', '200', 'Firefox', cases[index][1], '-'], String(cases[index][0]));
      assert.match(requestTime, /^\d+\.\d{3}$/);
    });
  });
}
