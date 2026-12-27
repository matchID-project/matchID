import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { check, P } from './reframe.mjs';
export const settings = {
  'index.number_of_replicas': 0,
  'index.requests.cache.enable': false,
  'index.queries.cache.enabled': false,
};
export function readback(data, index) {
  check(Object.keys(data).length === 1 && data[index]);
  for (const [key, v] of Object.entries(settings)) {
    const s = data[index].settings,
      flat = s?.[key],
      nested = key.split('.').reduce((o, k) => o?.[k], s);
    check(
      String(flat ?? nested) === String(v) &&
        (nested === undefined || String(nested) === String(v)),
      'cache policy',
    );
  }
}
export function stack(s) {
  for (const [name, [cpu, mem]] of Object.entries({
    engine: P.limits.engine,
    backend: P.limits.backend,
    redis: P.limits.redis,
    proxy: P.limits.proxy,
  })) {
    const c = s[name];
    check(
      c.cpu === cpu &&
        c.memory === mem * 1048576 &&
        c.swap === 0 &&
        c.logging === 'none',
    );
  }
  check(
    s.upstreams.length === 1 &&
      s.upstreams[0] === s.engine.id &&
      s.alias === 'elasticsearch' &&
      s.targets.length === 1 &&
      s.targets[0] === s.index &&
      /^deces-[a-z0-9-]+$/.test(s.index) &&
      s.online === true,
  );
  check(
    s.redis.maxmemory === 384 * 1048576 &&
      s.redis.policy === 'noeviction' &&
      s.redis.fsync === 'everysec' &&
      s.redis.empty === true,
  );
  check(
    s.backend.quota === P.limits.anonymous &&
      s.backend.workers.join() === '6,3' &&
      s.backend.level === 'error',
  );
  check(
    s.mail === 'discard' &&
      s.smtp?.logging === 'none' &&
      s.address === '127.0.0.1' &&
      s.mtls === true &&
      ['redis', 'backend'].every((k) => s[k].device === 'crypt'),
  );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    if (process.argv[2] === '--check') stack(JSON.parse(readFileSync(0)));
    else {
      check(process.argv[2] === '--live');
      const { io } = await (
        await import('./release-adapter.mjs')
      ).context('stack', process.argv[3]);
      const s = await io.inspect();
      check(
        s.index === process.env.REFRAME_INDEX &&
          s.port === Number(process.env.REFRAME_PORT),
      );
      stack(s);
    }
  } catch {
    process.exitCode = 2;
  }
}
