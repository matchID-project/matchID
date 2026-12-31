#!/usr/bin/env bash
# The prod overlay ships surch, but leaves it stopped and unused by the backend.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

# `annotate --local` only converts the rendered YAML to JSON, without a cluster.
rendered=$(kubectl kustomize "$repo_root/deploy/k8s/overlays/prod" |
  kubectl annotate --local -f - -o json matchid.test/render=1 |
  jq -s '[.[] | if .kind == "List" then .items[] else . end]')

check() {
  if ! jq -e "$2" <<< "$rendered" >/dev/null; then
    echo "prod overlay: $1" >&2
    exit 1
  fi
}

backend='.[] | select(.kind == "Deployment" and .metadata.name == "deces-backend")
  | .spec.template.spec.containers[] | select(.name == "deces-backend") | .env'
surch='.[] | select(.kind == "StatefulSet" and .metadata.name == "surch")'

check 'the copy of searches to surch must be off' \
  "[$backend | .[] | select(.name == \"SURCH_COPY_PERCENT\") | .value] == [\"0\"]"
check 'surch must serve no traffic' \
  "[$backend | .[] | select(.name == \"SURCH_TRAFFIC_PERCENT\") | .value] == [\"0\"]"
check 'the backend must have no surch URL' \
  "[$backend | .[] | select(.name == \"SURCH_BASE_URL\")] == []"
check 'surch must have zero replicas' \
  "[$surch | .spec.replicas] == [0]"
check 'the surch image must be pinned by digest' \
  "[$surch | .spec.template.spec.containers[].image | test(\"^ghcr.io/rhanka/surch@sha256:[0-9a-f]{64}\$\")] == [true]"
check 'surch must have a 2Gi memory limit' \
  "[$surch | .spec.template.spec.containers[].resources.limits.memory] == [\"2Gi\"]"
check 'the surch Service must select the surch pods' \
  "([$surch | .spec.template.metadata.labels[\"app.kubernetes.io/name\"]]
    == [.[] | select(.kind == \"Service\" and .metadata.name == \"surch\") | .spec.selector[\"app.kubernetes.io/name\"]])
    and ([$surch] | length == 1)"

echo 'surch is off in the prod overlay'
