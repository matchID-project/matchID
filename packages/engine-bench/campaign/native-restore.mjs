import { check, digest, hash, P } from './reframe.mjs';
import { readback, settings } from './serving.mjs';
import { settled } from './monthly.mjs';
import { sortProof } from './phase-0.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { outcome } from './attempts.mjs';
import { cacheReady, cacheSnapshot } from './timed-search.mjs';
import { preflight } from './phase-gate.mjs';
export function restoreBody(index) {
  check(/^deces-[a-z0-9-]+$/.test(index));
  return {
    indices: 'deces',
    rename_pattern: '^deces$',
    rename_replacement: index,
    include_global_state: false,
    include_aliases: false,
    index_settings: settings,
  };
}
export function snapshot(g, pin) {
  check(
    g &&
      g.immutable === true &&
      /^deces-[a-z0-9-]+$/.test(pin.index) &&
      (g.slot !== 'E-new' ||
        (hash(pin.closedFailure) && g.closedFailure === pin.closedFailure)) &&
      ['ES', 'surch'].includes(g.engine) &&
      g.engine === pin.engine &&
      g.slot === (g.engine === 'surch' ? 'S-A' : pin.reference) &&
      ['S-A', 'E21', 'E-new'].includes(g.slot) &&
      !(g.engine === 'ES' && g.slot === 'S-A'),
  );
  check(
    g.prefix &&
      g.codec &&
      g.prefix === pin.prefix &&
      g.codec === pin.codec &&
      g.success === true &&
      g.shards === 1 &&
      g.failed === 0 &&
      g.docs === P.docs &&
      g.alias === 'deces',
  );
  for (const key of ['generation', 'root', 'image', 'recipe', 'inventory'])
    check(hash(g[key]) && g[key] === pin[key]);
}
export async function restore(io, pin, previous) {
  const start = io.now(),
    g = await io.generation();
  snapshot(g, pin);
  const es = g.engine === 'ES';
  check((await io.engines()).length === 0 && (await io.isolated()));
  const disk = await io.disk();
  check(disk.block && disk.volume);
  if (previous)
    check(
      es &&
        previous.disk.block === disk.block &&
        previous.disk.volume === disk.volume &&
        previous.generation === g.generation,
    );
  else check(disk.blank === true && disk.fresh === true && (await io.drop()));
  if (previous) await io.reopen(previous);
  else await io.native(g, es ? restoreBody(pin.index) : undefined);
  check(equal(await io.engines(), [g.engine]));
  const live = await io.inspect('?flat_settings=true&include_defaults=true');
  check(
    live.image === pin.image &&
      live.alias === 'deces' &&
      live.index === pin.index &&
      live.green &&
      live.readOnly &&
      live.generation === g.generation &&
      live.uuid &&
      hash(live.segments),
  );
  if (previous)
    check(previous.uuid === live.uuid && previous.segments === live.segments);
  if (es) readback(live.settings, pin.index);
  else check(live.dateMetadata === true);
  for (const name of [pin.index, 'deces']) settled(await io.counts(name));
  const path = '/deces/_search?request_cache=false';
  check((await io.firstQuery(path)) === true);
  const wall = io.now() - start;
  check(
    Number.isFinite(wall) &&
      wall >= 29.999 &&
      wall <= (previous ? 120 : es ? 660 : 360),
  );
  const warm = await io.controls(path);
  if (es)
    check(
      warm === true ||
        (Array.isArray(warm) &&
          warm.length === 4 &&
          warm.every((x) => x.ok === true)),
    );
  else check(equal(sortProof(warm), pin.sorts));
  const baseline = await io.baseline();
  check(
    cacheReady(es ? 'es' : 'surch', baseline) &&
      baseline.request_cache_hits === 0 &&
      (!es || baseline.query_cache_hits === 0),
    'baseline',
  );
  return {
    disk,
    index: live.index,
    generation: g.generation,
    uuid: live.uuid,
    segments: live.segments,
    wall,
    baseline,
  };
}
// The image decides first. Only the declared non-engine members of the bench
// stack may carry an engine word in their name.
function engineOf(line, container) {
  const [name, image = ''] = line.split('\t');
  if (name === container || /elasticsearch/.test(image)) return ['ES'];
  if (/surch/.test(image)) return ['surch'];
  if (/^engine-bench-ext-(es|surch)-(proxy|backend|redis|smtp)$/.test(name))
    return [];
  if (/^engine-bench-ext-es/.test(name)) return ['ES'];
  return /surch|^engine-bench-ext-/.test(name) ? ['surch'] : [];
}
// The adapter used by `run-b.sh --reopen` for the untimed ES proof. It starts
// the closed container and reads everything it can from the live engine. The
// provider Block and isolation come from the pinned host adapter.
export function proof(
  { url, container, generation, previous, host },
  {
    docker,
    request = fetch,
    sleep = (s) => new Promise((r) => setTimeout(r, 1000 * s)),
    now = () => performance.now() / 1000,
  },
) {
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(url) && /^[\w.-]+$/.test(container));
  async function call(path, body) {
    const r = await request(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    check(r.ok);
    return r.json();
  }
  const writes = async () =>
    (await call('/' + previous.index + '/_stats/indexing')).indices[
      previous.index
    ].total.indexing.index_total;
  return {
    now,
    generation: () => generation,
    isolated: () => host.isolated === true,
    engines: () =>
      docker(['ps', '--no-trunc', '--format', '{{.Names}}\t{{.Image}}'])
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => engineOf(line, container)),
    disk() {
      const volumes = docker([
        'inspect',
        '--format',
        '{{range .Mounts}}{{println .Name}}{{end}}',
        container,
      ]).split('\n');
      check(volumes.includes(host.disk.volume));
      return host.disk;
    },
    async reopen() {
      docker(['start', container]);
      for (const start = now(); now() - start < 120; await sleep(1)) {
        try {
          const h = await call('/_cluster/health/deces?wait_for_status=green');
          if (h.status === 'green' && h.timed_out === false) return;
        } catch {
          /* the JVM is still starting */
        }
      }
      throw Error('reopen deadline');
    },
    async inspect() {
      const names = Object.keys(await call('/_alias/deces'));
      check(names.length === 1);
      const [index] = names;
      const settings = await call(
          '/' + index + '/_settings?flat_settings=true&include_defaults=true',
        ),
        s = settings[index].settings;
      const shards = (await call('/' + index + '/_segments')).indices[index]
        .shards;
      const segments = digest(
        Object.entries(shards)
          .map(([shard, copies]) => [
            shard,
            copies.map((copy) =>
              Object.entries(copy.segments)
                .map(([k, v]) => [k, v.num_docs, v.size_in_bytes])
                .sort(),
            ),
          ])
          .sort(([a], [b]) => a - b),
      );
      const same =
        s['index.uuid'] === previous.uuid && segments === previous.segments;
      return {
        alias: 'deces',
        image: docker(['inspect', '--format', '{{.Image}}', container])
          .trim()
          .replace(/^sha256:/, ''),
        index,
        settings,
        segments,
        uuid: s['index.uuid'],
        green: (await call('/_cluster/health/deces')).status === 'green',
        readOnly: String(s['index.blocks.write']) === 'true',
        // ES stores no snapshot generation. Only the UUID and segments of the
        // earlier verified restore can link this volume to it.
        generation: same ? previous.generation : null,
      };
    },
    async counts(name) {
      const start = now(),
        baseline = await writes(),
        rows = [];
      do {
        if (rows.length) await sleep(5);
        const { count, _shards } = await call('/' + name + '/_count');
        rows.push({
          t: now() - start,
          docs: count,
          shards: _shards.failed === 0 ? _shards.successful : 0,
          writes: (await writes()) - baseline,
        });
      } while (rows.at(-1).t - rows[0].t < 30);
      return rows;
    },
    async controls(path) {
      for (const field of ['SEXE', 'DATE_NAISSANCE_NORM'])
        for (const direction of ['asc', 'desc'])
          outcome(
            await call(path, { size: 1, sort: [{ [field]: direction }] }),
            previous.index,
          );
      return true;
    },
    async firstQuery(path) {
      const [r] = outcome(
        await call(path, {
          size: 1,
          query: { match_all: {} },
        }),
        previous.index,
      );
      return r.hits.length === 1;
    },
    async baseline() {
      const x = await cacheSnapshot(url, previous.index, 'es', {
        profile: 'reframe',
      });
      check(cacheReady('es', x) && x.request_cache_enabled === false);
      return x;
    },
  };
}
// The caller names what to reopen. It never states host facts: isolation, the
// Block and the digest of the earlier restore come from `host`, read by the
// adapter whose bytes the release approved.
export async function reopen(request, host, pin, system) {
  check(
    pin?.engine === 'ES' &&
      request.previous?.index === pin.index &&
      !('host' in request),
  );
  check(
    host?.isolated === true &&
      typeof host.disk?.block === 'string' &&
      host.disk.block &&
      typeof host.disk.volume === 'string' &&
      host.disk.volume &&
      host.previous === digest(request.previous),
    'host evidence',
  );
  return restore(proof({ ...request, host }, system), pin, request.previous);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const [mode, arg] = process.argv.slice(2);
    if (mode === '--restore-body')
      console.log(JSON.stringify(restoreBody(arg)));
    else if (mode === '--readback') readback(JSON.parse(readFileSync(0)), arg);
    else if (mode === '--restore') {
      const { io, release } = await (
        await import('./release-adapter.mjs')
      ).context('restore', arg);
      console.log(JSON.stringify(await restore(io, release.restore)));
    } else {
      check(mode === '--reopen');
      preflight();
      // The pin and the host adapter come from the verified release, never from
      // the request.
      const { io, release } = await (
        await import('./release-adapter.mjs')
      ).context('reopen', arg);
      const request = JSON.parse(readFileSync(arg));
      const docker = (args) =>
        execFileSync(process.env.REFRAME_DOCKER || '/usr/bin/docker', args, {
          encoding: 'utf8',
          timeout: 60000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
      console.log(
        JSON.stringify(
          await reopen(request, await io.host(), release.restore, { docker }),
        ),
      );
    }
  } catch {
    console.error('Restore gated');
    process.exitCode = 2;
  }
}
