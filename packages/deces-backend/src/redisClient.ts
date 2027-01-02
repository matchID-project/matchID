import Redis, { RedisOptions } from 'ioredis';
import loggerStream from './logger';
import { isReadonlyCopy } from './backendMode';

/**
 * Shared Redis client for non-BullMQ usage (OTP store, rate-limit, etc.).
 *
 * This module owns a single lazy ioredis connection driven by the standard
 * REDIS_HOST / REDIS_PORT env vars that the K8s manifests already inject (see
 * deploy/k8s/base/deces-backend.deployment.yaml). Falls back to host "redis"
 * for the legacy docker-compose layout.
 */

const log = (json: any) => {
  loggerStream.write(JSON.stringify({
    backend: {
      'server-date': new Date(Date.now()).toISOString(),
      ...json,
    },
  }));
};

export const buildRedisConnectionOptions = (): RedisOptions => ({
  host: process.env.REDIS_HOST || 'redis',
  port: Number(process.env.REDIS_PORT) || 6379,
});

const buildOptions = (): RedisOptions => ({
  ...buildRedisConnectionOptions(),
  // Keep retry strategy bounded so a Redis blip cannot wedge the event loop
  // forever, but allow ioredis to queue the first OTP command while the lazy
  // singleton establishes its initial connection.
  maxRetriesPerRequest: 3,
  enableOfflineQueue: true,
  retryStrategy: (times: number) => Math.min(times * 200, 2000),
  lazyConnect: false,
});

let client: Redis | null = null;

export const getRedisClient = (): Redis => {
  if (isReadonlyCopy()) {
    throw new Error('Redis client is disabled in readonly_copy mode');
  }
  if (!client) {
    client = new Redis(buildOptions());
    client.on('error', (err) => {
      log({ warn: 'Redis client error', details: err && err.message });
    });
  }
  return client;
};

/**
 * Test/teardown hook: swap the singleton out (used by ioredis-mock in specs).
 * Not exported through index.ts; only specs should reach for this.
 */
export const __setRedisClientForTests = (mock: Redis | null) => {
  client = mock;
};

export const checkRedisHealth = async (): Promise<boolean> => {
  if (isReadonlyCopy()) {
    return false;
  }
  try {
    const redis = getRedisClient();
    await redis.ping();
    return true;
  } catch (error) {
    log({
      redisError: error instanceof Error ? error.message || error.toString() : String(error),
      redisStack: error instanceof Error ? error.stack : undefined,
      msg: 'Redis health check failed',
    });
    return false;
  }
};
