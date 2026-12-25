import { check, P } from './reframe.mjs';
import { createHmac, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const enums = {
  phase: [
    'boot',
    'build',
    'scale',
    'restore',
    'warm',
    'U',
    'M',
    'B',
    'panel',
    'proof',
    'seal',
    'reap',
  ],
  engine: ['ES', 'surch'],
  form: [...P.forms, 'scroll', 'id', 'csv', 'version', 'HEAD'],
  route: Object.keys(P.routes),
  status: [
    'PASS',
    'N/A',
    'GO',
    'NO-GO',
    'FAIL',
    'OPEN',
    'INVALID',
    'PARTIAL',
    'READY',
    'DONE',
    'SUPPORTED',
    'UNSUPPORTED',
    'WRONG',
  ],
  fault: [
    'timeout',
    'connect',
    'parse',
    'encoding',
    'stall',
    'disconnect',
    'oom',
    'restart',
    'drift',
    'swap',
    'cache',
    'cursor',
    'cancel',
    'retry',
    'shard',
    'item',
    'memory',
    'transport',
    'contract',
    'gap',
    'overflow',
  ],
  relation: ['eq', 'gte'],
  policy: ['exact', 'disabled', 'default'],
};
const numeric = new Set(
  'run ordinal group page batch attempt sequence start end scheduled sent completed planned attempted compared count total http bytes items retries failures rss cpu peak usage steal time docs wall lag'.split(
    ' ',
  ),
);
export function sanitize(row) {
  check(
    row &&
      Object.getPrototypeOf(row) === Object.prototype &&
      Object.keys(row).length,
  );
  const result = {};
  for (const [k, v] of Object.entries(row)) {
    if (numeric.has(k))
      check(
        Number.isFinite(v) &&
          v >= 0 &&
          (!'ordinal page batch attempt sequence http docs total count'
            .split(' ')
            .includes(k) ||
            Number.isSafeInteger(v)),
      );
    else if (
      ['candidate', 'rank', 'lookup', 'expected', 'observed'].includes(k)
    )
      check(typeof v === 'string' && /^h1_[A-Za-z0-9_-]{43}$/.test(v));
    else check(Object.hasOwn(enums, k) && enums[k].includes(v));
    result[k] = v;
  }
  return result;
}
export function encode(rows) {
  check(rows.length > 0);
  return rows.map((r) => JSON.stringify(sanitize(r))).join('\n') + '\n';
}
export function publish(file, rows) {
  writeFileSync(file, encode(rows), { mode: 0o600, flag: 'wx' });
}
export async function driver(work) {
  const key = randomBytes(32),
    joins = new Map();
  let alive = true;
  const token = (domain, value) => {
    check(
      alive &&
        typeof domain === 'string' &&
        /^[a-z][a-z0-9_-]{0,31}$/.test(domain),
    );
    JSON.stringify(value, (_, v) => {
      check(
        v != null &&
          (['string', 'boolean'].includes(typeof v) ||
            Number.isFinite(v) ||
            Array.isArray(v) ||
            Object.getPrototypeOf(v) === Object.prototype),
      );
      return v;
    });
    return (
      'h1_' +
      createHmac('sha256', key)
        .update(JSON.stringify([domain, value]))
        .digest('base64url')
    );
  };
  try {
    return await work({ joins, token });
  } finally {
    key.fill(0);
    joins.clear();
    alive = false;
  }
}

export function artifact(name, value) {
  check(
    /^(?:es-audit|pass-manifest|phase-0|decision|READY|DONE|PARTIAL)\.json$/.test(
      name,
    ),
  );
  if (['READY.json', 'DONE.json', 'PARTIAL.json'].includes(name)) {
    check(name === value.status + '.json');
    sanitize(value);
  }
  const raw = JSON.stringify(value);
  check(
    !/https?:|eyJ[\w-]+\.[\w-]+\.|bearer |invalid date|validation error|different_values|not_compared_values|profil\.json|"(?:secret|token|password|authorization|jwt|lastName|firstName|url|message)"\s*:/i.test(
      raw,
    ),
  );
  return raw;
}
