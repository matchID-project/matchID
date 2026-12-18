#!/usr/bin/env bash
# Run from the repository root immediately after full-check. Its .data.sha1
# covers the exact source catalog used for the repository hit/miss decision.
set -euo pipefail
data=$(cat .data.sha1)
[[ $data =~ ^[0-9a-f]{8}$ ]]
snapshot=$(make -s artifact-version-dataprep-snapshot DATA_VERSION_OVERRIDE="$data")
[[ $snapshot =~ ^esdata_([0-9a-f]{8})_([0-9a-f]{8})$ && ${BASH_REMATCH[2]} == "$data" ]]
printf 'snapshot_name=%s\ndataprep_version=%s\ndata_version=%s\n' "$snapshot" "${BASH_REMATCH[1]}" "$data"
