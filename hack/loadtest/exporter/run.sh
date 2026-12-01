#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# Run one scale test as a Job in the cluster from up.sh: helm upgrade of the runner
# chart with a new run.id starts the Go runner (main.go), which runs every phase
# and writes its results to a volume. This script follows its log, copies the
# results to hack/loadtest/exporter/results/<run> and exits with the Job's status: 1 when
# a budget failed, 2 when the results could not be copied.
# Usage: make loadtest-run TIER=10k [LOADTEST_SET=test.phases.steady=30m]
set -euo pipefail
# shellcheck source=hack/loadtest/exporter/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

RUN_ID="${TIER}-$(date +%Y%m%d-%H%M%S)"
JOB="loadtest-${RUN_ID}"
COPY_POD="loadtest-results-copy"

k() { kubectl -n "${RUNNER_NAMESPACE}" "$@"; }
# kp: k for polls. A finite request timeout, so one stalled request cannot keep a
# loop from its deadline; a timed-out poll prints nothing and the loop goes on.
kp() { k --request-timeout=30s "$@"; }

# job_status: Succeeded, Failed, or empty while the Job runs.
job_status() {
  local status
  status="$(kp get job "${JOB}" -o jsonpath='{.status.succeeded}|{.status.failed}' 2>/dev/null)" || return 0
  case "${status}" in
    [1-9]*) echo Succeeded ;;
    *"|"[1-9]*) echo Failed ;;
  esac
}

# follow: prints the runner log until the Job ends, and keeps the Job's final
# status in JOB_STATUS: a later read that times out must not replace it. It polls
# instead of kubectl logs -f, which can hang for minutes on a stalled connection
# to a busy API server; each poll prints the lines after the last timestamp it
# printed.
follow() {
  local last="" lines status deadline=$(($(date +%s) + RUN_WAIT))
  while :; do
    status="$(job_status)"
    lines="$(kp logs "job/${JOB}" --timestamps ${last:+--since-time="${last}"} 2>/dev/null || true)"
    if [ -n "${lines}" ]; then
      printf '%s\n' "${lines}" | awk -v last="${last}" '$1 > last { sub(/^[^ ]+ /, ""); print }'
      last="$(printf '%s\n' "${lines}" | tail -n 1 | cut -d' ' -f1)"
    fi
    if [ -n "${status}" ]; then
      JOB_STATUS="${status}"
      return 0
    fi
    [ "$(date +%s)" -lt "${deadline}" ] || die "the runner Job did not finish in ${RUN_WAIT}s"
    sleep 10
  done
}

# copy_results: a short-lived Pod mounts the results volume, kubectl cp reads the
# run into a .partial directory, and only a complete copy is renamed into place.
# Every step is checked: called in an || list, the function runs without set -e.
copy_results() {
  local dest="${LOADTEST_DIR}/${RESULTS_DIR}/${RUN_ID}"
  # Bounded twice: the request, and the wait for a Pod stuck in Terminating.
  if ! k --request-timeout=3m delete pod "${COPY_POD}" --ignore-not-found --wait --timeout=2m >/dev/null; then
    log "ERROR: cannot remove an earlier ${COPY_POD}"
    return 1
  fi
  if ! k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: ${COPY_POD}
  labels: {app.kubernetes.io/name: karta-loadtest}
spec:
  restartPolicy: Never
  # sleep as PID 1 ignores SIGTERM; nothing in the Pod needs a grace period.
  terminationGracePeriodSeconds: 1
  securityContext: {runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532}
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms: [{matchExpressions: [{key: type, operator: NotIn, values: [kwok]}]}]
  containers:
    - name: copy
      image: ${BUSYBOX_IMAGE}
      command: [sleep, "600"]
      volumeMounts: [{name: results, mountPath: /results, readOnly: true}]
  volumes: [{name: results, persistentVolumeClaim: {claimName: loadtest-results}}]
YAML
  then
    log "ERROR: cannot create ${COPY_POD}"
    return 1
  fi
  local ok=false
  if mkdir -p "$(dirname "${dest}")" && rm -rf "${dest}.partial" &&
    k wait "pod/${COPY_POD}" --for=condition=Ready --timeout=5m >/dev/null &&
    k cp "${COPY_POD}:/results/${RUN_ID}" "${dest}.partial" >/dev/null &&
    [ -f "${dest}.partial/phases.json" ] && rm -rf "${dest}" && mv "${dest}.partial" "${dest}"; then
    ok=true
  fi
  kp delete pod "${COPY_POD}" --wait=false >/dev/null 2>&1 || true
  if [ "${ok}" != "true" ]; then
    log "ERROR: copying the results failed; they stay in ${RUNNER_NAMESPACE}/loadtest-results until make loadtest-down"
    return 1
  fi
  log "results: ${dest}"
}

main() {
  log "run ${RUN_ID}: Job ${RUNNER_NAMESPACE}/${JOB}"
  install_runner_chart --set "run.id=${RUN_ID}"
  # The run's values can change test.scale.podsPerNode; the Job checks capacity.
  sync_node_capacity
  wait_until "the runner Pod to start" 600 \
    sh -c "kubectl -n '${RUNNER_NAMESPACE}' get pods -l 'loadtest.karta/run=${RUN_ID}' \
      -o jsonpath='{.items[0].status.phase}' 2>/dev/null | grep -qE 'Running|Succeeded|Failed'"
  follow
  log "runner Job ${JOB_STATUS}"
  # Exit 1 for a failed budget, 2 when the results did not reach this machine.
  copy_results || exit 2
  [ "${JOB_STATUS}" = "Succeeded" ]
}

main "$@"
