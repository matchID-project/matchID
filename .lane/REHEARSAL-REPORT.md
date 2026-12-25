# Paired benchmark rehearsal · 25 December 2026

**The small VM is on hold.** [VM-ORDER.md](VM-ORDER.md) is a runbook for separate owner release. No VM was ordered, created or contacted. The large rental remains blocked by a reproducible birth-city aggregation mismatch. The reported PRO2-L had already been destroyed.

The [bootstrap](../packages/engine-bench/campaign/bootstrap.sh) under test is at `391c7e14` on `feat/bench-rehearsal`. The previous recommendation to use the order at `4911b83a` is withdrawn. The [current aggregate receipts](REHEARSAL-PAIR-EVIDENCE.json) are separate from the earlier [direct-run evidence](REHEARSAL-EVIDENCE.json).

## What actually ran on kiri

The same allowlisted stage and same command as the held order ran from a private root under the worktree. The bootstrap SHA-256 was `46093a8f5171446f3fec82c3ac4a232c419a075f3f2509940fc636e43b249b3e`. All 26 staged campaign files were compared byte for byte with the pinned revision. The completed pair used the default order and no profile overrides. The first guard ran at 16:36:36 UTC and DONE was recorded at 16:45:27 UTC, 8 minutes 51 seconds later. Pinned pulls were repeated. A fully cold registry download time remains unknown.

```bash
timeout -k 30s 25m bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-pair
```

- The test used the real bootstrap, descriptor lock, single-use claim, private Docker network, digest-pinned pulls, named data and snapshot volumes, stock dataprep, ES 8.6.1, surch 7feb241, Redis, backend, SMTP sink and driver. The three local image archives were checked against their pinned hashes and unpacked inside private container tmpfs. The inputs were a read-only bind mount of the 1970 and opposition files from the monthly inventory. No Docker build, daemon socket mount, prune, push or public port.
- Both engines indexed 27,005 documents in 55 subchunks, checked the refreshed and stable counts, made a native filesystem snapshot, restored under a new name and served via the alias. U denotes unitary calls, B bulk and M mixed. Each U and M ran 466 calls over 100 seconds, including 213 searches, 21 ID calls and 151 cursor closures. Each B and M uploaded a 1,100-row CSV through the authenticated API, observed Redis and 22 batches of 50 and downloaded the result. Overlap counts require simultaneous wire activity.
- The inspected long-running caps on the completed pair matched the runbook. Driver 0.75 CPU / 1 GiB, engine 1.5 / 4 GiB, dataprep 1.5 / 4 GiB, backend 1.25 / 2 GiB and Redis 0.25 / 640 MiB. The helper for volume ownership is limited to 0.1 CPU / 64 MiB and exits before engine start. The swap-inclusive limit equals the memory limit for each. No role failed its running and OOM checks. This workstation reported 32 CPUs and 61,736,067,072 bytes of RAM. The named host is a four-vCPU, 16-GiB BASIC3-X4C-16G. The same per-container limits were enforced locally. Physical host contention and memory pressure can differ.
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
- **Incomplete reverse order.** On `391c7e14`, surch ran first and completed U/B/M with 944 matches in both jobs. B took 37,500 ms, M bulk took 35,968 ms and 92 searches overlapped. There was no second engine result or DONE marker for this attempt. Between the ES startup check and dataprep admission, shared free space fell from 51.67 GB to **49.77 GB**, below the requested floor. I released the 615 MiB private stage and terminated my own foreground job. Free space returned above 50 GB. The label check found zero containers, volumes and networks. No further Docker workload was started.

### Failed attempts and limits of the diagnosis

Two development runs failed an interactive request, one in ES U and one in surch M. The latter involved a cursor close and another concurrent request. The original failure output was insufficient to prove the transport cause. The driver now resolves service addresses once per serving generation and opens independent connections for API requests and cursor closes. It emits only safe diagnostic categories, form and ordinal, elapsed time and source lines. No retries, deadline extensions or request-count reductions were used. A further attempt stopped between surch ingest and index verification when an overly conservative disk check demanded 54.09 GB with 52.84 GB free. It received no credit.

The kiri guard now uses decimal GB, checks space and one-minute load before every pull and container start, and waits under pressure. It requires 52 GB before staging, 51 GB for a warm working set, 51.5 GB before a cold small pull and 54.5 GB before a cold ES pull. The start threshold is below 18. The shared machine's background load sometimes exceeded 20 between checks. These checks cannot reserve the shared host. The rental uses its own disk and service checks.

### Additional real tests

- The real `run-b.sh` preflight in `slot-docker.test.sh` used w30 bundle files, a digest-pinned surch image and the pinned Node image for the utility image check. A real inert container with the prior UUID dataprep name blocked it while running, was preserved when stopped and was removed by exact ID by its test. No full legacy runner or power action was launched against the host.
- Eleven Node suites passed **387/387**. They cover the worker classifier, U100 plan, link client, attempts, rehearsal, decision, boot checks, native restore, monthly, clock probe and load window.

## What was simulated or isolated

- `pair_host` binds kiri to its Unix socket, the private staging root and the local load and free-space probe. On Scaleway it requires root, cloud-init identity, a local default socket, a lock under `/run` and physical `slot_storage`. An isolated shell fixture exercised the provider selection, including refusal of the wrong socket. The staged workload has no second execution path after host binding.
- Disposable, network-isolated containers ran the startup (10 checks), bootstrap (86), bundle (149) and run-j (58) suites. The isolated bootstrap skipped image-check without a local daemon image and bundle skipped two historical e6d4355b image checks. Bundle tests used fixture archives and stub image operations. The tests rendered the manifest, w30 user-data and both collectors. Filesystem UUID, device numbers, mount failure, capacity, containerd PID and unit responses were simulated. The fstab parser, df format, lock contention, descriptor identity, XML parsing, loopback HTTP and shell processes were real.
- The legacy w30 user-data exports were combined with the revised bootstrap. Delayed credential delivery passed four checks through toolchain entry. A separate post-admission containerd failure passed seven checks, including timer cancellation and absence of a PARTIAL upload. Packages, services, power actions, storage and S3 were faked. The loopback signed checks never addressed the provider. No real query values, credentials or server bodies were retained.

## Disposition of Helium review f89c2e48..4911b83a

**13 fixed for this functional rehearsal, 0 rejected.** Paths in this table are relative to `packages/engine-bench/campaign/`. The reviewed code really did contain a literal dollar sign in the descriptor path. Passes 5–11 used the old direct launcher on kiri. **None entered the VM branch of bootstrap.sh or tested the failed descriptor check.** They could never have justified running the old order.

| Finding | Disposition | Change and evidence |
|---|---|---|
| F1 · lock typo | Fixed | `bootstrap.sh:slot_locked` compares the actual `/proc/$BASHPID/fd/8` inode with the host lock and tests nonblocking flock. `live-rehearsal.sh` checks it before pulls, again before `slot_claim` and through setup. Wrong and closed descriptors fail before claim. A second independent open was excluded during the live run. |
| F2 · unexecuted VM path | Fixed | `rehearse-pair.test.sh` streams `stage-rehearsal.sh sample` into a fresh private tree and runs the exact 25-minute command. Both hosts now enter the same `bootstrap.sh --rehearse-pair` dispatch, source the same launcher, retain FD 8, claim once and execute the complete sequence. `pair_host` selects the root, socket, lock location and storage probe. The real provider bindings remain unproven. |
| F3 · unsafe stop after storage rejection | Fixed | `slot_storage` checks daemons from boot, before packages, before S3 and on each later transition. `slot_refuse` revokes the admission file on /run, stops and waits for sentinel and heartbeat, then cancels armed units. Generated `stop.sh` requires s3env.done, the current run admission and the same mounted device before creating output. `slot-start.test.sh` invokes the actual generated helper with s3env.done after revocation and checks no pack, lock or PARTIAL. |
| F4 · containerd and mount dependencies | Fixed | `slot_services` checks both effective RequiresMountsFor values, DockerRootDir and the mounted device of the metadata DB. It matches the actual open descriptor of the containerd service PID to that file. The full w30 fixture also switches the reported containerd device after S3 admission. Simulated service tests cover missing dependencies, mismatched devices and a closed DB. Provider behavior is still unverified. |
| F5 · fairness | Fixed for the functional pair | Both sides now run the pool query, one untimed warmup and the same ordered U/B/M sequence. `PAIR_FIRST` allows reversal and surch also completed all three legs first. Each engine has identical CPU and memory caps and disk-backed data and snapshots. `live-rehearsal.sh` explicitly sets the JVM CPU count, surch search and bulk workers, and Rayon. `serve()` records before and after counters. Only functional results are admitted. |
| F6 · synchronous observer | Fixed | `live-rehearsal.mjs:wire` starts a Worker with a private MessagePort. `rehearsal-observer.mjs` owns the HTTP proxy, decoding, synchronous parsing and response validation. Only operation summaries cross the port. CSV download and each leg wait for their own observer barrier. CPU quota is still shared. |
| F7 · brittle ID classification | Fixed | `identifierClause` walks the query tree including reordered arrays, filters, term and terms, ids and nested bool. `rehearsal-observer.test.mjs` exercises positive and negative cases. `serve()` independently requires 21 ID calls and 213 searches including continuations per interactive leg. |
| F8 · missing scratch | Fixed | Both the preparation and launch commands use `install -d -m 0700` before exporting TMPDIR. Bootstrap creates or verifies the directory, refusing symlinks. |
| F9 · UUID case | Fixed | `slot_storage` compares case-folded UUIDs after format validation. Tests use an uppercase entry parsed by real findmnt and a lowercase runtime UUID, then change a digit. |
| F10 · namespace and rendered bundle | Fixed | `bundle.sh` allocates one suffix per bare mi/mlb/mlc/mm3 bundle and decouples the frozen input key. Explicit suffixes identify a handoff and still require `--check-output`. `bundle.test.sh:check_rendered_w30` checks a successful render, hashes, manifest overlay prefix, 150 GB, input key and both collectors. |
| F11 · shallow tests | Fixed | `slot-start.test.sh` uses actual findmnt/fstab and df formats. It accepts the active START plus 1,000 journal parts in loopback listings and refuses a stale key on page two. `fake-s3.mjs` forces XML and URL escaping. `bootstrap.test.sh` rejects malformed XML, bad counts and missing or repeated tokens. `slot-docker.test.sh` executes `run-b.sh:preflight` with a real UUID-named dataprep predecessor. |
| F12 · infeasible resource budget | Fixed | Retired the 8 GiB order. On the named 4-vCPU, 16-GiB profile, peak configured sums are 3.75 CPUs and 9 GiB ingest or 7.625 GiB serving. Docker inspection checks CPU, memory and equal memory-plus-swap limits. Role removal requires running and no OOM. `rehearsal-ram.sh` reads the frozen input directory from a direct read-only bind inside the application root. |
| F13 · controls and evidence | Fixed | `diagnoseTerms` now checks 14 documents with repeated and colliding tokens, Greek letters and 256/257 character limits on both sides of native restore. Each engine produced all 11 expected buckets, with zero unexpected buckets or count failures both times. `interactive()` compares hash/count pairs explicitly. `u100-plan.mjs` no longer emits the unused multiple field. Prior launch coverage is corrected above. |

### Cache and timing interpretation

`serving.mjs:settings/readback` disables and verifies ES request and query caches on the restored index. `attempts.mjs:uncached` enforces request_cache=false for individual searches. ES 8.6.1 rejects that parameter on the multi-search URL. The backend emits index-only item headers and ES uses the disabled index default. In pinned surch `7feb241`, `crates/surch-api/src/msearch.rs:264–281` calls `run_search_with_context` directly. The response-cache eligibility check is in `search.rs:2576–2582,2994` on the single-search route. A missing metric is recorded as unknown. Surch restore omits ES-only index settings. No synthetic zero or claim of identical internal caches is warranted.

This tests a continuous warm application sequence. It does not establish cold latency, comparable filesystem caches, lossless scheduler isolation or a performance ranking. Dropping the workstation page cache would affect other workloads. Engine-specific index flags and JVM scratch remain intentional. The measured bulk difference has no established cause. The incomplete reverse run cannot estimate an order effect. A comparative benchmark still needs independent resources, clock and cache controls and counterbalanced runs.

## Reproduce on the workstation

Start in this worktree. Keep the existing private input directories outside Git. The test accepts kiri only. Check shared usage first and leave room for other writers. The preflight thresholds are checks at a point in time. It creates its own 0700 stage and logs the private receipt path. No external ordering step is involved.

```bash
set -euo pipefail
mkdir -p "$PWD/tmp"
export TMPDIR="$PWD/tmp" TMP="$PWD/tmp" TEMP="$PWD/tmp"
main=/home/antoinefa/src/matchID/matchID
export DOCKER_CONTEXT=kiri
export BUNDLE_SRC="$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"
export SAMPLE="$BUNDLE_SRC/../../dataprep-sample"
export BENCH_REFS_DIR="$main/packages/deces-backend/backend/data"
unset DOCKER_HOST PAIR_FIRST PAIR_MODE
cd packages/engine-bench/campaign
bash rehearse-pair.test.sh
```

For a separate untimed diagnosis use `PAIR_MODE=--terms bash rehearse-pair.test.sh`. Use `PAIR_FIRST=surch` to invert the order. Each launch requires a fresh stage. Only the files in the allowlist are sent to the runner. The paired VM workload never needs S3 access. The legacy fleet's separate `--check-output` now needs Perl XML::Parser (Ubuntu package `libxml-parser-perl`, installed in the packages step). Use generated user-data from this revision, preconfigure both daemons and read the generated prefix from the manifest. The external historical `bundle-gen4.sh` assertion expecting a bare mm3 prefix remains incompatible.

## Open gates

- No VM was ordered. Only a separately released infrastructure rehearsal can establish current stock and pricing, device identity and mount persistence across an actual reboot, systemd ordering, daemon paths and capacity on the named host, cloud-init identity, remote SSH return, expiry, deletion and empty provider inventory.
- Both sample engines use the original packaged applications in a private tmpfs root. Docker archive loading and the stock image entrypoints are outside this path. Only the two-file frozen monthly sample was ingested. The full 224-file, 29,357,141-record pass, resource peaks, snapshots and duration at scale remain unproven. `--rehearse-monthly` is denied on kiri and is outside this order.
- A DONE receipt validates collection. It leaves F16 open. Keep the full rental blocked pending a separately pinned engine fix and rerun of the paired and aggregation checks. No remote S3 publication, decision-grade timing, pressure test or E21 recommendation was attempted in this review.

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
