#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT
export APPLY_FIXTURE="$work_dir"
export REAL_KUBECTL="$(command -v kubectl)"
export KUBECONFIG="$work_dir/unused-kubeconfig"
export NAMESPACE=matchid-prod RUNNER_TEMP="$work_dir"
export BACKEND_TOKEN_KEY=fixture BACKEND_TOKEN_PASSWORD=fixture
export SMTP_HOST=fixture SMTP_PORT=2587 SMTP_USER=fixture SMTP_PWD=fixture
export STORAGE_ACCESS_KEY=fixture STORAGE_SECRET_KEY=fixture
export LOG_BUCKET=fixture LOG_STORAGE_ACCESS_KEY=fixture LOG_STORAGE_SECRET_KEY=fixture NEW_RELIC_INGEST_KEY=fixture
export PROOFS_BUCKET=fixture PROOFS_STORAGE_ACCESS_KEY=fixture PROOFS_STORAGE_SECRET_KEY=fixture
export DECES_BACKEND_USERDB_JSON='{"fixture":"fixture"}'

cat > "$work_dir/docker" <<'EOF'
#!/usr/bin/env bash
set -eu
[[ "$*" == 'buildx imagetools inspect matchid/deces-'* ]]
printf '{}\n'
EOF

cat > "$work_dir/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = kustomize ]; then
  exec "$REAL_KUBECTL" "$@"
fi
printf '%s\n' "$*" >> "$APPLY_FIXTURE/calls"
if [ "$1" = -n ]; then
  [[ "$2" == matchid-prod ]]
  shift 2
fi
case "$*" in
  'create secret generic '*)
    printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n' "$4"
    ;;
  'apply -f '*)
    if [ "$3" = - ]; then
      manifest=$(cat)
    else
      manifest=$(cat "$3")
    fi
    if grep -Fxq 'kind: Deployment' <<< "$manifest"; then
      printf '%s\n' "$manifest" > "$APPLY_FIXTURE/runtime.yaml"
    fi
    if grep -Fxq 'kind: Job' <<< "$manifest"; then
      printf '%s\n' "$manifest" >> "$APPLY_FIXTURE/jobs.yaml"
    fi
    ;;
  'get deploy/deces-backend '*) ;;
  'get ds/matchid-log-forwarder'|'get pod elasticsearch-0') exit 1 ;;
  'delete job/elasticsearch-restore '*|'wait --for=delete job/elasticsearch-restore '*|'delete deploy/redis '*) ;;
  *) echo "Unexpected kubectl command: $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$work_dir/docker" "$work_dir/kubectl"
export PATH="$work_dir:$PATH"

make --no-print-directory -C "$repo_root/deploy/k8s" apply-prod
grep -Eq 'image: matchid/deces-backend:[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{6}$' "$work_dir/runtime.yaml"
grep -Eq 'image: matchid/deces-ui:[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{6}$' "$work_dir/runtime.yaml"
if [ -e "$work_dir/jobs.yaml" ] || grep -q 'elasticsearch-restore' "$work_dir/calls"; then
  echo "Manual apply-prod must leave the restore Job and its secret to Release Prod" >&2
  exit 1
fi
echo "Manual apply-prod submitted both pinned Deployments and no restore Job"

cp "$work_dir/runtime.yaml" "$RUNNER_TEMP/matchid-prod-k8s-rendered.yaml"
export DECES_BACKEND_IMAGE_VERSION
DECES_BACKEND_IMAGE_VERSION=$(sed -n 's/^ *image: matchid\/deces-backend://p' "$work_dir/runtime.yaml")
awk '
  /^      - name: Apply runtime or restore job$/ { step=1; next }
  step && /^      - name:/ { exit }
  step && /^        run: \|$/ { commands=1; next }
  commands { print substr($0, 11) }
' "$repo_root/.github/workflows/release-prod.yml" > "$work_dir/apply-release.sh"

cd "$repo_root"
for mode in app_and_data data_only rollback; do
  : > "$work_dir/calls"
  rm -f "$work_dir/jobs.yaml" "$work_dir/runtime.yaml"
  RELEASE_KIND="$mode" bash "$work_dir/apply-release.sh"
  cmp "$work_dir/jobs.yaml" deploy/k8s/overlays/prod/elasticsearch-restore.job.yaml
  grep -Fxq -- '-n matchid-prod apply -f deploy/k8s/overlays/prod/elasticsearch-restore.job.yaml' "$work_dir/calls"
  if [ "$mode" = app_and_data ]; then
    cmp "$work_dir/runtime.yaml" "$RUNNER_TEMP/matchid-prod-k8s-rendered.yaml"
  else
    test ! -e "$work_dir/runtime.yaml"
  fi
  echo "Release Prod ($mode) submitted the restore Job"
done
