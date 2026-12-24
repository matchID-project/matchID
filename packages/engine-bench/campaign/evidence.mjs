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
    if (numeric.has(k)) check(Number.isFinite(v) && v >= 0);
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
    check(alive);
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
