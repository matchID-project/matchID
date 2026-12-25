# One disposable rehearsal for k8s

Conductor, pass this to the k8s session for infrastructure validation. The local Docker volume run has a verified collection. The recorded F16 divergence blocks the large run. This orders one small infrastructure rehearsal only. No PRO2-L, fleet, campaign result, replacement ES timing or second attempt is authorized by this file.

## Scope and cost

- Use a fresh random suffix on `bench-pair-check-` for every resource. Use fr-par-2, one BASIC3-X2C-8G, amd64 Ubuntu 24.04, one disposable system disk, one **new 35 GB encrypted SBS 5k** data disk, one temporary IP if needed. No inbound public services. Allow SSH only from the operator, outbound registry and package downloads. No real S3 credentials on this VM.
- Before creation, record the run scope and arm independent scoped deletion at creation plus **45 minutes**. Stop on stock shortage, setup failure, missing supervision, nonzero exit, timeout or any volume identity mismatch. Budget at most €0.15 excluding VAT. Confirm current price fits before ordering. Do not substitute a larger machine. k8s owns creation, shutdown, deletion and inventory confirmation.
- Use code commit `3d82a90e` on `feat/bench-rehearsal` or its documentation-only successor. Do not give the VM any of the old user-data scripts. There is one foreground workload, launched once after a deliberate reboot. Set an independent host deadline as a second line of protection.

## Prepare before launch

1. Use the provider inventory to match the attached volume ID. Prepare its own ext4 filesystem once on the new device. Mount it at `/srv/bench` via one persistent `UUID=<filesystem UUID> /srv/bench ext4 defaults 0 2` entry. Keep `/srv/bench/run` absent. Use a root-owned stage directory with mode 0700. Never auto-select a disk by device name or size.
2. Install bash, coreutils, tar, util-linux, curl, jq, openssl, zstd and Docker with the Compose plugin. Before starting Docker, place its data-root at `/srv/bench/docker`, containerd's persistent root at `/srv/bench/containerd` and give both units `RequiresMountsFor=/srv/bench` under `[Unit]`. Verify Docker uses the local Unix socket. Place scratch under `/srv/bench/scratch`. Record volume ID, UUID, mount device number, available bytes, Docker root and boot ID outside the VM.
3. Reboot once and wait for cloud-init. Check `/run/cloud-init/cloud-id` is `scaleway`. Require a different boot ID and the same volume ID and UUID with a writable non-root mount, Docker and containerd both on that device, ≥ 24 GB free there. Record the post-boot evidence. If the mount was lost, stop and report it. Do not repair a failed rehearsal by hand.
4. Stream this **sample only** from the conductor's checkout to the new empty VM stage. Use the approved private SSH target for `$VM` and an authenticated host key. Do not print the stream.

```bash
set -euo pipefail
main=/home/antoinefa/src/matchID/matchID
cd "$main/tmp/worktrees/bench-rehearsal/packages/engine-bench/campaign"
export BUNDLE_SRC="$main/tmp/worktrees/run-m-fleet-ingest/tmp/run-mm3-prep/bundle-mm3"
export SAMPLE="$BUNDLE_SRC/../../dataprep-sample"
export BENCH_REFS_DIR="$main/packages/deces-backend/backend/data"
bash stage-rehearsal.sh sample |
  ssh "$VM" 'set -eu; umask 077; mountpoint -q /srv/bench; mkdir /srv/bench/stage; tar -xf - -C /srv/bench/stage'
```

## Execute once and collect

Run this as root on the VM. Use the k8s session's remote command channel. The owner timer stays active through cleanup.

```bash
set -euo pipefail
umask 077
cd /srv/bench
export TMPDIR=/srv/bench/scratch
timeout -k 30s 25m bash stage/packages/engine-bench/campaign/bootstrap.sh --rehearse-pair
```

During the first engine run, independently check `flock -n /run/bench-bootstrap.lock true` returns 1. Never launch a second job. Both engines must index 27,005 documents, snapshot and restore successfully, serve U/B/M, prove search and bulk overlap, and yield a verified archive. Report any response difference even if collection is DONE.

Copy only `/srv/bench/run/paired/collected/rehearsal/` back over the private connection into a new mode-0700 worktree evidence directory. Verify its marker, host, run ID and archive SHA-256 locally. Return aggregate JSON, the lock and mount results, observed cost, and evidence that no objects with the run label remain in Docker. No raw producer logs, queries, credentials, Docker inspect dumps or private inputs. On failure capture only the stage, exit code and safe counters.

Immediately destroy the scoped VM, both disks including detached storage, IP, temporary security group/rules and any other resource created for this run. Confirm an empty inventory by provider ID even on failure or if collection is missing. Report the outcome to the conductor. No retries.
