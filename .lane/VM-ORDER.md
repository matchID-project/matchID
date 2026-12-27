# HOLD · Awaiting the replay of the new pin and owner release

No rental is authorized. The conductor collected all 12 phases on kiri at `e81aba04`. The updated launcher, image checks, parity report and sampler still need a live replay. The [previous Ubuntu test](REHEARSAL-REPORT.md) predates the meter and the Node.js package addition. This order covers only the frozen two-file sample and keeps the baseline surch image at `7feb241`. A completed run records any parity failure separately. Full scale remains blocked on a verified fix.

## Scope after release

Use code `950df397452dfad17c7d093a84996b44cbd269e0` on `feat/bench-rehearsal`. The infrastructure operator owns creation, supervision and deletion. Before spending, confirm stock and the total cost including storage and IP within €0.15 before VAT. Assign a fresh suffix, record every resource ID and arrange an independent deletion job scoped by those IDs at creation plus **45 minutes**. Its Unix deadline in seconds is `DELETE_AT`. Keep at least 31 minutes for launch, including the 25-minute foreground limit, 30-second kill grace, five minutes to collect and delete, and 30 seconds of slack. Never extend the deadline or retry on the same disks.

- Use fr-par-2, **BASIC3-X4C-16G**, amd64, four vCPUs and nominal 16 GB RAM. Use stock Ubuntu Server 24.04 with its deb822 Ubuntu sources, a fresh system disk and a **new 35 GB encrypted SBS 5k** volume. No preinstalled Docker or containerd.
- Restrict SSH to the operator. Permit Ubuntu mirrors and public registry egress. Use a temporary IP only if needed. No S3 credentials, application ports, old user-data or competing launcher.
- As part of provisioning, match the new data device to the recorded SBS ID out of band. Supply a blank ext4 filesystem on that device and record its filesystem UUID independently of the guest. Never choose a disk by device name or capacity. Wait for udev and cloud-init to finish and confirm the clock is synchronized.
- Use fresh Bash shells for each block. On the guest, run as root and set `UUID` to the recorded filesystem UUID each time. On the workstation, start at the root of a clean checkout of the pin with the original input directories available. Set `VM` to the root SSH alias and `SSH_CONFIG` to an absolute path to its authenticated SSH configuration with the server key pinned. Set `UUID` on the workstation for staging too. Keep SSH keepalives enabled and streams private.
- On failure, timeout, insufficient budget, unexpected identity or lost supervision, go directly to deletion. Keep only safe counters, the step and exit status. The external timer is a backstop. Never wait for expiry after completion or failure.

## Prepare once on the guest

The package masks keep newly installed units off the root disk. Ubuntu may report failed preset attempts for masked units. Require a successful package transaction, explicit enablement and all the final host checks. The apt jobs stay disabled on this disposable machine. The paired path never lists S3. The separate fleet bootstrap installs its own Perl XML parser.

```bash
set -euo pipefail
umask 077
test "$(id -u)" = 0
test "$(cat /run/cloud-init/cloud-id)" = scaleway
grep -qx 'VERSION_ID="24.04"' /etc/os-release
test "$(dpkg --print-architecture)" = amd64
[[ ${UUID:?} =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]]
test ! -e /srv/bench
test ! -e /usr/local/sbin/check-bench-host
test ! -e /etc/docker/daemon.json
test ! -e /etc/containerd/config.toml
if command -v dockerd || command -v containerd || findmnt -rn --fstab -M /srv/bench; then exit 1; fi
dev=/dev/disk/by-uuid/${UUID,,}
test -b "$dev"
test "$(blkid -s TYPE -o value "$dev")" = ext4
if findmnt -rn -S "$dev"; then exit 1; fi
install -d -m 0700 /srv/bench
printf 'UUID=%s /srv/bench ext4 defaults 0 2\n' "${UUID,,}" >> /etc/fstab
systemctl daemon-reload
mount --target /srv/bench
cd /srv/bench
test "$(findmnt -rn -M "$PWD" -o UUID)" = "${UUID,,}"
test "$(findmnt -rn -M "$PWD" -o MAJ:MIN)" != "$(findmnt -rn -M / -o MAJ:MIN)"
install -d -m 0700 scratch docker containerd
export TMPDIR=/srv/bench/scratch TMP=/srv/bench/scratch TEMP=/srv/bench/scratch
cat /proc/sys/kernel/random/boot_id > boot-before

# Prevent new package jobs and let any active upgrade finish.
systemctl mask --now apt-daily.timer apt-daily-upgrade.timer
systemctl mask apt-daily.service apt-daily-upgrade.service unattended-upgrades.service
timeout 180 bash -euc '
  for job in apt-daily.service apt-daily-upgrade.service; do
    while :; do
      state=$(systemctl show -p ActiveState --value "$job")
      case "$state" in inactive|failed) break ;; esac
      sleep 2
    done
  done
  # The shutdown helper waits for a signal. Stop it after the jobs finish.
  systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service
  case "$(systemctl show -p ActiveState --value unattended-upgrades.service)" in
    inactive|failed) ;;
    *) echo "unattended-upgrades did not stop" >&2; exit 1 ;;
  esac'
systemctl mask docker.service docker.socket containerd.service
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
sources=/etc/apt/sources.list.d/ubuntu.sources
test -s "$sources"
sed -i -E '/^Components:/ { /[[:space:]]universe([[:space:]]|$)/! s/$/ universe/; }' "$sources"
apt=(apt-get -o DPkg::Lock::Timeout=180 -o Acquire::Retries=3 -o APT::Update::Error-Mode=any)
"${apt[@]}" update -qq
"${apt[@]}" install -y --no-install-recommends bash coreutils diffutils hostname tar util-linux \
  curl jq openssl zstd ca-certificates iptables iproute2 nodejs containerd docker.io docker-compose-v2
if ! command -v docker >/dev/null; then "${apt[@]}" install -y --no-install-recommends docker-cli; fi
if systemctl is-active --quiet docker.service docker.socket containerd.service; then exit 1; fi
install -d -m 0755 /etc/docker /etc/containerd
printf '%s\n' '{"data-root":"/srv/bench/docker"}' > /etc/docker/daemon.json
printf '%s\n' 'version = 2' 'root = "/srv/bench/containerd"' > /etc/containerd/config.toml
chmod 0644 /etc/docker/daemon.json /etc/containerd/config.toml
for service in docker containerd; do
  drop=/etc/systemd/system/$service.service.d
  install -d -m 0755 "$drop"
  printf '[Unit]\nRequiresMountsFor=/srv/bench\n' > "$drop/bench.conf"
  chmod 0644 "$drop/bench.conf"
done
systemctl unmask containerd.service docker.socket docker.service
systemctl daemon-reload
systemctl enable --now containerd.service docker.socket docker.service

cat > /usr/local/sbin/check-bench-host <<'CHECK'
#!/bin/bash
set -euo pipefail
cd /srv/bench
mountpoint -q "$PWD"
test "$(findmnt -rn --fstab -M "$PWD" -o SOURCE)" = "UUID=${1,,}"
test "$(findmnt -rn -M "$PWD" -o UUID)" = "${1,,}"
device=$(findmnt -rn -M "$PWD" -o MAJ:MIN)
test "$device" != "$(findmnt -rn -M / -o MAJ:MIN)"
[[ ,$(findmnt -rn -M "$PWD" -o OPTIONS), == *,rw,* ]]
test ! -e run
test ! -L run
test -d scratch
[[ ! -L scratch ]] || { echo 'refusing symlinked scratch directory' >&2; exit 1; }
test "$(stat -c %a scratch)" = 700
free=$(df -B1 --output=avail "$PWD" | tail -1)
(( free >= 24000000000 ))
unset DOCKER_HOST DOCKER_CONTEXT
node -e 'process.exit(Number(parseInt(process.versions.node, 10) < 18))'
test -r /sys/fs/cgroup/cgroup.controllers
test "$(docker --context default info --format '{{.CgroupVersion}}')" = 2
test "$(docker context inspect default --format '{{.Endpoints.docker.Host}}')" = unix:///var/run/docker.sock
for unit in docker.service docker.socket containerd.service; do
  systemctl is-enabled --quiet "$unit"
  systemctl is-active --quiet "$unit"
done
for unit in docker containerd; do
  paths=$(systemctl show --property=RequiresMountsFor --value "$unit.service")
  [[ " $paths " == *" /srv/bench "* ]]
done
read -r root cpu mem < <(docker --context default info --format '{{.DockerRootDir}} {{.NCPU}} {{.MemTotal}}')
test "$root" = /srv/bench/docker
test "$(findmnt -rn -T "$root" -o MAJ:MIN)" = "$device"
pid=$(systemctl show --property=MainPID --value containerd.service)
db=/srv/bench/containerd/io.containerd.metadata.v1.bolt/meta.db
test -f "$db"
test "$(findmnt -rn -T "$db" -o MAJ:MIN)" = "$device"
open=0
for fd in /proc/"$pid"/fd/*; do if [[ $fd -ef $db ]]; then open=1; break; fi; done
test "$open" = 1
available=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
echo "storage OK free=$free cpu=$cpu memory=$mem availableKiB=$available"
(( cpu >= 4 && mem >= 12 * 1024**3 && available >= 11 * 1024**2 ))
CHECK
chmod 0700 /usr/local/sbin/check-bench-host
/usr/local/sbin/check-bench-host "$UUID"
test ! -e stage
docker --version
containerd --version
```

## Reboot and verify on the guest

Record the safe counters privately. Reboot once through the provider, wait for cloud-init and reconfirm the same server, both disk IDs and the SSH host key. Supply the original UUID. The check verifies the active mount, Docker endpoint and root, both mount dependencies, containerd's open metadata database, available disk, CPU and memory on both boots.

```bash
set -euo pipefail
test "$(id -u)" = 0
test "$(cat /run/cloud-init/cloud-id)" = scaleway
/usr/local/sbin/check-bench-host "${UUID:?}"
cd /srv/bench
test "$(cat boot-before)" != "$(cat /proc/sys/kernel/random/boot_id)"
test ! -e stage
echo 'reboot verified'
```

## Stage from the workstation

Stream only the allowlisted inputs over the pinned connection. The sample includes real monthly data. Never save the tar stream in a log.

```bash
set -euo pipefail
umask 077
test -d packages/engine-bench/campaign
node -e 'process.exit(Number(parseInt(process.versions.node, 10) < 18))'
mkdir -p tmp
TMPDIR=$(cd tmp && pwd -P)
export TMPDIR TMP="$TMPDIR" TEMP="$TMPDIR"
ssh_args=(-T -F "${SSH_CONFIG:?}" -o BatchMode=yes -o StrictHostKeyChecking=yes "${VM:?}")
[[ ${UUID:?} =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]]
main=/home/antoinefa/src/matchID/matchID
cd packages/engine-bench/campaign
git diff --quiet 950df397452dfad17c7d093a84996b44cbd269e0 -- ../../engine-bench ../../deces-dataprep/projects/deces-dataprep ||
  { echo 'staging tree differs from the pinned packages' >&2; exit 1; }
export BUNDLE_SRC="$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"
export SAMPLE="$BUNDLE_SRC/../../dataprep-sample"
export BENCH_REFS_DIR="$main/packages/deces-backend/backend/data"
bash stage-rehearsal.sh sample |
  ssh "${ssh_args[@]}" "set -eu; umask 077; /usr/local/sbin/check-bench-host '$UUID'; cd /srv/bench; mkdir -m 700 stage; tar -xf - -C stage"
```

## Launch once on the guest

Set `DELETE_AT` from the independent job's deadline, together with `UUID`. Supervise this single foreground shell. A cold registry pull has a 300-second limit per image. The 25-minute overall timeout includes all three pulls. Slow transfers or processing can exhaust it.

```bash
set -euo pipefail
umask 077
unset PAIR_FIRST PAIR_MODE DOCKER_CONTEXT DOCKER_HOST VM_SLOT VM_ROLE VM_DISK_GB BENCH_ROOT BENCH_PROFILE
unset PAIR_SURCH_DIGEST PAIR_SURCH_REVISION PAIR_CSV_PROBE
test "$(id -u)" = 0
test "$(cat /run/cloud-init/cloud-id)" = scaleway
/usr/local/sbin/check-bench-host "${UUID:?}"
cd /srv/bench
test "$(cat boot-before)" != "$(cat /proc/sys/kernel/random/boot_id)"
export TMPDIR=/srv/bench/scratch TMP=/srv/bench/scratch TEMP=/srv/bench/scratch
[[ ${DELETE_AT:?} =~ ^[1-9][0-9]{9}$ ]]
(( DELETE_AT - $(date +%s) >= 31 * 60 )) || { echo 'insufficient time to launch' >&2; exit 1; }
timeout -k 30s 25m bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-pair
```

During the first engine run, independently check that `flock -n /run/bench-bootstrap.lock true` on the guest returns 1. Require a zero launcher exit and `teardown verified`. Do not launch a competing job. Both sides must index 27,005 records in 55 subchunks, snapshot, restore, bind the alias, run unitary, bulk and mixed search, and show positive mixed overlap. Record differences separately.

The driver uses 0.75 CPU and 1 GiB. Each engine uses 1.5 CPUs and 4 GiB. Dataprep adds 1.5 CPUs and 4 GiB during ingest. Serving replaces it with the backend at 1.25 CPUs and 2 GiB plus Redis at 0.25 CPU and 640 MiB. Peak configured sums are 3.75 CPUs and 9 GiB. The short volume ownership helper exits before each engine starts. The sample requires at least 12 GiB visible and 11 GiB available before launch. Each long-running role has a matching memory-plus-swap cap.

## Return to the workstation

From the same pinned checkout with Node.js 18+, `VM` and `SSH_CONFIG` set, import the collected result into a fresh private directory. Verify lock release, DONE, archive hash, the re-extracted evidence, counts and absence of run-labelled Docker objects. Recompute the JSON summary and Markdown tables from raw counters and completion receipts using workstation code. A missing phase or mismatch stops verification.

```bash
set -euo pipefail
umask 077
test -d packages/engine-bench/campaign
mkdir -p tmp
TMPDIR=$(cd tmp && pwd -P)
export TMPDIR TMP="$TMPDIR" TEMP="$TMPDIR"
ssh_args=(-T -F "${SSH_CONFIG:?}" -o BatchMode=yes -o StrictHostKeyChecking=yes "${VM:?}")
node -e 'process.exit(Number(parseInt(process.versions.node, 10) < 18))' ||
  { echo 'return verification needs Node 18+' >&2; exit 1; }
dest=$(mktemp -d "$TMPDIR/returned.XXXXXXXX")
meter=$PWD/packages/engine-bench/campaign/paired-meter.mjs
remote_host=$(ssh "${ssh_args[@]}" 'set -eu; flock -n /run/bench-bootstrap.lock true; hostname -s')
ssh "${ssh_args[@]}" 'cd /srv/bench/run/paired/collected/rehearsal && tar -cf - .' |
  tar --no-same-owner -xf - -C "$dest"
cd "$dest"
jq -e --arg h "$remote_host" '.marker=="DONE" and .slot=="rehearsal" and .host==$h and .evidence_complete==true and
  (.runId|test("^bench-[a-f0-9-]{36}$")) and .archive.file==(.runId+".tar.zst") and
  (.archive.sha256|test("^[a-f0-9]{64}$"))' DONE.json >/dev/null
jq -r '.archive|.sha256+"  "+.file' DONE.json | sha256sum -c --status
run=$(jq -r .runId DONE.json)
mkdir verified
tar --no-same-owner -xf "$run.tar.zst" -C verified
for file in verified/{*.json,limits.txt,resources.md}; do cmp "$file" "$run/${file#*/}"; done
test "$(wc -l < verified/limits.txt)" = 9
node "$meter" "$PWD/verified" verify --u100
jq -e '.digest=="sha256:04f6882d8d5a6727207a9c8d054e5eaae2daec4c178e879d7a8f91111c1f1dad" and
  .ociRevision=="7feb241d9b359a7cbfb92b4c52743d6a0a42c301"' verified/surch-identity.json >/dev/null ||
  { echo 'unexpected baseline surch identity' >&2; exit 1; }
node "$(dirname "$meter")/f16-projection.mjs" "$PWD/verified" verify
jq -e '.records==27005 and (.keys.all>0 and .keys.last>0) and
  (.supportsLast+.refutesLast<=1) and all(..|scalars; type=="number")' verified/f16.json >/dev/null
jq -c . verified/f16.json
jq -e '.profile=="sample" and .speed=="--u100" and (.results|length)==12' verified/resources.json >/dev/null
for side in es surch; do
  jq -e --arg side "$side" '[.results[] | select(.engine==$side) | .phase] ==
    ["indexing","snapshot","restore","U","B","M"]' verified/resources.json >/dev/null
  jq -e '.docs==27005 and .subchunks==55 and .snapshot==true and .restore==true' "verified/$side-index.json" >/dev/null
  jq -e '.speed=="--u100" and .M.overlap>0 and
    ([.U,.M] | all(.searches==213 and .identifiers==21 and .unitary.requests==466 and .unitary.cursorsClosed==151)) and
    ([.B.bulk,.M.bulk] | all(.rows==1100 and .batches==22))' "verified/$side-search.json" >/dev/null
done
ssh "${ssh_args[@]}" "bash -se -- '$run'" <<'CLEAN'
filter="label=matchid.rehearsal=$1"
containers=$(docker ps -aq --filter "$filter")
networks=$(docker network ls -q --filter "$filter")
volumes=$(docker volume ls -q --filter "$filter")
test -z "$containers$networks$volumes"
CLEAN
echo 'return, lock release and teardown verified'
```

## Delete immediately

Even on failure, destroy the server, both disks including detached storage, any temporary IP, security group, rules and all other scoped resources. Confirm empty inventory by recorded ID. Return the safe counters, storage and lock results, cost and deletion receipt. Keep raw inputs, host logs, query values, credentials and inspect dumps out of reports.
