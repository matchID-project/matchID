#!/usr/bin/env node
// surch-log-sanitize.mjs — value-free sanitizer for surch container logs.
// Reads raw log lines from stdin (or --in=<file>), strips ANSI codes, document
// values, IDs, query strings, quoted payloads, and JSON objects, then emits a
// JSON summary containing total line count, top lines by frequency, and the
// last N sanitized lines (default 200).
//
// Zero external dependencies; never echoes raw log lines or document values.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ISO_TS_PREFIX_RE = /^\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*/;
const ISO_TS_ANY_RE = /\b\d{4}[/-]\d{2}[/-]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const CLF_TS_ANY_RE = /\b\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?\b/g;
const IPV6_BRACKET_RE = /\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?:%[A-Za-z0-9_.-]+)?\](?::\d{1,5})?/g;
const IPV4_MAPPED_BRACKET_RE = /\[(?:[0-9a-fA-F]{1,4}:){0,4}:{1,2}(?:ffff(?::0{1,4})?:)?(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?:%[A-Za-z0-9_.-]+)?\](?::\d{1,5})?/gi;
const IPV4_MAPPED_BARE_RE = /(?<![A-Za-z0-9_:])(?:[0-9a-fA-F]{1,4}:){0,4}:{1,2}(?:ffff(?::0{1,4})?:)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{1,5})?(?![0-9.A-Za-z_])/gi;
const IPV6_BARE_RE = /(?<![A-Za-z0-9_:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?:(?::[0-9a-fA-F]{1,4}){1,6})|:(?::[0-9a-fA-F]{1,4}){1,7})(?:%[A-Za-z0-9_.-]+)?(?![A-Za-z0-9_:.])/g;
const IPV4_RE = /(?<![0-9.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{1,5})?(?![0-9.])/g;
const SAFE_URI_PATH_RE = /\/[A-Za-z0-9._-]+/g;

function normalizeTimestamps(line) {
  return line
    .replace(ISO_TS_PREFIX_RE, '<ts> ')
    .replace(ISO_TS_ANY_RE, '<ts>')
    .replace(CLF_TS_ANY_RE, '<ts>');
}

function redactIpAddresses(line) {
  return line
    .replace(IPV4_MAPPED_BRACKET_RE, '<ip>')
    .replace(IPV6_BRACKET_RE, '<ip>')
    .replace(IPV4_MAPPED_BARE_RE, '<ip>')
    .replace(IPV6_BARE_RE, '<ip>')
    .replace(IPV4_RE, '<ip>');
}

function sanitizeUri(rawUri) {
  const noQuery = rawUri.split('?')[0].split('#')[0];
  const hasQuery = rawUri.includes('?');
  const cleaned = noQuery.replace(SAFE_URI_PATH_RE, (seg) => {
    const body = seg.slice(1);
    // Keep known ES/surch route words; redact anything that looks like a doc ID or long token.
    if (/^(?:deces|i-deces|_bulk|_count|_search|_settings|_mapping|_mappings|_refresh|_flush|_segments|_stats|_snapshot|_restore|_cat|_cluster|_doc|_update|_create|health|indices|campaigndepot|snap-[A-Za-z0-9-]+|api|v\d+|id)$/i.test(body)) {
      return seg;
    }
    if (body.length >= 10 || /^[0-9a-f]{8,}$/i.test(body) || /^[A-Za-z0-9_-]{12}$/.test(body)) {
      return '/<id>';
    }
    if (/\d/.test(body) && /[A-Za-z]/.test(body)) {
      return '/<id>';
    }
    return seg;
  });
  return hasQuery ? `${cleaned}?<q>` : cleaned;
}

/**
 * Strip potential document values, IDs, query strings, quoted literals, and
 * JSON bodies from a single log line.
 */
export function sanitizeLogLine(rawLine, { normalizeForFreq = false } = {}) {
  let line = String(rawLine ?? '').replace(/\r/g, '').replace(ANSI_RE, '').trim();
  if (!line) return '';

  // Always normalize timestamps and redact IPv4/IPv6 addresses before generic
  // ID/hex redaction so ALL emitted lines (including last_200_lines) are safe.
  line = normalizeTimestamps(line);
  line = redactIpAddresses(line);

  // Drop or collapse raw JSON lines (could contain _source / document payloads).
  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') {
        const keys = Object.keys(obj).filter((k) =>
          /^(timestamp|level|target|message|msg|fields|span|method|status|latency|uri)$/.test(k)
        );
        const safeParts = [];
        for (const k of keys) {
          const v = obj[k];
          if (k === 'level' || k === 'target' || k === 'method' || k === 'status') {
            if (typeof v === 'string' || typeof v === 'number') safeParts.push(`${k}=${String(v).slice(0, 48)}`);
          } else if (k === 'uri' && typeof v === 'string') {
            safeParts.push(`uri=${sanitizeUri(v)}`);
          } else if (k === 'message' && typeof v === 'string') {
            safeParts.push(`msg=${sanitizeLogLine(v, { normalizeForFreq })}`);
          }
        }
        line = safeParts.length > 0 ? `{${safeParts.join(' ')}}` : '<json-object-redacted>';
      }
    } catch {
      line = '<json-like-redacted>';
    }
  }

  // Redact any embedded JSON object containing quoted keys (e.g. {"nom":"..."}).
  line = line.replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, '<json>');

  // Redact common document/PII field assignments even if unquoted.
  line = line.replace(
    /\b(_id|_source|source|doc|document|body|payload|nom|prenom|prenoms|sexe|naissance|deces|commune|lieu|pays|code_insee|acte|id_doc|access_key|secret_key|authorization|token|password|api_key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    '$1=<redacted>'
  );

  // Sanitize uri=... values (strip query strings and doc IDs).
  line = line.replace(/\buri=([^\s,;}\]]+)/g, (_, u) => `uri=${sanitizeUri(u)}`);

  // Redact any remaining quoted string literals (keep short safe HTTP methods/levels only).
  line = line.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"/g, (m, inner) => {
    if (/^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS|HTTP\/1\.[01]|HTTP\/2|true|false|ok|info|warn|error|debug|trace)$/i.test(inner)) {
      return `"${inner}"`;
    }
    return '"<str>"';
  });
  line = line.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'<str>'");

  // Redact URL query strings anywhere else.
  line = line.replace(/\?[A-Za-z0-9._~:/?#\[\]@!$&()*+,;=%-]+/g, '?<q>');

  // Redact path-like secrets / user paths that may leak hostnames or IDs, while keeping /data/indices/<idx>.
  line = line.replace(/\/data\/indices\/[^\s,;}\]]+/g, '/data/indices/<idx>');

  // Redact standalone hex hashes, UUIDs, and 12-char+ alnum/base64url IDs.
  line = line.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
  line = line.replace(/\bsha256:[0-9a-f]{8,}\b/gi, 'sha256:<hash>');
  line = line.replace(/\b[0-9a-f]{12,}\b/gi, '<hex>');
  // Mixed letter+digit or underscore/dash tokens >= 12 chars that aren't known env/crate identifiers.
  line = line.replace(/\b[A-Za-z0-9_-]{12,}\b/g, (tok) => {
    if (/^[a-z][a-z0-9_]*$/.test(tok)) return tok; // snake_case identifier (e.g. prefix_postings_on_disk)
    if (/^SURCH_[A-Z0-9_]+$/.test(tok)) return tok;
    if (/^[A-Za-z]+(::[A-Za-z_]+)*$/.test(tok)) return tok;
    if (tok.includes('-') && /^[a-z]+-[a-z-]+$/.test(tok)) return tok; // kebab-case words (e.g. surch-api)
    if (/\d/.test(tok) && /[A-Za-z]/.test(tok)) return '<id>';
    return tok;
  });

  // Re-run IP/timestamp cleanup after URI/JSON/assignment passes in case redaction exposed boundaries.
  line = normalizeTimestamps(redactIpAddresses(line));

  if (normalizeForFreq) {
    line = line.replace(/\blatency=\d+(?:\.\d+)?\s*ms\b/g, 'latency=<N> ms');
    line = line.replace(/\bstatus=\d{3}\b/g, 'status=<S>');
    line = line.replace(/\b\d+(?:\.\d+)?\b/g, '<N>');
    line = line.replace(/\s+/g, ' ').trim();
  }

  // Cap pathological line length so summaries remain compact.
  if (line.length > 400) {
    line = `${line.slice(0, 397)}...`;
  }
  return line;
}

export function summarizeSurchLogs(rawText, {
  engine = 'surch',
  rustLog = 'warn,surch_api=info',
  topN = 50,
  tailN = 200,
} = {}) {
  const rawLines = String(rawText ?? '').split(/\r?\n/);
  const freq = new Map();
  const sanitized = [];
  let nonEmpty = 0;

  for (const raw of rawLines) {
    const clean = sanitizeLogLine(raw, { normalizeForFreq: false });
    if (!clean) continue;
    nonEmpty += 1;
    sanitized.push(clean);
    const key = sanitizeLogLine(raw, { normalizeForFreq: true });
    if (key) freq.set(key, (freq.get(key) ?? 0) + 1);
  }

  const topLines = [...freq.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([line, count]) => ({ count, line }));

  const lastLines = sanitized.slice(Math.max(0, sanitized.length - tailN));

  return {
    schema: 'campaign-v1/surch-logs',
    engine,
    rust_log: rustLog,
    value_free: true,
    total_lines: nonEmpty,
    unique_patterns: freq.size,
    top_lines: topLines,
    last_200_lines: lastLines,
  };
}

function parseArgs(argv) {
  const opts = {
    inFile: null,
    outFile: null,
    engine: 'surch',
    rustLog: 'warn,surch_api=info',
    topN: 50,
    tailN: 200,
  };
  for (const arg of argv) {
    if (arg.startsWith('--in=')) opts.inFile = arg.slice(5);
    else if (arg.startsWith('--out=')) opts.outFile = arg.slice(6);
    else if (arg.startsWith('--engine=')) opts.engine = arg.slice(9);
    else if (arg.startsWith('--rust-log=')) opts.rustLog = arg.slice(11);
    else if (arg.startsWith('--top=')) opts.topN = Math.max(1, Number.parseInt(arg.slice(6), 10) || 50);
    else if (arg.startsWith('--tail=')) opts.tailN = Math.max(1, Number.parseInt(arg.slice(7), 10) || 200);
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write('usage: surch-log-sanitize.mjs [--in=<file>] [--out=<file>] [--engine=<label>] [--rust-log=<spec>] [--top=50] [--tail=200]\n');
      process.exit(0);
    } else {
      process.stderr.write(`unknown option: ${arg}\n`);
      process.exit(2);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  const raw = opts.inFile ? fs.readFileSync(opts.inFile, 'utf8') : fs.readFileSync(0, 'utf8');
  const summary = summarizeSurchLogs(raw, opts);
  const out = `${JSON.stringify(summary, null, 2)}\n`;
  if (opts.outFile) {
    fs.writeFileSync(opts.outFile, out, 'utf8');
  } else {
    process.stdout.write(out);
  }
}
