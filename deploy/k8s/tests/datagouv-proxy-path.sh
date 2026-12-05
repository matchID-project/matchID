#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

# The "Source INSEE" link of a record is built with the DATAGOUV_PROXY_PATH of
# the bundle, while the nginx that answers it reads the same path from its
# runtime environment. When the two disagree the href falls into the SPA
# router and every link shows "Pas de page à l'adresse indiquée" (production
# incident of 2026-12-04).
evaluated="$(make -s -C "$repo_root" --no-print-directory datagouv-proxy-path)"
runtime="$(sed -n 's/^[[:space:]]*DATAGOUV_PROXY_PATH:[[:space:]]*"\([^"]*\)"$/\1/p' \
  "$repo_root/deploy/k8s/base/deces-ui.configmap.yaml")"

if [ -z "$runtime" ]; then
  echo "the deces-ui configmap does not set DATAGOUV_PROXY_PATH" >&2
  exit 1
fi

if [ "$evaluated" != "$runtime" ]; then
  echo "make evaluates DATAGOUV_PROXY_PATH as '${evaluated}' from the repository root" >&2
  echo "but the deces-ui configmap sets '${runtime}': the bundle and the nginx disagree" >&2
  exit 1
fi

# A second definition anywhere in the Makefile set re-opens the divergence:
# the backend Makefile carried one and, being included after the frontend one,
# it won every build started from the root.
definitions="$(grep -rnE '^[[:space:]]*(export[[:space:]]+)?DATAGOUV_PROXY_PATH[[:space:]]*[:+?]?=' \
  $(find "$repo_root" -name Makefile -not -path '*/node_modules/*' -not -path '*/.git/*'))"
unexpected="$(printf '%s\n' "$definitions" \
  | grep -v "^${repo_root}/packages/deces-ui/Makefile:" | grep -v '^$' || true)"

if [ -n "$unexpected" ]; then
  echo "DATAGOUV_PROXY_PATH must only be defined in packages/deces-ui/Makefile:" >&2
  echo "$unexpected" >&2
  exit 1
fi

# ... and that single definition is what the bundle build receives.
if ! grep -Fq 'DATAGOUV_PROXY_PATH: ${DATAGOUV_PROXY_PATH}' \
    "$repo_root/packages/deces-ui/docker-compose-build.yml"; then
  echo "packages/deces-ui/docker-compose-build.yml no longer forwards DATAGOUV_PROXY_PATH to rollup" >&2
  exit 1
fi

echo "DATAGOUV_PROXY_PATH '${evaluated}' is defined once and equals the runtime value"
