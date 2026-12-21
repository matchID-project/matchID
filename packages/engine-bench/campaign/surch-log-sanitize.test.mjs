import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { sanitizeLogLine, summarizeSurchLogs } from './surch-log-sanitize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROXY_SCRIPT = path.join(HERE, 'rehearse-dataprep-proxy.mjs');

test('sanitizeLogLine strips ANSI, doc values, PII fields, JSON payloads, IDs, and query strings', () => {
  const dirty = '\x1b[32m2026-12-21T01:02:03Z\x1b[0m WARN surch_api: doc failed {"nom":"DUPONT","prenom":"JEAN","date":"19700101"} _id=AbCd1234EfGh nom=DUPONT uri=/deces/AbCd1234EfGh?q=DUPONT&size=10 "secret value"';
  const clean = sanitizeLogLine(dirty);
  assert.ok(!clean.includes('DUPONT'), `leaked nom: ${clean}`);
  assert.ok(!clean.includes('JEAN'), `leaked prenom: ${clean}`);
  assert.ok(!clean.includes('19700101'), `leaked date: ${clean}`);
  assert.ok(!clean.includes('AbCd1234EfGh'), `leaked _id: ${clean}`);
  assert.ok(!clean.includes('secret value'), `leaked quoted string: ${clean}`);
  assert.ok(!clean.includes('\x1b'), `leaked ANSI: ${clean}`);
  assert.ok(clean.includes('uri=/deces/<id>?<q>'), `expected sanitized uri, got: ${clean}`);
});

test('summarizeSurchLogs ranks frequency with normalized numbers and caps tail at 200 lines', () => {
  const lines = [];
  for (let i = 0; i < 230; i += 1) {
    lines.push(`2026-12-21T01:02:${String(i % 60).padStart(2, '0')}Z INFO request{method=POST uri=/_bulk version=HTTP/1.1}: finished latency=${10 + i} ms status=200`);
  }
  lines.push('WARN surch_api: slow merge detected');
  const out = summarizeSurchLogs(lines.join('\n'), { engine: 'surch-candidate', rustLog: 'warn,surch_api=info', topN: 10, tailN: 200 });
  assert.equal(out.schema, 'campaign-v1/surch-logs');
  assert.equal(out.value_free, true);
  assert.equal(out.rust_log, 'warn,surch_api=info');
  assert.equal(out.total_lines, 231);
  assert.equal(out.last_200_lines.length, 200);
  assert.equal(out.top_lines[0].count, 230);
  assert.ok(out.top_lines[0].line.includes('latency=<N> ms'));
  assert.ok(out.top_lines[0].line.startsWith('<ts> '));
  assert.ok(out.last_200_lines[0].startsWith('<ts> '), `expected normalized ts in last_200_lines, got: ${out.last_200_lines[0]}`);
  assert.ok(!out.last_200_lines[0].includes('2026-12-21'), `leaked date in last_200_lines: ${out.last_200_lines[0]}`);
  assert.ok(out.last_200_lines[199].includes('slow merge detected'));
});

test('sanitizeLogLine and summarizeSurchLogs strip IPv4/IPv6 and normalize timestamps in ALL emitted lines', () => {
  const adversarial = [
    '2026-12-21T01:02:03.456Z ERROR surch_api::bulk: ConnectionTimeout host=10.0.0.5:9200 from=192.168.1.42',
    '2026-12-21 04:05:06+01:00 WARN peer=[2001:db8::1]:9200 alt=[::ffff:172.17.0.2]:54321 failed',
    'WARN client=2001:0db8:85a3:0000:0000:8a2e:0370:7334 local=fe80::1%eth0 loopback=::1 mapped=::ffff:10.20.30.40:8080',
    '{"timestamp":"2026-12-21T09:10:11Z","level":"ERROR","message":"timeout http://10.9.8.7:9200/_bulk at 2026/12/21 09:10:11"}',
    'INFO request at 21/Dec/2026:01:02:03 +0000 engine=8.6.1 module=surch_api::bulk done',
  ];
  const out = summarizeSurchLogs(adversarial.join('\n'), { engine: 'surch-candidate' });
  const leakedTokens = [
    '10.0.0.5', '192.168.1.42', '2001:db8::1', '172.17.0.2',
    '2001:0db8:85a3:0000:0000:8a2e:0370:7334', 'fe80::1', 'eth0', '::1',
    '10.20.30.40', '10.9.8.7', '2026-12-21', '2026/12/21', '21/Dec/2026',
    ':9200', ':54321', ':8080', '01:02:03', '04:05:06', '09:10:11',
  ];
  for (const bucket of ['last_200_lines', 'top_lines']) {
    const joined = JSON.stringify(out[bucket]);
    for (const tok of leakedTokens) {
      assert.ok(!joined.includes(tok), `${bucket} leaked '${tok}': ${joined}`);
    }
    assert.ok(joined.includes('<ip>'), `${bucket} missing <ip>: ${joined}`);
    assert.ok(joined.includes('<ts>'), `${bucket} missing <ts>: ${joined}`);
  }
  const lastJoined = out.last_200_lines.join('\n');
  assert.ok(lastJoined.includes('surch_api::bulk'), `expected Rust module path preserved: ${lastJoined}`);
  assert.ok(lastJoined.includes('8.6.1'), `expected semver preserved: ${lastJoined}`);
});

test('rehearse-dataprep-proxy captures value-free stats and runs 2x500 dup-_id probe once', async () => {
  let reqCount = 0;
  let seenPayloads = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      reqCount += 1;
      if (req.method === 'POST' && req.url === '/_bulk') {
        const isResend = seenPayloads.includes(body);
        seenPayloads.push(body);
        const items = Array.from({ length: 500 }, () => ({
          index: { status: isResend ? 200 : 201, result: isResend ? 'updated' : 'created' },
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ took: isResend ? 42 : 14, errors: false, items }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  // Pick free ports for proxy and ctrl.
  const freePort = () => new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const proxyPort = await freePort();
  const ctrlPort = await freePort();

  const child = spawn(process.execPath, [PROXY_SCRIPT], {
    env: {
      ...process.env,
      LISTEN_PORT: String(proxyPort),
      CTRL_PORT: String(ctrlPort),
      TARGET_HOST: '127.0.0.1',
      TARGET_PORT: String(upPort),
      DUP_TARGET_DOCS: '500',
      DUP_CAPTURE_COUNT: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('proxy startup timeout')), 5000);
      child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`proxy exited ${code}`)); });
    });

    const mkBulk = (prefix) => {
      const lines = [];
      for (let i = 0; i < 500; i += 1) {
        lines.push(JSON.stringify({ index: { _id: `${prefix}${String(i).padStart(8, '0')}`, _index: 'deces' } }));
        lines.push(JSON.stringify({ nom: `SECRETNAME${prefix}${i}`, prenom: 'SECRETFIRST' }));
      }
      return `${lines.join('\n')}\n`;
    };

    const sendBulk = async (body) => {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/_bulk`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-ndjson' },
        body,
      });
      assert.equal(r.status, 200);
    };

    await sendBulk(mkBulk('AAAA'));
    await sendBulk(mkBulk('BBBB'));

    const probeRes = await fetch(`http://127.0.0.1:${ctrlPort}/dup-probe`, { method: 'POST' });
    assert.equal(probeRes.status, 200);
    const probe = await probeRes.json();
    assert.equal(probe.ok, true);
    assert.equal(probe.chunks_probed, 2);
    assert.equal(probe.chunks[0].original.result_counts.created, 500);
    assert.equal(probe.chunks[0].resend.result_counts.updated, 500);
    assert.equal(probe.chunks[0].took_ratio_resend_over_orig, 3);
    assert.ok(!JSON.stringify(probe).includes('SECRETNAME'), 'dup-probe leaked doc body');
    assert.ok(!JSON.stringify(probe).includes('AAAA00000000'), 'dup-probe leaked _id');

    // Second call must be idempotent and NOT resend (buffers already cleared).
    const before = reqCount;
    const probeRes2 = await fetch(`http://127.0.0.1:${ctrlPort}/dup-probe`, { method: 'POST' });
    assert.equal(probeRes2.status, 200);
    assert.equal(reqCount, before);

    const statsRes = await fetch(`http://127.0.0.1:${ctrlPort}/stats`);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.value_free, true);
    assert.equal(statsJson.bulk.actions, 1000);
    assert.ok(!JSON.stringify(statsJson).includes('SECRETNAME'), 'stats leaked doc body');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    upstream.close();
  }
});
