#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

deployment_image() {
  awk -v app="$1" '
    /^---$/ { deployment=0; named=0; containers=0; image="" }
    /^kind: Deployment$/ { deployment=1 }
    deployment && /^  name: / { named=($2 == app) }
    named && /^      [^ -].*:/ { containers=($1 == "containers:"); image="" }
    containers && /^      - / { image="" }
    containers && $1 == "image:" { image=$2 }
    containers && /^        name: / && $2 == app { print image }
  '
}

assert_image() {
  local app=$1 expected=$2 actual
  actual=$(deployment_image "$app")
  if [[ "$actual" != "$expected" ]]; then
    echo "Expected $app Deployment image $expected, got '$actual'" >&2
    return 1
  fi
  printf '%s\n' "$actual"
}

prod=$(kubectl kustomize "$repo_root/deploy/k8s/overlays/prod")
for app in deces-backend deces-ui; do
  version=$(make --no-print-directory -s -C "$repo_root" "artifact-version-$app" GIT_BRANCH=master)
  assert_image "$app" "matchid/$app:$version" <<< "$prod"
done

poc=$(kubectl kustomize "$repo_root/deploy/k8s/overlays/poc")
assert_image deces-backend matchid/deces-backend:latest <<< "$poc"
