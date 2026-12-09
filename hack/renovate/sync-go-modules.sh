#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

# Resolve conflicting Go dependency versions before Renovate generates licenses.
# Compare only the inventories read by generate-licenses, not the workspace graph.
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

plan_conflict_updates() {
  python3 - "$temp_dir" "${#module_dirs[@]}" <<'PY'
import json
from pathlib import Path
import sys


def version_key(version):
    # Go module versions use semantic ordering, including pseudo-versions.
    core, _, prerelease = version[1:].split("+", 1)[0].partition("-")
    identifiers = tuple((0, int(part)) if part.isdigit() else (1, part)
                        for part in prerelease.split(".")) if prerelease else ()
    return (*map(int, core.split(".")), not prerelease, identifiers)


inventories = {}
decoder = json.JSONDecoder()
for index in range(int(sys.argv[2])):
    remaining = (Path(sys.argv[1]) / f"{index}.inventory.json").read_text()
    while remaining.strip():
        remaining = remaining.lstrip()
        dependency, end = decoder.raw_decode(remaining)
        remaining = remaining[end:]
        if dependency.get("Error"):
            sys.exit(f"Cannot read license inventory: {dependency['Error']}")
        path, version = dependency.get("Path"), dependency.get("Version")
        if path and version:
            inventories.setdefault(path, {}).setdefault(version, []).append(index)

for path, versions in sorted(inventories.items()):
    if len(versions) < 2:
        continue
    highest = max(versions, key=version_key)
    if sum(version_key(version) == version_key(highest) for version in versions) > 1:
        sys.exit(f"Conflicting module versions have equal precedence: {path}: {', '.join(sorted(versions))}")
    for version, modules in versions.items():
        if version != highest:
            for index in modules:
                print(f"{index}\t{path}@{highest}")
PY
}

temp_dir=$(mktemp -d)
sync_succeeded=false
backup_count=0
# Restore files on failure and remove temporary inventories on every exit.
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

# Recheck the inventory after each repair because local replacements can expose
# additional conflicts. The final scan permits at most ten repair passes.
export GOWORK=off
for ((pass = 0; pass <= 10; pass++)); do
  for ((index = 0; index < ${#module_dirs[@]}; index++)); do
    (cd "${module_dirs[index]}" && go mod download -json) > "$temp_dir/$index.inventory.json" || {
      download_status=$?
      cat "$temp_dir/$index.inventory.json" >&2
      exit "$download_status"
    }
  done
  plan_conflict_updates > "$temp_dir/updates"
  if [[ ! -s "$temp_dir/updates" ]]; then
    # Downloads can add checksums. Keep already-consistent inventories unchanged.
    if ((pass == 0)); then
      restore_original_files
    fi
    sync_succeeded=true
    exit 0
  fi
  if ((pass == 10)); then
    break
  fi

  for ((index = 0; index < ${#module_dirs[@]}; index++)); do
    updates=()
    while IFS=$'\t' read -r module_index dependency; do
      if [[ "$module_index" == "$index" ]]; then
        updates+=("$dependency")
      fi
    done < "$temp_dir/updates"
    if ((${#updates[@]})); then
      (cd "${module_dirs[index]}" && go get "${updates[@]}")
    fi
  done
  for ((index = 0; index < ${#module_dirs[@]}; index++)); do
    # Reject dependencies that need a newer Go version than originally declared.
    original_toolchain=$(awk '$1 == "toolchain" {print $2; exit}' "$temp_dir/$index.mod")
    (cd "${module_dirs[index]}" &&
      go mod tidy -go="${original_go_versions[index]}" &&
      go mod edit -toolchain="${original_toolchain:-none}")
  done
done

echo 'Go module synchronization did not stabilize after 10 passes.' >&2
exit 1
