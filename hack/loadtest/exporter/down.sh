#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# kind mode: delete the scale test cluster and its kubeconfig.
# existing mode: remove only what up.sh and the runner added; the cluster stays.
# Results copied by run.sh stay on disk in both modes.
set -euo pipefail
# shellcheck source=hack/loadtest/exporter/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ "${CLUSTER_MODE}" = "kind" ]; then
  kind delete cluster --name "${CLUSTER_NAME}" --kubeconfig "${KUBECONFIG}"
  rm -f "${KUBECONFIG}"
  exit 0
fi

log "removing the scale test from ${LOADTEST_CONTEXT}"
kubectl delete ns -l loadtest.karta/target=true --wait=false --ignore-not-found
# The load Pods run on KWOK nodes, and KWOK's pod-delete stage is what finishes
# their deletion. If KWOK and the nodes go first, only the Pod garbage collector
# deletes them, in batches, which takes many minutes at 10k Pods.
# A failed lookup counts as load left: waiting is safe, removing KWOK early is not.
load_left() {
  local left
  left="$(kubectl get ns -l loadtest.karta/target=true -o name 2>/dev/null)" || return 0
  [ -n "${left}" ]
}
deadline=$(($(date +%s) + DOWN_WAIT))
while load_left; do
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    log "load namespaces still terminating after ${DOWN_WAIT}s; removing KWOK anyway (the Pod garbage collector finishes them)"
    break
  fi
  log "  waiting for the load namespaces to go: $(kubectl get pods -A --no-headers 2>/dev/null |
    grep -c '^karta-load-') load Pods left"
  sleep 15
done
# The runner release owns the KWOK nodes, the fail stage, the RBAC and the Job; the
# results volume outlives it and goes with the namespace.
# Only releases the scale test installed (OWNED_LABEL), and only namespaces it
# created: a release or namespace the cluster already had stays. A failed lookup
# stops the teardown instead of reading as "not ours".
uninstall_owned() {
  local owner
  owner="$(release_owner "$1" "$2")" || exit 1
  case "${owner}" in
    ours) helm uninstall "$1" -n "$2" ;;
    theirs) log "kept Helm release $2/$1: the scale test did not install it" ;;
  esac
}
delete_owned_namespace() {
  if is_owned_namespace "$1"; then
    kubectl delete ns "$1" --wait=false --ignore-not-found
  elif [ -n "$(kubectl get ns "$1" --ignore-not-found -o name)" ]; then
    log "kept namespace $1: the scale test did not create it"
  fi
}
uninstall_owned "${RUNNER_RELEASE}" "${RUNNER_NAMESPACE}"
uninstall_owned karta "${EXPORTER_NAMESPACE}"
uninstall_owned "${MONITORING_RELEASE}" "${MONITORING_NAMESPACE}"
# The runner namespace also holds the results volume, which outlives the release.
for ns in "${RUNNER_NAMESPACE}" "${EXPORTER_NAMESPACE}" "${MONITORING_NAMESPACE}"; do
  delete_owned_namespace "${ns}"
done
# Only a KWOK install that up.sh created; a KWOK the cluster already ran stays.
kwok="$(kubectl -n kube-system get deploy/kwok-controller --ignore-not-found \
  -o jsonpath='{.metadata.labels.loadtest\.karta/installed}')" || die "cannot read kube-system/kwok-controller"
if [ "${kwok}" = "true" ]; then
  kubectl delete -f "https://github.com/kubernetes-sigs/kwok/releases/download/${KWOK_VERSION}/kwok.yaml" --ignore-not-found
fi
log "kept: the JobSet and LWS operators (shared with e2e)"
