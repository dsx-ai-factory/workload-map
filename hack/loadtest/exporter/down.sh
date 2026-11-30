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
helm uninstall "${RUNNER_RELEASE}" -n "${RUNNER_NAMESPACE}" --ignore-not-found
kubectl delete ns "${RUNNER_NAMESPACE}" --wait=false --ignore-not-found
helm uninstall karta -n "${EXPORTER_NAMESPACE}" --ignore-not-found
helm uninstall "${MONITORING_RELEASE}" -n "${MONITORING_NAMESPACE}" --ignore-not-found
kubectl delete ns "${MONITORING_NAMESPACE}" --wait=false --ignore-not-found
# Only a KWOK install that up.sh created; a KWOK the cluster already ran stays.
if [ -n "$(kubectl -n kube-system get deploy/kwok-controller --ignore-not-found -o jsonpath='{.metadata.labels.loadtest\.karta/installed}')" ]; then
  kubectl delete -f "https://github.com/kubernetes-sigs/kwok/releases/download/${KWOK_VERSION}/kwok.yaml" --ignore-not-found
fi
log "kept: the JobSet and LWS operators (shared with e2e) and ${EXPORTER_NAMESPACE} namespace objects outside the release"
