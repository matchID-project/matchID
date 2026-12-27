import { check, hash, P } from './reframe.mjs';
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
  'ordinal group page batch attempt sequence start end scheduled sent completed complete client service planned attempted compared count total http bytes items retries failures rss cpu peak usage steal time docs wall lag'.split(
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
          (!'ordinal group page batch attempt sequence http bytes items retries failures docs total count'
            .split(' ')
            .includes(k) ||
            Number.isSafeInteger(v)),
      );
    else if (k === 'run') check(hash(v));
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
// Walk the value itself. JSON.stringify calls toJSON before any replacer sees it.
function plain(v) {
  if (['string', 'boolean'].includes(typeof v) || Number.isFinite(v)) return;
  check(
    v !== null &&
      typeof v === 'object' &&
      typeof v.toJSON !== 'function' &&
      (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype),
  );
  Object.values(v).forEach(plain);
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
    plain(value);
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

// Schemas are functions that return a copy of what they recognise and throw on
// everything else. A key absent from its schema cannot reach a published file.
const refuse = () => check(false, 'artifact');
const accept = (test) => (v) => (test(v) ? v : refuse());
const one = (...values) => accept((v) => values.includes(v));
const text = (re) => accept((v) => typeof v === 'string' && re.test(v));
const flag = accept((v) => typeof v === 'boolean');
const num = accept((v) => Number.isFinite(v) && v >= 0);
const int = accept((v) => Number.isSafeInteger(v) && v >= 0);
const ref = accept(hash);
const maybe = (schema) => (v) => (v === null ? null : schema(v));
const list = (schema, max) => (v) =>
  Array.isArray(v) && v.length <= max ? v.map((x) => schema(x)) : refuse();
const object =
  (required, optional = {}) =>
  (v) => {
    const known = { ...required, ...optional };
    check(
      v !== null &&
        typeof v === 'object' &&
        Object.getPrototypeOf(v) === Object.prototype &&
        Object.keys(v).every((k) => Object.hasOwn(known, k)) &&
        Object.keys(required).every((k) => Object.hasOwn(v, k)),
      'artifact',
    );
    return Object.fromEntries(Object.keys(v).map((k) => [k, known[k](v[k])]));
  };
const all = (keys, schema) => Object.fromEntries(keys.map((k) => [k, schema]));
const forms = [...P.forms, 'id', 'scroll', 'csv', 'HEAD'];
const form = one(...forms);
const verdict = one('PASS', 'FAIL', 'OPEN');
// An operator writes these two codes. Lower case, bounded, no spaces or dates.
export const code = /^[a-z][a-z0-9_-]{0,31}$/;
const exclusion = object({
  form,
  feature: text(code),
  reason: text(code),
  owner: ref,
  release: ref,
});
const uuid = text(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const size = one('oracle', 'pressure', 'full');
const engine = one('ES', 'surch');
const audited =
  'archive manifest settings logs counts inventory reviewer monthly identity clock recipe count isolation'.split(
    ' ',
  );
const usage = object({
  cores: list(num, 1e5),
  ...all(
    [
      'elapsedSeconds',
      'maxGapSeconds',
      'meanCores',
      'p50Cores',
      'p95Cores',
      'maxCores',
      'throttledSeconds',
      'startMemory',
      'endMemory',
      'maxAnon',
      'maxFile',
      'lifetimePeak',
    ],
    num,
  ),
  cpuSeconds: num,
  maxRss: num,
  maxMemory: num,
});
const groups = object(
  { engine: usage },
  all(['producer', 'backend', 'redis', 'proxy', 'smtp'], usage),
);
const unitCounts = object(
  {},
  all(['docs', 'requests', 'searches', 'rows'], num),
);
const performanceRow = object(
  {
    engine: one('es', 'ES', 'surch'),
    phase: one('indexing', 'scale', 'snapshot', 'restore', 'U', 'B', 'M'),
    wallSeconds: num,
    usage,
    units: unitCounts,
    perSecond: unitCounts,
  },
  {
    cpuUnit: one('docs', 'requests', 'rows'),
    cpuSecondsPerUnit: num,
    jobRowsPerSecond: num,
    slot: one('E-new', 'S-A', 'S-B', 'S-C'),
    writers: int,
  },
);
const triple = list(num, 3);
const side = object({ client: triple, service: triple, n: int });
const leg = object(
  { planned: int, omitted: int },
  {
    fault: one('es', 'surch', 'shared'),
    C3: verdict,
    P1: verdict,
    P2: verdict,
    parity: object(
      {},
      all([...forms, 'version'], object({ n: int, status: verdict })),
    ),
    report: object(
      {},
      all(
        ['search', 'POST', 'GET', 'agg', ...forms],
        object({ e: side, s: side, status: one('PASS', 'FAIL', 'N/A') }),
      ),
    ),
  },
);
const legs = ['warm', 'U', 'B', 'M', 'panel'];
const counters = object(
  { request_cache_hits: maybe(int), query_cache_hits: maybe(int) },
  {
    request_cache_enabled: maybe(flag),
    query_cache_enabled: maybe(flag),
    request_cache_series: one('absent'),
  },
);
const job = { wall: num, valid: int };
const schemas = {
  'cache-stats.json': object({
    engine,
    legs: object(all(legs, object({ before: counters, after: counters }))),
  }),
  'block.json': object({
    engine,
    release: ref,
    phaseMs: object(all(['U', 'B', 'M'], num)),
    B: object(job),
    M: object({
      ...job,
      overlap: int,
      quarters: list(list(int, 2), 4),
      drain: list(int, 2),
      sustained: flag,
    }),
    files: object(
      all(['requests.ndjson', 'batches.ndjson', 'cache-stats.json'], ref),
    ),
  }),
  'es-audit.json': object(
    {
      run: one('E21', 'E-new'),
      reviewer: maybe(ref),
      details: object(
        all(
          audited,
          object({
            observed: flag,
            expected: one(true),
            reason: one('verified', 'missing-or-mismatch'),
          }),
        ),
      ),
      checks: object(all(audited, flag)),
      status: verdict,
      failure: maybe(
        object({
          run: one('E21'),
          proof: ref,
          reconciled: one(true),
          reason: one('corrupt', 'incompatible', 'lost'),
          evidence: ref,
        }),
      ),
      wall: maybe(num),
      L: maybe(num),
      root: maybe(ref),
      engine: maybe(object({ platform: ref, config: ref })),
      handoff: maybe(ref),
      id: ref,
    },
    { claim: maybe(ref) },
  ),
  'pass-manifest.json': object({
    bootId: uuid,
    zone: one(P.zone),
    flavor: one(...Object.values(P.roles).map(([flavor]) => flavor)),
    kernel: text(/^\d+\.\d+[A-Za-z0-9.+~_-]{0,59}$/),
    fsUuid: uuid,
    mountOptions: text(
      /^[a-z_]+(?:=[a-z0-9]{1,16})?(?:,[a-z_]+(?:=[a-z0-9]{1,16})?)*$/,
    ),
    phase: one(
      ...new Set([
        ...enums.phase,
        ...Object.keys(P.PASS.serve),
        ...Object.keys(P.FAIL.serve),
      ]),
    ),
    phaseHash: ref,
    inventoryHash: ref,
    inodes: num,
    latency: num,
    queueDepth: num,
    dirtyBytes: num,
    iops: one(5000),
    source: ref,
    summary: groups,
    windows: object({}, all(['snapshot', 'restore', 'B', 'M'], groups)),
    sealed: ref,
  }),
  'phase-0.json': object(
    {
      pins: object(
        all(['release', 'backend', 'mapping', 'ES', 'surch', 'plan'], ref),
      ),
      exclusions: list(exclusion, forms.length),
      matrix: list(
        object(
          {
            size,
            engine,
            form,
            positive: flag,
            variant: int,
            mode: one(
              'standard',
              'size10000',
              'empty',
              'json-single',
              'csv-single',
              'json-multi',
              'csv-multi',
            ),
            matched: flag,
          },
          { threw: one(true) },
        ),
        1e4,
      ),
      rows: list(
        object({
          size,
          engine,
          form,
          planned: int,
          attempted: int,
          completed: int,
          compared: int,
          errors: list(int, 100),
          status: one('SUPPORTED', 'UNSUPPORTED', 'WRONG', 'OPEN'),
        }),
        1e3,
      ),
      sorts: list(
        list(
          object({
            field: one('SEXE', 'DATE_NAISSANCE_NORM'),
            direction: one('asc', 'desc'),
            eligible: flag,
            walk: flag,
          }),
          4,
        ),
        3,
      ),
      cache: list(
        object({
          size,
          engine,
          route: form,
          control: one(true),
          calls: int,
          request: int,
          query: maybe(int),
        }),
        100,
      ),
      negatives: list(
        object({
          size,
          engine,
          control: one(
            'missing-key',
            'nonadvancing-key',
            'missing-terminal',
            'unmapped-department',
          ),
          pages: maybe(int),
          buckets: maybe(int),
        }),
        24,
      ),
      latency: list(
        object({
          form,
          p: one(0.5, 0.95),
          es: num,
          surch: num,
          n: int,
          distinct: int,
        }),
        7,
      ),
      decision: one('GO', 'NO-GO'),
      full: one('verified', 'deferred'),
      id: ref,
    },
    {
      authorized: list(form, forms.length),
      pressure: one(true),
      fault: one('latency', 'pressure', 'contract'),
    },
  ),
  'decision.json': object(
    { decision: verdict, P3: verdict },
    {
      resources: list(performanceRow, 64),
      forms: list(form, forms.length),
      excluded: list(exclusion, forms.length),
      index: object(
        { P4: verdict, strict: verdict, dispersion: one('not measured') },
        {
          ratio: num,
          ratios: triple,
          es: object({ n: int, wall: num, rate: num }),
          surch: object({
            n: int,
            walls: triple,
            rates: triple,
            ...all(['mean', 'median', 'range', 'sd', 'cv', 'spread'], num),
          }),
        },
      ),
      scale: verdict,
      gates: object(
        all(
          ['physical', 'restoreE', 'restoreS', 'mirror', 'cleanup', 'offline'],
          verdict,
        ),
      ),
      ...all(['U', 'B', 'M', 'panel'], leg),
    },
  ),
};
export function artifact(name, value) {
  if (['READY.json', 'DONE.json', 'PARTIAL.json'].includes(name)) {
    const marker = sanitize(value);
    check(name === marker.status + '.json');
    return JSON.stringify(marker);
  }
  check(Object.hasOwn(schemas, name), 'artifact');
  return JSON.stringify(schemas[name](value));
}
