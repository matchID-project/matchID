#!/usr/bin/env node
// rehearse-dataprep-proxy.mjs — value-free reverse proxy + duplicate-_id probe
// for local kiri rehearsals (dataprep-surch.rehearsal.sh).
//
// Rules:
// - Never logs or persists document bodies, _id values, or query strings.
// - Retains at most `DUP_CAPTURE_COUNT` (default 2) full 500-doc POST /_bulk
//   payloads strictly in memory solely to resend them during POST /__rehearse/dup-probe,
//   and immediately clears those buffers after the probe runs.
// - Control endpoints (/__rehearse/stats, /__rehearse/dup-probe) listen on a
//   separate port (`CTRL_PORT`, default 9201) so dataprep traffic stays pure.
import http from 'node:http';

const LISTEN_PORT = Number.parseInt(process.env.LISTEN_PORT || '9200', 10);
const CTRL_PORT = Number.parseInt(process.env.CTRL_PORT || '9201', 10);
const TARGET_HOST = process.env.TARGET_HOST || 'repro-engine-surch';
const TARGET_PORT = Number.parseInt(process.env.TARGET_PORT || '9200', 10);
const DUP_TARGET_DOCS = Number.parseInt(process.env.DUP_TARGET_DOCS || '500', 10);
const DUP_CAPTURE_COUNT = Number.parseInt(process.env.DUP_CAPTURE_COUNT || '2', 10);

const stats = {
  requests: [],
  bulk: {
    requests: 0,
    actions: 0,
    op_counts: {},
    has_id: 0,
    no_id: 0,
    req_bytes_sum: 0,
    resp_bytes_sum: 0,
    resp_took_ms_sum: 0,
    resp_errors_true: 0,
    resp_status: {},
    resp_result: {},
    max_concurrent: 0,
  },
  in_flight: 0,
  captured_chunks: 0,
};

// Held strictly in RAM for the duplicate-_id probe; cleared immediately after probe executes.
const capturedChunks = [];
let dupProbeDone = false;
let dupProbeResult = null;

function inc(map, key) {
  const k = String(key);
  map[k] = (map[k] || 0) + 1;
}

function summarizeBulkRequest(buf) {
  const out = { actions: 0, op_counts: {}, has_id: 0, no_id: 0 };
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  // NDJSON bulk pairs: action line, optional source line (index/create/update).
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const keys = Object.keys(obj);
    if (keys.length === 1 && (keys[0] === 'index' || keys[0] === 'create' || keys[0] === 'update' || keys[0] === 'delete')) {
      const op = keys[0];
      const meta = obj[op] || {};
      out.actions += 1;
      inc(out.op_counts, op);
      if (typeof meta._id === 'string' && meta._id.length > 0) out.has_id += 1;
      else out.no_id += 1;
      if (op !== 'delete') i += 1; // skip doc payload line
    }
  }
  return out;
}

function summarizeBulkResponse(buf) {
  const out = { took_ms: null, errors: false, status_counts: {}, result_counts: {} };
  try {
    const obj = JSON.parse(buf.toString('utf8'));
    if (typeof obj.took === 'number') out.took_ms = obj.took;
    if (obj.errors === true) out.errors = true;
    if (Array.isArray(obj.items)) {
      for (const item of obj.items) {
        if (!item || typeof item !== 'object') continue;
        const op = Object.keys(item)[0];
        const body = op ? item[op] : null;
        if (!body || typeof body !== 'object') continue;
        if (body.status != null) inc(out.status_counts, body.status);
        if (body.result != null) inc(out.result_counts, body.result);
      }
    }
  } catch {
    out.parse_error = true;
  }
  return out;
}

function forwardRequest(method, pathWithQuery, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    const fwdHeaders = { ...headers, host: `${TARGET_HOST}:${TARGET_PORT}`, 'content-length': bodyBuf.length };
    delete fwdHeaders['transfer-encoding'];
    const t0 = process.hrtime.bigint();
    const req = http.request(
      { hostname: TARGET_HOST, port: TARGET_PORT, path: pathWithQuery, method, headers: fwdHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const t1 = process.hrtime.bigint();
          const durMs = Number(t1 - t0) / 1e6;
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            dur_ms: Math.round(durMs * 1000) / 1000,
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 1000) / 1000;
}

function buildValueFreeStats() {
  const grouped = new Map();
  const bulkDurs = [];
  for (const r of stats.requests) {
    const key = `${r.method}|${r.path}|${r.status}`;
    if (!grouped.has(key)) grouped.set(key, { method: r.method, path: r.path, status: r.status, durs: [] });
    grouped.get(key).durs.push(r.dur_ms);
    if (r.method === 'POST' && r.path === '/_bulk') bulkDurs.push(r.dur_ms);
  }
  const byRoute = [...grouped.values()].map((g) => ({
    method: g.method,
    path: g.path,
    status: g.status,
    count: g.durs.length,
    p50_ms: percentile(g.durs, 50),
    p95_ms: percentile(g.durs, 95),
    max_ms: percentile(g.durs, 100),
    sum_ms: Math.round(g.durs.reduce((a, b) => a + b, 0) * 1000) / 1000,
  }));
  return {
    schema: 'campaign-v1/rehearse-proxy-stats',
    value_free: true,
    routes: byRoute,
    bulk: {
      ...stats.bulk,
      p50_ms: percentile(bulkDurs, 50),
      p95_ms: percentile(bulkDurs, 95),
      max_ms: percentile(bulkDurs, 100),
      sum_ms: Math.round(bulkDurs.reduce((a, b) => a + b, 0) * 1000) / 1000,
    },
    captured_chunks_for_dup_probe: stats.captured_chunks,
    dup_probe_done: dupProbeDone,
    dup_probe: dupProbeResult,
  };
}

async function runDupProbe() {
  if (dupProbeDone) return dupProbeResult;
  const results = [];
  try {
    for (let i = 0; i < capturedChunks.length; i += 1) {
      const entry = capturedChunks[i];
      const res = await forwardRequest(
        'POST',
        entry.path,
        { 'content-type': entry.contentType },
        entry.body
      );
      const respInfo = summarizeBulkResponse(res.body);
      const durRatio = entry.orig.dur_ms > 0 ? Math.round((res.dur_ms / entry.orig.dur_ms) * 100) / 100 : null;
      const tookRatio = entry.orig.took_ms != null && entry.orig.took_ms > 0 && respInfo.took_ms != null
        ? Math.round((respInfo.took_ms / entry.orig.took_ms) * 100) / 100
        : null;
      results.push({
        chunk_index: i + 1,
        actions: entry.orig.actions,
        req_bytes: entry.orig.req_bytes,
        original: {
          http_status: entry.orig.http_status,
          dur_ms: entry.orig.dur_ms,
          took_ms: entry.orig.took_ms,
          errors: entry.orig.errors,
          status_counts: entry.orig.status_counts,
          result_counts: entry.orig.result_counts,
        },
        resend: {
          http_status: res.status,
          dur_ms: res.dur_ms,
          took_ms: respInfo.took_ms,
          errors: respInfo.errors,
          status_counts: respInfo.status_counts,
          result_counts: respInfo.result_counts,
        },
        dur_ratio_resend_over_orig: durRatio,
        took_ratio_resend_over_orig: tookRatio,
      });
      // Immediately clear payload buffer after resending.
      entry.body = Buffer.alloc(0);
    }
  } finally {
    capturedChunks.length = 0;
    dupProbeDone = true;
  }
  dupProbeResult = {
    schema: 'campaign-v1/rehearse-dup-probe',
    value_free: true,
    target_docs_per_chunk: DUP_TARGET_DOCS,
    chunks_probed: results.length,
    ok: results.length > 0 && results.every((r) => r.resend.http_status >= 200 && r.resend.http_status < 300 && !r.resend.errors),
    chunks: results,
  };
  return dupProbeResult;
}

const proxyServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const bodyBuf = Buffer.concat(chunks);
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathOnly = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const isBulk = req.method === 'POST' && (pathOnly === '/_bulk' || pathOnly.endsWith('/_bulk'));
    stats.in_flight += 1;
    if (isBulk && stats.in_flight > stats.bulk.max_concurrent) {
      stats.bulk.max_concurrent = stats.in_flight;
    }
    try {
      const fwd = await forwardRequest(req.method || 'GET', rawUrl, req.headers, bodyBuf);
      stats.requests.push({
        method: req.method || 'GET',
        path: pathOnly,
        has_query: qIdx >= 0,
        status: fwd.status,
        req_bytes: bodyBuf.length,
        resp_bytes: fwd.body.length,
        dur_ms: fwd.dur_ms,
      });
      if (isBulk) {
        const reqInfo = summarizeBulkRequest(bodyBuf);
        const respInfo = summarizeBulkResponse(fwd.body);
        stats.bulk.requests += 1;
        stats.bulk.actions += reqInfo.actions;
        stats.bulk.has_id += reqInfo.has_id;
        stats.bulk.no_id += reqInfo.no_id;
        stats.bulk.req_bytes_sum += bodyBuf.length;
        stats.bulk.resp_bytes_sum += fwd.body.length;
        if (respInfo.took_ms != null) stats.bulk.resp_took_ms_sum += respInfo.took_ms;
        if (respInfo.errors) stats.bulk.resp_errors_true += 1;
        for (const [k, v] of Object.entries(reqInfo.op_counts)) stats.bulk.op_counts[k] = (stats.bulk.op_counts[k] || 0) + v;
        for (const [k, v] of Object.entries(respInfo.status_counts)) stats.bulk.resp_status[k] = (stats.bulk.resp_status[k] || 0) + v;
        for (const [k, v] of Object.entries(respInfo.result_counts)) stats.bulk.resp_result[k] = (stats.bulk.resp_result[k] || 0) + v;

        if (!dupProbeDone && capturedChunks.length < DUP_CAPTURE_COUNT && reqInfo.actions === DUP_TARGET_DOCS && !respInfo.errors) {
          capturedChunks.push({
            path: rawUrl,
            contentType: req.headers['content-type'] || 'application/x-ndjson',
            body: bodyBuf,
            orig: {
              actions: reqInfo.actions,
              req_bytes: bodyBuf.length,
              http_status: fwd.status,
              dur_ms: fwd.dur_ms,
              took_ms: respInfo.took_ms,
              errors: respInfo.errors,
              status_counts: respInfo.status_counts,
              result_counts: respInfo.result_counts,
            },
          });
          stats.captured_chunks = capturedChunks.length;
        }
      }
      const outHeaders = { ...fwd.headers, 'content-length': fwd.body.length };
      delete outHeaders['transfer-encoding'];
      res.writeHead(fwd.status, outHeaders);
      res.end(fwd.body);
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'proxy_upstream_error', code: err?.code || 'unknown' }));
    } finally {
      stats.in_flight -= 1;
    }
  });
});

const ctrlServer = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}\n');
    return;
  }
  if (req.method === 'GET' && req.url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`${JSON.stringify(buildValueFreeStats(), null, 2)}\n`);
    return;
  }
  if (req.method === 'POST' && req.url === '/dup-probe') {
    try {
      const result = await runDupProbe();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify(result, null, 2)}\n`);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'dup_probe_failed', code: err?.code || 'unknown' }));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not_found"}\n');
});

proxyServer.listen(LISTEN_PORT, process.env.BENCH_PROFILE === 'reframe' ? '127.0.0.1' : '0.0.0.0', () => {
  ctrlServer.listen(CTRL_PORT, process.env.BENCH_PROFILE === 'reframe' ? '127.0.0.1' : '0.0.0.0', () => {
    process.stdout.write(`${JSON.stringify({ event: 'proxy_ready', listen_port: LISTEN_PORT, ctrl_port: CTRL_PORT, target: `${TARGET_HOST}:${TARGET_PORT}`, dup_capture_count: DUP_CAPTURE_COUNT, dup_target_docs: DUP_TARGET_DOCS })}\n`);
  });
});
