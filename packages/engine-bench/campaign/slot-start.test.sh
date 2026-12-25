#!/usr/bin/env bash
# Run in a disposable root container, with private /srv and /run, no daemon
# socket, no systemd, no external network. Never run a boot or power command.
set -Eeuo pipefail
umask 077
[[ -e /.dockerenv && ! -e /run/systemd/system && ! -e /run/dbus && ! -e /run/docker.sock &&
   ! -e /srv/bench && ! -e /run/bench-bootstrap.lock && $TMPDIR == /* && $TMPDIR != /tmp* ]] || exit 2
B=$(cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d "$TMPDIR/slot-test.XXXXXXXX")
ok() { printf 'ok %s\n' "$*"; }
reject() { if "$@" >/dev/null 2>&1; then echo "FAIL expected rejection at line ${BASH_LINENO[0]}"; exit 1; fi; }
log() { :; }
trap 'echo "FAIL slot test at line $LINENO" >&2' ERR
eval "$(awk '/^(pair_host|scaleway_host|slot_lock|slot_locked|slot_claim|slot_storage|slot_services|slot_refuse)\(\) \{/,/^}/' "$B/bootstrap.sh")"
ROOT=/srv/bench
mkdir "$ROOT"
(
  VM_SLOT=paired-sample OUT=$ROOT/run/paired
  reject pair_host
  scaleway_host() { return 0; }
  docker() { [[ $* == 'context inspect default '* ]] && echo "$sock"; }
  sock=unix:///wrong.sock reject pair_host
  sock=unix:///var/run/docker.sock
  pair_host
  [[ $storage_probe == slot_storage && $DOCKER_CONTEXT == default && $lock == /run/bench-bootstrap.lock ]]
  status=0
  ( . "$B/live-rehearsal.sh" --u100 ) 8>&- && status=1
  [[ $status == 0 && ! -e $ROOT/run ]]
)
ok 'VM provider selects local daemon and physical storage, missing FD refused before claim'
export VM_SLOT=m-build-w30 VM_ROLE=j M_ROLE_MODE=build M_SNAP_SUBDIR=m-surch-7feb241-w30
VM_DISK_GB=150
fixture_uuid=12345678-1234-1234-1234-123456789abc
printf 'UUID=%s /srv/bench ext4 defaults 0 2\n' "${fixture_uuid^^}" > "$work/fstab"
entry=$(findmnt -rn --fstab -F "$work/fstab" -M "$ROOT" -o SOURCE)
[[ ${entry,,} == "uuid=$fixture_uuid" ]]
[[ $(findmnt -rn -M / -o MAJ:MIN) =~ ^[0-9]+:[0-9]+$ ]]
[[ $(df -B1 --output=avail "$ROOT" | tail -1) =~ ^[[:space:]]*[0-9]+$ ]]
ok 'real findmnt fstab and root device, real df header and free bytes'
dev=8:2
docker_dev=$dev
containerd_dev=$dev
unit_fail=
daemon=$$
systemctl() {
  case "$*" in
    *RequiresMountsFor*) [[ ${!#} != "$unit_fail" ]] && echo "/var $ROOT" ;;
    *MainPID*) echo "$daemon" ;;
    'stop bench-stop.timer bench-stop.service') touch "$work/disarmed" ;;
    *) return 1 ;;
  esac
}
mounted=0
space=135000000000
opts=rw,relatime
findmnt() {
  case "${!#}" in
    SOURCE) [[ $* == *--fstab* ]] && echo "$entry" ;;
    UUID) echo "$fixture_uuid" ;;
    OPTIONS) echo "$opts" ;;
    MAJ:MIN)
      if [[ $* == *' -M / '* ]]; then echo 8:1
      elif [[ $* == *' -T /srv/bench/docker '* ]]; then echo "$docker_dev"
      elif [[ $* == *' -T /srv/bench/containerd/'* ]]; then echo "$containerd_dev"
      else [[ $mounted == 1 ]] && echo "$dev"; fi ;;
    /srv/bench) [[ $mounted == 1 ]] ;;
    *) return 1 ;;
  esac
}
timeout() { [[ $* == '45 mount --target /srv/bench' ]] || return 1; mounted=1; }
df() { [[ $* == "-B1 --output=avail $ROOT" ]] && printf 'Available\n %s\n' "$space"; }
docker() { [[ $* == *DockerRootDir* ]] && echo /srv/bench/docker; }
# A different process opening the lock must lose even across remount.
(
  slot_lock
  slot_locked /run/bench-bootstrap.lock
  reject slot_locked "$work/fstab"
  reject slot_locked /run/bench-bootstrap.lock 8>&-
  reject bash -c "$(declare -f slot_lock); slot_lock" 8>&-
  entry=/dev/vdb reject slot_storage boot
  touch "$ROOT/old"
  reject slot_storage boot
  mv "$ROOT/old" "$work/"
  reject slot_storage boot # No daemon metadata on the mounted device yet.
  [[ $mounted == 1 ]]
  reject bash -c "$(declare -f slot_lock); slot_lock" 8>&-
)
(slot_lock)
ok 'host lock excludes a second process across simulated remount and releases on exit'
mounted=1
mkdir -p "$ROOT/containerd/io.containerd.metadata.v1.bolt"
exec 7>"$ROOT/containerd/io.containerd.metadata.v1.bolt/meta.db"
slot_storage boot
slot_storage run
mounted=0 reject slot_storage run
dev=8:1 reject slot_storage boot
dev=8:3 reject slot_storage images
entry=UUID=12345678-1234-1234-1234-123456789abd reject slot_storage boot
opts=ro reject slot_storage inputs
docker_dev=8:1 reject slot_storage images
docker_dev=8:1 reject slot_storage boot
containerd_dev=8:1 reject slot_storage boot
daemon=0 reject slot_storage run
unit_fail=docker.service reject slot_storage boot
unit_fail=containerd.service reject slot_storage s3env
exec 7>&-
reject slot_storage run
exec 7>>"$ROOT/containerd/io.containerd.metadata.v1.bolt/meta.db"
space=119999999999 reject slot_storage run
ok 'fstab remount and refusal on missing, hidden, swapped, read-only, undersized or misplaced storage'
unset -f timeout df docker findmnt

export S3_ENV_FILE="$work/fixture" S3_PREFIX=campaign-v1-mm3
for name in BENCH_S3_ACCESS_KEY BENCH_S3_SECRET_KEY BENCH_S3_BUCKET; do
  printf '%s=%s\n' "$name" "$(cat /proc/sys/kernel/random/uuid)" >> "$S3_ENV_FILE"
done
store=$work/objects/$S3_PREFIX
slot=$store/results/$VM_SLOT
mkdir -p "$slot" "$store/snap/$M_SNAP_SUBDIR"
node "$B/fake-s3.mjs" --root "$work/objects" --state "$work/state" >"$work/port" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
for ((i=0; i<50; i++)); do
  if grep -q '^fake-s3 ' "$work/port"; then break; fi
  sleep .1
done
read -r _ port _ < "$work/port"
[[ $port =~ ^[0-9]+$ ]]
export S3_ENDPOINT=http://127.0.0.1:$port
preflight() { bash "$B/bootstrap.sh" --check-output > "$work/check" 2>&1; }
stale() { reject preflight; grep -q stale-bucket-state "$work/check"; }
preflight
# An inherited ERR handler (enabled after VM admission) must also stay
# silent in every subshell when ListObjectsV2 returns zero keys.
(
  eval "$(awk '/^stale_bucket_preflight\(\) \{/,/^}/; /^s3_url\(\)/' "$B/bootstrap.sh")"
  RUN=$work RUN_ID=active CURL_CONFIG=/dev/null BENCH_S3_BUCKET=fixture
  die() { exit 2; }; fail_stop() { exit 3; }
  trap 'touch "$work/unexpected-stop"' ERR
  stale_bucket_preflight
  [[ ! -e $work/unexpected-stop ]] || exit 1
  signals=$slot/signals/active
  mkdir -p "$signals/journal"
  touch "$signals/START.json"
  for ((n=0;n<1000;n++)); do
    printf -v part '%04d-20261225T120000Z.log' "$n"
    : > "$signals/journal/$part"
  done
  stale_bucket_preflight
  grep -q 'n=1000$' "$work/state"
  grep -q 'n=1$' "$work/state"
  touch "$slot/zzz"
  code=0
  (stale_bucket_preflight) || code=$?
  [[ $code == 3 && ! -e $work/unexpected-stop ]] || exit 1
  mv "$slot/zzz" "$work/"
  mv "$signals" "$work/"
)
ok 'live START and 1000 journal parts admitted across encoded pages, stale key on second page rejected'
ok 'empty result and snapshot pages leave the inherited ERR trap silent'
touch "$slot/PARTIAL.json"
stale
mv "$slot/PARTIAL.json" "$work/partial"
mkdir -p "$slot/signals/previous"
touch "$slot/signals/previous/START.json"
stale
mv "$slot/signals/previous/START.json" "$store/snap/$M_SNAP_SUBDIR/index-0"
stale
M_ROLE_MODE=serve preflight
S3_PREFIX=campaign-v1-mm3-new preflight
! grep -Eq ' (PUT|DELETE) ' "$work/state" || exit 1
[[ ! -e "$ROOT/run" && -z $(find "$TMPDIR" -name 'bench-output.*' -print -quit) ]]
ok 'real signed HTTP lists against loopback tolerate no prior PARTIAL, START or builder snapshot and never write'
# The generated stop helper must refuse its fallback before slot admission.
BENCH_ROOT=$work/root bash "$B/bootstrap.sh" --emit-helpers="$work/helpers"
BENCH_ROOT=$work/root bash "$work/helpers/stop.sh" > "$work/stopped" 2>&1
grep -q 'shutdown-refused-no-vm-proof' "$work/stopped"
[[ ! -e "$work/root/out/pack/PARTIAL.json" ]]
ok 'detached stop before output admission cannot publish a terminal marker'
mkdir -p "$work/root/run/steps"
touch "$work/root/run/steps/s3env.done"
printf 'active 8:2\n' > /run/bench-slot-admitted
status=0
(
  sleep 60 & SENTINEL_PID=$!
  sleep 60 & HEARTBEAT_PID=$!
  echo "$SENTINEL_PID $HEARTBEAT_PID" > "$work/publishers"
  TIMER_ARMED=1
  slot_refuse toolchain
) || status=$?
[[ $status == 1 && ! -e /run/bench-slot-admitted && -f $work/disarmed ]]
read -r a b < "$work/publishers"
reject kill -0 "$a"
reject kill -0 "$b"
BENCH_ROOT=$work/root RUN_ID=active bash "$work/helpers/stop.sh" > "$work/stopped" 2>&1
grep -q 'slot has no verified output destination' "$work/stopped"
if grep -q 'No such file or directory' "$work/stopped"; then exit 1; fi
[[ ! -e $work/root/out/pack/PARTIAL.json && ! -e $work/root/run/stop.lock ]]
ok 'post-s3env storage refusal stops publishers and timer, detached stop cannot pack'
(
  guarded_poweroff() { echo requested >> "$work/power"; }
  refuse() {
    local status=0
    (slot_refuse toolchain) || status=$?
    [[ $status == 1 ]]
  }
  refuse
  scaleway_host() { return 0; }
  NO_STOP=1 refuse
  DRY=1 refuse
  VM_SLOT=paired-sample refuse
  [[ ! -e $work/power ]]
  refuse
  [[ $(cat "$work/power") == requested ]]
)
ok 'only a live paid m-slot requests guarded shutdown after storage loss'
(slot_lock; slot_claim)
(slot_lock; reject slot_claim)
ok 'a second boot after lock release still cannot inherit the first slot'
echo 'PASS slot-start.test.sh'
