#!/usr/bin/env bash
# run-j.test.sh — offline tests for Run J runner, bootstrap, collector, SURCH_PHASE_METRICS guard and expected contract.
set -euo pipefail
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
CACHE=${BENCH_CACHE:-$(node "$B/../chemins.mjs" --cache)}
W=$(mktemp -d "$CACHE/run-j-test.XXXXXX")
trap 'rm -rf "$W"' EXIT

pass=0 fail=0
ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
fail() { printf 'FAIL %s\n' "$1" >&2; fail=$((fail + 1)); }

for s in run-j.sh run-b.sh run-g.sh h-runner.sh bootstrap.sh collect.sh bundle.sh; do
  bash -n "$B/$s" && ok "syntax $s" || fail "syntax $s"
done

# 1. run-j.sh --dry-run
mkdir -p "$W/in" "$W/out" "$W/run"
if BENCH_IN="$W/in" BENCH_OUT="$W/out" BENCH_RUN="$W/run" SURCH_PHASE_METRICS=1 bash "$B/run-j.sh" --dry-run > "$W/dry.log" 2>&1; then
  if grep -q 'phase ingest' "$W/dry.log" \
     && grep -q 'cpu-P1-es' "$W/dry.log" \
     && grep -q 'cpu-P1-surch' "$W/dry.log" \
     && grep -q 'cpu-P2-es' "$W/dry.log" \
     && grep -q 'cpu-P2-surch' "$W/dry.log" \
     && grep -q 'cpu-P3-surch' "$W/dry.log" \
     && grep -q 'cpu-P1t-surch' "$W/dry.log" \
     && grep -q 'DRY P1-es: ES-reference parity, msearch batches of 50' "$W/dry.log" \
     && grep -q 'phase parity-P1-es' "$W/dry.log" \
     && grep -q 'phase parity-P1-surch' "$W/dry.log" \
     && grep -q 'SURCH_PHASE_METRICS' "$W/dry.log" \
     && ! grep -q 'surch-restore' "$W/dry.log" \
     && ! grep -qE '(^|[[:space:]])/tmp(/|$)' "$W/dry.log"; then
    ok "run-j.sh --dry-run covers ingest, CPU/msearch/throughput, parity and strips SURCH_PHASE_METRICS without /tmp"
  else
    fail "run-j.sh --dry-run unexpected output ($(cat "$W/dry.log"))"
  fi
else
  fail "run-j.sh --dry-run failed ($(cat "$W/dry.log"))"
fi

# 2. run-j.sh rejects SURCH_PHASE_METRICS in manifest
mkdir -p "$W/in-pm" "$W/out-pm" "$W/run-pm"
printf '{"surch":{"env":{"status":"confirmed","values":{"SURCH_PHASE_METRICS":"1"}}}}\n' > "$W/in-pm/manifest.json"
if BENCH_IN="$W/in-pm" BENCH_OUT="$W/out-pm" BENCH_RUN="$W/run-pm" bash "$B/run-j.sh" --dry-run > "$W/pm.log" 2>&1; then
  fail "run-j.sh must reject SURCH_PHASE_METRICS in manifest"
else
  if grep -q 'SURCH_PHASE_METRICS' "$W/pm.log"; then
    ok "run-j.sh rejects SURCH_PHASE_METRICS in manifest"
  else
    fail "run-j.sh failed for unexpected reason ($(cat "$W/pm.log"))"
  fi
fi

# 3. run-j.sh --check-expected
if BENCH_IN="$W/in" BENCH_OUT="$W/out" BENCH_RUN="$W/run" bash "$B/run-j.sh" --check-expected >/dev/null 2>&1; then
  fail "check-expected should fail on empty out"
else
  ok "check-expected fails on empty out"
fi
mkdir -p "$W/out2"
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  printf '{}' > "$W/out2/$line"
done < "$B/expected-files-j.txt"
if BENCH_IN="$W/in" BENCH_OUT="$W/out2" BENCH_RUN="$W/run" bash "$B/run-j.sh" --check-expected >/dev/null 2>&1; then
  ok "check-expected passes when all expected Run J files exist"
else
  fail "check-expected failed when all files exist"
fi

# 4. bootstrap.sh --dry-run with VM_ROLE=j
if BENCH_ROOT="$W/root" VM_ROLE=j S3_PREFIX=campaign-v1-j bash "$B/bootstrap.sh" --dry-run > "$W/boot-j.log" 2>&1; then
  if grep -q 'VM_ROLE=j' "$W/boot-j.log" && grep -q 'budget=9600s' "$W/boot-j.log" \
     && grep -q 'run-j.sh' "$W/boot-j.log" && grep -q 'bootstrap-trusted/stop.sh' "$W/boot-j.log" \
     && ! grep -qE '(^|[[:space:]])/tmp(/|$)' "$W/boot-j.log"; then
    ok "bootstrap.sh --dry-run role j"
  else
    fail "bootstrap.sh --dry-run role j output mismatch"
  fi
else
  fail "bootstrap.sh --dry-run role j failed"
fi

# 5. collect.sh j local DONE fixture
mkdir -p "$W/bucket/results/j" "$W/src" "$W/collected"
printf '{"schema":"campaign-v1/j-parity"}\n' > "$W/src/j-parity.json"
tar --zstd -cf "$W/bucket/results/j/j-test-run.tar.zst" -C "$W/src" .
(cd "$W/bucket/results/j" && sha256sum j-test-run.tar.zst > j-test-run.tar.zst.sha256)
sha=$(awk '{print $1}' "$W/bucket/results/j/j-test-run.tar.zst.sha256")
bytes=$(stat -c %s "$W/bucket/results/j/j-test-run.tar.zst")
jq -nc --arg file "j-test-run.tar.zst" --arg sha "$sha" --argjson bytes "$bytes" \
  '{marker:"DONE", role:"j", runId:"j-test-run", at:"2026-12-16T18:00:00Z", host:"bench-engine-2026-12-j",
    archive:{file:$file, sha256:$sha, bytes:$bytes}}' > "$W/bucket/results/j/DONE.json"
if RETRY_BASE_S=1 bash "$B/collect.sh" j --source "local:$W/bucket" --once \
   --since "2026-12-16T17:00:00Z" --expect-host "bench-engine-2026-12-j" \
   --out "$W/collected" > "$W/collect-j.log" 2>&1; then
  if grep -q 'Marker: DONE' "$W/collected/j/destroy-order-j.md" \
     && grep -q 'bench-engine-2026-12-j' "$W/collected/j/destroy-order-j.md" \
     && grep -q 'fr-par-1' "$W/collected/j/destroy-order-j.md" \
     && [ -s "$W/collected/j/j-test-run/j-parity.json" ]; then
    ok "collect.sh j collects DONE archive and writes fr-par-1 destroy order"
  else
    fail "collect.sh j destroy order or extracted file missing"
  fi
else
  fail "collect.sh j failed ($(cat "$W/collect-j.log"))"
fi

# h_init/h_clean must run for role j (review run J P1: a corrupted h_init aborted the VM before ingest).
mkdir -p "$W/hinit/run" "$W/hinit/out" "$W/hinit/bin" "$W/hinit/cwd"
cat > "$W/hinit/bin/h-legs.mjs" <<'STUB'
import { writeFileSync } from "node:fs";
const [cmd, arg] = process.argv.slice(2);
if (cmd === "check") console.log(292);
else if (cmd === "key") writeFileSync(arg + "/parity.key", "k", { mode: 0o600 });
STUB
printf '{}\n' > "$W/hinit/g.ndjson"; printf '{}\n' > "$W/hinit/x.ndjson"
if (cd "$W/hinit/cwd" && RUN="$W/hinit/run" OUT="$W/hinit/out" G_DIR="$W/hinit/bin" G_ROLE=j IN=/nonexistent  G_BODIES_FILE="$W/hinit/g.ndjson" H_EXTRA_BODIES_FILE="$W/hinit/x.ndjson" bash -c '
  set -Eeuo pipefail
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }
  source "$1/h-runner.sh"
  h_init
  [ "$H_PREFIX" = j ] && [[ "$H_PRIVATE_DIR" == "$RUN"/h-parity.* ]] && [ -s "$H_PRIVATE_DIR/parity.key" ] && [ -e "$OUT/j-msearch.jsonl" ]
  h_clean
  [ -z "$H_PRIVATE_DIR" ] && [ -z "$(ls -A "$RUN")" ] && [ ! -e parity.key ]
' _ "$B") > "$W/hinit.log" 2>&1; then
  ok "h_init/h_clean for role j: private key under RUN, j-msearch.jsonl created, private dir removed"
else
  fail "h_init/h_clean for role j ($(cat "$W/hinit.log"))"
fi

# 6. Run M variant (RUN_J_VARIANT=m): dry-run, expected files, invalid guard, shred cleanup
mkdir -p "$W/in-m" "$W/out-m" "$W/run-m"
if BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m" BENCH_RUN="$W/run-m" RUN_J_VARIANT=m bash "$B/run-j.sh" --dry-run > "$W/dry-m.log" 2>&1; then
  if grep -q 'phase replay-es' "$W/dry-m.log" \
     && grep -q 'phase replay-surch-baseline' "$W/dry-m.log" \
     && grep -q 'phase replay-surch-candidate' "$W/dry-m.log" \
     && grep -q 'R1a,R1b,R2x1,R2x4,R3' "$W/dry-m.log" \
     && grep -q 'REPLAY_KEY_HEX' "$W/dry-m.log" \
     && grep -q 'shred' "$W/dry-m.log" \
     && grep -q 'summary.json' "$W/dry-m.log" \
     && ! grep -qE '(^|[[:space:]])/tmp(/|$)' "$W/dry-m.log"; then
    ok "run-j.sh RUN_J_VARIANT=m --dry-run covers 3 engines, workloads, key/shred, summary without /tmp"
  else
    fail "run-j.sh RUN_J_VARIANT=m --dry-run unexpected output ($(cat "$W/dry-m.log"))"
  fi
else
  fail "run-j.sh RUN_J_VARIANT=m --dry-run failed ($(cat "$W/dry-m.log"))"
fi

if BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m" BENCH_RUN="$W/run-m" RUN_J_VARIANT=z bash "$B/run-j.sh" --dry-run >/dev/null 2>&1; then
  fail "run-j.sh must reject invalid RUN_J_VARIANT=z"
else
  ok "run-j.sh rejects invalid RUN_J_VARIANT"
fi

mkdir -p "$W/out-m2"
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  printf '{}' > "$W/out-m2/$line"
done < "$B/expected-files-m.txt"
if BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m2" BENCH_RUN="$W/run-m" RUN_J_VARIANT=m bash "$B/run-j.sh" --check-expected >/dev/null 2>&1; then
  ok "check-expected passes when all expected Run M files exist"
else
  fail "check-expected failed for Run M"
fi

# M2: m_init_tmpfs must die when target directory is not a writable tmpfs (no disk fallback).
mkdir -p "$W/not-tmpfs" "$W/run-m-tmpfs"
if bash -c '
  set -Eeuo pipefail
  die() { echo "DIE: $*" >&2; exit 42; }
  RUN=$2
  M_TMPFS_DIR=$3
  eval "$(sed -n "/^m_init_tmpfs()/,/^}/p" "$1/run-j.sh")"
  m_init_tmpfs
' _ "$B" "$W/run-m-tmpfs" "$W/not-tmpfs" > "$W/m2.log" 2>&1; then
  fail "M2: m_init_tmpfs must refuse non-tmpfs directory"
else
  if grep -q 'DIE: Run M requires a writable tmpfs' "$W/m2.log" \
     && [ -z "$(ls -A "$W/run-m-tmpfs")" ] \
     && [ -z "$(ls -A "$W/not-tmpfs")" ]; then
    ok "M2: m_init_tmpfs refuses non-tmpfs directory with zero disk fallback"
  else
    fail "M2: unexpected output or files written ($(cat "$W/m2.log"))"
  fi
fi

printf 'run-j.test.sh: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
