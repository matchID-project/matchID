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

## Bulk-match replay capture

CSV bulk matching can sample successful `_msearch` envelopes for engine
benchmarks. Capture is off by default. Both an absolute capture directory and a
ratio greater than zero are required. Use the same configuration on all backend
replicas.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `BACKEND_BULK_CAPTURE_DIR` | Unset | Dedicated pod-local directory. The Kubernetes mount is `/var/run/matchid/bulk-capture`. |
| `BACKEND_BULK_CAPTURE_RATIO` | `0` | Probability per CSV envelope, between 0 and 1. |
| `BACKEND_BULK_CAPTURE_MAX_BYTES` | `33554432` | Total NDJSON bytes per pod, up to 64 MiB. The oldest segments are evicted. |
| `BACKEND_BULK_CAPTURE_SEGMENT_BYTES` | `1048576` | Rotation size, limited by the total-byte cap. |
| `BACKEND_BULK_CAPTURE_ENVELOPE_BYTES` | `131072` | Maximum size of one fully encoded record, limited by the segment size and capped at 256 KiB. |
| `BACKEND_BULK_CAPTURE_TTL_S` | `604800` | Segment lifetime in seconds from creation. |

Limits accept positive integers, with a 512-byte minimum for the total and
segment limits. Invalid values use the defaults. The writer
creates mode-`0600` segments and retains up to 4096 per pod. Rotation and the
30-second maintenance tick seal segments for export. The writer checks expiry
on each append and maintenance tick. A pod replacement removes the
`emptyDir`. If the backend process restarts inside the pod, it discards the
previous process's unfinished segment. Use a directory owned by one backend
process.

The CSV producer selects envelopes before collecting capture metadata. A busy
worker skips a selected envelope when another capture or stats write is pending.
The worker reuses the serialized NDJSON from the Elasticsearch transport and
checks the encoded size before assembling the record. Write failures and
oversized samples leave the matching response unaffected.

Version 2 NDJSON has two record types.

- `capture` stores the exact NDJSON request in `body`, the UTC completion time,
  engine label, engine call wall time, item count, and per-item took and status.
  Results include the hit total and relation, returned hit count, timeout flag,
  and failed shard count when supplied. `requestedOptions` holds allowlisted
  job and row options. `queryShape` and `effective` describe the emitted
  clauses. The upload's `estimatedLineBreaks` includes header and quoted-field
  line breaks and counts CR and LF separately. It is unsuitable for exact
  job-size comparisons. Older queued chunks may lack some options.
- `stats` holds cumulative, content-free counts per process series. It records
  eligible envelopes, probability-selected samples, busy skips, oversize drops,
  engine failures, successful capture writes and write errors.
  Engine failures cover all eligible calls, including calls outside the sample.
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

Use `--delete` to remove exported segments after the local file and its
parent directory have been synced. Each pod verifies the name, size and SHA-256
of each segment before unlinking it. A concurrent retention pass can make a
segment unavailable. Verification failures remove the partial local file, and
deletion failures retain the verified local file. Start Node with stream
debugging and inspector options disabled.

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
