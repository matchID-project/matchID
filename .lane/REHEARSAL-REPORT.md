# Paired benchmark rehearsal · 25 December 2026

**Baseline run passed. F16 differed.** The conductor ran the instrumented sample on kiri at `e81aba04`. The next [workstation replay](#reproduce-on-the-workstation) accepts a published surch digest and full revision. The updated sample code has passed offline checks only. [VM-ORDER.md](VM-ORDER.md) remains on hold for a live replay of the new pin and separate owner release. No machine was ordered.

## Kiri scale rehearsal at 22:15

Run from the worktree root on kiri. The launcher uses the pinned Elasticsearch 8.6.1 image and checks the local surch image ID and OCI revision. Both engines run one at a time with 1.5 CPUs, 4 GiB RAM and swap disabled. The launcher uses the same prepared archives and backend references as the sample. It refuses VM slots and the monthly profile.

Set the pins and the shared slot deadline once. The commands below cap small at 18 minutes and leave the rest of the slot for full and, if time permits, repeated indexing. The budget calculation allows 45 seconds for teardown before 23:15 local time.

```bash
surch_image=sha256:0c7f271e862bfc57b5ce3d6bbed919c74d2f3b4d7ba5f52e1882dc63443dfe52
surch_revision=0595214863426ed2e8e58d968e1b371c36569e51
slot_end=$(date -d '2026-12-25 23:15:00' +%s)
scale_budget() {
  LC_ALL=C.UTF-8 awk -v left="$((slot_end - $(date +%s) - 45))" -v cap="${1:-60}" \
    'BEGIN { if (left <= 0) exit 1; printf "%.3f\n", (left/60 < cap ? left/60 : cap) }'
}

env -u DOCKER_HOST -u PAIR_SURCH_DIGEST LC_ALL=C.UTF-8 DOCKER_CONTEXT=kiri PAIR_SCALE_MAX_MINUTES="$(scale_budget 18)" \
  bash packages/engine-bench/campaign/scale-rehearsal.sh small --local-image "$surch_image" "$surch_revision"

env -u DOCKER_HOST -u PAIR_SURCH_DIGEST LC_ALL=C.UTF-8 DOCKER_CONTEXT=kiri PAIR_SCALE_MAX_MINUTES="$(scale_budget)" \
  bash packages/engine-bench/campaign/scale-rehearsal.sh full --local-image "$surch_image" "$surch_revision"

env -u DOCKER_HOST -u PAIR_SURCH_DIGEST LC_ALL=C.UTF-8 DOCKER_CONTEXT=kiri PAIR_SCALE_MAX_MINUTES="$(scale_budget)" \
  bash packages/engine-bench/campaign/scale-rehearsal.sh full --local-image "$surch_image" "$surch_revision" --index-only 3
```

`small` builds a private gzip with the first 100,000 lines of `deces-1975.txt.gz`. `full` uses both original gzip files, totalling 969,803 input lines, or 35.9 times today's indexed sample. Both use the frozen opposition file. The launcher refreshes and counts each completed index. It requires equal engine counts before serving and checks the count again after reopening each index. Indexing-only alternates ES and surch for each fresh pair and reports every pass.

Scale selects the first 1,104 eligible records among the first 2,000 hits in UID order from the scale index on ES. Both engines use that pool with the existing seeded plan, including its synthetic no-match controls. The private report gives the pool size, positive result counts for the 213 unitary searches in U and M, checked identifier lookups, and CSV rows with at least one candidate out of 1,100 in B and M. CSV replay uses the captured scale workload and labels any failure by leg.

The city report covers a narrow selection of 1–2,048 matches and a wide selection of at least 4,096 matches. Elasticsearch chooses the filters once for both engines. The narrow fallback is a birth-city code if no department fits. The report checks matching totals and complete terms responses, shows the Elasticsearch cardinality estimate, and judges the surch count against the number of keys in the Elasticsearch terms response for the same selection. Surch path-counter deltas bracket each measured window, after warmups. F16 streams the full sorted source and keeps fingerprints inside the driver. The bucket bound stays at 65,536 on both engines. A response at the bound, a search bucket limit, or a truncated response makes the affected measurement unavailable with its reason.

Read `resources.md`, `resources.json` and the per-engine receipts under the printed private directory. The runner reports disk on `/` and host `MemAvailable` for each phase. Admission reserves 2 GiB of additional disk for small, 6 GiB for full, or 4 GiB for full indexing-only, plus 10.5 GiB of host memory. The scale driver has 2 GiB of RAM. Its unpacked archive and retained layers used about 402 MiB on tmpfs before the 600 MiB F16 heap and other driver allocations. Both engines keep their existing limits. The runner drops each engine's volumes once its work is complete. The watchdog checks the 47,500 MiB free-disk and 6 decimal GB `MemAvailable` floors every second. A floor breach or slot deadline stops the process group, with a three-second grace before SIGKILL. Cleanup uses the run label and keeps the receipts and stop reason. Exit `10` indicates incomplete phase evidence or count disagreement. Exit `12` indicates a floor breach, slot deadline, or operator interrupt.

The invented 8,192-record indexes occupied 8.61 MiB on Elasticsearch and 4.38 MiB on surch. Linear extrapolation gives about 1.0 GiB and 0.51 GiB at 969,803 records. Staging and the compressed full input add about 0.63 GiB. At the Elasticsearch restore peak, the original, snapshot and restored ES copies plus the unopened surch index model about 4.13 GiB before merge space and filesystem variation. The 6 GiB admission reserve leaves about 1.9 GiB for that variation. The full run requires 53,644 MiB free before staging.

| Step | Indexing at 3,000 ES / 4,000 surch records/s | Elapsed planning estimate |
|---|---:|---:|
| Small | ES 33 s, surch 25 s | 12–18 min |
| Full | ES 5 min 23 s, surch 4 min 02 s | 25–45 min |
| Three full indexing pairs | 28 min 17 s total indexing | 31–38 min |

Indexing extrapolates from the supplied rates and uses input lines as an upper-bound proxy for indexed records. U and M alone account for about 6 min 40 s per step across both engines. Slower dataprep, index merges or disk contention, startup and reopen time, backend or CSV timeouts, and F16 and wide scans can push elapsed time past the slot. Three full indexing pairs are unlikely to fit after both serving runs. With a shorter remainder, the same indexing-only command accepts `small` or a lower repeat count.

Scale allows 60 seconds per CSV probe batch and 1,452 seconds for a complete leg. The backend CSV job has 240 seconds. Snapshot and restore HTTP requests have 300 and 480 seconds respectively, with additional driver time for phase acknowledgments and surrounding requests. F16 projection can run for up to 20 minutes per engine. The slot deadline applies across all phases.

On kiri, surch image `0c7f271e862b` answered `GET /deces/_settings?flat_settings=true` with HTTP 200 on an invented restored index. It returned the key `deces-rehearsal` with nested settings. The wide probe now uses the alias endpoint and verifies the indexed count.

The scale launcher was exercised in a private fixture copy with 8,192 invented input rows and an invented opposition file. Both engines indexed all 8,192 records, reopened, snapshotted and restored. The first serving pass took 8 min 35 s and covered U, B, M, the API terms panel, F16 projection, all four direct CSV legs and all five wide legs on each engine. All five wide matching totals agreed, including 1,800 narrow matches and 5,500 wide matches. The Elasticsearch estimate, exact Elasticsearch terms count and surch count were all 4. Surch reported 100 search paths on each wide leg. That pass exposed the BusyBox disk-meter incompatibility. The next pass took 8 min 06 s, verified the corrected byte counts and repeated all CSV and wide legs. It recorded an Elasticsearch U validation or resource-counter failure and a B validation failure. Both passes removed their Docker objects and temporary run data. Real input cardinality, runtime at 969,803 lines, and cleanup under live host pressure remain unverified.

## Optional probe hardening for the candidate replay

Stopped, OOM-killed, restarted, and swapping engines have fixed reasons in `resources.md`. The fixture archive retained all 12 main phases and F16. Partial probes retain observed cache hits from completed legs, and the driver logs only the fixed leg label and allowlisted failure code. The wide driver and host deadlines are 130 s and 135 s per leg. The CSV deadlines are 762 s and 767 s per leg, covering all 22 sequential batch budgets. The existing truncation check still applies. The live baseline had 5,694 keys at size 10,000.

| Exit | Meaning |
|---:|---|
| 0 | Rehearsal and enabled probes completed. |
| 10 | An optional probe was incomplete. Collection and teardown were verified. |
| 11 | An engine fault was recorded during an optional probe. Collection and teardown were verified. |
| 1 | Rehearsal or evidence verification failed, including an independent F16 failure. |

All 36 focused tests and 274 paired-rehearsal unit tests passed with `LC_ALL=C.UTF-8` and serial test execution. The pair configuration checks and Bash syntax checks passed. The tests used invented values. Candidate behavior and live Docker fault handling remain unverified.

## CSV cost investigation at `950df397`

**184 of 1,100 searches** had a nonempty `should` with an explicit `minimum_should_match` of zero and neither `must` nor `filter` in that group. These were exactly the 184 rows with one name component. Each had one such group and one clause in it. All had the enclosing minimum-one disjunction and an empty required peer. The pinned builder took the non-fuzzy branch in those cases. The shape exists. The CPU explanation remains untested.

### Real offline measurements

| Category per CSV job | Count |
|---|---:|
| Engine calls | 23 |
| Alias lookups | 1 |
| Serial `_msearch` calls | 22 |
| Searches per batch, minimum and maximum | 50 / 50 |
| Search items per input row, minimum and maximum | 1 / 1 |
| Metadata and body pairs | 1,100 |
| Nonempty NDJSON lines | 2,200 |
| Serialized NDJSON bytes | 1,080,642 |
| Zero-threshold searches / other searches | 184 / 916 |
| Batches with 9 / 8 zero-threshold searches | 8 / 14 |
| Zero-threshold searches with a fuzzy group | 0 |
| Other searches with fuzziness | 916 |
| Searches with a filter | 0 |
| Aggregations / non-score sorts / either | 0 / 0 / 0 |
| Score sort, first page of 20, filtered source | 1,100 |
| Explicit doc-value fields | 0 |

The batch counts repeat 9, 8, 8 seven times, then 9. The other counts are the complement to 50. In the surch investigation's numbering, cause 1 has a real input population. Cause 5 has no extra row fan-out in the builder. The 23-call total also agrees with each archived B receipt. There is no evidence here about internal engine fan-out or purge costs. Cause 6's aggregation and field-sort branches are absent. Filtered source retrieval still occurs.

The original B gap was 43.214188 − 3.982857 = **39.231331 CPU seconds**. Explaining it entirely with the 184 searches would require about 213 ms of extra CPU per affected item. The per-group cost has yet to be measured.

### Proof and limits of reconstruction

Run the lightweight check from this worktree with the private stage still present.

```bash
bash packages/engine-bench/campaign/csv-offline.sh tmp/pair.zAa5rZcV/stage
```

- [Offline setup](../packages/engine-bench/campaign/csv-offline.sh) checked both archive SHA-256 pins, the two input files and the staged recipe, schemas, materializer, uploader and plan dependencies. It extracted only the compiled backend, its dependencies and the city-code reference. A pinned local npm cache entry supplied BLAKE3. Temporary files were removed. No Docker daemon, engine, Redis, VM or external service was needed.
- The historical driver kept its pool in tmpfs. [Sample reconstruction](../packages/engine-bench/campaign/csv-sample.mjs) projected the frozen recipe's input fields locally, including UID derivation, opposition exclusion, name formatting and reference joins. It recovered 27,005 sources and matched the independent F16 controls of 3,899 multiple, 504 repeated and 5,694 / 5,104 / 5,178 all / last / first keys. The [pool selector](../packages/engine-bench/campaign/sample-pool.mjs) is the staged filter and projection extracted into a shared function. The first 2,000 UID-sorted hits supply 1,104 eligible pool entries. Both archived plan hashes agreed with seed 7. The existing seal, materialization and upload code produced all 1,100 rows.
- [The check](../packages/engine-bench/campaign/csv-offline.mjs) executed the archived Node application's actual alias resolver, CSV parser, `ProcessStream`, registered chunk worker, `processChunk`, `buildBulkSearchRequest`, `RequestInput`, `buildRequest`, `runBulkRequest` and Elasticsearch client serializer. An in-memory queue performed the JSON round trip. The final connection counted the serialized pairs and supplied empty responses. No scoring, mail or result quality was tested. All ordinals were checked in order. Repeated offline runs agreed on one digest over the full ordered set. No individual fingerprints, requests or results appear here.
- The archive contains counts, with no historical request bytes to compare. The next run checks the live B and M sets against each other, both engines against each other and the full ordered set against the offline digest. This directly tests the reconstruction on the frozen workload.

### Pending paired probe

Once the conductor releases the workstation, launch the baseline at `7feb241` from the worktree root. Allow roughly **10–14 minutes** with warm images including an estimated 1–2 extra minutes. Cold pulls and guard waits can lengthen this.

```bash
env -u DOCKER_HOST DOCKER_CONTEXT=kiri PAIR_FIRST=es PAIR_MODE=--u100 PAIR_CSV_PROBE=1 bash packages/engine-bench/campaign/rehearse-pair.test.sh
```

The option is off by default and accepted only for the `--u100` sample. Append the digest and revision as described [below](#reproduce-on-the-workstation) for a candidate image. The existing 12 measurements and F16 check remain enabled. During B and M the observer keeps references to the parsed batches in driver memory. This adds retention and possible GC cost. Transfer, classification, serialization and extra searches all start after M, the ordinary cache reads and the API panels. The additional searches run against the same restored index before the next engine starts. No payload leaves the private driver and engine network.

The [probe](../packages/engine-bench/campaign/csv-probe.mjs) runs four extra windows per engine in the same order. Each sends 22 sequential `_msearch` calls, preserves batch membership and item order, and reads full responses. It excludes queueing, CSV parsing, backend scoring, request preparation and result comparison. Only the fourth changes any search.

| Phase | Items | Purpose |
|---|---:|---|
| `csvAll` | 1,100 | Direct replay of original B envelopes to compare against the job |
| `csvZero` | 184 | Qualifying items only, 8–9 per batch |
| `csvOther` | 916 | Remaining items, 41–42 per batch |
| `csvOne` | 184 | Same items as `csvZero` with the single local minimum changed from zero to one |

Read the CSV section of `resources.md` and `resources.json.csvProbe` under the collected run. Raw CSV samples are in `*-csv-samples.json` and the shape, response and path counts are in `*-csv-probe.json`. CSV replay runs after the per-engine F16 projection with the engine and driver still present.

1. Require `offlineMatch=1`, equal B and M sets, equal engine inputs and `splitChanged=0`. Check cache hit deltas. Missing surch counters stay unknown. Changed counts compare totals, ordered IDs, scores and sort values against the same engine's `csvAll`. Cross counts compare engines.
2. Compare the surch-minus-ES CPU seconds for B and `csvAll`. Check `splitResidualSeconds`, the split excess minus the direct excess. The split doubles the number of calls across the two groups. A large residual or a large change from B limits attribution. `dominantGroup` only identifies the larger measured contribution when inputs, split results and available cache checks support comparison.
3. If `csvZero` carries most of the gap and `csvOne` removes it, `zeroMinusOneSeconds` will be large and positive. A shift away from the general search path would strengthen the mechanism. If `csvOther` dominates, investigate those searches first. A changed threshold may change results. Check the controls on both engines before considering any fix. A general path or a zero fallback counter cannot prove how many documents were read.

**Checks at this pin.** 85 focused Node tests passed serially, including synthetic partitions, control isolation, path deltas, CPU comparisons, optional window verification, observer, plan and upload tests. Shell guards, syntax, the 31-module staging dependency check and the historical pool projection comparison passed. No live probe or paired run at this pin. The [VM order](VM-ORDER.md) remains on hold and clears the optional switch.

## Wide aggregation probe for F16

`PAIR_WIDE_PROBE=1` enables five direct searches on the restored `deces` alias after the normal phases, F16 panel and projection, and the optional CSV probe. It defaults to off and requires the `--u100` sample. Run with both probes and a published candidate digest and full OCI revision from the worktree root.

```bash
env -u DOCKER_HOST DOCKER_CONTEXT=kiri PAIR_FIRST=es PAIR_MODE=--u100 PAIR_CSV_PROBE=1 PAIR_WIDE_PROBE=1 bash packages/engine-bench/campaign/rehearse-pair.test.sh "$DIGEST" "$REVISION"
```

Omit both image arguments to measure the fixed baseline. The first engine selects the most frequent eligible `SEXE` term with at least 4,096 matches and the most frequent eligible `DEPARTEMENT_NAISSANCE` term with 1–2,048 matches. Both engines use those values and validate exact matching totals against the leg bounds. Filter values and bucket comparison material stay in private driver tmpfs.

| Leg | Filter | Aggregation |
|---|---|---|
| `wideCity` | Selected sex | 10,000 terms on `COMMUNE_NAISSANCE.raw` |
| `wideCount` | Selected sex | Cardinality of `COMMUNE_NAISSANCE.raw` |
| `wideReference` | Selected sex | 10,000 terms on single-valued `CODE_INSEE_NAISSANCE` |
| `narrowCity` | Selected department | 10,000 terms on `COMMUNE_NAISSANCE.raw` |
| `openCity` | All 27,005 documents | 10,000 terms on `COMMUNE_NAISSANCE.raw` |

Every request uses `size: 0` and `request_cache=false`. The driver also appends a distinct sequence of JSON whitespace to each request body to vary surch's raw-body cache key. Each leg has five untimed warmups, then up to 100 sequential requests. The target is about nine measured seconds per leg. Each wide leg gets 24 seconds for warmup and measured searches, within a 45-second host timeout per leg. The CSV host timeout is 60 seconds per leg. The workstation launcher adds 12 minutes per enabled probe to its 25-minute main allowance.

Read the wide probe table in `resources.md` and `resources.json.wideProbe`. Latencies include reading the response body, CPU comes from the engine cgroup, and peak memory is sampled. Missing or extra keys and changed bucket counts are reported relative to Elasticsearch. The table also reports equality of exact matching totals and summed bucket counts. Terms differences are recorded without failing the run. Both cardinalities are recorded because Elasticsearch may estimate. A leg without CPU, memory or throughput invalidates the measurement.

### Optional probe hardening after `57ef9eb1`

Exit `10` means an optional probe is incomplete and evidence collection and teardown succeeded. The archive retains the 12 main phases, verified F16 and completed probe legs. `resources.md` and `resources.json` name failed and timed-out legs with fixed reasons. The wide table includes query and request cache hits, with missing counters shown as `unknown`. Truncated terms answers fail the affected leg. Main-phase failures remain fatal.

Helium 5 LOW items 1, 4, 5 and 8 were applied. Skipped LOW 2 (fatal cross-engine count mismatch), 3 (bucket and cardinality drift checks across requests), 6 (counterbalancing) and 7 (closing connections, which changes the measured transport). The hardening was tested with invented receipts and a local pack and collect round trip. The live candidate replay is pending.

The 27,005-document sample and warm, shared workstation support an initial before-and-after comparison. Keep the engine order and workstation conditions comparable across the two runs. These timings cannot establish production-scale cost or isolate contention.

## Live run at e81aba04 · small sample on a shared workstation

On 25 December the conductor completed the staged ES-first `--u100` pair on kiri. DONE was sealed at 18:39:29 UTC with `evidence_complete=true`. The launcher had first refused a load of 6.69 in the French numeric locale. That attempt has no benchmark credit. Both engines in the completed pair had 1.5 CPUs and 4 GiB with matching swap caps. Each indexed 27,005 documents in 55 subchunks and completed native snapshot, restore, U, B and M. Each interactive leg ran 466 requests including 213 searches and 21 identifiers, closing 151 cursors. Each CSV leg processed 1,100 rows in 22 batches. Mixed overlap counts were 8 for ES and 78 for surch.

- Private receipts are under `tmp/pair.zAa5rZcV/run/paired/collected/rehearsal/`. Resolve `runId` from `DONE.json`. The archive SHA-256 is `40bfdbf07880160f672ca0b73e3a04104e47e1cfcc8ae23951b83e048ec302d1`. The files stay outside Git.
- I checked the archive hash and compared every extracted JSON file, `limits.txt` and `resources.md` against the tar members. The original meter verified the schema 1 report from the raw observations. The new counter and continuity checks also accepted the twelve archived windows. The tables below reproduce the collected measurements.
- `run.json` pins `ghcr.io/rhanka/surch@sha256:04f6882d8d5a6727207a9c8d054e5eaae2daec4c178e879d7a8f91111c1f1dad` for the `7feb241` baseline. This archive predates the OCI revision, config ID and running-container cross-checks. Use the original code at `e81aba04` to verify schema 1.

### Baseline verdict

Both restored sources agreed on all 27,005 UIDs and ordered birth-city fields. After normalization 3,899 records had several distinct labels and 504 had repeated labels. There were zero missing and zero empty values. The all-values model and ES had 5,694 keys with **zero mismatches**. The last-value model and surch had 5,104 keys with **zero mismatches**. First-only gave 5,178 keys and 1,060 mismatches against surch. This supports last-only counting on this sample (`supportsLast=1`, `refutesLast=0`).

ES to surch lost 590 keys, gained none and had 36 shared keys with lower counts, for **626 mismatches**. The birth-city API top 250 lost 20 keys and gained 20, with no shared count changes. The other five API panels agreed in order and counts. U and M each had one F16 difference. Re-evaluating those archived receipts with the new logic yields `F16=DIFFER`. The five additional wide controls below were absent from this archive.

### Engine resources and completed work

Wall time sets the rate denominator. CPU time and mean cores cover the counter window. Mixed rates share the full phase wall time.

| Engine | Phase | Wall s | Counter s | CPU s | Mean cores | Throttled s | End MiB | Phase max MiB | Lifetime peak MiB | RSS max MiB | Docs/s | Requests/s | Searches/s | Rows/s |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| es | indexing | 8.723 | 8.726 | 7.345 | 0.842 | 1.143 | 1525.023 | 1525.023 | 1525.648 | 1448.969 | 3095.901 | — | — | — |
| es | snapshot | 0.436 | 0.438 | 0.173 | 0.395 | 0.000 | 1522.891 | 1531.516 | 1547.523 | 1465.715 | 61885.839 | — | — | — |
| es | restore | 0.452 | 0.453 | 0.269 | 0.593 | 0.043 | 1537.395 | 1537.527 | 1547.523 | 1467.945 | 59747.294 | — | — | — |
| es | U | 99.796 | 99.798 | 8.750 | 0.088 | 0.000 | 1481.129 | 1507.719 | 1547.523 | 1484.387 | — | 4.670 | 2.134 | — |
| es | B | 2.838 | 2.839 | 3.983 | 1.403 | 6.577 | 1483.055 | 1484.574 | 1547.523 | 1486.344 | — | — | — | 387.560 |
| es | M | 99.793 | 99.794 | 8.671 | 0.087 | 6.337 | 1486.773 | 1487.504 | 1547.523 | 1489.902 | — | 4.670 | 2.134 | 11.023 |
| surch | indexing | 7.021 | 7.024 | 1.511 | 0.215 | 0.000 | 105.621 | 105.621 | 106.586 | 95.805 | 3846.563 | — | — | — |
| surch | snapshot | 0.076 | 0.078 | 0.048 | 0.617 | 0.000 | 124.355 | 124.355 | 158.051 | 75.340 | 355296.223 | — | — | — |
| surch | restore | 0.098 | 0.099 | 0.077 | 0.776 | 0.000 | 149.613 | 149.613 | 158.051 | 78.180 | 274896.424 | — | — | — |
| surch | U | 99.790 | 99.792 | 0.761 | 0.008 | 0.000 | 88.355 | 108.805 | 158.051 | 59.594 | — | 4.670 | 2.134 | — |
| surch | B | 29.602 | 29.604 | 43.214 | 1.460 | 12.942 | 97.387 | 557.316 | 557.395 | 505.406 | — | — | — | 37.159 |
| surch | M | 99.788 | 99.790 | 45.303 | 0.454 | 13.632 | 97.766 | 557.656 | 558.250 | 503.777 | — | 4.670 | 2.135 | 11.023 |

U is unitary, B is bulk and M is mixed. End and phase maximum use sampled memory.current. Lifetime peak is memory.peak since container creation. RSS sums processes and can double-count shared pages.

Storage rates count the documents represented by the snapshot or restore. Searches are a subset of interactive requests. Rows count completed CSV inputs.

### Sampling overhead

Reads include all roles. Sampler CPU excludes daemon and child processes. The clock column measures log polling inside dataprep. Boundary time is the counter span minus client wall time.

| Engine | Phase | Full samples | Extra memory samples | Reads ms | Sampler CPU ms | Boundary ms | Clock CPU ms | Completion gap ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| es | indexing | 6 | 87 | 20.724 | 18.961 | 2.916 | 23.485 | 50.507 |
| es | snapshot | 2 | 4 | 4.003 | 3.789 | 1.875 | — | — |
| es | restore | 2 | 4 | 2.231 | 2.056 | 0.961 | — | — |
| es | U | 51 | 996 | 164.118 | 151.965 | 2.655 | — | — |
| es | B | 3 | 28 | 6.340 | 5.954 | 1.049 | — | — |
| es | M | 51 | 996 | 141.053 | 129.670 | 1.259 | — | — |
| surch | indexing | 5 | 70 | 15.587 | 14.333 | 3.797 | 19.125 | 50.566 |
| surch | snapshot | 2 | 0 | 3.077 | 2.987 | 2.464 | — | — |
| surch | restore | 2 | 0 | 1.790 | 1.756 | 1.022 | — | — |
| surch | U | 51 | 996 | 162.415 | 149.478 | 2.765 | — | — |
| surch | B | 16 | 295 | 43.833 | 40.226 | 1.819 | — | — |
| surch | M | 51 | 996 | 135.730 | 126.609 | 1.132 | — | — |

### Limits of the measurement

All 949 full role observations had I/O counters and used local process RSS. There were zero `docker top` calls. Summed host Node CPU during reads was 647.784 ms. Producer log reads took 36.961 ms for ES and 20.395 ms for surch. The largest observed poll gaps were 62.609 and 74.609 ms respectively. The final detection intervals appear above. Sampling costs exclude shared daemon CPU, general event handling and the effect of scheduling contention. A slowdown percentage would need a separate comparison.

This is one sequential, warm, shared-host sample. The two-worker engines can throttle at 1.5 cores. Throttled time can accumulate across threads. The longer surch B leg has more observations, while the two M windows both lasted about 100 s. The short surch storage operations had only endpoint samples. Treat peaks as observed lower bounds and mixed throughput as paced work. Disk and compression flags, scratch storage, restore settings and cache instrumentation differ by engine. These measurements cannot establish monthly capacity, cache equivalence or a production ranking.

## Replay and review changes at `83d22fa1`

The [launcher](../packages/engine-bench/campaign/rehearse-pair.test.sh) selects either the fixed baseline or an explicit digest and 40-hex revision. [Image checks](../packages/engine-bench/campaign/pair-config.sh) require an immutable `ghcr.io/rhanka/surch` RepoDigest, linux/amd64, a config ID and the requested `org.opencontainers.image.revision` before claiming the run. The runtime check matches the running container, config, original reference, OCI label and run label. The meter binds that container ID to every surch phase. The collected `run.json`, `surch-identity.json`, schema 2 `resources.json` and `resources.md` carry the identity. This verifies agreement with publisher metadata. It cannot establish build provenance independently.

The workstation guard and slot test now share a C-locale decimal parser. The bootstrap's repeated load checks and CPU cap arithmetic also use C formatting. The bundle and remaining numeric rehearsal scripts pin the locale. Refusals report the condition, observed capacity and threshold where applicable. The French-locale fixture accepted 6.69 and 17.99, rejected 18.00, bad inputs and insufficient space, and checked the fractional CPU predicate. Private data and raw inspect output stay out of diagnostics.

`parity.json` and the final console line distinguish a completed harness from an engine match. `F16=MATCH` requires matching ordered source data, the ES all-values oracle, identical wide birth-city keys and counts, all six ordered API panels and zero F16 differences in both U and M. Inspect `birthCityWide`, `api` and `timedDifferences` for the failing component. `DIFFER` records a disagreement. `INCONCLUSIVE` leaves the comparison open if the sources or oracle fail. `f16.json` retains only aggregate numbers, including `matchesEs` for the wide birth-city comparison.

After each side's measurements the same scroll now includes death city, birth and death postal codes, and historical birth and death INSEE codes. These five array-producing branches of the monthly recipe have mapped keyword fields. `f16.json.other` counts records with several distinct **raw** values per field, checks source agreement by UID and compares the two engines' normalized term buckets directly. It makes no additional offline normalization assumption. `parity.json.multivalued` reports each field independently. `NO_MULTI` means no distinct raw multivalue example and equal results. Missing, truncated or incomparable evidence yields `INCONCLUSIVE`. Neither case counts as proof of a fix. Only birth city has the additional normalized projection models.

**Light checks only on the new pin.** All 189 tests passed serially in `paired-meter`, `f16-projection`, `physical`, `replay`, `decision`, `evidence`, `load-window` and `replay-block` (`.test.mjs`). `pair-config.test.sh` used projected mock inspect outputs and rejected digest, revision, platform, config and run mismatches. Synthetic sample pages, both engine orders, failure cases and a local pack/collect round trip exercised the new evidence. The round trip recomputed the table and parity after collection. The campaign shell scripts, five order blocks and embedded host check passed syntax checks. No Docker daemon, engine, paired workload or guest was launched during this change.

## Third Helium review of 8cbdc8f6..7c1f3031

[Review 3](REVIEW-REHEARSAL-HELIUM-3.md) section 6 lists 15 new findings in the order below. **12 fixed, 3 rejected with evidence.** The live run predates these changes. The fixes have had light checks only.

| §6 | Disposition | Evidence and limits |
|---|---|---|
| 1 · blocking RSS fallback | Fixed | `linux-counters.mjs` runs asynchronous `docker top` calls concurrently across roles, with a 1,250 ms timeout each. `supervise` prevents overlapping periodic full reads, keeps the fast timer available and timestamps closing counters immediately. A mock tests concurrency. The live baseline used only procfs. |
| 2 · legacy polling and nulls | Fixed | `replay-run.mjs` retries a disappearing PID once. Container runs require cgroups. Incomplete reads and counter regressions fail. `pollReplay` serializes polls and joins the last read on exit. Offline runs without counters are labelled `measured=false`. Tests cover resets, polling failures and shutdown. |
| 3 · hidden fallback overhead | Fixed | `rssReads` and the table separate proc reads and top calls and state the CPU scope. Shared daemon CPU cannot be attributed to a run from these cgroups. CLI and daemon CPU remain unmeasured and async read intervals can overlap. The 949 live reads needed zero external calls. |
| 4 · producer contention and PUT | Fixed | `index-clock.mjs` allows 30 s for the single trigger response while polling immediately. No PUT retry or extension of recipe and engine transport deadlines. Polling still shares the producer cap. The clock measures read CPU, read duration, maximum gap and final interval. VM scheduling remains untested. |
| 5 · missing I/O controller | Rejected | [G0 §5](REFRAME-DESIGN.md) requires disk I/O for release. `physical.mjs` rejects absent I/O, now explicitly tested. A rehearsal may report `io=null` if the controller is unavailable. Substituting zero or accepting missing release evidence would hide that limitation. Live coverage was 949/949. |
| 6 · 2 s RSS, anon and file peaks | Rejected | G0 specifies boundaries and 2 s intervals. Process scans at 100 ms would multiply their frequency by 20. The table states the cadence and missed-spike limitation. The fast total charge and kernel lifetime peak remain separate. |
| 7 · hidden failure reasons | Fixed | Producer and driver emit fixed reasons including `index deadline`, `producer PUT failed`, `log changed`, `old marker` and `meter missing`. Arbitrary service errors stay private. |
| 8 · worker survives meter abort | Fixed | `supervise` sends an abort over stdin. `phase-client.mjs` exits on abort or lost input during a phase. A real test worker exited with code 1 without a signal. CLI termination and labelled cleanup remain backstops. |
| 9 · JSON ordering | Fixed | `report` checks structural equality, enumerates expected phases and checks timestamps. A test reorders JSON keys. Generated Markdown must still match byte for byte. |
| 10 · unattended upgrade wait | Rejected | The local systemd service runs `unattended-upgrade-shutdown --wait-for-signal` with `TimeoutStopSec=1800`. Waiting for this resident helper to exit naturally can exhaust the 180 s budget. The order masks new jobs, waits for actual package jobs, stops the helper and now verifies its terminal state. The package lock wait is bounded too. |
| 11 · Node prerequisites | Fixed | `live-rehearsal.sh` probes Node 18+ in the running driver using the same outer image as the producer. The launcher, guest, Stage and Return check the host runtime. |
| 12 · incomplete continuity | Fixed | `continuity` checks faults, PSI, I/O and both period counters when exposed. `report` tracks every persistent role across its windows, including the driver across both engines. The 12 archived windows passed. |
| 13 · touching windows | Fixed | `physical.seal` and paired verification require strictly later starts. An equal-timestamp serving fixture now fails. |
| 14 · positive marker cursor | Fixed | `terminalReader` commits the cursor and latches completion. A repeated poll succeeds without rereading bytes. |
| 15 · omitted table fields | Fixed | Schema 2 publishes sampled anon and file peaks, job rows/s, upper indexing rate and poll read milliseconds. The original microseconds remain in the clock receipts. |

### Remaining review sections

- **§1 D1, D3–D7, D9–D11** retain the previous dispositions below. D2 is covered by item 10. D8 and §5 VM risk 2 are closed by checking `git diff --name-only` for both `6b82dce5..7c1f3031` and `1cc92e27..e81aba04`. Each changed only this report and the order. The new Stage package diff against `83d22fa1` also passed.
- **§1 T1–T6 and §5 VM risks 1, 3–5** remain unverified on Scaleway. These include cloud identity, SBS lifecycle, host lock, default endpoint, cold pulls, installed Node and cgroup layout, first-boot package contention and four-core timing. The earlier Ubuntu guest used an identity shim and predates the meter. T7 has a reverse-order pass only on the earlier code. Monthly admission remains closed on kiri and the small guest.
- **§§2–3 and §5 workstation risks 1–5** are covered by the live table, measurement limits and items 1, 3, 4 and 7. Required counters and worker protocol passed. The locale defect on the first launch is fixed separately. Actual pressure can still delay or refuse admission.
- **§4 forks 1–3** remain distinct by design. `release-adapter.mjs` loads an independently pinned external adapter. There is no live release receipt here. Only S-A and a newly built ES reference must publish a snapshot. S-B and S-C are scale passes. Reused E21 provides no new builder measurements. Formal storage rates use the measured counter span in `decision.mjs`. The pair records client wall and span separately.
- **§4 forks 4–7** are covered by items 5 and 2, the monthly restriction and the instrumented baseline. Legacy replay remains a separate diagnostic with fewer counters. The conductor demonstrated the paired meter at `e81aba04` on the sample only.
- **§7** had two technical conditions on the reviewed baseline. The instrumented local run and package diff passed. The order now carries changed code, so its live check remains pending. The owner has not released spending.

## F16 birth-city method

After U/B/M, the terms panel, final counter reads and removal of the backend and Redis, a separate driver process queries the same restored alias before its engine is removed. Neither phase clocks nor counter windows include this work. The first side's hashed maps stay in private driver tmpfs until teardown and contribute to that driver's memory footprint. The full monthly run skips this sample diagnostic. The separate `--terms` mode retains its existing controls and skips U/B/M.

The [comparison](../packages/engine-bench/campaign/f16-projection.mjs) reuses the original source scroll. Both sides must yield 27,005 unique UIDs. It compares the raw field per UID, including order and repeated elements, independently of page order. For the common input, it uses ES source order and the restored keyword field's actual `norm` normalizer via private `_analyze` batches of up to 256 distinct strings. The mapping applies the alphanumeric character filter, ASCII folding and lowercasing. There is no 256-character cutoff on this field. The driver computes the histograms from these normalized source values independently of the two aggregation responses. Nulls and absent values contribute nothing. Each record contributes once per distinct normalized value to the all-values histogram. First and last use the original sequence, including repetitions. Each engine supplies a direct, uncached terms aggregation with a 10,000-bucket limit. A full panel, nonzero reported truncation or error bound, duplicate keys or shard failure invalidates the check.

The launcher prints the numeric receipt after teardown. In the printed private receipt directory, look in `collected/rehearsal/<runId>/f16.json` alongside `resources.json` and `resources.md`. All comparisons run left to right. Missing and extra count one-sided keys. Changed, lower and higher count only shared keys. Mismatches sum missing, extra and changed. No keys, labels, UID values or their digests are exported in this receipt.

| Field | Interpretation |
|---|---|
| `multiple`, `repeated`, `noValue`, `empty` | Records with multiple distinct normalized labels, repeated normalized labels, no non-null value, or an explicit normalized empty string |
| `keys.all`, `keys.last`, `lastVsEs.changed` | The measured baseline was 5,694, 5,104 and 36. A fixed image may change the engine comparison without changing these source projections. |
| `allVsEs`, `lastVsEs`, `allVsSurch`, `lastVsSurch` | Full key-by-key comparisons of each proposed rule against each engine |
| `firstVsEs`, `firstVsSurch`, `lastNonemptyVsSurch` | Controls for reversed selection and omission of empty projections |
| `esVsSurch`, `allVsLast` | Observed and predicted directions of key loss and count changes |
| `supportsLast=1` | Sources agree, some records have multiple labels, every ES count matches all values and every surch count matches last. First-only and all-values both disagree with surch. |
| `refutesLast=1` | Sources agree and ES matches all values. Neither last nor last nonempty reproduces surch. |
| Both flags zero | Inconclusive. Inspect `sourceUidMissing`, `sourceCityChanged`, `allVsEs` and the controls. |

Matching histograms can establish that the rule explains the observed sample discrepancy. They cannot prove which internal code path ran or whether all terms were added to postings. If the extra diagnostic fails, the runner still collects completed resource measurements and exits unsuccessfully. A conclusive refutation is a valid diagnostic outcome.

**Pre-run checks at `1cc92e27`.** All 15 tests passed in `f16-projection.test.mjs` and `paired-meter.test.mjs`, run serially. In-memory responses covered 28 pages per side with generated inputs, reversed order, the two live jq checks, duplicate and empty values, shared-count changes, ties between rules and invalid panels. The meter tests exercised local packing and collection with synthetic evidence. The conductor subsequently verified the sample on kiri as recorded above.

## Measurement method

The meter added at `6b82dce59189175c803c7ab88a6941182801e562` on `feat/bench-rehearsal` applies to both [bootstrap](../packages/engine-bench/campaign/bootstrap.sh) entry points, `--rehearse-pair` and `--rehearse-monthly`. The earlier guest and engine results below predate these counters.

### What the pair collects

The two engines use the same client clocks, workload counts and host reader. The [meter](../packages/engine-bench/campaign/paired-meter.mjs) brackets each operation with an acknowledged start and end over an already running Docker exec. The worker uses monotonic microseconds. The host reads the engine last on entry and first on exit. The difference between counter span and worker wall time is visible as `boundaryMs`. Client clocks exclude the time spent waiting for acknowledgements.

| Phase | Wall time and completed work | Rates |
|---|---|---|
| Indexing | PUT through observation of the terminal log marker, with separate success, retry, subchunk and count checks | Verified documents/s |
| Snapshot | Native snapshot with wait for completion and success check | Documents represented/s |
| Restore | Native restore with wait for completion, checked against the reopened count | Documents restored/s |
| U · unitary | All 466 completed requests, including 213 interactive searches, with 151 cursors closed | Requests/s and searches/s |
| B · bulk | 1,100 validated input rows in 22 batches and queue reconciliation | Rows/s |
| M · mixed | Both streams until the later finish, with positive overlap | Requests/s, searches/s and rows/s over one shared interval |

The B and M receipts also give `jobRowsPerSecond` for the CSV job alone. CPU per unit uses docs, requests or rows. Mixed CPU covers both streams together. The separate `--terms` diagnostic exercises a source scan and control cases instead of U/B/M. Its row is labelled diagnostic. A completed rehearsal can still have comparison differences. The rates describe completed work. See the separate parity verdict for correctness.

[Index timing](../packages/engine-bench/campaign/index-clock.mjs) uses the existing Node runtime inside the producer container. It reads only appended log bytes on a 50 ms timer, including markers split across reads, with no log content exported. The indexing rate uses the first positive observation. `*-clock.json` records the last negative poll start, first positive poll end, maximum observed gap, poll count, bytes read and cost. `completionGapMs` is the observed final interval, which can exceed 50 ms under scheduler delay. `upperDocsPerSecond` uses its earlier endpoint when available. The interval bounds marker detection only. It cannot bound application log buffering or prove the time of the last engine write.

### Counters and cost

[Linux counters](../packages/engine-bench/campaign/linux-counters.mjs) read cgroup v2 per role at both boundaries and every 2 s. A 100 ms timer additionally samples engine `memory.current`. Maxima include endpoints and can miss shorter spikes. A separate `memory.peak` is cumulative across the container lifetime. Neither is the configured limit. Retain end and start charges, anonymous and file memory, process RSS, CPU usage and throttled time, periods, faults, pressure, I/O when exposed, host CPU ticks including steal, available memory and swap. RSS sums process resident pages and may count shared pages more than once. When PID namespaces hide these processes the reader requests only PID and RSS from Docker and keeps only the RSS sum. CPU seconds are the `usage_usec` delta divided by a million. Mean occupied cores divide CPU seconds by counter elapsed seconds. Interval p50, p95 and maximum use nearest rank. Identity changes, resets, missing required readings, cgroup swap, OOM and full-sample gaps over ten seconds invalidate the evidence.

The driver includes the proxy and sink work in this paired topology. Dataprep includes the index clock. Backend and Redis have separate serving counters. Full reads use 3 roles during ingest and storage, 4 during serving. The fast timer adds up to ten engine file reads/s. The producer checks the log about twenty times/s. The two boundary exchanges per phase add elapsed time outside the worker clock. The tables expose sampler CPU and read duration, clock polling CPU and the boundary difference. Host sampler CPU excludes external Docker CLI and daemon CPU. No observer slowdown percentage can be inferred from those costs.

Keep the raw `*-{ingest,indexed,serve}-samples.json`, clocks, index and search receipts together with `resources.json` and `resources.md` in the collected run. The JSON has separate phase and role summaries. Markdown has one engine row per phase plus overhead. Collection checks byte equality. From the pinned checkout, `node packages/engine-bench/campaign/paired-meter.mjs "$COLLECTED_RUN" verify --u100` recomputes and checks both files offline. Use the recorded speed flag for a diagnostic run.

### Campaign comparison

The [G0 validator](../packages/engine-bench/campaign/physical.mjs) and [decision](../packages/engine-bench/campaign/decision.mjs) use the same reduction and tables. A serving manifest supplies U in `samples` and restore, B and M in `windows`. A builder supplies build or scale in `samples` and snapshot in `windows` for the publishing S-A build or a new ES reference. Windows must be ordered on the same engine. The release still requires its own isolation, cache, host, quota and sampling checks. Missing required windows leave the gate OPEN. The phase wall in `block.json` covers both streams in M. Release decisions check the producer and serving clocks against counter spans within one second, use completed work after exclusions, and publish `decision.json` and `decision.md`. A failed serving leg earns no rate. The original E21 comparison retains its prescribed five-second polling clock. Archived ES data cannot supply new build or snapshot measurements.

Production depends on the separately pinned release adapters for raw observations. No live adapter or production fleet was exercised. An older adapter providing only one trace per pass cannot establish phase coverage. The older replay command also separates 500 ms sampled cgroup maxima, lifetime peak and real RSS, and reports workload cores, throttling and rates when available. Its historical memory fields do not prove RSS.

### Initial light checks at `6b82dce5`

All **176 tests passed** with `node --test --test-concurrency=1` on Node 22.22.1 in `packages/engine-bench/campaign`. The files were `paired-meter.test.mjs`, `physical.test.mjs`, `evidence.test.mjs`, `decision.test.mjs`, `load-window.test.mjs`, `replay-block.test.mjs` and `replay.test.mjs`. All five order blocks and the embedded host check passed Bash syntax validation. A static walk from the meter, producer clock, driver and two observer entry points found all 26 reachable modules in the staging list. No data or Docker archives were staged.

Real local operations used small Node processes, kernel counters for the test process, and a local pack and collect round trip. Ten reads of my own cgroup took 0.501 ms wall and 454 µs process CPU for the fast memory reader and 2.489 ms wall and 2,480 µs process CPU for the counter reader. The latter had no delegated I/O controller. These short observations exclude RSS enumeration, the other groups, Docker, the client exchanges and the timer itself. They are a sanity check only. The sample overhead is reported above. Production overhead is unknown.

Synthetic inputs supplied the cgroup layouts, hidden PID response, phase workloads, terminal log, sample and monthly receipts, archive contents and G0 manifests. Tests exercised actual child-process signalling, split log markers, timeout handling, unequal sample intervals, counter and quota changes, mixed denominators, missing windows and publication. No simulated engine numbers are presented as measurements.

The subsequent sample established host cgroup visibility and worker communication for that baseline. The updated package setup, instrumented guest path and provider lifecycle remain unverified.

### Prior evidence

The previous Ubuntu 24.04 KVM guest used its own Docker daemon. Workstation Docker tests used only kiri. The prior [kiri pair](REHEARSAL-PAIR-EVIDENCE.json) and [direct runs](REHEARSAL-EVIDENCE.json) have separate historical receipts.

## Historical Ubuntu 24.04 rehearsal at `6bc5a905`

[Aggregate evidence](REHEARSAL-NOBLE-EVIDENCE.json) records the five earlier order block hashes, two clocks, guest checks and benchmark receipts. The block hashes cover each Bash body including its final newline. The scripts sent for execution were compared byte for byte against the Markdown at `80f238ac` and checked with `bash -n`. These hashes predate the current order.

### Real local environment

I used a local, disposable x86-64 KVM guest with a signed Ubuntu Noble cloud image (Ubuntu 24.04.5). I checked the SHA-256 against Ubuntu's signed checksum list with the Ubuntu cloud image keyring. QEMU ran from locally extracted packages. No host installation, shared Docker socket, cloud credentials, provider calls or public ingress. Four virtual CPUs, 15,258 MiB of RAM (just under 16 billion bytes), a 16 GiB system disk and a separate 35,000,000,000-byte ext4 disk. The disk images were backed by host tmpfs. The guest saw real block devices. This exercises the storage mechanics with different I/O latency from encrypted SBS.

I ran the order over host-key-pinned SSH on loopback. The VM used the stock Ubuntu packages, docker.io 29.1.3 and containerd 2.2.1. Automatic unit preset attempts emitted warnings while I had the units masked. Package installation and explicit enablement succeeded. I checked all four 0644 files and zero images. After a real guest reboot, both daemons were active on the data disk, the metadata database was open on the correct inode, and the socket was enabled. The post-reboot Docker memory report was 15,606,108,160 bytes. Free data space was 32,362,250,240 bytes. The staging test with no pre-existing `tmp/` directory used the operator's actual paths. The staged tree measured 644,017,471 bytes with `du -sb`, including directories. All 35 files under the staged `packages` tree matched the detached checkout.

### Simulation and failed attempt

The guest used NoCloud. Native execution of the paired bootstrap rejected that identity with exit 2. For positive tests a shell function in the guest answered only `cat /run/cloud-init/cloud-id` with `scaleway`, delegating other reads unchanged. It did not change the file, bootstrap, systemd, Docker or storage checks. The hard-coded shutdown proof reads the file directly. The local disk serial, independent UUID and simulated deadline exercised the runbook's checks. No Scaleway control plane, real provider ID, billing, independent cloud timer or deletion API was exercised.

The first local guest passed setup and the negative identity, scratch and budget checks. Shared workstation load crossed 20 during ES ingest. A pause outlasted the SSH client's keepalive window. The session exited 255 while the guest still held the lock. I stopped that guest and discarded its disks. It earns no completion credit. I then waited for load below 15, lengthened only the local SSH keepalive window and started from new disks with the final apt wait loop. A host monitor paused this second guest at load 19.15 and resumed it below 16, before timed search. The interruption is included in elapsed wall time. The 25-minute launcher timeout and benchmark deadlines were unchanged.

### Completed local order

The successful attempt began from empty guest disks at 17:25:46 UTC. Preparation took 30 seconds. The reboot check passed at 17:26:51. Staging finished at 17:27:00. The exact foreground command ran from **17:27:09 to 17:38:16 UTC**, 667 seconds including a 38.287 s guest pause. The host had 2,617 seconds left at launch on the simulated 45-minute clock. The SSH return passed at 17:38:17. Guest disk deletion was verified at 17:38:51. Host timings include SSH overhead. The guest clock briefly lagged after resume.

The first guest's sampled workstation load reached 24.23. On the second attempt the sampled maximum was 20.75 while KVM was paused. The shared host can cross 20 despite the guard. Minimum observed free space on the workstation during the successful guest test was 53,815,066,624 bytes. The guest began cold. The intervals between pull guards and the following storage checks were 5 s for Node, 33 s for ES and 2 s for surch. The lowest of 29 guest storage readings was 29,402,841,088 bytes. All nine long-running role caps, including memory-plus-swap, matched.

| Engine | Indexed / chunks | U and M searches each | B and M matches each | Mixed overlap | B wall ms | M bulk ms |
|---|---:|---:|---:|---:|---:|---:|
| Elasticsearch 8.6.1 | 27,005 / 55 | 213 | 944 | 8 | 3,298 | 2,623 |
| surch 7feb241 | 27,005 / 55 | 213 | 944 | 88 | 37,013 | 33,925 |

Both engines ran the real dataprep pipeline, native snapshot and restore, alias, unitary, bulk and mixed phases. Each U and M counted 466 requests, 21 identifiers and 151 cursor closures. Each CSV job ran 22 batches over 1,100 rows. The independent lock check returned 1 during both engines. The launcher exited 0. A fresh workstation shell verified DONE, the returned archive digest, re-extracted receipts, released lock and zero labelled containers, networks and volumes. Surch again differed on F16 birth-city keys in U and M. There were 20 missing and 20 extra in the top 250 with no differing count on shared keys and no cutoff tie. The five other fields agreed. These timings are diagnostics only.

After return I tested the claimed guest before discarding it. In a private mount namespace, binding a different inode over the open containerd database **on the same device** produced a disk refusal. A second private namespace lost its mount and the actual paired bootstrap remounted it from fstab and refused the existing claim. The parent mount stayed intact. Both a direct replay and monthly admission on the undersized disk failed before another pull or run.

### Reverse order on kiri

On the same code pin I ran `PAIR_FIRST=surch bash rehearse-pair.test.sh` with a fresh stage, repeated pulls on a warm daemon and the same per-role limits. This separate pair finished from 17:39:00 to 17:47:40 UTC (520 s including staging), with exit 0 and verified DONE. The minimum sampled free space was 53,083,303,936 bytes and maximum sampled load was 12.22. Both engines indexed 27,005 records, restored snapshots and completed U/B/M. Both matched 944 rows per CSV. Surch recorded 83 mixed overlaps and ES 10. Standalone bulk took 31,860 ms for surch and 3,139 ms for ES. With surch as the reference the ES comparison again reported 20 missing and 20 extra birth-city keys in the top 250. Only F16 differed in U and M.

The recorded archive hash matched and an independent label query found no remaining containers, networks or volumes. The exclusive lock was released and persistent claim replay failed. This closes the missing functional reversal. The KVM and kiri runs differ in host, caches and storage. No ranking or causal attribution follows from timing across these runs.

### Regression tests on kiri

The slot startup (11), bootstrap (86), bundle (149), run-j (58), delayed-credential (4) and storage-loss (7) checks passed. The isolated bootstrap image check and two historical bundle image checks were skipped. I initially used a tmpfs for the run-j test directory. Two negative checks require a disk directory and failed there. All 58 passed on rerun with a disk-backed work directory. The tests ran in disposable network-isolated containers with real Bash, filesystem calls and loopback requests. Package operations, metadata, Docker calls inside those fixtures, credentials, S3 and power actions were simulated. The local daemon and workload used by the Ubuntu proof are separate.

## Second Helium review of 4911b83a..8cbdc8f6

### Section 2 · 10 fixed and 1 rejected

IDs follow the second review in `.lane/REVIEW-REHEARSAL-HELIUM-2.md` in order. Paths refer to `packages/engine-bench/campaign/` or the named order block. The three medium findings are fixed.

| ID | Disposition | Evidence |
|---|---|---|
| D1 · missing workstation tmp | Fixed | The old export could hide a failed directory change and leave TMPDIR empty. Stage and Return each start at the checkout root, create `tmp`, resolve it in a separate assignment and export all three temporary directory variables. The local test script creates the parent too. Stage ran from a fresh, detached sparse checkout without `tmp`. |
| D2 · apt race | Fixed | Prepare masks and stops timers, masks future services and waits for daily jobs to reach inactive or failed, including time spent activating. It stops the unattended-upgrades service, sets dpkg's 180 s lock timeout for both commands and retries downloads. Real Ubuntu installation succeeded under masks. No forced competing upgrade. |
| D3 · visible RAM | Fixed | `live-rehearsal.sh` and both host checks require 4 CPUs, 12 GiB visible and 11 GiB available. This reserves 3 GiB of total memory and 2 GiB of immediately available headroom over 9 GiB in containers. The monthly gate remains stronger. See the guest measurements above. |
| D4 · paid slot left running | Fixed | After revoking admission and stopping publishers and the timer, `slot_refuse` calls the in-memory `guarded_poweroff` only for a live m-slot with Scaleway proof. The emitted stop helper uses the same function via `declare -f`. No helper is loaded from suspect storage. The isolated tests cover the request, denials and no publication. No real paid shutdown was attempted. |
| D5 · silent scratch refusal | Fixed | Both host preflight and bootstrap identify a symlink explicitly. A real symlink on the first guest caused bootstrap status 1 before any claim. |
| D6 · missing kill grace | Fixed | Launch checks the operator's deletion epoch for at least 1,860 seconds. 1,500 seconds plus 30 seconds of grace and 300 seconds for return and deletion leave another 30 seconds. A 1,859-second test was refused. |
| D7 · daemon file modes | Fixed | Explicit 0644 for both daemon files and both drop-ins was checked on the guest. The data and scratch directories and the checker remain private. |
| D8 · stale code pin | Rejected | `git diff --name-only 391c7e14 8cbdc8f6` returned only the pair evidence, report and order under `.lane/`. The package diff was clean. The new pin is required by this round's actual code changes and passed the same package comparison. |
| D9 · missing admission file | Fixed | `stop.sh` redirects stderr before opening the marker. The storage-loss test checks for the deliberate refusal and absence of the shell's missing-file diagnostic. |
| D10 · weak terms checks | Fixed | The exact jq predicate in `rehearse-pair.test.sh` accepted both existing real control receipts and rejected 16 altered copies across before/after, wrong bucket count, unexpected bucket, failure and missing phase. It requires 14 documents and all 11 expected buckets. The control generator was unchanged. |
| D11 · opaque pagination | Fixed | `stale_bucket_preflight` percent-encodes nonempty UTF-8 tokens before the line-oriented shell boundary. Loopback pagination used spaces, an accented character, XML and URL metacharacters. Repeated tokens, malformed pages and a stale object on page two still fail. Live provider pagination remains untested. |

### Section 3 · Trace and remaining branches

This table maps the trace to D1–D11 and the seven branches called out at the end of section 3. It does not count repeated findings twice.

| Trace | Disposition | Test and remaining boundary |
|---|---|---|
| Prepare, T1 provider identity | Fixed locally with one simulated input | Real Ubuntu Server 24.04 cloud image on KVM, with NoCloud. Native rejection was tested. Only reads of the cloud ID for this positive test returned the Scaleway value. No check was relaxed in the shipped code. A live provider identity still requires the operator. |
| Prepare, package and service behavior | Fixed | D2, D3 and D7. The image included universe. The order adds it to the Ubuntu deb822 components if absent and explicitly installs iptables and iproute2. Docker, Compose and containerd installed under masks. The three preset warnings were followed by successful explicit enablement of both services and docker.socket. The distro supplied the CLI with docker.io. The alternative CLI package and missing-universe branches were unnecessary on this image. |
| Reboot and Launch, T2 storage and T4 default endpoint | Fixed | Real ext4 fstab mount, changed boot ID, distinct device and UUID, rw, effective systemd mount dependencies, root checks, live containerd Bolt descriptor, default Unix endpoint and memory checks. D3, D5 and D7. A virtual data disk does not model SBS latency or attachment behavior. |
| Stage | Fixed | D1 and D8. Both the absolute source directories and the SSH pipe worked from a new checkout. Package hashes and stage size are recorded. |
| Launch, T3 lock | Fixed | The actual lock under `/run` rejected a separate flock during the first engine and was available after closure. Both admission checks preceded the single-use claim. |
| Launch, T5 cold registry traffic | Fixed | A clean daemon pulled all three digests over the network. D6 reserves the kill grace even if the foreground limit is hit. The 300-second pull timeouts share that limit. No promise about provider download speed. |
| Return and teardown, T6 | Fixed locally | Separate workstation shell with its own TMPDIR setup. The pinned SSH connection returned DONE and the archive. The workstation rechecked the SHA-256, re-extracted the archive, compared the evidence, checked U/B/M and queried for surviving run-owned objects. The local guest and backing disks were discarded. Provider deletion and inventory are pending. |
| T7 reverse order | Fixed | A complete surch-first pair ran on kiri at the new pin with both U/B/M receipts, archive, lock checks and verified teardown. The order intentionally uses the default ES-first sequence. |
| T7 full monthly | Rejected for this order | This SKU cannot admit the monthly run. `slot_storage` needs 120,000,000,000 free bytes, then `live-rehearsal.sh` requires at least 126,000,000 KiB and 14 CPUs. This order has a 35 GB volume and four CPUs. The actual monthly entry was refused at disk admission. No full-data result is claimed. |

### Section 4 · Evidence corrections

The historical table below now records F2, F5 and F11 as partial. The failed reverse attempt includes exit 124. The historical start time, elapsed time, starting free space, stage size, workstation capacity and suite totals were removed as quantitative claims from that receipt. Its bootstrap hash can be computed from Git. The new receipt records separate clocks, disk and memory observations, test results and command block hashes for the current pin.

## Historical kiri pair at `391c7e14`

The allowlisted stage ran from a private root under the worktree. All 26 staged campaign files were compared with the pinned revision. The default order finished with DONE at 16:45:27 UTC. Pinned pulls were repeated on a warm daemon. The bootstrap digest `46093a8f5171446f3fec82c3ac4a232c419a075f3f2509940fc636e43b249b3e` was independently recomputed from `git show 391c7e14:packages/engine-bench/campaign/bootstrap.sh | sha256sum`. The historical JSON lacks the start timestamp and workstation capacity. No elapsed time or host sizing is inferred from it.

```bash
timeout -k 30s 25m bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-pair
```

- The test used the real bootstrap, descriptor lock, single-use claim, private Docker network, digest-pinned pulls, named data and snapshot volumes, stock dataprep, ES 8.6.1, surch 7feb241, Redis, backend, SMTP sink and driver. The three local image archives were checked against their pinned hashes and unpacked inside private container tmpfs. The inputs were a read-only bind mount of the 1970 and opposition files from the monthly inventory. No Docker build, daemon socket mount, prune, push or public port.
- Both engines indexed 27,005 documents in 55 subchunks, checked the refreshed and stable counts, made a native filesystem snapshot, restored under a new name and served via the alias. U denotes unitary calls, B bulk and M mixed. Each U and M ran 466 calls over 100 seconds, including 213 searches, 21 ID calls and 151 cursor closures. Each B and M uploaded a 1,100-row CSV through the authenticated API, observed Redis and 22 batches of 50 and downloaded the result. Overlap counts require simultaneous wire activity.
- The inspected long-running caps on the completed pair matched the runbook. Driver 0.75 CPU / 1 GiB, engine 1.5 / 4 GiB, dataprep 1.5 / 4 GiB, backend 1.25 / 2 GiB and Redis 0.25 / 640 MiB. The helper for volume ownership is limited to 0.1 CPU / 64 MiB and exits before engine start. The swap-inclusive limit equals the memory limit for each. No role failed its running and OOM checks. The workstation had different physical resources and contention from the rental.
- A separate open of the lock failed with status 1 during the engine run. `pack.sh --no-push` and `collect.sh --source local:…` verified DONE, host, archive and checksums. The return commands used a local tar pipe in place of SSH. The returned hostname, archive hash and extracted receipts all matched. No containers, networks or volumes with the run label remained. After exit the lock was available and a new bootstrap against the claimed root was rejected. Only run-owned resources were removed.

### Verified results

Times are diagnostic milliseconds. Elasticsearch supplied the sealed 1,104-record pool and comparison reference. The workload schedule is synthetic and the data is real. DONE means that evidence was collected.

| First engine | Engine | U search p95 | B wall | M search p95 | M bulk wall | M overlapping searches |
|---|---|---:|---:|---:|---:|---:|
| ES | ES | 25 | 3,143 | 16 | 3,113 | 9 |
| ES | surch | 14 | 34,395 | 296 | 34,350 | 88 |

Both U and M reported one F16 birth-city key-set difference. The top 250 contained 230 matching keys, 20 missing and 20 extra, with no changed count among shared keys and no cutoff tie. The other five panel fields and both scored CSV jobs agreed. Each job matched 944 rows. Overlap establishes simultaneous work for part of M. It does not establish sustained contention over all four quarters.

ES reported both caches disabled with zero hits. The surch request cache metric series was absent before and after the run. No surch cache hit count is inferred.

### Additional observations kept out of the paired result

- **Earlier diagnostic.** A real staged `--terms` development run finished at 16:09:50 UTC with its own verified DONE archive. All 14 synthetic records yielded the expected 11 buckets before and after native restore in both engines. The real sample still produced 5,694 ES buckets and 5,104 surch buckets. Among shared keys, 36 counts differed. The source scan agreed on all 27,005 UIDs and raw birth-city values. The diagnostic preceded the final bootstrap, launcher and driver changes. Their earlier digests are recorded separately.
- **Incomplete reverse order.** On `391c7e14`, surch ran first and completed U/B/M with 944 matches in both jobs. B took 37,500 ms, M bulk took 35,968 ms and 92 searches overlapped. There was no second engine result or DONE marker for this attempt. Free space during the ES leg reached **49,770,680,320 bytes**, below the requested floor. I released my private stage and interrupted my foreground job. The recorded `localExit` was **124**. That status alone cannot distinguish deadline expiry from a signal to the timeout wrapper. The label check found zero containers, volumes and networks. The starting free space and stage size were console observations without a retained receipt.

### Failed attempts and limits of the diagnosis

Two development runs failed an interactive request, one in ES U and one in surch M. The latter involved a cursor close and another concurrent request. The original failure output was insufficient to prove the transport cause. The driver now resolves service addresses once per serving generation and opens independent connections for API requests and cursor closes. It emits only safe diagnostic categories, form and ordinal, elapsed time and source lines. No retries, deadline extensions or request-count reductions were used. A further attempt stopped between surch ingest and index verification when an overly conservative disk check demanded 54.09 GB with 52.84 GB free. It received no credit.

The kiri guard now uses decimal GB, checks space and one-minute load before every pull and container start, and waits under pressure. It requires 52 GB before staging, 51 GB for a warm working set, 51.5 GB before a cold small pull and 54.5 GB before a cold ES pull. The start threshold is below 18. The shared machine's background load sometimes exceeded 20 between checks. These checks cannot reserve the shared host. The rental uses its own disk and service checks.

### Earlier console-only checks

- The real `run-b.sh` preflight in `slot-docker.test.sh` used w30 bundle files, a digest-pinned surch image and the pinned Node image for the utility image check. A real inert container with the prior UUID dataprep name blocked it while running, was preserved when stopped and was removed by exact ID by its test. No full legacy runner or power action was launched against the host.
- The earlier Node suites passed at the console. The historical JSON contains no suite counts. They cover the worker classifier, U100 plan, link client, attempts, rehearsal, decision, boot checks, native restore, monthly, clock probe and load window.

## Earlier isolated tests and simulations

- `pair_host` binds kiri to its Unix socket, the private staging root and the local load and free-space probe. On Scaleway it requires root, cloud-init identity, a local default socket, a lock under `/run` and physical `slot_storage`. An isolated shell fixture exercised the provider selection, including refusal of the wrong socket. The staged workload has no second execution path after host binding.
- Disposable, network-isolated containers ran the startup, bootstrap, bundle and run-j suites. The isolated bootstrap skipped image-check without a local daemon image and bundle skipped two historical e6d4355b image checks. Bundle tests used fixture archives and stub image operations. The tests rendered the manifest, w30 user-data and both collectors. Filesystem UUID, device numbers, mount failure, capacity, containerd PID and unit responses were simulated. The fstab parser, df format, lock contention, descriptor identity, XML parsing, loopback HTTP and shell processes were real.
- The legacy w30 user-data exports were combined with the revised bootstrap. Delayed credential delivery reached toolchain entry. A separate post-admission containerd failure verified timer cancellation and absence of a PARTIAL upload. Packages, services, power actions, storage and S3 were faked. The loopback signed checks never addressed the provider. No real query values, credentials or server bodies were retained.

## Disposition of Helium review f89c2e48..4911b83a

**10 fixed, 3 partial, 0 rejected at `391c7e14`.** The three partial findings were previously overstated. The KVM follow-up above extends local coverage. It cannot certify a provider image or establish comparative performance. Paths in this table are relative to `packages/engine-bench/campaign/`. The reviewed code really did contain a literal dollar sign in the descriptor path. Passes 5–11 used the old direct launcher on kiri. **None entered the VM branch of bootstrap.sh or tested the failed descriptor check.** They could never have justified running the old order.

| Finding | Disposition | Change and evidence |
|---|---|---|
| F1 · lock typo | Fixed | `bootstrap.sh:slot_locked` compares the actual `/proc/$BASHPID/fd/8` inode with the host lock and tests nonblocking flock. `live-rehearsal.sh` checks it before pulls, again before `slot_claim` and through setup. Wrong and closed descriptors fail before claim. A second independent open was excluded during the live run. |
| F2 · unexecuted VM path | Partial | `rehearse-pair.test.sh` streams `stage-rehearsal.sh sample` into a fresh private tree and runs the exact 25-minute command. Both host bindings share the same `bootstrap.sh --rehearse-pair` dispatch, launcher, descriptor lock and persistent claim. `pair_host` selects the root, socket, lock location and storage probe. The real provider bindings remain unproven. |
| F3 · unsafe stop after storage rejection | Fixed | `slot_storage` checks daemons from boot, before packages, before S3 and on each later transition. `slot_refuse` revokes the admission file on /run, stops and waits for sentinel and heartbeat, then cancels armed units. Generated `stop.sh` requires s3env.done, the current run admission and the same mounted device before creating output. `slot-start.test.sh` invokes the actual generated helper with s3env.done after revocation and checks no pack, lock or PARTIAL. |
| F4 · containerd and mount dependencies | Fixed | `slot_services` checks both effective RequiresMountsFor values, DockerRootDir and the mounted device of the metadata DB. It matches the actual open descriptor of the containerd service PID to that file. The full w30 fixture also switches the reported containerd device after S3 admission. Simulated service tests cover missing dependencies, mismatched devices and a closed DB. Provider behavior is still unverified. |
| F5 · fairness | Partial | Both sides now run the pool query, one untimed warmup and the same ordered U/B/M sequence. `PAIR_FIRST` allows reversal and surch also completed all three legs first. Each engine has identical CPU and memory caps and disk-backed data and snapshots. `live-rehearsal.sh` explicitly sets the JVM CPU count, surch search and bulk workers, and Rayon. `serve()` records before and after counters. Cache symmetry, comparable engine flags and counterbalanced performance remain unproved. |
| F6 · synchronous observer | Fixed | `live-rehearsal.mjs:wire` starts a Worker with a private MessagePort. `rehearsal-observer.mjs` owns the HTTP proxy, decoding, synchronous parsing and response validation. Only operation summaries cross the port. CSV download and each leg wait for their own observer barrier. CPU quota is still shared. |
| F7 · brittle ID classification | Fixed | `identifierClause` walks the query tree including reordered arrays, filters, term and terms, ids and nested bool. `rehearsal-observer.test.mjs` exercises positive and negative cases. `serve()` independently requires 21 ID calls and 213 searches including continuations per interactive leg. |
| F8 · missing scratch | Fixed | Preparation installs scratch with mode 0700. Launch checks the directory and bootstrap refuses symlinks explicitly. |
| F9 · UUID case | Fixed | `slot_storage` compares case-folded UUIDs after format validation. Tests use an uppercase entry parsed by real findmnt and a lowercase runtime UUID, then change a digit. |
| F10 · namespace and rendered bundle | Fixed | `bundle.sh` allocates one suffix per bare mi/mlb/mlc/mm3 bundle and decouples the frozen input key. Explicit suffixes identify a handoff and still require `--check-output`. `bundle.test.sh:check_rendered_w30` checks a successful render, hashes, manifest overlay prefix, 150 GB, input key and both collectors. |
| F11 · shallow tests | Partial | `slot-start.test.sh` uses actual findmnt/fstab and df formats. It accepts the active START plus 1,000 journal parts in loopback listings and refuses a stale key on page two. `fake-s3.mjs` forces XML and URL escaping. `bootstrap.test.sh` rejects malformed XML, bad counts and missing or repeated tokens. `slot-docker.test.sh` executes `run-b.sh:preflight` with a real UUID-named dataprep predecessor. Runtime mount and unit responses in the original fault matrix were simulated. |
| F12 · infeasible resource budget | Fixed | Retired the 8 GiB order. For the 4-vCPU, nominal 16 GB profile, peak configured sums are 3.75 CPUs and 9 GiB ingest or 7.625 GiB serving. Docker inspection checks CPU, memory and equal memory-plus-swap limits. Role removal requires running and no OOM. `rehearsal-ram.sh` reads the frozen input directory from a direct read-only bind inside the application root. |
| F13 · controls and evidence | Fixed | `diagnoseTerms` now checks 14 documents with repeated and colliding tokens, Greek letters and 256/257 character limits on both sides of native restore. Each engine produced all 11 expected buckets, with zero unexpected buckets or count failures both times. `interactive()` compares hash/count pairs explicitly. `u100-plan.mjs` no longer emits the unused multiple field. Prior launch coverage is corrected above. |

### Cache and timing interpretation

`serving.mjs:settings/readback` disables and verifies ES request and query caches on the restored index. `attempts.mjs:uncached` enforces request_cache=false for individual searches. ES 8.6.1 rejects that parameter on the multi-search URL. The backend emits index-only item headers and ES uses the disabled index default. In pinned surch `7feb241`, `crates/surch-api/src/msearch.rs:264–281` calls `run_search_with_context` directly. The response-cache eligibility check is in `search.rs:2576–2582,2994` on the single-search route. A missing metric is recorded as unknown. Surch restore omits ES-only index settings. No synthetic zero or claim of identical internal caches is warranted.

This tests a continuous warm application sequence. It does not establish cold latency, comparable filesystem caches, lossless scheduler isolation or a performance ranking. Dropping the workstation page cache would affect other workloads. Engine-specific index flags and JVM scratch remain intentional. The measured bulk difference has no established cause. The incomplete reverse run cannot estimate an order effect. A comparative benchmark still needs independent resources, clock and cache controls and counterbalanced runs.

## Reproduce on the workstation

Start in this worktree at `950df397` or its documentation-only successor. Wait for the shared host to be free. Supply `DIGEST` including `sha256:` and 64 lowercase hexadecimal digits, and `REVISION` as the full 40 lowercase hexadecimal digits of the corresponding OCI revision. Use the published runtime image digest. From the worktree root, run one command.

```bash
env -u DOCKER_HOST DOCKER_CONTEXT=kiri PAIR_FIRST=es PAIR_MODE=--u100 bash packages/engine-bench/campaign/rehearse-pair.test.sh "$DIGEST" "$REVISION"
```

Omit both arguments for the fixed `7feb241` baseline. No registry tag or abbreviated commit is accepted. Expect roughly 9–12 minutes with warm images, longer on cold pulls. The bootstrap timeout is 25 minutes. The launcher locates the prepared bundle, sample and backend references relative to the shared Git checkout. `BUNDLE_SRC`, `SAMPLE` and `BENCH_REFS_DIR` can override the input directories. Staging uses only the frozen allowlist. The host guards require kiri, load below 18 and 52 decimal GB free before staging. The guards check again before pulls and starts. Each run prints a new private receipt directory. Look under `collected/rehearsal/<runId>/` for the identity, resource table, `f16.json` and `parity.json`.

Use `PAIR_MODE=--terms` for the older separate control diagnosis or `PAIR_FIRST=surch` to invert the order. The normal replay above already includes the projection checks. The paired VM workload never needs S3 access. The legacy fleet's separate `--check-output` needs Perl XML::Parser (Ubuntu package `libxml-parser-perl`, installed in the packages step). Use generated user-data from this revision, preconfigure both daemons and read the generated prefix from the manifest. The external historical `bundle-gen4.sh` assertion expecting a bare mm3 prefix remains incompatible.

### Unpublished surch image on kiri

For a local build, set `IMAGE_ID` to the full Docker image config ID, including
`sha256:`, and `REVISION` to the full 40-hex OCI revision label. Use the
workstation sample profile and enable both optional probes with this command.

```bash
env -u DOCKER_HOST -u PAIR_SURCH_DIGEST DOCKER_CONTEXT=kiri PAIR_FIRST=es PAIR_MODE=--u100 \
  PAIR_CSV_PROBE=1 PAIR_WIDE_PROBE=1 bash packages/engine-bench/campaign/rehearse-pair.test.sh \
  --local-image "$IMAGE_ID" "$REVISION"
```

For an already staged sample, pass `PAIR_SURCH_IMAGE_ID="$IMAGE_ID"` and
`PAIR_SURCH_REVISION="$REVISION"` to the paired bootstrap. Local mode requires
the kiri Unix socket and refuses VM and monthly runs. The pinned Node and
Elasticsearch images and the surch ID must already be on kiri because local
mode skips all pulls. The identity receipt records a local image ID and OCI
revision. The resource and parity outputs identify it as local and unpublished.

## Open gates

- No provider VM was ordered. Only a released infrastructure rehearsal can establish stock, price, provider identity and cloud-init behavior, the actual image and visible memory, SBS identity, encryption, performance and persistence across a provider reboot, network throughput, deadline enforcement, deletion and empty inventory by ID.
- Both sample engines use the original packaged applications in a private tmpfs root. Docker archive loading and the stock image entrypoints are outside this path. Only the two-file frozen monthly sample was ingested. The full 224-file, 29,357,141-record pass, resource peaks, snapshots and duration at scale remain unproven. `--rehearse-monthly` is denied on kiri and is outside this order.
- A DONE receipt validates collection. The baseline F16 discrepancy is established and the fix is pending. Keep the full rental blocked pending a separately pinned engine fix and rerun of the paired and aggregation checks. No remote S3 publication, decision-grade timing, pressure test or E21 recommendation was attempted in this review.

## Earlier direct runs · historical evidence only

The original `f89c2e48` run and `3d82a90e` diagnostic covered the local driver. The report at `4911b83a` overstated their coverage by recommending an untested VM order. This section preserves the measurements in [REHEARSAL-EVIDENCE.json](REHEARSAL-EVIDENCE.json). These commands and their original machine profile have been superseded.

Before this review, read-only, signed S3 requests refused the old `campaign-v1-mm3/results/m-build-w30/` destination with status 3. Both the results and snapshot lists for a fresh suffix returned clean. Streaming 224 objects under `campaign-v1-m/dataprep-input/` through SHA-256 verified **1,222,304,503 bytes**. The ordered manifest `monthly-input.sha256` has SHA-256 `db2a7dd3bf2d5afa191fc644bc1a61a47cfe35ad9b0203f4a0d935ed7dfe46f0`. Both sample digests occur in that inventory. Only the checksums and public object basenames are committed.

The morning failure involved an occupied destination, a missing or lost mount, concurrent invocations and a leftover container. The original direct runs fixed the alias, rejected nonzero-page scroll openers and verified the two-file workload. Their timings used different resources and the earlier in-process observer. They do not validate the current machine profile.

| Pass and storage | Engine | Search p95 U | Bulk B | Search p95 M | Bulk M | Searches overlapping bulk |
|---|---|---:|---:|---:|---:|---:|
| 7 · tmpfs | Elasticsearch | 19 | 2,635 | 17 | 2,611 | 8 |
| 7 · tmpfs | surch | 13 | 26,300 | 179 | 26,262 | 67 |
| 8 · Docker volumes | Elasticsearch | 32 | 2,129 | 13 | 2,097 | 6 |
| 8 · Docker volumes | surch | 11 | 23,250 | 178 | 23,720 | 62 |

The first complete RAM pass (5) used a less precise overlap classifier and compared bulk IDs without scores. Its timing is excluded above. Pass 6 failed the tightened 213-search invariant when nested ID queries were still counted. Pass 7 corrected the wrapper match and included the 10 scroll continuations. Pass 8 changed storage to named volumes, bound the plan to the manifest file digest, used monotonic producer timing and added the six-field terms check. The schedule seed stayed at 7. The value-free receipts and archive digests are in [REHEARSAL-EVIDENCE.json](REHEARSAL-EVIDENCE.json). The local originals remain under `tmp/pass-*/collected/rehearsal/`.

The follow-up builds in passes 9 and 10 verified that the direct engine aggregation and the API returned identical ordered keys and counts on each side. Trimming, punctuation replacement, whitespace collapse and folding left the 20 differences intact. Nine synthetic normalization controls passed on both engines. At a limit of 10,000, the observed top 250 remained stable on each side. ES returned **5,694** keys and surch **5,104**. Against ES, surch was missing **590**, had no extras and had **36** differing counts among shared keys. All 20 missing top-250 keys were still missing or counted differently in the larger result. Pass 11, using `3d82a90e`, reproduced the expanded result and paged through both complete restored samples. The same 27,005 distinct UIDs were present with zero changes in their raw birth-city values. Only these two source fields were compared. The observed fault lies between field indexing and terms aggregation on the restored engine. These checks do not distinguish a subfield indexing, restore, or aggregation implementation fault.
