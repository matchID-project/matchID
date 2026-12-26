import { createHmac, timingSafeEqual } from 'node:crypto';
import { check } from './reframe.mjs';
import { business } from './comparison.mjs';
const base64 = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
const user = 'bench@example.invalid';
export const csvCandidateNumber = 3;
export function issue(key, now = Math.floor(Date.now() / 1000)) {
  check(key.length >= 32);
  const body =
    base64({ alg: 'HS256', typ: 'JWT' }) +
    '.' +
    base64({
      user,
      scopes: ['user'],
      iat: now,
      exp: now + 300,
    });
  return (
    body + '.' + createHmac('sha256', key).update(body).digest('base64url')
  );
}
export function authorized(token, key, now = Math.floor(Date.now() / 1000)) {
  try {
    const [header, body, sig, ...rest] = token.split('.');
    const read = (x) => JSON.parse(Buffer.from(x, 'base64url'));
    const p = read(body);
    return (
      key.length >= 32 &&
      !rest.length &&
      read(header).alg === 'HS256' &&
      timingSafeEqual(
        createHmac('sha256', key)
          .update(header + '.' + body)
          .digest(),
        Buffer.from(sig, 'base64url'),
      ) &&
      p.user === user &&
      p.scopes?.length === 1 &&
      p.scopes[0] === 'user' &&
      Number.isInteger(p.iat) &&
      p.exp === p.iat + 300 &&
      p.iat <= now &&
      p.exp > now
    );
  } catch {
    return false;
  }
}
export function batches(wire, index) {
  check(/^deces-[a-z0-9-]+$/.test(index));
  check(wire.length === 22);
  wire.forEach((r, i) =>
    check(
      r.index === index &&
        r.batch === i &&
        r.items === 50 &&
        r.failed === 0 &&
        r.attempt === 1 &&
        r.end >= r.start &&
        (!i || wire[i - 1].end <= r.start),
    ),
  );
}
export function upload(rows) {
  check(rows.length === 1100 && rows.every((r, i) => r.ordinal === i + 1));
  const columns = [
    'ordinal',
    'lastName',
    'firstName',
    'birthDate',
    'deathDate',
    'birthDepartment',
    'birthCity',
    'sex',
    'prune',
    'fuzzy',
  ];
  const content =
    [
      columns.join(','),
      ...rows.map((r) =>
        columns
          .map((k) => '"' + String(r[k] ?? '').replaceAll('"', '""') + '"')
          .join(','),
      ),
    ].join('\n') + '\n';
  const body = new FormData();
  body.append('file', new Blob([content], { type: 'text/csv' }), 'bench.csv');
  body.append('chunkSize', '50');
  body.append('candidateNumber', String(csvCandidateNumber));
  return body;
}
export async function link(options) {
  const { result, wall } = await download(options);
  check(business(options.expected, options.score(result)));
  return { wall, valid: options.rows.length };
}

// Keep the raw download in the driver. A first real engine supplies observations
// for the paired rehearsal, never its own business oracle.
export async function download({
  base,
  token,
  index,
  rows,
  wire,
  send = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => performance.now(),
  timeoutMs = 150000,
}) {
  check(/^https?:\/\/127\.0\.0\.1:\d+\/deces\/api\/v1$/.test(base));
  check(
    // Visible ASCII only. It becomes one header value.
    typeof token === 'string' &&
      /^[\x21-\x7e]+$/.test(token) &&
      /^deces-[a-z0-9-]+$/.test(index),
  );
  const start = now(),
    signal = AbortSignal.timeout(timeoutMs);
  async function call(path, body) {
    const response = await send(base + '/search/' + path, {
      headers: { Authorization: 'Bearer ' + token },
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      body,
      signal,
    });
    check(response.ok, 'link status');
    return response.json();
  }
  const { id, msg } = await call('csv', upload(rows));
  check(
    msg === 'started' && typeof id === 'string' && /^[a-f0-9]{64}$/.test(id),
  );
  while (now() - start < timeoutMs) {
    await sleep(500);
    const result = await call('json/' + id);
    if (Array.isArray(result)) {
      const wall = now() - start;
      check(wall <= timeoutMs);
      batches(await wire(), index);
      return { wall, result, id };
    }
    check(result.id === id && ['active', 'wait'].includes(result.status));
  }
  throw Error('link deadline');
}
