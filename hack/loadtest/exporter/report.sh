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

results="${1:-$(newest_results || true)}"
[ -n "${results}" ] && [ -f "${results}/phases.json" ] || die "no run results found; pass a results directory"
results="$(cd "${results}" && pwd)"

# A port-forward of its own, on a free local port: a forward left open to another
# cluster must never answer for this one.
pf_log="$(mktemp)"
kubectl -n "${MONITORING_NAMESPACE}" port-forward svc/prometheus-operated :9090 >"${pf_log}" 2>&1 &
pf=$!
trap 'kill "${pf}" 2>/dev/null || true; rm -f "${pf_log}"' EXIT
port=""
for _ in $(seq 1 60); do
  port="$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) .*/\1/p' "${pf_log}" | head -n 1)"
  [ -z "${port}" ] || break
  kill -0 "${pf}" 2>/dev/null || die "the Prometheus port-forward ended: $(cat "${pf_log}")"
  sleep 1
done
[ -n "${port}" ] || die "the Prometheus port-forward did not start in 60s"
url="http://localhost:${port}"
wait_until "Prometheus" 120 curl -fsS -m 5 -o /dev/null "${url}/-/ready"
cd "${LOADTEST_DIR}"
go run . report --run-dir "${results}" --prometheus-url "${url}"
