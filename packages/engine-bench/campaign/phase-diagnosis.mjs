// A scale receipt may contain only a local source location and an approved
// reason. Never copy exception messages, stack frames or Docker stderr into it.
export function phaseLocation(error) {
  const frames = error?.stack?.split('\n').slice(1) ?? [];
  return frames.filter((frame) => !/^\s+at check \(/.test(frame))
    .map((frame) => /^\s+at .*\/campaign\/([a-z][a-z0-9-]*\.mjs):(\d+):\d+\)?$/.exec(frame))
    .find(Boolean)?.slice(1).join(':');
}

const cacheHitReason = /^cache hits (before|after) (request|query) ([1-9]\d{0,15})$/;
const driverReasons = new Set([
  'deadline', 'validation', 'other', 'meter missing', 'cache policy',
  'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'ENOENT',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT',
  'result window limit', 'search bucket limit', 'bucket limit or truncated aggregation',
  'no eligible narrow filter', 'no eligible wide filter', 'no shared query pool',
  'no shared wide probe filter', 'no CSV capture', 'backend rejected search',
  'observer rejected an engine response', 'observer worker failed', 'bulk queue observation unavailable',
  'unstable or invalid indexed count', 'incomplete snapshot', 'incomplete restore',
  'cross-engine F16 baseline unavailable', 'F16 source order or UID validation failed',
]);

const httpReason = /^HTTP ([1-5]\d{2})$/;
export const safeDriverReason = (reason) =>
  driverReasons.has(reason) || httpReason.test(reason) || cacheHitReason.test(reason);

export function driverDiagnosis(stderr) {
  const match = /^scale failure ([a-z][a-z0-9-]*\.mjs):(\d+) ([^\n]+)$/m.exec(stderr);
  if (!match) return;
  const [, file, line, reason] = match;
  const hits = cacheHitReason.exec(reason);
  if (hits) {
    const [, boundary, counter, count] = hits;
    if (Number.isSafeInteger(Number(count)))
      return { file, line: Number(line), code: 'cache hits', boundary, counter, count: Number(count), reason };
  }
  const http = httpReason.exec(reason);
  if (http)
    return { file, line: Number(line), code: 'HTTP', httpStatus: Number(http[1]), reason };
  if (driverReasons.has(reason))
    return { file, line: Number(line), code: reason, reason };
}
