# matchID on Kubernetes - local k3s, dev and prod overlays

Experimental k8s manifests for matchID. Wired into CI via
`.github/workflows/k8s-smoke.yml` (k3d-local smoke on push/PR/manual
dispatch). Can also be driven by hand on a local k3d cluster or against the
Kapsule tenants owned by `rhanka/poc-k8s`.

## Environment tiers (target topology)

| Tier        | Cluster                                     | Overlay                  | Lifecycle                                     |
| ----------- | ------------------------------------------- | ------------------------ | --------------------------------------------- |
| **CI**      | k3s in GH Actions (or k3d if a local runner is free) | `overlays/local`         | Ephemeral per job — bring up, smoke, tear down |
| **Dev**     | Shared poc-k8s cluster on OVH (BHS); `dev.deces.matchid.io` resolves there | `overlays/dev`           | Long-running tenant, namespace `matchid-dev`; deces-backend/ui scaled to zero by KEDA |
| **Prod**    | Scaleway Kapsule prod tenant                | `overlays/prod`          | Stable release runtime, namespace `matchid-prod` |

`test.deces.matchid.io` is retired as a CD target. Prod validation now happens
inside `.github/workflows/release-prod.yml` before traffic cutover.

Local k3d runs are convenient when the laptop has headroom; CI falls back to
k3s when local is saturated. `overlays/local` is shared between both — it just
needs a working k3s/k3d.

## Layout

```
deploy/k8s/
├── base/                  # vendor-agnostic manifests (Deployments, Services, ES STS)
├── overlays/
│   ├── local/             # k3d / k3s-local: NodePort, hostPath PV, no nodeSelector
│   ├── poc/               # legacy single-namespace PoC smoke overlay
│   ├── dev/               # matchid-dev: 24/7 dev endpoint
│   ├── prod/              # matchid-prod: release-prod runtime
│   └── test/              # retired matchid-test overlay kept for historical reference
└── local/                 # alias overlay used by the `apply-local` Make target
```

`base/` declares the four workloads :

| Workload          | Image                                                | Port  | Notes                                    |
| ----------------- | ---------------------------------------------------- | ----- | ---------------------------------------- |
| deces-backend     | `matchid/deces-backend:latest`                       | 8080  | Node.js API, talks to ES via `ES_URL`    |
| deces-ui          | `matchid/deces-ui:latest`                            | 8083  | Nginx reverse-proxy + static UI          |
| elasticsearch     | `docker.elastic.co/elasticsearch/elasticsearch:8.6.1`| 9200  | single-node, dev profile, JVM -Xmx512m   |
| redis             | `redis:alpine`                                       | 6379  | BullMQ broker for bulk/proof jobs        |

ES version aligned with the rest of the repo (`ES_VERSION=8.6.1` in
`packages/deces-infra/Makefile`, `packages/deces-dataprep/Makefile`,
`packages/dataprep-backend/Makefile`). Reconciliation with the poc-k8s
heap budget is M1 follow-up.

## Local flow (recommended: k3d)

`k3d` runs k3s inside Docker — fastest path on a dev box, no host changes.

**Prerequisites :**

- **Docker** + **kubectl** + **k3d** installed and on `PATH`.
- ≥ **15% free space on `/`** (or wherever `/var/lib/docker` lives). Below
  that, k3s's kubelet sets the `DiskPressure` taint on the node and no Pod
  can be scheduled — `kubectl describe node …` will show the taint, and
  every workload sits in `Pending`. Free disk (`docker system prune -af`,
  prune dataprep snapshots) then `make k3d-down && make k3d-up`.

```bash
# one-shot install
brew install k3d                                          # macOS
curl -s https://raw.githubusercontent.com/k3d-io/k3d/main/install.sh | bash  # linux

# spin up + apply
make -C deploy/k8s k3d-up
make -C deploy/k8s apply-local
make -C deploy/k8s port-forward                           # http://localhost:8083 → deces-ui
```

Alternative (host-mode k3s, requires root):

```bash
curl -sfL https://get.k3s.io | sh -                        # systemd service `k3s`
sudo k3s kubectl apply -k deploy/k8s/overlays/local/
```

Direct overlay applies and the Make apply targets use the content-version tag
in `base/deces-ui.deployment.yaml`. The tag needs to be available from CD, or
loaded into the local cluster for pre-publication testing. CD publishes the
version printed by `make -s artifact-version-deces-ui` alongside its `dev`
alias. Keep the base pin on a published hardened image when updating it.

## Kapsule tenant flow

Once the `matchid-dev` and `matchid-prod` tenants land in `rhanka/k8s-ops`
(see `requests/matchid.md`):

```bash
export KUBECONFIG=/path/to/matchid-dev.kubeconfig
kubectl apply -k deploy/k8s/overlays/dev/
kubectl -n matchid-dev wait --for=condition=available --timeout=10m deploy/deces-backend deploy/deces-ui
```

For a manual production runtime update, drain bulk work as described in the
first cutover step below, then run the image-verified apply target.

```bash
export KUBECONFIG=/path/to/matchid-prod.kubeconfig
make -C deploy/k8s apply-prod
```

The production overlay contains the runtime resources. Release Prod selects
the snapshot and submits the Elasticsearch restore Job. Use Release Prod for
the correction attachment cutover as well.

The `dev` and `prod` overlays assume:

- `matchid-dev` and `matchid-prod` namespaces, quotas and NetworkPolicies are
  owned by the poc-k8s/k8s-ops repo,
- prod workloads target the Scaleway-managed pool label
  `k8s.scaleway.com/pool-name=matchid`,
- a `scw-bssd` StorageClass for ES persistence,
- Traefik standard `Ingress` with `ingressClassName: traefik`,
- cert-manager `letsencrypt-prod` ClusterIssuer.

The legacy `overlays/poc` remains for old manual smokes against namespace
`matchid`; it is still burst-only and now scales Redis to 0 at rest too.

## K8s CD

`.github/workflows/cd.yml` owns the automatic dev application deploy:
after the `deces-backend` and `deces-ui` image jobs finish, `deploy-dev-k8s`
applies `overlays/dev/` to `matchid-dev` and smokes
`dev.deces.matchid.io`. The legacy VM deploy for `dev-deces.matchid.io` is no
longer part of CI. The image jobs also rebuild a `deces-backend`/`deces-ui`
image whose repo-resolved tag is missing from Docker Hub (for instance after a
run cancelled by the `cd-${ref}` concurrency group, whose change the next
push no longer sees in its diff), and that rebuild triggers the dev deploy.

Since 2026-09-15 the platform scales `deces-backend` and `deces-ui` in
`matchid-dev` to zero when idle (KEDA HTTP add-on, poc-k8s
`tenants/matchid-dev/40-scale-to-zero.yaml`: `HTTPScaledObject` min 0 / max 1,
300 s idle). The platform Ingress `keda/deces-s2z` routes the host to the KEDA
interceptor, which wakes the Deployment on the first request (cold start
~10-30 s). Elasticsearch and Redis stay always on. Consequences for the dev
overlay and both dev deploy jobs:

- the overlay removes `spec.replicas` from both Deployments: KEDA owns the
  replica count, and a CI that sets it is reverted to 0 seconds later;
- the overlay renders no Ingress, and both deploy jobs delete the legacy
  tenant Ingress `matchid-dev/deces` if still live: on the same host its
  longer `/deces/api/v1` rule wins in Traefik and bypasses the interceptor, so
  KEDA would not see that traffic and would scale a busy backend to zero;
- `deploy/k8s/scripts/smoke-scale-to-zero.sh` checks the applied image tags,
  waits for the rollout, then smokes `/deces/api/v1/readiness` and `/` through
  the public host with retries, which wakes the pods. A pod port-forward or a
  `wait --for=condition=Available` cannot prove a scaled-to-zero deploy.

`.github/workflows/cd-k8s.yml` remains available for dev K8s manifest changes
and manual dev deploys with tenant-scoped kubeconfigs:

- `KUBE_CONFIG_DATA_DEV` for `matchid-dev`.

On `main` pushes touching `deploy/k8s` or the K8s workflow itself,
`cd-k8s.yml` deploys `overlays/dev/` with image tags resolved from the repo
artifact versions. Manual dispatch targets `dev`.

`.github/workflows/release-prod.yml` owns prod. It keeps prod tag resolution
and snapshot production, then deploys `overlays/prod/` with
`KUBE_CONFIG_DATA_PROD`, applies backend/mail/logging/seed/Elasticsearch S3
and proofs storage secrets, restores the selected snapshot, smokes
`/healthcheck` through Traefik, cuts the Cloudflare `deces.matchid.io` A record
over to `TRAEFIK_LB_IP_PROD` in DNS-only mode, and verifies S3/New Relic log
delivery before the release job passes.

`make -C deploy/k8s apply-prod` resolves the same content versions from the
local checkout and checks their registry manifests before applying any secrets.
Drain bulk work before every backend replacement as described in the first
step below. Use the full release workflow for the correction attachment cutover.

### Correction attachment cutover

1. Pause bulk submissions, drain queued and active work, and leave completed
   results available through their download retention window. Bulk files use
   an encryption IV generated at process startup. Keep submissions paused
   through the last backend restart.
2. Block new `POST /deces/api/v1/id/{id}` requests at ingress, including
   authenticated admin reviews, and suspend any clients with direct backend
   access. Leave the old pod running and wait for every in-flight correction
   and review to finish. Restrict access to the proofs and temporary upload
   trees to trusted writers and suspend other filesystem writers during
   migration. Keep the block in place through retrieval verification.
   The hardened backend also supports `CORRECTION_WRITES_PAUSED=true` in
   `deces-backend-secrets` at process startup. It returns HTTP 503 for both
   writes while reads stay available. Use the ingress block for the first
   cutover so enabling maintenance cannot recreate the old pod.
3. Check free space on the `deces-backend-data` PVC at `/data` with `df -h /data`
   from a container that mounts it. Allow for migrated PDFs, peak bulk job
   files and new correction uploads on the shared 20 GiB volume. Check free
   space at the migration destination too if the old pod uses separate storage.
   With writes drained, take the final inventory on the old pod. Use a
   restricted directory for the inventory and a pre-migration copy of the
   proofs tree. Keep the original reference mapping and legacy PDF bytes in
   an off-pod recovery copy. The tool reports counts on stderr and writes
   correction IDs and SHA-256 hashes of recoverable or already stored PDFs to
   stdout.

   ```sh
   umask 077
   kubectl -n matchid-prod exec -i "$OLD_POD" -c deces-backend -- node - inventory \
     < deploy/k8s/scripts/migrate-legacy-proofs.cjs > proofs-before.jsonl
   ```

4. On that same pod, repeat the command with `node - migrate` and save stdout
   as `proofs-after.jsonl`. The tool accepts legacy temporary uploads only from
   the old Multer temp directory with the generated filename and a PDF header.
   It copies recoverable PDFs under their person's directory and replaces each
   correction JSON with its volume-relative reference. Compare the sorted
   inventories to confirm every PDF retained its bytes. Review the skipped and
   unavailable counts before proceeding. Unexpected losses hold the cutover.
5. Run or wait for the proofs backup, then check the migrated tree against
   the configured bucket and branch. From the backup environment, use
   `rclone check /data/proofs "$target" --one-way --download` with the backup's
   root-marker exclusions. Confirm that every referenced PDF and its correction
   JSON match the backup.
6. After verifying the off-pod backup, confirm both content-version manifests
   have been published and dispatch **Release Prod** with `release_kind`
   `app_and_data` and the reviewed application SHA as `app_ref`. Leave
   `snapshot_name` empty to build a snapshot on a worker checked out at that
   exact commit. To reuse an existing snapshot, first verify it independently
   against the production repository in the Scaleway bucket
   `fichier-des-personnes-decedees-elasticsearch` from an authorized
   Elasticsearch endpoint (`ES_URL`) where `matchID` is registered against that
   bucket (with `SNAPSHOT_NAME` set to the candidate and `EXPECTED_DATA_VERSION`
   set to the approved run's `data_version`):

   ```bash
   snapshot_metadata=$(curl -fsS "$ES_URL/_snapshot/matchID/$SNAPSHOT_NAME") &&
     jq -e --arg name "$SNAPSHOT_NAME" --arg version "$EXPECTED_DATA_VERSION" '
       .snapshots | any(.snapshot == $name and .state == "SUCCESS"
         and (.indices | index("deces") != null)
         and ($version | test("^[0-9a-f]{8}$"))
         and (.snapshot | test("^esdata_[0-9a-f]{8}_[0-9a-f]{8}$"))
         and (.snapshot | endswith("_" + $version)))
     ' <<< "$snapshot_metadata"
   ```

   Proceed only if the check returns `true`, record the verified name and data
   version with the cutover evidence, and enter that verified name as
   `snapshot_name` while keeping the reviewed SHA as `app_ref`. The workflow
   checks both images in the registry after selecting the snapshot and before
   accessing the cluster. Keep writes blocked throughout the rollout. To pause
   writes in the replacement as well, set the Actions variable
   `CORRECTION_WRITES_PAUSED` to `true` before dispatch and confirm both a user
   submission and an admin review return HTTP 503 there.
7. From the new pod or its port-forward, fetch
   `/deces/api/v1/updates/proof/{personId}-{updateId}`
   for each inventory entry. Require HTTP 200 and compare the downloaded SHA-256
   to the recorded value. After those checks pass, restore correction and review
   traffic and verify a new write. If using the backend flag, run
   `make -C deploy/k8s backend-secrets NAMESPACE=matchid-prod CORRECTION_WRITES_PAUSED=false`
   to clear the pause and restart the hardened pod before reopening traffic.
   Clear the Actions variable for future releases as well. Resume bulk
   submissions after the final restart and verify a fresh upload through download.

The legacy image cannot read migrated relative PDF references. To return to
that image, keep writes frozen and restore the original correction JSON and
legacy PDF bytes together at the original paths from the recovery copy.

The backend uses umask `0002` to let the restore account write into proof
directories that inherit GID `65532`. This also permits group writes to new
bulk files. The Kubernetes init container currently sets existing data modes
to `0777`. Before cutover, check the restore account's effective groups, the
numeric GID mapping and which workloads or host accounts can access the volume.
Limit access to trusted writers.

The backend accepts one PDF of up to 100 MB (100,000,000 bytes) per correction.
Multipart correction and review forms accept up to 64 text fields of 16 KiB each.

Prod DNS cutover uses `CDN_DNS_TOKEN` with Cloudflare `Zone:DNS:Edit` and
`Zone:Read` on `matchid.io`; `CDN_TOKEN` is kept for cache purge.

Prod ingress has no Scaleway load balancer. Traefik (`traefik-direct`, namespace
`traefik`) binds hostPort 80/443 on the Kapsule node; the Kapsule security
group accepts inbound TCP 80/443. `TRAEFIK_LB_IP_PROD` therefore holds the
**node public IP**. Kapsule autohealing can replace the node and change that
IP: `.github/workflows/reconcile-prod-dns.yml` runs every 15 minutes, finds the
node that runs the ingress pod, smokes it directly and repoints the A record
(DNS only, TTL 60) when it differs. Cloudflare stays in DNS-only mode for this
host (no 100 MB proxy upload limit on bulk files).

The prod Elasticsearch StatefulSet keeps data on a Scaleway block storage PVC.
The restore Job is idempotent: it records the restored `SNAPSHOT_NAME` in
`.matchid-restore-state`, skips when the PVC already contains the requested
snapshot, and refuses to replace a different indexed snapshot unless
`FORCE_RESTORE=true`. When a restore is forced, it restores the snapshot into a
versioned index (`deces-<snapshot>`), waits for that index to become `green`,
then atomically switches the `deces` alias. It does not delete the live `deces`
index before the replacement is restored. Full prod releases set
`FORCE_RESTORE=true`; `data_only` releases require an explicit snapshot and
restore only when that snapshot differs or `FORCE_RESTORE=true`.

`.github/workflows/dataprep-monthly.yml` owns the monthly INSEE refresh. It runs
the existing remote dataprep producer, captures the new snapshot metadata, then
deploys the refreshed snapshot through `overlays/prod/` with the same K8s
secrets, health checks, certificate wait and S3/New Relic log verification as
the release workflow. It reads the metadata of the latest successful Release
Prod run (its `release-prod-metadata` artifact, or the annotation of the final
prod tag created by the same run once the artifact has expired) and dispatches
a `data_only` release only when the data suffix of the snapshot name changes.

Monthly pauses, without failing, in three cases. Each paused run ends green
with a warning or error annotation and a "Dataprep Monthly paused" entry in the
job summary:

- Manual hold: set the repository variable `DATAPREP_MONTHLY_HOLD` to any
  non-empty value (for example the reason and date). Monthly neither processes
  nor dispatches until the variable is cleared. The dispatch job checks it
  again just before dispatching.
- Rollback hold: when the latest successful Release Prod has
  `release_kind=rollback`, Monthly does not dispatch newer data over the
  rollback. It resumes after the next `data_only` or `app_and_data` release,
  or for a single run dispatched with `resume_after_rollback=true`.
- Legacy producer: a prod tag without `packages/deces-dataprep/checked-snapshot.sh`
  and `packages/tools/datagouv-download.sh` receives no new death files and no
  RGPD opposition updates until an `app_and_data` Release Prod from a commit
  that contains them.

If neither the artifact nor a tag annotation records the latest release run,
Monthly also pauses with an error annotation until the next Release Prod.

## Dev log forwarding

`overlays/dev` includes a `matchid-log-forwarder` Fluent Bit DaemonSet on the
default Kapsule pool. It tails `/var/log/containers/*_matchid-dev_*.log`,
excludes its own pod logs, and forwards dev logs to:

- Scaleway Object Storage:
  `s3://<LOG_S3_BUCKET>/<LOG_S3_PREFIX>/YYYYMMDD/YYYYMMDD-HHMM_<uuid>.jsonl`
- New Relic EU Log API with `service.name=deces-matchid-dev`,
  `environment=dev` and `k8s.namespace.name=matchid-dev`.

Create or refresh the K8s Secret from local `artifacts`/env before applying the
dev overlay:

```bash
export KUBECONFIG=/path/to/matchid-dev.kubeconfig
make -C deploy/k8s log-forwarder-secrets NAMESPACE=matchid-dev
kubectl apply -k deploy/k8s/overlays/dev/
```

The Make target derives `LOG_S3_BUCKET` and `LOG_S3_PREFIX` from `LOG_BUCKET`
(`matchid-backups/deces-ui/log` becomes
`s3://matchid-backups/deces-ui/log/k8s/matchid-dev/...`). It uses
`TOOLS_STORAGE_ACCESS_KEY`/`TOOLS_STORAGE_SECRET_KEY` by default, matching the
legacy VM monitoring path, and falls back to `STORAGE_ACCESS_KEY`/
`STORAGE_SECRET_KEY` if the tools credentials are not present.

## What's not yet wired

- **OIDC auth** — matchID OTP / SMTP flow is wired through the
  `deces-backend-secrets` Secret. K8s uses `K8S_SMTP_PORT=2587` by default
  because standard SMTP ports `25`/`465`/`587` are blocked from the Kapsule pod
  network; override it explicitly only after re-testing TCP from a backend pod.
- **Surch swap** — the long-term plan is to drop the ES StatefulSet
  and point `deces-backend` at the surch tenant's `surch-api` Service.
  Blocked on the DSL inventory in `EXPERIMENT_SURCH.md`.
- **Secrets** — backend secrets (`BACKEND_TOKEN_KEY`, SMTP creds,
  etc.) are declared as `envFrom: secretRef`; `make -C deploy/k8s apply-dev`
  applies `deces-backend-secrets` first from local root `artifacts`/environment
  values. Prod release applies `prod-runtime-secrets` only for `app_and_data`
  releases, and always applies `prod-restore-secrets` for the requested
  snapshot restore.
- **Dataprep runtime** — `deces-dataprep` still runs on the existing remote
  dataprep producer path from CI. The prod consumer side is K8s: monthly
  refreshes restore the produced snapshot into the prod ES StatefulSet instead
  of provisioning a GP1-XS app VM.
- **Long-running jobs and proofs storage** — prod `deces-backend` mounts
  `/data` from the `deces-backend-data` PVC, so `$JOBS` and `$PROOFS` survive
  backend pod deletion and node rescheduling for the single-replica prod
  topology. The prod backend pod also restores `/data/proofs` from the legacy
  `PROOFS_BUCKET/master` object-storage path on first boot when the PVC has no
  update JSONs. The restore copies correction JSONs and attachments. The
  `backup-proofs` sidecar copies new and changed files to the same bucket path.
- **Redis persistence** — Redis is an in-cluster StatefulSet with append-only
  persistence. Keep backend at one prod replica unless the queue and `/data`
  semantics are reworked for concurrent workers.

## Resource sizing

Aligned with the poc-k8s intake (`requests/matchid.md`) :

| Pod            | CPU req / limit | RAM req / limit | Notes                       |
| -------------- | --------------- | --------------- | --------------------------- |
| deces-backend  | 100m / 500m     | 256Mi / 512Mi   | single replica              |
| deces-ui       | 50m  / 200m     | 64Mi  / 128Mi   | single replica              |
| elasticsearch  | 250m / 1500m    | 512Mi / 1Gi     | dev profile, 512m heap      |
| redis          | 25m  / 100m     | 32Mi  / 192Mi   | BullMQ broker, no eviction  |

Totals : **425m / 2300m CPU, 864Mi / 1856Mi RAM**. Quota tuning per
overlay is part of M1 (see `K8S_READINESS_AUDIT.md`).

## Bulk-match and interactive replay capture

The base backend Deployment mounts a dedicated `emptyDir` at
`/var/run/matchid/bulk-capture` with a `64Mi` size limit. The mount is present
only in the backend container. During the authorized production window the
overlay sets `BACKEND_BULK_CAPTURE_DIR` to that mount, `BACKEND_BULK_CAPTURE_RATIO=1`,
`BACKEND_SEARCH_CAPTURE_RATIO=1` and `BACKEND_BULK_CAPTURE_ENVELOPE_BYTES=262144`.
Both streams contain personal data. Never display the bodies. At merge replace
the disabled `1970-01-01T00:00:00Z` sentinel for `BACKEND_CAPTURE_UNTIL` in
`overlays/prod/deces-backend.prod.yaml` with the approved UTC merge time plus
26 hours. Save the exact value as `cutoff` in `YYYY-MM-DDTHH:MM:SSZ` format.
Run `bash deploy/k8s/tests/prod-manifest.sh` at merge. CI uses current UTC
and rejects deadlines beyond 26 hours. Missing, invalid, expired or more
distant values disable backend admission. Expiry on either the UTC or
monotonic clock closes both streams for that process.
Squash the window into one commit. Record `start=$(date -u +%FT%TZ)` immediately
before rollout. Once the sole new backend is running, verify its image and
supply its name and UID from that rollout. Require at least 60 GiB free on
the designated private workstation filesystem before initialization.

```bash
script=packages/deces-backend/scripts/export-bulk-window.sh
context=poc-979c11ad-9f84-4847-a334-c42a5e797976
window=$(bash "$script" --init "$context" "$pod" "$uid" "$start" "$cutoff") || exit $?
bash "$script" "$context" "$window"
bash "$script" --check "$window"
bash "$script" --check "$window" "$job_sha256"
```

Initialize once and poll every 10 seconds. Initialization binds the private
0700 directory to the context, pod UID, start, cutoff and process series.
The approved cutoff must match the pod and have at most 26 hours remaining.
Polls require both ratios at 1 and a live heartbeat at most 90 seconds old.
The poll lock covers both streams and cleanup of abandoned private exporter
partials. Keep files at 0600. Check exit 2 means discovery or incomplete
coverage. Independently confirm the successful client download and its job
SHA-256. Require targeted exit 0, `missingRecords=0`, `missing=0` and
`hourComplete=1`. CSV retries disqualify the job. Review the 60 minute
counts, loss counters, poll results and pod restarts. Retain the entire
series for scroll setup before the measured hour. An unresolved cursor,
inconsistent clocks or a snapshot gap over 90 seconds prevents certification.

**Stop and revert** immediately on poll exit 4 (50 GiB free-space floor or
10 GiB window budget), a permanent gap, rollout mismatch, stale heartbeat,
disabled capture or the deadline. Investigate poll exit 1 (failure) or 3
(overlap or delay) immediately. Abort if continuity cannot be established.
Never extend the cutoff to compensate. On success or abort, stop the timer,
wait for the service to finish and recheck any successful target. Revert the
squashed window commit on a branch from main, merge and release through
`app_and_data` with the verified served snapshot. Verify bulk ratio 0 and
absent search ratio, directory, cutoff and envelope overrides. Stopping the
timer alone leaves capture active until the cutoff. Preserve verified files
only under the authorized private retention policy.

The default and maximum application byte budget is 29 MiB per pod. The writer
reserves 16 MiB for 4 KiB block rounding across up to 4,096 files, 1 MiB for
directory overhead, and 2 MiB for reader headroom. Segments are at most 1 MiB
and only one pod-side exporter process can open a segment at a time. The
48 MiB estimate includes a pruned segment held open by an exporter. The pod's
volume is ephemeral, so export from the existing pods before replacing them.

The production backend Deployment and runtime image declare no
Elasticsearch `DEBUG` setting, Node diagnostic preload, or OpenTelemetry
provider or exporter. The Elasticsearch client transport can create spans
and record exceptions when a provider is installed. Its debug logger can
print request and response data when enabled. The Fluent Bit configuration
forwards container logs to S3 and New Relic. Verify that the effective pod
configuration, including injected environment, leaves payload logging and
tracing disabled before collection. [Backend capture and export instructions](../../packages/deces-backend/README.md)
