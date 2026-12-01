#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# Provision the scale test cluster: kind with raised control-plane limits, the KWOK
# controller, kube-prometheus-stack with Grafana and the karta-load dashboard, the
# JobSet and LWS operators, the exporter
# built from this checkout (release karta), and the runner chart with the KWOK
# nodes of the tier (release loadtest).
# Usage: make loadtest-up TIER=10k|50k|150k|custom. See hack/loadtest/exporter/README.md.
set -euo pipefail
# shellcheck source=hack/loadtest/exporter/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

create_cluster() {
  if [ "${CLUSTER_MODE}" = "existing" ]; then
    log "existing cluster: context ${LOADTEST_CONTEXT}"
    kubectl get --raw /readyz >/dev/null || die "the API server of ${LOADTEST_CONTEXT} is not ready"
    return
  fi
  if kind get clusters | grep -qx "${CLUSTER_NAME}"; then
    log "kind cluster ${CLUSTER_NAME} exists; reusing it"
    kind export kubeconfig --name "${CLUSTER_NAME}" --kubeconfig "${KUBECONFIG}"
    return
  fi
  mkdir -p "$(dirname "${KUBECONFIG}")"
  kind create cluster --name "${CLUSTER_NAME}" --image "${KIND_NODE_IMAGE}" \
    --config "${LOADTEST_DIR}/kind-config.yaml" --kubeconfig "${KUBECONFIG}" --wait 5m
}

install_kwok() {
  local base="https://github.com/kubernetes-sigs/kwok/releases/download/${KWOK_VERSION}"
  # "name|ours": empty when absent. A failed read must not look like "absent", or a
  # slow API server would make this install KWOK over the cluster's own release.
  local existing
  existing="$(kubectl -n kube-system get deploy/kwok-controller --ignore-not-found \
    -o jsonpath='{.metadata.name}|{.metadata.labels.loadtest\.karta/installed}')" ||
    die "cannot read kube-system/kwok-controller; retry when the API server answers"
  if [ -n "${existing}" ] && [ "${existing#*|}" != "true" ]; then
    # A KWOK the cluster already runs is reused as is. Its stages are the cluster's:
    # with pod-complete, Job Pods complete and the load shrinks, and removing that
    # stage would change the cluster's other fake Pods too.
    if [ -n "$(kubectl get stage pod-complete --ignore-not-found -o name)" ]; then
      die "the cluster's own KWOK has the stage pod-complete, which completes the load's Job Pods; run the scale test on a disposable cluster"
    fi
    log "reusing the KWOK controller already in the cluster ($(kubectl -n kube-system get deploy/kwok-controller \
      -o jsonpath='{.spec.template.spec.containers[0].image}'))"
    return
  fi
  log "KWOK ${KWOK_VERSION}"
  kubectl apply --server-side -f "${base}/kwok.yaml" >/dev/null
  kubectl -n kube-system label deploy/kwok-controller loadtest.karta/installed=true --overwrite >/dev/null
  # Job Pods must stay Running, so pod-complete never gets applied: applying it and
  # deleting it afterwards completes every Job Pod in between on a rerun.
  curl -fsSL "${base}/stage-fast.yaml" |
    perl -0777 -ne 'print join("---\n", grep { !/^  name: pod-complete$/m } split(/^---\n/m))' |
    kubectl apply --server-side -f - >/dev/null
  kubectl delete stage pod-complete --ignore-not-found >/dev/null
  kubectl -n kube-system rollout status deploy/kwok-controller --timeout=5m >/dev/null
}

install_monitoring() {
  local version="${KUBE_PROMETHEUS_STACK_VERSION}" operator=true existing
  # Another release's operator already reconciles Prometheus CRs cluster wide: reuse it
  # and its CRDs, at its chart version, and add only Prometheus and kube-state-metrics.
  existing="$(helm list -A -o json | jq -r --arg own "${MONITORING_RELEASE}" \
    '[.[] | select(.chart | startswith("kube-prometheus-stack-")) | select(.name != $own)][0].chart // empty')"
  if [ -n "${existing}" ]; then
    version="${existing#kube-prometheus-stack-}"
    operator=false
    log "reusing the Prometheus operator of ${existing}"
  fi
  log "kube-prometheus-stack ${version}: release ${MONITORING_RELEASE} in ${MONITORING_NAMESPACE}"
  claim_release "${MONITORING_RELEASE}" "${MONITORING_NAMESPACE}"
  helm upgrade -i "${MONITORING_RELEASE}" oci://ghcr.io/prometheus-community/charts/kube-prometheus-stack \
    --version "${version}" -n "${MONITORING_NAMESPACE}" --create-namespace --labels "${OWNED_LABEL}=true" \
    -f "${LOADTEST_DIR}/monitoring/values.yaml" --set "grafana.enabled=${GRAFANA_ENABLED}" \
    --set "prometheusOperator.enabled=${operator}" --set "crds.enabled=${operator}" \
    --wait --timeout 15m >/dev/null
}

# install_dashboard: the Grafana sidecar loads every ConfigMap labeled grafana_dashboard.
install_dashboard() {
  [ "${GRAFANA_ENABLED}" = "true" ] || return 0
  kubectl -n "${MONITORING_NAMESPACE}" create configmap karta-load-dashboard \
    --from-file=karta-load.json="${LOADTEST_DIR}/grafana/dashboard.json" --dry-run=client -o yaml |
    kubectl label --local -f - grafana_dashboard=1 -o yaml | kubectl apply --server-side -f - >/dev/null
}

install_operators() {
  # The e2e installers pin the versions and wait for each controller. A rerun skips an
  # installed operator: its server-side apply would conflict with the LWS scale below.
  kubectl -n jobset-system get deploy/jobset-controller-manager >/dev/null 2>&1 ||
    "${REPO_ROOT}/hack/e2e/operators/jobset/install.sh"
  if ! kubectl -n lws-system get deploy/lws-controller-manager >/dev/null 2>&1; then
    "${REPO_ROOT}/hack/e2e/operators/lws/install.sh"
    # LWS ships 2 replicas of 1 CPU each; one is enough and frees room on the single worker.
    kubectl -n lws-system scale deploy/lws-controller-manager --replicas=1 >/dev/null
  fi
}

load_images() {
  if [ "${CLUSTER_MODE}" != "kind" ]; then
    log "images ${EXPORTER_IMAGE} and ${RUNNER_IMAGE}: must already be on the nodes (make loadtest-image)"
    return
  fi
  log "images ${EXPORTER_IMAGE} and ${RUNNER_IMAGE}"
  make -C "${REPO_ROOT}" exporter-image \
    EXPORTER_IMAGE_REPOSITORY="${EXPORTER_IMAGE%:*}" IMAGE_TAG="${EXPORTER_IMAGE##*:}" >/dev/null
  make -C "${REPO_ROOT}" loadtest-runner-image LOADTEST_IMAGE="${RUNNER_IMAGE}" >/dev/null
  kind load docker-image "${EXPORTER_IMAGE}" "${RUNNER_IMAGE}" --name "${CLUSTER_NAME}" >/dev/null
}

install_exporter() {
  helm_values
  log "exporter: karta release in ${EXPORTER_NAMESPACE}, tier ${TIER}"
  # An existing karta release is the cluster's own: never upgrade or remove it.
  claim_release karta "${EXPORTER_NAMESPACE}"
  helm upgrade -i karta "${REPO_ROOT}/charts/karta" -n "${EXPORTER_NAMESPACE}" --create-namespace \
    --labels "${OWNED_LABEL}=true" -f "${LOADTEST_DIR}/exporter-values.yaml" "${HELM_VALUES[@]}" \
    --set "exporter.image.repository=${EXPORTER_IMAGE%:*}" --set "exporter.image.tag=${EXPORTER_IMAGE##*:}" \
    --set "exporter.serviceMonitor.additionalLabels.release=${MONITORING_RELEASE}" >/dev/null
  # A config-only change keeps the Pod; a new image with the same tag needs a restart.
  kubectl -n "${EXPORTER_NAMESPACE}" rollout restart "deploy/${EXPORTER_NAME}" >/dev/null
  if ! kubectl -n "${EXPORTER_NAMESPACE}" rollout status "deploy/${EXPORTER_NAME}" --timeout=5m >/dev/null; then
    kubectl -n "${EXPORTER_NAMESPACE}" get pods -l "app.kubernetes.io/name=${EXPORTER_NAME}" \
      -o jsonpath='{range .items[*]}{.metadata.name} {.status.containerStatuses[0].state.waiting.reason}{"\n"}{end}' |
      grep -q ErrImageNeverPull && die "${EXPORTER_IMAGE} is not on the nodes; run make loadtest-image and follow it"
    die "the exporter did not become ready; see kubectl -n ${EXPORTER_NAMESPACE} describe deploy/${EXPORTER_NAME}"
  fi
}

# sync_node_capacity: helm upgrade keeps the stored status of an existing node,
# so a changed test.scale.podsPerNode is patched into the KWOK nodes here.
sync_node_capacity() {
  local want node
  want="$(helm get values "${RUNNER_RELEASE}" -n "${RUNNER_NAMESPACE}" --all -o json | jq -r '.test.scale.podsPerNode')"
  for node in $(kubectl get nodes -l loadtest.karta/node=true \
    -o jsonpath="{range .items[?(@.status.allocatable.pods!='${want}')]}{.metadata.name}{' '}{end}"); do
    kubectl patch node "${node}" --subresource=status --type=merge \
      -p "{\"status\":{\"allocatable\":{\"pods\":\"${want}\"},\"capacity\":{\"pods\":\"${want}\"}}}" >/dev/null
  done
}

main() {
  log "tier ${TIER}, mode ${CLUSTER_MODE}"
  [ "${TIER}" != "150k" ] || [ "${CLUSTER_MODE}" != "kind" ] ||
    log "WARNING: 150k needs a dedicated control plane; local kind is sized for 50k"
  helm_values # fails early on an unknown tier
  create_cluster
  install_kwok
  install_monitoring
  install_dashboard
  install_operators
  load_images
  install_exporter
  log "runner chart: KWOK nodes, fail stage, RBAC and config (release ${RUNNER_RELEASE} in ${RUNNER_NAMESPACE})"
  install_runner_chart --set "run.id="   # no Job: make loadtest-run starts one
  sync_node_capacity
  log "ready. KUBECONFIG=${KUBECONFIG}"
  [ "${GRAFANA_ENABLED}" != "true" ] || log "dashboard: make loadtest-grafana"
  log "next: make loadtest-run TIER=${TIER}"
}

main "$@"
