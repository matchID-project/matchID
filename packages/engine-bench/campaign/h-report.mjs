#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { median, PASSES, readBodies } from './g-cpu.mjs';
import { BATCH_SIZES, MATCH_RULE, PARITY_COUNT } from './h-legs.mjs';

const COLD = ['cold'];
const WARM = Array.from({ length: PASSES }, (_, i) => i + 1);
const ENGINES = ['es', 'surch'];
const ENVELOPES = { P1: ENGINES, P2: ENGINES, P3: ['surch'], P1t: ['surch'] };
const ROUTES = ['GET /search', 'GET /id/:id'];
const bodyKey = ({ kind, i }) => `${kind}:${i}`;
const sum = (values) => values.reduce((total, value) => total + value, 0);
const ratio = (surch, es) => Number.isFinite(surch) && Number.isFinite(es) && es > 0 ? surch / es : null;
const successful = (row) => row?.status === 200 && !row.timedOut && row.invalid_response === false;
const route = (body) => ROUTES.find((name) => body.family === name || body.family.startsWith(name + ' '));

function json(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function ndjson(file) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

function p95(points, weighted) {
  const sorted = points.toSorted((a, b) => a.ms - b.ms);
  if (!weighted) return sorted[Math.ceil(sorted.length * 0.95) - 1]?.ms ?? null;
  const threshold = sum(sorted.map(({ weight }) => weight)) * 0.95;
  if (threshold <= 0) return null;
  let cumulative = 0;
  return sorted.find(({ weight }) => (cumulative += weight) >= threshold)?.ms ?? null;
}

function observations(bodies, passes, engines, rows, runs) {
  return bodies.map((body) => ({
    ...body,
    passes: passes.map((pass) => Object.fromEntries(engines.map((engine) => {
      const row = rows.get(`${engine}:${pass}:${bodyKey(body)}`);
      return [engine, { row, usable: runs[engine]?.cache?.valid === true && successful(row) }];
    }))),
  }));
}

function weightedCpu(bodies, engines) {
  const pair = (pass) => engines.every((engine) => pass[engine].usable && Number.isFinite(pass[engine].row.cpu_us));
  const retained = bodies.filter((body) => body.passes.every(pair));
  const retainedShare = sum(retained.map(({ weight }) => weight));
  const mean = (engine) => {
    if (!engines.includes(engine)) return 'N/A';
    if (retainedShare <= 0) return null;
    return sum(retained.map(({ passes, weight }) => weight *
      median(passes.map((pass) => pass[engine].row.cpu_us)))) / retainedShare / 1000;
  };
  const es = mean('es');
  const surch = mean('surch');
  return {
    es_ms_per_request: es, surch_ms_per_request: surch, surch_over_es: ratio(surch, es),
    planned_bodies: bodies.length, retained_bodies: retained.length,
    expected_passes: sum(bodies.map(({ passes }) => passes.length)),
    completed_paired_passes: sum(bodies.map(({ passes }) => passes.filter(pair).length)),
    retained_passes: sum(retained.map(({ passes }) => passes.length)),
    planned_traffic_share: sum(bodies.map(({ weight }) => weight)), retained_traffic_share: retainedShare,
    coverage: retained.length === bodies.length ? 'complete' : 'partial',
  };
}

function latency(bodies, engines, weighted) {
  const rows = bodies.flatMap(({ passes, weight }) => passes.map((pass) => ({ pass, weight: weight / passes.length })));
  const usable = ({ pass }, engine) => pass[engine].usable && Number.isFinite(pass[engine].row.wall_ms);
  const paired = rows.filter((row) => engines.every((engine) => usable(row, engine)));
  const points = (source, engine) => source.map(({ pass, weight }) => ({ ms: pass[engine].row.wall_ms, weight }));
  const perEngine = Object.fromEntries(engines.map((engine) => {
    const good = rows.filter((row) => usable(row, engine));
    const observed = rows.map(({ pass }) => pass[engine].row).filter(Boolean);
    return [engine, {
      p95_ms: p95(points(good, engine), weighted), samples: good.length, expected: rows.length,
      failures: observed.filter((row) => !successful(row)).length, missing: rows.length - observed.length,
      cache_invalid_samples: observed.filter(successful).length - good.length,
      timeouts: observed.filter((row) => row.timedOut).length,
      invalid_responses: observed.filter((row) => row.invalid_response).length,
    }];
  }));
  if (engines.length === 1) return { ...perEngine, es: 'N/A', paired: null };
  const es = p95(points(paired, 'es'), weighted);
  const surch = p95(points(paired, 'surch'), weighted);
  return { ...perEngine, paired: { samples: paired.length, es_p95_ms: es, surch_p95_ms: surch,
    surch_over_es: ratio(surch, es), ...(weighted ? { retained_traffic_share: sum(paired.map(({ weight }) => weight)) } : {}) } };
}

function memory(run, envelope, engine, reports) {
  const phases = reports?.conteneurs?.[run?.container]?.phases ?? {};
  const labels = [`cpu-${envelope}-${engine}`, ...(envelope === 'P1' ? [`supplemental-P1-${engine}`] : [])];
  const evidence = labels.filter((label) => phases[label]).map((label) => {
    const entry = phases[label];
    return {
      phase: label, samples: entry.echantillons ?? null,
      sampler_oom_kill_first: entry.oom_kill_debut, sampler_oom_kill_last: entry.oom_kill_fin,
      sampler_oom_kill_delta: entry.oom_kill_delta_sampler ?? entry.oom_kill_delta,
      kernel_oom_matches: entry.oom_kill_preuves?.dmesg ?? 0,
    };
  });
  const counters = { cgroup_oom_kill: run?.oom_count ?? null, docker_oom_killed: run?.oom_killed ?? null };
  const observedOom = counters.cgroup_oom_kill > 0 || counters.docker_oom_killed === true ||
    evidence.some((row) => row.sampler_oom_kill_last > 0 || row.kernel_oom_matches > 0);
  return {
    peak_bytes: run?.memory_peak_bytes ?? null, ...counters,
    restarts: run?.restarts ?? null, stop_reason: run?.stop_reason ?? 'missing',
    oom: observedOom ? 'observed' :
      counters.cgroup_oom_kill === 0 && counters.docker_oom_killed === false ? 'zero in cgroup and Docker counters' : 'unknown',
    sampler_and_kernel_by_phase: evidence,
    sources: ['memory.events', 'Docker inspect', 'sampler.ndjson', 'dmesg-oom.txt', 'memoire.json'],
  };
}

function bulk(rows, cache) {
  const batches = BATCH_SIZES.map((size, batch) => {
    const entry = rows.find((row) => row.batch === batch);
    const complete = entry?.queries === size && entry.start_index === batch * BATCH_SIZES[0] &&
      Number.isFinite(entry.cpu_us) && entry.cpu_us >= 0 && entry.request_error === null && entry.item_errors === 0 &&
      Number.isSafeInteger(entry.matched_rows) && entry.matched_rows >= 0 &&
      Number.isSafeInteger(entry.zero_match_rows) && entry.zero_match_rows >= 0 &&
      entry.matched_rows + entry.zero_match_rows === size;
    return { batch, expected_size: size, ...(entry ?? {}), complete: Boolean(complete) };
  });
  const complete = cache?.valid === true && rows.length === BATCH_SIZES.length && batches.every((row) => row.complete);
  const cpu = complete ? sum(batches.map(({ cpu_us }) => cpu_us)) : null;
  const matched = complete ? sum(batches.map(({ matched_rows }) => matched_rows)) : null;
  return {
    match_rule: MATCH_RULE, batches, cache: cache ?? null,
    coverage: complete ? 'complete' : 'partial_or_invalid',
    matched_rows: matched, cpu_us: cpu, matched_rows_per_cpu_second: cpu > 0 ? matched / (cpu / 1_000_000) : null,
  };
}

async function main([bodyFile, containerFile, out, role = 'h']) {
  const prefix = role || 'h';
  const bodies = (await readBodies(bodyFile)).map(({ body, ...labels }) => labels);
  const sample = bodies.filter(({ kind }) => kind === 'median');
  const weightPlan = [...Map.groupBy(sample, ({ family }) => family).values()].flatMap((group) =>
    group.map((row) => ({ ...row, weight: row.share / group.length })));
  const cpu = ndjson(join(out, `${prefix}-cpu.jsonl`));
  const runs = ndjson(containerFile);
  const memoryReport = json(join(out, 'memoire.json'));
  const envelopes = Object.fromEntries(Object.entries(ENVELOPES).map(([envelope, engines]) => {
    const legs = Object.fromEntries(runs.filter((run) => run.envelope === envelope).map((run) => [run.engine, run]));
    const rows = new Map(cpu.filter((row) => row.envelope === envelope)
      .map((row) => [`${row.engine}:${row.pass}:${bodyKey(row)}`, row]));
    const conditions = Object.fromEntries(Object.entries({ cold: COLD, warm: WARM }).map(([condition, passes]) => {
      const selected = observations(weightPlan, passes, engines, rows, legs);
      const diagnostics = observations(bodies.filter(({ kind }) => kind !== 'median'), passes, engines, rows, legs);
      return [condition, {
        weighted_cpu: weightedCpu(selected, engines),
        route_latency: Object.fromEntries(ROUTES.map((name) => [name,
          latency(selected.filter((body) => route(body) === name), engines, true)])),
        diagnostics: Object.fromEntries([...Map.groupBy(diagnostics, (body) => `${body.kind} / ${route(body) ?? 'unlabelled'}`)]
          .map(([label, group]) => [label, { bodies: group.length, latency: latency(group, engines, false) }])),
      }];
    }));
    return [envelope, {
      ...conditions, engines: Object.fromEntries(engines.map((engine) => {
        const leg = legs[engine];
        return [engine, {
          cache: leg?.cache ?? null, cgroup_limits: leg?.cgroup_limits ?? null,
          cpu_stop_reason: leg?.cpu_stop_reason ?? 'missing', pass_counts: leg?.passes ?? null,
          memory: memory(leg, envelope, engine, memoryReport),
        }];
      })),
    }];
  }));
  const batches = ndjson(join(out, `${prefix}-msearch.jsonl`));
  const supplemental = Object.fromEntries(ENGINES.map((engine) => {
    const legs = json(join(out, `${prefix}-p1-${engine}.json`));
    return [engine, {
      cache_and_leg_status: legs,
      bulk_matching: bulk(batches.filter((row) => row.engine === engine), legs?.msearch?.cache),
      throughput: json(join(out, `${prefix}-throughput-${engine}.json`)) ??
        { stages: [], saturation: { concurrency: null, status: 'missing' } },
    }];
  }));
  const parity = json(join(out, `${prefix}-parity.json`)) ?? {
    reference: 'es', expected: PARITY_COUNT, compared: 0, equal: 0, diverging: 0, incomplete: PARITY_COUNT,
    diverging_indices: [], incomplete_indices: Array.from({ length: PARITY_COUNT }, (_, i) => i),
  };
  const surchIngest = json(join(out, 'surch-ingest.json'));
  const restoreTiming = json(join(out, 'restore-timing.json'));
  writeFileSync(join(out, `${prefix}-summary.json`), JSON.stringify({
    schema: `campaign-v1/${prefix}-summary`, envelopes, p1_supplemental: supplemental, parity,
    ...(surchIngest ? { surch_ingest: surchIngest } : {}),
    ...(restoreTiming !== null || prefix === 'h' ? { restore_first_query: restoreTiming } : {}),
    plan: {
      parity: { run_g: 88, distinct_nested_msm: 200, distinct_fuzzy_only: 4, positions: PARITY_COUNT,
        intentional_g_duplicate: [21, 25] },
      cpu: { median_bodies: 62, diagnostics_excluded: 26, traffic_share: 0.9665, warm_passes: PASSES },
      route_labels: Object.fromEntries(ROUTES.map((name) => [name, sample.filter((row) => route(row) === name).length])),
    },
    methods: {
      cpu: 'Idle-adjusted cgroup CPU; warm body medians require all three successful passes, paired within pass where both engines were sampled. Cold uses its own single pass. Family traffic share is divided among planned median bodies, then weighted once.',
      latency: 'Direct engine wall time for labelled production routes; weighted empirical p95 over successful observations, splitting body weight equally over planned passes. Paired ratios use the same successful positions in both engines. Diagnostics use unweighted observations.',
      scope: 'Backend end-to-end latency and unsampled routes are unavailable. Unlabelled diagnostics are identified separately.',
      parity: 'Exact total value, total relation and ordered ID page against ES. Missing or invalid responses are incomplete. Parity is independent of the VM completion marker.',
      throughput: 'Saturation is the first tested level whose every higher tested level gains less than 10% in goodput. Timeouts, transport failures, drain failures or incomplete evidence make saturation inconclusive.',
    },
  }, null, 2) + '\n');
}

await main(process.argv.slice(2)).catch(() => {
  console.error('[h-report] input or output failed');
  process.exitCode = 1;
});
