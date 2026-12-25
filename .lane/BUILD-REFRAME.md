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
