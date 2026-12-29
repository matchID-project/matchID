#!/usr/bin/env node
// load-driver-patch.mjs — copie dérivée du pilote de charge des VM, avec
// `request_cache=false` sur chaque `_search` MESURÉE.
// Référence : tmp/studies/es-to-rust/global-campaign-v1.md §3 (B11) et revue
// globale R20.
//
// Pourquoi (R20) : le pilote d'origine (`scripts/bench/deces-backend-load.ts`,
// surch `d209516:134-144`) fait une passe de chauffe non mesurée puis rejoue
// les mêmes corps à chaque round mesuré. ES 8.6 met en cache les réponses
// `size: 0` (les deux formes /agg) dans le cache de requête du shard, et surch
// met en cache les réponses entières des recherches mono-index sans scroll.
// Les p95 mesurés des formes /agg compareraient alors « réponse en cache »
// (ES) à « réponse calculée » (surch), et P1 tomberait sur un artefact.
//
// Ce que la copie dérivée change, et rien d'autre :
//   1. `send(entry, measured)` et `run(entries, inflight, measured)` ;
//   2. l'URL d'une `_search` mesurée gagne `request_cache=false` (les deux
//      moteurs l'honorent) ; `_msearch` et `_search/scroll` sont intacts ;
//   3. un round informatif avec caches OUVERTS, avant les rounds mesurés,
//      rapporté séparément (`driver_patch.cache_on_round`) ;
//   4. un en-tête et un bloc `driver_patch` dans le rapport, qui disent d'où
//      vient la copie (sha256 de la source, liste des ancres remplacées) ;
//   5. (fix3) une sonde par passe, lue avant et après CHAQUE passe, hors de la
//      fenêtre chronométrée. `PASS_PROBE=surch` (ou `ORDERED_SORT_METRIC=1`) :
//      `/_prometheus_metrics`, compteurs `surch_field_sort_ordered_terms_total`
//      (addendum 2026-12-07 : un compteur qui ne grandit pas signale un tri
//      retombé sur le chemin `_source`, P1 OPEN) et `surch_search_cache_hit_total` ;
//      `PASS_PROBE=es` : `_stats/request_cache` (`hit_count`). Le rapport porte
//      `driver_patch.pass_probe` (passes, `measured_request_cache_hits` = somme
//      des deltas des SEULES passes mesurées, W1-13) et
//      `driver_patch.ordered_sort.passes[]` (`kind`, `measured`, `before`,
//      `after`, `grew`).
//
// Aucune écriture dans la source (~/src/surch est en lecture seule côté banc) :
//   node load-driver-patch.mjs --source <src.ts> --dest <out.ts> \
//     [--provenance <out.json>] [--harness-commit d209516]
//
// Sort en 1, sans rien écrire, si une ancre manque ou apparaît deux fois : une
// source qui n'est pas celle épinglée doit faire échouer le banc, pas produire
// une copie muette.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const SCHEMA = 'campaign-v1/load-driver-patch';

function args() {
  const out = new Map();
  for (let i = 2; i < process.argv.length; i += 2) out.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
  return out;
}

const a = args();
const source = a.get('source');
const dest = a.get('dest');
const provenance = a.get('provenance');
const harnessCommit = a.get('harness-commit') || null;
if (!source || !dest) {
  process.stderr.write('usage: load-driver-patch.mjs --source <src.ts> --dest <out.ts> [--provenance <out.json>] [--harness-commit <sha>]\n');
  process.exit(2);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Ancres exactes de `deces-backend-load.ts@2c9f9bec` (B1, 2026-12-22 : `run()`
// multi-lignes rendant `offered`/`completed`, chauffe comptabilisée). Chacune
// doit apparaître une fois et une seule.
const PATCHES = [
  {
    id: 'send-measured-param',
    from: 'async function send(entry: Entry): Promise<Sample> {',
    to: 'async function send(entry: Entry, measured = false): Promise<Sample> {',
  },
  {
    id: 'no-request-cache-helper',
    from:
      "const retargetLine = (line: unknown) =>\n  line && typeof line === 'object' && 'index' in (line as Record<string, unknown>) ? { index } : line;",
    to:
      "const retargetLine = (line: unknown) =>\n  line && typeof line === 'object' && 'index' in (line as Record<string, unknown>) ? { index } : line;\n" +
      '// campaign-v1 R20: a measured search must not be answered from a response\n' +
      "// cache (ES caches size:0 /agg in its shard request cache, surch caches whole\n" +
      '// _search responses). Both engines honour request_cache=false. /_msearch and\n' +
      '// scroll pages are left untouched: neither engine caches them.\n' +
      'const noRequestCache = (path: string) =>\n' +
      "  path.includes('/_search') ? path + (path.includes('?') ? '&' : '?') + 'request_cache=false' : path;\n" +
      '// campaign-v1 fix3: per-pass probe, read before and after EVERY pass (warm-up,\n' +
      '// cache-on round, each measured round), outside the timed window of the pass.\n' +
      '// PASS_PROBE=surch (or ORDERED_SORT_METRIC=1): /_prometheus_metrics, for\n' +
      '//   surch_field_sort_ordered_terms_total (addendum 2026-12-07: single-field sorts\n' +
      '//   must take the ordered term-walk; a counter that does not grow means a silent\n' +
      '//   fallback to the _source path, and the verdict keeps P1 OPEN) and\n' +
      '//   surch_search_cache_hit_total;\n' +
      '// PASS_PROBE=es: /_stats/request_cache, _all.total.request_cache.hit_count.\n' +
      '// The request-cache delta summed over MEASURED passes is the R20 evidence\n' +
      '// (review W1-13): neither the warm-up nor the cache-on round can leak into it.\n' +
      "const ORDERED_SORT_METRIC = 'surch_field_sort_ordered_terms_total';\n" +
      "const SURCH_CACHE_METRIC = 'surch_search_cache_hit_total';\n" +
      "const PASS_PROBE = process.env.PASS_PROBE || (process.env.ORDERED_SORT_METRIC === '1' ? 'surch' : '');\n" +
      'const probePasses: Array<Record<string, any>> = [];\n' +
      'type Probe = { http_status: number | null; present: boolean; value: number | null; request_cache_hits: number | null };\n' +
      'function promCounter(text: string, name: string): { present: boolean; value: number } {\n' +
      '  let value = 0;\n' +
      '  let present = false;\n' +
      "  for (const line of text.split('\\n')) {\n" +
      '    if (!line.startsWith(name)) continue;\n' +
      '    let rest = line.slice(name.length);\n' +
      "    if (rest.startsWith('{')) rest = rest.slice(rest.indexOf('}') + 1);\n" +
      "    else if (!rest.startsWith(' ')) continue;\n" +
      '    const n = Number(rest.trim().split(/\\s+/)[0]);\n' +
      '    if (Number.isFinite(n)) {\n' +
      '      value += n;\n' +
      '      present = true;\n' +
      '    }\n' +
      '  }\n' +
      '  return { present, value };\n' +
      '}\n' +
      'async function probe(): Promise<Probe> {\n' +
      '  try {\n' +
      "    if (PASS_PROBE === 'es') {\n" +
      "      const response = await fetch(url + '/_stats/request_cache');\n" +
      '      if (response.status !== 200) return { http_status: response.status, present: false, value: null, request_cache_hits: null };\n' +
      '      const json = (await response.json()) as any;\n' +
      '      const hits = json?._all?.total?.request_cache?.hit_count;\n' +
      "      return { http_status: 200, present: false, value: null, request_cache_hits: typeof hits === 'number' ? hits : null };\n" +
      '    }\n' +
      "    const response = await fetch(url + '/_prometheus_metrics');\n" +
      '    const text = await response.text();\n' +
      '    if (response.status !== 200) return { http_status: response.status, present: false, value: null, request_cache_hits: null };\n' +
      '    // Both counters are registered on first use: absent with a 200 answer is a true zero.\n' +
      '    const sorted = promCounter(text, ORDERED_SORT_METRIC);\n' +
      '    return { http_status: 200, present: sorted.present, value: sorted.value, request_cache_hits: promCounter(text, SURCH_CACHE_METRIC).value };\n' +
      '  } catch {\n' +
      '    return { http_status: null, present: false, value: null, request_cache_hits: null };\n' +
      '  }\n' +
      '}\n' +
      'const delta = (a: number | null | undefined, b: number | null | undefined) =>\n' +
      "  typeof a === 'number' && typeof b === 'number' ? b - a : null;\n" +
      'function probeSummary() {\n' +
      '  if (!PASS_PROBE) return null;\n' +
      '  const measured = probePasses.filter((p) => p.measured);\n' +
      '  const deltas = measured.map((p) => p.cache_hits_delta);\n' +
      '  return {\n' +
      '    probe: PASS_PROBE,\n' +
      '    passes: probePasses,\n' +
      '    measured_request_cache_hits:\n' +
      "      measured.length > 0 && deltas.every((d) => typeof d === 'number') ? deltas.reduce((s, d) => s + d, 0) : null,\n" +
      '  };\n' +
      '}',
  },
  {
    id: 'measured-fetch-url',
    from: '    const response = await fetch(url + retarget(entry.request.path), {',
    to:
      '    const path = retarget(entry.request.path);\n' +
      '    const response = await fetch(url + (measured ? noRequestCache(path) : path), {',
  },
  {
    id: 'run-measured-param',
    // Signature complète : `probeBefore` doit être inséré juste après l'accolade.
    from:
      'async function run(\n' +
      '  entries: Entry[],\n' +
      '  inflight: number,\n' +
      '): Promise<{ samples: Sample[]; wallMs: number; offered: number; completed: number }> {',
    to:
      'async function run(\n' +
      '  entries: Entry[],\n' +
      '  inflight: number,\n' +
      '  measured = false,\n' +
      '): Promise<{ samples: Sample[]; wallMs: number; offered: number; completed: number }> {\n' +
      '  const probeBefore = PASS_PROBE ? await probe() : null;',
  },
  {
    id: 'run-probe-after',
    // Ancre réduite au préfixe du retour : la queue (`offered, completed…`)
    // passe telle quelle après le `wallMs` calculé.
    from: '  return { samples, wallMs: performance.now() - t0,',
    to:
      '  const wallMs = performance.now() - t0;\n' +
      '  if (PASS_PROBE) {\n' +
      '    const probeAfter = await probe();\n' +
      '    const sortDelta = delta(probeBefore?.value, probeAfter.value);\n' +
      '    probePasses.push({\n' +
      '      pass: probePasses.length,\n' +
      "      kind: entries.length > 0 && entries[0].request.body_ndjson !== undefined ? 'link' : 'search',\n" +
      '      measured,\n' +
      '      requests: entries.length,\n' +
      '      before: probeBefore,\n' +
      '      after: probeAfter,\n' +
      "      grew: PASS_PROBE === 'surch' && sortDelta !== null ? sortDelta > 0 : null,\n" +
      '      cache_hits_delta: delta(probeBefore?.request_cache_hits, probeAfter.request_cache_hits),\n' +
      '    });\n' +
      '  }\n' +
      '  return { samples, wallMs,',
  },
  {
    id: 'run-passes-measured',
    from: '      samples.push(await send(entry));',
    to: '      samples.push(await send(entry, measured));',
  },
  {
    id: 'search-warmup-and-cache-on-round',
    from: '  const warmSearch = await run(searchOrder, concurrency); // warm-up: latency unmeasured, validity counted',
    to:
      '  const warmSearch = await run(searchOrder, concurrency, false); // warm-up: latency unmeasured, validity counted\n' +
      '  // campaign-v1 R20: one informative round with caches ON, reported separately;\n' +
      '  // every measured round below bypasses the cache (request_cache=false).\n' +
      '  // CACHE_ON_ROUND=0 drops it (the runner measures ES request-cache hits per\n' +
      '  // leg and needs the informative round out of the delta).\n' +
      '  const cacheOnRound =\n' +
      "    process.env.CACHE_ON_ROUND === '0' ? { samples: [], wallMs: 0 } : await run(searchOrder, concurrency, false);",
  },
  {
    id: 'search-measured-round',
    from: '    const { samples, wallMs, offered } = await run(searchOrder, concurrency);',
    to: '    const { samples, wallMs, offered } = await run(searchOrder, concurrency, true);',
  },
  {
    id: 'link-warmup',
    // Sans le commentaire de chauffe : il reste en place après le `false` ajouté.
    from: '  const warmLink = await run(links, linkConcurrency);',
    to: '  const warmLink = await run(links, linkConcurrency, false);',
  },
  {
    id: 'link-measured-round',
    from: '    const { samples, wallMs, offered } = await run(links, linkConcurrency);',
    to: '    const { samples, wallMs, offered } = await run(links, linkConcurrency, true);',
  },
  {
    id: 'report-provenance',
    from: "    schema: 'surch.bench.deces_backend_load.v1',",
    to:
      "    schema: 'surch.bench.deces_backend_load.v1',\n" +
      '    // campaign-v1 R20: what this copy is and where it comes from.\n' +
      '    driver_patch: {\n' +
      "      schema: 'campaign-v1/load-driver-patch',\n" +
      '      measured_request_cache: false,\n' +
      '      cache_on_round: { wall_ms: round(cacheOnRound.wallMs), ...summarize(cacheOnRound.samples) },\n' +
      "      ordered_sort: PASS_PROBE === 'surch' ? { metric: ORDERED_SORT_METRIC, passes: probePasses } : null,\n" +
      '      pass_probe: probeSummary(),\n' +
      '    },',
  },
];

let src;
try {
  src = readFileSync(source, 'utf8');
} catch (error) {
  process.stderr.write(`load-driver-patch: source illisible (${source}) : ${error.message}\n`);
  process.exit(1);
}
const sourceSha = sha256(src);

const problems = [];
for (const patch of PATCHES) {
  const occurrences = src.split(patch.from).length - 1;
  if (occurrences !== 1) problems.push(`${patch.id}: ${occurrences} occurrence(s) au lieu de 1`);
}
if (problems.length > 0) {
  process.stderr.write(
    `load-driver-patch: source inattendue (${source}) — aucune copie écrite :\n  ${problems.join('\n  ')}\n`,
  );
  process.exit(1);
}

let out = src;
for (const patch of PATCHES) out = out.replace(patch.from, patch.to);
const header =
  `// DERIVED COPY — do not edit. Built by packages/engine-bench/campaign/load-driver-patch.mjs\n` +
  `// from ${basename(source)} (sha256 ${sourceSha}) for campaign-v1 R20:\n` +
  '// every measured _search carries request_cache=false. See the patch tool for the list.\n';
out = header + out;

writeFileSync(dest, out);
const prov = {
  schema: SCHEMA,
  at: new Date().toISOString(),
  source,
  source_sha256: sourceSha,
  dest,
  dest_sha256: sha256(out),
  harness_commit: harnessCommit,
  patches: PATCHES.map((p) => p.id),
  measured_request_cache: false,
  reason: 'campaign-v1 R20: ES shard request cache answers size:0 /agg, surch caches whole _search responses',
};
if (provenance) writeFileSync(provenance, JSON.stringify(prov, null, 2) + '\n');
process.stdout.write(JSON.stringify(prov) + '\n');
