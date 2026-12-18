#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
work=$(mktemp -d "$here/.work-workflows.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"

# Check each producer, including both expansions of the small snapshot matrix.
node - "$root" <<'JS'
const fs = require('node:fs')
const assert = require('node:assert/strict')
const yaml = require('yaml')
const read = name => yaml.parse(fs.readFileSync(process.argv[2] + '/.github/workflows/' + name + '.yml', 'utf8'))
const ci = read('ci'), cd = read('cd'), monthly = read('dataprep-monthly')
assert.match(ci.concurrency.group, /github\.ref/)
const writer = ci.jobs['deces-dataprep-locally']
assert.equal(writer.concurrency.queue, 'max')
assert.equal(writer.concurrency['cancel-in-progress'], false)
assert.doesNotMatch(writer.concurrency.group, /\$/)
for (const size of ['small', 'year']) {
  const job = cd.jobs['ensure-dataprep-' + size + '-snapshot']
  assert.deepEqual(job.concurrency, writer.concurrency)
  if (size === 'small') assert.equal(job.strategy.matrix.dataset.length, 2)
}
for (const key of ['deces-backend-tests', 'deces-backend-artillery', 'deces-ui-pull-request-test']) {
  const job = ci.jobs[key]
  assert(job.needs.includes('deces-dataprep-locally'))
  const restore = job.steps.find(s => s.env?.ES_BACKUP_NAME)
  assert.match(restore.env.ES_BACKUP_NAME, /needs\.deces-dataprep-locally\.outputs\.snapshot_name/)
  assert.equal(restore.env.ES_REPOSITORY_READONLY, 'true')
}
assert.match(monthly.jobs['dataprep-monthly'].if, /needs\.production\.outputs\.supported == 'true'/)
const worker = monthly.jobs['dataprep-monthly'].steps.find(s => s.name === 'Run dataprep full remote-all')
assert.match(worker.if, /steps\.checked\.outputs\.reuse != 'true'/)
for (const part of ['dataprep_version', 'data_version']) {
  assert(worker.env['EXPECTED_' + part.toUpperCase()].includes('steps.checked.outputs.' + part))
}
assert.match(monthly.jobs['dispatch-release-prod'].if, /force_restore == 'true'/)
fs.writeFileSync('context', monthly.jobs.production.steps.find(s => s.id === 'context').run)
fs.writeFileSync('dispatch', monthly.jobs['dispatch-release-prod'].steps[0].run)
JS
echo 'All dev writers share the maximum queue and CI restores use the read-only pin'

# No network. Only the production metadata endpoint is accepted.
cat > gh <<'EOF2'
#!/usr/bin/env bash
set -eu
case "$*" in
  'api repos/fixture/actions/workflows/release-prod.yml/runs?status=success&per_page=50')
    printf '{"workflow_runs":[{"id":1,"run_attempt":1,"updated_at":"2025"},{"id":2,"run_attempt":%d,"updated_at":"2026"}]}\n' "${ATTEMPT:-1}" ;;
  'run download 2 -n release-prod-metadata -D .release')
    [[ -z ${EXPIRED:-} ]] || { echo 'no valid artifacts found to download' >&2; exit 1; }
    mkdir -p .release
    printf 'prod_tag=v2026.12.18.1\nrelease_kind=%s\nsnapshot_name=esdata_12345678_aaaaaaaa\n' "${KIND:-data_only}" > .release/release-prod-metadata.txt ;;
  'workflow run release-prod.yml '*) echo "$*" > requested ;;
  'run list '*) echo '[{"databaseId":4,"createdAt":"2099","displayTitle":"Release prod data_only esdata_12345678_bbbbbbbb"}]' ;;
  'run watch 4 --exit-status --interval 30') ;;
  *) exit 1 ;;
esac
EOF2
# Annotated prod tags: the newest belongs to another run and must be skipped.
cat > git <<'EOF2'
#!/usr/bin/env bash
case $1 in
  rev-parse) echo 0123456789012345678901234567890123456789 ;;
  merge-base) exit 0 ;;
  cat-file) [[ -z ${LEGACY:-} ]] ;;
  tag)
    [[ $2 == -l ]] || exit 1
    if [[ $3 == 'v[0-9]*' ]]; then
      [[ -n ${NOTAG:-} ]] || printf 'v2026.12.19.1\nv2026.12.18.1\n'
    elif [[ $3 == '--format=%(contents)' && $4 == v2026.12.19.1 ]]; then
      printf 'prod_tag=v2026.12.19.1\nrelease_kind=data_only\nsnapshot_name=esdata_99999999_99999999\nworkflow_run_id=9\n'
    elif [[ $3 == '--format=%(contents)' && $4 == v2026.12.18.1 ]]; then
      printf 'prod_tag=v2026.12.18.1\nrelease_kind=app_and_data\nsnapshot_name=esdata_12345678_cccccccc\nworkflow_run_id=2\n'
    else
      exit 1
    fi ;;
  *) exit 1 ;;
esac
EOF2
chmod +x git gh
export PATH="$work:$PATH" GITHUB_OUTPUT=$work/output GITHUB_STEP_SUMMARY=$work/summary
export GITHUB_REPOSITORY=fixture GH_REPO=fixture
context() { rm -rf .release output summary; bash context > log; }
paused() { [[ ! -s output ]] && grep -Fq '### Dataprep Monthly paused' summary && grep -Fq "::$1::" log && grep -Fq "$2" summary; }

# M-A: a legacy prod tag pauses visibly without failing the job.
LEGACY=1 context
paused error 'no new RGPD opposition updates until an app_and_data Release Prod'
# M-D: an explicit hold and a rollback both stop the refresh.
MONTHLY_HOLD=1 context
paused warning 'DATAPREP_MONTHLY_HOLD is set'
KIND=rollback context
paused warning 'rolled back to esdata_12345678_aaaaaaaa'
KIND=rollback INPUT_RESUME_AFTER_ROLLBACK=true context
grep -Fxq supported=true output
# M-E: an expired artifact falls back to the annotation of the same run.
EXPIRED=1 context
grep -Fxq previous_snapshot_name=esdata_12345678_cccccccc output
grep -Fq '::warning::Release metadata artifact of run 2 is unavailable' log
EXPIRED=1 NOTAG=1 context
paused error 'No metadata for the latest successful Release Prod run 2'
context
grep -Fxq supported=true output
grep -Fxq previous_snapshot_name=esdata_12345678_aaaaaaaa output
echo 'Legacy tags, holds, rollbacks and expired metadata pause visibly; expired metadata falls back to the prod tag'

export PREVIOUS_SNAPSHOT_NAME=esdata_12345678_aaaaaaaa PROD_TAG=v2026.12.18.1
export SOURCE_RUN=2 SOURCE_ATTEMPT=1 DATA_VERSION=bbbbbbbb DATAPREP_VERSION=12345678
export SNAPSHOT_NAME=esdata_12345678_bbbbbbbb FORCE_RESTORE=true
ATTEMPT=2 bash dispatch
[[ ! -e requested ]]
MONTHLY_HOLD=1 bash dispatch
[[ ! -e requested ]]
if PREVIOUS_SNAPSHOT_NAME=esdata_99999999_bbbbbbbb bash dispatch; then exit 1; fi
[[ ! -e requested ]]
bash dispatch
grep -Fq 'release_kind=data_only' requested
grep -Fq "snapshot_name=$SNAPSHOT_NAME" requested
echo 'Holds, newer release attempts and unchanged data suppressed dispatch'
