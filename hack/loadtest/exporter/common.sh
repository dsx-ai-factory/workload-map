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
    # A context name can hold "/" or ":" (an EKS context is the cluster ARN): keep
    # the safe characters, and add a hash of the full name so two contexts never
    # share a file.
    _snapshot="${HOME}/.kube/loadtest-$(printf '%s' "${LOADTEST_CONTEXT}" | tr -c 'A-Za-z0-9._-' '_')-$(
      printf '%s' "${LOADTEST_CONTEXT}" | shasum | cut -c1-8).kubeconfig"
    # Via a private temporary file of its own, renamed into place: another script
    # can be reading the snapshot, and two scripts can write it at the same time.
    _tmp="$(umask 077 && mktemp "${_snapshot}.XXXXXX")"
    if kubectl config view --minify --flatten --context "${LOADTEST_CONTEXT}" >"${_tmp}"; then
      mv "${_tmp}" "${_snapshot}"
    else
      rm -f "${_tmp}"
      echo "cannot read kubectl context ${LOADTEST_CONTEXT}" >&2
      exit 1
    fi
    unset _tmp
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

# Helm releases the scale test installs carry this release label. up.sh refuses
# to upgrade a release of the same name without it, and down.sh removes only
# releases with it, so an existing cluster's own releases are never touched.
OWNED_LABEL="loadtest.karta/owned"

# releases <release> <namespace> [helm list args...]: prints the release name when
# it exists, in any state Helm 3 and 4 both list. Fails when Helm cannot list:
# callers must not read a failed lookup as "absent".
releases() {
  local name="$1" ns="$2"
  shift 2
  helm list --deployed --failed --pending -n "${ns}" -q --filter "^${name}\$" "$@"
}

# release_owner <release> <namespace>: prints "ours" when the scale test installed
# the release, "theirs" when another owner did, and nothing when it is absent.
# Dies when Helm cannot list.
release_owner() {
  local any owned
  any="$(releases "$1" "$2")" || die "cannot list the Helm releases in $2"
  [ -n "${any}" ] || return 0
  owned="$(releases "$1" "$2" -l "${OWNED_LABEL}=true")" || die "cannot list the Helm releases in $2"
  if [ -n "${owned}" ]; then echo ours; else echo theirs; fi
}

# claim_release <release> <namespace>: dies when a release of that name exists
# that the scale test did not install.
claim_release() {
  local owner
  owner="$(release_owner "$1" "$2")" || exit 1
  [ "${owner}" != "theirs" ] ||
    die "Helm release $2/$1 exists and the scale test did not install it; run the scale test on a disposable cluster, or uninstall that release first"
}

# claim_namespace <namespace>: creates the namespace with OWNED_LABEL when it is
# absent. A namespace that already exists keeps its labels, so down.sh deletes
# only the namespaces the scale test created.
claim_namespace() {
  local found
  found="$(kubectl get ns "$1" --ignore-not-found -o name)" || die "cannot read namespace $1"
  [ -n "${found}" ] && return 0
  # One request with the label in it: a namespace never exists unlabeled, where a
  # retry would take it for one the cluster already had.
  kubectl create -f - >/dev/null <<YAML || die "cannot create namespace $1"
apiVersion: v1
kind: Namespace
metadata:
  name: $1
  labels: {${OWNED_LABEL}: "true"}
YAML
}

# is_owned_namespace <namespace>: true when the scale test created the namespace.
# Dies when the namespace cannot be read.
is_owned_namespace() {
  local label
  label="$(kubectl get ns "$1" --ignore-not-found -o jsonpath="{.metadata.labels.loadtest\.karta/owned}")" ||
    die "cannot read namespace $1"
  [ "${label}" = "true" ]
}

# sync_node_capacity: helm upgrade keeps the stored status of an existing node, so
# a changed test.scale.podsPerNode is patched into the KWOK nodes here. up.sh and
# run.sh both call it after they install the runner chart.
sync_node_capacity() {
  local want stale node
  want="$(helm get values "${RUNNER_RELEASE}" -n "${RUNNER_NAMESPACE}" --all -o json | jq -er '.test.scale.podsPerNode')" ||
    die "cannot read test.scale.podsPerNode of the runner release"
  stale="$(kubectl get nodes -l loadtest.karta/node=true \
    -o jsonpath="{range .items[?(@.status.allocatable.pods!='${want}')]}{.metadata.name}{' '}{end}")" ||
    die "cannot list the KWOK nodes"
  for node in ${stale}; do
    kubectl patch node "${node}" --subresource=status --type=merge \
      -p "{\"status\":{\"allocatable\":{\"pods\":\"${want}\"},\"capacity\":{\"pods\":\"${want}\"}}}" >/dev/null ||
      die "cannot set the Pod capacity of ${node}"
  done
  [ -z "${stale}" ] || log "KWOK nodes: Pod capacity set to ${want}"
}

# install_runner_chart [helm args...]: the runner chart: KWOK nodes, the fail stage,
# RBAC, the config, the results volume, and the runner Job when run.id is set.
install_runner_chart() {
  helm_values
  claim_release "${RUNNER_RELEASE}" "${RUNNER_NAMESPACE}"
  claim_namespace "${RUNNER_NAMESPACE}"
  helm upgrade -i "${RUNNER_RELEASE}" "${LOADTEST_DIR}/chart" -n "${RUNNER_NAMESPACE}" \
    --labels "${OWNED_LABEL}=true" "${HELM_VALUES[@]}" --set "image.repository=${RUNNER_IMAGE%:*}" --set "image.tag=${RUNNER_IMAGE##*:}" \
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
