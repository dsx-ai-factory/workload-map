#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

# Align shared Go dependency versions before Renovate generates license files.
# License generation merges module inventories and requires consistent versions.
# Arguments name only the modules merged by generate-licenses on this branch.
# Tooling modules must not raise the dependency versions shipped at runtime.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
if (($# == 0)); then
  echo 'Supply the module paths included in license generation.' >&2
  exit 1
fi

module_dirs=()
for module in "$@"; do
  git ls-files --error-unmatch -- "$module/go.mod" > /dev/null
  module_dirs+=("$PWD/$module")
done

restore_original_files() {
  local index
  for ((index = 0; index < backup_count; index++)); do
    cp "$temp_dir/$index.mod" "${module_dirs[index]}/go.mod"
    if [[ -f "$temp_dir/$index.sum" ]]; then
      cp "$temp_dir/$index.sum" "${module_dirs[index]}/go.sum"
    else
      rm -f "${module_dirs[index]}/go.sum"
    fi
  done
}

cleanup() {
  exit_status=$?
  trap - EXIT
  if [[ "$sync_succeeded" != true ]]; then
    restore_original_files
  fi
  rm -rf "$temp_dir"
  exit "$exit_status"
}

hash_module_files() {
  for module in "${module_dirs[@]}"; do
    cat "$module/go.mod"
    if [[ -f "$module/go.sum" ]]; then
      cat "$module/go.sum"
    fi
  done | git hash-object --stdin
}

temp_dir=$(mktemp -d)
sync_succeeded=false
backup_count=0
# Restore files on failure and remove the temporary workspace on every exit.
trap cleanup EXIT

# Save module files and Go versions before any Go command can modify them.
original_go_versions=()
for module in "${module_dirs[@]}"; do
  cp "$module/go.mod" "$temp_dir/$backup_count.mod"
  if [[ -f "$module/go.sum" ]]; then
    cp "$module/go.sum" "$temp_dir/$backup_count.sum"
  fi
  go_version=$(awk '$1 == "go" {print $2; exit}' "$module/go.mod")
  if [[ -z "$go_version" ]]; then
    echo "Missing go directive in $module/go.mod" >&2
    exit 1
  fi
  original_go_versions+=("$go_version")
  backup_count=$((backup_count + 1))
done

# Keep builds independent. Use the workspace only to copy selected dependency
# versions back into each go.mod, then remove it before any generation or tests.
export GOWORK="$temp_dir/go.work"
go work init "${module_dirs[@]}"

# Local replacements can expose another module's rewritten requirements on the
# next pass. Finish independent tidying before comparing the resulting files.
previous_hash=$(hash_module_files)
for ((pass = 1; pass <= 10; pass++)); do
  go work sync
  for ((index = 0; index < ${#module_dirs[@]}; index++)); do
    # Fail if alignment requires a newer Go version than this module declares.
    (cd "${module_dirs[index]}" && GOWORK=off go mod tidy -go="${original_go_versions[index]}")
  done
  current_hash=$(hash_module_files)
  if [[ "$current_hash" == "$previous_hash" ]]; then
    sync_succeeded=true
    exit 0
  fi
  previous_hash=$current_hash
done

echo 'Go module synchronization did not stabilize after 10 passes.' >&2
exit 1
