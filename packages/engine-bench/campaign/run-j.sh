#!/usr/bin/env bash
# run-j.sh — Run J CPU re-measure + parity on surch 89f893a (campaign v1):
# fresh ingest on ES 8.6.1 and surch (SURCH_IDMAP_DISK=1, SURCH_PREFIX_DISK=1,
# SURCH_PHASE_METRICS absent), then Run H CPU/msearch/throughput legs, then
# Run I extended parity classification with value-free boundary exports.
#
#   ./run-j.sh --dry-run | --check-expected | --local | --no-poweroff | --no-push
#   ./run-j.sh --phases=ingest,cpu,parity --expect-count=N --corpus=<f> --scale=<l>
if [[ ${BENCH_PROFILE:-} == reframe && ${1:-} =~ ^--(restore-body|restore|readback|reopen)$ ]]; then
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/native-restore.mjs" "$@"
fi
if [[ ${BENCH_PROFILE:-} == reframe ]]; then
  if [[ ${1:-} == --produce ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/monthly.mjs" "$@"; fi
  if [[ ${1:-} == --check-monthly ]]; then "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/phase-gate.mjs" --verify >/dev/null || exit 2; shift; exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/monthly.mjs" "$@"; fi
  # Not behind the receipt: it orders nothing and touches no input. A refusal here only leaves strict gain OPEN.
  if [[ ${1:-} =~ ^--(serve|probe|local)$ ]]; then exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/clock-probe.mjs" "$@"; fi
  exec "${REFRAME_NODE:-/usr/bin/node}" "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/phase-gate.mjs" "$@"
fi
set -Eeuo pipefail
export LC_ALL=C
export HOME=${HOME:-/root}

J_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
export RUN_J=1
RUN_J_VARIANT=${RUN_J_VARIANT:-j}
case "$RUN_J_VARIANT" in j|k|l|m) ;; *) printf '[run-j] RUN_J_VARIANT must be j, k, l or m (got %s)\n' "$RUN_J_VARIANT" >&2; exit 2 ;; esac
ROLE_TAG=j
RUNNER_TAG=run-j
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$RUN_J_VARIANT}
if [ "$RUN_J_VARIANT" = m ]; then
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-m.txt}
  S3_PREFIX=${S3_PREFIX:-campaign-v1-m}
  RUN_MAX_S=${RUN_MAX_S:-2400}
else
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
  S3_PREFIX=${S3_PREFIX:-campaign-v1-j}
  RUN_MAX_S=${RUN_MAX_S:-9600}
fi
T_INGEST=${J_INGEST_TIMEOUT_S:-3600}
G_BUDGET_S=${G_BUDGET_S:-600}
G_PACK_RESERVE_S=${G_PACK_RESERVE_S:-900}
D_SURCH_SOURCE=ingest

EXPECT_COUNT_EXPLICIT=0
[ -n "${EXPECT_COUNT:-}" ] && EXPECT_COUNT_EXPLICIT=1

J_ARGS=("$@")
set --
RUN_G_AS_LIB=1
# shellcheck source=run-g.sh
. "$J_DIR/run-g.sh"
set -- "${J_ARGS[@]}"
unset J_ARGS

ROLE_TAG=j
RUNNER_TAG=run-j
if [ "$RUN_J_VARIANT" = m ]; then
  C_PROTOCOL_ID=m-replay-v1
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-m.txt}
else
  C_PROTOCOL_ID=j-v1
  EXPECTED_FILES=${EXPECTED_FILES:-$J_DIR/expected-files-j.txt}
fi
REPLAY_WORKLOADS=${REPLAY_WORKLOADS:-warmup,S1,S2}
REPLAY_PACK_KEY=${REPLAY_PACK_KEY:-replay/pack.sealed}
REPLAY_PACK_SHA256=${REPLAY_PACK_SHA256:-}
REPLAY_PACK_LOCAL=${REPLAY_PACK_LOCAL:-}
REPLAY_KEY_WAIT_S=${REPLAY_KEY_WAIT_S:-5400}
REPLAY_KEY_DROP_DIR=${REPLAY_KEY_DROP_DIR:-}
REPLAY_KEY_DROP_USER=${REPLAY_KEY_DROP_USER:-}
REPLAY_KEY_POLL_S=${REPLAY_KEY_POLL_S:-1}
REPLAY_KEY_CONSOLE=${REPLAY_KEY_CONSOLE:-/dev/console}
if [ -z "${SURCH_BASELINE_IMAGE:-}" ] && [ -s "${IN:-}/manifest.json" ]; then
  SURCH_BASELINE_IMAGE=$(jq -r '.runM.baselineTag // empty' "$IN/manifest.json" 2>/dev/null || true)
fi
SURCH_BASELINE_IMAGE=${SURCH_BASELINE_IMAGE:-campaign-v1/surch:sha-6f21b85}
M_SLOT=${M_SLOT:-${VM_SLOT:-}}
M_ROLE_MODE=${M_ROLE_MODE:-}
M_ENGINE=${M_ENGINE:-all}
M_SOURCE=${M_SOURCE:-ingest}
M_SNAP_SUBDIR=${M_SNAP_SUBDIR:-}
M_SNAP_BASE_PATH_OVERRIDE=${M_SNAP_BASE_PATH_OVERRIDE:-}
M_SNAP_BASE_PATH_OVERRIDE_ES=${M_SNAP_BASE_PATH_OVERRIDE_ES:-}
M_SNAP_BASE_PATH_OVERRIDE_CAND=${M_SNAP_BASE_PATH_OVERRIDE_CAND:-}
M_SNAP_BASE_PATH_OVERRIDE_BASE=${M_SNAP_BASE_PATH_OVERRIDE_BASE:-}
M_ALLOW_UNMARKED_REPO=${M_ALLOW_UNMARKED_REPO:-0}
M_SYNC_BARRIER=${M_SYNC_BARRIER:-0}
M_SYNC_POLL_S=${M_SYNC_POLL_S:-5}
M_SYNC_WAIT_MAX_S=${M_SYNC_WAIT_MAX_S:-300}
M_ABORT_POLL_S=${M_ABORT_POLL_S:-15}
M_ABBA_SWITCH_S=${M_ABBA_SWITCH_S:-15}
M_SYNC_LOCAL_DIR=${M_SYNC_LOCAL_DIR:-}
M_SNAP_NAME_PREFIX=${M_SNAP_NAME_PREFIX:-snap}
M_BUILD_METHOD=${M_BUILD_METHOD:-dataprep}
M_BUILD_MEM=${M_BUILD_MEM:-}
M_BUILD_ES_HEAP=${M_BUILD_ES_HEAP:-}
M_BUILD_CPUS=${M_BUILD_CPUS:-}
M_BUILD_WORKERS=${M_BUILD_WORKERS:-}
M_BUILD_CONCURRENCY=${M_BUILD_CONCURRENCY:-}
M_BUILD_DOCS=${M_BUILD_DOCS:-}
M_BUILD_MAX_BYTES=${M_BUILD_MAX_BYTES:-}
M_BUILD_ES_LOAD_SETTINGS=${M_BUILD_ES_LOAD_SETTINGS:-}
M_BUILD_ES_RESTORE_SETTINGS=${M_BUILD_ES_RESTORE_SETTINGS:-}
M_DATAPREP_BACKEND_IMAGE=${M_DATAPREP_BACKEND_IMAGE:-matchid/matchid-backend:0.4.0-300ef7}
M_DATAPREP_CHUNK_SIZE=${M_DATAPREP_CHUNK_SIZE:-75000}
M_DATAPREP_ES_THREADS=${M_DATAPREP_ES_THREADS:-30}
M_DATAPREP_RECIPE_THREADS=${M_DATAPREP_RECIPE_THREADS:-32}
M_DATAPREP_RECIPE_QUEUE=${M_DATAPREP_RECIPE_QUEUE:-34}
M_DATAPREP_ES_CHUNK=${M_DATAPREP_ES_CHUNK:-500}
M_DATAPREP_ES_MAX_TRIES=${M_DATAPREP_ES_MAX_TRIES:-3}
M_DATAPREP_ES_PRELOAD=${M_DATAPREP_ES_PRELOAD:-[]}
M_DATAPREP_ES_MEM=${M_DATAPREP_ES_MEM:-62000m}
M_DATAPREP_RECIPE=${M_DATAPREP_RECIPE:-deces_dataprep}
M_DATAPREP_PROJECT_NAME=${M_DATAPREP_PROJECT_NAME:-deces-dataprep}
M_DATAPREP_CONNECTOR=${M_DATAPREP_CONNECTOR:-upload}
M_DATAPREP_INPUT_PREFIX=${M_DATAPREP_INPUT_PREFIX:-}
M_DATAPREP_BUCKET=${M_DATAPREP_BUCKET:-}
M_EXPECTED_DOCS=${M_EXPECTED_DOCS:-}
M_DATAPREP_EXPECT_COUNT=${M_DATAPREP_EXPECT_COUNT:-}
M_DATAPREP_FILES_TO_PROCESS=${M_DATAPREP_FILES_TO_PROCESS:-'deces-((19[7-9][0-9]|20(0[0-9]|1[0-9]|2[0-4]))|202[56]-m(0[1-9]|1[0-2]))\.txt\.gz'}
M_DATAPREP_PROJECTS_DIR=${M_DATAPREP_PROJECTS_DIR:-}
M_DATAPREP_UPLOAD_DIR=${M_DATAPREP_UPLOAD_DIR:-}
M_DATAPREP_PORT=${M_DATAPREP_PORT:-8081}
M_DATAPREP_TIMEOUT_S=${M_DATAPREP_TIMEOUT_S:-2520}
M_DATAPREP_COUNT_START_S=${M_DATAPREP_COUNT_START_S:-60}
M_DATAPREP_COUNT_INTERVAL_S=${M_DATAPREP_COUNT_INTERVAL_S:-60}
M_DATAPREP_CPU_INTERVAL_S=${M_DATAPREP_CPU_INTERVAL_S:-60}
M_REQUIRE_PEAK_RSS=${M_REQUIRE_PEAK_RSS:-0}
M_SALT_FILE=
M_ABORT_WATCH_PID=
M_TMP_ROOT=
M_TMP_DEV_INO=
M_TMP_UID=
M_DROP_DIR=
M_DROP_DEV_INO=
M_DROP_UID=
M_KEY_FILE=
M_SEALED_FILE=
M_PACK_DIR=
M_PACK_DEV_INO=
M_WORK_DIR=
M_WORK_DEV_INO=
T_INGEST=${J_INGEST_TIMEOUT_S:-3600}
J_PARITY_BUDGET_S=${J_PARITY_BUDGET_S:-900}
J_REQUEST_TIMEOUT_MS=${J_REQUEST_TIMEOUT_MS:-30000}
if [ "$RUN_J_VARIANT" = m ]; then
  # Run M fleet default pack reserve (5 min vs 1 min nominal clean/upload); builders override via user-data.
  J_PACK_RESERVE_S=${J_PACK_RESERVE_S:-300}
  # Prod serving caps (deploy/k8s/overlays/prod/elasticsearch.prod.yaml:44-57, AMEND.md)
  J_P1_CPUS=${J_P1_CPUS:-3.5}
  J_P1_MEM=${J_P1_MEM:-10g}
  J_P1_ES_HEAP=${J_P1_ES_HEAP:-3g}
  STOP_ENGINE_TIMEOUT_S=${STOP_ENGINE_TIMEOUT_S:-10}
else
  J_PACK_RESERVE_S=${J_PACK_RESERVE_S:-900}
  J_P1_CPUS=${J_P1_CPUS:-2.5}
  J_P1_MEM=${J_P1_MEM:-8g}
  J_P1_ES_HEAP=${J_P1_ES_HEAP:-4g}
fi
H_EXTRA_BODIES_FILE=${H_EXTRA_BODIES_FILE:-$IN/private/realq/h-extra-bodies.ndjson}
J_PRIVATE_DIR=
J_MARKER=DONE
D_SURCH_SOURCE=ingest

for arg in "$@"; do
  case "$arg" in
    --local) LOCAL=1; POWEROFF=0 ;;
    --no-poweroff) POWEROFF=0 ;;
    --dry-run) DRY=1; POWEROFF=0; PUSH=0 ;;
    --check-expected) CHECK_EXPECTED=1; POWEROFF=0; PUSH=0 ;;
    --no-push) PUSH=0 ;;
    --phases=*) PHASES=${arg#*=} ;;
    --expect-count=*) EXPECT_COUNT=${arg#*=}; EXPECT_COUNT_EXPLICIT=1 ;;
    --corpus=*) CORPUS_ZST=${arg#*=} ;;
    --scale=*) SCALE_LABEL=${arg#*=} ;;
    --slot=*) M_SLOT=${arg#*=}; VM_SLOT=$M_SLOT; export VM_SLOT ;;
    --mode=*) M_ROLE_MODE=${arg#*=} ;;
    --engine=*) M_ENGINE=${arg#*=} ;;
    --source=*) M_SOURCE=${arg#*=} ;;
    --snap-subdir=*) M_SNAP_SUBDIR=${arg#*=} ;;
    --sync-barrier=*) M_SYNC_BARRIER=${arg#*=} ;;
    -h|--help) sed -n '2,/^set -Eeuo/p' "$0" | grep -v '^set -Eeuo' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '[run-j] unknown option (see --help)\n' >&2; exit 2 ;;
  esac
done

builder_names() {
  local instance
  # Never attach an earlier builder's volume, or remove its stopped container.
  # Allocate before installing the EXIT trap, including for preflight failures.
  read -r instance < /proc/sys/kernel/random/uuid
  NET=bench-$instance
  ES_NAME=$NET-es
  SURCH_NAME=$NET-surch
  RESTORED_NAME=$NET-restored
  ES_VOLUME=$ES_NAME-data
  SURCH_VOLUME=$SURCH_NAME-data
  RESTORED_VOLUME=$RESTORED_NAME-data
  export CONTAINER_RE="^$NET-"
}
if [[ $RUN_J_VARIANT == m && $M_ROLE_MODE == build && $DRY != 1 && $CHECK_EXPECTED != 1 ]]; then
  builder_names
fi

for setting in T_INGEST J_PARITY_BUDGET_S J_REQUEST_TIMEOUT_MS J_PACK_RESERVE_S; do
  [[ "${!setting}" =~ ^[1-9][0-9]{0,8}$ ]] || die "$setting must be a positive integer"
done
unset setting

j_clean_parity() {
  if [ -n "$J_PRIVATE_DIR" ]; then
    rm -f -- "$J_PRIVATE_DIR/parity.key" "$J_PRIVATE_DIR/parity-es.json" "$J_PRIVATE_DIR/parity-surch.json"
    rmdir -- "$J_PRIVATE_DIR" 2>/dev/null || true
    J_PRIVATE_DIR=
  fi
}

m_shred_file() {
  local f=$1
  [ -n "$f" ] || return 0
  node -e '
    const fs = require("node:fs");
    const target = process.argv[1];
    const O_RDWR = fs.constants.O_RDWR;
    const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
    const O_NONBLOCK = fs.constants.O_NONBLOCK;
    const CHUNK = 65536;

    function sameEntry(p, st) {
      let lst;
      try {
        lst = fs.lstatSync(p, { bigint: true });
      } catch {
        return false;
      }
      return !lst.isSymbolicLink() && lst.dev === st.dev && lst.ino === st.ino;
    }

    function overwriteFd(fd, size) {
      if (size <= 0n) {
        try { fs.fsyncSync(fd); } catch {}
        return;
      }
      const zeros = Buffer.alloc(Number(size < BigInt(CHUNK) ? size : BigInt(CHUNK)));
      let pos = 0n;
      while (pos < size) {
        const rem = size - pos;
        const len = Number(rem < BigInt(zeros.length) ? rem : BigInt(zeros.length));
        const off = pos <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pos) : pos;
        const w = fs.writeSync(fd, zeros, 0, len, off);
        if (w <= 0) break;
        pos += BigInt(w);
      }
      try { fs.fsyncSync(fd); } catch {}
    }

    let fd;
    try {
      fd = fs.openSync(target, O_RDWR | O_NOFOLLOW | O_NONBLOCK);
    } catch (e) {
      const code = e && e.code;
      if (code === "ENOENT") process.exit(0);
      if (code === "ELOOP") {
        try {
          const lst = fs.lstatSync(target, { bigint: true });
          if (lst.isSymbolicLink()) fs.unlinkSync(target);
        } catch {}
        process.exit(0);
      }
      if (code === "EISDIR") process.exit(0);
      if (code === "ENXIO" || code === "EOPNOTSUPP" || code === "EACCES" || code === "EPERM") {
        try {
          const lst = fs.lstatSync(target, { bigint: true });
          if (!lst.isSymbolicLink() && !lst.isDirectory()) fs.unlinkSync(target);
        } catch {}
        process.exit(0);
      }
      process.exit(0);
    }

    let st;
    try {
      st = fs.fstatSync(fd, { bigint: true });
      if (st.isFile() && st.nlink === 1n) {
        overwriteFd(fd, st.size);
      }
    } catch {
      process.exit(0);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }

    if (sameEntry(target, st)) {
      try { fs.unlinkSync(target); } catch {}
    }
  ' "$f" || true
}

m_drop_dir_ok() {
  local d=$1 exp_dev_ino=${2:-} exp_uid=${3:-} p
  [ -n "$d" ] || return 1
  while [ "${d%/}" != "$d" ] && [ "$d" != "/" ]; do d=${d%/}; done
  [ "$d" != "/" ] || return 1
  [ ! -L "$d" ] && [ -d "$d" ] || return 1
  p=$d
  while [ "$p" != "/" ] && [ "$p" != "." ]; do
    [ ! -L "$p" ] || return 1
    p=$(dirname -- "$p")
  done
  [ "$(stat -f -c %T -- "$d" 2>/dev/null || true)" = tmpfs ] || return 1
  if [ -n "$exp_dev_ino" ]; then
    [ "$(stat -c '%d:%i' -- "$d" 2>/dev/null || true)" = "$exp_dev_ino" ] || return 1
  fi
  if [ -n "$exp_uid" ]; then
    [ "$(stat -c '%u' -- "$d" 2>/dev/null || true)" = "$exp_uid" ] || return 1
  fi
  [ "$(stat -c '%a' -- "$d" 2>/dev/null || true)" = 700 ] || return 1
  return 0
}

m_shred_dir() {
  local d=$1 exp_dev_ino=${2:-} exp_uid=${3:-} msg line
  [ -n "$d" ] || return 0
  while [ "${d%/}" != "$d" ] && [ "$d" != "/" ]; do d=${d%/}; done
  [ "$d" != "/" ] || return 0
  msg=$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { execFileSync } = require("node:child_process");
    const rootPath = process.argv[1];
    const expDevIno = process.argv[2] || "";
    const expUid = process.argv[3] || "";
    const O_RDONLY = fs.constants.O_RDONLY;
    const O_RDWR = fs.constants.O_RDWR;
    const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
    const O_NONBLOCK = fs.constants.O_NONBLOCK;
    const O_DIRECTORY = fs.constants.O_DIRECTORY;
    const CHUNK = 65536;

    function noParentSymlinks(target) {
      let p = target;
      while (p !== "/" && p !== ".") {
        let lst;
        try {
          lst = fs.lstatSync(p, { bigint: true });
        } catch {
          return false;
        }
        if (lst.isSymbolicLink()) return false;
        const parent = path.dirname(p);
        if (parent === p) break;
        p = parent;
      }
      return true;
    }

    function sameEntry(p, st) {
      let lst;
      try {
        lst = fs.lstatSync(p, { bigint: true });
      } catch {
        return false;
      }
      return !lst.isSymbolicLink() && lst.dev === st.dev && lst.ino === st.ino;
    }

    function overwriteFd(fd, size) {
      if (size <= 0n) {
        try { fs.fsyncSync(fd); } catch {}
        return;
      }
      const zeros = Buffer.alloc(Number(size < BigInt(CHUNK) ? size : BigInt(CHUNK)));
      let pos = 0n;
      while (pos < size) {
        const rem = size - pos;
        const len = Number(rem < BigInt(zeros.length) ? rem : BigInt(zeros.length));
        const off = pos <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pos) : pos;
        const w = fs.writeSync(fd, zeros, 0, len, off);
        if (w <= 0) break;
        pos += BigInt(w);
      }
      try { fs.fsyncSync(fd); } catch {}
    }

    function isTmpfsFd(fd) {
      try {
        const out = execFileSync("stat", ["-f", "-c", "%T", "/proc/self/fd/3"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore", fd],
        }).trim();
        return out === "tmpfs";
      } catch {
        return false;
      }
    }

    function shredAndUnlinkEntry(entryPath, rootDev) {
      let fd;
      try {
        fd = fs.openSync(entryPath, O_RDWR | O_NOFOLLOW | O_NONBLOCK);
      } catch (e) {
        const code = e && e.code;
        if (code === "ENOENT") return;
        if (code === "ELOOP") {
          try {
            const lst = fs.lstatSync(entryPath, { bigint: true });
            if (lst.isSymbolicLink()) fs.unlinkSync(entryPath);
          } catch {}
          return;
        }
        if (code === "EISDIR") {
          let subFd;
          let subSt;
          try {
            subFd = fs.openSync(entryPath, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
            subSt = fs.fstatSync(subFd, { bigint: true });
          } catch {
            if (subFd !== undefined) {
              try { fs.closeSync(subFd); } catch {}
            }
            return;
          }
          try {
            if (subSt.dev !== rootDev) return;
            walkDirFd(subFd, rootDev);
          } finally {
            try { fs.closeSync(subFd); } catch {}
          }
          try {
            const lst = fs.lstatSync(entryPath, { bigint: true });
            if (!lst.isSymbolicLink() && lst.isDirectory() && lst.dev === subSt.dev && lst.ino === subSt.ino) {
              fs.rmdirSync(entryPath);
            }
          } catch {}
          return;
        }
        if (code === "ENXIO" || code === "EOPNOTSUPP" || code === "EACCES" || code === "EPERM") {
          try {
            const lst = fs.lstatSync(entryPath, { bigint: true });
            if (!lst.isSymbolicLink() && !lst.isDirectory() && lst.dev === rootDev) {
              fs.unlinkSync(entryPath);
            }
          } catch {}
          return;
        }
        return;
      }

      let st;
      try {
        st = fs.fstatSync(fd, { bigint: true });
        if (st.dev === rootDev && st.isFile() && st.nlink === 1n) {
          overwriteFd(fd, st.size);
        }
      } catch {
        return;
      } finally {
        try { fs.closeSync(fd); } catch {}
      }

      if (st.dev === rootDev && sameEntry(entryPath, st)) {
        try { fs.unlinkSync(entryPath); } catch {}
      }
    }

    function walkDirFd(dirFd, rootDev) {
      const procDir = "/proc/self/fd/" + dirFd;
      let entries;
      try {
        entries = fs.readdirSync(procDir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (name === "." || name === "..") continue;
        shredAndUnlinkEntry(procDir + "/" + name, rootDev);
      }
    }

    // Open root directory without following symlinks on the final component.
    let rootFd;
    try {
      rootFd = fs.openSync(rootPath, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
    } catch (e) {
      const code = e && e.code;
      if (code === "ENOENT") process.exit(0);
      if (code === "ELOOP" || code === "ENOTDIR") {
        let isSym = false;
        try {
          isSym = fs.lstatSync(rootPath, { bigint: true }).isSymbolicLink();
        } catch {}
        if (isSym) {
          console.log("refusing to descend into symlinked dir during cleanup (unlinking link only): " + rootPath);
          try { fs.unlinkSync(rootPath); } catch {}
          process.exit(0);
        }
      }
      console.log("refusing destructive cleanup: directory identity changed for " + rootPath);
      process.exit(0);
    }

    let rootSt;
    try {
      rootSt = fs.fstatSync(rootFd, { bigint: true });
      const mode = Number(rootSt.mode & 0o777n);
      const devIno = rootSt.dev.toString() + ":" + rootSt.ino.toString();
      const ok =
        rootSt.isDirectory() &&
        noParentSymlinks(rootPath) &&
        isTmpfsFd(rootFd) &&
        mode === 0o700 &&
        (expDevIno === "" || devIno === expDevIno) &&
        (expUid === "" || rootSt.uid.toString() === expUid);
      if (!ok) {
        console.log("refusing destructive cleanup: directory identity changed for " + rootPath);
        process.exit(0);
      }
      walkDirFd(rootFd, rootSt.dev);
    } finally {
      try { fs.closeSync(rootFd); } catch {}
    }

    if (noParentSymlinks(rootPath)) {
      try {
        const lst = fs.lstatSync(rootPath, { bigint: true });
        if (!lst.isSymbolicLink() && lst.isDirectory() && lst.dev === rootSt.dev && lst.ino === rootSt.ino) {
          fs.rmdirSync(rootPath);
        } else {
          console.log("refusing recursive delete: directory identity changed for " + rootPath);
        }
      } catch {}
    } else {
      console.log("refusing recursive delete: directory identity changed for " + rootPath);
    }
  ' "$d" "$exp_dev_ino" "$exp_uid" 2>/dev/null || true)
  if [ -n "$msg" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && log "$line"
    done <<< "$msg"
  fi
}

m_read_key_fd() {
  local f=$1 mode=${2:-final}
  node -e '
    const fs = require("node:fs");
    const f = process.argv[1];
    const mode = process.argv[2];
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    let fd;
    try {
      fd = fs.openSync(f, flags);
    } catch (e) {
      if (e && e.code === "ENOENT") process.exit(10);
      if (e && e.code === "ELOOP") process.exit(11);
      if (e && (e.code === "EISDIR" || e.code === "ENXIO")) process.exit(12);
      process.exit(15);
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) process.exit(12);
      if (st.nlink !== 1) process.exit(13);
      if (st.size > 256) process.exit(14);
      if (mode === "final" && st.size < 64) process.exit(14);
      const buf = Buffer.alloc(257);
      let total = 0;
      while (total < buf.length) {
        const n = fs.readSync(fd, buf, total, buf.length - total, null);
        if (n === 0) break;
        total += n;
      }
      if (total > 256) { buf.fill(0); process.exit(14); }
      const s = buf.subarray(0, total).toString("utf8").replace(/\s+/g, "");
      buf.fill(0);
      if (/^[0-9a-fA-F]{64}$/.test(s)) {
        process.stdout.write(s);
        process.exit(0);
      }
      if (mode === "final") process.exit(16);
      if (s.length >= 64) process.exit(16);
      process.exit(17);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  ' "$f" "$mode"
}

m_clean() {
  unset REPLAY_KEY_HEX || true
  if [ -n "${M_ABORT_WATCH_PID:-}" ]; then
    kill "$M_ABORT_WATCH_PID" 2>/dev/null || true
    wait "$M_ABORT_WATCH_PID" 2>/dev/null || true
    M_ABORT_WATCH_PID=
  fi
  if [ -n "${M_SALT_FILE:-}" ]; then m_shred_file "$M_SALT_FILE"; M_SALT_FILE=; fi
  if [ -n "$M_DROP_DIR" ]; then
    m_shred_dir "$M_DROP_DIR" "$M_DROP_DEV_INO" "$M_DROP_UID"
    M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
  fi
  if [ -n "$M_KEY_FILE" ]; then m_shred_file "$M_KEY_FILE"; M_KEY_FILE=; fi
  if [ -n "$M_SEALED_FILE" ]; then m_shred_file "$M_SEALED_FILE"; M_SEALED_FILE=; fi
  if [ -n "$M_PACK_DIR" ]; then
    m_shred_dir "$M_PACK_DIR" "$M_PACK_DEV_INO" "$M_TMP_UID"
    M_PACK_DIR=; M_PACK_DEV_INO=
  fi
  if [ -n "$M_WORK_DIR" ]; then
    m_shred_dir "$M_WORK_DIR" "$M_WORK_DEV_INO" "$M_TMP_UID"
    M_WORK_DIR=; M_WORK_DEV_INO=
  fi
  if [ -n "$M_TMP_ROOT" ]; then
    m_shred_dir "$M_TMP_ROOT" "$M_TMP_DEV_INO" "$M_TMP_UID"
    M_TMP_ROOT=; M_TMP_DEV_INO=; M_TMP_UID=
  fi
  if type es_cleanup_s3_keystore >/dev/null 2>&1; then
    es_cleanup_s3_keystore || true
  fi
}

j_clean() {
  m_clean
  j_clean_parity
  h_clean
}

m_assert_tmpfs_path() {
  local target=$1 probe=$1
  [ -n "$target" ] || die "Run M tmpfs path must not be empty"
  [ ! -L "$target" ] || die "Run M tmpfs path must not be a symlink: $target"
  while [ ! -e "$probe" ] && [ "$probe" != "/" ]; do
    probe=$(dirname -- "$probe")
    [ ! -L "$probe" ] || die "Run M tmpfs parent must not be a symlink: $probe"
  done
  if [ ! -d "$probe" ] || [ ! -w "$probe" ] || [ "$(stat -f -c %T "$probe" 2>/dev/null || true)" != tmpfs ]; then
    die "Run M requires a writable tmpfs at $target (refusing disk fallback for key, pack, or records)"
  fi
}

m_default_ssh_user() {
  if [ -n "${REPLAY_KEY_DROP_USER:-}" ]; then
    printf '%s\n' "$REPLAY_KEY_DROP_USER"
    return 0
  fi
  local u
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] && id "$SUDO_USER" >/dev/null 2>&1; then
    printf '%s\n' "$SUDO_USER"
    return 0
  fi
  for u in ubuntu debian admin; do
    if id "$u" >/dev/null 2>&1; then
      printf '%s\n' "$u"
      return 0
    fi
  done
  id -un 2>/dev/null || printf 'root\n'
}

m_emit_key_waiting() {
  local line="REPLAY_KEY_WAITING path=$1"
  printf '%s\n' "$line" >&2
  if command -v logger >/dev/null 2>&1; then
    logger -t run-j "$line" 2>/dev/null || true
  fi
  local con=${REPLAY_KEY_CONSOLE:-/dev/console}
  if [ -c "$con" ] && [ -w "$con" ]; then
    printf '%s\n' "$line" > "$con" 2>/dev/null || true
  fi
}

m_wait_for_key() {
  local base=${M_TMPFS_DIR:-/dev/shm}
  local drop_dir=${REPLAY_KEY_DROP_DIR:-}
  local wait_s=${REPLAY_KEY_WAIT_S:-5400}
  local poll_s=${REPLAY_KEY_POLL_S:-1}
  local drop_user drop_group expected_uid now deadline run_cap effective_wait_s drop_file raw_file cand rc warned_bad=0

  [[ "$wait_s" =~ ^[1-9][0-9]{0,6}$ ]] || die "REPLAY_KEY_WAIT_S must be a positive integer"
  [[ "$poll_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v p="$poll_s" 'BEGIN{exit !(p > 0)}' \
    || die "REPLAY_KEY_POLL_S must be a positive number"
  m_assert_tmpfs_path "$base"

  if [ -z "$drop_dir" ]; then
    drop_dir=$(mktemp -d "$base/replay-drop.XXXXXX")
    chmod 700 -- "$drop_dir"
  else
    while [ "${drop_dir%/}" != "$drop_dir" ] && [ "$drop_dir" != "/" ]; do drop_dir=${drop_dir%/}; done
    [ "$drop_dir" != "/" ] || die "REPLAY_KEY_DROP_DIR must not be /"
    m_assert_tmpfs_path "$drop_dir"
    if [ -L "$drop_dir" ]; then
      die "REPLAY_KEY_DROP_DIR must not be a symlink: $drop_dir"
    fi
    if [ -e "$drop_dir" ] && [ ! -d "$drop_dir" ]; then
      die "REPLAY_KEY_DROP_DIR exists and is not a directory: $drop_dir"
    fi
    mkdir -p -m 700 -- "$drop_dir"
    chmod 700 -- "$drop_dir"
  fi

  drop_user=$(m_default_ssh_user)
  if [ "$(id -u)" = 0 ]; then
    id "$drop_user" >/dev/null 2>&1 || die "REPLAY_KEY_DROP_USER does not exist: $drop_user"
    drop_group=$(id -gn "$drop_user" 2>/dev/null || printf '%s' "$drop_user")
    chown "$drop_user:$drop_group" -- "$drop_dir" || die "Failed to chown $drop_dir to $drop_user:$drop_group"
    chmod 700 -- "$drop_dir"
    expected_uid=$(id -u "$drop_user")
  else
    expected_uid=$(id -u)
  fi

  M_DROP_DIR=$drop_dir
  M_DROP_DEV_INO=$(stat -c '%d:%i' -- "$drop_dir" 2>/dev/null || true)
  M_DROP_UID=$expected_uid
  if [ -z "$M_DROP_DEV_INO" ] || ! m_drop_dir_ok "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"; then
    M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
    die "REPLAY_KEY_INVALID: drop dir failed initial tmpfs/mode/owner verification: $drop_dir"
  fi

  now=$(date -u +%s)
  deadline=$(( now + wait_s ))
  if [[ "${RUN_DEADLINE_EPOCH:-}" =~ ^[0-9]+$ ]] && [ "$RUN_DEADLINE_EPOCH" -gt 0 ]; then
    run_cap=$(( RUN_DEADLINE_EPOCH - ${J_PACK_RESERVE_S:-900} ))
    if [ "$run_cap" -lt "$deadline" ]; then
      deadline=$run_cap
    fi
  fi
  effective_wait_s=$(( deadline - now ))
  [ "$effective_wait_s" -gt 0 ] || effective_wait_s=0

  log "key drop dir ready: $drop_dir (mode 0700, owner $drop_user, wait up to ${effective_wait_s}s for replay.key)"
  m_emit_key_waiting "$drop_dir"

  drop_file=$drop_dir/replay.key
  raw_file=$M_TMP_ROOT/replay.key.raw
  while :; do
    if ! m_drop_dir_ok "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"; then
      m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
      M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
      die "REPLAY_KEY_INVALID: drop dir integrity check failed for $drop_dir"
    fi

    rc=0
    cand=$(m_read_key_fd "$drop_file" poll) || rc=$?
    case "$rc" in
      0)
        if ! m_drop_dir_ok "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"; then
          unset cand
          m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
          M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
          die "REPLAY_KEY_INVALID: drop dir changed before key intake for $drop_dir"
        fi
        unset cand
        if mv -f -- "$drop_file" "$raw_file" 2>/dev/null; then
          rc=0
          cand=$(m_read_key_fd "$raw_file" final) || rc=$?
          if [ "$rc" = 0 ] && [[ "$cand" =~ ^[0-9a-fA-F]{64}$ ]]; then
            m_shred_file "$raw_file"
            ( umask 077; printf '%s\n' "$cand" > "$M_KEY_FILE" )
            chmod 600 "$M_KEY_FILE"
            unset cand
            m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
            M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
            log "replay.key accepted from tmpfs drop dir and drop dir shredded"
            return 0
          fi
          unset cand
          case "$rc" in
            11)
              rm -f -- "$raw_file"
              m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
              M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
              die "REPLAY_KEY_INVALID: symlink refused at $drop_file"
              ;;
            12)
              rm -f -- "$raw_file"
              m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
              M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
              die "REPLAY_KEY_INVALID: non-regular replay.key refused"
              ;;
            13)
              rm -f -- "$raw_file"
              m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
              M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
              die "REPLAY_KEY_INVALID: hardlinked replay.key refused"
              ;;
            14)
              rm -f -- "$raw_file"
              m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
              M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
              die "REPLAY_KEY_INVALID: replay.key wrong size"
              ;;
            *)
              rm -f -- "$raw_file"
              ;;
          esac
        fi
        ;;
      11)
        m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
        M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
        die "REPLAY_KEY_INVALID: symlink refused at $drop_file"
        ;;
      12)
        m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
        M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
        die "REPLAY_KEY_INVALID: non-regular replay.key refused at $drop_file"
        ;;
      13)
        m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
        M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
        die "REPLAY_KEY_INVALID: hardlinked replay.key refused at $drop_file"
        ;;
      14)
        m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
        M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
        die "REPLAY_KEY_INVALID: replay.key wrong size at $drop_file"
        ;;
      16)
        if [ "$warned_bad" = 0 ]; then
          log "REPLAY_KEY_INVALID_FORMAT: waiting for valid 64-hex replay.key in $drop_dir"
          warned_bad=1
        fi
        ;;
      10|17)
        ;;
      *)
        ;;
    esac
    unset cand
    if [ "$(date -u +%s)" -ge "$deadline" ]; then
      m_shred_dir "$drop_dir" "$M_DROP_DEV_INO" "$M_DROP_UID"
      M_DROP_DIR=; M_DROP_DEV_INO=; M_DROP_UID=
      die "REPLAY_KEY_TIMEOUT: replay.key did not appear in $drop_dir within ${effective_wait_s}s"
    fi
    sleep "$poll_s"
  done
}

m_init_tmpfs() {
  local base=${M_TMPFS_DIR:-/dev/shm}
  m_assert_tmpfs_path "$base"
  M_TMP_ROOT=$(mktemp -d "$base/m-replay.XXXXXX")
  chmod 700 "$M_TMP_ROOT"
  M_TMP_DEV_INO=$(stat -c '%d:%i' -- "$M_TMP_ROOT")
  M_TMP_UID=$(stat -c '%u' -- "$M_TMP_ROOT")
  M_KEY_FILE=$M_TMP_ROOT/replay.key
  M_SEALED_FILE=$M_TMP_ROOT/pack.sealed
  M_PACK_DIR=$M_TMP_ROOT/pack
  M_WORK_DIR=$M_TMP_ROOT/work
  mkdir -m 700 -p "$M_PACK_DIR" "$M_WORK_DIR"
  M_PACK_DEV_INO=$(stat -c '%d:%i' -- "$M_PACK_DIR")
  M_WORK_DEV_INO=$(stat -c '%d:%i' -- "$M_WORK_DIR")
}

m_fetch_and_open() {
  if [ -n "${REPLAY_KEY_HEX:-}" ]; then
    local key_hex=${REPLAY_KEY_HEX}
    [[ "$key_hex" =~ ^[0-9a-fA-F]{64}$ ]] || die "REPLAY_KEY_HEX missing or not 64 hex chars"
    ( umask 077; printf '%s\n' "$key_hex" > "$M_KEY_FILE" )
    chmod 600 "$M_KEY_FILE"
    unset REPLAY_KEY_HEX key_hex
  else
    m_wait_for_key
  fi

  if [ -n "$REPLAY_PACK_LOCAL" ]; then
    [ -s "$REPLAY_PACK_LOCAL" ] || die "REPLAY_PACK_LOCAL missing"
    ( umask 077; cp -- "$REPLAY_PACK_LOCAL" "$M_SEALED_FILE" )
    chmod 600 "$M_SEALED_FILE"
  else
    [ "$S3_ON" = 1 ] || die "S3 required to fetch sealed replay pack"
    ( umask 077
      timeout 1800 s5cmd --endpoint-url "$S3_ENDPOINT" cp \
        "s3://$S3_BUCKET/$S3_PREFIX/$REPLAY_PACK_KEY" "$M_SEALED_FILE" >/dev/null
    ) || die "Failed to fetch sealed replay pack from S3 prefix $S3_PREFIX"
    chmod 600 "$M_SEALED_FILE"
  fi

  if [ -n "$REPLAY_PACK_SHA256" ]; then
    [[ "$REPLAY_PACK_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "REPLAY_PACK_SHA256 invalid"
    [ "$(sha256sum "$M_SEALED_FILE" | cut -d' ' -f1)" = "$REPLAY_PACK_SHA256" ] \
      || die "Sealed replay pack sha256 mismatch"
  fi

  node "$J_DIR/replay-seal.mjs" open --in "$M_SEALED_FILE" --key "$M_KEY_FILE" --out "$M_PACK_DIR" \
    || die "Failed to open sealed replay pack"

  # Derive keyed parity salt = HMAC-SHA256(packKey, "parity-salt") on tmpfs (mode 0600)
  # before shredding the pack key; shredded in m_clean() before upload.
  M_SALT_FILE=$M_TMP_ROOT/parity.salt
  node -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const keyHex = fs.readFileSync(process.argv[1], "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) process.exit(2);
    const salt = crypto.createHmac("sha256", Buffer.from(keyHex, "hex")).update("parity-salt").digest("hex");
    fs.writeFileSync(process.argv[2], salt + "\n", { mode: 0o600 });
  ' "$M_KEY_FILE" "$M_SALT_FILE" || die "Failed to derive parity salt"
  chmod 600 "$M_SALT_FILE"

  # Destroy key file and sealed copy immediately after opening.
  m_shred_file "$M_KEY_FILE"; M_KEY_FILE=
  m_shred_file "$M_SEALED_FILE"; M_SEALED_FILE=
}

m_replay_engine() {
  local label=$1 kind=$2 image_override=${3:-}
  local name url vol port cpuset cg_dir= cg_json restarts=null status=ok
  local saved_surch_image=$SURCH_IMAGE saved_surch_volume=$SURCH_VOLUME
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - J_PACK_RESERVE_S) * 1000 ))
  local deadline ready_deadline

  phase "replay-$label"
  if [ "$DRY" = "1" ]; then
    drop_caches "replay-$label"
    log "DRY replay-$label: fresh ingest + container --cpus=$J_P1_CPUS --memory=$J_P1_MEM (ES heap $J_P1_ES_HEAP), workloads=$REPLAY_WORKLOADS, image=${image_override:-default}"
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "replay-$label: an engine is still running"

  if [ "$kind" = es ]; then
    name=$ES_NAME; url=$ES_URL; vol=$ES_VOLUME; port=$ES_PORT; cpuset=$CPUSET_ES
  else
    name=$SURCH_NAME; url=$SURCH_URL; port=$SURCH_PORT; cpuset=$CPUSET_SURCH
    if [ "$label" = surch-baseline ]; then
      vol=${SURCH_VOLUME}-baseline
      SURCH_VOLUME=$vol
    elif [[ "$label" =~ ^surch-(w1|w8|w30)$ ]]; then
      vol=${SURCH_VOLUME}-${BASH_REMATCH[1]}
      SURCH_VOLUME=$vol
    else
      vol=$SURCH_VOLUME
    fi
    if [ -n "$image_override" ]; then SURCH_IMAGE=$image_override; fi
  fi

  # Fresh ingest for this engine.
  if [ "$kind" = es ]; then
    start_es
    ingest_engine es "$ES_URL"
    record_count es "replay-$label-ingest" "$ES_URL" "$INDEX"
    stop_engine "$ES_NAME"
  else
    start_surch "$name" "$vol" "$port" "$cpuset"
    c_index_state "replay-$label-ingest" "$name" fresh
    ingest_engine surch "$SURCH_URL"
    [ -f "$OUT/bulk-surch.json" ] && mv -f -- "$OUT/bulk-surch.json" "$OUT/bulk-$label.json"
    record_count surch "replay-$label-ingest" "$SURCH_URL" "$INDEX"
    stop_engine "$name"
  fi

  DROP_APPLIED=false
  drop_caches "replay-$label"
  [ "$DROP_APPLIED" = true ] || die "replay-$label: drop_caches not applied"

  deadline=$run_deadline
  if [ "$kind" = surch ]; then
    local -a inherited_env=("${SURCH_MANIFEST_ENV[@]}") SURCH_MANIFEST_ENV=()
    local kv
    for kv in "${inherited_env[@]}"; do
      case "${kv%%=*}" in SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;; esac
      SURCH_MANIFEST_ENV+=("$kv")
    done
    SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
  fi

  local -a opts=("--cpus=$J_P1_CPUS" --log-driver=none --pull=never)
  transition_begin start "$name" "replay-$label"
  status=start_failed
  if { [ "$kind" = es ] && es_docker_run "$J_P1_MEM" "$J_P1_ES_HEAP" "${opts[@]}"; } >/dev/null \
      || { [ "$kind" = surch ] && surch_docker_run "$name" "$vol" "$port" "$cpuset" "$J_P1_MEM" "${opts[@]}"; } >/dev/null; then
    ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
    if [ "$ready_deadline" -gt "$deadline" ]; then ready_deadline=$deadline; fi
    status=not_ready
    if g_wait_ready "$name" "$url" "$ready_deadline"; then status=ready; fi
  fi
  transition_end start "$name"

  if [ "$status" = ready ]; then
    if [ "$kind" = surch ]; then
      c_index_state "replay-$label" "$name" reopened
      c_reopen_check "replay-$label" "$name"
      surch_conditions_record "$name"
    fi
    record_count "$kind" "replay-$label" "$url" "$INDEX"
    cg_dir=$(g_cgroup "$name") || cg_dir=
    local -a rr_args=(--pack "$M_PACK_DIR" --engine "$label" --url "$url"
      --out "$M_WORK_DIR/$label.ndjson" --workloads "$REPLAY_WORKLOADS"
      --timeout-ms "$J_REQUEST_TIMEOUT_MS")
    if [ -n "$cg_dir" ]; then rr_args+=(--cgroup "$cg_dir"); fi
    rr_args+=(--container "$name")
    node "$J_DIR/replay-run.mjs" "${rr_args[@]}" || status=partial
    record_caps "$name" "replay-$label"
  else
    J_MARKER=PARTIAL
  fi

  cg_json=$(j_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  jq -nc --arg lib "$label" --arg status "$status" --argjson cg "$cg_json" --argjson restarts "$restarts" \
    '{schema:"campaign-v1/m-caps", engine:$lib, status:$status, restarts:$restarts} + $cg' \
    > "$OUT/m-caps-$label.json"
  if [ "$status" != ready ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    J_MARKER=PARTIAL
  fi

  stop_all_engines
  SURCH_IMAGE=$saved_surch_image
  SURCH_VOLUME=$saved_surch_volume
}

# m_sync_put <file> <key under S3_PREFIX> [max seconds]
m_sync_put() {
  local src=$1 rel=$2 max=${3:-60}
  if [ -n "${M_SYNC_LOCAL_DIR:-}" ]; then
    mkdir -p -- "$(dirname -- "$M_SYNC_LOCAL_DIR/$rel")"
    cp -f -- "$src" "$M_SYNC_LOCAL_DIR/$rel.part"
    mv -f -- "$M_SYNC_LOCAL_DIR/$rel.part" "$M_SYNC_LOCAL_DIR/$rel"
    return 0
  fi
  [ "$S3_ON" = 1 ] || return 0
  timeout "$max" s5cmd --endpoint-url "$S3_ENDPOINT" cp "$src" "s3://$S3_BUCKET/$S3_PREFIX/$rel" >/dev/null
}

m_sync_get() {
  local rel=$1 dest=$2
  if [ -n "${M_SYNC_LOCAL_DIR:-}" ]; then
    [ -s "$M_SYNC_LOCAL_DIR/$rel" ] || return 1
    cp -f -- "$M_SYNC_LOCAL_DIR/$rel" "$dest"
    return 0
  fi
  [ "$S3_ON" = 1 ] || return 1
  timeout 30 s5cmd --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/$S3_PREFIX/$rel" "$dest" >/dev/null 2>&1
}

m_sync_check_abort() {
  local dest=${M_TMP_ROOT:-$RUN}/.abort.json
  if m_sync_get "sync/ABORT.json" "$dest"; then
    local reason
    reason=$(jq -r '.reason // "conductor abort"' "$dest" 2>/dev/null || echo "conductor abort")
    rm -f -- "$dest"
    REASON="abort: $reason"
    J_MARKER=PARTIAL
    log "ABORT.json received: $reason"
    return 0
  fi
  return 1
}

m_sync_post_ready() {
  local slot=$1 restore_s=$2 count=$3
  local f=$RUN/READY.json
  jq -nc --arg slot "$slot" --arg at "$(date -u +%FT%TZ)" \
    --arg host "$(hostname -s 2>/dev/null || echo vm)" \
    --argjson restore_s "${restore_s:-0}" \
    --argjson count "${count:-0}" \
    '{marker:"READY", slot:$slot, at:$at, host:$host, restore_s:$restore_s, count:$count}' > "$f"
  m_sync_put "$f" "results/$slot/READY.json" || die "Failed to post READY.json for $slot"
  log "READY.json posted for slot $slot (restore=${restore_s}s, count=$count)"
}

m_sync_wait_go() {
  local slot=$1
  local first_ready_ts now deadline go_file=${M_TMP_ROOT:-$RUN}/.go.json start_epoch wait_s slot_allowed
  first_ready_ts=$(date -u +%s)
  deadline=$(( first_ready_ts + M_SYNC_WAIT_MAX_S ))
  log "waiting for sync/GO.json (max ${M_SYNC_WAIT_MAX_S}s, poll ${M_SYNC_POLL_S}s)"
  while :; do
    if m_sync_check_abort; then
      return 2
    fi
    if m_sync_get "sync/GO.json" "$go_file"; then
      start_epoch=$(jq -er '.startEpoch | select(type == "number" and . > 0) | floor' "$go_file" 2>/dev/null || echo 0)
      if [ "$start_epoch" -gt 0 ]; then
        slot_allowed=$(jq -r --arg s "$slot" 'if (.slots | type == "array") and (.slots | index($s) != null) then "yes" else "no" end' "$go_file" 2>/dev/null || echo "no")
        rm -f -- "$go_file"
        if [ "$slot_allowed" != "yes" ]; then
          REASON="slot $slot excluded from GO.json"
          J_MARKER=PARTIAL
          log "REFUSED: $REASON"
          return 2
        fi
        log "GO.json received: startEpoch=$start_epoch slot=$slot"
        while :; do
          now=$(date -u +%s)
          [ "$now" -ge "$start_epoch" ] && return 0
          if m_sync_check_abort; then return 2; fi
          wait_s=$(( start_epoch - now ))
          [ "$wait_s" -gt "$M_SYNC_POLL_S" ] && wait_s=$M_SYNC_POLL_S
          sleep "$wait_s"
        done
      fi
      rm -f -- "$go_file"
    fi
    now=$(date -u +%s)
    if [ "$now" -ge "$deadline" ]; then
      REASON="sync barrier timeout waiting for GO.json (${M_SYNC_WAIT_MAX_S}s)"
      J_MARKER=PARTIAL
      log "FAIL: $REASON"
      return 1
    fi
    sleep "$M_SYNC_POLL_S"
  done
}

m_start_abort_watcher() {
  local target_pid=$1
  [ -n "${M_SYNC_LOCAL_DIR:-}" ] || [ "$S3_ON" = 1 ] || return 0
  (
    while kill -0 "$target_pid" 2>/dev/null; do
      sleep "$M_ABORT_POLL_S"
      kill -0 "$target_pid" 2>/dev/null || exit 0
      if m_sync_check_abort >/dev/null 2>&1; then
        printf '%s\n' "${REASON:-abort: conductor abort}" > "$RUN/.m-aborted"
        kill -TERM "$target_pid" 2>/dev/null || true
        exit 0
      fi
    done
  ) &
  M_ABORT_WATCH_PID=$!
}

m_stop_abort_watcher() {
  if [ -n "${M_ABORT_WATCH_PID:-}" ]; then
    kill "$M_ABORT_WATCH_PID" 2>/dev/null || true
    wait "$M_ABORT_WATCH_PID" 2>/dev/null || true
    M_ABORT_WATCH_PID=
  fi
}

# Run replay-run.mjs under the ABORT.json watcher.
# Returns: 0 success, 1 replay failure, 2 aborted via sync/ABORT.json.
m_run_replay_with_abort() {
  local rr_pid rc=0 aborted_reason
  rm -f -- "$RUN/.m-aborted"
  node "$J_DIR/replay-run.mjs" "$@" &
  rr_pid=$!
  m_start_abort_watcher "$rr_pid"
  wait "$rr_pid" || rc=$?
  m_stop_abort_watcher
  if [ -f "$RUN/.m-aborted" ]; then
    aborted_reason=$(cat "$RUN/.m-aborted" 2>/dev/null || true)
    rm -f -- "$RUN/.m-aborted"
    REASON=${aborted_reason:-abort: conductor abort}
    J_MARKER=PARTIAL
    return 2
  fi
  [ "$rc" -eq 0 ] && return 0
  J_MARKER=PARTIAL
  return 1
}

m_workload_plan_seconds() {
  local wl_csv=$1 total=0 w
  IFS=',' read -ra _wls <<< "$wl_csv"
  for w in "${_wls[@]}"; do
    case "$w" in
      warmup) total=$(( total + ${M_WARMUP_S:-60} )) ;;
      S1) total=$(( total + ${M_S1_S:-300} )) ;;
      S2) total=$(( total + ${M_S2_S:-600} )) ;;
      R1b) total=$(( total + ${M_R1B_S:-630} )) ;;
      G5_abba) total=$(( total + ${M_ABBA_S:-300} )) ;;
      "") ;;
    esac
  done
  printf '%s\n' "$total"
}

m_check_serving_budget() {
  local slot=$1 wl_csv=$2 restore_s=${3:-0}
  local now usable_left_s workload_s required_s
  workload_s=$(m_workload_plan_seconds "$wl_csv")
  required_s=$(( workload_s + restore_s ))
  if [[ "${RUN_DEADLINE_EPOCH:-}" =~ ^[0-9]+$ ]] && [ "$RUN_DEADLINE_EPOCH" -gt 0 ]; then
    now=$(date -u +%s)
    usable_left_s=$(( RUN_DEADLINE_EPOCH - now - ${J_PACK_RESERVE_S:-300} ))
    log "budget preflight [$slot]: usable_left=${usable_left_s}s (deadline=$RUN_DEADLINE_EPOCH pack_reserve=${J_PACK_RESERVE_S:-300}s) required=${required_s}s (restore=${restore_s}s workloads=${wl_csv}:${workload_s}s)"
    if [ "$usable_left_s" -lt "$required_s" ]; then
      REASON="insufficient serving budget for $slot: usable=${usable_left_s}s < required=${required_s}s (pack_reserve=${J_PACK_RESERVE_S:-300}s)"
      J_MARKER=PARTIAL
      die "$REASON"
    fi
  else
    log "budget preflight [$slot]: RUN_DEADLINE_EPOCH unset; plan required=${required_s}s (restore=${restore_s}s workloads=${wl_csv}:${workload_s}s pack_reserve=${J_PACK_RESERVE_S:-300}s)"
  fi
}

m_read_cgroup_cpu_usec() {
  local name=$1 dir
  dir=$(g_cgroup "$name") || dir=
  if [ -n "$dir" ] && [ -r "$dir/cpu.stat" ]; then
    awk '$1 == "usage_usec" {print $2}' "$dir/cpu.stat" 2>/dev/null || echo null
  else
    echo null
  fi
}

m_read_cgroup_anon_bytes() {
  local name=$1 dir val
  dir=$(g_cgroup "$name") || dir=
  if [ -n "$dir" ] && [ -r "$dir/memory.stat" ]; then
    val=$(awk '$1 == "anon" {print $2}' "$dir/memory.stat" 2>/dev/null || echo null)
    [[ "$val" =~ ^[0-9]+$ ]] && printf '%s\n' "$val" || printf 'null\n'
  else
    echo null
  fi
}

m_index_disk_stats() {
  local name=$1 kind=$2 vol=${3:-} path raw="" bytes=null files=null unique=null
  if [ "$kind" = es ]; then path=/usr/share/elasticsearch/data; else path=/data; fi
  raw=$(docker exec "$name" sh -c 'b=$(du -sb "$1" 2>/dev/null | awk "{print \$1}"); f=$(find "$1" -type f 2>/dev/null | wc -l | tr -d " "); u=$(find "$1" -type f -exec stat -c "%i" {} + 2>/dev/null | sort -u | wc -l | tr -d " "); printf "%s %s %s\n" "${b:-}" "${f:-}" "${u:-}"' _ "$path" 2>/dev/null || echo "")
  if [ -n "$raw" ]; then
    read -r bytes files unique <<< "$raw"
  fi
  if { ! [[ "$bytes" =~ ^[0-9]+$ ]] || ! [[ "$files" =~ ^[0-9]+$ ]]; } && [ -n "$vol" ] && docker image inspect "${CHOWN_IMAGE:-alpine:3}" >/dev/null 2>&1; then
    raw=$(docker run --rm --pull=never -v "$vol:/data:ro" "${CHOWN_IMAGE:-alpine:3}" \
      sh -c 'b=$(du -sb /data 2>/dev/null | awk "{print \$1}"); f=$(find /data -type f 2>/dev/null | wc -l | tr -d " "); st=$(find /data -type f -exec stat -c "%i %s" {} + 2>/dev/null | awk "!seen[\$1]++ {s+=\$2; u++} END{print s+0, u+0}"); read -r sb su <<< "$st"; case "$b" in ""|*[!0-9]*) b="$sb" ;; esac; printf "%s %s %s\n" "$b" "$f" "$su"' 2>/dev/null || echo "")
    if [ -n "$raw" ]; then
      read -r bytes files unique <<< "$raw"
    fi
  fi
  [[ "$bytes" =~ ^[0-9]+$ ]] || bytes=null
  [[ "$files" =~ ^[0-9]+$ ]] || files=null
  [[ "$unique" =~ ^[0-9]+$ ]] || unique=null
  jq -nc --argjson bytes "$bytes" --argjson files "$files" --argjson unique "$unique" \
    '{disk_bytes:$bytes, disk_file_count:$files, disk_unique_inodes:$unique}'
}

m_index_disk_bytes() {
  local stats
  stats=$(m_index_disk_stats "$@")
  jq -r '.disk_bytes // "null"' <<< "$stats" 2>/dev/null || printf 'null\n'
}

m_engine_snap_subdir() {
  local label=$1 commit="" manifest_file="${IN:-}/manifest.json"
  if [ -n "${M_SNAP_SUBDIR:-}" ] && [ "${M_ENGINE:-all}" != "all" ]; then
    printf '%s\n' "$M_SNAP_SUBDIR"
    return 0
  fi
  if [ -n "${M_SNAP_SUBDIR:-}" ] && [ "${M_ENGINE:-all}" = "all" ]; then
    log "WARNING: ignoring M_SNAP_SUBDIR=$M_SNAP_SUBDIR when M_ENGINE=all; deriving per-engine subdir from commit"
  fi
  case "$label" in
    es) printf 'm-es\n' ;;
    surch-candidate)
      if [ -n "${SURCH_IMAGE_COMMIT:-}" ]; then
        commit=$SURCH_IMAGE_COMMIT
      elif [ -s "$manifest_file" ]; then
        commit=$(jq -r '.runM.candidateCommit // .surch.imageCommit // .surch.commit // empty' "$manifest_file" 2>/dev/null || true)
      fi
      if [ -z "$commit" ] && [[ "${SURCH_IMAGE:-}" =~ :sha-([0-9a-f]{7,40})$ ]]; then
        commit=${BASH_REMATCH[1]}
      fi
      [[ "$commit" =~ ^[0-9a-f]{7,40}$ ]] \
        || die "Cannot derive snapshot subdir for surch-candidate: set SURCH_IMAGE_COMMIT, manifest runM.candidateCommit, SURCH_IMAGE (:sha-<hex>), or M_SNAP_SUBDIR"
      printf 'm-surch-%s\n' "${commit:0:7}"
      ;;
    surch-w1|surch-w8|surch-w30)
      local w_suffix=${label#surch-}
      if [ -n "${SURCH_IMAGE_COMMIT:-}" ]; then
        commit=$SURCH_IMAGE_COMMIT
      elif [ -s "$manifest_file" ]; then
        commit=$(jq -r '.runM.candidateCommit // .surch.imageCommit // .surch.commit // empty' "$manifest_file" 2>/dev/null || true)
      fi
      if [ -z "$commit" ] && [[ "${SURCH_IMAGE:-}" =~ :sha-([0-9a-f]{7,40})$ ]]; then
        commit=${BASH_REMATCH[1]}
      fi
      [[ "$commit" =~ ^[0-9a-f]{7,40}$ ]] \
        || die "Cannot derive snapshot subdir for $label: set SURCH_IMAGE_COMMIT, manifest runM.candidateCommit, SURCH_IMAGE (:sha-<hex>), or M_SNAP_SUBDIR"
      printf 'm-surch-%s-%s\n' "${commit:0:7}" "$w_suffix"
      ;;
    surch-baseline)
      if [ -n "${SURCH_BASELINE_COMMIT:-}" ]; then
        commit=$SURCH_BASELINE_COMMIT
      elif [ -s "$manifest_file" ]; then
        commit=$(jq -r '.runM.baselineCommit // empty' "$manifest_file" 2>/dev/null || true)
      fi
      if [ -z "$commit" ] && [[ "${SURCH_BASELINE_IMAGE:-}" =~ :sha-([0-9a-f]{7,40})$ ]]; then
        commit=${BASH_REMATCH[1]}
      fi
      [[ "$commit" =~ ^[0-9a-f]{7,40}$ ]] \
        || die "Cannot derive snapshot subdir for surch-baseline: set SURCH_BASELINE_COMMIT, manifest runM.baselineCommit, SURCH_BASELINE_IMAGE (:sha-<hex>), or M_SNAP_SUBDIR"
      printf 'm-surch-%s\n' "${commit:0:7}"
      ;;
    *) die "Unknown Run M engine label: $label" ;;
  esac
}

m_normalize_s3_prefix() {
  local p=${1:-}
  p=${p#/}
  p=${p%/}
  [[ "$p" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] \
    || die "Invalid S3_PREFIX '$1': must be non-empty relative prefix using [A-Za-z0-9._-/] with no empty segments"
  case "/$p/" in
    */../*|*/./*) die "Invalid S3_PREFIX '$1': path traversal segments are not allowed" ;;
  esac
  printf '%s\n' "$p"
}

m_validate_snap_path() {
  local p=${1:-} label=${2:-snapshot}
  p=${p#/}
  p=${p%/}
  [[ "$p" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] \
    || die "Invalid $label snapshot base_path '$1': must be non-empty relative path using [A-Za-z0-9._-/]"
  case "/$p/" in
    */../*|*/./*) die "Invalid $label snapshot base_path '$1': path traversal segments are not allowed" ;;
  esac
  printf '%s\n' "$p"
}

m_engine_snap_base_path() {
  local label=$1 mode=${2:-build}
  local prefix snap_subdir default_path override="" override_var=""
  prefix=$(m_normalize_s3_prefix "${S3_PREFIX:-}")
  snap_subdir=$(m_engine_snap_subdir "$label")
  default_path="${prefix}/snap/${snap_subdir}"

  case "$label" in
    es) override_var=M_SNAP_BASE_PATH_OVERRIDE_ES ;;
    surch-candidate) override_var=M_SNAP_BASE_PATH_OVERRIDE_CAND ;;
    surch-baseline) override_var=M_SNAP_BASE_PATH_OVERRIDE_BASE ;;
    surch-w1) override_var=M_SNAP_BASE_PATH_OVERRIDE_W1 ;;
    surch-w8) override_var=M_SNAP_BASE_PATH_OVERRIDE_W8 ;;
    surch-w30) override_var=M_SNAP_BASE_PATH_OVERRIDE_W30 ;;
    *) die "Unknown Run M engine label: $label" ;;
  esac

  if [ -n "${!override_var:-}" ]; then
    override=${!override_var}
  elif [ -n "${M_SNAP_BASE_PATH_OVERRIDE:-}" ]; then
    if [ "$mode" = serve ] && [ "${M_ENGINE:-all}" = "all" ]; then
      die "M_SNAP_BASE_PATH_OVERRIDE cannot be used when M_ENGINE=all; set M_SNAP_BASE_PATH_OVERRIDE_ES, _CAND, or _BASE instead"
    fi
    override=$M_SNAP_BASE_PATH_OVERRIDE
  fi

  if [ -n "$override" ]; then
    override=$(m_validate_snap_path "$override" "$label")
    if [ "$mode" = build ]; then
      case "$override" in
        "${prefix}/snap/"?*) ;;
        *) die "Refusing builder snapshot base_path override '$override' for $label: builders must write under '${prefix}/snap/'" ;;
      esac
      if [ "$override" != "$default_path" ]; then
        die "Refusing builder snapshot base_path override '$override' for $label: must match commit-derived default '$default_path'"
      fi
    elif [ "$override" != "$default_path" ]; then
      log "WARNING: serving $label using explicit legacy snapshot base_path override '$override' (namespaced default: '$default_path')"
    fi
    printf '%s\n' "$override"
    return 0
  fi

  printf '%s\n' "$default_path"
}

m_snap_resolve_s5cmd() {
  local s5cmd_bin=${S5CMD_BIN:-$(command -v s5cmd || true)}
  if [ -z "$s5cmd_bin" ] && [ -x "${IN:-}/toolchain/bin/s5cmd" ]; then
    s5cmd_bin="$IN/toolchain/bin/s5cmd"
  fi
  [ -n "$s5cmd_bin" ] || die "s5cmd not found; required for snapshot repo ownership guard"
  printf '%s\n' "$s5cmd_bin"
}

m_snap_guard_write() {
  local label=$1 snap_subdir=$2 snap_name=$3 raw_base_path=$4 write_marker=${5:-1}
  local prefix base_path s5cmd_bin ls_out ls_rc=0
  local has_owner=0 first_meta="" obj line max_index="" max_gen=-1 gen
  local tmp_dir owner_tmp idx_tmp marker_tmp owner_prefix existing_snaps=""

  prefix=$(m_normalize_s3_prefix "${S3_PREFIX:-}")
  base_path=$(m_validate_snap_path "$raw_base_path" "$label")
  case "$base_path" in
    "${prefix}/snap/"?*) ;;
    *) die "Refusing to write snapshot for $label into '$base_path': outside S3_PREFIX namespace '${prefix}/snap/'" ;;
  esac

  if [ "${DRY:-0}" = "1" ]; then
    log "DRY m_snap_guard_write: namespace OK for s3://.../$base_path (prefix=$prefix)"
    return 0
  fi
  if [ "${S3_ON:-0}" != "1" ]; then
    log "m_snap_guard_write: S3 disabled; skipping remote ownership check for $base_path"
    return 0
  fi

  s5cmd_bin=$(m_snap_resolve_s5cmd)
  tmp_dir=${RUN:-${TMPDIR:-.}}
  mkdir -p -- "$tmp_dir"

  ls_out=$(timeout 60 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" ls "s3://$S3_BUCKET/$base_path/*" 2>&1) || ls_rc=$?
  if [ "$ls_rc" -ne 0 ]; then
    if printf '%s\n' "$ls_out" | grep -qiE 'no object found|NoSuchKey'; then
      ls_out=""
    else
      die "Refusing to write snapshot into '$base_path': failed to inspect repo s3://$S3_BUCKET/$base_path/ (rc=$ls_rc: $ls_out)"
    fi
  fi

  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case "$line" in
      DIR\ *|*" DIR "*) continue ;;
    esac
    obj=${line##* }
    obj=${obj##*/}
    [ -n "$obj" ] || continue
    case "$obj" in
      .snap-owner.json)
        has_owner=1
        ;;
      index.latest|meta-*.dat|snap-*.dat|incompatible-snapshots)
        [ -n "$first_meta" ] || first_meta=$obj
        ;;
      index-[0-9]*)
        [ -n "$first_meta" ] || first_meta=$obj
        gen=${obj#index-}
        if [[ "$gen" =~ ^[0-9]+$ ]] && [ "$gen" -gt "$max_gen" ]; then
          max_gen=$gen
          max_index=$obj
        fi
        ;;
    esac
  done <<< "$ls_out"

  if [ "$has_owner" = "1" ]; then
    owner_tmp=$(mktemp "$tmp_dir/.snap-owner-check.XXXXXX")
    if ! timeout 30 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/$base_path/.snap-owner.json" "$owner_tmp" >/dev/null 2>&1; then
      rm -f -- "$owner_tmp"
      die "Refusing to write snapshot into '$base_path': failed to read existing .snap-owner.json"
    fi
    owner_prefix=$(jq -r 'if type == "object" and (.prefix | type == "string") and (.prefix | length > 0) then .prefix else empty end' "$owner_tmp" 2>/dev/null || true)
    rm -f -- "$owner_tmp"
    [ -n "$owner_prefix" ] || die "Refusing to write snapshot into '$base_path': existing .snap-owner.json is unreadable or missing prefix"
    if [ "$owner_prefix" != "$prefix" ]; then
      die "Refusing to write snapshot into '$base_path': existing .snap-owner.json belongs to prefix '$owner_prefix' (expected '$prefix')"
    fi
  elif [ -n "$first_meta" ]; then
    if [ -n "$max_index" ]; then
      idx_tmp=$(mktemp "$tmp_dir/.snap-index-check.XXXXXX")
      if timeout 30 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" cp "s3://$S3_BUCKET/$base_path/$max_index" "$idx_tmp" >/dev/null 2>&1; then
        existing_snaps=$(jq -r '[.snapshots[]?.name // empty] | join(",")' "$idx_tmp" 2>/dev/null || true)
      fi
      rm -f -- "$idx_tmp"
    fi
    if [ "${M_ALLOW_UNMARKED_REPO:-0}" != "1" ]; then
      die "Refusing to write snapshot into '$base_path': existing unmarked snapshot repo metadata ($first_meta${existing_snaps:+, snapshots=[$existing_snaps]}) found with no .snap-owner.json for prefix '$prefix'"
    fi
    log "WARNING: M_ALLOW_UNMARKED_REPO=1 — adopting unmarked repo '$base_path' ($first_meta${existing_snaps:+, snapshots=[$existing_snaps]}) for prefix '$prefix'"
  fi

  if [ "$write_marker" = "1" ]; then
    marker_tmp=$(mktemp "$tmp_dir/.snap-owner-write.XXXXXX")
    jq -nc \
      --arg prefix "$prefix" \
      --arg slot "${M_SLOT:-$label}" \
      --arg engine "$label" \
      --arg snap_subdir "$snap_subdir" \
      --arg snap_name "$snap_name" \
      --arg base_path "$base_path" \
      --arg at "$(date -u +%FT%TZ)" \
      '{schema:"campaign-v1/snap-owner", prefix:$prefix, slot:$slot, engine:$engine,
        snap_subdir:$snap_subdir, snap_name:$snap_name, base_path:$base_path, at:$at}' > "$marker_tmp"
    if ! timeout 60 "$s5cmd_bin" --endpoint-url "$S3_ENDPOINT" cp "$marker_tmp" "s3://$S3_BUCKET/$base_path/.snap-owner.json" >/dev/null; then
      rm -f -- "$marker_tmp"
      die "Failed to write snapshot owner marker s3://$S3_BUCKET/$base_path/.snap-owner.json"
    fi
    rm -f -- "$marker_tmp"
    log "snapshot owner marker verified/stamped: s3://$S3_BUCKET/$base_path/.snap-owner.json (prefix=$prefix)"
  fi
}

m_surch_strip_memory_limit_env() {
  # SURCH-NOTES.md P1: Do NOT pass SURCH_MEMORY_LIMIT_BYTES (with --memory=10g
  # surch admission budget = max(cgroup/4, 8 GiB) = 8 GiB naturally).
  local -a inherited=("${SURCH_MANIFEST_ENV[@]}")
  local kv
  SURCH_MANIFEST_ENV=()
  for kv in "${inherited[@]}"; do
    case "${kv%%=*}" in
      SURCH_MEMORY_LIMIT_BYTES|SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;;
    esac
    SURCH_MANIFEST_ENV+=("$kv")
  done
  SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
}

m_surch_ensure_dataprep_rust_log() {
  # Force RUST_LOG=warn,surch_api=info on surch builders in dataprep mode so
  # container logs remain compact and informative without debug doc noise.
  local -a inherited=("${SURCH_MANIFEST_ENV[@]}")
  local kv
  SURCH_MANIFEST_ENV=()
  for kv in "${inherited[@]}"; do
    case "${kv%%=*}" in
      RUST_LOG) continue ;;
    esac
    SURCH_MANIFEST_ENV+=("$kv")
  done
  SURCH_MANIFEST_ENV+=("RUST_LOG=warn,surch_api=info")
}

m_capture_surch_logs() {
  local name=$1 label=$2 out_json=$3
  local sanitizer="$J_DIR/surch-log-sanitize.mjs"
  if [ ! -s "$sanitizer" ]; then
    log "WARNING build-$label: surch-log-sanitize.mjs missing at $sanitizer; writing empty surch-logs summary"
    jq -nc --arg engine "$label" \
      '{schema:"campaign-v1/surch-logs", engine:$engine, rust_log:"warn,surch_api=info", value_free:true, total_lines:0, unique_patterns:0, top_lines:[], last_200_lines:[], error:"sanitizer_missing"}' \
      > "$out_json"
    return 0
  fi
  if docker logs "$name" 2>&1 | node "$sanitizer" --engine="$label" --rust-log="warn,surch_api=info" --top=50 --tail=200 --out="$out_json"; then
    local total uniq
    total=$(jq -r '.total_lines // 0' "$out_json" 2>/dev/null || echo 0)
    uniq=$(jq -r '.unique_patterns // 0' "$out_json" 2>/dev/null || echo 0)
    log "build-$label: captured value-free surch logs ($total lines, $uniq unique patterns) -> $(basename "$out_json")"
  else
    log "WARNING build-$label: failed to capture/sanitize surch logs for $name"
    jq -nc --arg engine "$label" \
      '{schema:"campaign-v1/surch-logs", engine:$engine, rust_log:"warn,surch_api=info", value_free:true, total_lines:0, unique_patterns:0, top_lines:[], last_200_lines:[], error:"capture_failed"}' \
      > "$out_json"
  fi
}

m_dataprep_count_probe() {
  local url=$1 index=$2 elapsed_s=$3 during_ingest=$4 timeout_s=${5:-30}
  local ts resp code body count=null err_type=null t0 t1 dur_ms=0
  ts=$(date -u +%FT%TZ)
  t0=$(now_ms)
  resp=$(timeout "$timeout_s" curl -sS --noproxy '*' -w '\n%{http_code}' "$url/$index/_count" 2>/dev/null || printf '\nerr\n')
  t1=$(now_ms)
  dur_ms=$(( t1 - t0 ))
  [ "$dur_ms" -lt 0 ] && dur_ms=0
  code=$(printf '%s\n' "$resp" | tail -n 1)
  body=$(printf '%s\n' "$resp" | sed '$d')
  if [ -n "$body" ]; then
    count=$(jq -c '.count // null' <<< "$body" 2>/dev/null || echo null)
    err_type=$(jq -c '.error.type // null' <<< "$body" 2>/dev/null || echo null)
    [[ "$count" =~ ^[0-9]+$ ]] || count=null
  fi
  [[ "$code" =~ ^[0-9]{3}$ ]] || code=0
  if [ "$code" -ne 200 ] || [ "$count" = null ]; then
    log "WARNING: dataprep _count probe returned http_code=$code count=$count dur_ms=$dur_ms (elapsed=${elapsed_s}s during_ingest=$during_ingest)" >&2
  fi
  jq -nc --arg ts "$ts" --argjson elapsed_s "$elapsed_s" --argjson http_code "$code" \
    --argjson count "$count" --argjson dur_ms "$dur_ms" --argjson error_type "$err_type" --argjson during_ingest "$during_ingest" \
    '{ts:$ts, elapsed_s:$elapsed_s, http_code:$http_code, count:$count, dur_ms:$dur_ms, error_type:$error_type, during_ingest:$during_ingest}'
}

# Stop a running dataprep backend recipe/container on wall-clock timeout.
# Tries the backend API PUT /recipes/<recipe>/stop first (best effort), then ALWAYS
# stops (and kills if still running) the container because forked write_queue child
# processes in dataprep-backend can outlive job.terminate().
m_dataprep_stop_container() {
  local be_name=$1 port=$2 recipe=$3 stop_timeout_s=${4:-10}
  local api_code="skip" docker_res="not_running" still_running=""
  if docker inspect -f '{{.State.Running}}' "$be_name" 2>/dev/null | grep -qx true; then
    api_code=$(timeout 12 docker exec "$be_name" curl -sS --max-time 10 --noproxy '*' \
      -o /dev/null -w '%{http_code}' \
      -XPUT "http://localhost:$port/matchID/api/v0/recipes/$recipe/stop" 2>/dev/null || echo curl_err)
    if docker stop --time "$stop_timeout_s" "$be_name" >/dev/null 2>&1; then
      docker_res="docker_stop"
    else
      docker_res="docker_stop_err"
    fi
    still_running=$(docker inspect -f '{{.State.Running}}' "$be_name" 2>/dev/null || echo false)
    if [ "$still_running" = true ]; then
      docker kill "$be_name" >/dev/null 2>&1 || true
      still_running=$(docker inspect -f '{{.State.Running}}' "$be_name" 2>/dev/null || echo false)
      if [ "$still_running" = true ]; then
        docker_res="still_running"
      else
        docker_res="docker_kill"
      fi
    fi
  fi
  printf 'api=%s;%s\n' "$api_code" "$docker_res"
}

# Build enriched ingest_counts (full _count series + per-interval docs/s),
# aligned cpu_per_min (with anon bytes & count fields), cores_summary (p50/p95/max),
# and anon_summary (peak anon bytes) from NDJSON files using --slurpfile (no ARG_MAX risk).
# Usage: m_dataprep_build_series_json <count_interval_s> <count_series_ndjson> <cpu_buckets_ndjson>
m_dataprep_build_series_json() {
  local count_interval_s=${1:-60} count_file=$2 cpu_file=$3
  jq -n --argjson target_s "$count_interval_s" \
    --slurpfile raw_counts "$count_file" \
    --slurpfile raw_cpu "$cpu_file" '
    def round2: (. * 100 | round) / 100;
    def round3: (. * 1000 | round) / 1000;
    def pct($sorted; $p):
      if ($sorted | length) == 0 then null
      else
        ((($p / 100) * ($sorted | length) | ceil) - 1) as $i
        | $sorted[if $i < 0 then 0 elif $i >= ($sorted | length) then ($sorted | length) - 1 else $i end]
      end;
    def core_stats($vals):
      ([$vals[] | select(type == "number" and isfinite)] | sort) as $s
      | {
          count: ($s | length),
          p50: (if ($s | length) == 0 then null else (pct($s; 50) | round3) end),
          p95: (if ($s | length) == 0 then null else (pct($s; 95) | round3) end),
          max: (if ($s | length) == 0 then null else ($s[-1] | round3) end)
        };
    def max_num($vals):
      ([$vals[] | select(type == "number" and isfinite)]) as $n
      | if ($n | length) == 0 then null else ($n | max) end;

    # Derive delta_s, delta_docs, docs_per_s for each consecutive sample in the _count series.
    (reduce $raw_counts[] as $cur (
      {prev: null, items: []};
      (if .prev != null then (($cur.elapsed_s - .prev.elapsed_s) | round3)
       elif ($cur.elapsed_s != null and $cur.elapsed_s > 0) then ($cur.elapsed_s | round3)
       else null end) as $ds
      | (if (.prev != null and .prev.count != null and $cur.count != null) then ($cur.count - .prev.count)
         elif (.prev == null and $cur.count != null and $cur.elapsed_s != null and $cur.elapsed_s > 0) then $cur.count
         else null end) as $dd
      | (if ($dd != null and $ds != null and $ds > 0) then (($dd / $ds) | round2) else null end) as $dps
      | {
          prev: (if $cur.count != null then $cur else .prev end),
          items: (.items + [($cur + {
            delta_s: (if ($ds != null and $ds >= 0) then $ds else null end),
            delta_docs: $dd,
            docs_per_s: $dps
          })])
        }
    ) | .items) as $series

    # Backwards-compatible sample_1 / sample_2 interval fields.
    | ($series[0] // null) as $s1
    | ($series[1] // null) as $s2
    | (if ($s1 != null and $s2 != null and ($s2.elapsed_s - $s1.elapsed_s) >= 0)
       then (($s2.elapsed_s - $s1.elapsed_s) | round3) else null end) as $ds12
    | (if ($s1 != null and $s2 != null and $s1.count != null and $s2.count != null)
       then ($s2.count - $s1.count) else null end) as $dd12
    | (if ($dd12 != null and $ds12 != null and $ds12 > 0)
       then (($dd12 / $ds12) | round2) else null end) as $dps12

    # Align docs_per_s onto cpu_per_min rows: exact elapsed_s match first, else nearest
    # non-null docs_per_s within half a target interval (handles M_DATAPREP_CPU_INTERVAL_S < count_interval_s).
    | (($target_s / 2)) as $align_tol_s
    | (reduce range(0; ($raw_cpu | length)) as $i (
        [];
        ($raw_cpu[$i]) as $row
        | . + [$row + {
            docs_per_s: (
              if $row.docs_per_s != null then $row.docs_per_s
              else
                (($series | map(select(.elapsed_s == $row.elapsed_s and .docs_per_s != null)) | .[0].docs_per_s)
                 // (if ($row.elapsed_s | type) == "number" then
                       ($series
                        | map(select(.docs_per_s != null and (.elapsed_s | type) == "number" and ((.elapsed_s - $row.elapsed_s) | fabs) <= $align_tol_s))
                        | sort_by([((.elapsed_s - $row.elapsed_s) | fabs), (if .elapsed_s >= $row.elapsed_s then 0 else 1 end)])
                        | .[0].docs_per_s // null)
                     else null end))
              end
            )
          }]
      )) as $cpu_per_min

    # Filter out tiny trailing stub (< 5s) when full buckets exist so p95/max stay clean.
    | ($cpu_per_min | map(select((.delta_s // 0) >= 5))) as $full_buckets
    | (if ($full_buckets | length) > 0 then $full_buckets else $cpu_per_min end) as $stat_buckets
    | (if ($full_buckets | length) > 0 then 5 else 0 end) as $min_delta_used

    | {
        ingest_counts: {
          interval_target_s: $target_s,
          sample_1: $s1,
          sample_2: $s2,
          delta_s: $ds12,
          delta_docs: $dd12,
          docs_per_s_interval: $dps12,
          series: $series
        },
        cpu_per_min: $cpu_per_min,
        cores_summary: {
          filter_min_delta_s: $min_delta_used,
          engine: core_stats([$stat_buckets[].engine_cpu_cores]),
          backend: core_stats([$stat_buckets[].backend_cpu_cores])
        },
        anon_summary: {
          engine_peak_bytes: max_num([$cpu_per_min[].engine_anon_bytes]),
          backend_peak_bytes: max_num([$cpu_per_min[].backend_anon_bytes])
        }
      }'
}

# Resolve the effective expected doc count for a dataprep build (gate-0.2).
# Priority mirrors the former post-dataprep eff_expected block: M_EXPECTED_DOCS,
# then M_DATAPREP_EXPECT_COUNT, then an explicit EXPECT_COUNT. Prints the value
# on success; returns 1 (printing nothing) when no usable value is configured.
# The caller dies citing M_EXPECTED_DOCS before any dataprep launch.
m_dataprep_resolve_expected() {
  if [ -n "${M_EXPECTED_DOCS:-}" ]; then
    [[ "$M_EXPECTED_DOCS" =~ ^[1-9][0-9]*$ ]] || return 1
    printf '%s\n' "$M_EXPECTED_DOCS"
    return 0
  fi
  if [[ "${M_DATAPREP_EXPECT_COUNT:-}" =~ ^[0-9]+$ ]] && [ "$M_DATAPREP_EXPECT_COUNT" -gt 0 ]; then
    printf '%s\n' "$M_DATAPREP_EXPECT_COUNT"
    return 0
  fi
  if [ "${EXPECT_COUNT_EXPLICIT:-0}" = 1 ] && [[ "${EXPECT_COUNT:-}" =~ ^[0-9]+$ ]] && [ "$EXPECT_COUNT" -gt 0 ]; then
    printf '%s\n' "$EXPECT_COUNT"
    return 0
  fi
  return 1
}

# Evaluate dataprep builder verdict (bulk_ok / FAIL reasons / dedup_docs informatif / count_match).
# inserted_lines - docs_visibles sont les réécritures dédupliquées par _id prévues au design :
# rapportées en champ informatif dedup_docs (borné >= 0), jamais une raison d'échec.
# Usage: m_dataprep_eval_bulk_verdict <dp_completed> <item_err> <failed_subchunks> <docs> <inserted_lines> <eff_expected> [timed_out]
m_dataprep_eval_bulk_verdict() {
  local dp_completed=${1:-false} item_err=${2:-0} failed_subchunks=${3:-0}
  local docs=${4:-null} inserted_lines=${5:-0} eff_expected=${6:-null} timed_out=${7:-false}
  local data_loss_docs=null data_loss_pct=null dedup_docs=null dp_count_ok=true count_match=null bulk_ok=true verdict=PASS
  local -a reasons=()

  [[ "$item_err" =~ ^[0-9]+$ ]] || item_err=0
  [[ "$failed_subchunks" =~ ^[0-9]+$ ]] || failed_subchunks=0
  [[ "$inserted_lines" =~ ^[0-9]+$ ]] || inserted_lines=0

  if [[ "$docs" =~ ^[0-9]+$ ]]; then
    data_loss_docs=$(( inserted_lines - docs ))
    if [ "$data_loss_docs" -gt 0 ]; then dedup_docs=$data_loss_docs; else dedup_docs=0; fi
    if [ "$inserted_lines" -gt 0 ]; then
      data_loss_pct=$(awk -v loss="$data_loss_docs" -v ins="$inserted_lines" 'BEGIN{printf "%.4f", (loss / ins) * 100}')
    fi
  else
    docs=null
  fi

  if [ "$docs" = null ] || [ "$docs" -le 0 ]; then
    dp_count_ok=false
    reasons+=("docs_invalid")
  fi

  if [[ "$eff_expected" =~ ^[0-9]+$ ]] && [ "$eff_expected" -gt 0 ]; then
    if [ "$docs" != null ]; then
      if [ "$docs" -eq "$eff_expected" ]; then
        count_match=true
      else
        count_match=false
        dp_count_ok=false
        reasons+=("count_mismatch:${docs}!=${eff_expected}")
      fi
    else
      count_match=false
    fi
  fi

  if [ "$dp_completed" != true ]; then
    reasons+=("dataprep_incomplete")
  fi
  if [ "$timed_out" = true ]; then
    reasons+=("dataprep_timeout")
  fi
  if [ "$item_err" -gt 0 ]; then
    reasons+=("item_errors:${item_err}")
  fi
  if [ "$failed_subchunks" -gt 0 ]; then
    reasons+=("failed_subchunks:${failed_subchunks}")
  fi
  # dedup_docs (inserted_lines - docs_visibles, borné >= 0) est informatif : jamais une raison.
  # Seule l'anomalie inverse (docs_visibles > inserted_lines) reste une raison d'échec.
  if [ "$data_loss_docs" != null ] && [ "$inserted_lines" -gt 0 ] && [ "$data_loss_docs" -lt 0 ]; then
    reasons+=("data_loss_docs_negative:${data_loss_docs}")
  fi

  local reasons_json='[]'
  if [ "${#reasons[@]}" -gt 0 ]; then
    bulk_ok=false
    verdict=FAIL
    reasons_json=$(printf '%s\n' "${reasons[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')
  fi

  jq -nc \
    --argjson bulk_ok "$bulk_ok" \
    --arg verdict "$verdict" \
    --argjson data_loss_docs "$data_loss_docs" \
    --argjson data_loss_pct "$data_loss_pct" \
    --argjson dedup_docs "$dedup_docs" \
    --argjson dp_count_ok "$dp_count_ok" \
    --argjson count_match "$count_match" \
    --argjson fail_reasons "$reasons_json" \
    '{bulk_ok:$bulk_ok, verdict:$verdict, data_loss_docs:$data_loss_docs,
      data_loss_pct:$data_loss_pct, dedup_docs:$dedup_docs, dp_count_ok:$dp_count_ok,
      count_match:$count_match, fail_reasons:$fail_reasons}'
}

m_sample_docker_stats_pair() {
  local eng=$1 be=$2
  docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' "$eng" "$be" 2>/dev/null || true
}

m_verify_value_free_ndjson() {
  local f=$1
  [ -s "$f" ] || return 0
  node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
    const forbidden = new Set(["topKIds", "topKScores", "_source", "queryValue", "body", "scroll_id"]);
    const rawIdRe = /(?:^\/deces\/api\/v1\/id\/(?!:id(?:\/|$))[^/]+|\/_doc\/(?!:id(?:\/|$))[^/]+|\/_source\/(?!:id(?:\/|$))[^/]+)/;
    const qsRe = /\?[a-zA-Z0-9_]+=/;
    const walk = (val, lineNo, keyName) => {
      if (typeof val === "string") {
        if (keyName === "endpoint" && (rawIdRe.test(val) || qsRe.test(val))) {
          process.stderr.write("unsafe endpoint at line " + lineNo + "\n");
          process.exit(3);
        }
        return;
      }
      if (!val || typeof val !== "object") return;
      if (Array.isArray(val)) {
        for (const item of val) walk(item, lineNo, keyName);
        return;
      }
      for (const [k, v] of Object.entries(val)) {
        if (forbidden.has(k)) {
          process.stderr.write("forbidden field " + k + " at line " + lineNo + "\n");
          process.exit(3);
        }
        walk(v, lineNo, k);
      }
    };
    for (let i = 0; i < lines.length; i++) {
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { process.exit(2); }
      walk(obj, i + 1, "");
    }
  ' "$f"
}

m_export_hashes_zst() {
  local src=$1 dest=$2
  if [ ! -s "$src" ]; then
    log "no per-request hash file to export: $src"
    return 0
  fi
  m_verify_value_free_ndjson "$src" || die "Refusing to export $dest: forbidden raw field detected"
  zstd -q -f "$src" -o "$dest" || die "Failed to compress $dest"
  chmod 644 "$dest"
  log "exported value-free keyed hashes: $dest ($(stat -c %s "$dest") bytes)"
}

m_compute_build_resources() {
  # Builder sizing:
  # - M_BUILD_METHOD=dataprep (default for Run M): EXACT .github/workflows/dataprep-monthly.yml
  #   conditions — uncapped container, ES_MEM=62000m, CHUNK_SIZE=75000, ES_THREADS=30,
  #   RECIPE_THREADS=32, RECIPE_QUEUE=34, ES_CHUNK=500, refresh 30s, replicas 0.
  # - M_BUILD_METHOD=bulk (legacy opt-in): VM-sized parallel bulk.mjs loader with ES heap <= 31g.
  # Serving slots (m_serve_slot / m_g1_slot) remain strictly on prod caps (3.5 CPU / 10g / 3g heap).
  local host_cpus host_mem_mib os_margin_mib mem_mib heap_mib
  host_cpus=${M_HOST_CPUS:-$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
  host_mem_mib=${M_HOST_MEM_MIB:-$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 16384)}
  [[ "$host_cpus" =~ ^[1-9][0-9]*$ ]] || host_cpus=4
  [[ "$host_mem_mib" =~ ^[1-9][0-9]*$ ]] || host_mem_mib=16384

  M_EFF_BUILD_METHOD=${M_BUILD_METHOD:-dataprep}
  M_EFF_HOST_CPUS=$host_cpus
  M_EFF_HOST_MEM_MIB=$host_mem_mib

  if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    M_EFF_BUILD_CPUS=${M_BUILD_CPUS:-uncapped}
    M_EFF_BUILD_MEM=${M_BUILD_MEM:-uncapped}
    M_EFF_BUILD_ES_HEAP=${M_BUILD_ES_HEAP:-$M_DATAPREP_ES_MEM}
    M_EFF_DP_CHUNK_SIZE=${M_DATAPREP_CHUNK_SIZE:-75000}
    M_EFF_DP_ES_THREADS=${M_DATAPREP_ES_THREADS:-30}
    M_EFF_DP_RECIPE_THREADS=${M_DATAPREP_RECIPE_THREADS:-32}
    M_EFF_DP_RECIPE_QUEUE=${M_DATAPREP_RECIPE_QUEUE:-34}
    M_EFF_DP_ES_CHUNK=${M_DATAPREP_ES_CHUNK:-500}
    M_EFF_DP_ES_MAX_TRIES=${M_DATAPREP_ES_MAX_TRIES:-3}
    M_EFF_DP_ES_PRELOAD=${M_DATAPREP_ES_PRELOAD:-[]}
    M_EFF_DP_RECIPE=${M_DATAPREP_RECIPE:-deces_dataprep}
    M_EFF_DP_PROJECT_NAME=${M_DATAPREP_PROJECT_NAME:-deces-dataprep}
    M_EFF_DP_CONNECTOR=${M_DATAPREP_CONNECTOR:-upload}
    M_EFF_DP_INPUT_PREFIX=${M_DATAPREP_INPUT_PREFIX:-${S3_PREFIX:-campaign-v1-m}/dataprep-input}
    M_EFF_DP_BUCKET=${M_DATAPREP_BUCKET:-}
    if [ "$M_EFF_DP_CONNECTOR" = s3 ] && [ -z "$M_EFF_DP_BUCKET" ]; then
      M_EFF_DP_BUCKET=fichier-des-personnes-decedees
    fi
    M_EFF_DP_IMAGE=${M_DATAPREP_BACKEND_IMAGE:-matchid/matchid-backend:0.4.0-300ef7}
    M_EFF_DP_TIMEOUT_S=${M_DATAPREP_TIMEOUT_S:-2520}
    M_EFF_DP_FILES_TO_PROCESS=${M_DATAPREP_FILES_TO_PROCESS:-'deces-((19[7-9][0-9]|20(0[0-9]|1[0-9]|2[0-4]))|202[56]-m(0[1-9]|1[0-2]))\.txt\.gz'}
    # Keep loader summary fields consistent with dataprep-monthly parameters.
    M_EFF_BUILD_CONCURRENCY=$M_EFF_DP_ES_THREADS
    M_EFF_BUILD_WORKERS=$M_EFF_DP_RECIPE_THREADS
    M_EFF_BUILD_DOCS=$M_EFF_DP_ES_CHUNK
    M_EFF_BUILD_MAX_BYTES=0
    # Dataprep creates the index from deces_index.yml; do NOT record hardcoded settings.
    # Actual settings are read back from GET /$INDEX/_settings after creation.
    M_EFF_ES_LOAD_SETTINGS=''
    M_EFF_ES_RESTORE_SETTINGS=''
    M_EFF_SURCH_LOAD_SETTINGS=''
    return 0
  fi

  if [ "$host_mem_mib" -ge 32768 ]; then
    os_margin_mib=$(( host_mem_mib / 10 ))
    [ "$os_margin_mib" -lt 8192 ] && os_margin_mib=8192
  else
    os_margin_mib=$(( host_mem_mib / 4 ))
    [ "$os_margin_mib" -lt 2048 ] && os_margin_mib=2048
  fi
  mem_mib=$(( host_mem_mib - os_margin_mib ))
  [ "$mem_mib" -lt 1024 ] && mem_mib=1024

  # ES heap: half of VM RAM like ops dataprep (62000m on 125 GiB), capped at 31g (31744m).
  heap_mib=$(( host_mem_mib / 2 ))
  [ "$heap_mib" -gt 31744 ] && heap_mib=31744
  if [ "$mem_mib" -gt 2560 ]; then
    local max_heap_in_mem=$(( mem_mib - 2048 ))
    [ "$heap_mib" -gt "$max_heap_in_mem" ] && heap_mib=$max_heap_in_mem
  else
    heap_mib=$(( mem_mib / 2 ))
  fi
  [ "$heap_mib" -lt 512 ] && heap_mib=512

  local eff_cpus=${M_BUILD_CPUS:-$host_cpus}
  local eff_mem=${M_BUILD_MEM:-${mem_mib}m}
  local eff_heap=${M_BUILD_ES_HEAP:-${heap_mib}m}
  # Dataprep ratio: 32 vCPU -> 30 ES threads (dataprep-monthly.yml:47), 16 vCPU -> 14 (cd.yml:417).
  local default_conc=$(( host_cpus - 2 ))
  [ "$default_conc" -lt 2 ] && default_conc=2
  [ "$default_conc" -gt 30 ] && default_conc=30
  local eff_conc=${M_BUILD_CONCURRENCY:-$default_conc}
  local default_workers=$(( eff_conc / 4 ))
  [ "$default_workers" -lt 1 ] && default_workers=1
  [ "$default_workers" -gt 8 ] && default_workers=8
  local eff_workers=${M_BUILD_WORKERS:-$default_workers}
  local eff_docs=${M_BUILD_DOCS:-5000}
  # Keep batches safely under surch's 16 MiB BULK_BODY_LIMIT_BYTES (surch-api/src/lib.rs:51).
  local eff_max_bytes=${M_BUILD_MAX_BYTES:-12582912}

  M_EFF_BUILD_CPUS=$eff_cpus
  M_EFF_BUILD_MEM=$eff_mem
  M_EFF_BUILD_ES_HEAP=$eff_heap
  M_EFF_BUILD_CONCURRENCY=$eff_conc
  M_EFF_BUILD_WORKERS=$eff_workers
  M_EFF_BUILD_DOCS=$eff_docs
  M_EFF_BUILD_MAX_BYTES=$eff_max_bytes
  M_EFF_ES_LOAD_SETTINGS=${M_BUILD_ES_LOAD_SETTINGS:-'{"refresh_interval":"-1","number_of_replicas":0,"translog.durability":"async","queries.cache.enabled":false}'}
  M_EFF_ES_RESTORE_SETTINGS=${M_BUILD_ES_RESTORE_SETTINGS:-'{"refresh_interval":"30s","number_of_replicas":0,"translog.durability":"request"}'}
  M_EFF_SURCH_LOAD_SETTINGS='{"refresh_interval":"30s","number_of_replicas":0}'
}

m_dataprep_resolve_projects_dir() {
  if [ -n "${M_DATAPREP_PROJECTS_DIR:-}" ]; then
    printf '%s\n' "$M_DATAPREP_PROJECTS_DIR"
    return 0
  fi
  if [ -d "$IN/dataprep/projects/$M_EFF_DP_PROJECT_NAME" ]; then
    printf '%s\n' "$IN/dataprep/projects"
    return 0
  fi
  local repo_proj="$J_DIR/../../deces-dataprep/projects"
  if [ -d "$repo_proj/$M_EFF_DP_PROJECT_NAME" ]; then
    printf '%s\n' "$(cd -- "$repo_proj" && pwd)"
    return 0
  fi
  return 1
}

m_dataprep_segment_count() {
  local url=$1 index=$2 resp body n=null
  resp=$(timeout 60 curl -sS -w '\n%{http_code}' "$url/$index/_segments" 2>/dev/null || true)
  local code
  code=$(printf '%s\n' "$resp" | tail -n 1)
  body=$(printf '%s\n' "$resp" | sed '$d')
  if [[ "$code" =~ ^2[0-9][0-9]$ ]] && [ -n "$body" ]; then
    n=$(jq -r '[.indices[$idx].shards // {} | .[] | .[] | (.segments // {} | length)] | add // null' \
      --arg idx "$index" <<< "$body" 2>/dev/null || echo null)
  fi
  if [ "$n" = null ] || [ -z "$n" ]; then
    resp=$(timeout 60 curl -sS -w '\n%{http_code}' "$url/$index/_stats/segments" 2>/dev/null || true)
    code=$(printf '%s\n' "$resp" | tail -n 1)
    body=$(printf '%s\n' "$resp" | sed '$d')
    if [[ "$code" =~ ^2[0-9][0-9]$ ]] && [ -n "$body" ]; then
      n=$(jq -r '.indices[$idx].primaries.segments.count // .indices[$idx].total.segments.count // null' \
        --arg idx "$index" <<< "$body" 2>/dev/null || echo null)
    fi
  fi
  [[ "$n" =~ ^[0-9]+$ ]] || n=null
  printf '%s\n' "$n"
}

m_parse_mem_bytes() {
  local raw=${1:-}
  LC_ALL=C awk -v s="$raw" '
    BEGIN {
      sub(/[[:space:]]*\/.*/, "", s)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (!match(s, /^([0-9]+(\.[0-9]+)?)[[:space:]]*([A-Za-z]*)$/)) { print "null"; exit }
      val = s
      sub(/[^0-9.].*$/, "", val)
      unit = s
      sub(/^[0-9.]+[[:space:]]*/, "", unit)
      u = tolower(unit)
      mult = 1
      if (u == "" || u == "b") mult = 1
      else if (u == "kib") mult = 1024
      else if (u == "mib") mult = 1024 * 1024
      else if (u == "gib") mult = 1024 * 1024 * 1024
      else if (u == "tib") mult = 1024 * 1024 * 1024 * 1024
      else if (u == "kb") mult = 1000
      else if (u == "mb") mult = 1000 * 1000
      else if (u == "gb") mult = 1000 * 1000 * 1000
      else if (u == "tb") mult = 1000 * 1000 * 1000 * 1000
      else { print "null"; exit }
      printf "%.0f\n", (val + 0) * mult
    }
  '
}

m_sample_docker_mem_bytes() {
  local name=$1 raw
  raw=$(docker stats --no-stream --format '{{.MemUsage}}' "$name" 2>/dev/null || true)
  [ -n "$raw" ] || { printf 'null\n'; return 0; }
  m_parse_mem_bytes "$raw"
}

m_read_index_settings() {
  local url=$1 index=$2 resp code body out
  resp=$(timeout 60 curl -sS -w '\n%{http_code}' "$url/$index/_settings" 2>/dev/null || true)
  code=$(printf '%s\n' "$resp" | tail -n 1)
  body=$(printf '%s\n' "$resp" | sed '$d')
  if [[ ! "$code" =~ ^2[0-9][0-9]$ ]] || [ -z "$body" ]; then
    log "WARNING: GET $url/$index/_settings returned HTTP ${code:-err}; recording null settings"
    printf 'null\n'
    return 0
  fi
  out=$(jq -c --arg idx "$index" '
    (.[$idx].settings.index // null) as $s |
    if ($s | type) != "object" then null
    else
      ({}
        + (if $s.refresh_interval != null then {refresh_interval: $s.refresh_interval} else {} end)
        + (if $s.number_of_replicas != null then {number_of_replicas: (($s.number_of_replicas | tonumber?) // $s.number_of_replicas)} else {} end)
        + (if $s.number_of_shards != null then {number_of_shards: (($s.number_of_shards | tonumber?) // $s.number_of_shards)} else {} end)
        + (if ($s["translog.durability"] // $s.translog.durability) != null then {"translog.durability": ($s["translog.durability"] // $s.translog.durability)} else {} end)
        + (if ($s["queries.cache.enabled"] // $s.queries.cache.enabled) != null then {"queries.cache.enabled": ($s["queries.cache.enabled"] // $s.queries.cache.enabled)} else {} end)
      ) as $o |
      if ($o | length) > 0 then $o else null end
    end
  ' <<< "$body" 2>/dev/null || true)
  if [ -z "$out" ]; then
    log "WARNING: GET $url/$index/_settings returned unparseable JSON; recording null settings"
    printf 'null\n'
    return 0
  fi
  printf '%s\n' "$out"
}

# Arbitrage swarm 28/12 15:53:30Z (point d'arrêt « visible ET durable ») : arithmétique
# épinglée du temps principal — visible_durable_s = wall_s + barrier_wall_s. wall_s
# garde sa définition actuelle (trigger→poll_end) ; la durée de barrière est mesurée
# d'un seul timer (premier appel de barrière → réception du _count final inclus).
# null si l'un des deux manca : jamais de valeur inventée.
m_visible_durable_s() {
  local wall_s=$1 barrier_wall_s=$2
  if [[ "$wall_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] && [[ "$barrier_wall_s" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    awk -v w="$wall_s" -v b="$barrier_wall_s" 'BEGIN{printf "%.3f", w + b}'
  else
    printf 'null\n'
  fi
}

# Arbitrage swarm 28/12 15:53:30Z (point 3) : réponse BRUTE du GET _settings pour
# settings_at_start (équivalent « bulk GET settings »), consignée telle quelle dans le
# reçu — y compris null/vide ; aucun filtrage de champs, aucune valeur inventée.
m_read_index_settings_raw() {
  local url=$1 index=$2 resp code body
  resp=$(timeout 60 curl -sS -w '\n%{http_code}' "$url/$index/_settings" 2>/dev/null || true)
  code=$(printf '%s\n' "$resp" | tail -n 1)
  body=$(printf '%s\n' "$resp" | sed '$d')
  if [[ ! "$code" =~ ^2[0-9][0-9]$ ]] || [ -z "$body" ]; then
    log "WARNING: GET $url/$index/_settings (raw) returned HTTP ${code:-err}; recording null settings_at_start"
    printf 'null\n'
    return 0
  fi
  if ! jq -e . >/dev/null 2>&1 <<< "$body"; then
    log "WARNING: GET $url/$index/_settings (raw) returned unparseable JSON; recording null settings_at_start"
    printf 'null\n'
    return 0
  fi
  jq -c . <<< "$body"
}

m_dataprep_parse_log() {
  local log_file=$1 out_json=$2 wall_s=${3:-null}
  local inserted_chunks=0 inserted_lines=0 retried_chunks=0 failed_subchunks=0 ooops_count=0
  local http_429_count=0 item_errors=0 connection_timeouts=0 completed=false succeeded=false
  local recipe_log_wall_s=null
  if [ -s "$log_file" ]; then
    inserted_chunks=$(grep -c 'inserted subchunk ' "$log_file" 2>/dev/null || true)
    inserted_lines=$(awk '/inserted subchunk / { for (i = 1; i <= NF; i++) if ($(i+1) == "lines") s += $i } END { print s + 0 }' "$log_file" 2>/dev/null || echo 0)
    retried_chunks=$(grep -cE 'inserted subchunk .* on [0-9]+(st|nd|rd|th) try' "$log_file" 2>/dev/null || true)
    failed_subchunks=$(grep -cE 'elasticsearch bulk of subchunk .* failed after [0-9]+ tr(y|ies)' "$log_file" 2>/dev/null || true)
    ooops_count=$(grep -c 'Ooops' "$log_file" 2>/dev/null || true)
    http_429_count=$(grep -ciE 'HTTP[[:space:]]+429|status[^0-9]*429|es_rejected_execution_exception|Too Many Requests' "$log_file" 2>/dev/null || true)
    item_errors=$(grep -cE 'BulkIndexError|elasticsearch bulk of subchunk .* failed' "$log_file" 2>/dev/null || true)
    connection_timeouts=$(grep -c 'ConnectionTimeout' "$log_file" 2>/dev/null || true)
    recipe_log_wall_s=$(LC_ALL=C awk '
      function to_epoch(d, t,   dp, tp, y, m, dy, era, yoe, doy, doe, days) {
        split(d, dp, "-"); split(t, tp, ":")
        y = dp[1] + 0; m = dp[2] + 0; dy = dp[3] + 0
        if (m <= 2) { y -= 1; m += 9 } else { m -= 3 }
        era = int(y / 400); yoe = y - era * 400
        doy = int((153 * m + 2) / 5) + dy - 1
        doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
        days = era * 146097 + doe - 719468
        return days * 86400 + tp[1] * 3600 + tp[2] * 60 + tp[3]
      }
      /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9](\.[0-9]+)?/ {
        ts = to_epoch($1, $2)
        if (!seen) { t0 = ts; seen = 1 }
        t1 = ts
      }
      END {
        if (seen && t1 >= t0) printf "%.3f\n", t1 - t0
        else print "null"
      }
    ' "$log_file" 2>/dev/null || echo null)
    [[ "$recipe_log_wall_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] || recipe_log_wall_s=null
    grep -q 'end of all' "$log_file" 2>/dev/null && completed=true
    grep -qE 'end : run.*successfully' "$log_file" 2>/dev/null && succeeded=true
  fi
  jq -nc \
    --argjson wall_s "$wall_s" \
    --argjson recipe_log_wall_s "$recipe_log_wall_s" \
    --argjson inserted_chunks "${inserted_chunks:-0}" \
    --argjson inserted_lines "${inserted_lines:-0}" \
    --argjson retried_chunks "${retried_chunks:-0}" \
    --argjson failed_subchunks "${failed_subchunks:-0}" \
    --argjson ooops_count "${ooops_count:-0}" \
    --argjson http_429_count "${http_429_count:-0}" \
    --argjson item_errors "${item_errors:-0}" \
    --argjson connection_timeouts "${connection_timeouts:-0}" \
    --argjson completed "$completed" \
    --argjson succeeded "$succeeded" \
    '{schema:"bench.dataprep.v1", wall_s:$wall_s, recipe_log_wall_s:$recipe_log_wall_s,
      inserted_chunks:$inserted_chunks, inserted_lines:$inserted_lines,
      retried_chunks:$retried_chunks, failed_subchunks:$failed_subchunks,
      ooops_count:$ooops_count, http_429_count:$http_429_count,
      item_errors:$item_errors, connection_timeouts:$connection_timeouts,
      completed:$completed, succeeded:$succeeded}' > "$out_json"
}

m_dataprep_sync_input() {
  local label=$1 dest=$2
  local s3_env=${S3_ENV_FILE:-/etc/bench/s3.env}
  local bucket prefix endpoint region s5cmd_bin t0 t1 sync_ms n_files total_bytes
  [ -s "$s3_env" ] || die "dataprep($label): S3 env missing ($s3_env) for pre-syncing $M_EFF_DP_INPUT_PREFIX"
  (
    set -a
    # shellcheck disable=SC1090
    . "$s3_env"
    set +a
    bucket=${BENCH_S3_BUCKET:-}
    [ -n "$bucket" ] || die "dataprep($label): BENCH_S3_BUCKET missing in $s3_env"
    [ -n "${BENCH_S3_ACCESS_KEY:-}" ] && [ -n "${BENCH_S3_SECRET_KEY:-}" ] \
      || die "dataprep($label): BENCH_S3_ACCESS_KEY/SECRET_KEY missing in $s3_env"
    export AWS_ACCESS_KEY_ID=$BENCH_S3_ACCESS_KEY
    export AWS_SECRET_ACCESS_KEY=$BENCH_S3_SECRET_KEY
    region=${S3_REGION:-fr-par}
    export AWS_REGION=$region AWS_DEFAULT_REGION=$region
    endpoint=${BENCH_S3_ENDPOINT:-${S3_ENDPOINT:-https://s3.fr-par.scw.cloud}}
    prefix=${M_EFF_DP_INPUT_PREFIX#/}
    prefix=${prefix%/}
    [ -n "$prefix" ] || die "dataprep($label): M_EFF_DP_INPUT_PREFIX is empty"
    s5cmd_bin=${S5CMD_BIN:-$(command -v s5cmd || true)}
    if [ -z "$s5cmd_bin" ] && [ -x "${IN:-}/toolchain/bin/s5cmd" ]; then
      s5cmd_bin="$IN/toolchain/bin/s5cmd"
    fi
    [ -n "$s5cmd_bin" ] || die "dataprep($label): s5cmd not found for input sync"
    mkdir -p "$dest"
    t0=$(now_ms)
    timeout 600 "$s5cmd_bin" --endpoint-url "$endpoint" cp "s3://$bucket/$prefix/*" "$dest/" >/dev/null \
      || die "dataprep($label): s5cmd sync failed for s3://$bucket/$prefix/"
    t1=$(now_ms)
    sync_ms=$(( t1 - t0 ))
    n_files=$(find "$dest" -maxdepth 1 -type f | wc -l | tr -d ' ')
    total_bytes=$(find "$dest" -maxdepth 1 -type f -printf '%s\n' 2>/dev/null | awk '{s+=$1} END{print s+0}')
    find "$dest" -maxdepth 1 -type f -name 'deces-*.txt.gz' | grep -q . \
      || die "dataprep($label): no deces-*.txt.gz found after syncing s3://$bucket/$prefix/"
    find "$dest" -maxdepth 1 -type f -name 'fichier-opposition-deces-*.csv.gz' | grep -q . \
      || die "dataprep($label): no fichier-opposition-deces-*.csv.gz found after syncing s3://$bucket/$prefix/"
    log "dataprep($label): synced $n_files files ($total_bytes bytes) from s3://$bucket/$prefix/ in $(awk -v ms="$sync_ms" 'BEGIN{printf "%.3f", ms/1000}')s"
  )
}

m_dataprep_run() {
  local label=$1 target_host=$2 target_url=$3 out_json=$4
  local be_name="$NET-dataprep-$label"
  local be_log_dir="$RUN/dataprep-logs-$label"
  local staged_projects_dir="$RUN/dataprep-projects-$label"
  local staged_upload_dir="" upload_mount_dir=""
  local projects_dir env_file start_ms elapsed_ms wall_s sync_wall_s=null
  local log_file="" waited=0 poll_s=5 trigger_code=""
  local recipe_index_settings_sha256=null
  local be_cpu0=null be_cpu1=null be_cpu_s=null eng_cpu0=null eng_cpu1=null eng_cpu_s=null
  local total_cpu_s=null be_cg_json='{}' be_mem_sample=null be_docker_mem_peak_bytes=null
  local eng_mem_sample=null eng_docker_mem_peak_bytes=null
  local count_start_s=${M_DATAPREP_COUNT_START_S:-60}
  local count_interval_s=${M_DATAPREP_COUNT_INTERVAL_S:-60}
  if ! [[ "$count_interval_s" =~ ^[0-9]+$ ]] || [ "$count_interval_s" -lt 60 ]; then
    log "WARNING: M_DATAPREP_COUNT_INTERVAL_S='$count_interval_s' < 60s; clamping to 60s max cadence to limit _count perturbation during ingest"
    count_interval_s=60
  fi
  local cpu_interval_s=${M_DATAPREP_CPU_INTERVAL_S:-60}
  if ! [[ "$cpu_interval_s" =~ ^[1-9][0-9]*$ ]]; then
    log "WARNING: invalid M_DATAPREP_CPU_INTERVAL_S='$cpu_interval_s'; defaulting to 60s"
    cpu_interval_s=60
  elif [ "$cpu_interval_s" -lt "$count_interval_s" ]; then
    log "INFO: M_DATAPREP_CPU_INTERVAL_S=${cpu_interval_s}s < count_interval_s=${count_interval_s}s; intermediate CPU buckets will align docs_per_s to nearest _count sample within $(( count_interval_s / 2 ))s"
  fi
  local next_sample_s=$count_start_s count_sample_idx=0 timed_out=false
  local cap_ms="" cap_elapsed_s=null docs_at_cap=null docs_after_stop=null
  local stop_elapsed_s=null stop_wall_s=null stop_method=null
  local count_series_file="$RUN/.count-series-$label.ndjson"
  local cpu_buckets_file="$RUN/.cpu-per-min-$label.ndjson"
  local prev_cpu_ms=0 prev_eng_cpu=null prev_be_cpu=null cpu_minute=0 cpu_source=unavailable
  local -a extra_mounts=()
  : > "$count_series_file"
  : > "$cpu_buckets_file"

  projects_dir=$(m_dataprep_resolve_projects_dir) \
    || die "dataprep project '$M_EFF_DP_PROJECT_NAME' not found (set M_DATAPREP_PROJECTS_DIR or ship in bundle)"
  rm -rf -- "$staged_projects_dir"
  mkdir -p "$staged_projects_dir/$M_EFF_DP_PROJECT_NAME" "$be_log_dir"
  cp -a "$projects_dir/$M_EFF_DP_PROJECT_NAME/." "$staged_projects_dir/$M_EFF_DP_PROJECT_NAME/"
  chmod 777 "$be_log_dir" 2>/dev/null || true
  if [ -s "$staged_projects_dir/$M_EFF_DP_PROJECT_NAME/datasets/deces_index.yml" ]; then
    recipe_index_settings_sha256=$(sha256sum "$staged_projects_dir/$M_EFF_DP_PROJECT_NAME/datasets/deces_index.yml" | awk '{print $1}')
  fi

  if [ "$M_EFF_DP_CONNECTOR" = upload ]; then
    if [ -n "${M_DATAPREP_UPLOAD_DIR:-}" ]; then
      [ -d "$M_DATAPREP_UPLOAD_DIR" ] \
        || die "M_DATAPREP_CONNECTOR=upload requires existing M_DATAPREP_UPLOAD_DIR"
      upload_mount_dir=$M_DATAPREP_UPLOAD_DIR
    else
      staged_upload_dir="$RUN/dataprep-input-$label"
      rm -rf -- "$staged_upload_dir"
      local sync_t0 sync_t1
      sync_t0=$(now_ms)
      m_dataprep_sync_input "$label" "$staged_upload_dir"
      sync_t1=$(now_ms)
      sync_wall_s=$(awk -v ms="$(( sync_t1 - sync_t0 ))" 'BEGIN{printf "%.3f", ms / 1000}')
      upload_mount_dir=$staged_upload_dir
    fi
    # Override connectors.yml's hardcoded upload.chunk=10000 so upload honors CHUNK_SIZE (75000).
    cat > "$staged_projects_dir/$M_EFF_DP_PROJECT_NAME/upload_chunk.yml" <<'YAML'
connectors:
  upload:
    type: filesystem
    directory: upload/
    chunk: !ENV ${CHUNK_SIZE}
YAML
    extra_mounts+=(-v "$upload_mount_dir:/matchID/upload:ro")
  fi

  if ! docker image inspect "$M_EFF_DP_IMAGE" >/dev/null 2>&1; then
    log "dataprep($label): $M_EFF_DP_IMAGE absent locally, pulling (ops path)"
    timeout 600 docker pull "$M_EFF_DP_IMAGE" >/dev/null \
      || die "dataprep($label): docker pull failed for $M_EFF_DP_IMAGE"
  fi

  env_file="$RUN/.dataprep-$label.env"
  umask 077
  {
    printf 'BACKEND_PORT=%s\n' "$M_DATAPREP_PORT"
    printf 'NO_AUTH=True\n'
    printf 'ES_HOST=%s\n' "$target_host"
    printf 'ES_THREADS=%s\n' "$M_EFF_DP_ES_THREADS"
    printf 'ES_CHUNK=%s\n' "$M_EFF_DP_ES_CHUNK"
    printf 'ES_MAX_TRIES=%s\n' "$M_EFF_DP_ES_MAX_TRIES"
    printf 'ES_PRELOAD=%s\n' "$M_EFF_DP_ES_PRELOAD"
    printf 'CHUNK_SIZE=%s\n' "$M_EFF_DP_CHUNK_SIZE"
    printf 'RECIPE_THREADS=%s\n' "$M_EFF_DP_RECIPE_THREADS"
    printf 'RECIPE_QUEUE=%s\n' "$M_EFF_DP_RECIPE_QUEUE"
    printf 'DATAGOUV_CONNECTOR=%s\n' "$M_EFF_DP_CONNECTOR"
    printf 'FILES_TO_PROCESS=%s\n' "$M_EFF_DP_FILES_TO_PROCESS"
    printf 'DATAPREP_PROJECT_NAME=%s\n' "$M_EFF_DP_PROJECT_NAME"
    printf 'STORAGE_BUCKET=%s\n' "${M_EFF_DP_BUCKET:-unused}"
    if [ "$M_EFF_DP_CONNECTOR" = s3 ]; then
      printf 'STORAGE_ACCESS_KEY=%s\n' "${STORAGE_ACCESS_KEY:-${AWS_ACCESS_KEY_ID:-}}"
      printf 'STORAGE_SECRET_KEY=%s\n' "${STORAGE_SECRET_KEY:-${AWS_SECRET_ACCESS_KEY:-}}"
    else
      # s3connector.yml sits inside the project dir; keep placeholders so !ENV expands cleanly.
      printf 'STORAGE_ACCESS_KEY=unused\n'
      printf 'STORAGE_SECRET_KEY=unused\n'
    fi
  } > "$env_file"

  log "dataprep($label): starting $M_EFF_DP_IMAGE -> ES_HOST=$target_host:9200 connector=$M_EFF_DP_CONNECTOR input_prefix=$M_EFF_DP_INPUT_PREFIX CHUNK_SIZE=$M_EFF_DP_CHUNK_SIZE ES_THREADS=$M_EFF_DP_ES_THREADS RECIPE_THREADS=$M_EFF_DP_RECIPE_THREADS RECIPE_QUEUE=$M_EFF_DP_RECIPE_QUEUE ES_CHUNK=$M_EFF_DP_ES_CHUNK"
  docker run -d --name "$be_name" --network "$NET" \
    --log-driver=none \
    --env-file "$env_file" \
    -v "$staged_projects_dir:/matchID/projects:ro" \
    -v "$be_log_dir:/matchID/log" \
    "${extra_mounts[@]}" \
    "$M_EFF_DP_IMAGE" >/dev/null || { rm -f -- "$env_file"; rm -rf -- "$staged_projects_dir" "$staged_upload_dir"; die "dataprep($label): docker run failed for $M_EFF_DP_IMAGE"; }

  # Wait for backend HTTP API inside container
  local ready=0
  for _ in $(seq 1 60); do
    if docker exec "$be_name" curl -fsS --noproxy '*' -o /dev/null "http://localhost:$M_DATAPREP_PORT/matchID/api/v0/" 2>/dev/null; then
      ready=1; break
    fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then
    docker rm -f "$be_name" >/dev/null 2>&1 || true
    rm -f -- "$env_file"
    rm -rf -- "$staged_projects_dir" "$staged_upload_dir"
    die "dataprep($label): matchid-backend API did not become ready in 60s"
  fi

  # Capture wall clock and both containers' CPU over the exact same [trigger, poll_end] window.
  eng_cpu0=$(m_read_cgroup_cpu_usec "$target_host")
  be_cpu0=$(m_read_cgroup_cpu_usec "$be_name")
  prev_eng_cpu=$eng_cpu0
  prev_be_cpu=$be_cpu0
  if [[ "$eng_cpu0" =~ ^[0-9]+$ ]] && [[ "$be_cpu0" =~ ^[0-9]+$ ]]; then
    cpu_source=cgroup
  else
    cpu_source=docker_stats_fallback
  fi
  start_ms=$(now_ms)
  prev_cpu_ms=$start_ms
  trigger_code=$(docker exec "$be_name" curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' \
    -XPUT "http://localhost:$M_DATAPREP_PORT/matchID/api/v0/recipes/$M_EFF_DP_RECIPE/run" || echo curl_err)
  if [[ ! "$trigger_code" =~ ^2[0-9][0-9]$ ]]; then
    log "ERROR dataprep($label) trigger HTTP $trigger_code"
    docker rm -f "$be_name" >/dev/null 2>&1 || true
    rm -f -- "$env_file" "$cpu_buckets_file"
    rm -rf -- "$staged_projects_dir" "$staged_upload_dir"
    die "dataprep($label): recipe PUT /run failed (HTTP $trigger_code)"
  fi

  local _record_cpu_bucket
  _record_cpu_bucket() {
    local now_t=$1 eng_now=$2 be_now=$3 eng_pct_fb=${4:-null} be_pct_fb=${5:-null}
    local eng_mem_b=${6:-null} be_mem_b=${7:-null}
    local eng_anon_b=${8:-null} be_anon_b=${9:-null}
    local sample_elapsed_s=${10:-} sample_count=${11:-null} sample_http=${12:-null} sample_dur_ms=${13:-null}
    local delta_ms=$(( now_t - prev_cpu_ms ))
    [ "$delta_ms" -le 0 ] && return 0
    local elapsed_s_b delta_s_b d_eng_s=null d_be_s=null eng_cores=null be_cores=null eng_pct=null be_pct=null
    if [ -n "$sample_elapsed_s" ]; then
      elapsed_s_b=$sample_elapsed_s
    else
      elapsed_s_b=$(awk -v ms="$(( now_t - start_ms ))" 'BEGIN{printf "%.3f", ms / 1000}')
    fi
    delta_s_b=$(awk -v ms="$delta_ms" 'BEGIN{printf "%.3f", ms / 1000}')
    if [[ "$prev_eng_cpu" =~ ^[0-9]+$ ]] && [[ "$eng_now" =~ ^[0-9]+$ ]] && [ "$eng_now" -ge "$prev_eng_cpu" ]; then
      d_eng_s=$(awk -v d="$(( eng_now - prev_eng_cpu ))" 'BEGIN{printf "%.4f", d / 1000000}')
      eng_cores=$(awk -v c="$d_eng_s" -v w="$delta_s_b" 'BEGIN{if(w>0) printf "%.3f", c / w; else print "null"}')
      eng_pct=$(awk -v c="$d_eng_s" -v w="$delta_s_b" 'BEGIN{if(w>0) printf "%.2f", (c / w) * 100; else print "null"}')
    elif [[ "$eng_pct_fb" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
      eng_pct=$eng_pct_fb
      eng_cores=$(awk -v p="$eng_pct_fb" 'BEGIN{printf "%.3f", p / 100}')
    fi
    if [[ "$prev_be_cpu" =~ ^[0-9]+$ ]] && [[ "$be_now" =~ ^[0-9]+$ ]] && [ "$be_now" -ge "$prev_be_cpu" ]; then
      d_be_s=$(awk -v d="$(( be_now - prev_be_cpu ))" 'BEGIN{printf "%.4f", d / 1000000}')
      be_cores=$(awk -v c="$d_be_s" -v w="$delta_s_b" 'BEGIN{if(w>0) printf "%.3f", c / w; else print "null"}')
      be_pct=$(awk -v c="$d_be_s" -v w="$delta_s_b" 'BEGIN{if(w>0) printf "%.2f", (c / w) * 100; else print "null"}')
    elif [[ "$be_pct_fb" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
      be_pct=$be_pct_fb
      be_cores=$(awk -v p="$be_pct_fb" 'BEGIN{printf "%.3f", p / 100}')
    fi
    cpu_minute=$(( cpu_minute + 1 ))
    jq -nc --arg ts "$(date -u +%FT%TZ)" --argjson minute "$cpu_minute" \
      --argjson elapsed_s "$elapsed_s_b" --argjson delta_s "$delta_s_b" \
      --argjson engine_cpu_s "$d_eng_s" --argjson engine_cpu_cores "$eng_cores" --argjson engine_cpu_pct "$eng_pct" \
      --argjson backend_cpu_s "$d_be_s" --argjson backend_cpu_cores "$be_cores" --argjson backend_cpu_pct "$be_pct" \
      --argjson engine_mem_bytes "$eng_mem_b" --argjson backend_mem_bytes "$be_mem_b" \
      --argjson engine_anon_bytes "$eng_anon_b" --argjson backend_anon_bytes "$be_anon_b" \
      --argjson count "$sample_count" --argjson count_http_code "$sample_http" --argjson count_dur_ms "$sample_dur_ms" \
      '{ts:$ts, minute:$minute, elapsed_s:$elapsed_s, delta_s:$delta_s,
        engine_cpu_s:$engine_cpu_s, engine_cpu_cores:$engine_cpu_cores, engine_cpu_pct:$engine_cpu_pct,
        backend_cpu_s:$backend_cpu_s, backend_cpu_cores:$backend_cpu_cores, backend_cpu_pct:$backend_cpu_pct,
        engine_mem_bytes:$engine_mem_bytes, backend_mem_bytes:$backend_mem_bytes,
        engine_anon_bytes:$engine_anon_bytes, backend_anon_bytes:$backend_anon_bytes,
        count:$count, count_http_code:$count_http_code, count_dur_ms:$count_dur_ms}' >> "$cpu_buckets_file"
    prev_cpu_ms=$now_t
    prev_eng_cpu=$eng_now
    prev_be_cpu=$be_now
  }

  local stats_raw s_name s_cpup s_memu s_pct_num s_mem_num
  local last_eng_pct_fb=null last_be_pct_fb=null
  local cur_ms cur_elapsed_s tick_elapsed_s tick_sample tick_count tick_http tick_dur
  local tick_eng_cpu tick_be_cpu tick_eng_anon tick_be_anon
  local loop_finished=0
  while true; do
    eng_mem_sample=null
    be_mem_sample=null
    stats_raw=$(m_sample_docker_stats_pair "$target_host" "$be_name")
    while IFS=$'\t' read -r s_name s_cpup s_memu; do
      [ -n "$s_name" ] || continue
      s_pct_num=${s_cpup%%%}
      [[ "$s_pct_num" =~ ^[0-9]+(\.[0-9]+)?$ ]] || s_pct_num=null
      s_mem_num=$(m_parse_mem_bytes "$s_memu")
      if [ "$s_name" = "$target_host" ]; then
        last_eng_pct_fb=$s_pct_num
        eng_mem_sample=$s_mem_num
        if [[ "$eng_mem_sample" =~ ^[0-9]+$ ]]; then
          if [ "$eng_docker_mem_peak_bytes" = null ] || [ "$eng_mem_sample" -gt "$eng_docker_mem_peak_bytes" ]; then
            eng_docker_mem_peak_bytes=$eng_mem_sample
          fi
        fi
      elif [ "$s_name" = "$be_name" ]; then
        last_be_pct_fb=$s_pct_num
        be_mem_sample=$s_mem_num
        if [[ "$be_mem_sample" =~ ^[0-9]+$ ]]; then
          if [ "$be_docker_mem_peak_bytes" = null ] || [ "$be_mem_sample" -gt "$be_docker_mem_peak_bytes" ]; then
            be_docker_mem_peak_bytes=$be_mem_sample
          fi
        fi
      fi
    done <<< "$stats_raw"

    cur_ms=$(now_ms)
    cur_elapsed_s=$(( (cur_ms - start_ms) / 1000 ))
    # Aligned _count + cgroup cpu_usage_usec + anon memory tick every count_interval_s (min 60s).
    if [ "$cur_elapsed_s" -ge "$next_sample_s" ]; then
      tick_elapsed_s=$(awk -v ms="$(( cur_ms - start_ms ))" 'BEGIN{printf "%.3f", ms/1000}')
      tick_eng_cpu=$(m_read_cgroup_cpu_usec "$target_host")
      tick_be_cpu=$(m_read_cgroup_cpu_usec "$be_name")
      tick_eng_anon=$(m_read_cgroup_anon_bytes "$target_host")
      tick_be_anon=$(m_read_cgroup_anon_bytes "$be_name")
      tick_sample=$(m_dataprep_count_probe "$target_url" "$INDEX" "$tick_elapsed_s" true)
      printf '%s\n' "$tick_sample" >> "$count_series_file"
      count_sample_idx=$(( count_sample_idx + 1 ))
      tick_count=$(jq -c '.count // null' <<< "$tick_sample" 2>/dev/null || echo null)
      tick_http=$(jq -c '.http_code // null' <<< "$tick_sample" 2>/dev/null || echo null)
      tick_dur=$(jq -c '.dur_ms // null' <<< "$tick_sample" 2>/dev/null || echo null)
      _record_cpu_bucket "$cur_ms" "$tick_eng_cpu" "$tick_be_cpu" \
        "$last_eng_pct_fb" "$last_be_pct_fb" "$eng_mem_sample" "$be_mem_sample" \
        "$tick_eng_anon" "$tick_be_anon" "$tick_elapsed_s" "$tick_count" "$tick_http" "$tick_dur"
      log "dataprep($label): ingest tick #$count_sample_idx at ${cur_elapsed_s}s: $tick_sample"
      next_sample_s=$(( cur_elapsed_s + count_interval_s ))
    elif [ "$(( (cur_ms - prev_cpu_ms) / 1000 ))" -ge "$cpu_interval_s" ] && [ "$cpu_interval_s" -lt "$count_interval_s" ]; then
      _record_cpu_bucket "$cur_ms" "$(m_read_cgroup_cpu_usec "$target_host")" "$(m_read_cgroup_cpu_usec "$be_name")" \
        "$last_eng_pct_fb" "$last_be_pct_fb" "$eng_mem_sample" "$be_mem_sample" \
        "$(m_read_cgroup_anon_bytes "$target_host")" "$(m_read_cgroup_anon_bytes "$be_name")"
    fi

    log_file=$(find "$be_log_dir" -maxdepth 2 -type f -iname "*${M_EFF_DP_RECIPE}*" 2>/dev/null | sort | tail -n 1 || true)
    if [ -n "$log_file" ] && grep -q 'end of all' "$log_file" 2>/dev/null; then
      loop_finished=1
      break
    fi
    if ! docker inspect -f '{{.State.Running}}' "$be_name" 2>/dev/null | grep -qx true; then
      log "ERROR dataprep($label): backend container exited before 'end of all'"
      loop_finished=1
      break
    fi
    if [ "$cur_elapsed_s" -ge "$M_EFF_DP_TIMEOUT_S" ]; then
      timed_out=true
      cap_ms=$cur_ms
      cap_elapsed_s=$(awk -v ms="$(( cap_ms - start_ms ))" 'BEGIN{printf "%.3f", ms / 1000}')
      log "WARNING dataprep($label): reached wall cap M_DATAPREP_TIMEOUT_S=${M_EFF_DP_TIMEOUT_S}s (elapsed=${cur_elapsed_s}s); stopping ingestion and recording partial run"
      break
    fi
    sleep "$poll_s"
    waited=$(( waited + poll_s ))
  done

  local end_ms end_elapsed_s final_sample final_count final_http final_dur
  local cap_sample cap_count cap_http cap_dur stop_t0 stop_t1
  local eng_anon1 be_anon1
  if [ "$timed_out" = true ] && [ -n "$cap_ms" ]; then
    end_ms=$cap_ms
  else
    end_ms=$(now_ms)
  fi
  elapsed_ms=$(( end_ms - start_ms ))
  end_elapsed_s=$(awk -v ms="$elapsed_ms" 'BEGIN{printf "%.3f", ms / 1000}')
  eng_cpu1=$(m_read_cgroup_cpu_usec "$target_host")
  be_cpu1=$(m_read_cgroup_cpu_usec "$be_name")
  eng_anon1=$(m_read_cgroup_anon_bytes "$target_host")
  be_anon1=$(m_read_cgroup_anon_bytes "$be_name")
  be_cg_json=$(j_read_cgroup_mem "$be_name")
  stats_raw=$(m_sample_docker_stats_pair "$target_host" "$be_name")
  while IFS=$'\t' read -r s_name s_cpup s_memu; do
    [ -n "$s_name" ] || continue
    s_pct_num=${s_cpup%%%}
    [[ "$s_pct_num" =~ ^[0-9]+(\.[0-9]+)?$ ]] || s_pct_num=null
    s_mem_num=$(m_parse_mem_bytes "$s_memu")
    if [ "$s_name" = "$target_host" ]; then
      last_eng_pct_fb=$s_pct_num
      eng_mem_sample=$s_mem_num
      if [[ "$eng_mem_sample" =~ ^[0-9]+$ ]] && { [ "$eng_docker_mem_peak_bytes" = null ] || [ "$eng_mem_sample" -gt "$eng_docker_mem_peak_bytes" ]; }; then
        eng_docker_mem_peak_bytes=$eng_mem_sample
      fi
    elif [ "$s_name" = "$be_name" ]; then
      last_be_pct_fb=$s_pct_num
      be_mem_sample=$s_mem_num
      if [[ "$be_mem_sample" =~ ^[0-9]+$ ]] && { [ "$be_docker_mem_peak_bytes" = null ] || [ "$be_mem_sample" -gt "$be_docker_mem_peak_bytes" ]; }; then
        be_docker_mem_peak_bytes=$be_mem_sample
      fi
    fi
  done <<< "$stats_raw"

  if [ "$timed_out" = true ]; then
    # Record docs at the cap moment (short timeout so writers are stopped promptly),
    # then really stop the recipe/container, abort if it refuses to stop, and record
    # docs again after stop (still no refresh triggered).
    cap_sample=$(m_dataprep_count_probe "$target_url" "$INDEX" "$end_elapsed_s" true 5)
    printf '%s\n' "$cap_sample" >> "$count_series_file"
    cap_count=$(jq -c '.count // null' <<< "$cap_sample" 2>/dev/null || echo null)
    cap_http=$(jq -c '.http_code // null' <<< "$cap_sample" 2>/dev/null || echo null)
    cap_dur=$(jq -c '.dur_ms // null' <<< "$cap_sample" 2>/dev/null || echo null)
    docs_at_cap=$cap_count
    cap_elapsed_s=$end_elapsed_s
    _record_cpu_bucket "$end_ms" "$eng_cpu1" "$be_cpu1" "$last_eng_pct_fb" "$last_be_pct_fb" "$eng_mem_sample" "$be_mem_sample" \
      "$eng_anon1" "$be_anon1" "$end_elapsed_s" "$cap_count" "$cap_http" "$cap_dur"
    log "dataprep($label): cap-moment _count at ${end_elapsed_s}s: $cap_sample"

    stop_t0=$(now_ms)
    stop_method=$(m_dataprep_stop_container "$be_name" "$M_DATAPREP_PORT" "$M_EFF_DP_RECIPE" 10)
    stop_t1=$(now_ms)
    stop_wall_s=$(awk -v ms="$(( stop_t1 - stop_t0 ))" 'BEGIN{printf "%.3f", ms / 1000}')
    stop_elapsed_s=$(awk -v ms="$(( stop_t1 - start_ms ))" 'BEGIN{printf "%.3f", ms / 1000}')
    log "dataprep($label): stopped backend after timeout ($stop_method) in ${stop_wall_s}s"
    if [[ "$stop_method" == *"still_running"* ]]; then
      rm -f -- "$env_file" "$cpu_buckets_file" "$count_series_file"
      die "dataprep($label): backend container $be_name still running after timeout stop ($stop_method); refusing to continue or snapshot"
    fi

    final_sample=$(m_dataprep_count_probe "$target_url" "$INDEX" "$stop_elapsed_s" false 30)
    printf '%s\n' "$final_sample" >> "$count_series_file"
    docs_after_stop=$(jq -c '.count // null' <<< "$final_sample" 2>/dev/null || echo null)
    log "dataprep($label): post-stop _count at ${stop_elapsed_s}s: $final_sample"
  else
    # Final aligned end-of-ingest _count sample (still no refresh triggered).
    final_sample=$(m_dataprep_count_probe "$target_url" "$INDEX" "$end_elapsed_s" false 30)
    printf '%s\n' "$final_sample" >> "$count_series_file"
    final_count=$(jq -c '.count // null' <<< "$final_sample" 2>/dev/null || echo null)
    final_http=$(jq -c '.http_code // null' <<< "$final_sample" 2>/dev/null || echo null)
    final_dur=$(jq -c '.dur_ms // null' <<< "$final_sample" 2>/dev/null || echo null)
    _record_cpu_bucket "$end_ms" "$eng_cpu1" "$be_cpu1" "$last_eng_pct_fb" "$last_be_pct_fb" "$eng_mem_sample" "$be_mem_sample" \
      "$eng_anon1" "$be_anon1" "$end_elapsed_s" "$final_count" "$final_http" "$final_dur"
  fi

  local series_bundle_file="$RUN/.dp-series-bundle-$label.json"
  if ! m_dataprep_build_series_json "$count_interval_s" "$count_series_file" "$cpu_buckets_file" > "$series_bundle_file"; then
    log "ERROR dataprep($label): failed to build series summary JSON"
    printf '{"ingest_counts":null,"cpu_per_min":[],"cores_summary":null,"anon_summary":null}\n' > "$series_bundle_file"
  fi
  rm -f -- "$cpu_buckets_file" "$count_series_file"

  if [[ "$eng_cpu0" =~ ^[0-9]+$ ]] && [[ "$eng_cpu1" =~ ^[0-9]+$ ]] && [ "$eng_cpu1" -ge "$eng_cpu0" ]; then
    eng_cpu_s=$(awk -v d="$(( eng_cpu1 - eng_cpu0 ))" 'BEGIN{printf "%.4f", d / 1000000}')
  fi
  if [[ "$be_cpu0" =~ ^[0-9]+$ ]] && [[ "$be_cpu1" =~ ^[0-9]+$ ]] && [ "$be_cpu1" -ge "$be_cpu0" ]; then
    be_cpu_s=$(awk -v d="$(( be_cpu1 - be_cpu0 ))" 'BEGIN{printf "%.4f", d / 1000000}')
  fi
  if [[ "$eng_cpu_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] && [[ "$be_cpu_s" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    total_cpu_s=$(awk -v e="$eng_cpu_s" -v b="$be_cpu_s" 'BEGIN{printf "%.4f", e + b}')
  fi
  wall_s=$(awk -v ms="$elapsed_ms" 'BEGIN{printf "%.3f", ms / 1000}')
  log_file=$(find "$be_log_dir" -maxdepth 2 -type f -iname "*${M_EFF_DP_RECIPE}*" 2>/dev/null | sort | tail -n 1 || true)
  m_dataprep_parse_log "$log_file" "$out_json" "$wall_s"
  # Early push: the dataprep figures must survive a VM deletion before the final
  # pack. Best effort: a failed or slow upload never changes the run.
  if [ "$PUSH" = 1 ]; then
    m_sync_put "$out_json" "results/${M_SLOT:-$label}/dataprep-summary.json" 10 \
      || log "WARNING: early dataprep summary upload failed for ${M_SLOT:-$label}"
  fi
  local tmp_dp="$out_json.tmp"
  local be_peak_rss be_peak_ok be_peak_err
  be_peak_rss=$(jq -c '.memory_peak_bytes // null' <<< "$be_cg_json" 2>/dev/null || echo null)
  be_peak_ok=$(jq -c '.memory_peak_readable // false' <<< "$be_cg_json" 2>/dev/null || echo false)
  be_peak_err=$(jq -c '.memory_peak_error // null' <<< "$be_cg_json" 2>/dev/null || echo null)
  if ! jq -c \
    --argjson sync_wall_s "$sync_wall_s" \
    --argjson timed_out "$timed_out" \
    --argjson cap_elapsed_s "$cap_elapsed_s" \
    --argjson docs_at_cap "$docs_at_cap" \
    --argjson docs_after_stop "$docs_after_stop" \
    --argjson stop_elapsed_s "$stop_elapsed_s" \
    --argjson stop_wall_s "$stop_wall_s" \
    --arg stop_method "$stop_method" \
    --argjson engine_cpu_s "$eng_cpu_s" \
    --argjson backend_cpu_s "$be_cpu_s" \
    --argjson total_cpu_s "$total_cpu_s" \
    --argjson backend_memory_peak_bytes "$be_peak_rss" \
    --argjson backend_memory_peak_readable "$be_peak_ok" \
    --argjson backend_memory_peak_error "$be_peak_err" \
    --argjson backend_docker_mem_peak_bytes "$be_docker_mem_peak_bytes" \
    --argjson engine_docker_mem_peak_bytes "$eng_docker_mem_peak_bytes" \
    --slurpfile series_bundle "$series_bundle_file" \
    --arg cpu_per_min_source "$cpu_source" \
    --arg recipe_sha "$recipe_index_settings_sha256" \
    '. + {
      sync_wall_s: $sync_wall_s,
      timed_out: $timed_out,
      cap_elapsed_s: $cap_elapsed_s,
      docs_at_cap: $docs_at_cap,
      docs_after_stop: $docs_after_stop,
      stop_elapsed_s: $stop_elapsed_s,
      stop_wall_s: $stop_wall_s,
      stop_method: (if $stop_method == "null" or $stop_method == "" then null else $stop_method end),
      engine_cpu_s: $engine_cpu_s,
      backend_cpu_s: $backend_cpu_s,
      total_cpu_s: $total_cpu_s,
      backend_memory_peak_bytes: $backend_memory_peak_bytes,
      backend_memory_peak_readable: $backend_memory_peak_readable,
      backend_memory_peak_error: $backend_memory_peak_error,
      backend_docker_mem_peak_bytes: $backend_docker_mem_peak_bytes,
      engine_docker_mem_peak_bytes: $engine_docker_mem_peak_bytes,
      ingest_counts: $series_bundle[0].ingest_counts,
      cpu_per_min: $series_bundle[0].cpu_per_min,
      cores_summary: $series_bundle[0].cores_summary,
      anon_summary: $series_bundle[0].anon_summary,
      cpu_per_min_source: $cpu_per_min_source,
      recipe_index_settings_sha256: (if $recipe_sha == "null" or $recipe_sha == "" then null else $recipe_sha end)
    }' "$out_json" > "$tmp_dp"; then
    rm -f -- "$tmp_dp" "$series_bundle_file"
    die "dataprep($label): failed to merge series/CPU metrics into $out_json"
  fi
  mv -f -- "$tmp_dp" "$out_json"
  rm -f -- "$series_bundle_file"
  if [ "$be_peak_ok" != true ]; then
    log "ERROR dataprep($label): backend memory.peak unreadable (error=$be_peak_err, docker_stats_peak_bytes=$be_docker_mem_peak_bytes)"
  fi

  # Keep value-free summary counts only; remove raw log, env file & staged input/project copies.
  docker rm -f "$be_name" >/dev/null 2>&1 || true
  rm -f -- "$env_file"
  rm -rf -- "$be_log_dir" "$staged_projects_dir" "$staged_upload_dir"
  log "dataprep($label): finished in ${wall_s}s ($(jq -c '{inserted_chunks,inserted_lines,retried_chunks,failed_subchunks,http_429_count,item_errors,ooops_count,connection_timeouts,completed,succeeded,backend_cpu_s,backend_memory_peak_bytes,backend_docker_mem_peak_bytes,engine_docker_mem_peak_bytes,cpu_per_min_source}' "$out_json"))"
}

m_build_one_engine() {
  local label=$1 kind=$2 image_override=${3:-}
  local name vol port cpuset snap_subdir snap_name base_path
  local saved_surch_image=$SURCH_IMAGE saved_surch_volume=$SURCH_VOLUME
  local -a saved_surch_manifest_env=("${SURCH_MANIFEST_ENV[@]+"${SURCH_MANIFEST_ENV[@]}"}")
  local cpu0=null cpu1=null cpu_s=null cpu_s_per_doc=null cpu_s_per_1m_docs=null cg_json disk_bytes=null
  local disk_stats_json='{}' disk_file_count=null disk_unique_inodes=null
  local engine_cpu_s=null backend_cpu_s=null total_cpu_s=null total_cpu_s_per_doc=null
  local eng_docker_peak=null ingest_counts_json=null cpu_per_min_json='[]' cpu_per_min_source=null
  local cores_summary_json=null anon_summary_json=null dp_timed_out=false
  local dp_cap_elapsed_s=null dp_docs_at_cap=null dp_docs_after_stop=null
  local dp_stop_elapsed_s=null dp_stop_wall_s=null dp_stop_method=null
  local peak_rss_ok=true peak_rss_failures_json='[]' surch_logs_file=null
  local bulk_file bulk_ok=false bulk_verdict=FAIL bulk_fail_reasons_json='[]'
  local docs=null docs_s=null wall_s=null refresh_s=null flush_s=null item_err=null hard_fail=null errs=null
  local barrier_wall_s=null visible_durable_s=null settings_at_start_json=null
  local http_429_count=null retried_chunks=null failed_subchunks=null inserted_chunks=null inserted_lines=null
  local data_loss_docs=null data_loss_pct=null dedup_docs=null recipe_log_wall_s=null sync_wall_s=null
  local ooops_count=null connection_timeouts=null segment_count=null
  local peak_rss_bytes=null fits_10gi_pod=null count_match=null eff_expected=null
  local snap_wall_s=null snap_bytes=null img_tag
  local eff_load_settings eff_restore_settings="" eff_heap_json=null
  local observed_settings_json=null settings_source=harness_override recipe_index_settings_sha256=null
  local wall_scope=bulk_loader cpu_scope=build_engine_only
  local loader_mode=single-thread restore_settings_s=null
  local dp_meta_json='{}'

  m_compute_build_resources
  if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    # Gate-0.2 (arbitrage swarm) : sur une passe comparée, M_EXPECTED_DOCS est
    # obligatoire. La valeur effective (M_EXPECTED_DOCS, replis
    # M_DATAPREP_EXPECT_COUNT / EXPECT_COUNT explicite) est résolue et exigée
    # AVANT tout lancement moteur/dataprep ; sans elle on refuse de partir.
    eff_expected=$(m_dataprep_resolve_expected) \
      || die "build-$label: M_EXPECTED_DOCS is required for dataprep builds on a compared pass (no effective expected count configured: set M_EXPECTED_DOCS=29357141, or M_DATAPREP_EXPECT_COUNT, or an explicit EXPECT_COUNT); refusing to launch dataprep"
  fi
  if [ "$kind" = es ]; then
    eff_load_settings=$M_EFF_ES_LOAD_SETTINGS
    eff_restore_settings=$M_EFF_ES_RESTORE_SETTINGS
    eff_heap_json=$(jq -nc --arg h "$M_EFF_BUILD_ES_HEAP" '$h')
  else
    eff_load_settings=$M_EFF_SURCH_LOAD_SETTINGS
    eff_restore_settings=""
  fi

  snap_subdir=$(m_engine_snap_subdir "$label")
  snap_name="${M_SNAP_NAME_PREFIX}-${snap_subdir}"
  base_path=$(m_engine_snap_base_path "$label" build)
  phase "build-$label"

  if [ "$kind" = es ]; then
    name=$ES_NAME; vol=$ES_VOLUME; port=$ES_PORT; cpuset=$CPUSET_ES; img_tag=$ES_IMAGE
  else
    name=$SURCH_NAME; port=$SURCH_PORT; cpuset=$CPUSET_SURCH
    if [ "$label" = surch-baseline ]; then
      vol=${SURCH_VOLUME}-baseline
      SURCH_VOLUME=$vol
    elif [[ "$label" =~ ^surch-(w1|w8|w30)$ ]]; then
      vol=${SURCH_VOLUME}-${BASH_REMATCH[1]}
      SURCH_VOLUME=$vol
    else
      vol=$SURCH_VOLUME
    fi
    if [ -n "$image_override" ]; then SURCH_IMAGE=$image_override; fi
    img_tag=$SURCH_IMAGE
  fi

  if [ "$DRY" = "1" ]; then
    if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
      log "DRY m_build_one_engine: slot=${M_SLOT:-?} engine=$label ($img_tag) method=dataprep backend=$M_EFF_DP_IMAGE connector=$M_EFF_DP_CONNECTOR input_prefix=$M_EFF_DP_INPUT_PREFIX cpus=$M_EFF_BUILD_CPUS mem=$M_EFF_BUILD_MEM heap=$([ "$kind" = es ] && echo "$M_EFF_BUILD_ES_HEAP" || echo n/a) CHUNK_SIZE=$M_EFF_DP_CHUNK_SIZE ES_THREADS=$M_EFF_DP_ES_THREADS RECIPE_THREADS=$M_EFF_DP_RECIPE_THREADS RECIPE_QUEUE=$M_EFF_DP_RECIPE_QUEUE ES_CHUNK=$M_EFF_DP_ES_CHUNK -> snapshot s3://.../$base_path ($snap_name) -> snap/parts/${M_SLOT:-$label}.json"
    else
      log "DRY m_build_one_engine: slot=${M_SLOT:-?} engine=$label ($img_tag) method=bulk cpus=$M_EFF_BUILD_CPUS mem=$M_EFF_BUILD_MEM heap=$([ "$kind" = es ] && echo "$M_EFF_BUILD_ES_HEAP" || echo n/a) loader=${M_EFF_BUILD_WORKERS}wx${M_EFF_BUILD_CONCURRENCY}x${M_EFF_BUILD_DOCS}(maxB=$M_EFF_BUILD_MAX_BYTES) ingest -> snapshot s3://.../$base_path ($snap_name) -> snap/parts/${M_SLOT:-$label}.json"
    fi
    m_snap_guard_write "$label" "$snap_subdir" "$snap_name" "$base_path" 0
    SURCH_IMAGE=$saved_surch_image; SURCH_VOLUME=$saved_surch_volume
    return 0
  fi

  # Fail fast before spending build time if the target snapshot repo belongs to another prefix.
  m_snap_guard_write "$label" "$snap_subdir" "$snap_name" "$base_path" 0

  stop_all_engines
  local -a build_limits=()
  if [ "$M_EFF_BUILD_CPUS" = uncapped ]; then
    build_limits=(--uncapped --log-driver=json-file --log-opt max-size=20m --log-opt max-file=2)
  else
    build_limits=(--cpus="$M_EFF_BUILD_CPUS" --log-driver=json-file --log-opt max-size=20m --log-opt max-file=2)
  fi

  if [ "$kind" = es ]; then
    es_prepare_s3_keystore "${ES_NAME}-config"
    docker volume create "$vol" >/dev/null
    transition_begin start "$name" "build-$label"
    es_docker_run "$M_EFF_BUILD_MEM" "$M_EFF_BUILD_ES_HEAP" "${build_limits[@]}"
    wait_http "$ES_URL" "$name" 300
    transition_end start "$name"
  else
    prepare_surch_volume "$vol"
    m_surch_strip_memory_limit_env
    if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
      m_surch_ensure_dataprep_rust_log
    fi
    transition_begin start "$name" "build-$label"
    surch_docker_run "$name" "$vol" "$port" "$cpuset" "$M_EFF_BUILD_MEM" "${build_limits[@]}"
    wait_http "http://127.0.0.1:$port" "$name" 300
    transition_end start "$name"
    c_index_state "build-$label" "$name" fresh
  fi

  local engine_url
  if [ "$kind" = es ]; then engine_url=$ES_URL; else engine_url="http://127.0.0.1:$port"; fi

  cpu0=$(m_read_cgroup_cpu_usec "$name")
  if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    loader_mode=dataprep
    wall_scope=recipe_trigger_to_poll_end
    cpu_scope=recipe_run_engine_only
    settings_source=engine_readback
    local dp_file="$OUT/dataprep-$label.json"
    # Arbitrage swarm 28/12 (15:53:30Z) point 3 : réglages effectifs capturés au
    # lancement de la passe dataprep comparée — réponse BRUTE du GET _settings
    # consignée telle quelle dans le reçu (champ settings_at_start), y compris null
    # si le moteur ne rend rien (ex. index pas encore créé sur volume frais) ;
    # aucune valeur inventée.
    settings_at_start_json=$(m_read_index_settings_raw "$engine_url" "$INDEX")
    m_dataprep_run "$label" "$name" "$engine_url" "$dp_file"
    wall_s=$(jq -c '.wall_s // null' "$dp_file" 2>/dev/null || echo null)
    recipe_log_wall_s=$(jq -c '.recipe_log_wall_s // null' "$dp_file" 2>/dev/null || echo null)
    sync_wall_s=$(jq -c '.sync_wall_s // null' "$dp_file" 2>/dev/null || echo null)
    engine_cpu_s=$(jq -c '.engine_cpu_s // null' "$dp_file" 2>/dev/null || echo null)
    backend_cpu_s=$(jq -c '.backend_cpu_s // null' "$dp_file" 2>/dev/null || echo null)
    total_cpu_s=$(jq -c '.total_cpu_s // null' "$dp_file" 2>/dev/null || echo null)
    inserted_chunks=$(jq -c '.inserted_chunks // 0' "$dp_file" 2>/dev/null || echo 0)
    inserted_lines=$(jq -c '.inserted_lines // 0' "$dp_file" 2>/dev/null || echo 0)
    retried_chunks=$(jq -c '.retried_chunks // 0' "$dp_file" 2>/dev/null || echo 0)
    failed_subchunks=$(jq -c '.failed_subchunks // 0' "$dp_file" 2>/dev/null || echo 0)
    item_err=$(jq -c '.item_errors // 0' "$dp_file" 2>/dev/null || echo 0)
    hard_fail=0
    http_429_count=$(jq -c '.http_429_count // 0' "$dp_file" 2>/dev/null || echo 0)
    ooops_count=$(jq -c '.ooops_count // 0' "$dp_file" 2>/dev/null || echo 0)
    connection_timeouts=$(jq -c '.connection_timeouts // 0' "$dp_file" 2>/dev/null || echo 0)
    recipe_index_settings_sha256=$(jq -r '.recipe_index_settings_sha256 // empty' "$dp_file" 2>/dev/null || true)
    [ -n "$recipe_index_settings_sha256" ] || recipe_index_settings_sha256=null
    errs=$(( ${item_err:-0} + ${ooops_count:-0} ))
    local dp_completed
    dp_completed=$(jq -r '.completed // false' "$dp_file" 2>/dev/null || echo false)
    dp_timed_out=$(jq -r '.timed_out // false' "$dp_file" 2>/dev/null || echo false)
    dp_cap_elapsed_s=$(jq -c '.cap_elapsed_s // null' "$dp_file" 2>/dev/null || echo null)
    dp_docs_at_cap=$(jq -c '.docs_at_cap // null' "$dp_file" 2>/dev/null || echo null)
    dp_docs_after_stop=$(jq -c '.docs_after_stop // null' "$dp_file" 2>/dev/null || echo null)
    dp_stop_elapsed_s=$(jq -c '.stop_elapsed_s // null' "$dp_file" 2>/dev/null || echo null)
    dp_stop_wall_s=$(jq -c '.stop_wall_s // null' "$dp_file" 2>/dev/null || echo null)
    dp_stop_method=$(jq -r '.stop_method // empty' "$dp_file" 2>/dev/null || true)
    # Defense in depth: never refresh, count, or snapshot while dataprep backend is still running.
    if docker inspect -f '{{.State.Running}}' "$NET-dataprep-$label" 2>/dev/null | grep -qx true; then
      die "build-$label: dataprep container $NET-dataprep-$label is still running after m_dataprep_run; refusing to refresh or snapshot"
    fi
    local be_peak_rss be_peak_ok be_peak_err be_docker_peak
    be_peak_rss=$(jq -c '.backend_memory_peak_bytes // null' "$dp_file" 2>/dev/null || echo null)
    be_peak_ok=$(jq -c '.backend_memory_peak_readable // false' "$dp_file" 2>/dev/null || echo false)
    be_peak_err=$(jq -c '.backend_memory_peak_error // null' "$dp_file" 2>/dev/null || echo null)
    be_docker_peak=$(jq -c '.backend_docker_mem_peak_bytes // null' "$dp_file" 2>/dev/null || echo null)
    eng_docker_peak=$(jq -c '.engine_docker_mem_peak_bytes // null' "$dp_file" 2>/dev/null || echo null)
    ingest_counts_json=$(jq -c '.ingest_counts // null' "$dp_file" 2>/dev/null || echo null)
    cpu_per_min_json=$(jq -c '.cpu_per_min // []' "$dp_file" 2>/dev/null || echo '[]')
    cores_summary_json=$(jq -c '.cores_summary // null' "$dp_file" 2>/dev/null || echo null)
    anon_summary_json=$(jq -c '.anon_summary // null' "$dp_file" 2>/dev/null || echo null)
    cpu_per_min_source=$(jq -r '.cpu_per_min_source // "unavailable"' "$dp_file" 2>/dev/null || echo unavailable)

    # Read actual index settings from the engine (never assume recipe YAML or hardcode values).
    observed_settings_json=$(m_read_index_settings "$engine_url" "$INDEX")

    # Barrière « visible ET durable » (arbitrage swarm 28/12 15:53:30Z) : UN SEUL timer
    # continu br0→br1, démarré avant le premier appel de barrière et arrêté à la
    # réception du _count final. La durée de barrière est ainsi mesurée d'un seul
    # tenant, jamais additionnée depuis refresh_s/flush_s — ceux-ci restent mesurés
    # séparément comme aujourd'hui et publiés à côté. ES : _refresh puis _flush
    # (ordre inchangé) ; surch : _refresh seul. Le compte décisif est lu APRÈS la
    # barrière ; le temps visible+durable n'est publié qu'avec ce compte post-barrière
    # lisible (le verdict existant tranche via count_mismatch si ≠ attendu — aucun
    # second verdict créé ici).
    local br0 br1 rf0 rf1 fl0 fl1
    br0=$(now_ms)
    rf0=$(now_ms)
    timeout 300 curl -sS -o /dev/null -XPOST "$engine_url/$INDEX/_refresh" || log "WARNING: $label _refresh returned non-zero"
    rf1=$(now_ms)
    refresh_s=$(awk -v d="$(( rf1 - rf0 ))" 'BEGIN{printf "%.3f", d / 1000}')

    if [ "$kind" = es ]; then
      fl0=$(now_ms)
      timeout 300 curl -sS -o /dev/null -XPOST "$engine_url/$INDEX/_flush" || log "WARNING: ES _flush returned non-zero before snapshot"
      fl1=$(now_ms)
      flush_s=$(awk -v d="$(( fl1 - fl0 ))" 'BEGIN{printf "%.3f", d / 1000}')
    fi

    docs=$(count_of "$engine_url" "$INDEX" || echo null)
    br1=$(now_ms)
    [[ "$docs" =~ ^[0-9]+$ ]] || docs=null
    barrier_wall_s=$(awk -v d="$(( br1 - br0 ))" 'BEGIN{printf "%.3f", d / 1000}')
    if [ "$docs" != null ]; then
      visible_durable_s=$(m_visible_durable_s "$wall_s" "$barrier_wall_s")
    fi
    record_count "$kind" "build-$label" "$engine_url" "$INDEX"
    if [ "$kind" = es ]; then
      segment_count=$(m_dataprep_segment_count "$engine_url" "$INDEX")
    fi
    if [ "$docs" != null ] && [ "$wall_s" != null ] && awk -v w="$wall_s" 'BEGIN{exit !(w > 0)}'; then
      docs_s=$(awk -v n="$docs" -v w="$wall_s" 'BEGIN{printf "%.1f", n / w}')
    fi
    # eff_expected a été résolu et exigé avant le lancement du dataprep (gate-0.2,
    # m_dataprep_resolve_expected) : il est toujours défini sur cette branche.
    # Dataprep lot-B gate: require completion, 0 item_errors, 0 failed_subchunks,
    # docs > 0, and exact _count == expected. inserted_lines - docs_visibles (réécritures
    # dédupliquées par _id) est rapporté en dedup_docs informatif (borné >= 0), jamais une
    # raison d'échec ; seule l'anomalie inverse (docs_visibles > inserted_lines) reste
    # data_loss_docs_negative.
    local dp_verdict_json
    dp_verdict_json=$(m_dataprep_eval_bulk_verdict "$dp_completed" "${item_err:-0}" "${failed_subchunks:-0}" "$docs" "${inserted_lines:-0}" "${eff_expected:-null}" "$dp_timed_out")
    bulk_ok=$(jq -r '.bulk_ok' <<< "$dp_verdict_json")
    bulk_verdict=$(jq -r '.verdict' <<< "$dp_verdict_json")
    data_loss_docs=$(jq -c '.data_loss_docs' <<< "$dp_verdict_json")
    data_loss_pct=$(jq -c '.data_loss_pct' <<< "$dp_verdict_json")
    dedup_docs=$(jq -c '.dedup_docs' <<< "$dp_verdict_json")
    count_match=$(jq -c '.count_match' <<< "$dp_verdict_json")
    bulk_fail_reasons_json=$(jq -c '.fail_reasons' <<< "$dp_verdict_json")
    if [ "$bulk_ok" != true ]; then
      log "ERROR build-$label: builder verdict=FAIL (bulk_ok=false) docs=$docs expected=${eff_expected:-null} data_loss_docs=$data_loss_docs failed_subchunks=${failed_subchunks:-0} reasons=$(jq -c '.' <<< "$bulk_fail_reasons_json")"
    else
      log "build-$label: builder verdict=PASS (bulk_ok=true) docs=$docs expected=${eff_expected:-null} data_loss_docs=$data_loss_docs failed_subchunks=${failed_subchunks:-0}"
    fi
    dp_meta_json=$(jq -nc \
      --arg build_method dataprep \
      --arg dataprep_backend_image "$M_EFF_DP_IMAGE" \
      --arg dataprep_connector "$M_EFF_DP_CONNECTOR" \
      --arg dataprep_input_prefix "$M_EFF_DP_INPUT_PREFIX" \
      --arg dataprep_bucket "$M_EFF_DP_BUCKET" \
      --arg dataprep_recipe "$M_EFF_DP_RECIPE" \
      --argjson chunk_size "$M_EFF_DP_CHUNK_SIZE" \
      --argjson es_threads "$M_EFF_DP_ES_THREADS" \
      --argjson recipe_threads "$M_EFF_DP_RECIPE_THREADS" \
      --argjson recipe_queue "$M_EFF_DP_RECIPE_QUEUE" \
      --argjson es_chunk "$M_EFF_DP_ES_CHUNK" \
      --argjson es_max_tries "$M_EFF_DP_ES_MAX_TRIES" \
      --argjson flush_s "$flush_s" \
      --argjson barrier_wall_s "$barrier_wall_s" \
      --argjson visible_durable_s "$visible_durable_s" \
      --argjson settings_at_start "$settings_at_start_json" \
      --argjson recipe_log_wall_s "$recipe_log_wall_s" \
      --argjson sync_wall_s "$sync_wall_s" \
      --argjson timed_out "$dp_timed_out" \
      --argjson cap_elapsed_s "$dp_cap_elapsed_s" \
      --argjson docs_at_cap "$dp_docs_at_cap" \
      --argjson docs_after_stop "$dp_docs_after_stop" \
      --argjson stop_elapsed_s "$dp_stop_elapsed_s" \
      --argjson stop_wall_s "$dp_stop_wall_s" \
      --arg stop_method "$dp_stop_method" \
      --argjson inserted_chunks "${inserted_chunks:-0}" \
      --argjson inserted_lines "${inserted_lines:-0}" \
      --argjson http_429_count "${http_429_count:-0}" \
      --argjson retried_chunks "${retried_chunks:-0}" \
      --argjson failed_subchunks "${failed_subchunks:-0}" \
      --argjson data_loss_docs "$data_loss_docs" \
      --argjson data_loss_pct "$data_loss_pct" \
      --argjson dedup_docs "$dedup_docs" \
      --argjson ooops_count "${ooops_count:-0}" \
      --argjson connection_timeouts "${connection_timeouts:-0}" \
      --argjson segment_count "$segment_count" \
      --argjson count_match "${count_match:-null}" \
      --argjson backend_memory_peak_bytes "$be_peak_rss" \
      --argjson backend_memory_peak_readable "$be_peak_ok" \
      --argjson backend_memory_peak_error "$be_peak_err" \
      --argjson backend_docker_mem_peak_bytes "$be_docker_peak" \
      --argjson engine_docker_mem_peak_bytes "$eng_docker_peak" \
      --argjson ingest_counts "$ingest_counts_json" \
      --argjson cpu_per_min "$cpu_per_min_json" \
      --argjson cores_summary "$cores_summary_json" \
      --argjson anon_summary "$anon_summary_json" \
      --arg cpu_per_min_source "$cpu_per_min_source" \
      --arg recipe_sha "$recipe_index_settings_sha256" \
      '{build_method:$build_method, dataprep_backend_image:$dataprep_backend_image,
        dataprep_connector:$dataprep_connector, dataprep_input_prefix:$dataprep_input_prefix,
        dataprep_bucket:$dataprep_bucket, dataprep_recipe:$dataprep_recipe, chunk_size:$chunk_size,
        es_threads:$es_threads, recipe_threads:$recipe_threads,
        recipe_queue:$recipe_queue, es_chunk:$es_chunk, es_max_tries:$es_max_tries,
        flush_s:$flush_s, barrier_wall_s:$barrier_wall_s, visible_durable_s:$visible_durable_s,
        settings_at_start:$settings_at_start, recipe_log_wall_s:$recipe_log_wall_s, sync_wall_s:$sync_wall_s,
        timed_out:$timed_out,
        cap_elapsed_s:$cap_elapsed_s,
        docs_at_cap:$docs_at_cap,
        docs_after_stop:$docs_after_stop,
        stop_elapsed_s:$stop_elapsed_s,
        stop_wall_s:$stop_wall_s,
        stop_method:(if $stop_method == "" then null else $stop_method end),
        inserted_chunks:$inserted_chunks, inserted_lines:$inserted_lines,
        http_429_count:$http_429_count, retried_chunks:$retried_chunks,
        failed_subchunks:$failed_subchunks, data_loss_docs:$data_loss_docs,
        data_loss_pct:$data_loss_pct, dedup_docs:$dedup_docs, ooops_count:$ooops_count,
        connection_timeouts:$connection_timeouts, segment_count:$segment_count,
        count_match:$count_match,
        backend_memory_peak_bytes:$backend_memory_peak_bytes,
        backend_memory_peak_readable:$backend_memory_peak_readable,
        backend_memory_peak_error:$backend_memory_peak_error,
        backend_docker_mem_peak_bytes:$backend_docker_mem_peak_bytes,
        engine_docker_mem_peak_bytes:$engine_docker_mem_peak_bytes,
        ingest_counts:$ingest_counts,
        cpu_per_min:$cpu_per_min,
        cores_summary:$cores_summary,
        anon_summary:$anon_summary,
        cpu_per_min_source:$cpu_per_min_source,
        recipe_index_settings_sha256:(if $recipe_sha == "null" or $recipe_sha == "" then null else $recipe_sha end)}')
  else
    eff_expected=$EXPECT_COUNT
    if [ "$kind" = es ]; then
      DOCS="$M_EFF_BUILD_DOCS" CONCURRENCY="$M_EFF_BUILD_CONCURRENCY" \
        INGEST_WORKERS="$M_EFF_BUILD_WORKERS" INGEST_MAX_BYTES="$M_EFF_BUILD_MAX_BYTES" \
        INGEST_SETTINGS_OVERRIDE="$eff_load_settings" \
        INGEST_RESTORE_SETTINGS="$eff_restore_settings" \
        ingest_engine es "$ES_URL"
      bulk_file=$OUT/bulk-es.json
      # Flush translog and segments cleanly after restoring serving settings, before snapshot freeze.
      local fl0 fl1
      fl0=$(now_ms)
      timeout 300 curl -fsS -XPOST "$ES_URL/$INDEX/_flush" >/dev/null || log "WARNING: ES _flush returned non-zero before snapshot"
      fl1=$(now_ms)
      flush_s=$(awk -v d="$(( fl1 - fl0 ))" 'BEGIN{printf "%.3f", d / 1000}')
      record_count es "build-$label" "$ES_URL" "$INDEX"
    else
      DOCS="$M_EFF_BUILD_DOCS" CONCURRENCY="$M_EFF_BUILD_CONCURRENCY" \
        INGEST_WORKERS="$M_EFF_BUILD_WORKERS" INGEST_MAX_BYTES="$M_EFF_BUILD_MAX_BYTES" \
        INGEST_SETTINGS_OVERRIDE="$eff_load_settings" \
        INGEST_RESTORE_SETTINGS="" \
        ingest_engine surch "http://127.0.0.1:$port"
      [ -f "$OUT/bulk-surch.json" ] && mv -f -- "$OUT/bulk-surch.json" "$OUT/bulk-$label.json"
      bulk_file=$OUT/bulk-$label.json
      record_count surch "build-$label" "http://127.0.0.1:$port" "$INDEX"
    fi
    observed_settings_json=$(m_read_index_settings "$engine_url" "$INDEX")
    if [ "$kind" = es ]; then
      segment_count=$(m_dataprep_segment_count "$engine_url" "$INDEX")
    fi
    if [ -s "$bulk_file" ]; then
      bulk_ok=$(jq -r '.ok // false' "$bulk_file" 2>/dev/null || echo false)
      docs=$(jq -c '.docs // null' "$bulk_file" 2>/dev/null || echo null)
      docs_s=$(jq -c '.docs_per_s // null' "$bulk_file" 2>/dev/null || echo null)
      wall_s=$(jq -c '.wall_s // null' "$bulk_file" 2>/dev/null || echo null)
      refresh_s=$(jq -c '.refresh_s // null' "$bulk_file" 2>/dev/null || echo null)
      restore_settings_s=$(jq -c '.restore_settings_s // null' "$bulk_file" 2>/dev/null || echo null)
      loader_mode=$(jq -r '.loader_mode // "single-thread"' "$bulk_file" 2>/dev/null || echo single-thread)
      item_err=$(jq -c '.item_errors // 0' "$bulk_file" 2>/dev/null || echo 0)
      hard_fail=$(jq -c '.hard_failures // 0' "$bulk_file" 2>/dev/null || echo 0)
      errs=$(( ${item_err:-0} + ${hard_fail:-0} ))
    fi
    if [ "$docs" != null ] && [[ "$eff_expected" =~ ^[0-9]+$ ]] && [ "$eff_expected" -gt 0 ]; then
      if [ "$docs" -eq "$eff_expected" ]; then count_match=true; else count_match=false; fi
    fi
    if [ "$bulk_ok" = true ]; then
      bulk_verdict=PASS
      bulk_fail_reasons_json='[]'
    else
      bulk_verdict=FAIL
      bulk_fail_reasons_json='["bulk_failed"]'
    fi
    dp_meta_json=$(jq -nc --arg build_method bulk --argjson flush_s "$flush_s" \
      --argjson segment_count "$segment_count" --argjson count_match "${count_match:-null}" \
      '{build_method:$build_method, flush_s:$flush_s, segment_count:$segment_count, count_match:$count_match}')
  fi
  cpu1=$(m_read_cgroup_cpu_usec "$name")
  cg_json=$(j_read_cgroup_mem "$name")
  peak_rss_bytes=$(jq -c '.memory_peak_bytes // null' <<< "$cg_json" 2>/dev/null || echo null)
  local eng_peak_ok eng_peak_err
  eng_peak_ok=$(jq -r '.memory_peak_readable // false' <<< "$cg_json" 2>/dev/null || echo false)
  eng_peak_err=$(jq -r '.memory_peak_error // "unknown"' <<< "$cg_json" 2>/dev/null || echo unknown)
  local -a peak_failures=()
  if [ "$eng_peak_ok" != true ]; then
    peak_rss_ok=false
    peak_failures+=("engine:$eng_peak_err")
    log "ERROR build-$label: engine memory.peak unreadable for $name (error=$eng_peak_err, docker_stats_peak_bytes=$eng_docker_peak)"
  fi
  if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    if [ "${be_peak_ok:-false}" != true ]; then
      peak_rss_ok=false
      peak_failures+=("backend:${be_peak_err:-unknown}")
      log "ERROR build-$label: dataprep-backend memory.peak unreadable (error=${be_peak_err:-unknown}, docker_stats_peak_bytes=${be_docker_peak:-null})"
    fi
  fi
  if [ "${#peak_failures[@]}" -gt 0 ]; then
    peak_rss_failures_json=$(printf '%s\n' "${peak_failures[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')
    if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
      log "ERROR build-$label: peak RSS unreadable (${peak_failures[*]}) — failing loudly (J_MARKER=PARTIAL)"
      J_MARKER=PARTIAL
      if [ "${M_REQUIRE_PEAK_RSS:-0}" = "1" ]; then
        SURCH_IMAGE=$saved_surch_image; SURCH_VOLUME=$saved_surch_volume
        SURCH_MANIFEST_ENV=("${saved_surch_manifest_env[@]+"${saved_surch_manifest_env[@]}"}")
        die "build-$label: peak RSS unreadable (${peak_failures[*]})"
      fi
    fi
  fi
  if [[ "$peak_rss_bytes" =~ ^[0-9]+$ ]]; then
    if [ "$peak_rss_bytes" -le 10737418240 ]; then fits_10gi_pod=true; else fits_10gi_pod=false; fi
  fi
  disk_stats_json=$(m_index_disk_stats "$name" "$kind" "$vol")
  disk_bytes=$(jq -r '.disk_bytes // "null"' <<< "$disk_stats_json" 2>/dev/null || echo null)
  disk_file_count=$(jq -r '.disk_file_count // "null"' <<< "$disk_stats_json" 2>/dev/null || echo null)
  disk_unique_inodes=$(jq -r '.disk_unique_inodes // "null"' <<< "$disk_stats_json" 2>/dev/null || echo null)

  if [ "$kind" = surch ] && [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    surch_logs_file="surch-logs-$label.json"
    m_capture_surch_logs "$name" "$label" "$OUT/$surch_logs_file"
  fi

  local load_settings_json restored_settings_json=null
  if [ "$M_EFF_BUILD_METHOD" = dataprep ]; then
    load_settings_json=$observed_settings_json
    restored_settings_json=null
  else
    load_settings_json=$(jq -c '.' <<< "$eff_load_settings" 2>/dev/null || echo 'null')
    if [ -n "$eff_restore_settings" ]; then
      restored_settings_json=$(jq -c '.' <<< "$eff_restore_settings" 2>/dev/null || echo 'null')
    fi
  fi

  if [ "$M_EFF_BUILD_METHOD" = dataprep ] && [[ "$engine_cpu_s" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    # Use the exact [trigger, poll_end] engine CPU window matching wall_s and backend_cpu_s.
    cpu_s=$engine_cpu_s
  elif [[ "$cpu0" =~ ^[0-9]+$ ]] && [[ "$cpu1" =~ ^[0-9]+$ ]] && [ "$cpu1" -ge "$cpu0" ]; then
    cpu_s=$(awk -v d="$(( cpu1 - cpu0 ))" 'BEGIN{printf "%.4f", d / 1000000}')
    engine_cpu_s=$cpu_s
  fi
  if [[ "$cpu_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] && [[ "$docs" =~ ^[1-9][0-9]*$ ]]; then
    cpu_s_per_doc=$(awk -v c="$cpu_s" -v n="$docs" 'BEGIN{printf "%.8f", c / n}')
    cpu_s_per_1m_docs=$(awk -v c="$cpu_s" -v n="$docs" 'BEGIN{printf "%.2f", (c / n) * 1000000}')
  fi
  if [[ "$total_cpu_s" =~ ^[0-9]+(\.[0-9]+)?$ ]] && [[ "$docs" =~ ^[1-9][0-9]*$ ]]; then
    total_cpu_s_per_doc=$(awk -v c="$total_cpu_s" -v n="$docs" 'BEGIN{printf "%.8f", c / n}')
  fi

  # Snapshot to S3 under <S3_PREFIX>/snap/<snap_subdir> (guard + owner marker before write).
  m_snap_guard_write "$label" "$snap_subdir" "$snap_name" "$base_path" 1
  SNAP_NAME=$snap_name
  S3_SNAP_PATH=$base_path
  if [ "$kind" = es ]; then
    snapshot_es "$snap_name" "$base_path"
  else
    snapshot_surch
  fi
  if [ -s "$OUT/snapshot-timing.json" ]; then
    snap_wall_s=$(jq -c '.wall_s // null' "$OUT/snapshot-timing.json" 2>/dev/null || echo null)
    snap_bytes=$(jq -c '.bytes // null' "$OUT/snapshot-timing.json" 2>/dev/null || echo null)
  fi

  local slot_id=${M_SLOT:-$label} display_label=
  case "$label" in
    surch-candidate) display_label=${M_CAND_LABEL:-} ;;
    surch-baseline) display_label=${M_BASE_LABEL:-} ;;
    surch-w1) display_label=${M_SLOT_LABEL:-M3 1w} ;;
    surch-w8) display_label=${M_SLOT_LABEL:-M3 8w} ;;
    surch-w30) display_label=${M_SLOT_LABEL:-M3 30w} ;;
  esac
  jq -nc \
    --arg slot "$slot_id" --arg engine "$label" --arg display_label "$display_label" --arg image "$img_tag" \
    --argjson ok "$bulk_ok" --argjson bulk_ok "$bulk_ok" \
    --arg verdict "$bulk_verdict" --argjson bulk_fail_reasons "$bulk_fail_reasons_json" \
    --argjson docs "$docs" --argjson expected "${eff_expected:-null}" \
    --argjson wall_s "$wall_s" --argjson docs_per_s "$docs_s" --argjson refresh_s "$refresh_s" \
    --arg wall_scope "$wall_scope" --arg cpu_scope "$cpu_scope" \
    --argjson cpu_s "$cpu_s" --argjson cpu_s_per_doc "$cpu_s_per_doc" \
    --argjson cpu_s_per_1m_docs "$cpu_s_per_1m_docs" \
    --argjson engine_cpu_s "$engine_cpu_s" --argjson backend_cpu_s "$backend_cpu_s" \
    --argjson total_cpu_s "$total_cpu_s" --argjson total_cpu_s_per_doc "$total_cpu_s_per_doc" \
    --argjson disk_bytes "$disk_bytes" \
    --argjson disk_file_count "$disk_file_count" \
    --argjson disk_unique_inodes "$disk_unique_inodes" \
    --argjson peak_rss_ok "$peak_rss_ok" \
    --argjson peak_rss_failures "$peak_rss_failures_json" \
    --arg surch_logs_file "${surch_logs_file:-}" \
    --argjson snap_wall_s "$snap_wall_s" \
    --argjson snap_bytes "$snap_bytes" --argjson errs "${errs:-null}" \
    --argjson item_err "${item_err:-null}" --argjson hard_fail "${hard_fail:-null}" \
    --argjson workers "$M_EFF_BUILD_WORKERS" --argjson concurrency "$M_EFF_BUILD_CONCURRENCY" \
    --argjson docs_per_request "$M_EFF_BUILD_DOCS" --argjson max_bytes_per_request "$M_EFF_BUILD_MAX_BYTES" \
    --arg loader_mode "$loader_mode" \
    --arg container_memory "$M_EFF_BUILD_MEM" --arg container_cpus "$M_EFF_BUILD_CPUS" \
    --argjson es_heap "$eff_heap_json" \
    --argjson host_cpus "$M_EFF_HOST_CPUS" --argjson host_mem_mib "$M_EFF_HOST_MEM_MIB" \
    --argjson load_settings "$load_settings_json" --argjson restored_settings "$restored_settings_json" \
    --argjson observed_settings "$observed_settings_json" \
    --arg settings_source "$settings_source" \
    --argjson restore_settings_s "$restore_settings_s" \
    --argjson fits_10gi_pod "${fits_10gi_pod:-null}" \
    --arg fits_10gi_pod_scope "engine_only_builder_uncapped" \
    --argjson dp "$dp_meta_json" \
    --argjson cg "$cg_json" \
    '{schema:"campaign-v1/indexing", slot:$slot, engine:$engine,
      display_label:(if $display_label == "" then null else $display_label end),
      image:$image, ok:$ok,
      bulk_ok:$bulk_ok, verdict:$verdict, bulk_fail_reasons:$bulk_fail_reasons,
      docs:$docs, expected:$expected, wall_s:$wall_s, wall_scope:$wall_scope,
      docs_per_s:$docs_per_s, refresh_s:$refresh_s,
      cpu_s:$cpu_s, cpu_scope:$cpu_scope, cpu_s_per_doc:$cpu_s_per_doc,
      cpu_s_per_1m_docs:$cpu_s_per_1m_docs,
      engine_cpu_s:$engine_cpu_s, backend_cpu_s:$backend_cpu_s,
      total_cpu_s:$total_cpu_s, total_cpu_s_per_doc:$total_cpu_s_per_doc,
      index_disk_bytes:$disk_bytes, index_disk_file_count:$disk_file_count,
      index_disk_unique_inodes:$disk_unique_inodes,
      peak_rss_ok:$peak_rss_ok, peak_rss_failures:$peak_rss_failures,
      surch_logs_file:(if $surch_logs_file == "" then null else $surch_logs_file end),
      snapshot_wall_s:$snap_wall_s, snapshot_bytes:$snap_bytes,
      errors:$errs, item_errors:$item_err, hard_failures:$hard_fail,
      workers:$workers, concurrency:$concurrency, docs_per_request:$docs_per_request,
      max_bytes_per_request:$max_bytes_per_request, loader_mode:$loader_mode,
      container_memory:$container_memory, container_cpus:$container_cpus, es_heap:$es_heap,
      host_cpus:$host_cpus, host_mem_mib:$host_mem_mib,
      load_settings:$load_settings, restored_settings:$restored_settings,
      observed_settings:$observed_settings, settings_source:$settings_source,
      restore_settings_s:$restore_settings_s, fits_10gi_pod:$fits_10gi_pod,
      fits_10gi_pod_scope:$fits_10gi_pod_scope} + $dp + $cg' \
    > "$OUT/indexing-$label.json"

  local part_file="$OUT/snap-manifest-part.json"
  local part_prefix
  part_prefix=$(m_normalize_s3_prefix "${S3_PREFIX:-}")
  jq -n \
    --arg prefix "$part_prefix" \
    --arg slot "$slot_id" --arg engine "$label" --arg display_label "$display_label" --arg snap_subdir "$snap_subdir" \
    --arg snap_name "$snap_name" --arg base_path "$base_path" --arg image "$img_tag" \
    --argjson docs "$docs" --argjson bytes "${snap_bytes:-null}" \
    --argjson snap_wall_s "$snap_wall_s" --argjson ok "$bulk_ok" \
    --argjson bulk_ok "$bulk_ok" --arg verdict "$bulk_verdict" \
    --argjson bulk_fail_reasons "$bulk_fail_reasons_json" \
    --argjson expected "${eff_expected:-null}" --argjson count_match "${count_match:-null}" \
    --argjson data_loss_docs "${data_loss_docs:-null}" --argjson dedup_docs "${dedup_docs:-null}" --argjson failed_subchunks "${failed_subchunks:-null}" \
    --argjson barrier_wall_s "${barrier_wall_s:-null}" --argjson visible_durable_s "${visible_durable_s:-null}" \
    --argjson settings_at_start "${settings_at_start_json:-null}" \
    --arg at "$(date -u +%FT%TZ)" \
    --slurpfile idx "$OUT/indexing-$label.json" \
    '{schema:"campaign-v1/snap-manifest-part", prefix:$prefix, slot:$slot, engine:$engine,
      display_label:(if $display_label == "" then null else $display_label end),
      snap_subdir:$snap_subdir, snap_name:$snap_name, base_path:$base_path,
      image:$image, docs:$docs, expected:$expected, count_match:$count_match,
      data_loss_docs:$data_loss_docs, dedup_docs:$dedup_docs, failed_subchunks:$failed_subchunks,
      barrier_wall_s:$barrier_wall_s, visible_durable_s:$visible_durable_s, settings_at_start:$settings_at_start,
      bytes:$bytes, snapshot_wall_s:$snap_wall_s,
      ok:$ok, bulk_ok:$bulk_ok, verdict:$verdict, bulk_fail_reasons:$bulk_fail_reasons,
      at:$at, indexing:$idx[0]}' > "$part_file"
  m_sync_put "$part_file" "snap/parts/$slot_id.json" || log "WARNING: snap-manifest part upload failed for $slot_id"

  if [ "$bulk_ok" != true ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ]; then
    J_MARKER=PARTIAL
  fi

  stop_engine "$name"
  if [ "$kind" = es ]; then es_cleanup_s3_keystore; fi
  SURCH_IMAGE=$saved_surch_image
  SURCH_VOLUME=$saved_surch_volume
  SURCH_MANIFEST_ENV=("${saved_surch_manifest_env[@]+"${saved_surch_manifest_env[@]}"}")
}

m_build_snapshots() {
  phase m-build-snapshots
  case "${M_ENGINE:-all}" in
    es)
      m_build_one_engine es es
      ;;
    surch-candidate|candidate)
      m_build_one_engine surch-candidate surch
      ;;
    surch-baseline|baseline)
      m_build_one_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
      ;;
    surch-w1|surch-w8|surch-w30)
      m_build_one_engine "$M_ENGINE" surch
      ;;
    all)
      m_build_one_engine es es
      m_build_one_engine surch-candidate surch
      m_build_one_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
      ;;
    *) die "Unknown M_ENGINE for build mode: $M_ENGINE" ;;
  esac
}

m_start_serving_engine() {
  local label=$1 kind=$2 image_override=${3:-} custom_name=${4:-} custom_port=${5:-} custom_vol=${6:-} reuse_volume=${7:-0}
  local name url vol port snap_subdir snap_name base_path
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - J_PACK_RESERVE_S) * 1000 ))
  local ready_deadline restore_s=0 count=0 status=start_failed

  snap_subdir=$(m_engine_snap_subdir "$label")
  snap_name="${M_SNAP_NAME_PREFIX}-${snap_subdir}"
  base_path=$(m_engine_snap_base_path "$label" serve)

  if [ "$kind" = es ]; then
    name=${custom_name:-$ES_NAME}; vol=${custom_vol:-$ES_VOLUME}; port=${custom_port:-$ES_PORT}
    url="http://127.0.0.1:$port"
  else
    name=${custom_name:-$SURCH_NAME}; port=${custom_port:-$SURCH_PORT}
    if [ -n "$custom_vol" ]; then
      vol=$custom_vol
    elif [ "$label" = surch-baseline ]; then
      vol=${SURCH_VOLUME}-baseline
    else
      vol=$SURCH_VOLUME
    fi
    url="http://127.0.0.1:$port"
  fi

  local saved_es_name=$ES_NAME saved_es_vol=$ES_VOLUME saved_es_port=$ES_PORT saved_es_url=$ES_URL
  local saved_surch_image=$SURCH_IMAGE saved_surch_vol=$SURCH_VOLUME
  local -a opts=("--cpus=$J_P1_CPUS" --log-driver=json-file --log-opt max-size=20m --log-opt max-file=2 --pull=never)

  if [ "$kind" = es ]; then
    ES_NAME=$name; ES_VOLUME=$vol; ES_PORT=$port; ES_URL=$url
    es_prepare_s3_keystore "${name}-config"
    docker volume create "$vol" >/dev/null
    transition_begin start "$name" "serve-$label"
    if es_docker_run "$J_P1_MEM" "$J_P1_ES_HEAP" "${opts[@]}" >/dev/null; then
      ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
      [ "$ready_deadline" -gt "$run_deadline" ] && ready_deadline=$run_deadline
      status=not_ready
      if g_wait_ready "$name" "$url" "$ready_deadline"; then status=ready; fi
    fi
    transition_end start "$name"
    if [ "$status" = ready ]; then
      if [ "$reuse_volume" = "1" ]; then
        log "$label: reusing already-restored volume $vol (skipping second restore)"
      elif [ "${M_SOURCE:-snapshot}" = snapshot ]; then
        log "$label: restoring snapshot '$snap_name' from base_path='$base_path'"
        restore_es "$snap_name" "$base_path"
        [ -s "$OUT/restore-timing.json" ] && restore_s=$(jq -r '.wall_s // 0' "$OUT/restore-timing.json" 2>/dev/null || echo 0)
      else
        ingest_engine es "$url"
      fi
      count=$(count_of "$url" "$INDEX" || echo 0)
      record_count es "serve-$label" "$url" "$INDEX"
      record_caps "$name" "serve-$label"
    fi
    ES_NAME=$saved_es_name; ES_VOLUME=$saved_es_vol; ES_PORT=$saved_es_port; ES_URL=$saved_es_url
  else
    [ -n "$image_override" ] && SURCH_IMAGE=$image_override
    SURCH_VOLUME=$vol
    m_surch_strip_memory_limit_env
    if [ "$reuse_volume" != "1" ]; then
      prepare_surch_volume "$vol"
    fi
    transition_begin start "$name" "serve-$label"
    if surch_docker_run "$name" "$vol" "$port" "$CPUSET_SURCH" "$J_P1_MEM" "${opts[@]}" >/dev/null; then
      ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
      [ "$ready_deadline" -gt "$run_deadline" ] && ready_deadline=$run_deadline
      status=not_ready
      if g_wait_ready "$name" "$url" "$ready_deadline"; then status=ready; fi
    fi
    transition_end start "$name"
    if [ "$status" = ready ]; then
      if [ "$reuse_volume" = "1" ]; then
        # Reuse the volume already restored during R1b (C3 restore refuses to overwrite an open index).
        log "$label: reusing already-restored volume $vol (no second restore)"
        c_index_state "abba-$label" "$name" reopened
        c_reopen_check "abba-$label" "$name"
      elif [ "${M_SOURCE:-snapshot}" = snapshot ]; then
        log "$label: restoring snapshot '$snap_name' from base_path='$base_path'"
        S3_SNAP_PATH=$base_path
        SNAP_NAME=$snap_name
        local r_saved_name=$RESTORED_NAME r_saved_vol=$RESTORED_VOLUME r_saved_port=$RESTORED_PORT r_saved_url=$RESTORED_URL
        RESTORED_NAME=$name; RESTORED_VOLUME=$vol; RESTORED_PORT=$port; RESTORED_URL=$url
        printf '%s' "$(s3_repo_body true "$base_path")" > "$RUN/.s3repo.json"
        local repo_code repo_body
        repo_code=$(timeout 300 curl -sS -o "$RUN/.s3repo.resp" -w '%{http_code}' \
          -XPUT "$url/_snapshot/campaigndepot" -H 'content-type: application/json' \
          --data-binary @"$RUN/.s3repo.json") || repo_code=curl_err
        rm -f "$RUN/.s3repo.json"
        if [[ ! "$repo_code" =~ ^2[0-9][0-9]$ ]]; then
          repo_body=$(head -c 2000 "$RUN/.s3repo.resp" 2>/dev/null | tr '\n' ' ' || true)
          rm -f "$RUN/.s3repo.resp"
          log "ERROR $label snapshot repo PUT HTTP $repo_code: ${repo_body:-<empty>}"
          docker logs --tail=100 "$name" >&2 2>&1 || true
          die "$label: snapshot repo (readonly) refused (HTTP $repo_code)"
        fi
        rm -f "$RUN/.s3repo.resp"
        local r0 t_restore restore_code restore_body_txt
        r0=$(now_ms)
        restore_code=$(timeout "$T_RESTORE" curl -sS -o "$OUT/restore-$label.json" -w '%{http_code}' \
          -XPOST "$url/_snapshot/campaigndepot/$snap_name/_restore?wait_for_completion=true" \
          -H 'content-type: application/json' -d "$(restore_body)") || restore_code=curl_err
        t_restore=$(( $(now_ms) - r0 ))
        if [[ ! "$restore_code" =~ ^2[0-9][0-9]$ ]]; then
          restore_body_txt=$(head -c 2000 "$OUT/restore-$label.json" 2>/dev/null | tr '\n' ' ' || true)
          log "ERROR $label restore HTTP $restore_code: ${restore_body_txt:-<empty>}"
          docker logs --tail=100 "$name" >&2 2>&1 || true
          die "$label: restore failed (HTTP $restore_code)"
        fi
        restore_s=$(awk -v ms="$t_restore" 'BEGIN{printf "%.1f", ms / 1000}')
        jq -nc --arg engine "$label" --arg index "$INDEX" --argjson wall_ms "$t_restore" \
          '{schema:"bench.restore.v1", engine:$engine, index:$index, wall_s:((($wall_ms/1000)*10|round)/10)}' \
          > "$OUT/restore-timing-$label.json"
        RESTORED_NAME=$r_saved_name; RESTORED_VOLUME=$r_saved_vol; RESTORED_PORT=$r_saved_port; RESTORED_URL=$r_saved_url
        c_index_state "serve-$label" "$name" reopened
        c_reopen_check "serve-$label" "$name"
      else
        ingest_engine surch "$url"
        [ -f "$OUT/bulk-surch.json" ] && mv -f -- "$OUT/bulk-surch.json" "$OUT/bulk-$label.json"
      fi
      surch_conditions_record "$name"
      count=$(count_of "$url" "$INDEX" || echo 0)
      record_count surch "serve-$label" "$url" "$INDEX"
      record_caps "$name" "serve-$label"
    fi
    SURCH_IMAGE=$saved_surch_image; SURCH_VOLUME=$saved_surch_vol
  fi
  M_LAST_STATUS=$status
  M_LAST_RESTORE_S=$restore_s
  M_LAST_COUNT=$count
  M_LAST_NAME=$name
  M_LAST_URL=$url
}

m_serve_slot() {
  local slot=${M_SLOT:-${VM_SLOT:-serve}}
  local label kind image_override=
  case "${M_ENGINE:-}" in
    es) label=es; kind=es ;;
    surch-candidate|candidate) label=surch-candidate; kind=surch ;;
    surch-baseline|baseline) label=surch-baseline; kind=surch; image_override=$SURCH_BASELINE_IMAGE ;;
    *) die "m_serve_slot requires M_ENGINE=es|surch-candidate|surch-baseline (got ${M_ENGINE:-<empty>})" ;;
  esac
  phase "serve-$slot"
  if [ "$DRY" = "1" ]; then
    local dry_base_path
    dry_base_path=$(m_engine_snap_base_path "$label" serve)
    log "DRY m_serve_slot: slot=$slot engine=$label source=${M_SOURCE:-snapshot} snap_base_path=$dry_base_path sync_barrier=${M_SYNC_BARRIER:-0} caps=(cpus=$J_P1_CPUS mem=$J_P1_MEM es_heap=$J_P1_ES_HEAP stop_t=$STOP_ENGINE_TIMEOUT_S) pack_reserve_s=$J_PACK_RESERVE_S workloads=$REPLAY_WORKLOADS"
    return 0
  fi

  m_check_serving_budget "$slot" "$REPLAY_WORKLOADS" "${M_SERVE_RESTORE_S:-150}"
  m_init_tmpfs
  m_fetch_and_open
  stop_all_engines
  DROP_APPLIED=false
  drop_caches "serve-$slot"
  [ "$DROP_APPLIED" = true ] || log "WARNING: drop_caches not applied before serve-$slot"

  m_start_serving_engine "$label" "$kind" "$image_override"
  local status=$M_LAST_STATUS restore_s=$M_LAST_RESTORE_S count=$M_LAST_COUNT name=$M_LAST_NAME url=$M_LAST_URL
  local cg_json restarts=null out_ndjson=$M_WORK_DIR/$slot.ndjson

  if [ "$status" = ready ]; then
    if [ "${M_SYNC_BARRIER:-0}" = "1" ]; then
      m_sync_post_ready "$slot" "$restore_s" "$count"
      local go_rc=0
      m_sync_wait_go "$slot" || go_rc=$?
      if [ "$go_rc" -ne 0 ]; then
        status=aborted
        J_MARKER=PARTIAL
      fi
    fi
  else
    J_MARKER=PARTIAL
  fi

  if [ "$status" = ready ]; then
    local cg_dir rr_rc=0
    cg_dir=$(g_cgroup "$name") || cg_dir=
    local -a rr_args=(--pack "$M_PACK_DIR" --engine "$label" --url "$url"
      --out "$out_ndjson" --workloads "$REPLAY_WORKLOADS"
      --timeout-ms "$J_REQUEST_TIMEOUT_MS" --parity-salt-file "$M_SALT_FILE")
    [ -n "$cg_dir" ] && rr_args+=(--cgroup "$cg_dir")
    rr_args+=(--container "$name")
    m_run_replay_with_abort "${rr_args[@]}" || rr_rc=$?
    if [ "$rr_rc" -eq 2 ]; then
      status=aborted
    elif [ "$rr_rc" -ne 0 ]; then
      status=partial
    fi
    m_export_hashes_zst "$out_ndjson" "$OUT/per-req-hashes.ndjson.zst"
  fi

  cg_json=$(j_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  jq -nc --arg slot "$slot" --arg lib "$label" --arg status "$status" \
    --argjson restore_s "${restore_s:-0}" --argjson cg "$cg_json" --argjson restarts "$restarts" \
    '{schema:"campaign-v1/m-caps", slot:$slot, engine:$lib, status:$status, restore_s:$restore_s, restarts:$restarts} + $cg' \
    > "$OUT/m-caps-$slot.json"
  if [ "$status" != ready ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    J_MARKER=PARTIAL
  fi

  stop_engine "$name"
  if [ "$kind" = es ]; then es_cleanup_s3_keystore; fi
  m_clean
}

m_g1_slot() {
  local slot=${M_SLOT:-m-g1}
  phase "g1-$slot"
  if [ "$DRY" = "1" ]; then
    local dry_es_base dry_cand_base dry_base_base
    dry_es_base=$(m_engine_snap_base_path es serve)
    dry_cand_base=$(m_engine_snap_base_path surch-candidate serve)
    dry_base_base=$(m_engine_snap_base_path surch-baseline serve)
    log "DRY m_g1_slot: slot=$slot snap_base_paths=(es=$dry_es_base,surch-candidate=$dry_cand_base,surch-baseline=$dry_base_base) R1b (es, surch-candidate, surch-baseline sequentially, docker stop -t $STOP_ENGINE_TIMEOUT_S) + G5_abba (both surch containers kept running, SURCH-NOTES P2, no docker stop between passes) pack_reserve_s=$J_PACK_RESERVE_S abort_poll_s=$M_ABORT_POLL_S"
    return 0
  fi

  m_check_serving_budget "$slot" "${REPLAY_WORKLOADS:-R1b,G5_abba}" "${M_G1_RESTORE_S:-390}"
  m_init_tmpfs
  m_fetch_and_open

  # 1. R1b full: one engine active at a time, isolated cgroup, zero inter-VM noise
  local label kind img status cg_dir cg_json restarts out_ndjson aborted=0 rr_rc=0
  for spec in "es|es|" "surch-candidate|surch|" "surch-baseline|surch|$SURCH_BASELINE_IMAGE"; do
    if [ "$aborted" = 1 ] || m_sync_check_abort; then
      aborted=1
      J_MARKER=PARTIAL
      break
    fi
    IFS='|' read -r label kind img <<< "$spec"
    phase "g1-r1b-$label"
    stop_all_engines
    DROP_APPLIED=false
    drop_caches "g1-r1b-$label"
    [ "$DROP_APPLIED" = true ] || log "WARNING: drop_caches not applied before g1-r1b-$label"
    m_start_serving_engine "$label" "$kind" "$img"
    status=$M_LAST_STATUS
    out_ndjson=$M_WORK_DIR/g1-$label.ndjson
    if m_sync_check_abort; then
      status=aborted
      aborted=1
      J_MARKER=PARTIAL
    elif [ "$status" = ready ]; then
      cg_dir=$(g_cgroup "$M_LAST_NAME") || cg_dir=
      local -a rr_args=(--pack "$M_PACK_DIR" --engine "$label" --url "$M_LAST_URL"
        --out "$out_ndjson" --workloads R1b --timeout-ms "$J_REQUEST_TIMEOUT_MS"
        --parity-salt-file "$M_SALT_FILE")
      [ -n "$cg_dir" ] && rr_args+=(--cgroup "$cg_dir")
      rr_args+=(--container "$M_LAST_NAME")
      rr_rc=0
      m_run_replay_with_abort "${rr_args[@]}" || rr_rc=$?
      if [ "$rr_rc" -eq 2 ]; then
        status=aborted
        aborted=1
      elif [ "$rr_rc" -ne 0 ]; then
        status=partial
      fi
      m_export_hashes_zst "$out_ndjson" "$OUT/per-req-hashes-g1-$label.ndjson.zst"
    else
      J_MARKER=PARTIAL
    fi
    cg_json=$(j_read_cgroup_mem "$M_LAST_NAME")
    restarts=$(docker inspect -f '{{.RestartCount}}' "$M_LAST_NAME" 2>/dev/null || echo null)
    [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
    jq -nc --arg slot "$slot" --arg lib "$label" --arg workload R1b --arg status "$status" \
      --argjson cg "$cg_json" --argjson restarts "$restarts" \
      '{schema:"campaign-v1/m-caps", slot:$slot, engine:$lib, workload:$workload, status:$status, restarts:$restarts} + $cg' \
      > "$OUT/m-caps-g1-$label.json"
    stop_engine "$M_LAST_NAME"
    if [ "$kind" = es ]; then es_cleanup_s3_keystore; fi
    [ "$aborted" = 1 ] && break
  done

  if [ "$aborted" = 1 ] || m_sync_check_abort; then
    J_MARKER=PARTIAL
    m_clean
    return 0
  fi

  # 2. G5 ABBA (SURCH-NOTES.md P2): keep BOTH surch containers running during ABBA
  # (ES is stopped; 2 x ~5 GB fits in 16 GiB). No docker stop between 60 s passes!
  # Reuse the volumes already restored in R1b (reuse_volume=1): C3 restore refuses
  # to overwrite an open index (live defect 20/12 23:29Z on m-g1).
  phase g1-abba
  stop_all_engines
  local abba_reuse=0
  [ "${M_SOURCE:-snapshot}" = snapshot ] && abba_reuse=1
  m_start_serving_engine surch-candidate surch "" bench-surch-cand "$SURCH_PORT" "${SURCH_VOLUME}" "$abba_reuse"
  local cand_status=$M_LAST_STATUS cand_name=$M_LAST_NAME cand_url=$M_LAST_URL cand_count=$M_LAST_COUNT
  m_start_serving_engine surch-baseline surch "$SURCH_BASELINE_IMAGE" bench-surch-base "$RESTORED_PORT" "${SURCH_VOLUME}-baseline" "$abba_reuse"
  local base_status=$M_LAST_STATUS base_name=$M_LAST_NAME base_url=$M_LAST_URL base_count=$M_LAST_COUNT

  if [ "$abba_reuse" = 1 ] && { [ "${cand_count:-0}" -le 0 ] || [ "${base_count:-0}" -le 0 ]; }; then
    log "ERROR g1-abba: reused volume missing documents (cand=$cand_count base=$base_count)"
    cand_status=reused_empty
  fi

  if m_sync_check_abort; then
    aborted=1
    J_MARKER=PARTIAL
  elif [ "$cand_status" = ready ] && [ "$base_status" = ready ]; then
    local cand_cg base_cg pass_idx=0
    cand_cg=$(g_cgroup "$cand_name") || cand_cg=
    base_cg=$(g_cgroup "$base_name") || base_cg=
    for pass_spec in "1|surch-candidate|$cand_url|$cand_name|$cand_cg" \
                     "2|surch-baseline|$base_url|$base_name|$base_cg" \
                     "3|surch-baseline|$base_url|$base_name|$base_cg" \
                     "4|surch-candidate|$cand_url|$cand_name|$cand_cg"; do
      if m_sync_check_abort; then
        aborted=1
        J_MARKER=PARTIAL
        break
      fi
      IFS='|' read -r pass_idx p_label p_url p_name p_cg <<< "$pass_spec"
      local p_out=$M_WORK_DIR/abba-p${pass_idx}-${p_label}.ndjson
      local -a abba_args=(--pack "$M_PACK_DIR" --engine "$p_label" --url "$p_url"
        --out "$p_out" --workloads G5_abba --abba-pass "$pass_idx"
        --timeout-ms "$J_REQUEST_TIMEOUT_MS" --parity-salt-file "$M_SALT_FILE")
      [ -n "$p_cg" ] && abba_args+=(--cgroup "$p_cg")
      abba_args+=(--container "$p_name")
      rr_rc=0
      m_run_replay_with_abort "${abba_args[@]}" || rr_rc=$?
      if [ "$rr_rc" -eq 2 ]; then
        aborted=1
        m_export_hashes_zst "$p_out" "$OUT/per-req-hashes-abba-p${pass_idx}-${p_label}.ndjson.zst"
        break
      elif [ "$rr_rc" -ne 0 ]; then
        J_MARKER=PARTIAL
      fi
      m_export_hashes_zst "$p_out" "$OUT/per-req-hashes-abba-p${pass_idx}-${p_label}.ndjson.zst"
      if [ "$pass_idx" -lt 4 ] && [ "${M_ABBA_SWITCH_S:-15}" -gt 0 ]; then
        local sw_left=$M_ABBA_SWITCH_S sw_step
        while [ "$sw_left" -gt 0 ]; do
          if m_sync_check_abort; then aborted=1; J_MARKER=PARTIAL; break 2; fi
          sw_step=$sw_left
          [ "$sw_step" -gt "$M_ABORT_POLL_S" ] && sw_step=$M_ABORT_POLL_S
          sleep "$sw_step"
          sw_left=$(( sw_left - sw_step ))
        done
      fi
    done
  else
    J_MARKER=PARTIAL
  fi

  stop_engine "$cand_name"
  stop_engine "$base_name"
  m_clean
}

m_run() {
  if [ "${M_ROLE_MODE:-}" = build ]; then
    m_build_snapshots
    return 0
  elif [ "${M_ROLE_MODE:-}" = serve ]; then
    m_serve_slot
    return 0
  elif [ "${M_ROLE_MODE:-}" = g1 ]; then
    m_g1_slot
    return 0
  fi

  phase m-replay
  if [ "$DRY" = "1" ]; then
    log "DRY Run M replay: fetch sealed pack s3://.../$S3_PREFIX/$REPLAY_PACK_KEY, key via 0700 tmpfs drop dir (${REPLAY_KEY_DROP_DIR:-${M_TMPFS_DIR:-/dev/shm}/replay-drop.XXXXXX}, REPLAY_KEY_WAITING, wait ${REPLAY_KEY_WAIT_S}s) or REPLAY_KEY_HEX test env -> 0600 tmpfs file, open via replay-seal.mjs"
    m_replay_engine es es
    m_replay_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
    m_replay_engine surch-candidate surch
    log "DRY Run M report: replay-report.mjs -> summary.json + summary.md (aggregates only), shred pack/key/work before upload"
    return 0
  fi

  m_init_tmpfs
  m_fetch_and_open
  m_replay_engine es es
  m_replay_engine surch-baseline surch "$SURCH_BASELINE_IMAGE"
  m_replay_engine surch-candidate surch

  node "$J_DIR/replay-report.mjs" \
    --es "$M_WORK_DIR/es.ndjson" \
    --baseline "$M_WORK_DIR/surch-baseline.ndjson" \
    --candidate "$M_WORK_DIR/surch-candidate.ndjson" \
    --meta "$M_PACK_DIR/meta.json" \
    --out-json "$OUT/summary.json" \
    --out-md "$OUT/summary.md" || J_MARKER=PARTIAL
  chmod 644 "$OUT/summary.json" "$OUT/summary.md" 2>/dev/null || true
  if [ -f "$M_PACK_DIR/meta.json" ]; then
    cp -- "$M_PACK_DIR/meta.json" "$OUT/replay-meta.json"
    chmod 644 "$OUT/replay-meta.json"
  fi
  # Shred opened pack, key file and per-request working dir BEFORE upload.
  m_clean
}

j_init() {
  local canonical_out private_path expected
  canonical_out=$(realpath -- "$OUT")
  for private_path in "$RUN" "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE"; do
    private_path=$(realpath -- "$private_path") || die "Run J private path missing"
    [[ "$private_path" != "$canonical_out" && "$private_path" != "$canonical_out/"* ]] \
      || die "Run J private paths must be outside results"
    if [ "$private_path" != "$(realpath -- "$RUN")" ]; then
      [ "$(stat -c %a "$private_path" 2>/dev/null || true)" = 600 ] || die "$private_path must be mode 600"
    fi
  done
  node "$J_DIR/g-cpu.mjs" check "$G_BODIES_FILE" || die "G_BODIES_FILE invalid"
  expected=$(node "$J_DIR/h-legs.mjs" check "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE") || die "Run J private sample invalid"
  [ "$expected" = 292 ] || die "Run J requires 88 G, 200 nested-msm and 4 fuzzy positions"
  if phase_enabled cpu; then
    h_init
  fi
  if phase_enabled parity; then
    J_PRIVATE_DIR=$(mktemp -d "$RUN/j-parity.XXXXXX")
    node "$J_DIR/h-legs.mjs" key "$J_PRIVATE_DIR"
  fi
}

j_read_cgroup_mem() {
  local name=$1 dir peak=null peak_readable=false peak_err=null cur=null anon=null oom_count=null oom_killed=null
  dir=$(g_cgroup "$name") || dir=
  if [ -n "$dir" ]; then
    if [ -r "$dir/memory.peak" ]; then
      peak=$(head -1 "$dir/memory.peak" 2>/dev/null || echo "")
      if [[ "$peak" =~ ^[0-9]+$ ]]; then
        peak_readable=true
      else
        peak=null
        peak_err="non_numeric"
      fi
    else
      peak=null
      peak_err="unreadable"
    fi
    cur=$(head -1 "$dir/memory.current" 2>/dev/null || echo null)
    [[ "$cur" =~ ^[0-9]+$ ]] || cur=null
    anon=$(awk '$1 == "anon" {print $2}' "$dir/memory.stat" 2>/dev/null || echo null)
    [[ "$anon" =~ ^[0-9]+$ ]] || anon=null
    oom_count=$(awk '$1 == "oom_kill" {print $2}' "$dir/memory.events" 2>/dev/null || echo null)
    [[ "$oom_count" =~ ^[0-9]+$ ]] || oom_count=null
  else
    peak_err="cgroup_missing"
  fi
  if [ "$peak_readable" != true ]; then
    log "ERROR memory.peak unreadable for $name (reason=$peak_err, cgroup=${dir:-<none>})"
  fi
  oom_killed=$(docker inspect -f '{{.State.OOMKilled}}' "$name" 2>/dev/null || echo null)
  case "$oom_killed" in true|false) ;; *) oom_killed=null ;; esac
  jq -nc --argjson peak "$peak" --argjson peak_ok "$peak_readable" --arg peak_err "${peak_err:-}" \
    --argjson cur "$cur" --argjson anon "$anon" \
    --argjson oom_count "$oom_count" --argjson oom_killed "$oom_killed" \
    '{memory_peak_bytes:$peak, memory_peak_readable:$peak_ok,
      memory_peak_error:(if $peak_ok then null else $peak_err end),
      memory_current_bytes:$cur, rss_anon_bytes:$anon,
      oom_kill:$oom_count, docker_oom_killed:$oom_killed}'
}

j_ingest() {
  phase ingest
  if [ "$DRY" = "1" ]; then
    log "DRY ingest sequential: ES alone (queries.cache.enabled=false, timeout ${T_INGEST}s) then fresh surch alone (SURCH_IDMAP_DISK=1 SURCH_PREFIX_DISK=1, SURCH_PHASE_METRICS absent, timeout ${T_INGEST}s, record docs/s, RSS and memory.peak)"
    return 0
  fi
  start_es
  ingest_engine es "$ES_URL"
  record_count es avant "$ES_URL" "$INDEX"
  if [ ! -s "$OUT/bulk-es.json" ] || [ "$(jq -r '.ok // false' "$OUT/bulk-es.json" 2>/dev/null)" != true ]; then
    J_MARKER=PARTIAL
  fi
  stop_engine "$ES_NAME"

  start_surch "$SURCH_NAME" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH"
  c_index_state ingest "$SURCH_NAME" fresh
  ingest_engine surch "$SURCH_URL"
  record_count surch avant "$SURCH_URL" "$INDEX"
  local cg_json bulk_ok=false docs_s=null wall_s=null refresh_s=null docs=null item_err=null hard_fail=null
  cg_json=$(j_read_cgroup_mem "$SURCH_NAME")
  if [ -s "$OUT/bulk-surch.json" ]; then
    bulk_ok=$(jq -r '.ok // false' "$OUT/bulk-surch.json" 2>/dev/null || echo false)
    docs_s=$(jq -c '.docs_per_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    wall_s=$(jq -c '.wall_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    refresh_s=$(jq -c '.refresh_s // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    docs=$(jq -c '.docs // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    item_err=$(jq -c '.item_errors // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
    hard_fail=$(jq -c '.hard_failures // null' "$OUT/bulk-surch.json" 2>/dev/null || echo null)
  fi
  jq -nc --argjson cg "$cg_json" --argjson ok "$bulk_ok" --argjson docs "$docs" \
    --argjson expected "$EXPECT_COUNT" --argjson docs_s "$docs_s" --argjson wall_s "$wall_s" \
    --argjson refresh_s "$refresh_s" --argjson item_err "$item_err" --argjson hard_fail "$hard_fail" \
    '{schema:"campaign-v1/surch-ingest", ok:$ok, docs:$docs, expected:$expected,
      docs_per_s:$docs_s, wall_s:$wall_s, refresh_s:$refresh_s,
      item_errors:$item_err, hard_failures:$hard_fail} + $cg' > "$OUT/surch-ingest.json"
  if [ "$bulk_ok" != true ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ]; then
    J_MARKER=PARTIAL
  fi
  stop_engine "$SURCH_NAME"
}

j_parity_engine() {
  local engine=$1 name url label status=budget
  local run_deadline=$(( (RUN_DEADLINE_EPOCH - J_PACK_RESERVE_S) * 1000 ))
  local deadline ready_deadline remaining cg_json restarts=null
  label="parity-P1-$engine"
  phase "$label"
  if [ "$engine" = es ]; then name=$ES_NAME; url=$ES_URL; else name=$SURCH_NAME; url=$SURCH_URL; fi

  if [ "$DRY" = "1" ]; then
    drop_caches "$label"
    log "DRY $label: fresh container --cpus=$J_P1_CPUS --memory=$J_P1_MEM (ES heap $J_P1_ES_HEAP), 292 parity queries (?request_cache=false), extended comparator + boundary summary"
    return 0
  fi

  stop_all_engines
  [ -z "$(engines_running)" ] || die "$label: an engine is still running"

  deadline=$(( $(now_ms) + J_PARITY_BUDGET_S * 1000 ))
  if [ "$deadline" -gt "$run_deadline" ]; then deadline=$run_deadline; fi
  if [ "$(( deadline - $(now_ms) ))" -le 5000 ]; then
    J_MARKER=PARTIAL
    return 0
  fi

  DROP_APPLIED=false
  drop_caches "$label"
  [ "$DROP_APPLIED" = true ] || die "$label: drop_caches not applied"

  if [ "$engine" = surch ]; then
    local -a inherited_env=("${SURCH_MANIFEST_ENV[@]}") SURCH_MANIFEST_ENV=()
    local kv
    for kv in "${inherited_env[@]}"; do
      case "${kv%%=*}" in SURCH_SEARCH_THREADS|SURCH_SEARCH_QUEUE_CAPACITY|SURCH_SEARCH_QUEUE_BYTES) continue ;; esac
      SURCH_MANIFEST_ENV+=("$kv")
    done
    SURCH_MANIFEST_ENV+=(SURCH_SEARCH_QUEUE_CAPACITY=1000 SURCH_SEARCH_QUEUE_BYTES=104857600)
  fi

  transition_begin start "$name" "$label"
  local -a opts=("--cpus=$J_P1_CPUS" --log-driver=none --pull=never)
  status=start_failed
  if { [ "$engine" = es ] && es_docker_run "$J_P1_MEM" "$J_P1_ES_HEAP" "${opts[@]}"; } >/dev/null \
      || { [ "$engine" = surch ] && surch_docker_run "$name" "$SURCH_VOLUME" "$SURCH_PORT" "$CPUSET_SURCH" "$J_P1_MEM" "${opts[@]}"; } >/dev/null; then
    ready_deadline=$(( $(now_ms) + T_READY * 1000 ))
    if [ "$ready_deadline" -gt "$deadline" ]; then ready_deadline=$deadline; fi
    status=not_ready
    if g_wait_ready "$name" "$url" "$ready_deadline"; then
      status=ready
    fi
  fi
  transition_end start "$name"

  if [ "$status" = ready ]; then
    if [ "$engine" = surch ]; then
      c_index_state parity "$SURCH_NAME" reopened
      c_reopen_check parity-surch "$SURCH_NAME"
      surch_conditions_record "$SURCH_NAME"
    fi
    record_count "$engine" parity "$url" "$INDEX"
    remaining=$(( deadline - $(now_ms) ))
    if [ "$remaining" -gt 0 ]; then
      status=complete
      timeout "$(( (remaining + 999) / 1000 + 2 ))" node "$J_DIR/i-parity.mjs" measure \
        "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" "$OUT" "$J_PRIVATE_DIR" "$engine" "$url" "$INDEX" \
        "$remaining" "$J_REQUEST_TIMEOUT_MS" j-parity || status=partial
    else
      status=budget
    fi
    record_caps "$name" "$label"
  fi

  cg_json=$(j_read_cgroup_mem "$name")
  restarts=$(docker inspect -f '{{.RestartCount}}' "$name" 2>/dev/null || echo null)
  [[ "$restarts" =~ ^[0-9]+$ ]] || restarts=null
  if [ "$status" != complete ] || [ "$(jq -r '.docker_oom_killed' <<< "$cg_json")" = true ] \
     || [ "$(jq -r '(.oom_kill // 0) > 0' <<< "$cg_json")" = true ] || [ "${restarts:-null}" != 0 ]; then
    J_MARKER=PARTIAL
  fi
  stop_all_engines
}

j_parity() {
  j_parity_engine es
  j_parity_engine surch
  if [ "$DRY" != "1" ]; then
    node "$J_DIR/i-parity.mjs" summary "$G_BODIES_FILE" "$H_EXTRA_BODIES_FILE" \
      "$J_PRIVATE_DIR" "$OUT" "$OUT/j-parity.json" "$IN/manifest.json" j-parity || J_MARKER=PARTIAL
    j_clean_parity
  fi
}

collect_evidence() {
  lib_collect_evidence || log "partial library evidence collection"
  if [ "$RUN_J_VARIANT" != m ] && [ -f "$G_BODIES_FILE" ]; then
    if [ -n "${H_PRIVATE_DIR:-}" ]; then h_finish; fi
    node "$J_DIR/h-report.mjs" "$G_BODIES_FILE" "$RUN/$G_ROLE-containers.jsonl" "$OUT" j \
      || log "Run J report unavailable"
  fi
  c_write_reopen_report || true
  c_write_surch_env_report || true
  printf 'role: j (run-j.sh, variant %s, protocol %s); surch source: fresh ingest\n' "$RUN_J_VARIANT" "$C_PROTOCOL_ID" >> "$OUT/versions.txt"
}

finalize() {
  j_clean
  lib_finalize "$@"
}

eval "$(declare -f missing_expected | sed '1s/^missing_expected/lib_missing_expected/')"
missing_expected() {
  if [ "$RUN_J_VARIANT" = m ] && [ -n "${M_ROLE_MODE:-}" ]; then
    local manquants=0 rel
    local -a req=(versions.txt)
    case "$M_ROLE_MODE" in
      build)
        case "${M_ENGINE:-all}" in
          es) req+=(indexing-es.json snap-manifest-part.json) ;;
          surch-candidate|candidate)
            req+=(indexing-surch-candidate.json snap-manifest-part.json)
            [ "${M_BUILD_METHOD:-dataprep}" = dataprep ] && req+=(surch-logs-surch-candidate.json)
            ;;
          surch-baseline|baseline)
            req+=(indexing-surch-baseline.json snap-manifest-part.json)
            [ "${M_BUILD_METHOD:-dataprep}" = dataprep ] && req+=(surch-logs-surch-baseline.json)
            ;;
          surch-w1|surch-w8|surch-w30)
            req+=("indexing-${M_ENGINE}.json" snap-manifest-part.json)
            [ "${M_BUILD_METHOD:-dataprep}" = dataprep ] && req+=("surch-logs-${M_ENGINE}.json")
            ;;
          all)
            req+=(indexing-es.json indexing-surch-candidate.json indexing-surch-baseline.json snap-manifest-part.json)
            [ "${M_BUILD_METHOD:-dataprep}" = dataprep ] && req+=(surch-logs-surch-candidate.json surch-logs-surch-baseline.json)
            ;;
        esac
        ;;
      serve)
        req+=("m-caps-${M_SLOT:-${VM_SLOT:-serve}}.json")
        ;;
      g1)
        req+=(m-caps-g1-es.json m-caps-g1-surch-candidate.json m-caps-g1-surch-baseline.json)
        ;;
    esac
    for rel in "${req[@]}"; do
      if [ ! -s "$OUT/$rel" ]; then
        log "missing fleet expected file: $rel"
        manquants=$((manquants + 1))
      fi
    done
    printf '%s\n' "$manquants"
    return 0
  fi
  lib_missing_expected "$@"
}

eval "$(declare -f cleanup | sed '1s/^cleanup/lib_cleanup/')"
cleanup() {
  j_clean
  lib_cleanup
}

PACK_RC=0
FINALIZED=0
trap 'on_error $LINENO' ERR
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap on_exit EXIT

if [ "$CHECK_EXPECTED" = 1 ]; then
  n=$(missing_expected)
  log "missing expected files: $n (list $EXPECTED_FILES)"
  [ "$n" = 0 ] && exit 0
  exit 1
fi

init_outputs
preflight
c_preflight
if [ "$DRY" != 1 ] && [ "$RUN_J_VARIANT" != m ] && { phase_enabled cpu || phase_enabled parity; }; then
  j_init
fi

load_s3
write_surch_env
network_up
start_sampler
if [ "$RUN_J_VARIANT" = m ]; then
  m_run
else
  if phase_enabled ingest; then j_ingest; fi
  if phase_enabled cpu; then g_cpu; fi
  if phase_enabled parity; then j_parity; fi
fi
stop_sampler

if [ "$G_MARKER" = PARTIAL ]; then
  J_MARKER=PARTIAL
fi
if [ "$DRY" != 1 ] && [ -s "$OUT/surch-conditions.jsonl" ]; then
  if jq -se 'any(.[]; (.toggles_present | length) > 0)' "$OUT/surch-conditions.jsonl" >/dev/null 2>&1; then
    J_MARKER=PARTIAL
  fi
fi
if [ "$J_MARKER" = PARTIAL ]; then
  if [ "$RUN_J_VARIANT" = m ]; then
    REASON=${REASON:-"one or more Run M replay checks did not complete cleanly"}
  else
    REASON="one or more Run J ingest, CPU, supplemental or parity checks did not complete cleanly"
  fi
fi
finalize "$J_MARKER"
exit "$PACK_RC"
