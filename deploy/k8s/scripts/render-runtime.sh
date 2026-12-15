#!/usr/bin/env bash
set -euo pipefail

k8s_dir=${4:-$(cd -- "$(dirname -- "$0")/.." && pwd)}
overlay=$1
backend_version=$2
ui_version=$3

for version in "$backend_version" "$ui_version"; do
  if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{6}$ ]]; then
    echo "Expected a content version, got '${version}'" >&2
    exit 1
  fi
done

work_dir=$(mktemp -d "${TMPDIR:-$PWD}/matchid-k8s.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT
cp -R "$k8s_dir/base" "$k8s_dir/overlays" "$work_dir/"
overlay_dir="$work_dir/overlays/$overlay"
cat >> "$overlay_dir/kustomization.yaml" <<EOF
images:
  - name: matchid/deces-backend
    newTag: $backend_version
  - name: matchid/deces-ui
    newTag: $ui_version
EOF
kubectl kustomize "$overlay_dir"
