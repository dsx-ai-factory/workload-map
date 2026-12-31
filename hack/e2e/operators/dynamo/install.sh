#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
#
# dynamo-platform (mocker DGD). Depends on grove (see deps_of in up.sh).
# shellcheck disable=SC2154  # DYNAMO_VERSION comes from global.env via _common.sh
set -euo pipefail
MODULE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "${MODULE_DIR}/../_common.sh"

main() {
  echo "==> dynamo-platform ${DYNAMO_VERSION} (mocker DGD)"
  # The platform chart is published on NGC as an https .tgz (anonymous). etcd is
  # off by default; the mocker workers need it for the distributed runtime. The
  # operator and dynamo-planner images are public and multi-arch. Fetch into a temp
  # dir cleaned up on exit rather than leaving an artifact in /tmp. tmp is not local
  # so the EXIT trap (which fires after main returns) can still resolve it under set -u.
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' EXIT
  curl -fsSL -o "${tmp}/dynamo-platform.tgz" \
    "https://helm.ngc.nvidia.com/nvidia/ai-dynamo/charts/dynamo-platform-${DYNAMO_VERSION}.tgz"
  # Grove is installed in this cluster but stays off in the operator: the
  # no-multinode-orchestrator flow needs a multinode graph to find no orchestrator.
  # The chart default is already false; the pin keeps a future default from
  # silently turning the flow into a running graph.
  helm upgrade -i dynamo-platform "${tmp}/dynamo-platform.tgz" -n dynamo-system --create-namespace \
    --set global.etcd.install=true --set global.grove.enabled=false --wait --timeout 8m >/dev/null
  # Dummy HF token: the mocker references the secret but downloads no model.
  ensure_secret default hf-token-secret HF_TOKEN=dummy
}

main "$@"
