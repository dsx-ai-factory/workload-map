#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# Build the budget report of a copied run again, with Prometheus on a local
# port-forward: rewrites report.txt and summary.json, and exits 1 when a budget
# fails. Usage: report.sh [results dir] (default: the newest run).
set -euo pipefail
# shellcheck source=hack/loadtest/exporter/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

results="${1:-$(newest_results)}"
[ -n "${results}" ] && [ -f "${results}/phases.json" ] || die "no run results found; pass a results directory"
results="$(cd "${results}" && pwd)"

url="http://localhost:${PROMETHEUS_PORT}"
if ! curl -fsS -o /dev/null "${url}/-/ready" 2>/dev/null; then
  kubectl -n "${MONITORING_NAMESPACE}" port-forward svc/prometheus-operated "${PROMETHEUS_PORT}:9090" >/dev/null 2>&1 &
  pf=$!
  trap 'kill "${pf}" 2>/dev/null || true' EXIT
  wait_until "the Prometheus port-forward" 120 curl -fsS -o /dev/null "${url}/-/ready"
fi
cd "${LOADTEST_DIR}"
go run . report --run-dir "${results}" --prometheus-url "${url}"
