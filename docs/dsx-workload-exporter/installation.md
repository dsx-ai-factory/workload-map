---
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
title: Install the DSX Workload Exporter with Helm
sidebar-title: Installation
description: Learn how to install the DSX workload exporter with Helm and verify that it serves Prometheus metrics.
---

The Karta Helm chart can run the DSX workload exporter independently of the Karta Operator. In this guide, you install the exporter and check its readiness and metrics endpoints. For the metrics it exposes, refer to the [exporter overview](README.md).

## Prerequisites

Install Helm and `kubectl`, and configure both to use the target Kubernetes cluster.

## Install

Set `VERSION` to a published chart version that includes the exporter. Chart
version `0.3.0` predates it. The chart supplies the matching exporter image. You can use its default values.

```sh
VERSION=CHART_VERSION

helm upgrade --install dsx-workload \
  oci://ghcr.io/dsx-ai-factory/workload-map/karta \
  --version "$VERSION" \
  --namespace karta-system --create-namespace \
  --set operator.enabled=false \
  --set webhook.enabled=false \
  --set exporter.enabled=true \
  --wait --timeout 5m
```

Helm creates the installation namespace. The exporter observes all namespaces
except `kube-system`, `kube-public` and `kube-node-lease` by default.
Both bundled and cluster Karta definitions are enabled. The chart installs the
Karta CRD and maintains it through its upgrade hook. Built-in workload kinds do
not require creating Karta objects. Cluster definitions override bundled ones.

Use a separate namespace and release if Karta is already installed. To leave
its shared CRD unchanged, add both `--skip-crds` and
`--set crdUpgrader.enabled=false`.

## Verify

Forward the exporter Service port to your machine.

```sh
kubectl -n karta-system port-forward service/dsx-workload-exporter 8080:8080
```

In another terminal, check the readiness endpoint and list the exporter metrics.

```sh
curl -fv http://127.0.0.1:8080/readyz
curl -fsS http://127.0.0.1:8080/metrics | grep '^dsx_'
```

With [HTTPS](configuration.md#https) enabled, verify against the CA and the
Service name in the certificate:

```sh
curl -fsS --cacert ca.crt --noproxy dsx-workload-exporter.karta-system.svc \
  --resolve dsx-workload-exporter.karta-system.svc:8080:127.0.0.1 \
  https://dsx-workload-exporter.karta-system.svc:8080/metrics | grep '^dsx_'
```

Readiness returns HTTP 200 with an empty body when the definition inventory and
required watches are healthy and, with HTTPS, the served certificate passes the
[certificate check](configuration.md#https). Otherwise it returns HTTP 503 with
the reason: the time the certificate starts or ended, or why the verifier
rejects it, such as an incompatible key usage. Inspect `dsx_exporter_observation_valid` for
collection and workload errors. A successful scrape alone does not establish valid observations.
Refer to the [metric reference](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/keps/0001-metrics-exporter/README.md#metrics).

## Configure

The [configuration reference](configuration.md#helm-values) covers namespace
selection, definition sources, labels, worker counts, resources and permissions.
To let an existing Prometheus Operator discover the exporter, follow
[Prometheus integration](configuration.md#prometheus-operator).

For a catalog-only installation without the Karta CRD, add these flags to the
install command:

```sh
--skip-crds \
--set crdUpgrader.enabled=false \
--set exporter.kartaDefinitionSource.cluster.enabled=false
```

For an unreleased checkout, use `./charts/karta` instead of the OCI URL and omit
`--version`. Set `exporter.image.repository` and `exporter.image.tag` to an image
built from that checkout. Follow the [exporter build instructions](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/README.md#development).

## Uninstall

Remove the Helm release when you finish using the exporter.

```sh
helm uninstall dsx-workload --namespace karta-system
```

The namespace and shared Karta CRD remain. Other installations may use them.

## Next Steps

Use the [query examples](queries.md) to join the exported workload identities with measurements in Prometheus.
