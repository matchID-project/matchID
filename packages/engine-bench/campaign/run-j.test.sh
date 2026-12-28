#!/usr/bin/env bash
# run-j.test.sh — offline tests for Run J runner, bootstrap, collector, SURCH_PHASE_METRICS guard and expected contract.
set -euo pipefail
B=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
. "$B/host-guard.sh" || exit 2
CACHE=${BENCH_CACHE:-$(node "$B/../chemins.mjs" --cache)}
W=$(mktemp -d "$CACHE/run-j-test.XXXXXX")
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
     && ! no_stray_tmp "$W/dry.log"; then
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
     && ! no_stray_tmp "$W/boot-j.log"; then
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
     && grep -q 'warmup,S1,S2' "$W/dry-m.log" \
     && grep -q '\-\-cpus=3.5 --memory=10g (ES heap 3g)' "$W/dry-m.log" \
     && grep -q 'REPLAY_KEY_WAITING' "$W/dry-m.log" \
     && grep -q 'REPLAY_KEY_HEX' "$W/dry-m.log" \
     && grep -q 'shred' "$W/dry-m.log" \
     && grep -q 'summary.json' "$W/dry-m.log" \
     && ! no_stray_tmp "$W/dry-m.log"; then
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
    for fn in m_shred_file m_drop_dir_ok m_shred_dir m_read_key_fd m_clean m_assert_tmpfs_path m_default_ssh_user m_emit_key_waiting m_wait_for_key m_init_tmpfs m_fetch_and_open; do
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

  # M3h (F4): Run M preflight derives variant from manifest.json and dies on env/manifest mismatch.
  mkdir -p "$W/pf-bin" "$W/pf-in/surch/scripts/bench" "$W/pf-in/surch/scripts/matchid" "$W/pf-in/surch/tests/matchid_compat/deces" "$W/pf-in/oracle" "$W/pf-in/engine-bench/campaign" "$W/pf-out" "$W/pf-run"
  printf '{}\n' > "$W/pf-in/surch/tests/matchid_compat/deces/mapping_real.json"
  printf 'x\n' > "$W/pf-in/corpus.zst"
  printf '//\n' > "$W/pf-in/surch/scripts/bench/deces-backend-load.ts"
  printf '//\n' > "$W/pf-in/surch/scripts/matchid/gen-deces-backend-load.ts"
  printf '#!/bin/sh\nexit 0\n' > "$W/pf-in/oracle/b1_oracle"; chmod +x "$W/pf-in/oracle/b1_oracle"
  printf '#!/bin/sh\nexit 0\n' > "$W/pf-in/engine-bench/stack.sh"
  printf '//\n' > "$W/pf-in/engine-bench/campaign/bulk.mjs"
  printf '//\n' > "$W/pf-in/engine-bench/campaign/temoins-28M.mjs"
  printf '{"runM":{"baselineTag":"base-ok"}}\n' > "$W/pf-in/manifest.json"
  for t in curl node zstd tsx; do
    printf '#!/bin/sh\nexit 0\n' > "$W/pf-bin/$t"; chmod +x "$W/pf-bin/$t"
  done
  cat > "$W/pf-bin/docker" <<'DF'
#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  case " ${PF_IMAGES:-es-ok surch-ok base-ok chown-ok} " in
    *" $3 "*) exit 0 ;;
    *) exit 1 ;;
  esac
fi
if [ "$1" = "compose" ]; then exit 0; fi
if [ "$1" = "ps" ]; then exit 0; fi
exit 0
DF
  chmod +x "$W/pf-bin/docker"
  run_pf() {
    local manifest_mode=$1 env_var=$2 base_img=$3
    local in_dir="$W/pf-in"
    if [ "$manifest_mode" = non-m ]; then
      in_dir="$W/pf-in-nonm"
      mkdir -p "$in_dir"
      cp -a "$W/pf-in/." "$in_dir/"
      printf '{"runJ":{"draft":false}}\n' > "$in_dir/manifest.json"
    elif [ "$manifest_mode" = absent ]; then
      in_dir="$W/pf-in-noman"
      mkdir -p "$in_dir"
      cp -a "$W/pf-in/." "$in_dir/"
      rm -f "$in_dir/manifest.json"
    elif [ "$manifest_mode" = nobase ]; then
      in_dir="$W/pf-in-nobase"
      mkdir -p "$in_dir"
      cp -a "$W/pf-in/." "$in_dir/"
      printf '{"runM":{"buildersOnly":true,"baselineTag":null}}\n' > "$in_dir/manifest.json"
    fi
    PATH="$W/pf-bin:$PATH" PF_ENV_VAR="$env_var" PF_BASE_IMG="$base_img" bash -c '
      set -Eeuo pipefail
      DRY=0 LOCAL=0 ROLE_TAG=j
      if [ "$PF_ENV_VAR" != __UNSET__ ]; then RUN_J_VARIANT=$PF_ENV_VAR; else unset RUN_J_VARIANT || true; fi
      IN=$2 OUT=$3 RUN=$4 SURCH_REPO=$2/surch ENGINE_BENCH=$2/engine-bench B=$2/engine-bench/campaign
      MAPPING=$2/surch/tests/matchid_compat/deces/mapping_real.json CORPUS_ZST=$2/corpus.zst
      ORACLE=$2/oracle/b1_oracle BENCH_REFS_DIR=$2/no-refs
      ES_IMAGE=es-ok SURCH_IMAGE=surch-ok BACKEND_IMAGE=backend-missing CHOWN_IMAGE=chown-ok
      if [ "$PF_BASE_IMG" != __UNSET__ ]; then SURCH_BASELINE_IMAGE=$PF_BASE_IMG; else unset SURCH_BASELINE_IMAGE || true; fi
      ES_NAME=bench-es SURCH_NAME=bench-surch RESTORED_NAME=bench-surch-restored
      phase() { :; }; log() { printf "%s\n" "$*" >&2; }; die() { printf "DIE: %s\n" "$*" >&2; exit 1; }
      eval "$(sed -n "/^builder_leftovers()/,/^}/p; /^preflight()/,/^}/p" "$1/run-b.sh")"
      preflight
    ' _ "$B" "$in_dir" "$W/pf-out" "$W/pf-run"
  }
  if run_pf m m base-ok > "$W/m3h-ok.log" 2>&1 \
     && run_pf m m __UNSET__ > "$W/m3h-nobase.log" 2>&1 \
     && ! run_pf m __UNSET__ __UNSET__ > "$W/m3h-nomenv.log" 2>&1 \
     && grep -q 'RUN_J_VARIANT=<unset> mais .* déclare runM' "$W/m3h-nomenv.log" \
     && ! run_pf m m base-missing > "$W/m3h-badbase.log" 2>&1 \
     && grep -q 'DIE: SURCH_BASELINE_IMAGE' "$W/m3h-badbase.log" \
     && ! run_pf non-m m base-ok > "$W/m3h-nonm.log" 2>&1 \
     && grep -q 'ne déclare pas runM' "$W/m3h-nonm.log" \
     && ! run_pf m j base-ok > "$W/m3h-mismatch.log" 2>&1 \
     && grep -q 'déclare runM' "$W/m3h-mismatch.log" \
     && ! run_pf absent m base-ok > "$W/m3h-noman.log" 2>&1 \
     && grep -q 'exige .*manifest.json' "$W/m3h-noman.log"; then
    ok "M3h (F4/O1): preflight derives Run M from manifest.json and dies when RUN_J_VARIANT is unset/mismatched or baseline differs"
  else
    fail "M3h (F4/O1): preflight check failed (ok=$(cat "$W/m3h-ok.log") nobase=$(cat "$W/m3h-nobase.log") nomenv=$(cat "$W/m3h-nomenv.log") badbase=$(cat "$W/m3h-badbase.log") nonm=$(cat "$W/m3h-nonm.log") mismatch=$(cat "$W/m3h-mismatch.log") noman=$(cat "$W/m3h-noman.log"))"
  fi

  # M3i (B2): bundle.sh writes runM.baselineTag=null for a surch-w* builders-only bundle. The
  # preflight admits it for those build slots, with only their images loaded (no ES, no baseline)
  # and run-j.sh's default SURCH_BASELINE_IMAGE; every engine that uses the baseline is refused.
  m3i=1
  for w in 1 8 30; do
    PF_IMAGES="surch-ok chown-ok" M_ROLE_MODE=build M_ENGINE=surch-w$w run_pf nobase m campaign-v1/surch:sha-6f21b85 > "$W/m3i-w$w.log" 2>&1 || m3i=0
  done
  for spec in build:surch-baseline build:surch-candidate build:es build:all serve:surch-w30 :all; do
    if M_ROLE_MODE=${spec%%:*} M_ENGINE=${spec#*:} run_pf nobase m base-ok > "$W/m3i-refus.log" 2>&1 \
       || ! grep -q 'DIE: runM.baselineTag absent' "$W/m3i-refus.log"; then
      m3i=0; printf 'not refused as expected: %s\n' "$spec" >> "$W/m3i-w30.log"
    fi
  done
  if PF_IMAGES="chown-ok" M_ROLE_MODE=build M_ENGINE=surch-w30 run_pf nobase m __UNSET__ > "$W/m3i-nocand.log" 2>&1 \
     || ! grep -q 'DIE: image surch absente' "$W/m3i-nocand.log"; then m3i=0; fi
  if M_ROLE_MODE=build M_ENGINE=surch-w30 run_pf non-m m __UNSET__ > "$W/m3i-nonm.log" 2>&1 \
     || ! grep -q 'ne déclare pas runM' "$W/m3i-nonm.log"; then m3i=0; fi
  if M_ROLE_MODE=build M_ENGINE=surch-w30 run_pf nobase __UNSET__ __UNSET__ > "$W/m3i-noenv.log" 2>&1 \
     || ! grep -q 'déclare runM' "$W/m3i-noenv.log"; then m3i=0; fi
  if [ "$m3i" = 1 ]; then
    ok "M3i (B2): null runM.baselineTag admitted for surch-w* build slots only"
  else
    fail "M3i (B2): null baselineTag preflight ($(cat "$W"/m3i-*.log))"
  fi

  # M4a (F1): default drop dir uses randomized mktemp -d (replay-drop.XXXXXX) on tmpfs, mode 0700.
  M4A_BASE="$M_TEST_SHM/m4a-base"
  mkdir -p -m 700 "$M4A_BASE"
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 49; }
    M_TMPFS_DIR=$M4A_BASE
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    unset REPLAY_KEY_DROP_DIR || true
    REPLAY_KEY_WAIT_S=1
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    (
      for _ in $(seq 1 20); do
        d=$(find "$M4A_BASE" -maxdepth 1 -type d -name 'replay-drop.*' | head -1 || true)
        if [ -n "$d" ]; then
          [ "$(stat -c %a "$d")" = 700 ] || exit 91
          printf '%s\n' "$SYN_KEY_HEX" > "$d/replay.key"
          exit 0
        fi
        sleep 0.1
      done
      exit 92
    ) &
    p=$!
    m_wait_for_key
    wait "$p"
    [ -z "$(find "$M4A_BASE" -maxdepth 1 -name 'replay-drop.*')" ]
    m_clean
  ) > "$W/m4a.log" 2>&1; then
    if grep -qE "^REPLAY_KEY_WAITING path=${M4A_BASE}/replay-drop\.[A-Za-z0-9]{6}$" "$W/m4a.log"; then
      ok "M4a (F1): default drop dir uses randomized mktemp -d (0700) on tmpfs and shreds after accept"
    else
      fail "M4a (F1): unexpected REPLAY_KEY_WAITING path ($(cat "$W/m4a.log"))"
    fi
  else
    fail "M4a (F1): randomized drop dir test failed ($(cat "$W/m4a.log"))"
  fi

  # M4b (F1/F2): symlink swap of drop dir after REPLAY_KEY_WAITING is refused; disk target is untouched (never read or shredded).
  DROP_SWAP="$M_TEST_SHM/drop-swap-sym"
  DISK_SWAP_DIR="$W/disk-swap-target"
  mkdir -p -m 700 "$DISK_SWAP_DIR"
  printf '%s\n' "$SYN_KEY_HEX" > "$DISK_SWAP_DIR/replay.key"
  DISK_SENTINEL="DO_NOT_SHRED_DISK_TARGET"
  printf '%s' "$DISK_SENTINEL" > "$DISK_SWAP_DIR/sentinel.txt"
  : > "$W/m4b.log"
  (
    for _ in $(seq 1 100); do
      if grep -q '^REPLAY_KEY_WAITING ' "$W/m4b.log" 2>/dev/null && [ -d "$DROP_SWAP" ] && [ ! -L "$DROP_SWAP" ]; then
        rmdir "$DROP_SWAP"
        ln -s "$DISK_SWAP_DIR" "$DROP_SWAP"
        exit 0
      fi
      sleep 0.05
    done
    exit 1
  ) &
  SWAP_PID=$!
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 50; }
    M_TMPFS_DIR=$M_TEST_SHM/m4b-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_DROP_DIR=$DROP_SWAP
    REPLAY_KEY_WAIT_S=5
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m4b.log" 2>&1; then
    wait "$SWAP_PID" || true
    fail "M4b (F1): drop dir symlink swap must be refused"
  else
    wait "$SWAP_PID" || true
    if grep -qE 'DIE: REPLAY_KEY_INVALID: drop dir (integrity check failed|changed before key intake)' "$W/m4b.log" \
       && [ ! -e "$DROP_SWAP" ] && [ ! -L "$DROP_SWAP" ] \
       && [ "$(cat "$DISK_SWAP_DIR/sentinel.txt")" = "$DISK_SENTINEL" ] \
       && [ "$(tr -d '[:space:]' < "$DISK_SWAP_DIR/replay.key")" = "$SYN_KEY_HEX" ]; then
      ok "M4b (F1/F2): drop dir symlink swap refused, symlink unlinked, disk target untouched"
    else
      fail "M4b (F1/F2): symlink swap violated guarantee ($(cat "$W/m4b.log"))"
    fi
  fi

  # M4c (F1/F3): drop dir replaced with a different real tmpfs dir (same mode/owner, new inode) after REPLAY_KEY_WAITING is refused and untouched.
  DROP_DSWAP="$M_TEST_SHM/drop-dir-swap"
  DROP_DSWAP_OLD="$M_TEST_SHM/drop-dir-swap.old"
  rm -rf "$DROP_DSWAP" "$DROP_DSWAP_OLD"
  : > "$W/m4c.log"
  (
    for _ in $(seq 1 100); do
      if grep -q '^REPLAY_KEY_WAITING ' "$W/m4c.log" 2>/dev/null && [ -d "$DROP_DSWAP" ] && [ ! -L "$DROP_DSWAP" ]; then
        mv "$DROP_DSWAP" "$DROP_DSWAP_OLD"
        mkdir -m 700 "$DROP_DSWAP"
        printf '%s\n' "$SYN_KEY_HEX" > "$DROP_DSWAP/replay.key"
        printf 'KEEP_ME' > "$DROP_DSWAP/keep.txt"
        exit 0
      fi
      sleep 0.05
    done
    exit 1
  ) &
  DSWAP_PID=$!
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 51; }
    M_TMPFS_DIR=$M_TEST_SHM/m4c-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_DROP_DIR=$DROP_DSWAP
    REPLAY_KEY_WAIT_S=5
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m4c.log" 2>&1; then
    wait "$DSWAP_PID" || true
    fail "M4c (F1): drop dir inode swap must be refused"
  else
    wait "$DSWAP_PID" || true
    if grep -qE 'DIE: REPLAY_KEY_INVALID: drop dir (integrity check failed|changed before key intake)' "$W/m4c.log" \
       && [ "$(cat "$DROP_DSWAP/keep.txt" 2>/dev/null || true)" = "KEEP_ME" ]; then
      ok "M4c (F1/F3): drop dir inode swap refused and replacement dir left untouched"
    else
      fail "M4c (F1/F3): dir swap check failed ($(cat "$W/m4c.log"))"
    fi
  fi
  rm -rf "$DROP_DSWAP" "$DROP_DSWAP_OLD"

  # M4d (F1): drop dir mode change (0700 -> 0755) after REPLAY_KEY_WAITING is refused.
  DROP_MODE="$M_TEST_SHM/drop-mode"
  : > "$W/m4d.log"
  (
    for _ in $(seq 1 100); do
      if grep -q '^REPLAY_KEY_WAITING ' "$W/m4d.log" 2>/dev/null && [ -d "$DROP_MODE" ]; then
        chmod 755 "$DROP_MODE"
        exit 0
      fi
      sleep 0.05
    done
    exit 1
  ) &
  MODE_PID=$!
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 52; }
    M_TMPFS_DIR=$M_TEST_SHM/m4d-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_DROP_DIR=$DROP_MODE
    REPLAY_KEY_WAIT_S=5
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m4d.log" 2>&1; then
    wait "$MODE_PID" || true
    fail "M4d (F1): mode change from 0700 must be refused"
  else
    wait "$MODE_PID" || true
    if grep -q 'DIE: REPLAY_KEY_INVALID: drop dir integrity check failed' "$W/m4d.log"; then
      ok "M4d (F1): drop dir mode change (0700 -> 0755) refused"
    else
      fail "M4d (F1): unexpected mode check output ($(cat "$W/m4d.log"))"
    fi
  fi
  rm -rf "$DROP_MODE"

  # M4e (F2): m_shred_file never follows symlinks; target content and size remain intact.
  printf 'PRESERVE_SYMLINK_TARGET' > "$W/sym-target.txt"
  ln -s "$W/sym-target.txt" "$W/sym-link.txt"
  printf 'PRESERVE_HARDLINK_SIBLING' > "$M_TEST_SHM/hl-orig.txt"
  ln "$M_TEST_SHM/hl-orig.txt" "$M_TEST_SHM/hl-link.txt"
  if (
    set -Eeuo pipefail
    log() { :; }
    eval "$(m_extract_funcs)"
    m_shred_file "$W/sym-link.txt"
    m_shred_file "$M_TEST_SHM/hl-link.txt"
    [ ! -L "$W/sym-link.txt" ] && [ ! -e "$W/sym-link.txt" ]
    [ "$(cat "$W/sym-target.txt")" = "PRESERVE_SYMLINK_TARGET" ]
    [ ! -e "$M_TEST_SHM/hl-link.txt" ]
    [ "$(cat "$M_TEST_SHM/hl-orig.txt")" = "PRESERVE_HARDLINK_SIBLING" ]
  ); then
    ok "M4e (F2/F3): m_shred_file unlinks symlinks and hardlinks without shredding targets"
  else
    fail "M4e (F2/F3): m_shred_file destroyed a symlink or hardlink target"
  fi

  # M4f (F3): hardlinked replay.key is refused and sibling link content is preserved.
  DROP_HL="$M_TEST_SHM/drop-hl"
  mkdir -p -m 700 "$DROP_HL"
  printf '%s\n' "$SYN_KEY_HEX" > "$M_TEST_SHM/hl-key-outside.txt"
  ln "$M_TEST_SHM/hl-key-outside.txt" "$DROP_HL/replay.key"
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 53; }
    M_TMPFS_DIR=$M_TEST_SHM/m4f-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_DROP_DIR=$DROP_HL
    REPLAY_KEY_WAIT_S=2
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m4f.log" 2>&1; then
    fail "M4f (F3): hardlinked replay.key must be refused"
  else
    if grep -q 'DIE: REPLAY_KEY_INVALID: hardlinked replay.key refused' "$W/m4f.log" \
       && [ "$(tr -d '[:space:]' < "$M_TEST_SHM/hl-key-outside.txt")" = "$SYN_KEY_HEX" ]; then
      ok "M4f (F3): hardlinked replay.key refused and outside link content preserved"
    else
      fail "M4f (F3): hardlink check failed ($(cat "$W/m4f.log"))"
    fi
  fi

  # M4g (F3): wrong-length keys (oversized > 256B refused immediately; 32-hex & 128-hex never accepted).
  DROP_SZ="$M_TEST_SHM/drop-sz"
  mkdir -p -m 700 "$DROP_SZ"
  printf '%0300d' 0 > "$DROP_SZ/replay.key"
  if (
    set -Eeuo pipefail
    log() { printf '[log] %s\n' "$*" >&2; }
    die() { printf 'DIE: %s\n' "$*" >&2; exit 54; }
    M_TMPFS_DIR=$M_TEST_SHM/m4g-tmp
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_DROP_DIR=$DROP_SZ
    REPLAY_KEY_WAIT_S=2
    REPLAY_KEY_POLL_S=0.2
    REPLAY_KEY_CONSOLE=$W/no-console
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_wait_for_key
  ) > "$W/m4g-big.log" 2>&1; then
    fail "M4g (F3): oversized replay.key must be refused"
  else
    DROP_32="$M_TEST_SHM/drop-32"
    mkdir -p -m 700 "$DROP_32"
    printf '0123456789abcdef0123456789abcdef\n' > "$DROP_32/replay.key"
    DROP_128="$M_TEST_SHM/drop-128"
    mkdir -p -m 700 "$DROP_128"
    printf '%s%s\n' "$SYN_KEY_HEX" "$SYN_KEY_HEX" > "$DROP_128/replay.key"
    if grep -q 'DIE: REPLAY_KEY_INVALID: replay.key wrong size' "$W/m4g-big.log" \
       && ! (set -Eeuo pipefail; log() { :; }; die() { printf 'DIE: %s\n' "$*" >&2; exit 54; }; M_TMPFS_DIR=$M_TEST_SHM/m4g2-tmp; mkdir -p -m 700 "$M_TMPFS_DIR"; M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=; REPLAY_KEY_DROP_DIR=$DROP_32; REPLAY_KEY_WAIT_S=1; REPLAY_KEY_POLL_S=0.2; REPLAY_KEY_CONSOLE=$W/no-console; eval "$(m_extract_funcs)"; m_init_tmpfs; m_wait_for_key) > "$W/m4g-32.log" 2>&1 \
       && grep -q 'DIE: REPLAY_KEY_TIMEOUT:' "$W/m4g-32.log" \
       && ! (set -Eeuo pipefail; log() { printf '%s\n' "$*" >&2; }; die() { printf 'DIE: %s\n' "$*" >&2; exit 54; }; M_TMPFS_DIR=$M_TEST_SHM/m4g3-tmp; mkdir -p -m 700 "$M_TMPFS_DIR"; M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=; REPLAY_KEY_DROP_DIR=$DROP_128; REPLAY_KEY_WAIT_S=1; REPLAY_KEY_POLL_S=0.2; REPLAY_KEY_CONSOLE=$W/no-console; eval "$(m_extract_funcs)"; m_init_tmpfs; m_wait_for_key) > "$W/m4g-128.log" 2>&1 \
       && grep -q 'REPLAY_KEY_INVALID_FORMAT' "$W/m4g-128.log" \
       && grep -q 'DIE: REPLAY_KEY_TIMEOUT:' "$W/m4g-128.log"; then
      ok "M4g (F3): wrong-length replay.key rejected (oversized refused immediately; 32-hex and 128-hex never accepted)"
    else
      fail "M4g (F3): wrong-length checks failed (big=$(cat "$W/m4g-big.log") s32=$(cat "$W/m4g-32.log") s128=$(cat "$W/m4g-128.log"))"
    fi
  fi

  # M4h (F3): non-regular replay.key (FIFO) refused immediately without blocking via O_NONBLOCK + fstat.
  DROP_FIFO="$M_TEST_SHM/drop-fifo"
  mkdir -p -m 700 "$DROP_FIFO"
  mkfifo "$DROP_FIFO/replay.key"
  if timeout 5 bash -c '
    set -Eeuo pipefail
    log() { :; }
    die() { printf "DIE: %s\n" "$*" >&2; exit 55; }
    B=$1; M_TMPFS_DIR=$2; REPLAY_KEY_DROP_DIR=$3
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO=
    REPLAY_KEY_WAIT_S=5; REPLAY_KEY_POLL_S=0.2; REPLAY_KEY_CONSOLE=/dev/null
    for fn in m_shred_file m_drop_dir_ok m_shred_dir m_read_key_fd m_clean m_assert_tmpfs_path m_default_ssh_user m_emit_key_waiting m_wait_for_key m_init_tmpfs; do
      eval "$(sed -n "/^${fn}()/,/^}/p" "$B/run-j.sh")"
    done
    m_init_tmpfs
    m_wait_for_key
  ' _ "$B" "$M_TEST_SHM/m4h-tmp" "$DROP_FIFO" > "$W/m4h.log" 2>&1; then
    fail "M4h (F3): FIFO replay.key must be refused"
  else
    if grep -q 'DIE: REPLAY_KEY_INVALID: non-regular replay.key refused' "$W/m4h.log"; then
      ok "M4h (F3): FIFO replay.key refused immediately via O_NONBLOCK + fstat"
    else
      fail "M4h (F3): unexpected FIFO output ($(cat "$W/m4h.log"))"
    fi
  fi

  # M4i (F2): hostile post-mv branch in m_wait_for_key uses rm -f, never m_shred_file/shred.
  if sed -n '/^m_wait_for_key()/,/^}/p' "$B/run-j.sh" \
     | awk '/if mv -f/{m=1} m && /case "\$rc" in/{f=1} f{print} f && /esac/{exit}' \
     | grep -q 'm_shred_file\|shred -'; then
    fail "M4i (F2): hostile post-mv branch must never call m_shred_file or shred"
  else
    ok "M4i (F2): hostile post-mv branch uses rm -f only (never shred)"
  fi

  # M4j (F3): m_shred_dir refuses recursive delete on symlink or changed dev:ino dir.
  M4J_DISK="$W/m4j-disk"
  mkdir -p -m 700 "$M4J_DISK"
  printf 'SAFE_DISK' > "$M4J_DISK/f.txt"
  ln -s "$M4J_DISK" "$M_TEST_SHM/m4j-sym"
  M4J_OTHER="$M_TEST_SHM/m4j-other"
  mkdir -p -m 700 "$M4J_OTHER"
  printf 'SAFE_OTHER' > "$M4J_OTHER/f.txt"
  if (
    set -Eeuo pipefail
    log() { :; }
    eval "$(m_extract_funcs)"
    m_shred_dir "$M_TEST_SHM/m4j-sym" "1:1" "$(id -u)"
    m_shred_dir "$M4J_OTHER" "1:1" "$(id -u)"
    [ ! -L "$M_TEST_SHM/m4j-sym" ] && [ ! -e "$M_TEST_SHM/m4j-sym" ]
    [ "$(cat "$M4J_DISK/f.txt")" = "SAFE_DISK" ]
    [ "$(cat "$M4J_OTHER/f.txt")" = "SAFE_OTHER" ]
  ); then
    ok "M4j (F3): m_shred_dir unlinks symlink only and refuses changed dev:ino dir"
  else
    fail "M4j (F3): m_shred_dir touched target disk or wrong-inode dir"
  fi

  # M4k (N1): descriptor-based m_shred_file zeroes a regular nlink=1 file via fd and unlinks it;
  # under a sustained file<->symlink flip race, an outside target is NEVER zeroed or altered.
  M4K_DIR="$M_TEST_SHM/m4k"
  mkdir -p -m 700 "$M4K_DIR"
  M4K_TARGET="$W/m4k-outside-target.bin"
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], Buffer.alloc(4096, 0x41));' "$M4K_TARGET"
  M4K_TARGET_SHA=$(sha256sum "$M4K_TARGET" | awk '{print $1}')
  # Part 1: verify regular nlink=1 file is actually zeroed through its fd before unlink.
  M4K_REG="$M4K_DIR/regular.bin"
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], Buffer.alloc(4096, 0x5a));' "$M4K_REG"
  if node -e '
    const fs = require("node:fs");
    const { execFileSync } = require("node:child_process");
    const f = process.argv[1];
    const fn = process.argv[2];
    const keepFd = fs.openSync(f, "r");
    execFileSync("bash", ["-c", "set -euo pipefail; eval \"$1\"; m_shred_file \"$2\"", "_", fn, f]);
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(keepFd, buf, 0, 4096, 0);
    fs.closeSync(keepFd);
    if (n !== 4096) process.exit(2);
    for (let i = 0; i < 4096; i++) {
      if (buf[i] !== 0) process.exit(3);
    }
    if (fs.existsSync(f)) process.exit(4);
  ' "$M4K_REG" "$(sed -n '/^m_shred_file()/,/^}/p' "$B/run-j.sh")" > "$W/m4k-reg.log" 2>&1; then
    # Part 2: hammer file<->symlink flip while running m_shred_file 150 times.
    M4K_VICTIM="$M4K_DIR/victim"
    M4K_STOP="$M4K_DIR/stop"
    node -e '
      const fs = require("node:fs");
      const victim = process.argv[1];
      const target = process.argv[2];
      const stop = process.argv[3];
      const tmpReg = victim + ".reg";
      const tmpSym = victim + ".sym";
      const data = Buffer.alloc(4096, 0x42);
      while (!fs.existsSync(stop)) {
        try { fs.writeFileSync(tmpReg, data); fs.renameSync(tmpReg, victim); } catch {}
        try { try { fs.unlinkSync(tmpSym); } catch {} fs.symlinkSync(target, tmpSym); fs.renameSync(tmpSym, victim); } catch {}
      }
      try { fs.unlinkSync(tmpReg); } catch {}
      try { fs.unlinkSync(tmpSym); } catch {}
    ' "$M4K_VICTIM" "$M4K_TARGET" "$M4K_STOP" &
    M4K_FLIP_PID=$!
    (
      set -Eeuo pipefail
      log() { :; }
      eval "$(m_extract_funcs)"
      for _ in $(seq 1 150); do
        m_shred_file "$M4K_VICTIM"
      done
    )
    : > "$M4K_STOP"
    wait "$M4K_FLIP_PID" || true
    if [ "$(sha256sum "$M4K_TARGET" | awk '{print $1}')" = "$M4K_TARGET_SHA" ]; then
      ok "M4k (N1): m_shred_file zeroes regular nlink=1 file via fd and never zeroes outside target under file<->symlink race"
    else
      fail "M4k (N1): outside target was modified during m_shred_file race!"
    fi
  else
    fail "M4k (N1): regular file fd-overwrite/unlink check failed (rc=$?, $(cat "$W/m4k-reg.log"))"
  fi

  # M4l (N1): descriptor-based m_shred_dir never zeroes outside targets under file<->symlink race
  # and removes regular files, subdirs, symlinks, hardlinks (preserving sibling), and FIFOs cleanly.
  M4L_TARGET="$W/m4l-outside-target.bin"
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], Buffer.alloc(4096, 0x43));' "$M4L_TARGET"
  M4L_TARGET_SHA=$(sha256sum "$M4L_TARGET" | awk '{print $1}')
  M4L_HL_OUTSIDE="$M_TEST_SHM/m4l-hl-outside.txt"
  printf 'KEEP_HARDLINK_SIBLING' > "$M4L_HL_OUTSIDE"
  M4L_OK=1
  M4L_FAIL_REASON=""
  for i in $(seq 1 30); do
    M4L_D="$M_TEST_SHM/m4l-dir-$i"
    mkdir -m 700 "$M4L_D"
    mkdir -m 700 "$M4L_D/sub"
    printf 'secret-data-%d' "$i" > "$M4L_D/sub/file.txt"
    ln -s "$M4L_TARGET" "$M4L_D/sub/sym"
    ln "$M4L_HL_OUTSIDE" "$M4L_D/hl"
    mkfifo "$M4L_D/pipe"
    M4L_DI=$(stat -c '%d:%i' "$M4L_D")
    M4L_UID=$(stat -c '%u' "$M4L_D")
    M4L_STOP="$M_TEST_SHM/m4l-stop-$i"
    node -e '
      const fs = require("node:fs");
      const victim = process.argv[1];
      const target = process.argv[2];
      const stop = process.argv[3];
      const tmpReg = victim + ".tmp_r";
      const tmpSym = victim + ".tmp_s";
      const data = Buffer.alloc(1024, 0x44);
      while (!fs.existsSync(stop)) {
        try { fs.writeFileSync(tmpReg, data); fs.renameSync(tmpReg, victim); } catch {}
        try { try { fs.unlinkSync(tmpSym); } catch {} fs.symlinkSync(target, tmpSym); fs.renameSync(tmpSym, victim); } catch {}
      }
    ' "$M4L_D/race" "$M4L_TARGET" "$M4L_STOP" &
    M4L_FP=$!
    (
      set -Eeuo pipefail
      log() { :; }
      eval "$(m_extract_funcs)"
      m_shred_dir "$M4L_D" "$M4L_DI" "$M4L_UID"
    )
    : > "$M4L_STOP"
    wait "$M4L_FP" || true
    rm -f "$M4L_STOP"
    if [ "$(sha256sum "$M4L_TARGET" | awk '{print $1}')" != "$M4L_TARGET_SHA" ]; then
      M4L_OK=0; M4L_FAIL_REASON="outside target modified at iter $i"
      break
    fi
    if [ "$(cat "$M4L_HL_OUTSIDE")" != "KEEP_HARDLINK_SIBLING" ]; then
      M4L_OK=0; M4L_FAIL_REASON="hardlink sibling modified at iter $i"
      break
    fi
    if [ -e "$M4L_D/sub/file.txt" ] || [ -L "$M4L_D/sub/sym" ] || [ -e "$M4L_D/hl" ] || [ -e "$M4L_D/pipe" ]; then
      M4L_OK=0; M4L_FAIL_REASON="entry left behind at iter $i: $(ls -la "$M4L_D" "$M4L_D/sub" 2>&1)"
      break
    fi
    rm -rf "$M4L_D"
  done
  if [ "$M4L_OK" = 1 ]; then
    ok "M4l (N1): m_shred_dir survives 30 file<->symlink race iterations without touching outside target or hardlink sibling"
  else
    fail "M4l (N1): m_shred_dir race test failed ($M4L_FAIL_REASON)"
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

# ---- 7. Run M Fleet tests (REDESIGN.md lots 5, AMEND2.md, SURCH-NOTES.md) ----
# M5a: builder slot dry-runs (m-build-es, m-build-cand, m-build-base) with default dataprep-monthly.yml parameters
m5a_ok=1
for spec in "m-build-es|es|m-es|heap=62000m" "m-build-cand|surch-candidate|m-surch-30c85e8|heap=n/a" "m-build-base|surch-baseline|m-surch-6f21b85|heap=n/a"; do
  IFS='|' read -r slot eng sub expected_heap <<< "$spec"
  if ! BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-$slot" BENCH_RUN="$W/run-m-$slot" \
       M_HOST_CPUS=32 M_HOST_MEM_MIB=128000 \
       RUN_J_VARIANT=m M_SLOT="$slot" VM_SLOT="$slot" M_ROLE_MODE=build M_ENGINE="$eng" M_SNAP_SUBDIR="$sub" M_EXPECTED_DOCS=29357141 \
       bash "$B/run-j.sh" --dry-run > "$W/dry-$slot.log" 2>&1; then
    m5a_ok=0; break
  fi
  if ! grep -q "DRY m_build_one_engine: slot=$slot engine=$eng" "$W/dry-$slot.log" \
     || ! grep -q "method=dataprep backend=matchid/matchid-backend:0.4.0-300ef7 connector=upload input_prefix=campaign-v1-m/dataprep-input cpus=uncapped mem=uncapped $expected_heap CHUNK_SIZE=75000 ES_THREADS=30 RECIPE_THREADS=32 RECIPE_QUEUE=34 ES_CHUNK=500" "$W/dry-$slot.log" \
     || ! grep -q "snapshot s3://.../campaign-v1-m/snap/$sub " "$W/dry-$slot.log" \
     || grep -q "campaign-v1-m/campaign-v1-m/" "$W/dry-$slot.log" \
     || ! grep -q "snap/parts/$slot.json" "$W/dry-$slot.log"; then
    m5a_ok=0; break
  fi
done
[ "$m5a_ok" = 1 ] && ok "M5a: builder slot dry-runs (dataprep-monthly.yml defaults: uncapped / 62000m / 30 ES_THREADS / 32 RECIPE_THREADS / 34 queue / 75000 chunk / 500 es_chunk)" \
  || fail "M5a: builder slot dry-run failed ($(cat "$W"/dry-m-build-*.log 2>/dev/null | grep DRY || true))"

# M5a2: legacy M_BUILD_METHOD=bulk sizing helper adapts to 32/16/4 vCPU (heap <= 31g)
if BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-32b" BENCH_RUN="$W/run-m-32b" \
     M_BUILD_METHOD=bulk M_HOST_CPUS=32 M_HOST_MEM_MIB=128000 \
     RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es \
     bash "$B/run-j.sh" --dry-run > "$W/dry-m32b.log" 2>&1 \
   && grep -q "method=bulk cpus=32 mem=115200m heap=31744m loader=7wx30x5000(maxB=12582912)" "$W/dry-m32b.log" \
   && BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-16" BENCH_RUN="$W/run-m-16" \
     M_BUILD_METHOD=bulk M_HOST_CPUS=16 M_HOST_MEM_MIB=65536 \
     RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es \
     bash "$B/run-j.sh" --dry-run > "$W/dry-m16.log" 2>&1 \
   && grep -q "method=bulk cpus=16 mem=57344m heap=31744m loader=3wx14x5000(maxB=12582912)" "$W/dry-m16.log" \
   && BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-4" BENCH_RUN="$W/run-m-4" \
     M_BUILD_METHOD=bulk M_HOST_CPUS=4 M_HOST_MEM_MIB=16384 \
     RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es \
     bash "$B/run-j.sh" --dry-run > "$W/dry-m4.log" 2>&1 \
   && grep -q "method=bulk cpus=4 mem=12288m heap=8192m loader=1wx2x5000(maxB=12582912)" "$W/dry-m4.log"; then
  ok "M5a2: legacy M_BUILD_METHOD=bulk sizing adapts to 32/16/4 vCPU (heap capped <= 31g)"
else
  fail "M5a2: builder sizing adaptation failed ($(cat "$W/dry-m32b.log" "$W/dry-m16.log" "$W/dry-m4.log" 2>/dev/null | grep DRY || true))"
fi

# M5a3: m_dataprep_parse_log extracts chunk counts, retries, 429, item errors, timeouts, completion
if (
  set -Eeuo pipefail
  eval "$(awk '/^m_dataprep_parse_log\(\) \{/,/^\}/' "$B/run-j.sh")"
  cat > "$W/dp-sample.log" <<'DPLOG'
2026-12-20 12:00:00.429123 - start recipe deces_dataprep
2026-12-20 12:00:01 - inserted subchunk 1, 500 lines to elasticsearch/deces
2026-12-20 12:00:02 - inserted subchunk 2, 500 lines to elasticsearch/deces on 2th try
2026-12-20 12:00:03 - Ooops: es_rejected_execution_exception (HTTP 429 Too Many Requests)
2026-12-20 12:00:04 - Ooops: BulkIndexError ConnectionTimeout
2026-12-20 12:00:05 - elasticsearch bulk of subchunk 3 failed after 3 tries elasticsearch/deces
2026-12-20 12:00:06 - end of all
2026-12-20 12:00:06 - end : run deces_dataprep successfully
DPLOG
  m_dataprep_parse_log "$W/dp-sample.log" "$W/dp-sample.json" 12.5
  jq -e '.wall_s == 12.5 and .recipe_log_wall_s == 5.571 and .inserted_chunks == 2 and .inserted_lines == 1000 and .retried_chunks == 1 and .failed_subchunks == 1 and .ooops_count == 2 and .http_429_count == 1 and .item_errors == 2 and .connection_timeouts == 1 and .completed == true and .succeeded == true' "$W/dp-sample.json" >/dev/null
) > "$W/m5a3.log" 2>&1; then
  ok "M5a3: m_dataprep_parse_log extracts backpressure, retries, failed_subchunks, recipe_log_wall_s, errors, and completion"
else
  fail "M5a3: m_dataprep_parse_log failed ($(cat "$W/m5a3.log" "$W/dp-sample.json" 2>/dev/null || true))"
fi

# M5a4: FIX-RVDPREP regressions — snap subdir single source of truth, engine readback settings,
# memory.peak loud failure, mem parser, s5cmd fallback, and ES/surch live-fact log parsing
if (
  set -Eeuo pipefail
  log() { printf '%s\n' "$*" >&2; }
  die() { printf 'DIE: %s\n' "$*" >&2; exit 1; }
  eval "$(awk '/^m_engine_snap_subdir\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_parse_mem_bytes\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_read_index_settings\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^j_read_cgroup_mem\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_dataprep_parse_log\(\) \{/,/^\}/' "$B/run-j.sh")"

  # 1) m_engine_snap_subdir derives from commit/manifest/image tag, never old hardcoded literals
  [ "$(M_ENGINE=all M_SNAP_SUBDIR=m-wrong SURCH_IMAGE_COMMIT=afbd850364084b422722292f4aa943c5c1d249df m_engine_snap_subdir surch-candidate 2>/dev/null)" = "m-surch-afbd850" ]
  [ "$(M_ENGINE=all SURCH_BASELINE_COMMIT=3dbf467b6cbde9339c3201a989d9e36026acdce8 m_engine_snap_subdir surch-baseline)" = "m-surch-3dbf467" ]
  mkdir -p "$W/mi-in"
  jq -nc '{runM:{candidateCommit:"afbd850364084b422722292f4aa943c5c1d249df",baselineCommit:"3dbf467b6cbde9339c3201a989d9e36026acdce8"}}' > "$W/mi-in/manifest.json"
  [ "$(IN="$W/mi-in" M_ENGINE=all SURCH_IMAGE=campaign-v1/surch:sha-30c85e8 m_engine_snap_subdir surch-candidate)" = "m-surch-afbd850" ]
  [ "$(IN="$W/mi-in" M_ENGINE=all SURCH_BASELINE_IMAGE=campaign-v1/surch:sha-6f21b85 m_engine_snap_subdir surch-baseline)" = "m-surch-3dbf467" ]
  # Without commit/manifest/sha tag, it must fail loudly instead of falling back to 30c85e8
  ! (IN="$W/no-manifest" M_ENGINE=all SURCH_IMAGE=surch-untagged SURCH_IMAGE_COMMIT="" M_SNAP_SUBDIR="" m_engine_snap_subdir surch-candidate) 2>/dev/null

  # 2) m_parse_mem_bytes parses docker stats MemUsage units cleanly
  [ "$(m_parse_mem_bytes '174.9MiB / 57.5GiB')" = "183395942" ]
  [ "$(m_parse_mem_bytes '4.5GiB / 57.5GiB')" = "4831838208" ]
  [ "$(m_parse_mem_bytes '512KiB / 10GiB')" = "524288" ]
  [ "$(m_parse_mem_bytes 'bad-value')" = "null" ]

  # 3) m_read_index_settings reads actual settings (ES object vs surch nulls) without hardcoding
  timeout() { shift; "$@"; }
  curl() {
    case "$*" in
      *es-ok/deces/_settings*) printf '{"deces":{"settings":{"index":{"refresh_interval":"30s","number_of_replicas":"0","number_of_shards":"1","translog":{"durability":"request"}}}}}\n200\n' ;;
      *surch-null/deces/_settings*) printf '{"deces":{"settings":{"index":{"refresh_interval":null,"number_of_replicas":null}}}}\n200\n' ;;
      *err-500/deces/_settings*) printf '{}\n500\n' ;;
    esac
  }
  [ "$(m_read_index_settings http://es-ok deces)" = '{"refresh_interval":"30s","number_of_replicas":0,"number_of_shards":1,"translog.durability":"request"}' ]
  [ "$(m_read_index_settings http://surch-null deces)" = "null" ]
  [ "$(m_read_index_settings http://err-500 deces 2>"$W/m5a4-settings.err")" = "null" ]
  grep -q 'WARNING: GET http://err-500/deces/_settings returned HTTP 500' "$W/m5a4-settings.err"

  # 4) j_read_cgroup_mem logs ERROR loudly and sets memory_peak_readable=false when unreadable
  g_cgroup() { printf '%s\n' "$W/cg-missing"; }
  docker() { printf 'false\n'; }
  cg_out=$(j_read_cgroup_mem bench-test 2>"$W/m5a4-cg.err")
  jq -e '.memory_peak_bytes == null and .memory_peak_readable == false and .memory_peak_error == "unreadable"' <<< "$cg_out" >/dev/null
  grep -q 'ERROR memory.peak unreadable for bench-test' "$W/m5a4-cg.err"

  # 5) m_dataprep_parse_log counts ConnectionTimeout after 3 tries (value-free surch failure shape)
  cat > "$W/dp-timeout.log" <<'DPTIMEOUT'
2026-12-20 13:00:00.000000 - start recipe deces_dataprep
2026-12-20 13:00:10 - inserted subchunk 1, 500 lines to elasticsearch/deces
2026-12-20 13:00:25 - Ooops: ConnectionTimeout
2026-12-20 13:00:40 - Ooops: ConnectionTimeout
2026-12-20 13:00:55 - elasticsearch bulk of subchunk 2 failed after 3 tries elasticsearch/deces
2026-12-20 13:00:56 - end of all
DPTIMEOUT
  m_dataprep_parse_log "$W/dp-timeout.log" "$W/dp-timeout.json" 56.0
  jq -e '.inserted_chunks == 1 and .inserted_lines == 500 and .retried_chunks == 0 and .failed_subchunks == 1 and .connection_timeouts == 2 and .recipe_log_wall_s == 56 and .completed == true and .succeeded == false' "$W/dp-timeout.json" >/dev/null

  # 6) s5cmd fallback uses explicit if/fi instead of A || B && C pitfall
  ! grep -q '\[ -n "\$s5cmd_bin" \] || \[ -x .* \] &&' "$B/run-j.sh"
  grep -q 'if \[ -z "\$s5cmd_bin" \] && \[ -x "\${IN:-}/toolchain/bin/s5cmd" \]; then' "$B/run-j.sh"
) > "$W/m5a4.log" 2>&1; then
  ok "M5a4: FIX-RVDPREP regressions (snap subdir SSOT, mem parser, readback settings, loud memory.peak error, timeout log, s5cmd if/fi)"
else
  fail "M5a4: FIX-RVDPREP regressions failed ($(cat "$W/m5a4.log" 2>/dev/null || true))"
fi

# M5c2: static check for m-g1 ABBA volume reuse, restore HTTP error capture, and readable surch logs
if awk '/^m_start_serving_engine\(\) \{/,/^\}/' "$B/run-j.sh" > "$W/m_start.fn" \
   && awk '/^m_g1_slot\(\) \{/,/^\}/' "$B/run-j.sh" > "$W/m_g1.fn" \
   && ! grep -q -- '--log-driver=none' "$W/m_start.fn" \
   && grep -q 'log-driver=json-file' "$W/m_start.fn" \
   && grep -q 'reuse_volume=\${7:-0}' "$W/m_start.fn" \
   && grep -q "curl -sS -o \"\$OUT/restore-\$label.json\" -w '%{http_code}'" "$W/m_start.fn" \
   && grep -q 'docker logs --tail=100 "\$name"' "$W/m_start.fn" \
   && grep -q 'c_reopen_check "abba-\$label" "\$name"' "$W/m_start.fn" \
   && grep -q '"\$abba_reuse"' "$W/m_g1.fn"; then
  ok "M5c2: m-g1 reuses restored volumes for ABBA, captures restore HTTP body/logs, keeps surch logs readable"
else
  fail "M5c2: m-g1 ABBA / reopen log checks failed"
fi

# M5b: serving slot dry-runs (m-es, m-cand-a, m-cand-b, m-base) with prod caps 3.5 / 10g / 3g / stop_t=10
m5b_ok=1
for spec in "m-es|es" "m-cand-a|surch-candidate" "m-cand-b|surch-candidate" "m-base|surch-baseline"; do
  IFS='|' read -r slot eng <<< "$spec"
  if ! BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-$slot" BENCH_RUN="$W/run-m-$slot" \
       RUN_J_VARIANT=m M_SLOT="$slot" VM_SLOT="$slot" M_ROLE_MODE=serve M_ENGINE="$eng" M_SOURCE=snapshot M_SYNC_BARRIER=1 \
       bash "$B/run-j.sh" --dry-run > "$W/dry-$slot.log" 2>&1; then
    m5b_ok=0; break
  fi
  if ! grep -q "caps=(cpus=3.5 mem=10g es_heap=3g stop_t=10)" "$W/dry-$slot.log" \
     || ! grep -q "snap_base_path=campaign-v1-m/snap/" "$W/dry-$slot.log" \
     || ! grep -q "sync_barrier=1" "$W/dry-$slot.log" \
     || ! grep -q "workloads=warmup,S1,S2" "$W/dry-$slot.log"; then
    m5b_ok=0; break
  fi
done
[ "$m5b_ok" = 1 ] && ok "M5b: serving slot dry-runs (3.5 CPU / 10g / 3g heap / stop_t=10 / barrier=1)" \
  || fail "M5b: serving slot dry-run failed"

# M5c: m-g1 dry-run (R1b sequential + G5_abba with both surch containers running, no docker stop between passes)
if BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-g1" BENCH_RUN="$W/run-m-g1" \
   RUN_J_VARIANT=m M_SLOT=m-g1 VM_SLOT=m-g1 M_ROLE_MODE=g1 M_SOURCE=snapshot M_SYNC_BARRIER=0 \
   bash "$B/run-j.sh" --dry-run > "$W/dry-m-g1.log" 2>&1 \
   && grep -q 'snap_base_paths=(es=campaign-v1-m/snap/m-es,surch-candidate=campaign-v1-m/snap/m-surch-' "$W/dry-m-g1.log" \
   && grep -q 'both surch containers kept running' "$W/dry-m-g1.log" \
   && grep -q 'docker stop -t 10' "$W/dry-m-g1.log"; then
  ok "M5c: m-g1 dry-run (R1b + G5_abba keeping both surch containers running)"
else
  fail "M5c: m-g1 dry-run failed ($(cat "$W/dry-m-g1.log" 2>/dev/null || true))"
fi

# M5d: ES S3 repo config (https Scaleway & http fake-S3) and no secret in argv
if (
  set -Eeuo pipefail
  S3_BUCKET=test-bucket; S3_REGION=fr-par; S3_SNAP_PATH=campaign-v1-mi/snap/m-es
  eval "$(awk '/^es_s3_repo_body\(\) \{/,/^\}/' "$B/run-b.sh")"
  S3_ENDPOINT=https://s3.fr-par.scw.cloud
  r_https=$(es_s3_repo_body false campaign-v1-mi/snap/m-es)
  jq -e '.type == "s3" and .settings.protocol == "https" and .settings.endpoint == "s3.fr-par.scw.cloud" and .settings.path_style_access == true and .settings.base_path == "campaign-v1-mi/snap/m-es" and .settings.readonly == false' <<< "$r_https" >/dev/null
  S3_ENDPOINT=http://127.0.0.1:19000
  r_http=$(es_s3_repo_body true campaign-v1-mi/snap/m-es)
  jq -e '.settings.protocol == "http" and .settings.endpoint == "127.0.0.1:19000" and .settings.base_path == "campaign-v1-mi/snap/m-es" and .settings.readonly == true' <<< "$r_http" >/dev/null
) > "$W/m5d.log" 2>&1 \
  && grep -q 'bin/elasticsearch-keystore add --stdin --force s3.client.default.access_key' "$B/run-b.sh" \
  && grep -q 'bin/elasticsearch-keystore add --stdin --force s3.client.default.secret_key' "$B/run-b.sh"; then
  ok "M5d: es_s3_repo_body (https/http, namespaced base_path, path_style_access) and stdin keystore injection"
else
  fail "M5d: es_s3_repo_body check failed ($(cat "$W/m5d.log"))"
fi

# M5ns: FIX-SNAPNS — S3_PREFIX namespacing, legacy serving overrides, and cross-prefix overwrite guard
if (
  set -Eeuo pipefail
  log() { printf '%s\n' "$*" >&2; }
  die() { printf 'DIE: %s\n' "$*" >&2; exit 1; }
  eval "$(awk '/^m_engine_snap_subdir\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_normalize_s3_prefix\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_validate_snap_path\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_engine_snap_base_path\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_snap_resolve_s5cmd\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_snap_guard_write\(\) \{/,/^\}/' "$B/run-j.sh")"

  # 1) Normalization & validation reject empty, traversal, and invalid chars
  [ "$(m_normalize_s3_prefix '/campaign-v1-mi/')" = "campaign-v1-mi" ]
  ! (m_normalize_s3_prefix '') 2>/dev/null
  ! (m_normalize_s3_prefix '../escape') 2>/dev/null
  ! (m_normalize_s3_prefix 'a//b') 2>/dev/null
  ! (m_validate_snap_path 'snap/../m-es' es) 2>/dev/null
  ! (m_validate_snap_path 'snap/bad path' es) 2>/dev/null

  # 2) Distinct namespaces per S3_PREFIX for ES and surch builders + serving
  [ "$(S3_PREFIX=campaign-v1-m M_ENGINE=es M_SNAP_SUBDIR=m-es m_engine_snap_base_path es build)" = "campaign-v1-m/snap/m-es" ]
  [ "$(S3_PREFIX=campaign-v1-mi M_ENGINE=es M_SNAP_SUBDIR=m-es m_engine_snap_base_path es build)" = "campaign-v1-mi/snap/m-es" ]
  [ "$(S3_PREFIX=campaign-v1-mi M_ENGINE=surch-candidate M_SNAP_SUBDIR=m-surch-afbd850 m_engine_snap_base_path surch-candidate build)" = "campaign-v1-mi/snap/m-surch-afbd850" ]
  [ "$(S3_PREFIX=campaign-v1-m M_ENGINE=surch-baseline M_SNAP_SUBDIR=m-surch-6f21b85 m_engine_snap_base_path surch-baseline serve)" = "campaign-v1-m/snap/m-surch-6f21b85" ]

  # 3) Builders refuse overrides outside <S3_PREFIX>/snap/
  ! (S3_PREFIX=campaign-v1-mi M_ENGINE=es M_SNAP_SUBDIR=m-es M_SNAP_BASE_PATH_OVERRIDE=snap/m-es m_engine_snap_base_path es build) 2>/dev/null
  ! (S3_PREFIX=campaign-v1-mi M_ENGINE=es M_SNAP_SUBDIR=m-es M_SNAP_BASE_PATH_OVERRIDE=campaign-v1-m/snap/m-es m_engine_snap_base_path es build) 2>/dev/null
  # LOW 3: build mode also refuses an override within the same prefix that differs from commit-derived default
  ! (S3_PREFIX=campaign-v1-mi M_ENGINE=surch-candidate M_SNAP_SUBDIR=m-surch-afbd850 M_SNAP_BASE_PATH_OVERRIDE_CAND=campaign-v1-mi/snap/m-surch-30c85e8 m_engine_snap_base_path surch-candidate build) 2>/dev/null
  [ "$(S3_PREFIX=campaign-v1-mi M_ENGINE=surch-candidate M_SNAP_SUBDIR=m-surch-afbd850 M_SNAP_BASE_PATH_OVERRIDE_CAND=campaign-v1-mi/snap/m-surch-afbd850 m_engine_snap_base_path surch-candidate build)" = "campaign-v1-mi/snap/m-surch-afbd850" ]

  # 4) Serving allows explicit legacy bucket-root overrides (with WARNING), per-engine for m-g1
  ov_out=$(S3_PREFIX=campaign-v1-m M_ENGINE=surch-candidate M_SNAP_SUBDIR=m-surch-30c85e8 M_SNAP_BASE_PATH_OVERRIDE=snap/m-surch-30c85e8 m_engine_snap_base_path surch-candidate serve 2>"$W/m5ns-ov.err")
  [ "$ov_out" = "snap/m-surch-30c85e8" ]
  grep -q "WARNING: serving surch-candidate using explicit legacy snapshot base_path override 'snap/m-surch-30c85e8'" "$W/m5ns-ov.err"
  # Single override refused when M_ENGINE=all
  ! (S3_PREFIX=campaign-v1-m M_ENGINE=all SURCH_IMAGE=campaign-v1/surch:sha-30c85e8 M_SNAP_BASE_PATH_OVERRIDE=snap/m-surch-30c85e8 m_engine_snap_base_path surch-candidate serve) 2>/dev/null
  # Per-engine overrides work for m-g1 (M_ENGINE=all)
  [ "$(S3_PREFIX=campaign-v1-m M_ENGINE=all SURCH_IMAGE=campaign-v1/surch:sha-30c85e8 M_SNAP_BASE_PATH_OVERRIDE_CAND=snap/m-surch-30c85e8 m_engine_snap_base_path surch-candidate serve 2>/dev/null)" = "snap/m-surch-30c85e8" ]
  [ "$(S3_PREFIX=campaign-v1-m M_ENGINE=all SURCH_BASELINE_IMAGE=campaign-v1/surch:sha-6f21b85 M_SNAP_BASE_PATH_OVERRIDE_BASE=snap/m-surch-6f21b85 m_engine_snap_base_path surch-baseline serve 2>/dev/null)" = "snap/m-surch-6f21b85" ]

  # 5) Guard with fake s5cmd backed by local directory
  FAKE_S3_DIR="$W/snapns-fake-s3"
  FAKE_S5="$W/snapns-fake-s5cmd"
  mkdir -p "$FAKE_S3_DIR" "$W/snapns-run"
  cat > "$FAKE_S5" <<'FAKES5'
#!/usr/bin/env bash
set -euo pipefail
root=${FAKE_S3_ROOT:?}
[ "${1:-}" = "--endpoint-url" ] && shift 2
cmd=$1; shift
case "$cmd" in
  ls)
    uri=$1
    rel=${uri#s3://*/}
    dir=${rel%\*}
    dir=${dir%/}
    if [ "${FAKE_S5_LS_ERR:-0}" = "1" ]; then
      echo "ERROR \"ls $uri\": AccessDenied" >&2
      exit 1
    fi
    if [ ! -d "$root/$dir" ] || [ -z "$(ls -A "$root/$dir" 2>/dev/null)" ]; then
      echo "ERROR \"ls $uri\": no object found" >&2
      exit 1
    fi
    for f in "$root/$dir"/.snap-owner.json "$root/$dir"/*; do
      [ -e "$f" ] || continue
      base=$(basename "$f")
      if [ -d "$f" ]; then
        printf '%29s  %s/\n' "DIR" "$base"
      else
        sz=$(wc -c < "$f" | tr -d ' ')
        printf '2026/12/20 02:10:00 %9s  %s\n' "$sz" "$base"
      fi
    done
    ;;
  cp)
    src=$1; dst=$2
    if [[ "$src" == s3://* ]]; then
      rel=${src#s3://*/}
      [ -f "$root/$rel" ] || { echo "ERROR cp: not found" >&2; exit 1; }
      cp -f -- "$root/$rel" "$dst"
    else
      rel=${dst#s3://*/}
      mkdir -p -- "$(dirname -- "$root/$rel")"
      cp -f -- "$src" "$root/$rel"
    fi
    ;;
  *) exit 2 ;;
esac
FAKES5
  chmod +x "$FAKE_S5"

  export FAKE_S3_ROOT="$FAKE_S3_DIR" S5CMD_BIN="$FAKE_S5" S3_ON=1 DRY=0
  export S3_BUCKET=test-bucket S3_ENDPOINT=http://127.0.0.1:19000 RUN="$W/snapns-run"

  # 5a) Guard rejects non-namespaced write even in DRY=1
  ! (DRY=1 S3_PREFIX=campaign-v1-mi m_snap_guard_write es m-es snap-m-es snap/m-es 1) 2>/dev/null
  ! (DRY=1 S3_PREFIX=campaign-v1-mi m_snap_guard_write es m-es snap-m-es campaign-v1-m/snap/m-es 1) 2>/dev/null
  ! (DRY=1 S3_PREFIX=campaign-v1-mi m_snap_guard_write es m-es snap-m-es campaign-v1-mi/snap 1) 2>/dev/null

  # 5b) Pre-indexing check (write_marker=0) allows empty repo without stamping marker
  S3_PREFIX=campaign-v1-mi M_SLOT=m-build-es m_snap_guard_write es m-es snap-m-es campaign-v1-mi/snap/m-es 0
  [ ! -e "$FAKE_S3_DIR/campaign-v1-mi/snap/m-es/.snap-owner.json" ]

  # 5c) Write check (write_marker=1) stamps .snap-owner.json for empty repo
  S3_PREFIX=campaign-v1-mi M_SLOT=m-build-es m_snap_guard_write es m-es snap-m-es campaign-v1-mi/snap/m-es 1
  jq -e '.schema == "campaign-v1/snap-owner" and .prefix == "campaign-v1-mi" and .base_path == "campaign-v1-mi/snap/m-es" and .snap_name == "snap-m-es"' \
    "$FAKE_S3_DIR/campaign-v1-mi/snap/m-es/.snap-owner.json" >/dev/null

  # 5d) Same-prefix re-run succeeds
  S3_PREFIX=campaign-v1-mi M_SLOT=m-build-es m_snap_guard_write es m-es snap-m-es campaign-v1-mi/snap/m-es 1

  # 5e) Cross-prefix marker REFUSED even when M_ALLOW_UNMARKED_REPO=1
  mkdir -p "$FAKE_S3_DIR/campaign-v1-x/snap/m-es"
  printf '{"schema":"campaign-v1/snap-owner","prefix":"campaign-v1-m"}\n' > "$FAKE_S3_DIR/campaign-v1-x/snap/m-es/.snap-owner.json"
  if (S3_PREFIX=campaign-v1-x M_ALLOW_UNMARKED_REPO=1 m_snap_guard_write es m-es snap-m-es campaign-v1-x/snap/m-es 1) 2>"$W/m5ns-x.err"; then
    echo "expected cross-prefix refusal" >&2; exit 1
  fi
  grep -q "belongs to prefix 'campaign-v1-m' (expected 'campaign-v1-x')" "$W/m5ns-x.err"

  # 5f) Unmarked existing repo with index-0 REFUSED and reports snapshot name from index-0
  mkdir -p "$FAKE_S3_DIR/campaign-v1-u/snap/m-es"
  printf '\x00\x00\x00\x00\x00\x00\x00\x00' > "$FAKE_S3_DIR/campaign-v1-u/snap/m-es/index.latest"
  printf '{"snapshots":[{"name":"snap-m-es","uuid":"u1","state":1}]}\n' > "$FAKE_S3_DIR/campaign-v1-u/snap/m-es/index-0"
  if (S3_PREFIX=campaign-v1-u m_snap_guard_write es m-es snap-m-es campaign-v1-u/snap/m-es 1) 2>"$W/m5ns-u.err"; then
    echo "expected unmarked repo refusal" >&2; exit 1
  fi
  grep -q 'index-0' "$W/m5ns-u.err"
  grep -q 'snapshots=\[snap-m-es\]' "$W/m5ns-u.err"

  # 5g) Unmarked existing repo allowed ONLY with M_ALLOW_UNMARKED_REPO=1 (stamps owner)
  S3_PREFIX=campaign-v1-u M_ALLOW_UNMARKED_REPO=1 M_SLOT=m-build-es m_snap_guard_write es m-es snap-m-es campaign-v1-u/snap/m-es 1 2>"$W/m5ns-adopt.err"
  grep -q 'WARNING: M_ALLOW_UNMARKED_REPO=1' "$W/m5ns-adopt.err"
  jq -e '.prefix == "campaign-v1-u"' "$FAKE_S3_DIR/campaign-v1-u/snap/m-es/.snap-owner.json" >/dev/null

  # 5h) Listing failure (AccessDenied) fails closed
  if (FAKE_S5_LS_ERR=1 S3_PREFIX=campaign-v1-err m_snap_guard_write es m-es snap-m-es campaign-v1-err/snap/m-es 1) 2>"$W/m5ns-err.err"; then
    echo "expected fail-closed on ls error" >&2; exit 1
  fi
  grep -q 'failed to inspect repo' "$W/m5ns-err.err"

  # 6) End-to-end run-j.sh --dry-run checks for campaign-v1-mi build + legacy campaign-v1-m serving overrides
  BENCH_IN="$W/in-m" BENCH_OUT="$W/out-mi-es" BENCH_RUN="$W/run-mi-es" \
    S3_PREFIX=campaign-v1-mi M_HOST_CPUS=32 M_HOST_MEM_MIB=128000 \
    RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es M_EXPECTED_DOCS=29357141 \
    bash "$B/run-j.sh" --dry-run > "$W/dry-mi-es.log" 2>&1
  grep -q 'snapshot s3://.../campaign-v1-mi/snap/m-es (snap-m-es)' "$W/dry-mi-es.log"
  ! grep -q 'campaign-v1-mi/campaign-v1-mi/' "$W/dry-mi-es.log"

  # 6b) Gate-0.2 : même dry-run build dataprep sans valeur effective (ni
  # M_EXPECTED_DOCS ni replis) refusé avant lancement — message de la porte,
  # aucune ligne DRY build.
  if ( unset M_EXPECTED_DOCS M_DATAPREP_EXPECT_COUNT EXPECT_COUNT EXPECT_COUNT_EXPLICIT; \
       BENCH_IN="$W/in-m" BENCH_OUT="$W/out-mi-noexp" BENCH_RUN="$W/run-mi-noexp" \
       S3_PREFIX=campaign-v1-mi M_HOST_CPUS=32 M_HOST_MEM_MIB=128000 \
       RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es \
       bash "$B/run-j.sh" --dry-run > "$W/dry-mi-noexp.log" 2>&1 ); then
    echo "expected M_EXPECTED_DOCS refusal" >&2; exit 1
  fi
  grep -q 'M_EXPECTED_DOCS is required' "$W/dry-mi-noexp.log"
  ! grep -q 'DRY m_build_one_engine' "$W/dry-mi-noexp.log"

  ! BENCH_IN="$W/in-m" BENCH_OUT="$W/out-mi-bad" BENCH_RUN="$W/run-mi-bad" \
    S3_PREFIX=campaign-v1-mi M_HOST_CPUS=32 M_HOST_MEM_MIB=128000 \
    M_SNAP_BASE_PATH_OVERRIDE=snap/m-es \
    RUN_J_VARIANT=m M_SLOT=m-build-es VM_SLOT=m-build-es M_ROLE_MODE=build M_ENGINE=es M_SNAP_SUBDIR=m-es M_EXPECTED_DOCS=29357141 \
    bash "$B/run-j.sh" --dry-run > "$W/dry-mi-bad.log" 2>&1

  BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-leg" BENCH_RUN="$W/run-m-leg" \
    S3_PREFIX=campaign-v1-m M_SNAP_BASE_PATH_OVERRIDE=snap/m-surch-30c85e8 \
    RUN_J_VARIANT=m M_SLOT=m-cand-a VM_SLOT=m-cand-a M_ROLE_MODE=serve M_ENGINE=surch-candidate M_SOURCE=snapshot \
    bash "$B/run-j.sh" --dry-run > "$W/dry-m-leg.log" 2>&1
  grep -q 'snap_base_path=snap/m-surch-30c85e8' "$W/dry-m-leg.log"
  grep -q 'explicit legacy snapshot base_path override' "$W/dry-m-leg.log"

  BENCH_IN="$W/in-m" BENCH_OUT="$W/out-m-g1-leg" BENCH_RUN="$W/run-m-g1-leg" \
    S3_PREFIX=campaign-v1-m \
    M_SNAP_BASE_PATH_OVERRIDE_CAND=snap/m-surch-30c85e8 \
    M_SNAP_BASE_PATH_OVERRIDE_BASE=snap/m-surch-6f21b85 \
    RUN_J_VARIANT=m M_SLOT=m-g1 VM_SLOT=m-g1 M_ROLE_MODE=g1 M_SOURCE=snapshot \
    bash "$B/run-j.sh" --dry-run > "$W/dry-m-g1-leg.log" 2>&1
  grep -q 'snap_base_paths=(es=campaign-v1-m/snap/m-es,surch-candidate=snap/m-surch-30c85e8,surch-baseline=snap/m-surch-6f21b85)' "$W/dry-m-g1-leg.log"

  # 7) Static checks on run-j.sh wiring
  grep -q 'schema:"campaign-v1/snap-manifest-part", prefix:\$prefix' "$B/run-j.sh"
  grep -q 'm_snap_guard_write "\$label" "\$snap_subdir" "\$snap_name" "\$base_path" 0' "$B/run-j.sh"
  grep -q 'm_snap_guard_write "\$label" "\$snap_subdir" "\$snap_name" "\$base_path" 1' "$B/run-j.sh"
) > "$W/m5ns.log" 2>&1; then
  ok "M5ns: FIX-SNAPNS namespacing, legacy serving overrides, and cross-prefix/unmarked repo guard"
else
  fail "M5ns: FIX-SNAPNS checks failed ($(cat "$W/m5ns.log" 2>/dev/null || true))"
fi

# M5e: SURCH_MEMORY_LIMIT_BYTES stripped per SURCH-NOTES.md P1
if (
  set -Eeuo pipefail
  SURCH_MANIFEST_ENV=(SURCH_IDMAP_DISK=1 SURCH_MEMORY_LIMIT_BYTES=123456 SURCH_PREFIX_DISK=1)
  eval "$(awk '/^m_surch_strip_memory_limit_env\(\) \{/,/^\}/' "$B/run-j.sh")"
  m_surch_strip_memory_limit_env
  joined="${SURCH_MANIFEST_ENV[*]}"
  [[ "$joined" != *SURCH_MEMORY_LIMIT_BYTES* ]] && [[ "$joined" == *SURCH_IDMAP_DISK=1* ]]
) > "$W/m5e.log" 2>&1; then
  ok "M5e: SURCH_MEMORY_LIMIT_BYTES stripped (SURCH-NOTES.md P1)"
else
  fail "M5e: SURCH_MEMORY_LIMIT_BYTES strip failed ($(cat "$W/m5e.log"))"
fi

# M5f: value-free ndjson verifier rejects raw topKIds/topKScores/_source and accepts keyed hashes
if (
  set -Eeuo pipefail
  eval "$(awk '/^m_verify_value_free_ndjson\(\) \{/,/^\}/' "$B/run-j.sh")"
  printf '{"seq":1,"topKOrderedHash":"abc","topKMultisetHash":"def","status":200}\n' > "$W/clean-hash.ndjson"
  m_verify_value_free_ndjson "$W/clean-hash.ndjson"
  printf '{"seq":1,"topKIds":["id1"]}\n' > "$W/bad-ids.ndjson"
  ! m_verify_value_free_ndjson "$W/bad-ids.ndjson" 2>/dev/null
  printf '{"seq":1,"_source":{"NOM":"SECRET"}}\n' > "$W/bad-src.ndjson"
  ! m_verify_value_free_ndjson "$W/bad-src.ndjson" 2>/dev/null
  printf '{"seq":1,"nested":{"topKIds":["id1"]}}\n' > "$W/bad-nested.ndjson"
  ! m_verify_value_free_ndjson "$W/bad-nested.ndjson" 2>/dev/null
  printf '{"seq":1,"endpoint":"/deces/api/v1/id/rawdocid123"}\n' > "$W/bad-rawid.ndjson"
  ! m_verify_value_free_ndjson "$W/bad-rawid.ndjson" 2>/dev/null
  printf '{"seq":1,"endpoint":"/deces/api/v1/id/:id"}\n' > "$W/clean-id.ndjson"
  m_verify_value_free_ndjson "$W/clean-id.ndjson"
) > "$W/m5f.log" 2>&1; then
  ok "M5f: m_verify_value_free_ndjson accepts keyed hashes/:id and rejects topKIds/_source/nested/raw-id"
else
  fail "M5f: m_verify_value_free_ndjson check failed ($(cat "$W/m5f.log"))"
fi

# M5g: READY/GO/ABORT sync barrier round trip on local fake store
if (
  set -Eeuo pipefail
  SYNC_DIR="$W/fake-sync"
  mkdir -p "$SYNC_DIR/results/m-es" "$SYNC_DIR/sync"
  RUN="$W/sync-run"; mkdir -p "$RUN"
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }
  M_SYNC_LOCAL_DIR=$SYNC_DIR M_SYNC_POLL_S=0.1 M_SYNC_WAIT_MAX_S=5 J_MARKER=DONE REASON=
  eval "$(awk '/^m_sync_put\(\) \{/,/^\}/; /^m_sync_get\(\) \{/,/^\}/; /^m_sync_check_abort\(\) \{/,/^\}/; /^m_sync_post_ready\(\) \{/,/^\}/; /^m_sync_wait_go\(\) \{/,/^\}/' "$B/run-j.sh")"
  m_sync_post_ready m-es 12.3 10000
  [ -s "$SYNC_DIR/results/m-es/READY.json" ]
  jq -e '.marker == "READY" and .slot == "m-es" and .count == 10000' "$SYNC_DIR/results/m-es/READY.json" >/dev/null
  now=$(date -u +%s)
  jq -nc --argjson e "$now" '{marker:"GO", startEpoch:$e, slots:["m-es"]}' > "$SYNC_DIR/sync/GO.json"
  m_sync_wait_go m-es
  jq -nc '{marker:"ABORT", reason:"test abort"}' > "$SYNC_DIR/sync/ABORT.json"
  m_sync_check_abort
  [ "$J_MARKER" = PARTIAL ] && [[ "$REASON" == "abort: test abort" ]]
) > "$W/m5g.log" 2>&1; then
  ok "M5g: READY -> GO -> ABORT sync barrier round trip"
else
  fail "M5g: sync barrier check failed ($(cat "$W/m5g.log"))"
fi

# M5h: m_fetch_and_open derives 64-hex parity salt (mode 0600) and m_clean shreds it
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  if (
    set -Eeuo pipefail
    log() { :; }; die() { echo "die: $*" >&2; exit 1; }
    M_TMPFS_DIR=$M_TEST_SHM/m5h
    mkdir -p -m 700 "$M_TMPFS_DIR"
    M_TMP_ROOT= M_TMP_DEV_INO= M_TMP_UID= M_DROP_DIR= M_DROP_DEV_INO= M_DROP_UID= M_KEY_FILE= M_SEALED_FILE= M_PACK_DIR= M_PACK_DEV_INO= M_WORK_DIR= M_WORK_DEV_INO= M_SALT_FILE= M_ABORT_WATCH_PID=
    REPLAY_KEY_HEX=$SYN_KEY_HEX REPLAY_PACK_LOCAL=$W/syn.sealed REPLAY_PACK_SHA256=$SYN_PACK_SHA J_DIR=$B S3_ON=0
    eval "$(m_extract_funcs)"
    m_init_tmpfs
    m_fetch_and_open
    [ -n "$M_SALT_FILE" ] && [ -s "$M_SALT_FILE" ]
    [ "$(stat -c %a "$M_SALT_FILE")" = 600 ]
    salt_val=$(tr -d '[:space:]' < "$M_SALT_FILE")
    [[ "$salt_val" =~ ^[0-9a-f]{64}$ ]]
    expected_salt=$(node -e 'const c=require("node:crypto");process.stdout.write(c.createHmac("sha256",Buffer.from(process.argv[1],"hex")).update("parity-salt").digest("hex"));' "$SYN_KEY_HEX")
    [ "$salt_val" = "$expected_salt" ]
    salt_path=$M_SALT_FILE
    m_clean
    [ ! -e "$salt_path" ]
  ) > "$W/m5h.log" 2>&1; then
    ok "M5h: parity salt derived via HMAC-SHA256(packKey, 'parity-salt') mode 0600 and shredded by m_clean"
  else
    fail "M5h: parity salt test failed ($(cat "$W/m5h.log"))"
  fi
fi

# M5i (F2): m_g1_slot polls sync/ABORT.json during replay and between R1b/ABBA passes
if (
  set -Eeuo pipefail
  SYNC_DIR="$W/fake-sync-f2"
  JDIR="$W/fake-jdir-f2"
  mkdir -p "$SYNC_DIR/sync" "$JDIR" "$W/f2-run" "$W/f2-out" "$W/f2-work"
  cat > "$JDIR/replay-run.mjs" <<'EOF'
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const engIdx = args.indexOf("--engine");
const eng = engIdx >= 0 ? args[engIdx + 1] : "";
const wlIdx = args.indexOf("--workloads");
const wl = wlIdx >= 0 ? args[wlIdx + 1] : "";
const passIdx = args.indexOf("--abba-pass");
const passStr = passIdx >= 0 ? ":p" + args[passIdx + 1] : "";
const callsFile = process.env.F2_CALLS_FILE;
fs.appendFileSync(callsFile, wl + ":" + eng + passStr + "\n");
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ engine: eng, wl }) + "\n");
const mode = process.env.F2_ABORT_MODE || "";
if (mode === "between-r1b" && eng === "es") {
  fs.writeFileSync(process.env.F2_SYNC_DIR + "/sync/ABORT.json", JSON.stringify({ marker: "ABORT", reason: "m-es died" }));
} else if (mode === "during-abba" && wl === "G5_abba" && eng === "surch-baseline") {
  fs.writeFileSync(process.env.F2_SYNC_DIR + "/sync/ABORT.json", JSON.stringify({ marker: "ABORT", reason: "mid-abba abort" }));
  setTimeout(() => process.exit(0), 5000);
} else {
  process.exit(0);
}
EOF
  run_g1_case() {
    local mode=$1
    rm -rf "$SYNC_DIR/sync/ABORT.json" "$W/f2-out-$mode" "$W/f2-work-$mode" "$W/f2-calls-$mode" "$W/f2-clean-$mode"
    mkdir -p "$W/f2-out-$mode" "$W/f2-work-$mode"
    : > "$W/f2-calls-$mode"
    (
      set -Eeuo pipefail
      DRY=0; S3_ON=0; J_MARKER=DONE; REASON=; M_SLOT=m-g1; M_ABORT_POLL_S=0.1; M_ABBA_SWITCH_S=0
      M_SYNC_LOCAL_DIR=$SYNC_DIR; J_DIR=$JDIR; OUT=$W/f2-out-$mode; RUN=$W/f2-run
      M_WORK_DIR=$W/f2-work-$mode; M_PACK_DIR=$W/f2-work-$mode; M_SALT_FILE=$W/f2-work-$mode/salt
      : > "$M_SALT_FILE"
      M_TMP_ROOT=$W/f2-work-$mode; M_ABORT_WATCH_PID=
      SURCH_BASELINE_IMAGE=base; SURCH_PORT=9201; RESTORED_PORT=9202; SURCH_VOLUME=vol; J_REQUEST_TIMEOUT_MS=1000
      F2_CALLS_FILE=$W/f2-calls-$mode; F2_SYNC_DIR=$SYNC_DIR; F2_ABORT_MODE=$mode
      export F2_CALLS_FILE F2_SYNC_DIR F2_ABORT_MODE
      CLEAN_MARK=$W/f2-clean-$mode
      log() { :; }; phase() { :; }; die() { echo "die: $*" >&2; exit 1; }
      stop_all_engines() { :; }; drop_caches() { DROP_APPLIED=true; }
      stop_engine() { :; }; es_cleanup_s3_keystore() { :; }; g_cgroup() { :; }
      j_read_cgroup_mem() { echo '{"oom_kill":0,"docker_oom_killed":false}'; }
      docker() { echo 0; }
      m_init_tmpfs() { :; }; m_fetch_and_open() { :; }
      m_clean() { echo cleaned > "$CLEAN_MARK"; }
      m_verify_value_free_ndjson() { :; }
      m_start_serving_engine() {
        M_LAST_STATUS=ready; M_LAST_NAME=${4:-bench-$1}; M_LAST_URL=http://127.0.0.1:9999
        M_LAST_RESTORE_S=1; M_LAST_COUNT=100
      }
      eval "$(awk '/^m_sync_put\(\) \{/,/^\}/; /^m_sync_get\(\) \{/,/^\}/; /^m_sync_check_abort\(\) \{/,/^\}/; /^m_start_abort_watcher\(\) \{/,/^\}/; /^m_stop_abort_watcher\(\) \{/,/^\}/; /^m_run_replay_with_abort\(\) \{/,/^\}/; /^m_workload_plan_seconds\(\) \{/,/^\}/; /^m_check_serving_budget\(\) \{/,/^\}/; /^m_export_hashes_zst\(\) \{/,/^\}/; /^m_g1_slot\(\) \{/,/^\}/' "$B/run-j.sh")"
      m_g1_slot
      printf '%s|%s\n' "$J_MARKER" "$REASON" > "$W/f2-res-$mode"
    )
  }
  # 2a: ABORT between R1b engines stops before surch-candidate, surch-baseline and ABBA
  run_g1_case between-r1b
  [ "$(cat "$W/f2-calls-between-r1b")" = "R1b:es" ]
  [[ "$(cat "$W/f2-res-between-r1b")" == "PARTIAL|abort: m-es died" ]]
  [ -s "$W/f2-clean-between-r1b" ]
  # 2b: ABORT during ABBA pass 2 kills the running pass and skips passes 3 and 4
  run_g1_case during-abba
  calls_2b=$(wc -l < "$W/f2-calls-during-abba")
  [ "$calls_2b" -eq 5 ]
  [[ "$(cat "$W/f2-res-during-abba")" == "PARTIAL|abort: mid-abba abort" ]]
  [ -s "$W/f2-clean-during-abba" ]
  # 2c: No ABORT runs all 3 R1b + all 4 ABBA passes with --abba-pass 1..4
  run_g1_case none
  calls_2c=$(wc -l < "$W/f2-calls-none")
  [ "$calls_2c" -eq 7 ]
  grep -qxF 'G5_abba:surch-candidate:p1' "$W/f2-calls-none"
  grep -qxF 'G5_abba:surch-baseline:p2' "$W/f2-calls-none"
  grep -qxF 'G5_abba:surch-baseline:p3' "$W/f2-calls-none"
  grep -qxF 'G5_abba:surch-candidate:p4' "$W/f2-calls-none"
  [[ "$(cat "$W/f2-res-none")" == "DONE|" ]]
  [ -s "$W/f2-out-none/per-req-hashes-abba-p3-surch-baseline.ndjson.zst" ]
  [ -s "$W/f2-out-none/per-req-hashes-abba-p4-surch-candidate.ndjson.zst" ]
) > "$W/m5i.log" 2>&1; then
  ok "M5i (F2): m_g1_slot polls sync/ABORT.json, passes --abba-pass 1..4, and cleans up"
else
  fail "M5i (F2): m_g1_slot ABORT polling failed ($(cat "$W/m5i.log"))"
fi

# M5j (F3): m_sync_wait_go rejects slots excluded from GO.json and missing .slots
if (
  set -Eeuo pipefail
  SYNC_DIR="$W/fake-sync-f3"
  mkdir -p "$SYNC_DIR/sync" "$W/sync-run-f3"
  RUN="$W/sync-run-f3"
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }
  M_SYNC_LOCAL_DIR=$SYNC_DIR M_SYNC_POLL_S=0.1 M_SYNC_WAIT_MAX_S=2
  eval "$(awk '/^m_sync_put\(\) \{/,/^\}/; /^m_sync_get\(\) \{/,/^\}/; /^m_sync_check_abort\(\) \{/,/^\}/; /^m_sync_wait_go\(\) \{/,/^\}/' "$B/run-j.sh")"
  now=$(date -u +%s)
  # Excluded replica m-cand-b in fallback GO.json
  jq -nc --argjson e "$now" '{marker:"GO", startEpoch:$e, slots:["m-es","m-cand-a","m-base"]}' > "$SYNC_DIR/sync/GO.json"
  J_MARKER=DONE; REASON=
  rc=0; m_sync_wait_go m-cand-b || rc=$?
  [ "$rc" -eq 2 ] && [ "$J_MARKER" = PARTIAL ] && [[ "$REASON" == *"excluded from GO.json"* ]]
  [ ! -e "$RUN/.go.json" ]
  # Included slot m-cand-a succeeds
  J_MARKER=DONE; REASON=
  m_sync_wait_go m-cand-a
  [ "$J_MARKER" = DONE ]
  # Malformed GO.json missing .slots fails closed
  jq -nc --argjson e "$now" '{marker:"GO", startEpoch:$e}' > "$SYNC_DIR/sync/GO.json"
  J_MARKER=DONE; REASON=
  rc=0; m_sync_wait_go m-es || rc=$?
  [ "$rc" -eq 2 ] && [ "$J_MARKER" = PARTIAL ]
) > "$W/m5j.log" 2>&1; then
  ok "M5j (F3): m_sync_wait_go enforces GO.json slots list (rejects excluded slot and missing slots)"
else
  fail "M5j (F3): GO.json slots check failed ($(cat "$W/m5j.log"))"
fi

# M5k (F4): RUN_J_VARIANT=m defaults J_PACK_RESERVE_S=300 (j stays 900) and m_check_serving_budget fails fast
if (
  set -Eeuo pipefail
  j_res=$(RUN_J_VARIANT=j bash -c 'eval "$(awk "/^if \[ \"\\\$RUN_J_VARIANT\" = m \]; then/,/^fi/" "$1")"; printf "%s" "$J_PACK_RESERVE_S"' _ "$B/run-j.sh")
  m_res=$(RUN_J_VARIANT=m bash -c 'eval "$(awk "/^if \[ \"\\\$RUN_J_VARIANT\" = m \]; then/,/^fi/" "$1")"; printf "%s" "$J_PACK_RESERVE_S"' _ "$B/run-j.sh")
  [ "$j_res" = 900 ] && [ "$m_res" = 300 ]
  log() { :; }; die() { echo "die: $*" >&2; exit 1; }
  eval "$(awk '/^m_workload_plan_seconds\(\) \{/,/^\}/; /^m_check_serving_budget\(\) \{/,/^\}/' "$B/run-j.sh")"
  [ "$(m_workload_plan_seconds warmup,S1,S2)" = 960 ]
  [ "$(m_workload_plan_seconds R1b,G5_abba)" = 930 ]
  now=$(date -u +%s)
  # Enough for restore(150) + warmup(60) + S1(300) + S2(600) + pack_reserve(300) = 1410s
  J_PACK_RESERVE_S=300 RUN_DEADLINE_EPOCH=$(( now + 1800 )) m_check_serving_budget m-es warmup,S1,S2 150
  # Insufficient (only 1200s total -> 900s usable < 1110s required) -> fails fast
  ! (J_PACK_RESERVE_S=300 RUN_DEADLINE_EPOCH=$(( now + 1200 )) m_check_serving_budget m-es warmup,S1,S2 150) 2>/dev/null
  # Insufficient for m-g1 (restore 390 + R1b 630 + ABBA 300 = 1320s, pack_reserve 300 -> need 1620s)
  J_PACK_RESERVE_S=300 RUN_DEADLINE_EPOCH=$(( now + 1800 )) m_check_serving_budget m-g1 R1b,G5_abba 390
  ! (J_PACK_RESERVE_S=300 RUN_DEADLINE_EPOCH=$(( now + 1500 )) m_check_serving_budget m-g1 R1b,G5_abba 390) 2>/dev/null
) > "$W/m5k.log" 2>&1; then
  ok "M5k (F4): J_PACK_RESERVE_S default (m=300, j=900) and m_check_serving_budget preflight"
else
  fail "M5k (F4): budget preflight check failed ($(cat "$W/m5k.log"))"
fi

# M5lotb: dataprep lot-B diagnostics (RUST_LOG, value-free surch logs, disk stats, _count probe, loud peak RSS, rehearsal dry-run)
if (
  set -Eeuo pipefail
  log() { printf '%s\n' "$*" >&2; }; die() { echo "die: $*" >&2; exit 1; }
  J_DIR="$B"
  eval "$(awk '
    /^m_surch_ensure_dataprep_rust_log\(\) \{/,/^\}/
    /^m_capture_surch_logs\(\) \{/,/^\}/
    /^m_index_disk_stats\(\) \{/,/^\}/
    /^m_index_disk_bytes\(\) \{/,/^\}/
    /^m_dataprep_count_probe\(\) \{/,/^\}/
  ' "$B/run-j.sh")"

  # 1) m_surch_ensure_dataprep_rust_log replaces any existing RUST_LOG with warn,surch_api=info
  SURCH_MANIFEST_ENV=(SURCH_IDMAP_DISK=1 RUST_LOG=debug SURCH_PREFIX_DISK=1)
  m_surch_ensure_dataprep_rust_log
  [ "$(printf '%s\n' "${SURCH_MANIFEST_ENV[@]}" | grep -c '^RUST_LOG=')" = 1 ]
  [ "$(printf '%s\n' "${SURCH_MANIFEST_ENV[@]}" | grep '^RUST_LOG=')" = "RUST_LOG=warn,surch_api=info" ]

  # 2) m_capture_surch_logs sanitizes doc values and produces top_lines + last_200_lines
  docker() {
    if [ "$1" = logs ]; then
      printf '2026-12-21T01:02:03Z INFO surch_api: index opened\n'
      printf 'WARN surch_api: bad doc {"nom":"DUPONT"} _id=AbCd1234EfGh\n'
    elif [ "$1" = exec ]; then
      printf '21522034 13 10\n'
    fi
  }
  m_capture_surch_logs fake-surch surch-candidate "$W/lotb-surch-logs.json" >/dev/null 2>&1
  jq -e '.schema == "campaign-v1/surch-logs" and .rust_log == "warn,surch_api=info" and .value_free == true and .total_lines == 2 and (.top_lines | length == 2) and (.last_200_lines | length == 2)' "$W/lotb-surch-logs.json" >/dev/null
  ! grep -q 'DUPONT' "$W/lotb-surch-logs.json"
  ! grep -q 'AbCd1234EfGh' "$W/lotb-surch-logs.json"

  # 3) m_index_disk_stats returns du -sb bytes, file count, unique inodes (and distroless fallback)
  ds=$(m_index_disk_stats fake-es es vol-es)
  jq -e '.disk_bytes == 21522034 and .disk_file_count == 13 and .disk_unique_inodes == 10' <<< "$ds" >/dev/null
  [ "$(m_index_disk_bytes fake-es es vol-es)" = 21522034 ]

  docker() {
    case "$1" in
      exec) return 1 ;; # distroless surch
      image) return 0 ;;
      run) printf '21505650 13 10\n' ;;
    esac
  }
  ds_fb=$(m_index_disk_stats fake-surch surch vol-surch)
  jq -e '.disk_bytes == 21505650 and .disk_file_count == 13 and .disk_unique_inodes == 10' <<< "$ds_fb" >/dev/null

  # 4) m_dataprep_count_probe emits value-free count metadata and WARNING on non-200 (LOW 4)
  timeout() { shift; "$@"; }
  curl() { printf '{"count":12345,"nom":"SHOULD_NOT_APPEAR"}\n200\n'; }
  cp_out=$(m_dataprep_count_probe http://127.0.0.1:9200 deces 60.5 true)
  jq -e '.http_code == 200 and .count == 12345 and .during_ingest == true and .elapsed_s == 60.5' <<< "$cp_out" >/dev/null
  ! grep -q 'SHOULD_NOT_APPEAR' <<< "$cp_out"

  curl() { printf '{"error":{"type":"security_exception"}}\n401\n'; }
  cp_err_out=$(m_dataprep_count_probe http://127.0.0.1:9200 deces 120.0 true 2>"$W/cp-warn.err")
  jq -e '.http_code == 401 and .count == null and .error_type == "security_exception"' <<< "$cp_err_out" >/dev/null
  grep -q 'WARNING: dataprep _count probe returned http_code=401' "$W/cp-warn.err"

  # 5) Static wiring checks in run-j.sh for dataprep mode captures + loud peak RSS failure + LOW 5 clamp
  grep -q 'm_surch_ensure_dataprep_rust_log' "$B/run-j.sh"
  grep -q 'm_capture_surch_logs "\$name" "\$label" "\$OUT/\$surch_logs_file"' "$B/run-j.sh"
  grep -q 'peak_rss_ok:\$peak_rss_ok, peak_rss_failures:\$peak_rss_failures' "$B/run-j.sh"
  grep -q 'J_MARKER=PARTIAL' "$B/run-j.sh"
  grep -q 'ingest_counts:\$ingest_counts' "$B/run-j.sh"
  grep -q 'cpu_per_min:\$cpu_per_min' "$B/run-j.sh"
  grep -q 'index_disk_file_count:\$disk_file_count' "$B/run-j.sh"
  grep -q 'surch-logs-surch-candidate.json' "$B/run-j.sh"
  grep -q 'surch-logs-surch-baseline.json' "$B/run-j.sh"
  grep -q 'clamping to 60s max cadence' "$B/run-j.sh"
  grep -q 'capped at 60 s minimum interval' "$B/replay-report.mjs"

  # 6) dataprep-surch.rehearsal.sh --dry-run and /tmp refusal
  bash "$B/dataprep-surch.rehearsal.sh" campaign-v1/surch:sha-afbd850 --dry-run > "$W/reh-dry.log" 2>&1
  grep -q 'context=kiri' "$W/reh-dry.log"
  grep -q 'RUST_LOG=warn,surch_api=info' "$W/reh-dry.log"
  grep -q 'dup_probe=2x500' "$W/reh-dry.log"
  ! bash "$B/dataprep-surch.rehearsal.sh" campaign-v1/surch:sha-afbd850 --out=/tmp/forbidden --dry-run 2>/dev/null
) > "$W/m5lotb.log" 2>&1; then
  ok "M5lotb: dataprep lot-B diagnostics (RUST_LOG, value-free logs, disk stats, _count probe, loud peak RSS, rehearsal dry-run)"
else
  fail "M5lotb: dataprep lot-B diagnostics failed ($(cat "$W/m5lotb.log" 2>/dev/null || true))"
fi

if (
  set -Eeuo pipefail
  eval "$(awk '/^m_dataprep_eval_bulk_verdict\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_dataprep_resolve_expected\(\) \{/,/^\}/' "$B/run-j.sh")"

  # Clean pass matching expected unique count with 0 loss and 0 failed subchunks
  v=$(m_dataprep_eval_bulk_verdict true 0 0 29357141 29357141 29357141)
  jq -e '.bulk_ok == true and .verdict == "PASS" and .data_loss_docs == 0 and .dedup_docs == 0 and .count_match == true and (.fail_reasons | length == 0)' <<< "$v" >/dev/null

  # Clean pass when no expected count is provided
  v=$(m_dataprep_eval_bulk_verdict true 0 0 27005 27005 null)
  jq -e '.bulk_ok == true and .verdict == "PASS" and .data_loss_docs == 0 and .dedup_docs == 0 and .count_match == null' <<< "$v" >/dev/null

  # Cas (a) épinglé (essai loué 28/12) : inserted > visibles = réécritures dédupliquées par _id
  # prévues au design ; visibles == attendus, compteurs à 0 → bulk_ok true, dedup_docs rapporté
  # > 0, aucune raison data_loss (data_loss_docs reste présent au reçu pour compatibilité).
  v=$(m_dataprep_eval_bulk_verdict true 0 0 29357141 29516953 29357141)
  jq -e '.bulk_ok == true and .verdict == "PASS" and .dedup_docs == 159812 and .data_loss_docs == 159812 and .count_match == true and (.fail_reasons | length == 0)' <<< "$v" >/dev/null

  # Negative data_loss_docs (_count > inserted_lines) must FAIL; dedup_docs borné >= 0
  v=$(m_dataprep_eval_bulk_verdict true 0 0 29357200 29357141 null)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and .data_loss_docs == -59 and .dedup_docs == 0 and (.fail_reasons | index("data_loss_docs_negative:-59") != null)' <<< "$v" >/dev/null

  # failed_subchunks > 0 must FAIL
  v=$(m_dataprep_eval_bulk_verdict true 0 2 29357141 29357141 29357141)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and (.fail_reasons | index("failed_subchunks:2") != null)' <<< "$v" >/dev/null

  # Cas (c) épinglé : failed_subchunks > 0 → FAIL même avec dedup présent, sans raison data_loss
  v=$(m_dataprep_eval_bulk_verdict true 0 2 29357141 29516953 29357141)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and (.fail_reasons | index("failed_subchunks:2") != null) and (.fail_reasons | map(select(startswith("data_loss_docs"))) | length == 0)' <<< "$v" >/dev/null

  # docs != M_EXPECTED_DOCS must FAIL
  v=$(m_dataprep_eval_bulk_verdict true 0 0 29357140 29357140 29357141)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and .count_match == false and (.fail_reasons | index("count_mismatch:29357140!=29357141") != null)' <<< "$v" >/dev/null

  # Cas (b) épinglé : visibles < attendus → FAIL, raison de compte conservée, dedup jamais une raison
  v=$(m_dataprep_eval_bulk_verdict true 0 0 29357140 29516953 29357141)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and (.fail_reasons | index("count_mismatch:29357140!=29357141") != null) and (.fail_reasons | map(select(startswith("data_loss_docs"))) | length == 0)' <<< "$v" >/dev/null

  # Gate-0.2 épinglé : item_errors > 0 avec visibles == attendus -> FAIL raison item_errors
  v=$(m_dataprep_eval_bulk_verdict true 3 0 29357141 29516953 29357141)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and (.fail_reasons | index("item_errors:3") != null) and (.fail_reasons | map(select(startswith("data_loss_docs"))) | length == 0)' <<< "$v" >/dev/null

  # dataprep_incomplete, item_errors, docs_invalid must all FAIL
  v=$(m_dataprep_eval_bulk_verdict false 3 0 0 100 100)
  jq -e '.bulk_ok == false and .verdict == "FAIL" and (.fail_reasons | index("dataprep_incomplete") != null and index("item_errors:3") != null and index("docs_invalid") != null)' <<< "$v" >/dev/null

  # Gate-0.2 épinglé (A) : M_EXPECTED_DOCS obligatoire — refus sans valeur effective
  # (ni M_EXPECTED_DOCS, ni replis) et si invalide ; résolution et replis dans l'ordre.
  ! ( unset M_EXPECTED_DOCS M_DATAPREP_EXPECT_COUNT EXPECT_COUNT; EXPECT_COUNT_EXPLICIT=0; m_dataprep_resolve_expected >/dev/null 2>&1 )
  ! ( M_EXPECTED_DOCS=0; unset M_DATAPREP_EXPECT_COUNT EXPECT_COUNT; EXPECT_COUNT_EXPLICIT=0; m_dataprep_resolve_expected >/dev/null 2>&1 )
  [ "$( ( M_EXPECTED_DOCS=29357141; unset M_DATAPREP_EXPECT_COUNT EXPECT_COUNT; EXPECT_COUNT_EXPLICIT=0; m_dataprep_resolve_expected ) )" = 29357141 ]
  [ "$( ( unset M_EXPECTED_DOCS EXPECT_COUNT; M_DATAPREP_EXPECT_COUNT=29357141; EXPECT_COUNT_EXPLICIT=0; m_dataprep_resolve_expected ) )" = 29357141 ]
  [ "$( ( unset M_EXPECTED_DOCS M_DATAPREP_EXPECT_COUNT; EXPECT_COUNT=29357141; EXPECT_COUNT_EXPLICIT=1; m_dataprep_resolve_expected ) )" = 29357141 ]
  [ "$( ( M_EXPECTED_DOCS=111; M_DATAPREP_EXPECT_COUNT=222; EXPECT_COUNT=333; EXPECT_COUNT_EXPLICIT=1; m_dataprep_resolve_expected ) )" = 111 ]
  grep -q 'M_EXPECTED_DOCS is required for dataprep' "$B/run-j.sh"
  resolve_line=$(grep -n 'eff_expected=$(m_dataprep_resolve_expected)' "$B/run-j.sh" | head -1 | cut -d: -f1)
  run_line=$(grep -n 'm_dataprep_run "$label"' "$B/run-j.sh" | head -1 | cut -d: -f1)
  [ -n "$resolve_line" ] && [ -n "$run_line" ] && [ "$resolve_line" -lt "$run_line" ]

  grep -q 'M_EXPECTED_DOCS' "$B/run-j.sh"
  grep -q 'bulk_fail_reasons' "$B/run-j.sh"
) > "$W/m5verdict.log" 2>&1; then
  ok "M5verdict: m_dataprep_eval_bulk_verdict — dedup_docs informatif borné >= 0 jamais en fail_reasons, data_loss_docs positif retiré des raisons, failed_subchunks/compte/item_errors/incomplet conservés ; gate-0.2 M_EXPECTED_DOCS requis avant lancement dataprep"
else
  fail "M5verdict: m_dataprep_eval_bulk_verdict failed ($(cat "$W/m5verdict.log" 2>/dev/null || true))"
fi

# M5vd: point d'arrêt « visible ET durable » (arbitrage swarm 28/12 15:53:30Z) —
# arithmétique visible_durable_s = wall_s + barrier_wall_s épinglée, settings_at_start
# brut capturé au lancement de la passe des deux côtés (fixtures ES/surch), barrière
# dataprep chronométrée d'UN SEUL timer (br0→br1, du premier appel de barrière à la
# réception du _count final) jamais additionnée depuis refresh_s/flush_s.
# NOTE harnais : dans un subshell de condition « if ( set -e; … ) », bash ignore -e
# (bashfaq/105, vérifié bash 5.3.9) — ce bloc accumule donc explicitement les échecs
# dans $fails et termine par [ "$fails" -eq 0 ] pour que le if rougisse honnêtement.
if (
  set -Eeuo pipefail
  fails=0
  t() { if "$@"; then :; else fails=$((fails + 1)); printf 'ECHEC M5vd: %s\n' "$*" >&2; fi; }
  t_absent() { if "$@"; then fails=$((fails + 1)); printf 'ECHEC M5vd (motif attendu absent): %s\n' "$*" >&2; fi; }
  eval "$(awk '/^m_visible_durable_s\(\) \{/,/^\}/' "$B/run-j.sh")"
  eval "$(awk '/^m_read_index_settings_raw\(\) \{/,/^\}/' "$B/run-j.sh")"
  log() { :; }

  # Arithmétique épinglée : wall_s + barrier_wall_s (3 décimales) ; null si l'un des
  # deux manca — jamais de valeur inventée.
  t [ "$(m_visible_durable_s 508.703 21.986)" = "530.689" ]
  t [ "$(m_visible_durable_s 100 0.5)" = "100.500" ]
  t [ "$(m_visible_durable_s null 21.986)" = "null" ]
  t [ "$(m_visible_durable_s 508.703 null)" = "null" ]

  # settings_at_start : réponse BRUTE du GET _settings consignée telle quelle des deux
  # côtés (fixtures) — ES : corps complet sans filtrage (creation_date survit) ;
  # surch : null tel quel (404, corps vide, JSON invalide).
  mkdir -p "$W/vd-bin"
  cat > "$W/vd-bin/curl" <<'EOF'
#!/usr/bin/env bash
# stub curl (fixtures M5vd) : corps fixture puis code HTTP en dernière ligne,
# comme `curl -sS -w '\n%{http_code}'`.
printf '%s\n' "${STUB_BODY:-}"
printf '%s\n' "${STUB_CODE:-200}"
EOF
  chmod +x "$W/vd-bin/curl"
  es_raw=$(STUB_BODY='{"deces_index":{"settings":{"index":{"refresh_interval":"30s","number_of_replicas":"0","creation_date":"1735689600000","translog.durability":"request"}}}}' STUB_CODE=200 PATH="$W/vd-bin:$PATH" m_read_index_settings_raw "http://127.0.0.1:9200" deces_index)
  t jq -e '.deces_index.settings.index.creation_date == "1735689600000" and .deces_index.settings.index["translog.durability"] == "request" and .deces_index.settings.index.refresh_interval == "30s"' <<< "$es_raw"
  t [ "$(STUB_BODY='' STUB_CODE=404 PATH="$W/vd-bin:$PATH" m_read_index_settings_raw "http://127.0.0.1:9200" deces_index)" = "null" ]
  t [ "$(STUB_BODY='' STUB_CODE=200 PATH="$W/vd-bin:$PATH" m_read_index_settings_raw "http://127.0.0.1:9200" deces_index)" = "null" ]
  t [ "$(STUB_BODY='not json' STUB_CODE=200 PATH="$W/vd-bin:$PATH" m_read_index_settings_raw "http://127.0.0.1:9200" deces_index)" = "null" ]

  # Structure « un seul timer » épinglée par lecture : br0 avant le premier appel de
  # barrière (_refresh), _flush ES après (ordre inchangé), _count final puis br1 ;
  # barrier_wall_s mesuré de br1-br0, jamais additionné depuis refresh_s/flush_s
  # (mesurés séparément comme aujourd'hui, publiés à côté).
  br0_line=$(grep -n 'br0=$(now_ms)' "$B/run-j.sh" | head -1 | cut -d: -f1)
  rf_line=$(grep -n 'rf0=$(now_ms)' "$B/run-j.sh" | head -1 | cut -d: -f1)
  refresh_line=$(grep -n 'XPOST "$engine_url/$INDEX/_refresh"' "$B/run-j.sh" | head -1 | cut -d: -f1)
  flush_line=$(grep -n 'XPOST "$engine_url/$INDEX/_flush"' "$B/run-j.sh" | head -1 | cut -d: -f1)
  count_line=$(grep -n 'docs=$(count_of "$engine_url" "$INDEX"' "$B/run-j.sh" | head -1 | cut -d: -f1)
  br1_line=$(grep -n 'br1=$(now_ms)' "$B/run-j.sh" | head -1 | cut -d: -f1)
  vd_line=$(grep -n 'visible_durable_s=$(m_visible_durable_s' "$B/run-j.sh" | head -1 | cut -d: -f1)
  t [ -n "$br0_line" ]
  t [ -n "$rf_line" ]
  t [ -n "$refresh_line" ]
  t [ -n "$flush_line" ]
  t [ -n "$count_line" ]
  t [ -n "$br1_line" ]
  t [ -n "$vd_line" ]
  t [ "$br0_line" -le "$rf_line" ]
  t [ "$rf_line" -lt "$refresh_line" ]
  t [ "$refresh_line" -lt "$flush_line" ]
  t [ "$flush_line" -lt "$count_line" ]
  t [ "$count_line" -lt "$br1_line" ]
  t [ "$br1_line" -lt "$vd_line" ]
  t grep -q 'barrier_wall_s=$(awk -v d="$(( br1 - br0 ))"' "$B/run-j.sh"
  t_absent grep -E 'barrier_wall_s=.*(refresh_s|flush_s)' "$B/run-j.sh"
  t grep -q 'refresh_s=$(awk -v d="$(( rf1 - rf0 ))"' "$B/run-j.sh"
  t grep -q 'flush_s=$(awk -v d="$(( fl1 - fl0 ))"' "$B/run-j.sh"
  # visible_durable_s publié seulement avec le compte post-barrière lisible : la gate
  # « if [ "$docs" != null ] » doit se trouver ENTRE le _count final et l'assignation
  # (le même motif existe ailleurs dans run-j.sh — d'où ce pin borné par lignes).
  gate_line=$(grep -n 'if \[ "$docs" != null \]; then' "$B/run-j.sh" | awk -F: -v c="$count_line" -v v="$vd_line" '$1 > c && $1 < v { print $1; exit }')
  t [ -n "$gate_line" ]

  # settings_at_start capturé AU LANCEMENT de la passe (avant m_dataprep_run).
  settings_line=$(grep -n 'settings_at_start_json=$(m_read_index_settings_raw' "$B/run-j.sh" | head -1 | cut -d: -f1)
  run_line=$(grep -n 'm_dataprep_run "$label"' "$B/run-j.sh" | head -1 | cut -d: -f1)
  t [ -n "$settings_line" ]
  t [ -n "$run_line" ]
  t [ "$settings_line" -lt "$run_line" ]

  # Champs publiés (miroir du plumbing dedup_docs 0.1) : dp_meta → indexing-<label>.json
  # via la fusion + $dp, et snap-manifest-part.
  t grep -q -- '--argjson barrier_wall_s "$barrier_wall_s"' "$B/run-j.sh"
  t grep -q -- '--argjson visible_durable_s "$visible_durable_s"' "$B/run-j.sh"
  t grep -q -- '--argjson settings_at_start "$settings_at_start_json"' "$B/run-j.sh"
  t grep -q 'barrier_wall_s:$barrier_wall_s' "$B/run-j.sh"
  t grep -q 'visible_durable_s:$visible_durable_s' "$B/run-j.sh"
  t grep -q 'settings_at_start:$settings_at_start' "$B/run-j.sh"
  t grep -q -- '--argjson barrier_wall_s "${barrier_wall_s:-null}"' "$B/run-j.sh"
  t grep -q -- '--argjson visible_durable_s "${visible_durable_s:-null}"' "$B/run-j.sh"
  t grep -q -- '--argjson settings_at_start "${settings_at_start_json:-null}"' "$B/run-j.sh"
  t grep -q '+ $dp + $cg' "$B/run-j.sh"

  [ "$fails" -eq 0 ]
) > "$W/m5vd.log" 2>&1; then
  ok "M5vd: visible ET durable — visible_durable_s = wall_s + barrier_wall_s (un seul timer br0→br1 autour barrière + _count final, jamais refresh_s+flush_s), settings_at_start brut au lancement des deux côtés, champs publiés dp_meta → indexing + snap-manifest-part"
else
  fail "M5vd: visible-durable check failed ($(cat "$W/m5vd.log" 2>/dev/null || true))"
fi

if (
  set -Eeuo pipefail
  eval "$(awk '
    /^m_read_cgroup_anon_bytes\(\) \{/,/^\}/
    /^m_dataprep_stop_container\(\) \{/,/^\}/
    /^m_dataprep_build_series_json\(\) \{/,/^\}/
    /^m_dataprep_eval_bulk_verdict\(\) \{/,/^\}/
    /^m_engine_snap_subdir\(\) \{/,/^\}/
  ' "$B/run-j.sh")"
  die() { echo "DIE: $*" >&2; exit 1; }
  log() { :; }

  # 1) m_dataprep_build_series_json keeps ALL samples (>2), aligns cpu_per_min & docs_per_s, computes cores p50/p95/max & peak anon
  cf="$W/m3-counts.ndjson"; bf="$W/m3-cpu.ndjson"
  cat > "$cf" <<'EOF'
{"ts":"2026-12-22T00:01:00Z","elapsed_s":60.0,"http_code":200,"count":600000,"dur_ms":12,"error_type":null,"during_ingest":true}
{"ts":"2026-12-22T00:02:00Z","elapsed_s":120.0,"http_code":200,"count":1500000,"dur_ms":18,"error_type":null,"during_ingest":true}
{"ts":"2026-12-22T00:03:00Z","elapsed_s":180.0,"http_code":200,"count":2400000,"dur_ms":25,"error_type":null,"during_ingest":true}
{"ts":"2026-12-22T00:03:02Z","elapsed_s":182.0,"http_code":200,"count":2420000,"dur_ms":20,"error_type":null,"during_ingest":false}
EOF
  cat > "$bf" <<'EOF'
{"ts":"2026-12-22T00:01:00Z","minute":1,"elapsed_s":60.0,"delta_s":60.0,"engine_cpu_s":120.0,"engine_cpu_cores":2.0,"engine_cpu_pct":200.0,"backend_cpu_s":240.0,"backend_cpu_cores":4.0,"backend_cpu_pct":400.0,"engine_mem_bytes":1000,"backend_mem_bytes":2000,"engine_anon_bytes":1073741824,"backend_anon_bytes":2147483648,"count":600000,"count_http_code":200,"count_dur_ms":12}
{"ts":"2026-12-22T00:02:00Z","minute":2,"elapsed_s":120.0,"delta_s":60.0,"engine_cpu_s":180.0,"engine_cpu_cores":3.0,"engine_cpu_pct":300.0,"backend_cpu_s":360.0,"backend_cpu_cores":6.0,"backend_cpu_pct":600.0,"engine_mem_bytes":1500,"backend_mem_bytes":2500,"engine_anon_bytes":2147483648,"backend_anon_bytes":4294967296,"count":1500000,"count_http_code":200,"count_dur_ms":18}
{"ts":"2026-12-22T00:03:00Z","minute":3,"elapsed_s":180.0,"delta_s":60.0,"engine_cpu_s":240.0,"engine_cpu_cores":4.0,"engine_cpu_pct":400.0,"backend_cpu_s":120.0,"backend_cpu_cores":2.0,"backend_cpu_pct":200.0,"engine_mem_bytes":1200,"backend_mem_bytes":2200,"engine_anon_bytes":1610612736,"backend_anon_bytes":3221225472,"count":2400000,"count_http_code":200,"count_dur_ms":25}
{"ts":"2026-12-22T00:03:02Z","minute":4,"elapsed_s":182.0,"delta_s":2.0,"engine_cpu_s":20.0,"engine_cpu_cores":10.0,"engine_cpu_pct":1000.0,"backend_cpu_s":20.0,"backend_cpu_cores":10.0,"backend_cpu_pct":1000.0,"engine_mem_bytes":1200,"backend_mem_bytes":2200,"engine_anon_bytes":1610612736,"backend_anon_bytes":3221225472,"count":2420000,"count_http_code":200,"count_dur_ms":20}
EOF
  res=$(m_dataprep_build_series_json 60 "$cf" "$bf")
  jq -e '
    (.ingest_counts.series | length == 4)
    and (.ingest_counts.series[0].dur_ms == 12 and .ingest_counts.series[0].docs_per_s == 10000)
    and (.ingest_counts.series[1].delta_docs == 900000 and .ingest_counts.series[1].docs_per_s == 15000)
    and (.ingest_counts.series[2].delta_docs == 900000 and .ingest_counts.series[2].docs_per_s == 15000)
    and (.cpu_per_min | length == 4)
    and (.cpu_per_min[1].elapsed_s == 120 and .cpu_per_min[1].docs_per_s == 15000 and .cpu_per_min[1].backend_anon_bytes == 4294967296)
    and (.cores_summary.filter_min_delta_s == 5)
    and (.cores_summary.engine.count == 3 and .cores_summary.engine.p50 == 3 and .cores_summary.engine.p95 == 4 and .cores_summary.engine.max == 4)
    and (.cores_summary.backend.count == 3 and .cores_summary.backend.p50 == 4 and .cores_summary.backend.p95 == 6 and .cores_summary.backend.max == 6)
    and (.anon_summary.engine_peak_bytes == 2147483648)
    and (.anon_summary.backend_peak_bytes == 4294967296)
  ' <<< "$res" >/dev/null

  # 2) Regression check: $eng_cpu_s typo in m_dataprep_run jq merge MUST be gone
  ! grep -q 'engine_cpu_s: \$eng_cpu_s' "$B/run-j.sh"
  grep -q 'engine_cpu_s: \$engine_cpu_s' "$B/run-j.sh"

  # 3) dataprep_timeout recorded in bulk_fail_reasons when timed_out=true
  vt=$(m_dataprep_eval_bulk_verdict false 0 0 20000000 20000000 29357141 true)
  jq -e '.bulk_ok == false and (.fail_reasons | index("dataprep_timeout") != null and index("dataprep_incomplete") != null)' <<< "$vt" >/dev/null

  # 4) m_engine_snap_subdir handles surch-w1/w8/w30
  SURCH_IMAGE_COMMIT=ee3a54b4f751268a6a5667a7596b1e909eef654b
  [ "$(m_engine_snap_subdir surch-w1)" = "m-surch-ee3a54b-w1" ]
  [ "$(m_engine_snap_subdir surch-w8)" = "m-surch-ee3a54b-w8" ]
  [ "$(m_engine_snap_subdir surch-w30)" = "m-surch-ee3a54b-w30" ]

  # 5) m_read_cgroup_anon_bytes parses memory.stat anon
  mkdir -p "$W/cg-fake"
  printf 'anon 123456789\nfile 987654321\n' > "$W/cg-fake/memory.stat"
  g_cgroup() { printf '%s\n' "$W/cg-fake"; }
  [ "$(m_read_cgroup_anon_bytes fake)" = "123456789" ]

  # 6) MEDIUM 3: nearest-sample docs_per_s alignment for CPU-only intermediate buckets (e.g. 30s vs 60s)
  cf_a="$W/m3-align-c.ndjson"; bf_a="$W/m3-align-b.ndjson"
  cat > "$cf_a" <<'EOF'
{"ts":"2026-12-22T00:01:00Z","elapsed_s":60.0,"http_code":200,"count":600000,"dur_ms":12,"error_type":null,"during_ingest":true}
{"ts":"2026-12-22T00:02:00Z","elapsed_s":120.0,"http_code":200,"count":1500000,"dur_ms":18,"error_type":null,"during_ingest":true}
{"ts":"2026-12-22T00:05:00Z","elapsed_s":300.0,"http_code":200,"count":3300000,"dur_ms":20,"error_type":null,"during_ingest":true}
EOF
  cat > "$bf_a" <<'EOF'
{"ts":"2026-12-22T00:00:30Z","minute":1,"elapsed_s":30.0,"delta_s":30.0,"engine_cpu_s":30.0,"engine_cpu_cores":1.0,"engine_cpu_pct":100.0,"backend_cpu_s":60.0,"backend_cpu_cores":2.0,"backend_cpu_pct":200.0,"engine_mem_bytes":1000,"backend_mem_bytes":2000,"engine_anon_bytes":1000,"backend_anon_bytes":2000,"count":null,"count_http_code":null,"count_dur_ms":null}
{"ts":"2026-12-22T00:01:30Z","minute":2,"elapsed_s":90.0,"delta_s":30.0,"engine_cpu_s":60.0,"engine_cpu_cores":2.0,"engine_cpu_pct":200.0,"backend_cpu_s":90.0,"backend_cpu_cores":3.0,"backend_cpu_pct":300.0,"engine_mem_bytes":1000,"backend_mem_bytes":2000,"engine_anon_bytes":1000,"backend_anon_bytes":2000,"count":null,"count_http_code":null,"count_dur_ms":null}
{"ts":"2026-12-22T00:03:30Z","minute":3,"elapsed_s":210.0,"delta_s":30.0,"engine_cpu_s":60.0,"engine_cpu_cores":2.0,"engine_cpu_pct":200.0,"backend_cpu_s":90.0,"backend_cpu_cores":3.0,"backend_cpu_pct":300.0,"engine_mem_bytes":1000,"backend_mem_bytes":2000,"engine_anon_bytes":1000,"backend_anon_bytes":2000,"count":null,"count_http_code":null,"count_dur_ms":null}
EOF
  res_a=$(m_dataprep_build_series_json 60 "$cf_a" "$bf_a")
  jq -e '
    (.cpu_per_min[0].docs_per_s == 10000)
    and (.cpu_per_min[1].docs_per_s == 15000)
    and (.cpu_per_min[2].docs_per_s == null)
  ' <<< "$res_a" >/dev/null

  # 7) HIGH 1: m_dataprep_stop_container calls /stop API, docker stop, and escalates to docker kill if still running
  fake_bin="$W/fake-bin"
  mkdir -p "$fake_bin"
  stop_log="$W/stop-calls.log"
  stop_state="$W/stop-state"
  cat > "$fake_bin/docker" <<EOF
#!/usr/bin/env bash
sub=\${1:-}
shift || true
printf 'docker %s %s\n' "\$sub" "\$*" >> "$stop_log"
case "\$sub" in
  inspect)
    if [ "\$(cat "$stop_state")" = "running" ]; then echo true; else echo false; fi ;;
  exec)
    echo "200" ;;
  stop)
    if [ "\${FAKE_STOP_STUCK:-0}" != 1 ]; then echo "stopped" > "$stop_state"; fi
    exit 0 ;;
  kill)
    if [ "\${FAKE_KILL_STUCK:-0}" != 1 ]; then echo "stopped" > "$stop_state"; fi
    exit 0 ;;
esac
EOF
  chmod +x "$fake_bin/docker"

  : > "$stop_log"; echo "running" > "$stop_state"
  r1=$(PATH="$fake_bin:$PATH" m_dataprep_stop_container fake-be 8080 deces 10)
  [ "$r1" = "api=200;docker_stop" ]
  grep -q '/recipes/deces/stop' "$stop_log"
  grep -q '^docker stop --time 10 fake-be$' "$stop_log"

  : > "$stop_log"; echo "running" > "$stop_state"
  r2=$(PATH="$fake_bin:$PATH" FAKE_STOP_STUCK=1 m_dataprep_stop_container fake-be 8080 deces 10)
  [ "$r2" = "api=200;docker_kill" ]
  grep -q '^docker kill fake-be$' "$stop_log"

  : > "$stop_log"; echo "running" > "$stop_state"
  r3=$(PATH="$fake_bin:$PATH" FAKE_STOP_STUCK=1 FAKE_KILL_STUCK=1 m_dataprep_stop_container fake-be 8080 deces 10)
  [ "$r3" = "api=200;still_running" ]

  # Static guard: m_dataprep_run records cap + post-stop counts and stops backend before final count / snapshot
  grep -q 'docs_at_cap' "$B/run-j.sh"
  grep -q 'docs_after_stop' "$B/run-j.sh"
  grep -q 'm_dataprep_stop_container' "$B/run-j.sh"
  grep -q 'refusing to refresh or snapshot' "$B/run-j.sh"
) > "$W/m5mm3.log" 2>&1; then
  ok "M5mm3: full _count series, aligned CPU/anon buckets, cores p50/p95/max (stub filtered), \$engine_cpu_s fix, timeout stop/cap+post-stop counts, nearest alignment, surch-w* subdirs"
else
  fail "M5mm3: M3 series/scaling check failed ($(cat "$W/m5mm3.log" 2>/dev/null || true))"
fi

printf 'run-j.test.sh: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
