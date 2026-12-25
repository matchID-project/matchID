# Paired benchmark rehearsal · 25 December 2026

**HOLD · The instrumented code awaits the local pair.** [VM-ORDER.md](VM-ORDER.md) also requires a separate owner release. No provider resources were ordered, created or contacted. The earlier PRO2-L was already destroyed. The full rental remains blocked by a reproducible birth-city aggregation mismatch.

## F16 birth-city check · awaiting the next local sample

Run the normal sample at `1cc92e27adff9790a7fb055841594b30fbe78c97`. Use the [workstation command](#reproduce-on-the-workstation) with the default ES-first order and `--u100` speed. One invocation covers both the resource measurements and the F16 check. Budget roughly 9–12 minutes on kiri with warm images, longer on cold pulls. The previous warm run took 520 s before the new instrumentation. The launcher still has a 25-minute timeout. No live run or VM was authorized for this change.

After U/B/M, the terms panel, final counter reads and removal of the backend and Redis, a separate driver process queries the same restored alias before its engine is removed. Neither phase clocks nor counter windows include this work. The first side's hashed maps stay in private driver tmpfs until teardown and contribute to that driver's memory footprint. The full monthly run skips this sample diagnostic. The separate `--terms` mode retains its existing controls and skips U/B/M.

The [comparison](../packages/engine-bench/campaign/f16-projection.mjs) reuses the original source scroll. Both sides must yield 27,005 unique UIDs. It compares the raw field per UID, including order and repeated elements, independently of page order. For the common input, it uses ES source order and the restored keyword field's actual `norm` normalizer via private `_analyze` batches of up to 256 distinct strings. The mapping applies the alphanumeric character filter, ASCII folding and lowercasing. There is no 256-character cutoff on this field. The driver computes the histograms from these normalized source values independently of the two aggregation responses. Nulls and absent values contribute nothing. Each record contributes once per distinct normalized value to the all-values histogram. First and last use the original sequence, including repetitions. Each engine supplies a direct, uncached terms aggregation with a 10,000-bucket limit. A full panel, nonzero reported truncation or error bound, duplicate keys or shard failure invalidates the check.

The launcher prints the numeric receipt after teardown. In the printed private receipt directory, look in `collected/rehearsal/<runId>/f16.json` alongside `resources.json` and `resources.md`. All comparisons run left to right. Missing and extra count one-sided keys. Changed, lower and higher count only shared keys. Mismatches sum missing, extra and changed. No keys, labels, UID values or their digests are exported in this receipt.

| Field | Interpretation |
|---|---|
| `multiple`, `repeated`, `noValue`, `empty` | Records with multiple distinct normalized labels, repeated normalized labels, no non-null value, or an explicit normalized empty string |
| `keys.all`, `keys.last`, `lastVsEs.changed` | Predictions to test are 5,694, 5,104 and 36. These are historical expectations only. |
| `allVsEs`, `lastVsEs`, `allVsSurch`, `lastVsSurch` | Full key-by-key comparisons of each proposed rule against each engine |
| `firstVsEs`, `firstVsSurch`, `lastNonemptyVsSurch` | Controls for reversed selection and omission of empty projections |
| `esVsSurch`, `allVsLast` | Observed and predicted directions of key loss and count changes |
| `supportsLast=1` | Sources agree, some records have multiple labels, every ES count matches all values and every surch count matches last. First-only and all-values both disagree with surch. |
| `refutesLast=1` | Sources agree and ES matches all values. Neither last nor last nonempty reproduces surch. |
| Both flags zero | Inconclusive. Inspect `sourceUidMissing`, `sourceCityChanged`, `allVsEs` and the controls. |

Matching histograms can establish that the rule explains the observed sample discrepancy. They cannot prove which internal code path ran or whether all terms were added to postings. If the extra diagnostic fails, the runner still collects completed resource measurements and exits unsuccessfully. A conclusive refutation is a valid diagnostic outcome.

**Light checks only.** All 15 tests passed in `f16-projection.test.mjs` and `paired-meter.test.mjs`, run serially. In-memory responses covered 28 pages per side with generated inputs, reversed order, the two live jq checks, duplicate and empty values, shared-count changes, ties between rules and invalid panels. The meter tests exercised local packing and collection with synthetic evidence. No engine, Docker command, paired rehearsal or VM ran. Live normalization, actual counts, runtime and measurement overhead remain unverified.

## Instrumentation update · awaiting execution

The meter added at `6b82dce59189175c803c7ab88a6941182801e562` on `feat/bench-rehearsal` applies to both [bootstrap](../packages/engine-bench/campaign/bootstrap.sh) entry points, `--rehearse-pair` and `--rehearse-monthly`. All guest and engine results below this section are historical. The previous timings and caps cannot establish CPU or memory consumption. No Docker commands, engine runs, guest boots, builds or orders during this update. The surch diagnosis has priority on kiri.

### What the pair will collect

The two engines use the same client clocks, workload counts and host reader. The [meter](../packages/engine-bench/campaign/paired-meter.mjs) brackets each operation with an acknowledged start and end over an already running Docker exec. The worker uses monotonic microseconds. The host reads the engine last on entry and first on exit. The difference between counter span and worker wall time is visible as `boundaryMs`. Client clocks exclude the time spent waiting for acknowledgements.

| Phase | Wall time and completed work | Rates |
|---|---|---|
| Indexing | PUT through observation of the terminal log marker, with separate success, retry, subchunk and count checks | Verified documents/s |
| Snapshot | Native snapshot with wait for completion and success check | Documents represented/s |
| Restore | Native restore with wait for completion, checked against the reopened count | Documents restored/s |
| U · unitary | All 466 completed requests, including 213 interactive searches, with 151 cursors closed | Requests/s and searches/s |
| B · bulk | 1,100 validated input rows in 22 batches and queue reconciliation | Rows/s |
| M · mixed | Both streams until the later finish, with positive overlap | Requests/s, searches/s and rows/s over one shared interval |

The B and M receipts also give `jobRowsPerSecond` for the CSV job alone. CPU per unit uses docs, requests or rows. Mixed CPU covers both streams together. The separate `--terms` diagnostic exercises a source scan and control cases instead of U/B/M. Its row is labelled diagnostic. A completed rehearsal can still have comparison differences. These are operational rates with no parity verdict.

[Index timing](../packages/engine-bench/campaign/index-clock.mjs) uses the existing Node runtime inside the producer container. It reads only appended log bytes on a 50 ms timer, including markers split across reads, with no log content exported. The indexing rate uses the first positive observation. `*-clock.json` records the last negative poll start, first positive poll end, maximum observed gap, poll count, bytes read and cost. `completionGapMs` is the observed final interval, which can exceed 50 ms under scheduler delay. `upperDocsPerSecond` uses its earlier endpoint when available. The interval bounds marker detection only. It cannot bound application log buffering or prove the time of the last engine write.

### Counters and cost

[Linux counters](../packages/engine-bench/campaign/linux-counters.mjs) read cgroup v2 per role at both boundaries and every 2 s. A 100 ms timer additionally samples engine `memory.current`. Maxima include endpoints and can miss shorter spikes. A separate `memory.peak` is cumulative across the container lifetime. Neither is the configured limit. Retain end and start charges, anonymous and file memory, process RSS, CPU usage and throttled time, periods, faults, pressure, I/O when exposed, host CPU ticks including steal, available memory and swap. RSS sums process resident pages and may count shared pages more than once. When PID namespaces hide these processes the reader requests only PID and RSS from Docker and keeps only the RSS sum. CPU seconds are the `usage_usec` delta divided by a million. Mean occupied cores divide CPU seconds by counter elapsed seconds. Interval p50, p95 and maximum use nearest rank. Identity changes, resets, missing required readings, cgroup swap, OOM and full-sample gaps over ten seconds invalidate the evidence.

The driver includes the proxy and sink work in this paired topology. Dataprep includes the index clock. Backend and Redis have separate serving counters. Full reads use 3 roles during ingest and storage, 4 during serving. The fast timer adds up to ten engine file reads/s. The producer checks the log about twenty times/s. The two boundary exchanges per phase add elapsed time outside the worker clock. The tables expose sampler CPU and read duration, clock polling CPU and the boundary difference. Host sampler CPU excludes external Docker CLI and daemon CPU. No observer slowdown percentage can be inferred from those costs.

Keep the raw `*-{ingest,indexed,serve}-samples.json`, clocks, index and search receipts together with `resources.json` and `resources.md` in the collected run. The JSON has separate phase and role summaries. Markdown has one engine row per phase plus overhead. Collection checks byte equality. From the pinned checkout, `node packages/engine-bench/campaign/paired-meter.mjs "$COLLECTED_RUN" verify --u100` recomputes and checks both files offline. Use the recorded speed flag for a diagnostic run.

### Campaign comparison

The [G0 validator](../packages/engine-bench/campaign/physical.mjs) and [decision](../packages/engine-bench/campaign/decision.mjs) use the same reduction and tables. A serving manifest supplies U in `samples` and restore, B and M in `windows`. A builder supplies build or scale in `samples` and snapshot in `windows` for the publishing S-A build or a new ES reference. Windows must be ordered on the same engine. The release still requires its own isolation, cache, host, quota and sampling checks. Missing required windows leave the gate OPEN. The phase wall in `block.json` covers both streams in M. Release decisions check the producer and serving clocks against counter spans within one second, use completed work after exclusions, and publish `decision.json` and `decision.md`. A failed serving leg earns no rate. The original E21 comparison retains its prescribed five-second polling clock. Archived ES data cannot supply new build or snapshot measurements.

Production depends on the separately pinned release adapters for raw observations. No live adapter or production fleet was exercised. An older adapter providing only one trace per pass cannot establish phase coverage. The older replay command also separates 500 ms sampled cgroup maxima, lifetime peak and real RSS, and reports workload cores, throttling and rates when available. Its historical memory fields do not prove RSS.

### Light checks on this revision

All **176 tests passed** with `node --test --test-concurrency=1` on Node 22.22.1 in `packages/engine-bench/campaign`. The files were `paired-meter.test.mjs`, `physical.test.mjs`, `evidence.test.mjs`, `decision.test.mjs`, `load-window.test.mjs`, `replay-block.test.mjs` and `replay.test.mjs`. All five order blocks and the embedded host check passed Bash syntax validation. A static walk from the meter, producer clock, driver and two observer entry points found all 26 reachable modules in the staging list. No data or Docker archives were staged.

Real local operations used small Node processes, kernel counters for the test process, and a local pack and collect round trip. Ten reads of my own cgroup took 0.501 ms wall and 454 µs process CPU for the fast memory reader and 2.489 ms wall and 2,480 µs process CPU for the counter reader. The latter had no delegated I/O controller. These short observations exclude RSS enumeration, the other groups, Docker, the client exchanges and the timer itself. They are a sanity check only. Production overhead awaits a paired run.

Synthetic inputs supplied the cgroup layouts, hidden PID response, phase workloads, terminal log, sample and monthly receipts, archive contents and G0 manifests. Tests exercised actual child-process signalling, split log markers, timeout handling, unequal sample intervals, counter and quota changes, mixed denominators, missing windows and publication. No simulated engine numbers are presented as measurements.

After the conductor releases the host, rerun the pinned sample through `rehearse-pair.test.sh` on kiri. Check both engines' raw traces, completion uncertainty and overhead, then repeat the changed Ubuntu setup and launch before reconsidering the order. Host cgroup visibility, the Docker exec protocol in the pinned containers, on-engine observer cost, and fresh VM preparation with the added package remain unproven. A rented machine is still required for the provider-specific checks below.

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

- No provider VM was ordered. Only a released infrastructure rehearsal can establish stock, price, provider identity and cloud-init behavior, the actual image and visible memory, SBS identity, encryption, performance and persistence across a provider reboot, network throughput, deadline enforcement, deletion and empty inventory by ID.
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
