# Benchmark reframe build

## Build review 1 disposition

**Ordering stays disabled. E21 remains OPEN.** This review covers the four Helium reports. The checkout already contained follow-up work through `96f5d231`. The 22 review commits start there and preserve that work. The original build ledger below records the earlier `9dbc02a0` build. The design is unchanged.

| Severity | Reviewed | Fixed | Rejected | Deferred |
|---|---:|---:|---:|---:|
| HIGH | 50 | 50 | 0 | 0 |
| MEDIUM | 58 | 58 | 0 | 0 |
| LOW | 15 | 13 | 0 | 2 |

### Verification

From `packages/engine-bench/campaign`, the full command was `node --test --test-concurrency=5 *.test.mjs ../*.test.mjs` across 47 files. **885 tests, 884 passed, 0 failed, 1 skipped**. The skipped check requires a local Docker archive. Seven legacy load-driver checks initially failed with the newer sibling checkout. The rerun used the specified `SURCH_LOAD_DRIVER` from local Git object `d209516:scripts/bench/deces-backend-load.ts` and the installed TypeScript compiler. After extending the rehearsal to recompute U, B, M and panel together, all 148 tests across the four importing suites passed again. These are included in the full count.

Bash ran each `*.test.sh` under the same offline isolation, with separate runs for bootstrap and bundle to hide host controls. **882 checks passed across 13 successful scripts**. The sampler requires a Docker daemon and stopped at its prerequisite with exit 2. Optional image checks and the real s5cmd upload were skipped. No runtime socket or external networking was available. Local HTTP doubles and a temporary test certificate exercised transport.

| Bash script | Passed checks | Exit |
|---|---:|---:|
| `bootstrap.test.sh` | 86 | 0 |
| `bundle.test.sh` | 148 | 0 |
| `collect.test.sh` | 73 | 0 |
| `deliver-s3env.test.sh` | 10 | 0 |
| `pack.test.sh` | 23 | 0 |
| `run-a.test.sh` | 125 | 0 |
| `run-b.test.sh` | 136 | 0 |
| `run-c.test.sh` | 102 | 0 |
| `run-d.test.sh` | 66 | 0 |
| `run-e.test.sh` | 33 | 0 |
| `run-g.test.sh` | 11 | 0 |
| `run-i.test.sh` | 11 | 0 |
| `run-j.test.sh` | 58 | 0 |
| `sampler.test.sh` | 0 | 2 |

### Scope of the evidence

- N2 runs through the proxy, restore, physical checks, load windows and `replay-run.mjs --block`. The child tests verify the pinned engine and concrete index, reject missing scrapes and deliberate hits, and observe 144 direct panel requests per engine with exactly one `request_cache=false`. Backend multi-search keeps its index-only item headers. Direct multi-search requires false on each item. Phase 0 requires a positive cache control.
- `bootstrap.rehearsal.sh --fixtures` stages per-role files through a local object-store double. The child runs the rendered user data with empty PATH and exercises `bootstrap.sh --boot`, including the driver seed. `dataprep-surch.rehearsal.sh --fixtures` exercises the proxy, generated fixtures, both schedules and offline decision logic. The fixtures cannot authorize a launch.
- Live commands require a verified receipt, a release digest and the role-specific adapter bytes pinned under `release.adapters`. Provider, credential, Redis and engine operations still require those external implementations and real inputs. The mirror service verifies locally staged increments. Autonomous remote delivery and recovery after operator loss remain unmeasured.
- The `--native-pair` path requires a verified ES restore and same-generation reopen. Only the simulated 120 s success and 121 s refusal were tested. No real 20 GB guest, full-size engine pair, cold restore, pressure measurement, provider cleanup or E21 archive audit was performed. No campaign or speed claim follows from these results.
- `verdict.mjs --results DIR` and `replay-report.mjs --results DIR` read `evidence.json` plus U, M and panel NDJSON for e and s. They recompute the decision and emit `decision.json` and `decision.md`. The evidence manifest supplies the other phase facts.

### Failing-before evidence by lot

The rows summarize the observed failures from the targeted test runs before each lot fix. Several findings share a regression test. In those tests the first failing assertion stopped the case. Each suite is named relative to the campaign directory. The full rerun above includes the repaired cases.

| Lot | Regression suite | What failed before the change and what the test checks |
|---:|---|---|
| 1 | `reframe.test.mjs` | A changed route or window reached the generic profile comparison first. The test now checks the specific input, phase duration and overlap guards before the frozen profile check. |
| 2 | `es-audit.test.mjs` | The bounds test accepted an unproved cost or invalid negative. Short count spans, swapped artifact hashes, a closed-failure replacement and malformed trace input exposed independent errors. The audit recomputes the monthly root and binds a single replacement claim to the prior failure. |
| 3 | `contracts.test.mjs` | Invalid modes and cursor formats survived. Builder, structural cursor, fixture diversity and composite bucket tests now exercise the mapped requests and an independent grouped result. |
| 4 | `u100-plan.test.mjs` | Selections collapsed to a single record per stratum. The sealed-pool test now checks multiple identities, field variations, route populations, cursor timing and rejection after plan drift. |
| 5 | `comparison.test.mjs` | Two identically broken composite ledgers passed. Non-numeric cardinalities, unstable repeats, invalid total relations and forbidden fields in tie queries now fail or leave the comparison open. |
| 6 | `evidence.test.mjs` | Invalid token domains, unserializable values, early signal shapes and repeated publication passed or lacked a handler. The tests exercise key disposal, nested data rejection and exclusive publication. |
| 7 | `serving.test.mjs` | The stack accepted invalid controls, the overlay missed isolation and recovery settings, and the mail sink logged the sender. Tests inspect stack acceptance, compose settings and log output. Lot 16 supplies the shell readback paths. |
| 8 | `attempts.test.mjs` | Labeled and malformed counters became false zeros. Tests exercise ambiguous paths, cache opt-in and cross-index requests, worker cancellation and fault projection, plus queue completeness. The later mTLS exercise found the fixed certificate directory and unobserved search admission. |
| 9 | `link-client.test.mjs` | An empty bearer token reached transport and an incorrect batch index passed. Tests also check the signed user scope, expiry, active polling and multipart payload. |
| 10 | `phase-0.test.mjs` | The forced fault and dirty restart passed the wrong gate. Tests distinguish observed requests from response comparisons and inject singleton, cursor, cache-control and latency failures. The rehearsal also caught a false positive on an unmapped department error. |
| 11 | `phase-gate.test.mjs` | A deferred receipt satisfied a full request. Singleton or nonfinite regression evidence and missing work passed. Shell basename invocation failed with an empty PATH. Recomputed receipt digests exercise internal guards. |
| 12 | `release-tree.test.mjs` | Role merging, draft rejection, extra staged files and the bundle command failed tests. The builder checks image identity, writes per-slot manifests and user data, then verifies staged bytes. |
| 13 | `boot-check.test.mjs` | A root-only driver failed while invalid clocks or builder seeds slipped through. The real startup key, sentinel ordering, paginated destinations and elapsed deadline now have regression tests. |
| 14 | `monthly.test.mjs` | Invalid diagnostics, watchdog selection and pre-trigger timeout or settings checks failed. The measured route checks the selected cap and the polling and settling evidence. |
| 15 | `physical.test.mjs` | Self-consistent restricted builder quotas and unnamed or missing cache legs passed. Tests bind quotas to the profile, demand device and inventory evidence and require per-engine cache proof. |
| 16 | `native-restore.test.mjs` | Both engines accepted bad first-query or baseline evidence. A mutable generation and nested settings also broke tests. Shell dispatch, pinned images, first query, controls, count stability and ES reopen are exercised. |
| 17 | `load-window.test.mjs` | Issue-time expiry, request rejection, drain mismatches, missing observers and invalid panels did not stop work correctly. Tests check materialized rows, clock origins, cache pairs, proof limits and overlap. Lot 22 also runs the replay CLI in child processes. |
| 18 | `handoff.test.mjs` | The archive accepted leaked identity fields or incomplete DONE and mishandled permutations, surviving partial evidence and stale destinations. Tests exercise the pack and collect flags and tamper with members and checksums. |
| 19 | `reaper.test.mjs` | Invalid scopes reached installation. Release order, simultaneous expiry and same-run anomalies failed the cleanup tests. The suite checks late registration, independent inventory and ordering. |
| 20 | `wave.test.mjs` | A late create escaped cancellation or final inventory. The wave tests exercise delayed provisioning, invalid scope and snapshot proof, scheduling and teardown. |
| 21 | `decision.test.mjs` | Recomputed reports failed for scoped exclusions, hard faults, metadata drain, mixed scaling hardware and directory input. A further test failed on absent sparse-route rows. GET, ID and aggregation remain visible with N/A below the sample threshold. |
| 22 | `rehearsal.test.mjs` and `replay-block.test.mjs` | An incomplete verdict omitted B, M and panel. Slot-only dispatch returned 2, nativePair was absent and staged boot produced no guest READY evidence. Replay accepted wrong index and engine pins. The child tests now require empty-PATH success, the 120 s reopen boundary, a verified driver seed, refusal on missing scrapes and injected hits, and mTLS admission. DONE, interrupted copies and tamper are exercised separately. |

### Finding ledger

Lot 22 contains this report. Its entry uses a Git commit search by subject so it resolves without embedding its own hash. Run `git rev-parse ":/^bench.reframe.: lot 22 fix review F22-1"` to print the object ID. The two deferred LOW items are also named in their lot subjects for traceability.

| Finding | Severity | Lot | Disposition |
|---|---|---:|---|
| F-01 | MEDIUM | 1 | FIXED (`36230df8`) |
| F-02 | MEDIUM | 1 | FIXED (`36230df8`) |
| F-03 | LOW | 1 | DEFERRED-LOW — Moving release-specific input identity and remaining operational constants into the frozen profile requires a trusted root and coordinated pin updates. |
| F-04 | MEDIUM | 1 | FIXED (`36230df8`) |
| F-05 | HIGH | 2 | FIXED (`5d8d07fb`) |
| F-06 | MEDIUM | 2 | FIXED (`5d8d07fb`) |
| F-07 | HIGH | 2 | FIXED (`5d8d07fb`) |
| F-08 | HIGH | 2 | FIXED (`5d8d07fb`) |
| F-09 | HIGH | 2 | FIXED (`5d8d07fb`) |
| F-10 | MEDIUM | 2 | FIXED (`5d8d07fb`) |
| F-11 | MEDIUM | 2 | FIXED (`5d8d07fb`) |
| F-12 | MEDIUM | 3 | FIXED (`2a60adec`) |
| F-13 | MEDIUM | 3 | FIXED (`2a60adec`) |
| F-14 | MEDIUM | 3 | FIXED (`2a60adec`) |
| F-15 | MEDIUM | 3 | FIXED (`2a60adec`) |
| F-16 | MEDIUM | 4 | FIXED (`967450dd`) |
| F-17 | MEDIUM | 4 | FIXED (`967450dd`) |
| F-18 | LOW | 4 | FIXED (`967450dd`) |
| F-19 | HIGH | 5 | FIXED (`f4b08531`) |
| F-20 | HIGH | 5 | FIXED (`f4b08531`) |
| F-21 | HIGH | 5 | FIXED (`f4b08531`) |
| F-22 | MEDIUM | 5 | FIXED (`f4b08531`) |
| F-23 | MEDIUM | 5 | FIXED (`f4b08531`) |
| F-24 | HIGH | 6 | FIXED (`021b88ba`) |
| F-25 | MEDIUM | 6 | FIXED (`021b88ba`) |
| F-26 | LOW | 6 | FIXED (`021b88ba`) |
| F-27 | MEDIUM | 6 | FIXED (`021b88ba`) |
| F01 | HIGH | 7 | FIXED (`5b8c61da`) |
| F02 | HIGH | 7 | FIXED (`5b8c61da`) |
| F03 | HIGH | 7 | FIXED (`5b8c61da`, `832adc25`) |
| F04 | HIGH | 7 | FIXED (`5b8c61da`) |
| F05 | MEDIUM | 7 | FIXED (`5b8c61da`) |
| F06 | MEDIUM | 7 | FIXED (`5b8c61da`, `832adc25`) |
| F07 | MEDIUM | 7 | FIXED (`5b8c61da`) |
| F08 | LOW | 7 | FIXED (`5b8c61da`) |
| F09 | HIGH | 8 | FIXED (`6a7bfc29`) |
| F10 | HIGH | 8 | FIXED (`6a7bfc29`) |
| F11 | MEDIUM | 8 | FIXED (`6a7bfc29`) |
| F12 | MEDIUM | 8 | FIXED (`6a7bfc29`) |
| F13 | HIGH | 8 | FIXED (`6a7bfc29`) |
| F14 | HIGH | 8 | FIXED (`6a7bfc29`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F15 | HIGH | 8 | FIXED (`6a7bfc29`) |
| F16 | MEDIUM | 8 | FIXED (`6a7bfc29`) |
| F17 | MEDIUM | 8 | FIXED (`6a7bfc29`) |
| F18 | HIGH | 8 | FIXED (`6a7bfc29`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F19 | LOW | 8 | FIXED (`6a7bfc29`) |
| F20 | MEDIUM | 9 | FIXED (`b54438c4`) |
| F21 | MEDIUM | 9 | FIXED (`b54438c4`) |
| F22 | HIGH | 9 | FIXED (`b54438c4`) |
| F23 | HIGH | 10 | FIXED (`dfde2f39`) |
| F24 | HIGH | 10 | FIXED (`dfde2f39`) |
| F25 | HIGH | 10 | FIXED (`dfde2f39`) |
| F26 | HIGH | 10 | FIXED (`dfde2f39`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F27 | MEDIUM | 10 | FIXED (`dfde2f39`) |
| F28 | LOW | 10 | FIXED (`dfde2f39`) |
| F29 | HIGH | 10 | FIXED (`dfde2f39`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F30 | HIGH | 11 | FIXED (`4e631f2b`) |
| F31 | HIGH | 11 | FIXED (`4e631f2b`) |
| F32 | MEDIUM | 11 | FIXED (`4e631f2b`) |
| F33 | MEDIUM | 11 | FIXED (`4e631f2b`) |
| F34 | HIGH | 11 | FIXED (`4e631f2b`) |
| F35 | LOW | 11 | DEFERRED-LOW — Canonical JSON would invalidate existing release, receipt and audit hashes. Retain the current serialization until pins can be migrated together. |
| F-12-01 | HIGH | 12 | FIXED (`a9423741`) |
| F-12-02 | HIGH | 12 | FIXED (`a9423741`) |
| F-12-03 | MEDIUM | 12 | FIXED (`a9423741`) |
| F-12-04 | MEDIUM | 12 | FIXED (`a9423741`) |
| F-12-05 | MEDIUM | 12 | FIXED (`a9423741`) |
| F-12-06 | MEDIUM | 12 | FIXED (`a9423741`) |
| F-12-07 | LOW | 12 | FIXED (`a9423741`) |
| F-13-01 | HIGH | 13 | FIXED (`ed684a26`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F-13-02 | HIGH | 13 | FIXED (`ed684a26`) |
| F-13-03 | MEDIUM | 13 | FIXED (`ed684a26`) |
| F-13-04 | MEDIUM | 13 | FIXED (`ed684a26`) |
| F-13-05 | MEDIUM | 13 | FIXED (`ed684a26`) |
| F-13-06 | MEDIUM | 13 | FIXED (`ed684a26`) |
| F-14-01 | MEDIUM | 14 | FIXED (`404a8bc4`) |
| F-14-02 | MEDIUM | 14 | FIXED (`404a8bc4`) |
| F-14-03 | LOW | 14 | FIXED (`404a8bc4`) |
| F-14-04 | LOW | 14 | FIXED (`404a8bc4`) |
| F-14-05 | LOW | 14 | FIXED (`404a8bc4`) |
| F-15-01 | HIGH | 15 | FIXED (`5bc12aed`) |
| F-15-02 | HIGH | 15 | FIXED (`5bc12aed`) |
| F-15-03 | MEDIUM | 15 | FIXED (`5bc12aed`) |
| F-15-04 | MEDIUM | 15 | FIXED (`5bc12aed`) |
| F-15-05 | MEDIUM | 15 | FIXED (`5bc12aed`) |
| F-16-01 | HIGH | 16 | FIXED (`832adc25`) |
| F-16-02 | HIGH | 16 | FIXED (`832adc25`) |
| F-16-03 | MEDIUM | 16 | FIXED (`832adc25`) |
| F-16-04 | MEDIUM | 16 | FIXED (`832adc25`) |
| F-16-05 | MEDIUM | 16 | FIXED (`832adc25`) |
| F-16-06 | LOW | 16 | FIXED (`832adc25`) |
| F17-1 | HIGH | 17 | FIXED (`fde6a77a`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F17-2 | HIGH | 17 | FIXED (`fde6a77a`, `:/^bench.reframe.: lot 22 fix review F22-1`) |
| F17-3 | HIGH | 17 | FIXED (`fde6a77a`) |
| F17-4 | HIGH | 17 | FIXED (`fde6a77a`) |
| F17-5 | HIGH | 17 | FIXED (`fde6a77a`) |
| F17-6 | MEDIUM | 17 | FIXED (`fde6a77a`) |
| F17-7 | MEDIUM | 17 | FIXED (`fde6a77a`) |
| F17-8 | LOW | 17 | FIXED (`fde6a77a`) |
| F18-1 | HIGH | 18 | FIXED (`98fdc402`) |
| F18-2 | HIGH | 18 | FIXED (`98fdc402`) |
| F18-3 | HIGH | 18 | FIXED (`98fdc402`) |
| F18-4 | HIGH | 18 | FIXED (`98fdc402`) |
| F18-5 | MEDIUM | 18 | FIXED (`98fdc402`) |
| F18-6 | MEDIUM | 18 | FIXED (`98fdc402`) |
| F19-1 | HIGH | 19 | FIXED (`b81c91af`) |
| F19-2 | MEDIUM | 19 | FIXED (`b81c91af`) |
| F19-3 | MEDIUM | 19 | FIXED (`b81c91af`) |
| F19-4 | MEDIUM | 19 | FIXED (`b81c91af`) |
| F19-5 | LOW | 19 | FIXED (`b81c91af`) |
| F20-1 | HIGH | 20 | FIXED (`b7cdcb8f`) |
| F20-2 | MEDIUM | 20 | FIXED (`b7cdcb8f`) |
| F20-3 | MEDIUM | 20 | FIXED (`b7cdcb8f`) |
| F20-4 | MEDIUM | 20 | FIXED (`b7cdcb8f`) |
| F21-1 | HIGH | 21 | FIXED (`b7e2bc43`) |
| F21-2 | HIGH | 21 | FIXED (`b7e2bc43`) |
| F21-3 | MEDIUM | 21 | FIXED (`b7e2bc43`) |
| F21-4 | MEDIUM | 21 | FIXED (`b7e2bc43`) |
| F21-5 | MEDIUM | 21 | FIXED (`b7e2bc43`) |
| F21-6 | LOW | 21 | FIXED (`b7e2bc43`) |
| F22-1 | HIGH | 22 | FIXED (`:/^bench.reframe.: lot 22 fix review F22-1`) |
| F22-2 | HIGH | 22 | FIXED (`:/^bench.reframe.: lot 22 fix review F22-1`) |
| F22-3 | MEDIUM | 22 | FIXED (`:/^bench.reframe.: lot 22 fix review F22-1`) |

---

## Helium final disposition

**Ordering stays disabled. E21 remains OPEN.** The final Helium reports a to d reread every lot since `96f5d231`. The fixes are 22 commits on top of `1e4cc01b`, one per lot, followed by this report. No earlier commit changed and the design is unchanged. The ledger above keeps the state of review 1.

| Severity | Findings | Fixed | Partial | No change |
|---|---:|---:|---:|---:|
| HIGH | 12 | 12 | 0 | 0 |
| MEDIUM | 38 | 37 | 1 | 0 |
| LOW | 24 | 22 | 2 | 0 |
| INFO | 1 | 0 | 0 | 1 |

The partial rows are D-17, GB-13 and GB-21. The table gives the evidence for the rejected parts. The deferred part of GB-13 is the only DEFERRED-LOW item. No commit was removed, as the reports asked for none. The removed code is the two inline closed-failure checks and the dead walk check.

### Final finding ledger

| Finding | Severity | Lot | Disposition | What holds now |
|---|---|---:|---|---|
| A-01 | HIGH | 6 | FIXED `6dd06207` | Every non-marker artifact goes through a schema built from allowed fields. A key, hash or text outside its schema throws with code `artifact`. Later lots added the `cache-stats.json` and `block.json` schemas. |
| A-02 | HIGH | 6 | FIXED `6dd06207` | The canaries now travel in non-marker artifacts, at every depth. The test expects code `artifact`, which the marker sanitizer never emits. |
| A-03 | HIGH | 5 | FIXED `616e460a` | F6 histograms, F16 terms and F17 composites each have their own comparison. Evidence of one form fails another. |
| A-04 | HIGH | 2 | FIXED `e427cd3b` | `audit()` reads the canonical `<id>.claim` file of the ledger and requires the same reservation. |
| A-05 | MEDIUM | 5 | FIXED `616e460a` | The vacuous cardinality case is gone. The replacement has valid buckets on both sides. `after_key` must equal the last key and formats must agree. |
| A-06 | MEDIUM | 2 | FIXED `e427cd3b` | Receipts record the audited engine platform and config digests. `generation()` requires the same pair. |
| A-07 | MEDIUM | 2 | FIXED `e427cd3b` | The six artifact digests must differ. A closed FAIL needs `failure.evidence`, which binds the trace, the root, the reason and the failed checks. |
| A-08 | MEDIUM | 2 | FIXED `e427cd3b` | The output is written first and the ledger entry is linked atomically last. A failed write leaves the claim available. The CLI test hashes six files on disk and tampers with one. |
| A-09 | MEDIUM | 4 | FIXED `a06abde6` | The plan refuses a continuation at or past 60 s. `seal()` refuses more than 1,100 records in a stratum. `least` states an accepted minimum and `materialize()` reports the counts. |
| A-10 | MEDIUM | 3 | FIXED `6d6c7804` | F1 to F18 are built through the backend. `aggsSize` must be 15, 250 or 10,000. |
| A-11 | MEDIUM | 1 | FIXED `7bde24ce` | Version, roles, scale, builds and block windows have their own guards and codes, asserted by name. |
| A-12 | LOW | 6 | FIXED `6dd06207` | Counts are integers, `run` is a hash and tokens refuse values with `toJSON`. |
| A-13 | LOW | 5 | FIXED `616e460a` | `from` is checked, duplicate reference IDs leave R1 OPEN and tests assert the exact status. |
| A-14 | LOW | 3 | FIXED `6d6c7804` | The oracle sorts tuples. No concatenated key remains. |
| A-15 | LOW | 2 | FIXED `e427cd3b` | `log <= wall` is required. The CLI treats only a missing file or malformed JSON as absent evidence. |
| A-16 | LOW | 4 | FIXED `a06abde6` | The plain pool is erased in `finally` and dates must be real compact dates. |
| GB-01 | HIGH | 17, 21 | FIXED `84ed6ae7`, `ab14121a` | `--block [ARG] --out DIR` claims a private directory before traffic. It writes `requests.ndjson`, `batches.ndjson`, `cache-stats.json`, then `block.json` with their digests. `--results DIR` reads both directories back. |
| GB-02 | HIGH | 15 | FIXED `3b5dd838` | `decision.mjs` seals the raw manifests again. Cache legs carry counter pairs, the lazy proof cannot be omitted and cgroup memory limits are required. |
| GB-03 | MEDIUM | 7 | FIXED `d0a34ed0` | The backend also joins a host network without masquerading, so its loopback port is reachable. Compose structure checked, not run on Docker. |
| GB-04 | MEDIUM | 8 | FIXED `dfbff9bc` | Unread ES settings give `null`. |
| GB-05 | MEDIUM | 8 | FIXED `dfbff9bc` | Late chunks of a finished call are dropped. Unknown sequences still fault. |
| GB-06 | MEDIUM | 8 | FIXED `dfbff9bc` | Stream fields are read as pairs with required keys. |
| GB-07 | MEDIUM | 8 | FIXED `dfbff9bc` | Only a short list of startup reads passes before the observer is admitted. Every other route gets 503. |
| GB-08 | MEDIUM | 10, 11 | FIXED `cf6365db`, `44e2371c` | A throwing probe leaves one unmatched matrix entry. The gate accepts it only for an excluded, failed form. |
| GB-09 | MEDIUM | 16 | FIXED `4cbbb720` | The request may no longer state host facts. A pinned `reopen` adapter supplies isolation, Block, volume and the digest of the earlier restore. |
| GB-10 | MEDIUM | 9 | FIXED `4ce3773b` | The CSV job runs over the mTLS listener with matches, misses and ranked candidates. |
| GB-11 | MEDIUM | 10 | FIXED `cf6365db` | The runner reads status, cursor, pages and buckets of each negative control itself and the receipt keeps them. |
| GB-12 | LOW | 7 | FIXED `d0a34ed0` | The stack requires a concrete `deces-*` index and a mail sink without logging. |
| GB-13 | LOW | 7 | PARTIAL `d0a34ed0`, rest DEFERRED-LOW | The overlay is parsed and checked by structure. The `stack.sh ext-up` heredoc is still not executed by a test, since it needs Docker. |
| GB-14 | LOW | 7 | FIXED `d0a34ed0` | The mail sink keeps no sender or recipient. |
| GB-15 | LOW | 8 | FIXED `dfbff9bc` | Empty path segments are refused. |
| GB-16 | LOW | 8 | FIXED `dfbff9bc` | A control without a first scrape detects nothing. A lazy surch series carries an explicit `absent` marker. |
| GB-17 | LOW | 8 | FIXED `dfbff9bc` | After an abort the observer reads what the stream already holds, with a bound. |
| GB-18 | LOW | 9 | FIXED `4ce3773b` | The user claim is required and tokens are visible ASCII. |
| GB-19 | LOW | 10 | FIXED `cf6365db` | The duplicate override is gone. |
| GB-20 | LOW | 11 | FIXED `44e2371c` | Altered receipts are signed again, so each field guard is reached. |
| GB-21 | LOW | 17 | PARTIAL `84ed6ae7`, rest REJECTED | Warm-up must return the uncached path. An interactive caller cannot see the engine path, because the backend builds it. `attempts.mjs:227` enforces it, `load-window.mjs:139` requires zero hit deltas and the replay test reads the actual wire paths. |
| GB-22 | INFO | - | NO CHANGE | `.lane/REVIEW-BUILD-HELIUM-b.md` exists in this checkout as an ignored file. The reviewer worktree lacked it. |
| C-01 | HIGH | 12 | FIXED `077add64` | `bundle()` runs on real OCI archives. An empty or wrong `diff_ids` list is refused. |
| C-02 | HIGH | 13 | FIXED `68d4a5f9` | `fresh()` accepts the startup signals of sibling slots and only its own run ID for this slot. |
| C-03 | MEDIUM | 14 | FIXED `dfd78510` | Submitted and live settings, watchdog caps and thread counts are exercised through `execute()`. |
| C-04 | MEDIUM | 14 | FIXED `dfd78510` | The allowance is resolved before the trigger. An unplanned worker count starts nothing. |
| C-05 | HIGH | 15 | FIXED `3b5dd838` | `seal()` has positive cases and rejects a wrong zone, flavor, phase or empty identity field. |
| C-06 | MEDIUM | 15 | FIXED `3b5dd838` | Each surch leg states its lazy proof. ES legs may not carry one. |
| C-07 | MEDIUM | 15 | FIXED `3b5dd838` | Serving memory limits are compared with the profile in bytes. |
| C-08 | MEDIUM | 16 | FIXED `4cbbb720` | The image decides first. Only the declared proxy, backend, Redis and SMTP names of the bench stack are ignored. |
| C-09 | MEDIUM | 12 | FIXED `077add64` | Extra entries, symlinked parents, unused image pins and a serving slot without an engine image are refused. |
| C-10 | MEDIUM | 13 | FIXED `68d4a5f9` | Tests follow the whole `boot()` order and the START, seed and readiness refusals. |
| C-11 | LOW | 12 | FIXED `077add64` | Scratch paths come from `import.meta.url`. |
| C-12 | LOW | 13 | FIXED `68d4a5f9` | Run IDs cannot walk paths, a stray driver Block is refused and the legacy page test is removed. |
| C-13 | LOW | 14 | FIXED `dfd78510` | Bulk sizes reconcile with actions and retries. The series is bounded. |
| C-14 | LOW | 15 | FIXED `3b5dd838` | The inventory CLI uses `pathToFileURL`. Leak and first-sample checks added. |
| C-15 | LOW | 16 | FIXED `4cbbb720` | Write counts use the concrete index and shards are sorted. Readback flips each field with an empty PATH. ES sort controls have negative cases. |
| D-01 | HIGH | 19, 20 | FIXED `5f752ab3`, `58eb859c` | Every expiry is a Unix second, with relative or millisecond values refused. `wave()` converts T0 offsets in one place and refuses a late start before any order. |
| D-02 | HIGH | 20 | FIXED `58eb859c` | `restoreS` awaits the control handoff itself. Overrun and refusal on the last second both block it. |
| D-03 | HIGH | 19 | FIXED `5f752ab3` | The zero inventory must name the run, zone and project and date from this request, within 5 s. |
| D-04 | MEDIUM | 17 | FIXED `84ed6ae7` | Four 25 s quarters, with drain counted apart. Intervals must be finite and ordered. |
| D-05 | MEDIUM | 17 | FIXED `84ed6ae7` | A phase signal stops the schedule and pending requests. Service times must lie inside the call. |
| D-06 | MEDIUM | 17 | FIXED `84ed6ae7` | An observer fault aborts its phase when it happens. |
| D-07 | MEDIUM | 17, 22 | FIXED `84ed6ae7`, `63d5e824` | `block()` returns panel rows and checks 120 s after each call. The rehearsal reads those rows. |
| D-08 | MEDIUM | 18 | FIXED `ea09f487` | The slot is part of the pinned identity. The flag must match it. |
| D-09 | MEDIUM | 18 | FIXED `ea09f487` | Complete sets end with a DONE marker. The pack CLI supports `--partial`, publishes atomically and writes the sidecar last. |
| D-10 | MEDIUM | 18 | FIXED `ea09f487` | Freshness compares the sealing second under the pinned root. `--since` is required and stray positionals are refused. |
| D-11 | MEDIUM | 19 | FIXED `5f752ab3` | `release()` stops once cleanup is frozen, continues after a failed removal and then reports survivors. Arming reads back the expiry, command, slice and dependencies of the timer. |
| D-12 | MEDIUM | 20, 21 | FIXED `58eb859c`, `ab14121a` | Both inline copies are removed. `es-audit.mjs` holds the only check. |
| D-13 | MEDIUM | 20 | FIXED `58eb859c` | `restoreE` on FAIL needs the PASS audit of the reserved E-new claim and its sealed snapshot. A cleanup fault is attached to the first error. |
| D-14 | MEDIUM | 21 | FIXED `ab14121a` | All phases and final gates are judged. A FAIL stays visible beside a gap. |
| D-15 | MEDIUM | 21 | FIXED `ab14121a` | The walk requirement follows `receipt.sorts`. The delta is a positive safe integer. The dead check is removed. |
| D-16 | MEDIUM | 21 | FIXED `ab14121a` | Empty routes have no percentile, completion is bounded at 110 s and scaling needs its own root and the host of each slot. |
| D-17 | MEDIUM | 21 | FIXED `ab14121a`, one part REJECTED | `report()` takes the directory, recomputes the four phases from raw files and publishes atomically with form, parity, C3 and exclusion rows. No separate files for builds and points: `evidence.json` already holds their raw polls, counts and series, which `monthly.mjs:54` judges again. |
| D-18 | MEDIUM | 22 | FIXED `63d5e824` | U, B, M, warm-up and panel cross the production proxy with the mTLS observer attached. The native-pair CLI runs with a pinned adapter. Redis events and the clock stay synthetic. |
| D-19 | LOW | 17 | FIXED `84ed6ae7` | The Redis reader is required before the first phase and the test asserts all 145 direct paths. |
| D-20 | LOW | 18 | FIXED `ea09f487` | Sizes are bytes. One descriptor serves the checks and the read. |
| D-21 | LOW | 21 | FIXED `ab14121a` | Imports of `decision.test.mjs` are at the top. |
| D-22 | LOW | 10, 12, 22 | FIXED `cf6365db`, `077add64`, `63d5e824` | Distinct refusal codes, wrapped outcome, corrected label and comment. |

### Final failing-before evidence

Each row counts the new or changed tests that failed on the code before the fix, out of the tests run at that point. All of them pass after it. Added coverage means the test passed at once on the old code.

| Lot | Failed before | What the old code did |
|---:|---:|---|
| 1 | 1 of 23 | Specific guards were missing, so only the frozen profile comparison refused the change. |
| 2 | 6 of 19 | Swapped digests passed. A probe on the old code closed an unrelated trace as FAIL and left a ledger entry after a failed write. |
| 3 | 2 of 40 | Size 11 was accepted and the oracle ordered concatenated names. The F1 to F18 build test is added coverage and passed at once. |
| 4 | 3 of 7 | A continuation at 60 s, a short or oversized stratum and an invalid date passed. |
| 5 | 5 of 17 | F6 and F16 evidence was rejected and a false `after_key` passed. |
| 6 | 4 of 23 | Prohibited keys reached non-marker artifacts and refusals did not come from the artifact check. |
| 7 | 3 of 7 | No published backend network, no admission rule for the mail sink and retained envelopes. |
| 8 | 8 of 31 | Unread settings became true, positional event fields were trusted, unobserved routes passed and late chunks raised a fault. |
| 9 | 2 of 22 | A token with inner whitespace and another user claim passed. The mTLS match cases are added coverage. |
| 10 | 2 of 24 | A throwing probe left no matrix entry. A bare `true` satisfied each negative control. |
| 11 | 4 of 34 | Repeated or missing entries passed once the receipt was signed again. |
| 12 | 5 of 39 | An empty layer list, unused pins, extra files and a serving slot without engine passed. |
| 13 | 5 of 33 | A sibling startup signal stopped the boot. Traversing run IDs passed. |
| 14 | 2 of 20 | An invalid worker count triggered a build and inconsistent bulk sizes passed. The C-03 settings and cap tests are added coverage. |
| 15 | 14 of 26 and 11 of 36 | The old code accepted a 1 byte engine limit without lazy proof, an empty boot ID and a declared physical PASS. |
| 16 | 11 of 72 | Bench-named engines were ignored and host facts came from the request. The C-15 readback and control negatives are added coverage. |
| 17 | 10 of 40 | Nothing was persisted, drain counted in Q4, faults surfaced late and the panel returned no rows. |
| 18 | 7 of 9 | Slot mismatch, missing DONE and copied old archives passed. One failure is the test file that needs the new export. |
| 19 | 4 of 117 | Expiry 99 was armed, proofs of another scope or time passed and one denied removal ended the release. |
| 20 | 14 of 29, then 1 of 23 | The epoch clock breaks the old scheduler. The second run changes only the expected phase in the previous test and shows `restoreS` starting while the handoff overruns. |
| 21 | 8 of 41 | Later failures were hidden, an infinite walk delta passed and raw block files were not read. |
| 22 | 2 of 3, plus one mutation | The old fixture sent only the panel over HTTP. The native-pair CLI test is added coverage. It fails when the script opens another adapter role. |

### Final verification

From `packages/engine-bench/campaign`, all Node suites of the campaign and its parent ran with the pinned `SURCH_LOAD_DRIVER`. **1,023 tests, 1,022 passed, 0 failed, 1 skipped.** The skipped check needs a local Docker archive. Without the pinned driver the newer sibling checkout still fails 7 of the 8 `load-driver-patch` tests, as before.

The Bash suites ran offline under `bwrap`, with no runtime socket. **885 checks passed across 13 scripts.** The sampler needs a Docker daemon and stopped at its prerequisite with exit 2.

| Bash script | Passed checks | Exit |
|---|---:|---:|
| `bootstrap.test.sh` | 86 | 0 |
| `bundle.test.sh` | 148 | 0 |
| `collect.test.sh` | 73 | 0 |
| `deliver-s3env.test.sh` | 10 | 0 |
| `pack.test.sh` | 26 | 0 |
| `run-a.test.sh` | 125 | 0 |
| `run-b.test.sh` | 136 | 0 |
| `run-c.test.sh` | 102 | 0 |
| `run-d.test.sh` | 66 | 0 |
| `run-e.test.sh` | 33 | 0 |
| `run-g.test.sh` | 11 | 0 |
| `run-i.test.sh` | 11 | 0 |
| `run-j.test.sh` | 58 | 0 |
| `sampler.test.sh` | 0 | 2 |

Bootstrap refuses to run while the system `systemctl` and `poweroff` are reachable. Its count comes from a run that hides them. The loaded full run of `pack.test.sh` ended with exit 1 on one check, `secret-scan.json` listed in the archive. Six later runs passed in full. The script and its test are unchanged since `1e4cc01b`. The check pipes `tar -tf` into `grep -q` under `pipefail` (`pack.test.sh:90`), which can fail when `grep` closes the pipe first. That cause is likely but unverified.

### Remaining gaps

- **No live run.** No container, provider, engine, network or object store was used. The host network of the backend, the systemd timer and the reopen path are checked through structure and doubles.
- **Adapters outside this repository must follow the new contracts.** They must supply:
  - `reopen`: host facts and the digest of the earlier restore.
  - `block`: a warm-up result with its path, and support for the abort signal in requests and uploads.
  - `wave`: a Unix clock in seconds, absolute windows and `audit('E-new')`.
  - Reaper: scoped and dated zero inventories, plus the timer readback.
  - Handoff: a slot in each identity and a dated terminal marker.
  - Evidence: raw physical manifests, negative-control observations, the audited engine digests and `failure.evidence`.
- **A failed block leaves an empty output directory.** The offline decision then has no evidence and exits 2 instead of reporting a C3 failure.
- **Some decision inputs are still declared.** `evidence.json` supplies parity statuses, telemetry and barrier results, error counts, `sortCases` and `walkDelta`. The block runner does not read the surch ordered-walk counter.
- **Audit and receipt digests are not signed.** They detect accidental changes and rely on the release pin for trust.
- **The clock lot is not started.** `CLOCK-DESIGN.md` and its files are untouched.

## Historical build report before review 1

**Ordering disabled. E21 OPEN.** No replacement decision or campaign results. The 22 commits on `feat/bench-reframe` follow §9 from base `92a2319e`. The implementation is a fixture-tested subset. Several components still require integration as detailed below.

E21 is the only nominated Elasticsearch indexing reference. PASS locks 690.758 s. OPEN blocks launch. A documented, reconciled fault can authorize one E-new run, never a retry. E1 and E2 are dropped. ES dispersion is not measured. The fixture schedule uses S-A, S-B and S-C on separate PRO2-L hosts, staggered at 05:00, 05:30 and 06:00. The scale rotations are 1/8/30, 8/30/1 and 30/1/8. S-A supplies the serving snapshot. No new ES indexing is scheduled by default.

## Lot ledger

Run each listed suite with `node --test <file>` from `packages/engine-bench/campaign`. Counts are final TAP lines. Lot 22 also corrected earlier integration findings, including the date masks and empty-PATH dispatch. The phase gate fixture was moved out of a test module to avoid duplicate test registration.

| Lot | Commit | Test file | TAP counts | Scope and remaining work |
|---|---|---|---|---|
| 1 | `cc7aca0de1ecec19a4b3299ad947ff80816de6f4` | `reframe.test.mjs` | # tests 22 · # pass 22 · # fail 0 · # skipped 0 | The profile defines two serialized serving schedules and both billing assumptions. Prices, hardware stock, attachment limits and actual headroom are historical or proposed. |
| 2 | `a1757f31ee6938739df3d51b683bf04c6100745f` | `es-audit.test.mjs` | # tests 11 · # pass 11 · # fail 0 · # skipped 0 | The offline CLI expects normalized trace data, artifact paths and trusted pins. No original archive was recovered or adjudicated. Historical extraction, independent review and provenance of the interval proof remain external. |
| 3 | `8afd5f3063fc7f9238d2e63d4ef271a152d9438e` | `contracts.test.mjs` | # tests 35 · # pass 35 · # fail 0 · # skipped 0 | The rehearsal uses the local backend request builder in memory with its logger stubbed. Real mapping readback, wire equivalence, populated bins and expected engine pages still need independent validation. |
| 4 | `ea4f537408f7bb19a79b567b9c8e20589598655b` | `u100-plan.test.mjs` | # tests 2 · # pass 2 · # fail 0 · # skipped 0 | The encrypted pool accepts filtered public records supplied by the caller. Extraction from the full monthly source, key delivery, actual hit strata and cold driver staging were not exercised. |
| 5 | `8a8ffb4286be1dc5ea07e4ed995893397a77175a` | `comparison.test.mjs` | # tests 9 · # pass 9 · # fail 0 · # skipped 0 | Pure comparisons take repeat pages and tie membership proofs as inputs. ES proof execution against a verified generation remains gated. |
| 6 | `e4f31b249564f118d20ffde4f5359b8c5a3761d4` | `evidence.test.mjs` | # tests 16 · # pass 16 · # fail 0 · # skipped 0 | The shared publisher covers typed evidence rows. The full set of §8 artifact schemas, volatile-state protection and scans of actual guest output remain incomplete. |
| 7 | `3f4c487728862c63df8fadb0004b8c7ea63f7abd` | `serving.test.mjs` | # tests 2 · # pass 2 · # fail 0 · # skipped 0 | The Compose overlay and checks model 1a. No live mount, encrypted storage, JWT configuration, tunnel, failure injection or quota readback was performed. |
| 8 | `9a47c29ac50e1a786aafdfaaffc663637d28f81a` | `attempts.test.mjs` | # tests 6 · # pass 6 · # fail 0 · # skipped 0 | The proxy uses a bounded worker and mTLS listener. The worker buffers bounded messages for decoding. The Redis reader needs a Redis adapter. Live XREAD joins, mTLS provisioning, saturation measurements and uncached counter proofs are outstanding. |
| 9 | `ea1c228af960aee423b136c1f0f702bf814bff80` | `link-client.test.mjs` | # tests 6 · # pass 6 · # fail 0 · # skipped 0 | The loopback multipart fixture covers one submission and polling. Scoring and wire batches come from callbacks. Real backend authentication, candidate scoring and removal races remain gated. |
| 10 | `d2c335b6239b31136fb1229ed58eba50fc7b0b49` | `phase-0.test.mjs` | # tests 7 · # pass 7 · # fail 0 · # skipped 0 | The fixture adapter synthesizes restore results, observed requests, counters and timings. It cannot attest to engine support. No candidate, native snapshots, engine oracle, signed team regression or full restore was exercised. |
| 11 | `bb900bc468447b209344aa0d99d69803f06e3ec6` | `phase-gate.test.mjs` | # tests 8 · # pass 8 · # fail 0 · # skipped 0 | The verifier checks pinned receipts and eligible forms. Shell entry points refuse live dispatch. Independent issuance of release trust and owner approval are external. |
| 12 | `e50bf3761dc1a8a9690649a3c0385f666c20c2f8` | `release-tree.test.mjs` | # tests 5 · # pass 5 · # fail 0 · # skipped 0 | The offline inventory verifies role roots, transitive members and pins. Production rendering, reusable OCI archives, loaded images and embedded guest validation are not connected end to end. |
| 13 | `a85cf505bcc7afc8b686204c47c0c0d7eb72bb70` | `boot-check.test.mjs` | # tests 9 · # pass 9 · # fail 0 · # skipped 0 | Readiness and listing fixtures do not perform guest setup, credential delivery, disk operations or authenticated remote pagination. |
| 14 | `3edef721ef76e12784da6ec30f1fa568b1b77457` | `monthly.test.mjs` | # tests 9 · # pass 9 · # fail 0 · # skipped 0 | Monthly and polling functions consume evidence from an adapter. The production recipe trigger, timeout probe, settings probes and independent source UID accounting are not wired into a live producer. |
| 15 | `c98e56ab3717a0534c59a763898f07400b487d87` | `physical.test.mjs` | # tests 8 · # pass 8 · # fail 0 · # skipped 0 | Inventory selection and phase checks are present. Real provider lineage, synchronized process and device metrics and coverage of every physical manifest field remain unproved. |
| 16 | `951633575dbd1f6b2e29a95235873d0bece56747` | `native-restore.test.mjs` | # tests 9 · # pass 9 · # fail 0 · # skipped 0 | The restore adapter exercises ES identity, cache flags, deadlines and isolation with fixtures. Actual native transfer, independent object verification and full-size reopen remain gated. |
| 17 | `8b9c78ac6a30573690520bfb27c31b4703c2cd8f` | `load-window.test.mjs` | # tests 4 · # pass 4 · # fail 0 · # skipped 0 | The callback runner models the load, barriers and proof windows. The full driver transport, cancellation and real concurrency, cursor and overlap measurements remain unverified. |
| 18 | `f1815b63054893be30c18fd4972c73db0e0dbed5` | `handoff.test.mjs` | # tests 3 · # pass 3 · # fail 0 · # skipped 0 | Local JSON increments have member hashes and a collector service template. Full role-specific §8 coverage, autonomous remote fetching, retention, nested run closure and guest stop integration remain incomplete. |
| 19 | `4b75956673a163e804fc45229791ce0ee9424fdb` | `reaper.test.mjs` | # tests 2 · # pass 2 · # fail 0 · # skipped 0 | Expiry, registration and cleanup use injected service and provider interfaces. No detached service or provider integration was deployed. |
| 20 | `c505522235f2184590fd54f5cf49a4e79f504909` | `wave.test.mjs` | # tests 5 · # pass 5 · # fail 0 · # skipped 0 | The schedule and fake provider cover both branches. The live fleet dispatcher is disabled. No order, allocation, timing, remote handoff or cleanup was attempted. |
| 21 | `c8937724a51b4a36ba892c4db4f670fabd3a1366` | `decision.test.mjs` | # tests 9 · # pass 9 · # fail 0 · # skipped 0 | The verdict consumes normalized phase rows and gate inputs. Independent reconstruction of every input from the full mirrored evidence tree remains incomplete. |
| 22 | `9dbc02a05a1ebaa2a134d694e46b009f531bcae7` | `rehearsal.test.mjs` | # tests 46 · # pass 46 · # fail 0 · # skipped 0 | The fixture rehearsal validates local scripts and simulated releases. It does not boot byte-identical guests, establish data-path equivalence, measure full-scale reopen or validate the paid timelines. |

## Existing Node suites

| Test file | TAP counts |
|---|---|
| `bulk.test.mjs` | # tests 23 · # pass 23 · # fail 0 · # skipped 0 |
| `manifest-verify.test.mjs` | # tests 5 · # pass 5 · # fail 0 · # skipped 0 |
| `image-digests.test.mjs` | # tests 5 · # pass 4 · # fail 0 · # skipped 1 |
| `fake-s3.test.mjs` | # tests 3 · # pass 3 · # fail 0 · # skipped 0 |
| `sampler.test.mjs` | # tests 13 · # pass 13 · # fail 0 · # skipped 0 |
| `surch-log-sanitize.test.mjs` | # tests 4 · # pass 4 · # fail 0 · # skipped 0 |
| `h-legs.test.mjs` | # tests 6 · # pass 6 · # fail 0 · # skipped 0 |
| `i-parity.test.mjs` | # tests 5 · # pass 5 · # fail 0 · # skipped 0 |
| `../proxy.test.mjs` | # tests 10 · # pass 10 · # fail 0 · # skipped 0 |
| `replay.test.mjs` | # tests 37 · # pass 37 · # fail 0 · # skipped 0 |
| `verdict.test.mjs` | # tests 88 · # pass 88 · # fail 0 · # skipped 0 |

The 22 new suites passed 233 tests. Combined Node results were **432 tests, 431 passed, 0 failed, 1 skipped**. The image-digests test skipped its real Docker archive check because it found no suitable local platform manifest.

## Existing Bash suites

The host guard refused direct execution on the workstation with systemd. These ran in disposable kiri containers with networking disabled, no runtime socket and a fresh test workspace. The suite outputs below include exact terminal counts where available. For scripts without totals the second column counts lines starting with `ok`.

| Suite | Successful checks | Exit |
|---|---|---|
| `run-b.test.sh` | 136 | 0 |
| `run-j.test.sh` | 58 | 0 |
| `bootstrap.test.sh` | 86 | 0 |
| `bundle.test.sh` | 148 | 0 |
| `pack.test.sh` | 23 | 0 |
| `collect.test.sh` | 73 | 0 |
| `deliver-s3env.test.sh` | 10 | 0 |

534 successful shell checks. The run-j suite printed `run-j.test.sh: 58 passed, 0 failed`. Pack printed `skip   s5cmd absent : poussée réelle non exercée`. The separate Docker saturation test `sampler.test.sh` stopped at `docker requis` in the isolated container. Its nested Docker and cgroup checks were not run. The Node sampler suite passed.

## Reproduction and limits

Use `node rehearsal.mjs --fixtures` inside the campaign directory. It uses the backend TypeScript compiler through Node and the local source graph. The rehearsal also runs through `BENCH_PROFILE=reframe bash ./bootstrap.rehearsal.sh --fixtures`. The two synthetic plans end at 3,600 and 4,620 seconds on a virtual clock. Each simulated engine gets two uploads, 144 panel calls, 302 scroll closures and five resets. The pressure generator test iterated 2,000,000 synthetic UIDs and found 1,517 distinct filtered composite groups. These are fixture observations. The local phase adapter supplies synthetic responses and must never be used for release approval.

Legacy shell checks first encountered missing GNU tools, shared libraries and Git history in the isolated image. Supplying them and moving new dispatch guards below legacy help text resolved the failures. Bash syntax checks, Node syntax checks and `git diff --check 92a2319e..HEAD` passed. No cloud calls, S3 writes, push, Docker build, prune, real engine runs or production traffic. No captured query values were inspected. This local report is ignored by Git and records the final lot hash without adding a 23rd commit.
