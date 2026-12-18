# API Personnes Décédées <img src="https://github.com/matchID-project/deces-ui/raw/dev/public/favicon.svg" width="180" align="right" />

![Build status](https://img.shields.io/github/actions/workflow/status/matchid-project/deces-backend/dockerimage.yml) [![License: LGPL v3](https://img.shields.io/badge/License-LGPL%20v3-blue.svg)](https://www.gnu.org/licenses/lgpl-3.0) ![Docker Pulls](https://img.shields.io/docker/pulls/matchid/deces-backend?label=Docker%20pulls)

API for people who died in France from 1970.

## Features

* Multiple fields can be used as a filter:
  * First/Last name
  * Birth/Death date
  * Birth/Death location (country, department, city, gps coordinate)
  * Age
  * Sex
* The API can handle common mistakes in fields thanks to fuzzy matching
* Bulk process (CSV or bulk JSON) for multiple identities
* Optional webhook callbacks with a challenge validation endpoint
* Express framework for REST API
* OpenAPIv3 documentation automatically generated using
  [TSOA](https://github.com/lukeautry/tsoa)
* Docker image is published at [docker
  hub](https://hub.docker.com/r/matchid/deces-backend) using GitHub Actions.

Detailed documentation is available at [this swagger page](https://deces.matchid.io/deces/api/v1/docs)

## Installation

Install using docker compose:

```bash
make up
```

Before starting a database has to be charged in elasticsearch. Please refer to
[dataprep repository](https://github.com/matchID-project/deces-dataprep).

## Bulk-match and interactive replay capture

The backend can sample successful CSV `_msearch` envelopes and interactive
engine requests for benchmarks. Both streams default to off. Each requires
an absolute capture directory, a positive sampling ratio and a future UTC cutoff. Use the same
configuration on all backend replicas.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `BACKEND_CAPTURE_UNTIL` | Unset | Only `YYYY-MM-DDTHH:MM:SSZ` with 0 < time remaining ≤ 26 hours at startup enables capture. The disabled sentinel is `1970-01-01T00:00:00Z`. Missing, expired and invalid settings keep both streams off. |
| `BACKEND_BULK_CAPTURE_DIR` | Unset | Dedicated pod-local directory. The Kubernetes mount is `/var/run/matchid/bulk-capture`. |
| `BACKEND_BULK_CAPTURE_RATIO` | `0` | Probability per CSV envelope, between 0 and 1. |
| `BACKEND_SEARCH_CAPTURE_RATIO` | `0` | Independent probability per interactive engine attempt, between 0 and 1. Uses the same directory and limits. |
| `BACKEND_BULK_CAPTURE_MAX_BYTES` | `30408704` (29 MiB) | Total NDJSON bytes per pod. Larger values are clamped to 29 MiB at startup. The oldest segments are evicted. |
| `BACKEND_BULK_CAPTURE_SEGMENT_BYTES` | `1048576` (1 MiB) | Rotation size. This setting can lower the 1 MiB cap and is limited by the total-byte cap. |
| `BACKEND_BULK_CAPTURE_ENVELOPE_BYTES` | `131072` | Maximum size of one fully encoded record, limited by the segment size and capped at 256 KiB. |
| `BACKEND_BULK_CAPTURE_TTL_S` | `604800` | Segment lifetime in seconds from creation. |

The backend closes admission permanently on the first observed UTC expiry
or once the initial remaining duration elapses on the monotonic clock.
Queued records drain and seal. New requests omit capture context and new
CSV chunks omit capture flags. Queued chunks retain their result format.
An Elasticsearch client created during capture keeps its response listener
and advertises `hc` in `x-elastic-client-meta` after expiry. Timing and
projection stop. A client created after expiry uses stock Undici (`un`).
Expiry leaves the live pool and retry settings unchanged.

Limits accept positive integers, with a 512-byte minimum for the total and
segment limits. Invalid values use the defaults. The 29 MiB cap leaves room for
up to 16 MiB of 4 KiB block rounding across 4,096 files, including the active
segment, 1 MiB for directory overhead, and a 2 MiB reserve for a stalled reader.
The reader reserve stays charged if the writer unlinks a segment the exporter
still has open. The estimated total is 48 MiB on the 64 MiB volume. The writer
creates mode-`0600` segments. Rotation and the 30-second maintenance tick seal
segments for export. Appends and maintenance check expiry, and a failed scan
blocks writes until a complete scan and prune succeed. Scans discard segments
from older configurations that exceed 1 MiB. A pod replacement
removes the `emptyDir`. If the backend process restarts inside the pod, it
discards the previous process's unfinished segment. Use a directory owned by
one backend process.

The CSV producer selects envelopes before collecting capture metadata. At
ratio 1 the process allows six pending bulk operations. Lower ratios allow one.
The writer queues only encoded lines, with 2 MiB of shared UTF-8 request bytes,
six reserved completion markers and one maintenance operation. It projects
counters and allowlisted fields before enqueueing, without retaining response
hits or CSV rows. Saturation skips the selected request. Every 30 seconds the
writer queues a seal behind previously admitted writes even when engines are
busy. Short jobs share segments until rotation or the next seal.
For a selected array, the worker uses the Elasticsearch client's serializer
once and supplies the resulting NDJSON to both the client and capture. Supplied
NDJSON strings stay byte-exact. The worker checks the encoded size before
assembling the record. Write failures and oversized samples leave the matching
response unaffected.

Version 2 NDJSON has four record types. Every record in this window carries
the process `series` and a consecutive `recordSeq` starting at one. This makes
a segment lost before discovery visible once a later record exports.

- `search` stores the engine method, endpoint including query string, exact
  serialized body (empty for bodyless requests), HTTP method and route template
  in `route`, UTC completion `at`, `engineMs`, engine HTTP status (0 if unavailable)
  and numeric `hits` when available. Responses over 1 MiB have `hits: null`.
  Successful calls use the transport's decoded response. Multi-search totals
  are summed. The
  process `series` and completion sequence `seq` identify gaps. The client sends
  uncompressed requests for search, scroll, ID lookup, aggregation, updated IDs
  and version queries. Each transport attempt has its own record. The shared
  writer accepts up to 64 pending interactive records independently of CSV slots.
  `cursorIn` and `cursorOut` are private SHA-256 digests of the series UUID,
  a NUL byte and the UTF-8 cursor received or issued, respectively. Scoping
  to the series allows the checker to verify the exact saved request without
  exporting a key. The digests are correlation data. The private request
  still contains its original cursor. No raw response cursor is added.

- `capture` stores the exact NDJSON request in `body`, the UTC completion time,
  engine label, engine call wall time, item count, and per-item took and status.
  The wall time includes request serialization when the input is an array.
  Results include the hit total and relation, returned hit count, timeout flag,
  and failed shard count when supplied. `requestedOptions` holds allowlisted
  job and row options. `queryShape` and `effective` describe the emitted
  clauses. A structured query with an additional filter such as sex, source,
  or death age uses a `filtered.*` shape. The upload's `estimatedLineBreaks`
  includes header and quoted-field line breaks and counts CR and LF separately.
  It is unsuitable for exact job-size comparisons. Older queued chunks may lack
  some options. At ratio 1, current CSV chunks include the hashed BullMQ
  parent `jobId`, zero-based `batch`, one-based BullMQ `attempt` and
  Elasticsearch client `transportRetries` on the capture record.
- `jobEnd` records that hash and the exact number of input `rows` after the
  successful terminal claim for a nonempty CSV job at ratio 1. The parent sets `singleAttempt`
  only when it and every successful chunk ran on their first BullMQ start.
  Workers return the attempt number even when their capture was skipped.
  The checker certifies exactly one engine send per batch. It excludes
  parent, chunk and transport retries, missing attempt metadata, missing
  markers, gaps and duplicates. It checks the exact final batch size even
  for multiples of 50, a final newline and a JSON object for every header
  and query.
- `stats` holds cumulative, content-free counts per process series. It records
  eligible envelopes, probability-selected samples, busy skips, oversize drops,
  engine failures, representation failures, successful capture writes and
  write errors. `lostMarkers` counts rejected or failed completion writes.
  Bulk engine failures cover all eligible calls, including calls outside the sample.
  Representation failures count successful sampled calls without replayable NDJSON.
  Write errors include stats and maintenance errors. When disk access recovers,
  the next stats record includes counters accrued during the outage.
  With interactive capture enabled, snapshots include separate `search`
  counters and process start time every 30 seconds, even in quiet periods.
  The `search` counters and private heartbeat include `scrollInFlight` for
  pending continuations and cumulative `scrollOverlap` for attempts that
  started while the same input cursor was in use. Both snapshots and the
  heartbeat include monotonic `elapsedMs` since startup. After publishing
  startup identity the writer renews health only when both the stats append
  and seal succeed.

For the temporary window, the workstation checker verifies the requested job
and rejects mixed process series and gaps in exported records since startup.
It centers 60 one-minute buckets on the interval from the first batch start
to the last batch completion, shifting the start forward to process startup
if necessary. It counts interactive completions in the half-open hour and
reports counter changes across the bracketing snapshots. Certification
requires every interactive attempt from process startup through the closing
snapshot. Any admission loss or search sequence gap in that interval makes
the series incomplete, even if only fresh searches open after the gap.
This conservative rule protects setup pages before the measured hour.
Failed attempts with records still count. The first snapshot at or after
hour end with zero pending continuations closes the hour. Until then the
hour stays incomplete. Older snapshots without scroll counters cannot
establish closure. The checker allows 1 ms for timestamp rounding in writer
order. It rejects snapshot gaps
over 90 seconds from startup onward and clock drift over 2 seconds plus 1%
of monotonic elapsed time, both between snapshots and since startup.

Replay `capture` and `search` records using `at` minus `engineMs` for approximate
start times. Preserve envelope boundaries and request bytes except for scroll
cursor substitution. On each engine, map each successful opening search's
`cursorOut` to its replay cursor. For each successful continuation, consume
the matching `cursorIn`, substitute that engine's cursor and register the new
`cursorOut`, including rotations. Retain and replay any earlier setup from the
same series before measuring. A continuation with status 0 has no complete
response. The engine may have advanced even if the connection failed while
reading an HTTP 200 response. Reuse of that cursor through the closing
snapshot makes the history incomplete. Concurrent use of the same input
cursor also prevents certification, regardless of completion order or
rotation. The checker compares recorded intervals with 1 ms tolerance and
requires a zero cumulative overlap count. These cases and interactive loss
produce `incompleteInteractive=1` and exit 2 on a targeted check. Missing or
ambiguous chains fail with `invalidInteractive=1` in the direct checker.
Compare the paired benchmark results and
compare bench Elasticsearch with the captured production Elasticsearch metrics
to check representativeness.

### Export from Kubernetes

On an authorized workstation, pass the Kubernetes context and a new file in
the designated private base. The extractor requires real owner-only 0700
directories in both modes. Single files go directly in the base.

```bash
base=/home/antoinefa/src/matchID/matchID/tmp/bench-cache/bulk-capture-private
node scripts/extract-bulk-capture.mjs --context "$KUBE_CONTEXT" "$base/bulk-capture.ndjson"
```

The exporter finds backend pods in `matchid-prod` and runs a fixed Node script
in each backend container. It streams sealed segments into a mode-`0600`
file and verifies record counts, byte sizes and SHA-256 digests. It prints totals
and fixed diagnostics. Allow a maintenance tick for recent captures to seal,
and export while the same pods and mount settings are still in place.
Listing, reading, and deletion share one reader lock per pod. Concurrent
operations on the same pod fail while the lock is held. The exporter recovers
locks from exited readers and uses a one-minute grace period for incomplete
locks or reused PIDs.

When retention removes a segment during listing or before the exporter opens
it, the exporter keeps the verified segments and reports the number that
expired. Use `--delete` to remove only the segments included in the synced
local export. Each pod verifies the name, size and SHA-256 before unlinking.
Verification failures remove the partial local file, and deletion failures
retain the verified local file. The exporter refuses Node child-process,
stream and inspector diagnostics, and starts kubectl with only `PATH`, `HOME`
and `KUBECONFIG` from the workstation environment by default. Prefer setting
non-secret selectors such as a cloud profile in the kubeconfig user's
`exec.env`. If the credential plugin requires variables from the workstation
environment, pass their names explicitly with `--pass-env NAME[,NAME]`.
For example, `--pass-env AWS_PROFILE` forwards the current `AWS_PROFILE` to
kubectl and its credential plugin during discovery and export. Use names only.

For the production window set the cutoff at merge to UTC merge time plus
26 hours. Save that exact approved UTC string as `cutoff`. Require at least
60 GiB free on the private workstation filesystem before initialization.
Record `start=$(date -u +%FT%TZ)` immediately before rollout.
Identify the sole new backend pod and UID and initialize once it is running.
Use the same context, script and window ID throughout.

```bash
window=$(bash scripts/export-bulk-window.sh --init "$KUBE_CONTEXT" "$pod" "$uid" "$start" "$cutoff")
bash scripts/export-bulk-window.sh "$KUBE_CONTEXT" "$window"
bash scripts/export-bulk-window.sh --check "$window" "$job_sha256"
```

Initialization binds the private subdirectory to the rollout and process
series. It rejects a process that predates the start, a cutoff different
from the approved value or more than 26 hours remaining. Schedule the second
command every 10 seconds. A nonblocking workstation flock covers the whole
poll. The remote helper has a 6 s watchdog, kubectl has a 7 s deadline and
the poll times out at 9 s with a 1 s kill grace period. Exit 3 flags overlap,
a successful poll taking over 5 s or more than 15 s between successes.
Exit 1 indicates failure. Keep the workstation awake and monitor all alerts.
Incremental exports publish verified mode-0600 files by SHA-256, skip matching
files and never delete pod data. A poll rejects an unexpected pod or series,
disabled capture or a heartbeat older than 90 seconds. The poll lock protects
cleanup of owned 0600 exporter partials. Exit 4 means stop and revert for
the 50 GiB free-space floor or 10 GiB window budget. Abort and revert on
permanent gaps, source changes, unresolved poll failures or the deadline.
Follow the deployment notes for the same revert after success.

The third command checks the intended client job digest. Omit the digest for
candidate discovery only (earliest complete job, exit 2). A targeted check
returns 0 for both streams verified, 2 for incomplete coverage and 1 on error.
Require zero missing records and no unexplained export errors before closure.

Capture bodies and exports contain personal data. Restrict access to backend
pod execution and workstation exports. Production manifests forward application
stdout and stderr through Fluent Bit. They specify neither Elasticsearch
`DEBUG` logging nor a Node OpenTelemetry provider or exporter. The Elasticsearch
transport supports both and an injected runtime configuration can activate
them. Confirm the effective environment of the target pods before collecting
data. Interactive capture uses the Elasticsearch connection to time each attempt
through settlement, excluding retry backoff. It creates no span and writes no body or engine error to the log stream.
[Kubernetes deployment notes](../../deploy/k8s/README.md)

## Project resources

* [Source code](https://github.com/matchid-project/deces-backend)
* [Issue tracker](https://github.com/matchid-project/deces-backend/issues)

## License

Source code has been published using [LGPL 3.0](https://github.com/matchID-project/deces-backend/blob/dev/LICENCE).

© 2020 Cristian Brokate, DNUM - SDIT
