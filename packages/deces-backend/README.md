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

CSV bulk matching can sample successful `_msearch` calls for engine benchmarks.
Capture is off by default. Configure the same values on all backend replicas
when collecting a sample.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `BACKEND_BULK_CAPTURE_RATIO` | `0` | Probability per envelope, from 0 to 1. An unset, zero or invalid value disables capture. |
| `BACKEND_BULK_CAPTURE_MAX_BYTES` | `33554432` | Total UTF-8 bytes of the stored JSON entries (32 MiB), including the byte-count field. Redis adds list and allocator overhead. |
| `BACKEND_BULK_CAPTURE_MAX_ENTRIES` | `1024` | Maximum number of envelopes in the list. |
| `BACKEND_BULK_CAPTURE_TTL_S` | `604800` | Lifetime of the list in seconds from its first write (seven days). Subsequent writes preserve the expiry. |

The three limits accept positive integers through 2,147,483,647. Invalid limits
use the defaults. The backend writes to `matchid:bulk-msearch:capture:v1` in its
existing Redis database. The list is ordered oldest first. An atomic write evicts
the oldest entries to enforce both caps and skips entries larger than the byte
cap. Each backend process allows one pending capture write. A busy or unavailable
Redis can reduce the realized sample.

Each versioned entry records the UTC completion time, engine label, elapsed
milliseconds, item count, per-item `took`, `hits.total.value`, and `status`,
plus a per-item `queryShape` using the search access-log labels for CSV queries.
The job options include the upload's reported total row count when available,
mapped search field names, the number of unmapped columns, the configured batch
size, the requested chunk size, candidate limit, prune score, recognized date
format, and blocking defaults. A custom date format or blocking threshold is
labeled `custom` when it falls outside the metadata allowlist. Each CSV item's
options record its effective fuzzy setting, result-size range, and allowlisted
blocking settings. Raw upload headers, search cell values, and job identifiers
are excluded from metadata. Missing per-item metrics are `null`. Job metadata
may be absent for chunks already queued before the change.

Replay each captured `body` on both Elasticsearch and surch with the same
envelope boundaries. For array bodies, pass the alternating headers and queries
through the Elasticsearch client's NDJSON serializer. String bodies are
already NDJSON. Compare the two benchmark engines using paired envelopes, and
compare benchmark Elasticsearch with the captured production Elasticsearch
timing and result metrics to check representativeness. The `listBytes` field
tracks the Redis list's serialized size.

From this package directory on an authorized workstation, export the production
list using its Kubernetes context and a new path in private storage.

```bash
node scripts/extract-bulk-capture.mjs --context "$KUBE_CONTEXT" /private/path/bulk-capture.ndjson
```

The script reads Redis through `kubectl exec`, creates the export with mode
`0600`, verifies the record count against Redis, and prints only counts and
bytes. Add `--delete` to delete the verified snapshot. Pause capture on all
replicas before exporting for deletion. The script checks that the list still
matches the export before deleting it and retains the file if deletion cannot
be confirmed.

Treat Redis and workstation copies as personal data. Keep request and Redis
command tracing disabled while collecting the sample. Production Redis runs
with `appendonly yes`, `maxmemory 384mb`, and `maxmemory-policy noeviction`.
Captured entries have the same persistence exposure as BullMQ rows. They
remain in the append-only file until a rewrite removes expired or deleted
entries. At the memory limit, Redis rejects writes that need more memory and
can block BullMQ. Start production collection with
`BACKEND_BULK_CAPTURE_RATIO=0.05` and
`BACKEND_BULK_CAPTURE_MAX_BYTES=16777216` (16 MiB).
[Production Redis configuration](../../deploy/k8s/overlays/prod/redis.prod.yaml)

## Project resources

* [Source code](https://github.com/matchid-project/deces-backend)
* [Issue tracker](https://github.com/matchid-project/deces-backend/issues)

## License

Source code has been published using [LGPL 3.0](https://github.com/matchID-project/deces-backend/blob/dev/LICENCE).

© 2020 Cristian Brokate, DNUM - SDIT
