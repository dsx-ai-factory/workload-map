#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

set -euo pipefail

# Arguments name only the modules merged by generate-licenses on this branch.
# Tooling modules must not raise the dependency versions shipped at runtime.
cd "$(git rev-parse --show-toplevel)"
if (($# == 0)); then
  echo 'Supply the module paths included in license generation.' >&2
  exit 1
fi

modules=()
for module in "$@"; do
  git ls-files --error-unmatch -- "$module/go.mod" > /dev/null
  modules+=("$PWD/$module")
done

sync_dir=$(mktemp -d)
completed=false
backed_up=0
cleanup() {
  exit_status=$?
  trap - EXIT
  if [[ "$completed" != true ]]; then
    for ((index = 0; index < backed_up; index++)); do
      cp "$sync_dir/$index.mod" "${modules[index]}/go.mod"
      if [[ -f "$sync_dir/$index.sum" ]]; then
        cp "$sync_dir/$index.sum" "${modules[index]}/go.sum"
      else
        rm -f "${modules[index]}/go.sum"
      fi
    done
  fi
  rm -rf "$sync_dir"
  exit "$exit_status"
}
trap cleanup EXIT

go_versions=()
for module in "${modules[@]}"; do
  cp "$module/go.mod" "$sync_dir/$backed_up.mod"
  if [[ -f "$module/go.sum" ]]; then
    cp "$module/go.sum" "$sync_dir/$backed_up.sum"
  fi
  go_version=$(awk '$1 == "go" {print $2; exit}' "$module/go.mod")
  if [[ -z "$go_version" ]]; then
    echo "Missing go directive in $module/go.mod" >&2
    exit 1
  fi
  go_versions+=("$go_version")
  backed_up=$((backed_up + 1))
done

# Keep builds independent. Use the workspace only to copy selected dependency
# versions back into each go.mod, then remove it before any generation or tests.
export GOWORK="$sync_dir/go.work"
go work init "${modules[@]}"

module_state() {
  for module in "${modules[@]}"; do
    cat "$module/go.mod"
    if [[ -f "$module/go.sum" ]]; then
      cat "$module/go.sum"
    fi
  done | git hash-object --stdin
}

# Local replacements can expose another module's rewritten requirements on the
# next pass. Finish independent tidying before comparing the resulting files.
previous=$(module_state)
for ((pass = 1; pass <= 10; pass++)); do
  go work sync
  for ((index = 0; index < ${#modules[@]}; index++)); do
    # Fail if alignment requires a newer Go version than this module declares.
    (cd "${modules[index]}" && GOWORK=off go mod tidy -go="${go_versions[index]}")
  done
  current=$(module_state)
  if [[ "$current" == "$previous" ]]; then
    completed=true
    exit 0
  fi
  previous=$current
done

echo 'Go module synchronization did not stabilize after 10 passes.' >&2
exit 1
