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
  'incomplete or invalid indexed identifier scan',
]);

const httpReason = /^HTTP ([1-5]\d{2})$/;
const errorTypes = new Set([
  'backend_job_limit', 'es_rejected_execution_exception', 'rejected_execution_exception',
  'too_many_requests_exception', 'too_many_requests', 'rate_limit_exceeded', 'search_phase_execution_exception',
  'circuit_breaking_exception', 'resource_exhausted', 'queue_full', 'search_queue_full', 'overloaded',
  'unclassified',
]);
const attributedHTTP = /^HTTP (429) (backend|engine|unknown) ([a-z_]+)(?: via HTTP ([1-5]\d{2}))?$/;
const httpDetails = (reason) => {
  const [, status, origin, errorType, apiStatus] = attributedHTTP.exec(reason) ?? [];
  if (errorTypes.has(errorType)) return { httpStatus: Number(status), origin, errorType,
    ...(apiStatus && { apiHttpStatus: Number(apiStatus) }) };
};

export function httpErrorType(text, origin) {
  try {
    const { error, msg } = JSON.parse(text);
    if (origin === 'backend' && /^There is already \d+ running or waiting jobs$/.test(msg))
      return 'backend_job_limit';
    const pending = [error];
    let type;
    for (const part of pending) {
      const value = part?.type ?? part;
      if (value === 'circuit_breaking_exception') return value;
      if (!type && value !== 'backend_job_limit' && errorTypes.has(value)) type = value;
      if (part?.caused_by) pending.push(part.caused_by);
      if (Array.isArray(part?.root_cause)) pending.push(...part.root_cause);
      if (Array.isArray(part?.failed_shards))
        for (const shard of part.failed_shards) if (shard?.reason) pending.push(shard.reason);
    }
    if (type) return type;
  } catch {
    // The response can be empty or use a non-JSON error format.
  }
  return 'unclassified';
}

export const safeDriverReason = (reason) =>
  driverReasons.has(reason) || httpReason.test(reason) || cacheHitReason.test(reason) ||
  Boolean(httpDetails(reason));

export function driverFailure(error, reason) {
  return 'scale failure ' + (phaseLocation(error) ?? '-') + ' ' + reason;
}

export function driverDiagnosis(stderr) {
  const match = /^scale failure (?:(?<file>[a-z][a-z0-9-]*\.mjs):(?<line>\d+)|-) (?<reason>[^\n]+)$/m.exec(stderr);
  if (!match) return;
  const { file, line, reason } = match.groups;
  const location = { file: file ?? null, line: line ? Number(line) : null };
  const hits = cacheHitReason.exec(reason);
  if (hits) {
    const [, boundary, counter, count] = hits;
    if (Number.isSafeInteger(Number(count)))
      return { ...location, code: 'cache hits', boundary, counter, count: Number(count), reason };
  }
  const details = httpDetails(reason);
  if (details) return { ...location, code: 'HTTP', ...details, reason };
  const http = httpReason.exec(reason);
  if (http)
    return { ...location, code: 'HTTP', httpStatus: Number(http[1]), reason };
  if (driverReasons.has(reason))
    return { ...location, code: reason, reason };
}

const hostCodes = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'EIO', 'ENOSPC', 'EMFILE', 'ENFILE', 'ENOMEM',
  'EAGAIN', 'EINTR', 'ETIMEDOUT', 'EPIPE', 'ECONNRESET', 'ECONNREFUSED', 'ESRCH', 'EINVAL',
  'ENOTDIR', 'ENODEV', 'EBADF', 'ECANCELED',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'ABORT_ERR', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE',
]);
const systemCalls = new Set(['open', 'read', 'stat', 'write', 'rename', 'spawn docker', 'spawnSync docker']);
const operations = new Set(['docker top', 'docker inspect', 'decode meter receipt', 'driver process']);
const signals = new Set(['SIGKILL', 'SIGTERM', 'SIGINT']);
const errorNames = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'TimeoutError', 'AbortError']);

export function meterCause(error) {
  const cause = error.cause ?? error;
  const code = hostCodes.has(cause.code) ? cause.code : null;
  const operation = operations.has(error.meterOperation) ? error.meterOperation : null;
  const signal = signals.has(cause.signal) ? cause.signal : null;
  return {
    errorType: errorNames.has(cause.name) ? cause.name : null,
    code,
    syscall: systemCalls.has(cause.syscall) ? cause.syscall : null,
    operation,
    signal,
    exitCode: operation && Number.isSafeInteger(cause.code ?? cause.status) ? cause.code ?? cause.status : null,
    timeout: cause.name === 'TimeoutError' || code === 'ETIMEDOUT' ||
      (operation === 'docker top' && cause.killed === true && signal === 'SIGKILL'),
  };
}
