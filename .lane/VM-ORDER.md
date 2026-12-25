# HOLD · No VM is ordered or authorized

Keep this runbook on hold. Do not forward it for execution. It describes a single future **sample infrastructure check** after separate owner release. The default pair passed locally with the same container caps and a verified archive. Actual guest preparation, reboot, SSH and cleanup still require the provider. The full rental remains blocked by the F16 discrepancy.

## Scope if released

Use code revision `391c7e141b79036c4daeb05d45ac603fd9d48448` from `feat/bench-rehearsal`. The infrastructure operator owns the VM lifecycle. Record every provider ID under one fresh random suffix. Use fr-par-2, **BASIC3-X4C-16G** (amd64, four vCPUs, 16 GiB), stock Ubuntu 24.04, one disposable system disk and a **new 35 GB encrypted SBS 5k** data volume. Restrict SSH to the operator, allow package and registry egress, and use a temporary IP only if needed. No S3 keys, old user-data, competing cloud-init launcher, public application ports or automatic retries.

Recheck availability and total cost including storage and IP against €0.15 before VAT. Require an independent deletion job scoped by provider IDs at creation plus **45 minutes**. Set it up before launch. Stop on missing supervision, failure, stock shortage, identity mismatch, timeout or insufficient remaining budget. Reserve five minutes for collection and deletion. Begin the foreground command only with at least 30 minutes remaining. Destroy the scoped resources immediately on completion or failure. The external deadline is the backstop.

## Prepare the fresh VM

Use root shells on the VM. Match the attached data device to its provider ID out of band. The operator supplies a newly prepared ext4 filesystem on that exact volume and records its UUID. Never infer identity from device name or size. Set `UUID` below to the recorded filesystem UUID. Use a pristine image without preinstalled Docker or containerd. Do not run the preparation twice.

```bash
set -euo pipefail
umask 077
test "$(id -u)" = 0
test "$(cat /run/cloud-init/cloud-id)" = scaleway
[[ ${UUID:?} =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]]
test ! -e /srv/bench
test ! -e /etc/docker/daemon.json
test ! -e /etc/containerd/config.toml
if command -v dockerd || command -v containerd || findmnt -rn --fstab -M /srv/bench; then exit 1; fi
test -b "/dev/disk/by-uuid/${UUID,,}"
install -d -m 0700 /srv/bench
printf 'UUID=%s /srv/bench ext4 defaults 0 2\n' "${UUID,,}" >> /etc/fstab
systemctl daemon-reload
mount --target /srv/bench
cd /srv/bench
test "$(findmnt -rn -M "$PWD" -o UUID)" = "${UUID,,}"
test "$(findmnt -rn -M "$PWD" -o MAJ:MIN)" != "$(findmnt -rn -M / -o MAJ:MIN)"
install -d -m 0700 scratch docker containerd
export TMPDIR=/srv/bench/scratch
cat /proc/sys/kernel/random/boot_id > boot-before
findmnt -rn -M "$PWD" -o UUID,MAJ:MIN,OPTIONS
df -B1 --output=avail "$PWD"
systemctl mask docker.service docker.socket containerd.service
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends bash coreutils diffutils hostname tar util-linux curl jq openssl zstd ca-certificates docker.io docker-compose-v2
install -d /etc/docker /etc/containerd
printf '%s\n' '{"data-root":"/srv/bench/docker"}' > /etc/docker/daemon.json
printf '%s\n' 'version = 2' 'root = "/srv/bench/containerd"' > /etc/containerd/config.toml
for service in docker containerd; do
  drop=/etc/systemd/system/$service.service.d
  install -d "$drop"
  printf '[Unit]\nRequiresMountsFor=/srv/bench\n' > "$drop/bench.conf"
done
systemctl unmask containerd.service docker.socket docker.service
systemctl daemon-reload
systemctl enable --now containerd.service docker.service
docker info --format '{{.DockerRootDir}} {{.NCPU}} {{.MemTotal}}'
cat boot-before
```

Record this evidence privately outside the machine. Reboot once through the provider and wait for cloud-init. Reconfirm the same two provider disk IDs. Set `UUID` again from the original record, independently of the guest.

```bash
set -euo pipefail
test "$(id -u)" = 0
test "$(cat /run/cloud-init/cloud-id)" = scaleway
cd /srv/bench
mountpoint -q "$PWD"
test "$(cat boot-before)" != "$(cat /proc/sys/kernel/random/boot_id)"
test "$(findmnt -rn -M "$PWD" -o UUID)" = "${UUID,,}"
test "$(findmnt -rn -M "$PWD" -o MAJ:MIN)" != "$(findmnt -rn -M / -o MAJ:MIN)"
[[ ,$(findmnt -rn -M "$PWD" -o OPTIONS), == *,rw,* ]]
test ! -e run
test ! -e stage
test "$(stat -c %a scratch)" = 700
(( $(df -B1 --output=avail "$PWD" | tail -1) >= 24000000000 ))
test "$(docker info --format '{{.DockerRootDir}}')" = /srv/bench/docker
for unit in docker containerd; do
  systemctl is-active --quiet "$unit.service"
  paths=$(systemctl show --property=RequiresMountsFor --value "$unit.service")
  [[ " $paths " == *" /srv/bench "* ]]
done
findmnt -rn -M "$PWD" -o UUID,MAJ:MIN,OPTIONS
cat /proc/sys/kernel/random/boot_id
df -B1 --output=avail "$PWD"
```

Keep the post-boot evidence. Abort on a lost mount. The launcher checks both actual daemon roots, including the open containerd Bolt database, before pulling or claiming the volume.

## Stage and launch once

On the operator workstation use the authenticated, host-key-pinned root SSH target `$VM`. Use the reviewed checkout at the pinned revision with the original read-only input directories. Stream only the allowlist. Keep the stream private.

```bash
set -euo pipefail
umask 077
main=/home/antoinefa/src/matchID/matchID
cd "$main/tmp/worktrees/bench-rehearsal/packages/engine-bench/campaign"
git diff --quiet 391c7e141b79036c4daeb05d45ac603fd9d48448 -- ../../engine-bench ../../deces-dataprep/projects/deces-dataprep
export TMPDIR="$(cd ../../../tmp && pwd -P)"
export BUNDLE_SRC="$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"
export SAMPLE="$BUNDLE_SRC/../../dataprep-sample"
export BENCH_REFS_DIR="$main/packages/deces-backend/backend/data"
bash stage-rehearsal.sh sample |
  ssh -o StrictHostKeyChecking=yes "$VM" 'set -eu; umask 077; cd /srv/bench; mountpoint -q "$PWD"; mkdir -m 700 stage; tar -xf - -C stage'
```

Use one supervised foreground shell on the VM. Start no second job.

```bash
set -euo pipefail
umask 077
cd /srv/bench
mountpoint -q "$PWD"
install -d -m 0700 scratch
export TMPDIR=/srv/bench/scratch
unset PAIR_FIRST PAIR_MODE DOCKER_CONTEXT DOCKER_HOST VM_SLOT VM_ROLE VM_DISK_GB BENCH_ROOT BENCH_PROFILE
timeout -k 30s 25m bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-pair
```

During the first engine run, verify independently that `flock -n /run/bench-bootstrap.lock true` exits 1. Verify release after exit. Require 27,005 indexed records and 55 subchunks on each engine, snapshot, restore, alias, U/B/M, positive mixed overlap, DONE, archive verification and `teardown verified`. Record search differences separately. Inspect only the collected aggregates and label-scoped counts. On failure retain only stage, exit status and safe counters.

The driver is limited to 0.75 CPU and 1 GiB. Each engine has 1.5 CPUs and 4 GiB. Dataprep adds 1.5 CPUs and 4 GiB during ingest. Serving replaces it with the backend at 1.25 CPUs and 2 GiB plus Redis at 0.25 CPU and 640 MiB. Peak configured sums are 3.75 CPUs and 9 GiB. The short volume owner helper runs before each engine. The host, Docker and filesystem cache share the remaining capacity.

## Verify the return and destroy

After successful exit use the same workstation shell and a fresh destination. The VM's collected directory already contains the checked archive and extracted JSON.

```bash
set -euo pipefail
umask 077
dest=$(mktemp -d "$TMPDIR/returned.XXXXXXXX")
remote_host=$(ssh -o StrictHostKeyChecking=yes "$VM" 'hostname -s')
ssh -o StrictHostKeyChecking=yes "$VM" 'cd /srv/bench/run/paired/collected/rehearsal && tar -cf - .' | tar -xf - -C "$dest"
cd "$dest"
jq -e --arg h "$remote_host" '.marker=="DONE" and .slot=="rehearsal" and .host==$h and .evidence_complete and
  (.runId|test("^bench-[a-f0-9-]{36}$")) and .archive.file==(.runId+".tar.zst")' DONE.json >/dev/null
jq -r '.archive|.sha256+"  "+.file' DONE.json | sha256sum -c --status
run=$(jq -r .runId DONE.json)
for side in es surch; do
  jq -e '.docs==27005 and .subchunks==55 and .snapshot and .restore' "$run/$side-index.json" >/dev/null
  jq -e '.speed=="--u100" and .U.searches==213 and .M.searches==213 and .M.overlap>0 and .B.bulk and .M.bulk' "$run/$side-search.json" >/dev/null
done
```

Destroy the VM, both disks including detached storage, temporary IP, security group, rules and any other scoped resources even if collection failed. Confirm empty inventory by ID. Return the safe counters, lock and storage checks, cost and deletion receipt. Keep raw inputs, query values, credentials, host logs and inspect dumps out of reports.
