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
cat > gh <<'EOF'
#!/usr/bin/env bash
set -eu
case "$*" in
  'api repos/fixture/actions/workflows/release-prod.yml/runs?status=success&per_page=50')
    printf '{"workflow_runs":[{"id":1,"run_attempt":1,"updated_at":"2025"},{"id":2,"run_attempt":%d,"updated_at":"2026"}]}\n' "${ATTEMPT:-1}" ;;
  'run download 2 -n release-prod-metadata -D .release')
    mkdir -p .release
    printf 'prod_tag=v2026.12.18.1\nsnapshot_name=esdata_12345678_aaaaaaaa\n' > .release/release-prod-metadata.txt ;;
  'workflow run release-prod.yml '*) echo "$*" > requested ;;
  'run list '*) echo '[{"databaseId":4,"createdAt":"2099","displayTitle":"Release prod data_only esdata_12345678_bbbbbbbb"}]' ;;
  'run watch 4 --exit-status --interval 30') ;;
  *) exit 1 ;;
esac
EOF
cat > git <<'EOF'
#!/usr/bin/env bash
case $1 in
  rev-parse) echo 0123456789012345678901234567890123456789 ;;
  merge-base) exit 0 ;;
  cat-file) [[ -z ${LEGACY:-} ]] ;;
  *) exit 1 ;;
esac
EOF
chmod +x git gh
export PATH="$work:$PATH" GITHUB_OUTPUT=$work/output GITHUB_REPOSITORY=fixture GH_REPO=fixture
LEGACY=1 bash context
[[ ! -s output ]]
bash context
grep -Fxq supported=true output
grep -Fxq previous_snapshot_name=esdata_12345678_aaaaaaaa output
export PREVIOUS_SNAPSHOT_NAME=esdata_12345678_aaaaaaaa PROD_TAG=v2026.12.18.1
export SOURCE_RUN=2 SOURCE_ATTEMPT=1 DATA_VERSION=bbbbbbbb DATAPREP_VERSION=12345678
export SNAPSHOT_NAME=esdata_12345678_bbbbbbbb FORCE_RESTORE=true
ATTEMPT=2 bash dispatch
[[ ! -e requested ]]
if PREVIOUS_SNAPSHOT_NAME=esdata_99999999_bbbbbbbb bash dispatch; then exit 1; fi
[[ ! -e requested ]]
bash dispatch
grep -Fq 'release_kind=data_only' requested
grep -Fq "snapshot_name=$SNAPSHOT_NAME" requested
echo 'Legacy tags, newer release attempts and unchanged data suppressed dispatch'
