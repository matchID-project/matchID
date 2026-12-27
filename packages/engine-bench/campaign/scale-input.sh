#!/usr/bin/env bash
# Sourced by the scale runner. Keep record bytes on pipes and private disk.
scale_input_lines() {
  case "$1" in
    small) echo 100000 ;;
    medium) echo 300000 ;;
    full) echo 969803 ;;
    *) return 1 ;;
  esac
}

scale_prefix() {
  local source=$1 output=$2 lines=$3
  # Drain gzip so a corrupt input fails even after the prefix has been read.
  gzip -dc -- "$source" | LC_ALL=C awk -v n="$lines" 'NR <= n { print } END { if (NR < n) exit 1 }' |
    gzip -1 > "$output"
}

scale_input() {
  local step=$1 source=$2 opposition=$3 dest=$4 lines
  lines=$(scale_input_lines "$step") || return 1
  mkdir -m 700 "$dest"
  cp --reflink=auto -- "$opposition" "$dest/"
  case "$step" in
    small|medium) scale_prefix "$source/deces-1975.txt.gz" "$dest/deces-1975.txt.gz" "$lines" ;;
    full) cp --reflink=auto -- "$source/deces-"{1975,2000}.txt.gz "$dest/" ;;
    *) return 1 ;;
  esac
}
