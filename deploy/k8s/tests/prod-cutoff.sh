#!/usr/bin/env bash
set -euo pipefail

tests=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
kubectl kustomize "$tests/../overlays/prod" > "$fixture/prod"
# Exercise the real manifest check with a deterministic clock and rendered inputs.
cat > "$fixture/kubectl" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == kustomize ]]
awk '$3 == "BACKEND_CAPTURE_UNTIL" { print; getline; $2 = "\"" ENVIRON["TEST_UNTIL"] "\"" } { print }' "$(dirname "$0")/prod"
STUB
chmod +x "$fixture/kubectl"
export PATH="$fixture:$PATH"
export CAPTURE_REFERENCE_EPOCH=1798761600 # 2027-01-01T00:00:00Z
for until in 1970-01-01T00:00:00Z 2027-01-02T02:00:00Z; do
  TEST_UNTIL="$until" bash "$tests/prod-manifest.sh"
done
failed=0
for until in 2099-01-01T00:00:00Z 2027-01-02T02:00:01Z 2027-01-01T01:00:00.000Z 2027-01-01T01:00:00+00:00 2027-02-30T01:00:00Z '2027-01-01T01:00:00Z extra'; do
  if TEST_UNTIL="$until" bash "$tests/prod-manifest.sh" 2>"$fixture/error"; then
    echo "Unexpected cutoff accepted $until" >&2
    failed=1
  else
    grep -Fxq "Invalid capture cutoff" "$fixture/error"
  fi
done
exit "$failed"
