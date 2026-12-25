# Paired benchmark rehearsal · 25 December 2026

**Hold the full rental.** The complete sequence ran locally on a frozen monthly sample. Search correctness still has a reproducible discrepancy. No VM, remote write, image build, prune or push was performed here. The reported PRO2-L had already been destroyed.

The full-cadence code under test is `f89c2e48` on `feat/bench-rehearsal`, based on `ad882b25`. The first runs led to that revision. The final volume run used its driver and launcher. All times below are diagnostic. No performance gate or replacement verdict is claimed.

## What ran for real

- Read-only, signed S3 requests refused the old `campaign-v1-mm3/results/m-build-w30/` destination with status 3. Both the results and snapshot lists for a fresh suffix returned clean. Streaming 224 objects under `campaign-v1-m/dataprep-input/` through SHA-256 verified **1,222,304,503 bytes**. The ordered manifest `monthly-input.sha256` has SHA-256 `db2a7dd3bf2d5afa191fc644bc1a61a47cfe35ad9b0203f4a0d935ed7dfe46f0`. Both sample digests occur in that inventory. Only the checksums and public object basenames are committed.
- On kiri, both engines ingested the frozen 1970 source and 9 December opposition file with the real `deces_dataprep` recipe. This is a complete source file from the monthly feed, with 27,006 input lines and 27,005 indexed records. Settings were upload chunk 75,000, 30 Elasticsearch writer threads, 500 documents per subchunk, 32 recipe threads and queue 34. Both logs showed success and 55 inserted subchunks. The volume run polled at five seconds. Engine counts were checked after refresh, after a pause, on the restored index, and through the alias.
- Elasticsearch 8.6.1 and surch revision `7feb241d9b359a7cbfb92b4c52743d6a0a42c301` ran sequentially, pinned by registry digest. Each made a native filesystem snapshot, restored it under a new index name and served through the `deces` alias. The proxy checked returned hit indices, HTTP and item status, shard success and response completion. Each engine had two CPUs and 4 GiB, with 1 GiB ES heap. The ES settings readback ran after restore.
- The pinned dataprep, backend and Redis Docker archives were verified before use. To stay above the host free-space floor, their filesystem layers were unpacked into private executable tmpfs inside Docker and their applications started in those roots. This exercised the stock monthly application, including its existing runtime. It did not exercise `docker load` or those images' default container entrypoints. No host runtime socket was mounted. The driver, proxy, queue observation and SMTP sink shared a container on a private Docker network. There were no published ports. Driver and engines shared the workstation.
- Workload shapes, schedule and strata were synthetic. A deterministic 1,104-record pool came from the indexed ES sample, was sealed in driver RAM, and supplied both engines. The reference is a paired observation. It cannot independently certify public-record truth or prove the two indexes identical. No query values, row IDs, live tokens or server bodies were retained in the evidence.
- Each U or M issued 466 scheduled API calls in 100 s. The 213 searches comprised 165 POST and 48 GET, with 151 real cursor opens, 10 continuations and 151 closures. There were also 21 ID requests, 11 aggregations and 221 version calls. Each B or M submitted one authenticated 1,100-row CSV, observed the real Redis parent and chunk streams, verified 22 sequential batches of 50 and downloaded the result. On the final two runs all scored candidate lists matched across engines, including candidate order within each row. Each job matched 944 rows. M submitted both streams together without pacing the job. Overlap counts below include only searches and continuations that intersected an actual `_msearch` on the wire.
- The real `pack.sh --no-push` and `collect.sh --source local:…` path verified a dated, host-bound DONE marker, SHA-256, extracted receipts and a destruction order. Every collected JSON file was compared byte for byte. The launcher destroyed only its own labeled containers, volumes and network and checked for leftovers. DONE describes evidence delivery. Search differences are recorded separately.

## Results

| Pass and storage | Engine | Search p95 U | Bulk B | Search p95 M | Bulk M | Searches overlapping bulk |
|---|---|---:|---:|---:|---:|---:|
| 7 · tmpfs | Elasticsearch | 19 | 2,635 | 17 | 2,611 | 8 |
| 7 · tmpfs | surch | 13 | 26,300 | 179 | 26,262 | 67 |
| 8 · Docker volumes | Elasticsearch | 32 | 2,129 | 13 | 2,097 | 6 |
| 8 · Docker volumes | surch | 11 | 23,250 | 178 | 23,720 | 62 |

The timing columns use milliseconds. The p95s use the 213 searches. A positive overlap establishes co-start contention only. Elasticsearch completed its job inside the first 25 seconds, so there is no evidence of sustained contention across all quarters. Resource caps, sample size, shared host and warm state preclude extrapolation to production. The surch bulk duration and mixed search tail merit investigation even at this scale.

**Parity finding**

Both U and M differed on one F16 response in the final pass. The six-field follow-up agreed exactly on birth department, sex, death age, surname and first name. Birth city returned 250 keys per side. There were 230 common keys with matching counts, 20 missing and 20 extra. Both returned internally ordered lists. The differences were not explained entirely by ties at the cutoff. The comparison remains flagged.

**Direct reproduction**

Run the same command below with a new `OUT` and `--terms` in place of `--u100` for an untimed check. The follow-up builds in passes 9 and 10 verified that the direct engine aggregation and the API returned identical ordered keys and counts on each side. Trimming, punctuation replacement, whitespace collapse and folding left the 20 differences intact. Nine synthetic normalization controls passed on both engines. At a limit of 10,000, the observed top 250 remained stable on each side. ES returned **5,694** keys and surch **5,104**. Against ES, surch was missing **590**, had no extras and had **36** differing counts among shared keys. All 20 missing top-250 keys were still missing or counted differently in the larger result. Pass 11, using `3d82a90e`, reproduced the expanded result and paged through both complete restored samples. The same 27,005 distinct UIDs were present with zero changes in their raw birth-city values. Only these two source fields were compared. The observed fault lies between field indexing and terms aggregation on the restored engine. These checks do not distinguish a subfield indexing, restore, or aggregation implementation fault.

Keep the original failure visible. Retest a separately pinned surch fix against these same controls and the paired pass before considering a full rental. No response normalization, forced acceptance of ties or change to the pinned engine is part of the benchmark fix.

The first complete RAM pass (5) used a less precise overlap classifier and compared bulk IDs without scores. Its timing is excluded above. Pass 6 deliberately failed the tightened 213-search invariant when nested ID queries were still counted. Pass 7 corrected the wrapper match and included the 10 scroll continuations. Pass 8 changed storage to named volumes, bound the plan to the manifest file digest, used monotonic producer timing and added the six-field terms check. The schedule seed stayed at 7. The value-free receipts and archive digests are in [REHEARSAL-EVIDENCE.json](REHEARSAL-EVIDENCE.json). The local originals remain under `tmp/pass-*/collected/rehearsal/`.

## Diagnosis and fixes

| Failure | Finding and change |
|---|---|
| Output already occupied | The morning bootstrap saw a prior `PARTIAL.json`. Another invocation saw another boot's `START.json`. Bare mm3 now gets a UTC suffix and UUID once per bundle. The frozen input prefix stays independent. Verify the generated prefix from `.runM.s3Prefix` and use it for the entire operation. With the credential file and scratch directory supplied, run `bash user-data-m-build-w30.sh --check-output` before ordering. A reused result, a builder snapshot, an invalid list or a failed page blocks admission. A serving slot may read a sealed upstream snapshot. Only this boot's exact START and numbered journal keys are allowed. Pre-admission stop cannot publish a misleading PARTIAL. |
| Disk full or mount lost | Require a persistent UUID fstab entry. Only the recorded target may be remounted, only at boot and only over an empty directory. A separate writable filesystem, UUID, device number, free bytes and Docker root are checked before large operations. The process keeps the mount busy. An ordinary 150 GB build slot requires at least 120 GB available. Never guess a disk, create a filesystem or mask old root data in bootstrap. Configure Docker and containerd on Block before launch. |
| Two bootstraps | A nonblocking host lock under `/run` precedes mount lookup. A single-use directory on Block survives lock release and reboot. Old inputs or output also refuse a claim. One launch authority only. A new attempt needs a new volume and prefix. |
| Leftover container | Real Docker start, stop, inspection and removal by ID tested the preflight. A running benchmark blocks the builder. A stopped one is ignored and preserved. Builders use fresh UUID names for containers, network, volumes and sampler selection. Dataprep no longer removes a guessed predecessor or dumps backend logs on failure. |
| Local execution failures | The early alias check caught a missing `deces` alias. An ES 400 showed F18 nonzero page offsets cannot open a scroll. The scheduler now reserves valid openers while retaining the counts. The compressed 12 s diagnostic triggered a surch 429 in M. The standard queue caps are now explicit and the 100 s legs completed. The accelerated profile is excluded. |
| Regression caught during rehearsal | An empty listing triggered an inherited ERR handler in a subprocess. A zero-key page now parses successfully without a spurious shutdown. The delayed-start replay was rerun after the fix. |

## Simulated and isolated checks

- The old w30 user-data exports were combined with the revised bootstrap. The delayed-credential scenario passed four checks through S3 admission and entry into toolchain setup. It used real shell, localhost HTTP and a loopback S3 fixture, with simulated credentials, package manager, power commands, systemd, storage and Docker. This was a startup test only.
- Six slot tests covered real lock exclusion, persistent claims, simulated absent, hidden, swapped, stale, read-only, undersized and wrong-root storage, stale keys, empty pages and the pre-admission stop helper. A separate test used actual kiri containers for the leftover case. The sample and monthly stage streams were unpacked in a networkless Docker container. Reference file hashes and driver imports passed. The monthly package contains a checksum list and requires separately staged source objects.
- The ten focused Node suites passed **386/386**. These cover `u100-plan`, `link-client`, `attempts`, `rehearsal`, `decision`, `boot-check`, `native-restore`, `monthly`, `clock-probe` and `load-window`. Isolated shell suites reported 86 bootstrap, 148 bundle, 58 Run J, 23 pack and 73 collect checks. The networkless suites skipped a local image identity check, two checks of the old e6d4355b candidate and live s5cmd upload. The live runner pulled or revalidated its own pinned images independently.

## Reproduce and make the decision

From this worktree on the original host, choose a new output directory. The launcher refuses an existing one.

```bash
set -eu
main=/home/antoinefa/src/matchID/matchID
export DOCKER_CONTEXT=kiri REHEARSAL_STORAGE=volume
export BUNDLE_SRC="$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"
export SAMPLE="$BUNDLE_SRC/../../dataprep-sample"
export BENCH_REFS_DIR="$main/packages/deces-backend/backend/data"
export OUT="$PWD/tmp/paired-$(cat /proc/sys/kernel/random/uuid)"
bash packages/engine-bench/campaign/live-rehearsal.sh --u100
```

[VM-ORDER.md](VM-ORDER.md) specifies a single low-cost rehearsal for the conductor and k8s session. Verify real persistent mount identity across reboot, systemd ordering, Docker and containerd placement, one launch, off-machine receipt verification and provider deletion. No VM was requested through a provider here.

**Remaining gaps** include the full 29,357,141-record ingest, full snapshots, remote upload and recovery, independent expiry, deletion proof, official clock and E21 decision, pressure and tie controls, separate capped serving and driver machines, repeated curves and campaign verdict. The VM-only `--rehearse-monthly` mode uses a dedicated machine with at least 14 CPUs and 126,000,000 KiB RAM, a large fresh mounted data volume (allow 240 GB), the 224 verified files under `stage/input`, and `stage-rehearsal.sh monthly`. It is a functional paired run with both engines in sequence. It has not run and does not implement the multi-wave campaign described in REFRAME-DESIGN. Do not order a full pass on the strength of the sample or treat that mode as authorization to time a replacement ES run.

For a separately authorized full-size rehearsal, use the same VM preparation as the sample with the larger sizing, stage the monthly stream and copy the contents of `campaign-v1-m/dataprep-input/` into a fresh flat `/srv/bench/stage/input` via an authenticated private transfer. The paired launcher has no S3 credentials. It checks file count, file types, bytes and all checksums against the source-controlled manifest. Run `bash /srv/bench/stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-monthly` once under a separately approved full-size deadline. The small rehearsal order and its 25-minute timeout do not cover that operation.

The old out-of-tree `bundle-gen4.sh` assertion requires the literal bare mm3 prefix. It was left untouched. Operators using that wrapper must read the generated prefix from the manifest and regenerate user-data from this branch. Never relaunch the archived user-data.
