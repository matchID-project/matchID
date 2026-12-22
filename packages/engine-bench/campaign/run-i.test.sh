#!/usr/bin/env bash
# run-i.test.sh — offline tests for Run I runner, bootstrap, collector and expected contract.
set -euo pipefail
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
CACHE=${BENCH_CACHE:-$(node "$B/../chemins.mjs" --cache)}
W=$(mktemp -d "$CACHE/run-i-test.XXXXXX")
trap 'rm -rf "$W"' EXIT

pass=0 fail=0
ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
fail() { printf 'FAIL %s\n' "$1" >&2; fail=$((fail + 1)); }
# Stray-/tmp check on a log file: the test cache prefix ($CACHE, which may
# itself sit under /tmp in a container) is stripped literally (index/substr,
# no regex on the path) before the unchanged /tmp pattern runs, so paths
# under the cache stay legitimate while any other /tmp path still fails.
no_stray_tmp() {
  local contenu
  contenu=$(awk -v c="$CACHE" '{ if (c == "") { print; next } out = ""; while ((i = index($0, c)) > 0) { out = out substr($0, 1, i - 1); $0 = substr($0, i + length(c)) } print out $0 }' "$1")
  grep -qE '(^|[[:space:]])/tmp(/|$)' <<<"$contenu"
}

for s in run-i.sh run-b.sh run-g.sh bootstrap.sh collect.sh bundle.sh; do
  bash -n "$B/$s" && ok "syntax $s" || fail "syntax $s"
done

# 1. run-i.sh --dry-run
mkdir -p "$W/in" "$W/out" "$W/run"
if BENCH_IN="$W/in" BENCH_OUT="$W/out" BENCH_RUN="$W/run" bash "$B/run-i.sh" --dry-run > "$W/dry.log" 2>&1; then
  if grep -q 'phase ingest' "$W/dry.log" && grep -q 'phase parity-P1-es' "$W/dry.log" \
     && grep -q 'phase parity-P1-surch' "$W/dry.log" \
     && ! grep -qE 'cpu-P|h-throughput|h-msearch|surch-restore' "$W/dry.log" \
     && grep -q 'timeout 3600s' "$W/dry.log" \
     && ! no_stray_tmp "$W/dry.log"; then
    ok "run-i.sh --dry-run runs only ingest + parity without /tmp"
  else
    fail "run-i.sh --dry-run unexpected phases ($(cat "$W/dry.log"))"
  fi
else
  fail "run-i.sh --dry-run failed"
fi

# 2. run-i.sh --check-expected
if BENCH_IN="$W/in" BENCH_OUT="$W/out" BENCH_RUN="$W/run" bash "$B/run-i.sh" --check-expected >/dev/null 2>&1; then
  fail "check-expected should fail on empty out"
else
  ok "check-expected fails on empty out"
fi
mkdir -p "$W/out2"
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  printf '{}' > "$W/out2/$line"
done < "$B/expected-files-i.txt"
if BENCH_IN="$W/in" BENCH_OUT="$W/out2" BENCH_RUN="$W/run" bash "$B/run-i.sh" --check-expected >/dev/null 2>&1; then
  ok "check-expected passes when all expected Run I files exist"
else
  fail "check-expected failed when all files exist"
fi

# 3. bootstrap.sh --dry-run with VM_ROLE=i
if BENCH_ROOT="$W/root" VM_ROLE=i S3_PREFIX=campaign-v1-i bash "$B/bootstrap.sh" --dry-run > "$W/boot-i.log" 2>&1; then
  if grep -q 'VM_ROLE=i' "$W/boot-i.log" && grep -q 'budget=9000s' "$W/boot-i.log" \
     && grep -q 'run-i.sh' "$W/boot-i.log" && grep -q 'bootstrap-trusted/stop.sh' "$W/boot-i.log" \
     && ! no_stray_tmp "$W/boot-i.log"; then
    ok "bootstrap.sh --dry-run role i"
  else
    fail "bootstrap.sh --dry-run role i output mismatch"
  fi
else
  fail "bootstrap.sh --dry-run role i failed"
fi

# 4. collect.sh i local DONE fixture
mkdir -p "$W/bucket/results/i" "$W/src" "$W/collected"
printf '{"schema":"campaign-v1/i-parity"}\n' > "$W/src/i-parity.json"
tar --zstd -cf "$W/bucket/results/i/i-test-run.tar.zst" -C "$W/src" .
(cd "$W/bucket/results/i" && sha256sum i-test-run.tar.zst > i-test-run.tar.zst.sha256)
sha=$(awk '{print $1}' "$W/bucket/results/i/i-test-run.tar.zst.sha256")
bytes=$(stat -c %s "$W/bucket/results/i/i-test-run.tar.zst")
jq -nc --arg file "i-test-run.tar.zst" --arg sha "$sha" --argjson bytes "$bytes" \
  '{marker:"DONE", role:"i", runId:"i-test-run", at:"2026-12-16T02:00:00Z", host:"bench-engine-2026-12-i",
    archive:{file:$file, sha256:$sha, bytes:$bytes}}' > "$W/bucket/results/i/DONE.json"
if RETRY_BASE_S=1 bash "$B/collect.sh" i --source "local:$W/bucket" --once \
   --since "2026-12-16T01:00:00Z" --expect-host "bench-engine-2026-12-i" \
   --out "$W/collected" > "$W/collect-i.log" 2>&1; then
  if grep -q 'Marker: DONE' "$W/collected/i/destroy-order-i.md" \
     && grep -q 'bench-engine-2026-12-i' "$W/collected/i/destroy-order-i.md" \
     && grep -q 'fr-par-1' "$W/collected/i/destroy-order-i.md" \
     && [ -s "$W/collected/i/i-test-run/i-parity.json" ]; then
    ok "collect.sh i collects DONE archive and writes fr-par-1 destroy order"
  else
    fail "collect.sh i destroy order or extracted file missing"
  fi
else
  fail "collect.sh i failed ($(cat "$W/collect-i.log"))"
fi

printf 'run-i.test.sh: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
