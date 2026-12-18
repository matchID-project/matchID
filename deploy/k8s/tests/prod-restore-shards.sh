#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$here/.work-shards.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
awk '/^              set -eu$/ { script=1 } script {print substr($0,15)}' \
  "$here/../overlays/prod/elasticsearch-restore.job.yaml" > job
cat > curl <<'EOF'
#!/bin/sh
set -eu
case "$*" in
  *'/_restore?'*)
    printf '%s\n%s' "$RESPONSE" "$STATUS" ;;
  *'/_count?'*) printf '{"count":20,"_shards":%s}' "$COUNTERS" ;;
  *'deces-test/_count') echo "{\"count\":$REUSE}" ;;
  *'deces/_count') echo '{"count":20}' ;;
  *'-XPOST '*'/_aliases'*) touch switched ;;
  *'-XPUT '*'/_doc/'*) touch marked ;;
esac
EOF
chmod +x curl
export PATH="$work:$PATH" ES_INDEX=deces SNAPSHOT_NAME=test ES_URL=http://fixture
export REPOSITORY_NAME=test REPOSITORY_BUCKET=test FORCE_RESTORE=true RESTORE_MARKER_INDEX=marker
export COUNTERS='{"total":2,"successful":2,"failed":0}' REUSE=0 STATUS=200
export RESPONSE='{"snapshot":{"indices":["deces-test"],"shards":{"total":2,"successful":1,"failed":1}}}'
reject() {
  if sh job >log 2>&1; then exit 1; fi
  [[ ! -e switched && ! -e marked ]]
}
reject
grep -q 'restore failed (HTTP 200)' log
STATUS=500 RESPONSE='{"error":{"type":"snapshot_restore_exception","reason":"private"}}' reject
grep -q 'HTTP 500.*snapshot_restore_exception' log
if grep -q private log; then exit 1; fi
REUSE=10 COUNTERS='{"total":2,"successful":1,"failed":1}' reject
grep -q 'incomplete shards' log
RESPONSE="{\"snapshot\":{\"indices\":[\"deces-test\"],\"shards\":$COUNTERS}}" sh job >log 2>&1
[[ -e switched && -e marked ]]
echo 'Production restore and retry reject partial shards before switching or marking'
