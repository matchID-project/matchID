#!/usr/bin/env bash
set -euo pipefail

repo=$1
path=$2
commit=$3
allow_generated_files=${4:-false}
operation=${5:-checkout}
expected_dataprep_version=${6:-}
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected a full commit SHA, got '$commit'" >&2
  exit 1
fi

check_tracked_files() {
  local tracked_changes entry file
  tracked_changes=$(GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=no)
  if [ -n "$tracked_changes" ]; then
    printf 'Tracked changes in worker checkout %s:\n%s\n' "$path" "$tracked_changes" >&2
    return 1
  fi

  git ls-files -z -v | while IFS= read -r -d '' entry; do
    file=${entry:2}
    if [[ ! -e "$file" && ! -L "$file" ]]; then
      printf 'Missing tracked file in worker checkout %s: %s\n' "$path" "$file" >&2
      return 1
    fi
    if [[ ${entry:0:1} == [Sa-z] ]]; then
      printf 'Hidden tracked file in worker checkout %s: %s\n' "$path" "$file" >&2
      return 1
    fi
  done
  if [ "$(git config --bool --get core.sparseCheckout)" = true ]; then
    printf 'Sparse worker checkout %s\n' "$path" >&2
    return 1
  fi
}

is_generated_dataprep_path() {
  local file=$1
  case "$file" in
    artifacts|packages/tools/artifacts|packages/deces-dataprep/artifacts|\
    packages/dataprep-backend/artifacts|packages/tools/.matchid-matchid-backend:*)
      # Make creates these files empty. Nonempty includes could change the build.
      [[ -f "$file" && ! -L "$file" && ! -s "$file" ]]
      ;;
    packages/dataprep-backend/docker-compose-local.yml)
      [[ -f "$file" && ! -L "$file" ]] &&
        cmp -s "$file" packages/deces-dataprep/docker-compose-local.yml
      ;;
    packages/dataprep-backend/tools)
      [[ -L "$file" && "$(readlink -f -- "$file")" == "$(pwd -P)/packages/tools" ]]
      ;;
    packages/dataprep-backend/projects/)
      local -a entries
      shopt -s dotglob nullglob
      entries=("$file"*)
      [[ ${#entries[@]} == 1 && -L "${entries[0]}" &&
        ${entries[0]} == "${file}deces-dataprep" &&
        "$(readlink -f -- "${entries[0]}")" == "$(pwd -P)/packages/deces-dataprep/projects/deces-dataprep" ]]
      ;;
    packages/dataprep-backend/log/*)
      local timestamp='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{6})?'
      [[ ${file#packages/dataprep-backend/log/} =~ ^${timestamp}-[[:alnum:]_-]+\.(log|reject\.csv)$ &&
        -f "$file" && ! -L "$file" ]]
      ;;
    data/|packages/tools/configured/|packages/tools/data/|packages/deces-dataprep/data/|\
    packages/dataprep-backend/upload/|\
    packages/dataprep-backend/models/|packages/dataprep-backend/backup/)
      return 0
      ;;
    .lastcommit|.data.sha1|.dataprep.sha1|.data.sha1.list|packages/dataprep-backend/.lastcommit|packages/dataprep-backend/config|\
    packages/deces-dataprep/config|packages/deces-dataprep/datagouv-to-storage|packages/deces-dataprep/datagouv-to-s3|\
    packages/deces-dataprep/check-s3|packages/deces-dataprep/repository-config|packages/deces-dataprep/repository-check|\
    packages/deces-dataprep/recipe-run|packages/deces-dataprep/s3-pull|packages/deces-dataprep/watch-run|\
    packages/deces-dataprep/backup|packages/deces-dataprep/backup-push|packages/deces-dataprep/repository-push|\
    packages/deces-dataprep/no-remote|packages/deces-dataprep/elasticsearch-restore|packages/deces-dataprep/full|\
    packages/deces-infra/elasticsearch-repository-plugin|packages/deces-infra/elasticsearch-repository-creds|\
    packages/deces-infra/elasticsearch-repository-config)
      [[ -f "$file" && ! -L "$file" ]]
      ;;
    *) return 1 ;;
  esac
}

check_untracked_files() {
  local file
  git ls-files --others --directory --no-empty-directory -z | while IFS= read -r -d '' file; do
    if [ "$allow_generated_files" != true ] || ! is_generated_dataprep_path "$file"; then
      printf 'Unexpected untracked file in worker checkout %s: %s\n' "$path" "$file" >&2
      return 1
    fi
  done
}

check_dataprep_version() {
  if [ -n "$expected_dataprep_version" ]; then
    local actual_dataprep_version
    actual_dataprep_version=$(cd packages/deces-dataprep && bash ./version.sh)
    if [ "$actual_dataprep_version" != "$expected_dataprep_version" ]; then
      printf 'Expected worker dataprep version %s, got %s\n' "$expected_dataprep_version" "$actual_dataprep_version" >&2
      return 1
    fi
  fi
}

if [ ! -e "$path/.git" ]; then
  case "$operation" in
    check) exit 0 ;;
    checkout) git init -q "$path" ;;
    *) printf 'Missing worker checkout %s\n' "$path" >&2; exit 1 ;;
  esac
fi

cd -- "$path"
check_tracked_files
check_untracked_files

case "$operation" in
  check)
    if [ "$(git rev-parse --verify HEAD 2>/dev/null)" = "$commit" ]; then
      check_dataprep_version
    fi
    exit 0
    ;;
  checkout)
    git fetch --no-tags "$repo" "$commit"
    git checkout --no-overwrite-ignore --detach "$commit"
    check_tracked_files
    check_untracked_files
    ;;
  verify) ;;
  *) printf 'Unknown checkout operation %s\n' "$operation" >&2; exit 1 ;;
esac

if [ "$(git rev-parse HEAD)" != "$commit" ]; then
  echo "HEAD in $path does not match $commit" >&2
  exit 1
fi

check_dataprep_version
