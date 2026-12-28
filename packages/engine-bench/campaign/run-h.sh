#!/usr/bin/env bash
# Run H uses Run G's ingest and CPU measurement with additional P1 legs.
set -euo pipefail
export RUN_H=1
export RUN_MAX_S=${RUN_MAX_S:-12000}
export S3_PREFIX=${S3_PREFIX:-campaign-v1-h}
export G_BUDGET_S=${G_BUDGET_S:-600}
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/run-g.sh" "$@"
