#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
rendered="$(mktemp)"
trap 'rm -f "$rendered"' EXIT

kubectl kustomize "$repo_root/deploy/k8s/overlays/prod" > "$rendered"
restore_job="$repo_root/deploy/k8s/overlays/prod/elasticsearch-restore.job.yaml"

grep -Fq 'namespace: matchid-prod' "$rendered"
grep -Fq 'host: deces.matchid.io' "$rendered"
grep -Fq 'value: deces.matchid.io' "$rendered"
grep -Fq 'value: https://deces.matchid.io' "$rendered"
grep -Fq 'name: deces-backend-secrets' "$rendered"
grep -Fq 'secretName: deces-backend-userdb' "$rendered"
grep -Fq 'mountPath: /run/secrets/deces-backend/userDB.json' "$rendered"
grep -Fq 'bash "$script" --init' "$repo_root/deploy/k8s/README.md"
if grep -Eq '`(packages/deces-backend/scripts/)?export-bulk-window\.sh ' "$repo_root/deploy/k8s/README.md"; then
  echo "Invoke the capture wrapper with bash" >&2
  exit 1
fi
cutoff=$(awk '
  $3 == "BACKEND_CAPTURE_UNTIL" {
    getline
    if (NF != 2 || $1 != "value:") { print "invalid"; next }
    if ($2 ~ /^"[^"]*"$/) $2 = substr($2, 2, length($2) - 2)
    print $2
  }
' "$rendered")
if [[ $cutoff != 1970-01-01T00:00:00Z ]]; then
  reference=${CAPTURE_REFERENCE_EPOCH:-$(date -u +%s)}
  if ! [[ $reference =~ ^[0-9]+$ && $cutoff =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] ||
     ! deadline=$(date -u -d "$cutoff" +%s 2>/dev/null) ||
     [[ $(date -u -d "@$deadline" +%FT%TZ) != "$cutoff" ]] ||
     (( deadline > reference + 26 * 3600 )); then
    echo "Invalid capture cutoff" >&2
    exit 1
  fi
fi
awk '
  /^---$/ { backend=0 }
  /^  name: deces-backend$/ { backend=1 }
  backend && $3 == "BACKEND_BULK_CAPTURE_DIR" { getline; dir+=($2 == "/var/run/matchid/bulk-capture") }
  backend && $3 == "BACKEND_BULK_CAPTURE_RATIO" { getline; ratio+=($2 == "\"1\"") }
  backend && $3 == "BACKEND_SEARCH_CAPTURE_RATIO" { getline; search+=($2 == "\"1\"") }
  backend && $3 == "BACKEND_BULK_CAPTURE_ENVELOPE_BYTES" { getline; envelope+=($2 == "\"262144\"") }
  backend && $2 == "mountPath:" && $3 == "/var/run/matchid/bulk-capture" { getline; mount+=($2 == "bulk-capture") }
  backend && $1 == "sizeLimit:" && $2 == "64Mi" { getline; volume+=($2 == "bulk-capture") }
  END { exit !(dir == 1 && ratio == 1 && search == 1 && envelope == 1 && mount == 1 && volume == 1) }
' "$rendered" || { echo "Invalid production bulk capture window" >&2; exit 1; }
grep -Fq 'k8s.scaleway.com/pool-name: matchid' "$rendered"
grep -Fq 'name: matchid-log-forwarder' "$rendered"
grep -Fq 'Path              /var/log/containers/*_matchid-prod_*.log' "$rendered"
grep -Fq 'Record service.name deces-matchid-prod' "$rendered"
grep -Fq 'Record environment prod' "$rendered"
grep -Fq 'Record k8s.namespace.name matchid-prod' "$rendered"
grep -Fq 'Host              log-api.eu.newrelic.com' "$rendered"
if grep -Fxq '  name: elasticsearch-restore' "$rendered"; then
  echo "The prod runtime overlay must leave elasticsearch-restore to Release Prod" >&2
  exit 1
fi
grep -Fq 'name: elasticsearch-restore' "$restore_job"
grep -Fq 'name: SNAPSHOT_NAME' "$restore_job"
grep -Fq 'name: FORCE_RESTORE' "$restore_job"
grep -Fq 'value: .matchid-restore-state' "$restore_job"
grep -Fq 'rename_pattern' "$restore_job"
grep -Fq '_aliases' "$restore_job"
grep -Fq 'wait_for_status=green' "$restore_job"
grep -Fq 'value: -Xms3g -Xmx3g' "$rendered"
if awk '
  /^---$/ { in_es=0; kind=""; in_limits=0; next }
  $1 == "kind:" { kind=$2; next }
  $1 == "name:" && kind == "StatefulSet" && $2 == "elasticsearch" { in_es=1 }
  in_es && $1 == "limits:" { in_limits=1; next }
  in_es && $1 == "requests:" { in_limits=0 }
  in_es && in_limits && $1 == "memory:" && $2 == "10Gi" { found=1 }
  END { exit(found ? 0 : 1) }
' "$rendered"; then
  :
else
  echo "prod Elasticsearch memory limit must be 10Gi in the elasticsearch StatefulSet" >&2
  exit 1
fi
grep -Fq 'prune_stale_indices' "$restore_job"
if grep -Fq 'XDELETE "$ES_URL/$ES_INDEX"' "$restore_job"; then
  echo "restore must not delete the live ES_INDEX before restoring a replacement" >&2
  exit 1
fi
grep -Fq 'name: STORAGE_ACCESS_KEY' "$rendered"
grep -Fq 'name: STORAGE_SECRET_KEY' "$rendered"
grep -Fq 'value: fichier-des-personnes-decedees-elasticsearch' "$restore_job"
grep -Fq '\"readonly\":true' "$restore_job"
grep -Fq 'storage: 45Gi' "$rendered"
grep -Fq 'ELASTICSEARCH_PVC_STORAGE: 60Gi' "$repo_root/.github/workflows/release-prod.yml"
grep -Fq 'name: Ensure prod Elasticsearch PVC capacity' "$repo_root/.github/workflows/release-prod.yml"
awk '
  $1 == "kind:" { kind=$2 }
  $1 == "name:" && $2 == "redis" && kind == "StatefulSet" { found=1 }
  END { exit(found ? 0 : 1) }
' "$rendered" || {
  echo "prod Redis must render as a StatefulSet" >&2
  exit 1
}
if awk '
  $1 == "kind:" { kind=$2 }
  $1 == "name:" && $2 == "redis" && kind == "Deployment" { found=1 }
  END { exit(found ? 0 : 1) }
' "$rendered"; then
  echo "prod Redis must not render as a Deployment" >&2
  exit 1
fi
grep -Fq 'volumeClaimTemplates:' "$rendered"
grep -Fq 'name: redis-data' "$rendered"
grep -Fq 'claimName: deces-backend-data' "$rendered"
grep -Fq 'name: deces-backend-data' "$rendered"
grep -Fq 'name: restore-proofs' "$rendered"
grep -Fq 'name: backup-proofs' "$rendered"
grep -Fq 'name: deces-proofs-storage' "$rendered"
grep -Fq 'name: PROOFS_BUCKET' "$rendered"
grep -Fq 'name: PROOFS_GIT_BRANCH' "$rendered"
grep -Fq 'name: RCLONE_CONFIG_S3_ACCESS_KEY_ID' "$rendered"
grep -Fq 'name: RCLONE_CONFIG_S3_SECRET_ACCESS_KEY' "$rendered"
grep -Fq 'in_progress=/data/proofs/.k8s-restore-in-progress' "$rendered"
grep -Fq 'rclone copy "$source" /data/proofs --checksum --fast-list' "$rendered"
grep -Fq 'mv -f "$marker.tmp" "$marker"' "$rendered"
grep -Fq 'local proofs JSON already present; skipping initial bucket restore' "$rendered"
grep -Fq 'rclone copy /data/proofs "$target"' "$rendered"
grep -Fq 'no proofs JSON restored from $source' "$rendered"
grep -Fq 'Smoke proofs storage' "$repo_root/.github/workflows/release-prod.yml"
grep -Fq 'opendirSync(path)' "$repo_root/.github/workflows/release-prod.yml"
grep -Fq 'Found a readable proof JSON file' "$repo_root/.github/workflows/release-prod.yml"
grep -Fq 'readOnlyRootFilesystem: true' "$rendered"
grep -Eq 'image: matchid/deces-ui:[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{6}$' "$rendered"
grep -Fq 'mountPath: /tmp' "$rendered"
grep -Fq 'fsGroup: 65532' "$rendered"
