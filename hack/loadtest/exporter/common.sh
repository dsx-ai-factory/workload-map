#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# Shared setup for the scale test scripts: configuration, the cluster kubeconfig,
# the Helm values of a tier and small helpers. Sourced, never run.
# shellcheck disable=SC2034  # variables are used by the scripts that source this file

LOADTEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${LOADTEST_DIR}/../../.." && pwd)"

# loadtest.env first: global.env also defaults CLUSTER_NAME, and the first one wins.
# shellcheck source=hack/loadtest/exporter/loadtest.env
source "${LOADTEST_DIR}/loadtest.env"
# KIND_NODE_IMAGE, JOBSET_VERSION and LWS_VERSION come from the e2e pins.
# shellcheck source=hack/e2e/global.env
source "${REPO_ROOT}/hack/e2e/global.env"

# A kubeconfig of its own, so a context switch in another terminal cannot redirect a run.
case "${CLUSTER_MODE}" in
  kind)
    KUBECONFIG="${KUBECONFIG_LOADTEST:-${HOME}/.kube/kind-${CLUSTER_NAME}.kubeconfig}" ;;
  existing)
    LOADTEST_CONTEXT="${LOADTEST_CONTEXT:-$(kubectl config current-context)}"
    _snapshot="${HOME}/.kube/loadtest-${LOADTEST_CONTEXT}.kubeconfig"
    # Via a temporary file: a nested script already reads KUBECONFIG from the
    # snapshot, and a direct redirect would truncate it first.
    (umask 077 && kubectl config view --minify --flatten --context "${LOADTEST_CONTEXT}" >"${_snapshot}.tmp" &&
      mv "${_snapshot}.tmp" "${_snapshot}")
    KUBECONFIG="${_snapshot}"
    unset _snapshot ;;
  *) echo "unknown CLUSTER_MODE ${CLUSTER_MODE}: use kind or existing" >&2; exit 1 ;;
esac
export KUBECONFIG CLUSTER_NAME

log() { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# wait_until <description> <timeout seconds> <command...>: polls every 15s.
wait_until() {
  local what="$1" timeout="$2" deadline
  shift 2
  deadline=$(($(date +%s) + timeout))
  until "$@"; do
    [ "$(date +%s)" -lt "${deadline}" ] || die "timed out after ${timeout}s waiting for ${what}"
    sleep 15
  done
}

# helm_values: fills HELM_VALUES with the tier file and the overrides. Both releases
# get the same list: karta reads the exporter keys, the runner chart tier and test.
helm_values() {
  HELM_VALUES=()
  if [ "${TIER}" = "custom" ]; then
    [ -n "${LOADTEST_VALUES}" ] ||
      die "TIER=custom needs LOADTEST_VALUES=<file> with test.scale, test.budgets and the exporter limits; copy chart/tiers/50k.yaml"
  else
    [ -f "${LOADTEST_DIR}/chart/tiers/${TIER}.yaml" ] || die "unknown TIER ${TIER}: use 10k, 50k, 150k or custom"
    HELM_VALUES+=(-f "${LOADTEST_DIR}/chart/tiers/${TIER}.yaml")
  fi
  [ -z "${LOADTEST_VALUES}" ] || HELM_VALUES+=(-f "${LOADTEST_VALUES}")
  HELM_VALUES+=(--set-string "tier=${TIER}"
    --set "test.prometheus.url=http://prometheus-operated.${MONITORING_NAMESPACE}.svc:9090")
  if [ "${GRAFANA_ENABLED}" = "true" ]; then
    HELM_VALUES+=(--set "test.grafana.url=http://${MONITORING_RELEASE}-grafana.${MONITORING_NAMESPACE}.svc"
      --set "test.grafana.secretNamespace=${MONITORING_NAMESPACE}" --set "test.grafana.secretName=${MONITORING_RELEASE}-grafana")
  else
    HELM_VALUES+=(--set "test.grafana.url=")
  fi
  [ -z "${LOADTEST_SET}" ] || HELM_VALUES+=(--set "${LOADTEST_SET}")
}

# install_runner_chart [helm args...]: the runner chart: KWOK nodes, the fail stage,
# RBAC, the config, the results volume, and the runner Job when run.id is set.
install_runner_chart() {
  helm_values
  helm upgrade -i "${RUNNER_RELEASE}" "${LOADTEST_DIR}/chart" -n "${RUNNER_NAMESPACE}" --create-namespace \
    "${HELM_VALUES[@]}" --set "image.repository=${RUNNER_IMAGE%:*}" --set "image.tag=${RUNNER_IMAGE##*:}" \
    "$@" >/dev/null
}

# grafana_service: the Grafana Service of the monitoring release; its Secret has the same name.
grafana_service() {
  kubectl -n "${MONITORING_NAMESPACE}" get svc -l "app.kubernetes.io/name=grafana,app.kubernetes.io/instance=${MONITORING_RELEASE}" \
    -o jsonpath='{.items[0].metadata.name}'
}

# newest_results: the newest run directory (<tier>-<date>-<time>) under RESULTS_DIR, or empty.
newest_results() {
  find "${LOADTEST_DIR}/${RESULTS_DIR}" -mindepth 1 -maxdepth 1 -type d -name '*-2*' 2>/dev/null |
    sort -t- -k2 | tail -n 1
}
