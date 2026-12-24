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

## Search split between Elasticsearch and surch

`GET /search` and `POST /search` can send a share of queries to surch. The split
is off by default. Aggregations, bulk matching, CSV exports, lookups by id,
corrections and `/version` always use Elasticsearch.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `SURCH_BASE_URL` | Unset | HTTP(S) URL of surch, without credentials. Unset disables the split and the comparison. |
| `SURCH_TRAFFIC_PERCENT` | `0` | Integer from 0 to 100. Share of distinct queries served by surch. |
| `SURCH_SHADOW` | `0` | `1` also sends each query to the other backend and logs the comparison. |
| `SURCH_TIMEOUT_MS` | `2000` | Time allowed for surch before Elasticsearch answers instead. |
| `SURCH_SHADOW_TIMEOUT_MS` | `2000` | Time allowed for a comparison request. |
| `SURCH_SHADOW_LOG_IDS` | `0` | `1` adds person ids to the comparison logs. Short diagnostic series only, see below. |
| `SURCH_BREAKER` | `1` | `0` disables the circuit breaker. |
| `SURCH_BREAKER_THRESHOLD` | `10` | surch errors within the window that open the circuit, from 1 to 1000. |
| `SURCH_BREAKER_WINDOW_MS` | `60000` | Sliding window for counting errors, up to 600000. |
| `SURCH_BREAKER_OPEN_MS` | `30000` | Time without calls to surch once the circuit is open, up to 600000. |

An invalid value disables the whole split and logs one
`SURCH_SPLIT_CONFIG_INVALID` warning. A process reads its environment at startup,
so changing a value requires a backend restart, without a new image. Set
`SURCH_TRAFFIC_PERCENT=0` and `SURCH_SHADOW=0` to return to Elasticsearch alone.

The backend is chosen from a hash of the normalized query, so a query keeps its
backend across pages, page sizes and sorts, except date sorts (see below). Raising the percentage only moves
queries from Elasticsearch to surch. The percentage applies to distinct queries:
check `surchShare` for the actual share of requests.

Which searches can use surch:

- Filtering on a birth or death date: yes.
- Sorting by a birth or death date: no, it takes seconds on surch.
- Aggregations (`aggs`) and `post_filter`: no, aggregations take seconds on surch.
- Anything the backend does not recognize: no. A new clause type or body key has
  to be added to the lists in `src/searchSplit.ts` before surch can serve it.

Dates are the `DATE_NAISSANCE` and `DATE_DECES` fields and their `_NORM` and
`.raw` variants. Listing them in `_source` has no effect. A refused search is
served by Elasticsearch and never sent to surch, even for a comparison: with
comparisons on, it counts as `shadow.skipped`.

**Required surch version.** Date filters on surch (backend commit `7c49816d` and
later) require surch image 2 (surch commit `7bcca77`), which actually stops
cancelled searches and limits each one to 512 MiB. The backend does not check the
surch version. Deploy in this order, before setting `SURCH_TRAFFIC_PERCENT` above
`0` or `SURCH_SHADOW` to `1`:

1. surch image 2;
2. the backend.

With an older surch, date filters are slow and use a lot of memory, as measured in
benchmark cycle 4. The timeout, the circuit breaker and the surch container memory
limit contain the impact, and no wrong results are served. The circuit breaker does
not cover comparisons. The previous backend (`40433382`) with surch image 2 is
safe: it only underuses surch. Earlier split backends have no such rules and also
send date sorts to surch: keep their split off.

A surch error, timeout or unusable response falls back to Elasticsearch and logs
`SURCH_FALLBACK`. Scroll ids issued by surch start with `surch:`. If surch cannot
continue a scroll, the backend reopens it on Elasticsearch and advances to the
requested page, up to 100 pages. This needs either the search criteria in the
request or the process that opened the scroll. Without them the scroll fails,
because surch only continues a scroll whose search is known to be allowed.

After repeated surch errors, a circuit breaker opens: queries assigned to surch go
straight to Elasticsearch, without waiting for a timeout. Once the open period
ends, the next such query probes surch while the others stay on Elasticsearch. A
success closes the circuit; a failure opens it for another period. Only user
requests count, not comparisons, and neither does a scroll id that surch rejects
(HTTP 400 or 404). HTTP 429, which surch returns for a search over its memory
limit, does count: repeated oversized searches open the circuit. The backend logs
`SURCH_BREAKER_OPEN` and `SURCH_BREAKER_CLOSED`. Each process has its own circuit.

Comparisons start after the user response is ready, with at most 10 in flight.
Each `SEARCH_SHADOW_COMPARED` record holds the correlation id also present in the
access log, whether the first 10 results are identical and in the same order
(`identical`), and the totals, latencies and error codes of both backends. It
contains neither the query nor any person id. Later scroll pages and queries
refused by the open circuit are not compared.

`SURCH_SHADOW_LOG_IDS=1` adds the first 10 person ids from both backends, to
diagnose ranking differences. Use it for a short series only, set it back to `0`,
and delete the collected logs as soon as the comparison is done. Keeping them any
longer is an owner decision.

`GET /search-split` returns the counters to a token with the `admin` scope,
including `breakerState` (`closed`, `open`, `half-open` or `disabled`),
`breakerOpenings` and `breakerRejections`. `byShape` counts searches by shape, even
when the split is off: `dateNaissance`, `dateDeces` and `noDate`. A search on both
dates counts in both. Scroll pages are not counted, and `noDate` includes unknown
shapes kept on Elasticsearch.
Counters are per process and restart at zero.

`byShape` describes traffic, not what surch can serve. Searches filtering on a date
are eligible, but `dateNaissance` and `dateDeces` also include date sorts, which are
not. To read the counters without counting a search twice:

- Do not add the three counters to get a total. With the split configured, the
  total is `served.es + served.surch`.
- The eligible share cannot be calculated from `byShape`: date sorts and unknown
  shapes, including `aggs`, are refused because of another part of the request and
  have no counter of their own.
- At `SURCH_TRAFFIC_PERCENT=100`, `surchShare` is the eligible share, provided
  `fallbacks` and `breakerRejections` are zero. Below 100, it also depends on the
  percentage.
- `/agg` requests do not go through the split and appear in none of
  these counters.

`../deces-infra/docker-compose-surch.yml` runs surch with a hard memory limit of
2560 MiB, swap included.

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
