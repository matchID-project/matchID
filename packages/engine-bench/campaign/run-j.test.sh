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
     && grep -q 'REPLAY_KEY_WAITING' "$W/dry-m.log" \
     && grep -q 'REPLAY_KEY_HEX' "$W/dry-m.log" \
     && grep -q 'shred' "$W/dry-m.log" \
     && grep -q 'summary.json' "$W/dry-m.log" \
     && ! grep -qE '(^|[[:space:]])/tmp(/|$)' "$W/dry-m.log"; then
    ok "run-j.sh RUN_J_VARIANT=m --dry-run covers 3 engines, workloads, key drop/hex/shred, summary without /tmp"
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
  eval "$(sed -n "/^m_assert_tmpfs_path()/,/^}/p" "$1/run-j.sh")"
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

# M3: Key intake helper loader + synthetic sealed pack for testing both key paths & timeout.
M_TEST_SHM=""
if [ -d /dev/shm ] && [ -w /dev/shm ] && [ "$(stat -f -c %T /dev/shm 2>/dev/null || true)" = tmpfs ]; then
  M_TEST_SHM=$(mktemp -d /dev/shm/run-j-m-test.XXXXXX)
  trap 'rm -rf "$W" "$M_TEST_SHM"' EXIT
  m_extract_funcs() {
    for fn in m_shred_file m_shred_dir m_clean m_assert_tmpfs_path m_default_ssh_user m_emit_key_waiting m_wait_for_key m_init_tmpfs m_fetch_and_open; do
      sed -n "/^${fn}()/,/^}/p" "$B/run-j.sh"
    done
  }
  mkdir -p -m 700 "$W/syn-pack"
  printf '{"seq":0,"offsetMs":0,"inFlight":1,"body":""}\n' > "$W/syn-pack/bulk.ndjson"
  printf '' > "$W/syn-pack/interactive.ndjson"
  bsha=$(sha256sum "$W/syn-pack/bulk.ndjson" | awk '{print $1}')
  isha=$(sha256sum "$W/syn-pack/interactive.ndjson" | awk '{print $1}')
  jq -n --arg b "$bsha" --arg i "$isha" '{schema:"m-replay-meta/v1",bulkCount:1,interactiveCount:0,observedMaxInFlight:1,files:{"bulk.ndjson":{sha256:$b,bytes:50},"interactive.ndjson":{sha256:$i,bytes:0}}}' > "$W/syn-pack/meta.json"
  chmod 600 "$W/syn-pack"/*
  node "$B/replay-seal.mjs" seal --pack "$W/syn-pack" --out "$W/syn.sealed" --key-out "$W/syn.key" > "$W/seal.out"
  SYN_PACK_SHA=$(sha256sum "$W/syn.sealed" | awk '{print $1}')
  SYN_KEY_HEX=$(tr -d '[:space:]' < "$W/syn.key")

  # M3a: REPLAY_KEY_HEX path opens synthetic pack, unsets env, shreds key & sealed copy.
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    REASON=
    die() { REASON=${REASON:-"$*"}; printf 'DIE: %s\n' "$*" >&2; exit 43; }
    J_DIR=$B
    M_TMPFS_DIR=$M_TEST_SHM/hex
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    REPLAY_PACK_LOCAL=$W/syn.sealed
    REPLAY_PACK_SHA256=$SYN_PACK_SHA
    REPLAY_KEY_HEX=$SYN_KEY_HEX
    REPLAY_KEY_CONSOLE=$W/no-console
    S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_fetch_and_open
    [ -z "${REPLAY_KEY_HEX:-}" ]
    [ -z "$M_KEY_FILE" ]
    [ -z "$M_SEALED_FILE" ]
    [ -s "$M_PACK_DIR/meta.json" ]
    [ ! -e "$M_TMP_ROOT/replay.key" ]
    [ ! -e "$M_TMP_ROOT/pack.sealed" ]
    m_clean
    [ ! -e "$M_TMP_ROOT" ]
  ) > "$W/m3a.log" 2>&1; then
    ok "M3a: REPLAY_KEY_HEX path opens synthetic pack, unsets key, shreds key/sealed/root"
  else
    fail "M3a: REPLAY_KEY_HEX path failed ($(cat "$W/m3a.log"))"
  fi

  # M3b: SSH drop dir path (REPLAY_KEY_HEX absent) logs REPLAY_KEY_WAITING, enforces 0700, moves key, opens pack, shreds drop.
  DROP_B="$M_TEST_SHM/drop-b"
  (
    sleep 1
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if [ -d "$DROP_B" ]; then
        printf '%s\n' "$SYN_KEY_HEX" > "$DROP_B/replay.key"
        exit 0
      fi
      sleep 0.2
    done
  ) &
  DROP_PID=$!
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    REASON=
    die() { REASON=${REASON:-"$*"}; printf 'DIE: %s\n' "$*" >&2; exit 44; }
    J_DIR=$B
    M_TMPFS_DIR=$M_TEST_SHM/drop-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    unset REPLAY_KEY_HEX || true
    REPLAY_KEY_DROP_DIR=$DROP_B
    REPLAY_KEY_WAIT_S=10
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/fake-console
    REPLAY_PACK_LOCAL=$W/syn.sealed
    REPLAY_PACK_SHA256=$SYN_PACK_SHA
    S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_fetch_and_open
    [ ! -e "$DROP_B" ]
    [ -z "$M_DROP_DIR" ]
    [ -z "$M_KEY_FILE" ]
    [ -z "$M_SEALED_FILE" ]
    [ -s "$M_PACK_DIR/meta.json" ]
    m_clean
    [ ! -e "$M_TMP_ROOT" ]
  ) > "$W/m3b.log" 2>&1; then
    wait "$DROP_PID" || true
    if grep -Fxq "REPLAY_KEY_WAITING path=$DROP_B" "$W/m3b.log" \
       && [ ! -e "$DROP_B" ] \
       && ! grep -q "$SYN_KEY_HEX" "$W/m3b.log"; then
      ok "M3b: SSH drop path emits exact REPLAY_KEY_WAITING, accepts replay.key, opens pack, shreds drop without leaking key"
    else
      fail "M3b: missing REPLAY_KEY_WAITING or drop leaked ($(cat "$W/m3b.log"))"
    fi
  else
    wait "$DROP_PID" || true
    fail "M3b: SSH drop path failed ($(cat "$W/m3b.log"))"
  fi

  # M3c: Invalid format warns without leaking content, then overwritten valid key succeeds.
  DROP_C="$M_TEST_SHM/drop-c"
  FAKE_BAD="zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"
  (
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if [ -d "$DROP_C" ]; then
        printf '%s\n' "$FAKE_BAD" > "$DROP_C/replay.key"
        sleep 0.5
        printf '%s\n' "$SYN_KEY_HEX" > "$DROP_C/replay.key"
        exit 0
      fi
      sleep 0.2
    done
  ) &
  DROP_C_PID=$!
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    REASON=
    die() { REASON=${REASON:-"$*"}; printf 'DIE: %s\n' "$*" >&2; exit 45; }
    J_DIR=$B
    M_TMPFS_DIR=$M_TEST_SHM/drop-c-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    unset REPLAY_KEY_HEX || true
    REPLAY_KEY_DROP_DIR=$DROP_C
    REPLAY_KEY_WAIT_S=10
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    REPLAY_PACK_LOCAL=$W/syn.sealed
    REPLAY_PACK_SHA256=$SYN_PACK_SHA
    S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_fetch_and_open
    [ ! -e "$DROP_C" ]
    [ -s "$M_PACK_DIR/meta.json" ]
    m_clean
  ) > "$W/m3c.log" 2>&1; then
    wait "$DROP_C_PID" || true
    if grep -q 'REPLAY_KEY_INVALID_FORMAT' "$W/m3c.log" \
       && ! grep -q "$FAKE_BAD" "$W/m3c.log" \
       && ! grep -q "$SYN_KEY_HEX" "$W/m3c.log"; then
      ok "M3c: invalid replay.key warns without leaking content, accepts overwritten valid key"
    else
      fail "M3c: warning missing or value leaked ($(cat "$W/m3c.log"))"
    fi
  else
    wait "$DROP_C_PID" || true
    fail "M3c: invalid-then-valid drop failed ($(cat "$W/m3c.log"))"
  fi

  # M3d: Timeout shreds drop dir and dies with REPLAY_KEY_TIMEOUT reason (no pack touched).
  DROP_D="$M_TEST_SHM/drop-d"
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    REASON=
    die() { REASON=${REASON:-"$*"}; printf 'DIE: %s\n' "$*" >&2; exit 46; }
    J_DIR=$B
    M_TMPFS_DIR=$M_TEST_SHM/drop-d-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    unset REPLAY_KEY_HEX || true
    REPLAY_KEY_DROP_DIR=$DROP_D
    REPLAY_KEY_WAIT_S=1
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    REPLAY_PACK_LOCAL=$W/nonexistent.sealed
    S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_fetch_and_open
  ) > "$W/m3d.log" 2>&1; then
    fail "M3d: timeout path must exit non-zero"
  else
    if grep -Fxq "REPLAY_KEY_WAITING path=$DROP_D" "$W/m3d.log" \
       && grep -q 'DIE: REPLAY_KEY_TIMEOUT:' "$W/m3d.log" \
       && [ ! -e "$DROP_D" ]; then
      ok "M3d: key drop timeout logs REPLAY_KEY_WAITING, shreds drop dir, exits with REPLAY_KEY_TIMEOUT"
    else
      fail "M3d: timeout output or cleanup wrong ($(cat "$W/m3d.log"))"
    fi
  fi

  # M3e: Symlink at replay.key is refused and drop dir shredded.
  DROP_E="$M_TEST_SHM/drop-e"
  mkdir -p -m 700 "$DROP_E"
  ln -s "$W/syn.key" "$DROP_E/replay.key"
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    REASON=
    die() { REASON=${REASON:-"$*"}; printf 'DIE: %s\n' "$*" >&2; exit 47; }
    J_DIR=$B
    M_TMPFS_DIR=$M_TEST_SHM/drop-e-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    unset REPLAY_KEY_HEX || true
    REPLAY_KEY_DROP_DIR=$DROP_E
    REPLAY_KEY_WAIT_S=2
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m3e.log" 2>&1; then
    fail "M3e: symlink replay.key must be refused"
  else
    if grep -q 'DIE: REPLAY_KEY_INVALID: symlink refused' "$W/m3e.log" && [ ! -e "$DROP_E" ]; then
      ok "M3e: symlink replay.key refused and drop dir shredded"
    else
      fail "M3e: unexpected symlink output ($(cat "$W/m3e.log"))"
    fi
  fi

  # M3f: Non-tmpfs drop dir refused.
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 48; }
    M_TMPFS_DIR=$M_TEST_SHM/drop-f-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_DROP_DIR= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_WORK_DIR=
    REPLAY_KEY_DROP_DIR=$W/not-tmpfs/drop
    REPLAY_KEY_WAIT_S=1
    eval "$(m_extract_funcs)"
    m_wait_for_key
  ) > "$W/m3f.log" 2>&1; then
    fail "M3f: non-tmpfs drop dir must be refused"
  else
    if grep -q 'DIE: Run M requires a writable tmpfs' "$W/m3f.log" && [ ! -e "$W/not-tmpfs/drop" ]; then
      ok "M3f: non-tmpfs drop dir refused with zero disk writes"
    else
      fail "M3f: unexpected non-tmpfs drop output ($(cat "$W/m3f.log"))"
    fi
  fi

  # M3h: Run M preflight skips backend refs/BACKEND_IMAGE and checks SURCH_BASELINE_IMAGE instead.
  mkdir -p "$W/pf-bin" "$W/pf-in/surch/scripts/bench" "$W/pf-in/surch/scripts/matchid" "$W/pf-in/surch/tests/matchid_compat/deces" "$W/pf-in/oracle" "$W/pf-in/engine-bench/campaign" "$W/pf-out" "$W/pf-run"
  printf '{}\n' > "$W/pf-in/surch/tests/matchid_compat/deces/mapping_real.json"
  printf 'x\n' > "$W/pf-in/corpus.zst"
  printf '//\n' > "$W/pf-in/surch/scripts/bench/deces-backend-load.ts"
  printf '//\n' > "$W/pf-in/surch/scripts/matchid/gen-deces-backend-load.ts"
  printf '#!/bin/sh\nexit 0\n' > "$W/pf-in/oracle/b1_oracle"; chmod +x "$W/pf-in/oracle/b1_oracle"
  printf '#!/bin/sh\nexit 0\n' > "$W/pf-in/engine-bench/stack.sh"
  printf '//\n' > "$W/pf-in/engine-bench/campaign/bulk.mjs"
  printf '//\n' > "$W/pf-in/engine-bench/campaign/temoins-28M.mjs"
  for t in jq curl node zstd tsx; do
    printf '#!/bin/sh\nexit 0\n' > "$W/pf-bin/$t"; chmod +x "$W/pf-bin/$t"
  done
  cat > "$W/pf-bin/docker" <<'DF'
#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  case "$3" in
    es-ok|surch-ok|base-ok|chown-ok) exit 0 ;;
    *) exit 1 ;;
  esac
fi
if [ "$1" = "compose" ]; then exit 0; fi
if [ "$1" = "ps" ]; then exit 0; fi
exit 0
DF
  chmod +x "$W/pf-bin/docker"
  if PATH="$W/pf-bin:$PATH" bash -c '
    set -Eeuo pipefail
    DRY=0 LOCAL=0 ROLE_TAG=j RUN_J_VARIANT=m
    IN=$2 OUT=$3 RUN=$4 SURCH_REPO=$2/surch ENGINE_BENCH=$2/engine-bench B=$2/engine-bench/campaign
    MAPPING=$2/surch/tests/matchid_compat/deces/mapping_real.json CORPUS_ZST=$2/corpus.zst
    ORACLE=$2/oracle/b1_oracle BENCH_REFS_DIR=$2/no-refs
    ES_IMAGE=es-ok SURCH_IMAGE=surch-ok BACKEND_IMAGE=backend-missing SURCH_BASELINE_IMAGE=base-ok CHOWN_IMAGE=chown-ok
    ES_NAME=bench-es SURCH_NAME=bench-surch RESTORED_NAME=bench-surch-restored
    phase() { :; }; log() { printf "%s\n" "$*" >&2; }; die() { printf "DIE: %s\n" "$*" >&2; exit 1; }
    eval "$(sed -n "/^preflight()/,/^}/p" "$1/run-b.sh")"
    preflight
  ' _ "$B" "$W/pf-in" "$W/pf-out" "$W/pf-run" > "$W/m3h-ok.log" 2>&1; then
    if PATH="$W/pf-bin:$PATH" bash -c '
      set -Eeuo pipefail
      DRY=0 LOCAL=0 ROLE_TAG=j RUN_J_VARIANT=m
      IN=$2 OUT=$3 RUN=$4 SURCH_REPO=$2/surch ENGINE_BENCH=$2/engine-bench B=$2/engine-bench/campaign
      MAPPING=$2/surch/tests/matchid_compat/deces/mapping_real.json CORPUS_ZST=$2/corpus.zst
      ORACLE=$2/oracle/b1_oracle BENCH_REFS_DIR=$2/no-refs
      ES_IMAGE=es-ok SURCH_IMAGE=surch-ok BACKEND_IMAGE=backend-missing SURCH_BASELINE_IMAGE=base-missing CHOWN_IMAGE=chown-ok
      ES_NAME=bench-es SURCH_NAME=bench-surch RESTORED_NAME=bench-surch-restored
      phase() { :; }; log() { printf "%s\n" "$*" >&2; }; die() { printf "DIE: %s\n" "$*" >&2; exit 1; }
      eval "$(sed -n "/^preflight()/,/^}/p" "$1/run-b.sh")"
      preflight
    ' _ "$B" "$W/pf-in" "$W/pf-out" "$W/pf-run" > "$W/m3h-bad.log" 2>&1; then
      fail "M3h: Run M preflight must fail when SURCH_BASELINE_IMAGE is missing"
    else
      if grep -q 'DIE: image surch baseline absente' "$W/m3h-bad.log"; then
        ok "M3h: Run M preflight skips refs/BACKEND_IMAGE and requires SURCH_BASELINE_IMAGE"
      else
        fail "M3h: unexpected failure ($(cat "$W/m3h-bad.log"))"
      fi
    fi
  else
    fail "M3h: Run M preflight unexpectedly failed ($(cat "$W/m3h-ok.log"))"
  fi

  # M3g: collect.sh reports REPLAY_KEY_TIMEOUT reason in destroy-order-j.md for PARTIAL marker (no data).
  mkdir -p "$W/bucket-m/results/j" "$W/src-m" "$W/collected-m"
  printf 'timeout\n' > "$W/src-m/versions.txt"
  tar --zstd -cf "$W/bucket-m/results/j/m-timeout-run.tar.zst" -C "$W/src-m" .
  (cd "$W/bucket-m/results/j" && sha256sum m-timeout-run.tar.zst > m-timeout-run.tar.zst.sha256)
  msha=$(awk '{print $1}' "$W/bucket-m/results/j/m-timeout-run.tar.zst.sha256")
  mbytes=$(stat -c %s "$W/bucket-m/results/j/m-timeout-run.tar.zst")
  jq -nc --arg file "m-timeout-run.tar.zst" --arg sha "$msha" --argjson bytes "$mbytes" \
    '{marker:"PARTIAL", role:"j", runId:"m-timeout-run", at:"2026-12-19T23:00:00Z", host:"bench-engine-2026-12-m",
      reason:"REPLAY_KEY_TIMEOUT: replay.key did not appear in /dev/shm/replay-drop within 5400s",
      evidence_complete:false, archive:{file:$file, sha256:$sha, bytes:$bytes}}' > "$W/bucket-m/results/j/PARTIAL.json"
  if RETRY_BASE_S=1 bash "$B/collect.sh" j --source "local:$W/bucket-m" --once \
     --since "2026-12-19T22:00:00Z" --expect-host "bench-engine-2026-12-m" \
     --out "$W/collected-m" > "$W/collect-m.log" 2>&1; then
    if grep -q 'Marker: PARTIAL' "$W/collected-m/j/destroy-order-j.md" \
       && grep -q 'REPLAY_KEY_TIMEOUT' "$W/collected-m/j/destroy-order-j.md"; then
      ok "M3g: collect.sh reports REPLAY_KEY_TIMEOUT reason in destroy-order-j.md"
    else
      fail "M3g: collect.sh missing REPLAY_KEY_TIMEOUT in destroy order"
    fi
  else
    fail "M3g: collect.sh failed ($(cat "$W/collect-m.log"))"
  fi
else
  fail "M3: writable tmpfs /dev/shm unavailable for drop-dir tests"
fi

printf 'run-j.test.sh: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
