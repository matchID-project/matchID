import { check, hash, P } from './reframe.mjs';
import { readback, settings } from './serving.mjs';
import { settled } from './monthly.mjs';
import { sortProof } from './phase-0.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';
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
  const live = await io.inspect();
  check(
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
  check(await io.firstQuery());
  const wall = io.now() - start;
  check(wall >= 30 && wall <= (previous ? 120 : es ? 660 : 360));
  if (!es) check(equal(sortProof(await io.controls()), pin.sorts));
  const baseline = await io.baseline();
  return {
    disk,
    generation: g.generation,
    uuid: live.uuid,
    segments: live.segments,
    wall,
    baseline,
  };
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  check(process.argv[2] === '--restore-body');
  console.log(JSON.stringify(restoreBody(process.argv[3])));
}
