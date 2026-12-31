import loggerStream from './logger';

const maxTimeoutMs = 30_000;
const maxBreakerThreshold = 1000;
const maxBreakerMs = 600_000;
const maxCopiesInFlight = 100;
const maxCopiesQueued = 1000;

export const log = (json: Record<string, unknown>) => {
  loggerStream.write(JSON.stringify({
    backend: {
      'server-date': new Date(Date.now()).toISOString(),
      ...json
    }
  }));
};

export interface BreakerConfig {
  breaker: boolean;
  breakerThreshold: number;
  breakerWindowMs: number;
  breakerOpenMs: number;
}

export interface SplitConfig extends BreakerConfig {
  baseUrl: string;
  percent: number;
  timeoutMs: number;
  copyPercent: number;
  copyTimeoutMs: number;
  copyMaxInFlight: number;
  copyMaxQueued: number;
}

const disabled: SplitConfig = {
  baseUrl: '', percent: 0, timeoutMs: 0, copyPercent: 0, copyTimeoutMs: 0, copyMaxInFlight: 0, copyMaxQueued: 0,
  breaker: false, breakerThreshold: 0, breakerWindowMs: 0, breakerOpenMs: 0,
};
let lastWarning = '';

export const resetConfigWarning = (): void => { lastWarning = ''; };

const isValidBaseUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
};

const parseInteger = (value: string, min: number, max: number): number | undefined => {
  const parsed = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  return parsed >= min && parsed <= max ? parsed : undefined;
};

// Any invalid setting disables both the split and the copy, leaving Elasticsearch alone.
export const readSplitConfig = (): SplitConfig => {
  const invalid: string[] = [];
  const read = (name: string, fallback = '') => process.env[name]?.trim() || fallback;
  const readInteger = (name: string, fallback: string, min: number, max: number): number => {
    const parsed = parseInteger(read(name, fallback), min, max);
    if (parsed === undefined) invalid.push(name);
    return parsed;
  };
  const baseUrl = read('SURCH_BASE_URL').replace(/\/+$/, '');
  const percent = readInteger('SURCH_TRAFFIC_PERCENT', '0', 0, 100);
  const timeoutMs = readInteger('SURCH_TIMEOUT_MS', '2000', 1, maxTimeoutMs);
  const copyPercent = readInteger('SURCH_COPY_PERCENT', '0', 0, 100);
  const copyTimeoutMs = readInteger('SURCH_COPY_TIMEOUT_MS', '10000', 1, maxTimeoutMs);
  const copyMaxInFlight = readInteger('SURCH_COPY_MAX_IN_FLIGHT', '10', 1, maxCopiesInFlight);
  const copyMaxQueued = readInteger('SURCH_COPY_MAX_QUEUED', '20', 0, maxCopiesQueued);
  const breakerFlag = read('SURCH_BREAKER', '1');
  if (!['0', '1'].includes(breakerFlag)) invalid.push('SURCH_BREAKER');
  const breakerThreshold = readInteger('SURCH_BREAKER_THRESHOLD', '10', 1, maxBreakerThreshold);
  const breakerWindowMs = readInteger('SURCH_BREAKER_WINDOW_MS', '60000', 1, maxBreakerMs);
  const breakerOpenMs = readInteger('SURCH_BREAKER_OPEN_MS', '30000', 1, maxBreakerMs);
  if (baseUrl ? !isValidBaseUrl(baseUrl) : percent > 0 || copyPercent > 0) invalid.push('SURCH_BASE_URL');

  const warning = invalid.join(', ');
  if (warning && warning !== lastWarning) {
    // Name the settings only: a rejected URL can contain credentials.
    log({level: 'warning', code: 'SURCH_SPLIT_CONFIG_INVALID', msg: `Invalid ${warning}; using Elasticsearch only`});
  }
  lastWarning = warning;
  if (warning || !baseUrl) return disabled;
  return {
    baseUrl, percent, timeoutMs, copyPercent, copyTimeoutMs, copyMaxInFlight, copyMaxQueued,
    breaker: breakerFlag === '1', breakerThreshold, breakerWindowMs, breakerOpenMs,
  };
};
