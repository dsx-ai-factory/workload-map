---
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation
title: DSX Workload Exporter
sidebar-title: Overview
description: Learn how the DSX workload exporter links Pod measurements to the workloads that own them.
---

The DSX workload exporter maps each Pod to its workload, component, instance, and group. It also reports workload status and creation time. Prometheus can use this mapping to join CPU, memory, and GPU measurements from other exporters to the workload that owns the Pod.

For example, you can find the GPU utilization of a training Job even when the GPU exporter reports only the Pod identity. Low utilization alone does not establish that the Job is idle.

## Collect and Query Workload Metrics

Use these guides to set up the exporter and work with its metrics.

- [Install the exporter with Helm](installation.md) and verify that it serves metrics.
- [Configure the exporter](configuration.md) to select workloads and control metric output.
- [Run PromQL queries](queries.md) to attribute resource use, inspect shared GPUs, and identify low GPU activity.
- [Act on workload changes with Kyverno](../tutorials/act-on-workload-change/act-on-workload-changes.md) to suspend an idle GPU Job or delete failed workloads.

## Related Resources

The repository includes the [metric names, labels, and validity rules](https://github.com/dsx-ai-factory/workload-map/blob/main/docs/keps/0001-metrics-exporter/README.md#metrics), [Grafana dashboards and Prometheus recording rules](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/examples/grafana/README.md), and [instructions to build and run the exporter binary](https://github.com/dsx-ai-factory/workload-map/blob/main/dsx-workload-exporter/README.md).
