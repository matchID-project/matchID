#!/usr/bin/env bash
# Stream only the files used by the paired runner. Never stream a whole checkout,
# cache, Docker context, /etc/bench or backend data directory.
set -euo pipefail
[[ ! -t 1 && $# == 1 && ($1 == sample || $1 == monthly || $1 == scale) ]] ||
  { echo 'stage-rehearsal requires sample, monthly or scale and a non-terminal output stream' >&2; exit 2; }
B=$(cd -- "$(dirname -- "$0")" && pwd)
: "${BENCH_REFS_DIR:?}" "${BUNDLE_SRC:?}"
(cd "$BENCH_REFS_DIR" && sha256sum -c --strict --status "$B/rehearsal-refs.sha256") ||
  { echo 'reference checksum mismatch' >&2; exit 1; }
jq -e '. == {}' "$BENCH_REFS_DIR/userDB.json" >/dev/null ||
  { echo 'expected an empty rehearsal user database' >&2; exit 1; }
payload=(packages/engine-bench/{formes,profil,smtp-sink}.mjs
  packages/engine-bench/campaign/{csv-probe,csv-report,csv-shapes,sample-pool,wide-probe}.mjs
  packages/engine-bench/campaign/{paired-meter,phase-client,phase-diagnosis,probe-deadlines,index-clock,linux-counters,phase-resources,f16-projection}.mjs
  packages/engine-bench/campaign/{live-rehearsal,rehearsal-observer,reframe,attempts,link-client,contracts,u100-plan,comparison,serving,native-restore,monthly,phase-0,phase-gate,timed-search,evidence,clock-probe,es-audit,observer-worker}.mjs
  packages/engine-bench/campaign/{live-rehearsal,pair-config,rehearsal-ram,bootstrap,pack,collect}.sh
  packages/engine-bench/campaign/{criteres.json,rehearsal-refs.sha256}
  packages/deces-dataprep/projects/deces-dataprep/{datasets/{deces_csv,deces_index,deces_src,oppositions_rgpd},recipes/deces_dataprep,s3connector}.yml)
if [[ $1 == sample ]]; then
  (cd "$SAMPLE" && sha256sum -c --strict --status "$B/rehearsal-input.sha256") ||
    { echo 'sample checksum mismatch' >&2; exit 1; }
  payload+=(packages/engine-bench/campaign/rehearsal-input.sha256)
  inputs=(-C "$SAMPLE" deces-1970.txt.gz fichier-opposition-deces-261209.csv.gz)
elif [[ $1 == scale ]]; then
  opposition=fichier-opposition-deces-261209.csv.gz
  (cd "$SAMPLE" && grep -F "  $opposition" "$B/rehearsal-input.sha256" | sha256sum -c --strict --status) ||
    { echo 'opposition checksum mismatch' >&2; exit 1; }
  payload+=(packages/engine-bench/campaign/{scale-input.sh,scale-input-count.mjs,scale-guard.mjs,scale-index-validation.mjs,scale-dataprep-patch.mjs,scale-csv-decision.mjs})
  inputs=(-C "$SAMPLE" "$opposition")
else
  # The full monthly objects are staged separately by the owner in stage/input.
  payload+=(packages/engine-bench/campaign/monthly-input.sha256)
  inputs=()
fi
tar --create --file=- --owner=0 --group=0 --numeric-owner --no-recursion \
  --transform='s,^\(communes.json\|wikidata.json\|userDB.json\|disposable-mail.txt\)$,refs/\1,' \
  --transform='s,^\([^/]*\.gz\)$,input/\1,' \
  -C "$B/../../.." "${payload[@]}" \
  -C "$BUNDLE_SRC" inputs/images/{matchid_matchid-backend_0.4.0-300ef7,matchid_deces-backend_engine-bench-ref10k,redis_7.2-alpine}.tar \
  -C "$BENCH_REFS_DIR" communes.json wikidata.json userDB.json disposable-mail.txt "${inputs[@]}"
