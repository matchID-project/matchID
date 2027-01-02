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

## Run modes (`BACKEND_MODE`)

The same image runs in two modes, selected by `BACKEND_MODE`:

* `public` (default): the historical backend A. Behaviour is unchanged
  (Redis/BullMQ bulk workers, SMTP, proofs on disk, access logs).
* `readonly_copy`: the read-only copy B. It
  * requires `ES_URL` (no fallback) and `BACKEND_COPY_TOKEN`, and fails fast
    at startup when either is missing;
  * honours `ES_INDEX` (default `deces`), caps the engine timeout at
    650 ms (`ES_REQUEST_TIMEOUT_MS`, clamped to 650), sets `maxRetries: 0`,
    and propagates an `AbortSignal` (client disconnect + deadline) to the
    engine calls;
  * never connects to Redis, never starts BullMQ workers, never creates an
    SMTP transport, never reads `DB_JSON`/`PROOFS`, and writes nothing;
  * only serves `GET/POST /search`, `GET/POST /agg` and `GET /id/{id}` (plus
    `/healthcheck` and `/readiness`) behind the internal admission gate:
    requests must carry the `X-MatchID-Copy-Auth` header matching
    `BACKEND_COPY_TOKEN` (constant-time comparison, arbitrage A1 without
    mTLS), local concurrency is bounded (`BACKEND_COPY_MAX_CONCURRENCY`,
    default 8), and every other route is refused with `403`. Engine `429`s
    are propagated with `X-Copy-Shed: queue|memory` instead of an empty 200;
  * emits no per-request access log (`BACKEND_LOG_LEVEL=error` by default).

Public mode (A) access logs are unchanged (arbitrage A2).

## Installation

Install using docker compose:

```bash
make up
```

Before starting a database has to be charged in elasticsearch. Please refer to
[dataprep repository](https://github.com/matchID-project/deces-dataprep).

## Bulk-match replay capture

CSV bulk matching can sample successful `_msearch` envelopes for engine
benchmarks. Capture is off by default. Both an absolute capture directory and a
ratio greater than zero are required. Use the same configuration on all backend
replicas.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `BACKEND_BULK_CAPTURE_DIR` | Unset | Dedicated pod-local directory. The Kubernetes mount is `/var/run/matchid/bulk-capture`. |
| `BACKEND_BULK_CAPTURE_RATIO` | `0` | Probability per CSV envelope, between 0 and 1. |
| `BACKEND_BULK_CAPTURE_MAX_BYTES` | `30408704` (29 MiB) | Total NDJSON bytes per pod. Larger values are clamped to 29 MiB at startup. The oldest segments are evicted. |
| `BACKEND_BULK_CAPTURE_SEGMENT_BYTES` | `1048576` (1 MiB) | Rotation size. This setting can lower the 1 MiB cap and is limited by the total-byte cap. |
| `BACKEND_BULK_CAPTURE_ENVELOPE_BYTES` | `131072` | Maximum size of one fully encoded record, limited by the segment size and capped at 256 KiB. |
| `BACKEND_BULK_CAPTURE_TTL_S` | `604800` | Segment lifetime in seconds from creation. |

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

The CSV producer selects envelopes before collecting capture metadata. A busy
worker skips a selected envelope when another capture or stats write is pending.
For a selected array, the worker uses the Elasticsearch client's serializer
once and supplies the resulting NDJSON to both the client and capture. Supplied
NDJSON strings stay byte-exact. The worker checks the encoded size before
assembling the record. Write failures and oversized samples leave the matching
response unaffected.

Version 2 NDJSON has two record types.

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
  some options.
- `stats` holds cumulative, content-free counts per process series. It records
  eligible envelopes, probability-selected samples, busy skips, oversize drops,
  engine failures, representation failures, successful capture writes and
  write errors.
  Engine failures cover all eligible calls, including calls outside the sample.
  Representation failures count successful sampled calls without replayable NDJSON.
  Write errors include stats and maintenance errors. When disk access recovers,
  the next stats record includes counters accrued during the outage.

Replay only `capture` records. Send each `body` as-is to Elasticsearch and surch
with identical envelope boundaries. Compare the paired benchmark results and
compare bench Elasticsearch with the captured production Elasticsearch metrics
to check representativeness.

### Export from Kubernetes

On an authorized workstation, pass the Kubernetes context and a new file in
private storage.

```bash
node scripts/extract-bulk-capture.mjs --context "$KUBE_CONTEXT" /private/path/bulk-capture.ndjson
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

Capture bodies and exports contain personal data. Restrict access to backend
pod execution and workstation exports. Production manifests forward application
stdout and stderr through Fluent Bit. They specify neither Elasticsearch
`DEBUG` logging nor a Node OpenTelemetry provider or exporter. The Elasticsearch
transport supports both and an injected runtime configuration can activate
them. Confirm the effective environment of the target pods before collecting
data. Capture registers no diagnostic subscriber, creates no span, and writes
no body or engine error to the log stream. [Kubernetes deployment notes](../../deploy/k8s/README.md)

## Project resources

* [Source code](https://github.com/matchid-project/deces-backend)
* [Issue tracker](https://github.com/matchid-project/deces-backend/issues)

## License

Source code has been published using [LGPL 3.0](https://github.com/matchID-project/deces-backend/blob/dev/LICENCE).

© 2020 Cristian Brokate, DNUM - SDIT
