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
load_left() { [ -n "$(kubectl get ns -l loadtest.karta/target=true -o name 2>/dev/null)" ]; }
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
# Only releases the scale test installed (OWNED_LABEL); a release of the same name
# that the cluster already had stays, and so does its namespace.
uninstall_owned() {
  if is_owned_release "$1" "$2"; then
    helm uninstall "$1" -n "$2"
    [ -z "${3:-}" ] || kubectl delete ns "$2" --wait=false --ignore-not-found
  elif [ -n "$(releases "$1" "$2")" ]; then
    log "kept Helm release $2/$1: the scale test did not install it"
  fi
}
uninstall_owned "${RUNNER_RELEASE}" "${RUNNER_NAMESPACE}" namespace
uninstall_owned karta "${EXPORTER_NAMESPACE}"
uninstall_owned "${MONITORING_RELEASE}" "${MONITORING_NAMESPACE}" namespace
# Only a KWOK install that up.sh created; a KWOK the cluster already ran stays.
if [ -n "$(kubectl -n kube-system get deploy/kwok-controller --ignore-not-found -o jsonpath='{.metadata.labels.loadtest\.karta/installed}')" ]; then
  kubectl delete -f "https://github.com/kubernetes-sigs/kwok/releases/download/${KWOK_VERSION}/kwok.yaml" --ignore-not-found
fi
log "kept: the JobSet and LWS operators (shared with e2e) and ${EXPORTER_NAMESPACE} namespace objects outside the release"
