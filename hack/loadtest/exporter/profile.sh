#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# Capture Go profiles from the running exporter through a port-forward: a CPU
# profile over PROFILE_SECONDS, plus heap, allocs and goroutine.
# Usage: profile.sh <label> [results dir]. The files go to <results>/pprof/<label>-*.pb.gz;
# the default results dir is the newest run. Open one with make loadtest-flamegraph.
set -euo pipefail
# shellcheck source=hack/loadtest/exporter/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

label="${1:?usage: profile.sh <label> [results dir]}"
results="${2:-$(newest_results || true)}"
[ -n "${results}" ] || die "no results directory; pass one"
results="$(cd "${results}" && pwd)"
cd "${LOADTEST_DIR}"
go run . profile --label "${label}" --out "${results}/pprof" --cpu "${PROFILE_SECONDS:-30}s" \
  --namespace "${EXPORTER_NAMESPACE}" --name "${EXPORTER_NAME}"
ls -1 "${results}/pprof/${label}-"*
