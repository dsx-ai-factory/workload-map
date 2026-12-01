<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 NVIDIA Corporation -->

# Exporter scale test

This scale test measures the DSX workload exporter with 10k to 150k Pods. KWOK
runs fake nodes and sets Pod status, so no container runs. The real Deployment,
Job, JobSet and LeaderWorkerSet controllers create the owner chains. A Go runner
runs as a Job in the cluster: it creates the workload roots, runs the phases,
reads Prometheus and writes the budget report.

## Quick start

```sh
make loadtest-bench                 # no cluster: Store and /metrics cost at 10k, 50k, 150k Pods
make loadtest-up TIER=10k           # kind, KWOK, Prometheus, Grafana, JobSet, LWS, exporter, runner chart
make loadtest-grafana               # in another terminal: live dashboard
make loadtest-run TIER=10k          # runner Job: all phases, then the budget report
make loadtest-down
```

The cluster uses its own kubeconfig, `~/.kube/kind-karta-load.kubeconfig`. Your
current kubectl context does not change.

Local kind needs approximately 16 GB of memory for Docker at the 10k tier. With the
Docker Desktop default of 8 GB, the API server stops answering during create.

## How it fits together

| Part | Where | Installed by |
| --- | --- | --- |
| KWOK controller and stages | `kube-system` | `up.sh` (upstream manifests) |
| kube-prometheus-stack | Helm release `loadtest` in `loadtest-monitoring` | `up.sh` |
| JobSet and LWS operators | their own namespaces | `up.sh` (e2e installers) |
| Exporter | Helm release `karta` in `karta-system` | `up.sh` (`charts/karta`) |
| KWOK nodes, fail stage, runner RBAC, config, results volume | Helm release `loadtest` in `loadtest-runner` | `up.sh` (`chart/`) |
| Runner Job | Helm release `loadtest`, `run.id` set | `run.sh` |

The runner is the Go program in this directory (`main.go`, `internal/`). Its image
is `karta-loadtest:dev`, built by `make loadtest-runner-image`. In the cluster it
reaches Prometheus by Service DNS and the exporter pprof endpoint through an API
server port-forward, because the chart binds pprof to the Pod's localhost.

Each `make loadtest-run` installs the runner chart with a new `run.id`. That
creates the Job `loadtest-<tier>-<time>`, and Helm removes the Job of the previous
run. `run.sh` follows the Job log, copies the run from the results volume to
`results/<tier>-<time>/` with a short-lived Pod, and exits 1 when the Job failed,
for example on a failed budget, and 2 when the results could not be copied. Those
stay on the volume until `make loadtest-down`.

## Existing cluster

`CLUSTER_MODE=existing` uses the current kubectl context, for example a kind
cluster on a VM. The scripts copy that context to
`~/.kube/loadtest-<context>-<hash>.kubeconfig`, so a context switch in another
terminal does not move a run.

The scale test touches only what it owns:

- Each Helm release it installs (`karta`, the monitoring release and the runner
  chart) carries the label `loadtest.karta/owned=true`. up.sh stops when a
  release of the same name exists without it, and down.sh removes only labeled
  releases.
- The fake nodes are named `loadtest-kwok-<n>` and labeled
  `loadtest.karta/node=true`, and the load selects that label, so it never lands
  on fake nodes of the cluster's own. Helm refuses to take over a node or a
  stage of the same name.
- A KWOK the cluster already runs is reused as is. up.sh stops when it has the
  stage `pod-complete`, which would complete the load's Job Pods, instead of
  removing that stage.
- down.sh waits for the load namespaces to empty before it removes KWOK, so KWOK
  finishes the fake Pods. It keeps the JobSet and LWS operators.

```sh
make loadtest-image CLUSTER_MODE=existing        # build both images for linux/amd64, import them into each real node via kubectl
make loadtest-up CLUSTER_MODE=existing TIER=50k
make loadtest-run CLUSTER_MODE=existing TIER=50k
make loadtest-down CLUSTER_MODE=existing         # removes only what the scale test added
```

The results volume needs a default StorageClass, or set
`results.storageClassName`.

If the cluster already runs a Prometheus operator, up.sh reuses it at its chart
version and adds only Prometheus and kube-state-metrics, as the release
`loadtest` in `loadtest-monitoring`. That Prometheus scrapes only ServiceMonitors
labeled `release=loadtest`.

## Tiers

The tier counts Pods, not workloads. 150k is the upstream limit for one cluster.

| Tier | Pods | KWOK nodes | Namespaces | Exporter qps/burst/workers | Cluster |
| --- | --- | --- | --- | --- | --- |
| 10k | 10,000 | 50 | 20 | 20/40/4 | kind |
| 50k | 50,000 | 250 | 100 | 50/100/8 | kind, 16 GB or more for Docker |
| 150k | 150,000 | 750 | 300 | 100/200/16 | dedicated control plane |

Each tier is a values file, `chart/tiers/<tier>.yaml`. Both releases get it: the
karta release reads its `exporter` keys (workers, API client limits, GOMEMLIMIT,
memory limit), and the runner chart reads `test.scale` and `test.budgets`.
`TIER=custom` takes a values file of your own with the same keys:

```sh
cp hack/loadtest/exporter/chart/tiers/50k.yaml my-80k.yaml   # edit the scale, budgets and exporter limits
make loadtest-up TIER=custom LOADTEST_VALUES=my-80k.yaml
make loadtest-run TIER=custom LOADTEST_VALUES=my-80k.yaml
```

Run `make loadtest-up` again after you change the tier, so the node count and the
exporter limits follow.

## Workload mix

| Type | Share of Pods | Owner chain |
| --- | --- | --- |
| Deployment | 35% | Pod, ReplicaSet, Deployment |
| Job | 15% | Pod, Job |
| JobSet | 35% | Pod, Job, JobSet |
| LeaderWorkerSet | 10% | Pod, StatefulSet, leader Pod, StatefulSet, LeaderWorkerSet |
| Bare Pod | 5% | the Pod is the root |

Every type except bare Pods has 4 Pods (`test.podsPerWorkload`). The root
templates are in `internal/workloads/templates/`. KWOK keeps Job Pods Running:
up.sh removes the upstream `pod-complete` stage.

## Phases

| Phase | What happens | Measured |
| --- | --- | --- |
| create | delete the load of an earlier run, then create the roots at `test.create.qps` | time to create |
| sync | wait until every planned load Pod is Running, then for a correct row for every Pod | rows after Pods |
| steady | no change for `test.phases.steady` | memory, scrape time, API requests |
| churn | each cycle replaces `test.phases.churn.percent` of the roots and fails `test.phases.churn.failPercent` of Running Pods | API requests during churn |
| drain | wait until every planned Pod is Running again, the queues are empty and every row is correct | time to drain |
| recover | restart the exporter, wait for correct rows from the new Pod | time to recover |

Churn deletes roots with background cascade and creates them again from their
template under new names (`-c<cycle>`), so a copy never waits for the old children
to be collected. A failed Pod gets the annotation `loadtest.karta/fail=true`, and
the KWOK stage in `chart/files/pod-fail-stage.yaml` moves it to Failed. Its
controller replaces it.

A correct row is checked by UID, not by count. For every live load Pod, the
runner follows the controller owner references to the workload root, and
requires exactly one `dsx_workload_pod_info` row from the current exporter Pod
with that `pod_uid`, that `workload_uid` and `observation_valid="true"`. A row for
a Pod that no longer exists fails the check too. Rows of an exporter Pod replaced
moments ago do not count. Pods whose owner the garbage collector is removing are
left out until they are gone.

`test.phases.start=steady` or `churn` reuses the workloads of an earlier run. The
run first waits until every planned Pod is Running and the newest exporter Pod is
scraped, has empty queues and has a correct row for every load Pod, so the steady
phase never includes a startup sync after `make loadtest-up` restarts the
exporter.

The sync and recover times have the resolution of the scrape interval (30s) plus
the 15s poll.

## Configuration

`chart/values.yaml` documents every test setting under `test`. On top of the tier
file, `LOADTEST_VALUES=<file>` adds a values file and `LOADTEST_SET` adds `--set`
pairs. Both go to both releases:

```sh
make loadtest-run TIER=50k LOADTEST_SET=test.phases.steady=30m,test.phases.churn.percent=20
make loadtest-up TIER=50k LOADTEST_SET=exporter.tuning.apiClient.qps=80
```

`loadtest.env` holds the script settings and the version pins: cluster mode,
images, namespaces, KWOK and kube-prometheus-stack versions.

The exporter runs with `GOMEMLIMIT` at 90% of the memory budget of the tier
(`exporter.tuning.goMemoryLimit` in the tier file), so its GC behaves as in a Pod
sized to that budget even when the container limit leaves room. Set
`LOADTEST_SET=exporter.tuning.goMemoryLimit=auto` for the chart default, 90% of the
container limit.

The runner also runs outside the cluster with the current kubeconfig, for
debugging:

```sh
cd hack/loadtest/exporter
go run . run --config my-config.yaml --results results --prometheus-url http://localhost:9090
```

## Results

Each run writes `results/<tier>-<time>/`:

- `phases.json`: the config, the plan, phase start times and the measured points.
- `report.txt` and `summary.json`: the budget table.
- `churn/`: the roots each churn cycle replaced.
- `pprof/`: heap, allocs and goroutine profiles after steady, drain and recover. A
  heap profile is taken after a forced GC, so it is the live heap; the report lists
  it as `exporter live heap`, which compares across runs better than heap in use.
  CPU profiles cover the last minute of steady (`steady-cpu.pb.gz`) and the first
  `test.phases.churn.cpuProfile` of churn (`churn-cpu.pb.gz`). Compare two runs
  with `go tool pprof -diff_base <old> <new>`.

`make loadtest-report` builds the table of the newest run again, with Prometheus
on a local port-forward. It exits 1 when a budget fails. `make loadtest-profile`
captures profiles of the running exporter at any time.

## Dashboard

`make loadtest-up` installs Grafana and the dashboard `karta-load`. The dashboard
shows coverage (load Pods against exporter rows), workloads by kind and phase,
exporter CPU and memory, scrape cost, workqueues, the Kubernetes API and the
control plane. The runner marks each phase on every panel.

```sh
make loadtest-grafana               # prints the link and the admin password, then port-forwards
```

`grafana/dashboard.json` is generated. Edit `grafana/gen_dashboard.py`, then
regenerate the JSON and commit both files:

```sh
python3 -I hack/loadtest/exporter/grafana/gen_dashboard.py hack/loadtest/exporter/grafana/dashboard.json
```

Set `GRAFANA_ENABLED=false` to install Prometheus only.

## Exporter metrics

The exporter serves Go, process, client-go and workqueue metrics on `/metrics`.
See [exportermetrics](../../../dsx-workload-exporter/pkg/exportermetrics/README.md). The
report uses `workqueue_depth` and `rest_client_requests_total`.

## Limits

- kind holds the 10k and 50k tiers. 150k needs a control plane with approximately
  8 to 16 vCPU and 32 to 64 GB of memory.
- DaemonSets that tolerate every taint, such as kindnet and kube-proxy, also get
  fake Pods on each KWOK node. They are outside the load namespaces.
- The runner ServiceAccount can create Pods and workloads in any namespace and
  delete namespaces. Use this scale test only on a disposable cluster.
- GPU inputs, DCGM and the PromQL joins are not part of this test.
