#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

set -euo pipefail

# The runner supplies this helper to all base branches, including older layouts.
cd "$(git rev-parse --show-toplevel)"
sync_dir=$(mktemp -d)
trap 'rm -rf "$sync_dir"' EXIT
git ls-files -z -- go.mod '**/go.mod' > "$sync_dir/modules"
modules=()
while IFS= read -r -d '' manifest; do
  modules+=("$PWD/$(dirname "$manifest")")
done < "$sync_dir/modules"

if ((${#modules[@]} == 0)); then
  echo 'No tracked Go modules to synchronize.'
  exit 0
fi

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
  for module in "${modules[@]}"; do
    (cd "$module" && GOWORK=off go mod tidy)
  done
  current=$(module_state)
  if [[ "$current" == "$previous" ]]; then
    exit 0
  fi
  previous=$current
done

echo 'Go module synchronization did not stabilize after 10 passes.' >&2
exit 1
