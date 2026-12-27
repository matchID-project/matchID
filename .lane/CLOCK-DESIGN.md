# Clock emission in the build plan (R-1)

Design only, on base `cd11b576`. No production code changed. Paths are relative to `packages/engine-bench/campaign/` and times to T0. ✓ marks a claim checked by running code.

**Decision.** Before its trigger, each full builder compares its clock with the driver's and writes the error bound and the raw samples into its own build plan. The verifier recomputes both from the plan. A missing, altered or stale record gives no bound: strict gain stays OPEN and P4 does not move.

**This is necessary but not sufficient for a strict PASS.** Strict also needs a proved E21 lower bound and a live producer. Neither exists yet (§8).

## Corrections to the lane brief

| Brief | What the code does |
|---|---|
| Δ compares the driver and the serving host | L and U come only from full builds (`decision.mjs:35,56`). The serving host times no indexing. The useful pair is **builder and driver**. |
| Two clocks delimit an interval | `measure()` reads the trigger and every poll on one timer (`monthly.mjs:103–117`), as C1 requires. A constant offset between hosts cancels out. The risk is that this one timer is corrected or drifts during the run. |
| `{error, proof}` is a safe minimum | ✓ Any 64-hex string passes. `{error: 0, proof: <invented>}` gives strict PASS on the fixtures, even when three hosts share it. The check is fail-closed only because nothing emits a value. |
| The run echoes a run id | It echoes two values, `r.error` and `r.clockProof` (`monthly.mjs:33–37`). Neither the run nor the plan has a run id. |
| The plan digest changes once and `wave.mjs` refuses a stale one | ✓ `rehearsed` digests `schedule(audit, snapshot)`, which holds no clock, and is checked before any host is created (`wave.mjs:55–74`). No digest covers a build plan. |

## 1. What is measured

One exchange gives four UTC readings from `Date.now()`, in integer ms. The builder sends at `t1`, the driver receives at `t2` and replies at `t3`, the builder receives at `t4`.

```
offset = ((t2 − t1) + (t3 − t4)) / 2
rtt    = (t4 − t1) − (t3 − t2)
b      = |offset| + rtt/2 + 1 ms
Δ      = max(b over 32 exchanges) + ρ(2W + T)     ρ = 500 ppm, W = 300 s, T = 840 s
```

- **Asymmetry.** A message cannot arrive before it leaves, so the true offset lies between `t3 − t4` and `t2 − t1`, however the delay splits between the two directions. `|offset| + rtt/2` is the larger end of that interval. Symmetric paths are not assumed.
- **Dispersion.** The maximum includes it. A slow exchange can only widen Δ, and no row is discarded.
- **1 ms** covers the truncation of `Date.now()`.
- **Drift reserve, 0.72 s.** It covers a trigger stamped on one host and polls on the other: two clocks drifting from probe to trigger (W, the freshness limit), then one during the recipe (T, its watchdog). On a single timer, 0.15 s of it is left for the driver's own error (A2).
- **Why the offset matters on one timer.** A time daemon that corrects the builder during the run also bends its monotonic timer, by up to the offset it starts from. A fixed allowance alone would miss that.

Δ widens only the strict bounds, as `monthly.mjs:95–96` already does: L is the start of the last `running` poll minus Δ, U the end of the first `success` poll plus Δ. `wall`, P4, scaling and `settled()` stay raw.

✓ On this workstation, 32 loopback exchanges took 3.3 s and gave Δ = 0.727 s, of which 7 ms were measured. The in-zone value is unknown.

## 2. Emitter

`clock-probe.mjs` holds the pure functions `bound()`, `record()` and `recompute()`, which `monthly.mjs` imports, and a CLI.

| Mode | Host | Input | Behaviour |
|---|---|---|---|
| `--serve <port>` | driver | `REFRAME_RUN`, `/run/tls` | Answers `{ boot, synced, t2, t3 }`. Accepts only client certificates whose CN is the run id, like `attempts.mjs:193–214`. |
| `--probe <plan.json> <endpoint> <out.json>` | S-A, S-B, S-C, E-new | static build plan, driver endpoint, `REFRAME_RUN`, `/run/tls` | Runs 32 sequential exchanges, 100 ms apart, on one open connection. Writes `{ ...plan, clock }` to a new file. |
| `--local` | kiri, phase 0 | none | Starts `--serve` on 127.0.0.1 without TLS, probes it and checks that zero lies inside every interval. |

- The sample count comes from the profile, not from an argument, so an operator cannot lower it.
- `--probe` writes only if both kernels report a synchronized clock (`timedatectl show -p NTPSynchronized`), the driver's boot id never changes and `recompute()` accepts the record. Otherwise it exits 2 with one line and no file. It can be rerun until 04:50.
- A failed probe never delays a trigger and never gates readiness. The build keeps its static plan and strict stays OPEN.
- A local record has the same boot on both sides, which the verifier refuses. Phase 0 rehearses the emitter and cannot support a claim.

## 3. `plan.clock` and its verification

Extend the object. `error` and `proof` keep their names, units and places.

```js
clock: {
  error,      // s, Δ
  proof,      // digest(['clock-1', run, builder, reference, takenAt, samples])
  run,        // run id, 64 hex
  builder,    // sha256 of the builder's boot_id
  reference,  // sha256 of the driver's boot_id
  takenAt,    // s, builder's process.hrtime() after the last reply
  samples,    // 32 rows [t1, t2, t3, t4]
}
```

The run evidence adds `run` and `boot` next to `error` and `clockProof`. `clockError(r, plan)` returns `error`, or null in any of these cases:

| Field | Null when |
|---|---|
| `clock` | absent, malformed or only `{error, proof}` |
| `samples` | not 32 rows of 4 safe integers, or a row has `t4 < t1`, `t3 < t2` or `rtt < −1` |
| `error` | differs from the value recomputed from `samples`, or from `r.error` |
| `proof` | differs from the recomputed digest, or from `r.clockProof` |
| `run` | not 64 hex, or differs from `r.run` |
| `builder` | not 64 hex, or differs from `r.boot` |
| `reference` | not 64 hex, or equals `builder` |
| `takenAt` | not finite, later than `r.trigger`, or more than 300 s before it |

- The plan alone gives the shape, `error`, `proof` and the two distinct hosts. The run adds the four equalities and the age.
- **It must never throw.** `producer()` also computes the P4 wall, so an exception on a malformed clock would take P4 down with it.
- The boot id identifies the timer itself, since a monotonic clock lasts exactly one boot. It also separates the three builders, so no slot field is needed.
- `takenAt` and the run timer both use `process.hrtime()`. ✓ `performance.now()` restarts in every process.
- `error` is not hashed, because it is recomputed from hashed samples.
- The proof is a digest, not a signature. It shows that the record is intact and is the one the run used. It does not show who measured it.
- Rejected: `samplesDigest`. It would save 1.9 kB and force the verifier to trust `error` or fetch a second file.

## 4. Campaign flow

| When | Who | Action |
|---|---|---|
| Before T0 | release | Freeze the static build plans, and the driver endpoint in the user-data. No clock yet: there is no host to measure. |
| Boot | driver | Start `--serve` before staging the seed. |
| 01:00–04:50 | each full builder | Probe before the page-cache drop, then publish the completed plan. |
| 05:00–06:00 | each full builder | Trigger. The run records `run`, `boot`, `error` and `clockProof`. |
| After the run | `decision()` | Recompute offline. |

- The builder completes its plan, not the driver. Freshness is then read on the very timer it qualifies, one listener serves every builder and no plan travels back.
- **Freshness is 300 s.** The last trigger is S-C at 06:00, so any probe after 01:00 is fresh enough.
- ✓ E-new also goes through `producer()` and needs its own clock to have an L. Scale points use only `wall` (`decision.mjs:105`) and get none.

## 5. Digests and migration

| Digest | Effect of a measured clock |
|---|---|
| `release.rehearsed` | None, so it cannot guard against a stale clock. |
| `pins.plan` (U100) | None, and the clock must stay out of that plan. ✓ `decision.mjs:174–175` regenerates it from seed and root, so an extra field would hold every decision at OPEN. |
| `REFRAME_RELEASE_SHA` | None. The release is frozen before T0. |
| Code and profile inventory | Changes once, when this design is built. Earlier receipts become void (main design §7). None is stored in the repository. |

The guard against a stale clock is therefore `clockError()` itself: recomputation, run, boot and age.

No stored plan holds a clock. ✓ Refusing the bare form breaks exactly four existing tests: in `monthly.test.mjs`, "recovered retry and overhead" and "no nonterminal poll leaves only the lower bound missing"; in `decision.test.mjs`, "600,601,602" and "strict gain ignores a self-reported clock error and P4 stands". Build their clocks with `record()`. ✓ A record worth exactly 2 s (31 zero rows and one offset of 1,279 ms) keeps L = 590 and U = 607.

**Files for the build lot.** New: `clock-probe.mjs` and its test. Changed: `monthly.mjs` (`clockError`), `criteres.json` (`reframe.clock = { samples: 32, age: 300, ppm: 500 }`), `run-j.sh` (dispatch beside `--check-monthly`, line 13) and the two test files. Unchanged: `decision.mjs`, `wave.mjs`, `u100-plan.mjs`, `es-audit.mjs`.

## 6. Test plan

✓ An in-memory prototype, not committed, ran everything below except the last row: 88 cases pass and all 29 mutants are killed.

| Group | Cases | Mutants |
|---|---|---|
| `bound()` vectors, ms before the reserve | delay 20+20: offset 0 gives 21, +500 and −500 give 521. All 40 on the reply with +500, or on the request with −500, gives 501. Zeros give 1. | no RTT term, no abs, min for max, no 1 ms, no reserve |
| Widening | valid record at age 0, 60 and 300 s | U − Δ, L + Δ |
| Recomputation | `error` at 0, ±1 ms, NaN, string, absent. `proof` absent or altered. Worst row replaced. | error trusted, proof not recomputed |
| Digest members | each of the 5 fields changed wherever it appears, old proof kept | each field left out of the digest (5) |
| Comparisons | each field changed on one side and re-signed, or absent on both sides. Self-probe. | 4 run comparisons, 4 field shapes, self-probe allowed |
| Rows | 0, 31 and 33 rows, short row, fraction, `t4 < t1`, `t3 < t2`, `rtt = −2` | count, order, integers |
| Age | probe 1 ms after the trigger, or 300.001 s before it | each limit (2) |
| `indexing()` | three own clocks: strict PASS. None, one missing, one shared, 90 s offset, malformed: strict OPEN with P4 PASS. E-new with and without a clock. | exception instead of null |
| Process | `--local` with an empty PATH. Driver absent, wrong CN, boot change, unsynchronized kernel, existing output: exit 2, no file. | not prototyped |

- Test `bound()` directly. The reserve hides the RTT term from any test on L, U or strict.
- Give every hashed field two refusals. Re-signed changes catch a missing comparison. Only an old proof catches a field missing from the digest.

✓ Over 200,000 random exchanges the true offset never left `b`. Without the RTT term it did 70,488 times, without abs 98,776 times.

## 7. Non-goals

- `es-audit.mjs`, the E21 evidence and its own error term stay as they are. So does P4.
- Hosts are measured, never synchronized or reconfigured.
- RTT and offset between the driver and the serving host remain descriptive telemetry (main design §4). They never enter a build plan.
- `clock.fixture.mjs` is a discrete-event test clock and is unrelated.

## 8. Assumptions and open points

Not verifiable in the tree:

- **A1.** Each clock's frequency error stays within 500 ppm, the usual Linux NTP limit.
- **A2.** After the probe, a daemon only moves the builder towards its time source, and the driver is within 0.15 s of that source. Two hosts cannot see a correction applied to both. ✓ In 60,000 simulated runs Δ always held under A1 and A2. With a driver up to 2 s off it was too small in 21,143 of 60,000. The synchronization check in §2 is the only safeguard.
- **A3.** The future live adapter reads trigger and polls with `process.hrtime()` in one boot.

Open:

1. **Route from builders to the driver.** The main design only has a private route from the driver to the serving host. The probe needs the builders on that network, a driver address or name fixed before T0, one inbound rule registered with the reaper, and `/run/tls` on the builders. Without them there is no clock and strict stays OPEN.
2. **Accept A2?** Recommended, because the claim is informational. A second burst after the last poll, widening U by `error` plus its own bound, would catch a correction of the builder alone, never one shared with the driver.
3. **Build plans are not pinned.** ✓ An invented `uidProof` on both sides passes too. Proposed as a separate finding: the release pins the digest of each static plan.
4. **What strict still needs.** E21 has no proved L, and `measure()` has no live caller (lot 14). Build plans have no publication path either: ✓ `evidence.mjs` refuses the clock fields and `handoff.mjs:15` has no member for them (lots 6 and 18).
5. **Noticed in passing.** ✓ `fresh()` refuses a slot as soon as another slot of the same run has signalled. It would block a parallel boot, and it rules out publishing the driver's address under `signals/`.
