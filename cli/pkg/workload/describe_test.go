// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package workload

import (
	"context"
	"os"
	"path/filepath"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	corev1 "k8s.io/api/core/v1"
	apiresource "k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/yaml"

	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/tree"
)

// describeFixture resolves a manifest from testdata through the built-in
// catalog, the way the describe command resolves a live object.
func describeFixture(name string, pods ...corev1.Pod) *DescribeView {
	GinkgoHelper()

	raw, err := os.ReadFile(filepath.Join("testdata", name))
	Expect(err).NotTo(HaveOccurred())

	return describeObject(raw, pods...)
}

// componentNamed finds a component at any depth, so a test does not have to
// spell out the path through grouping components.
func componentNamed(components []ComponentView, name string) *ComponentView {
	for i := range components {
		if components[i].Name == name {
			return &components[i]
		}
		if found := componentNamed(components[i].Children, name); found != nil {
			return found
		}
	}
	return nil
}

// livePod builds a scheduled, ready pod carrying labels a PodSelector matches.
func livePod(name, node string, labels map[string]string, gpus string) corev1.Pod {
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ml-team", Labels: labels},
		Spec: corev1.PodSpec{
			NodeName: node,
			Containers: []corev1.Container{{
				Name: "main",
				Resources: corev1.ResourceRequirements{
					Requests: corev1.ResourceList{gpuResourceName: resourceQuantity(gpus)},
				},
			}},
		},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}},
		},
	}
}

// unschedulablePod is a pod that never got a node, so its node reads as null.
func unschedulablePod(name string, labels map[string]string) corev1.Pod {
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ml-team", Labels: labels},
		Status: corev1.PodStatus{
			Phase: corev1.PodPending,
			Conditions: []corev1.PodCondition{{
				Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable",
			}},
		},
	}
}

// completedPod is a pod that ran to completion: not ready, but not failing.
func completedPod(name string, labels map[string]string) corev1.Pod {
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ml-team", Labels: labels},
		Status: corev1.PodStatus{
			Phase: corev1.PodSucceeded,
			Conditions: []corev1.PodCondition{
				{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
				{Type: corev1.PodReady, Status: corev1.ConditionFalse, Reason: "PodCompleted"},
			},
		},
	}
}

func masterLabels() map[string]string {
	return map[string]string{"training.kubeflow.org/replica-type": "master"}
}

func workerLabels() map[string]string {
	return map[string]string{"training.kubeflow.org/replica-type": "worker"}
}

var _ = Describe("ResolveDescribe", func() {

	It("preserves the child for a Ray worker group named worker", func() {
		view := describeObject([]byte(`
apiVersion: ray.io/v1
kind: RayCluster
metadata:
  name: ray
spec:
  headGroupSpec:
    template:
      spec:
        containers: [{name: ray-head, image: ray}]
  workerGroupSpecs:
    - groupName: worker
      replicas: 1
      template:
        spec:
          containers: [{name: ray-worker, image: ray}]
`), livePod("ray-worker-0", "node-01", map[string]string{
			"ray.io/node-type": "worker",
			"ray.io/group":     "worker",
		}, "0"))

		worker := componentNamed(view.Components, "worker")
		Expect(worker).NotTo(BeNil())
		Expect(worker.Children).To(HaveLen(1))
		Expect(worker.Children[0].Name).To(Equal("worker"))
		Expect(worker.Children[0].Replicas).To(Equal(Replicas{Desired: 1, Current: 1, Ready: 1}))
	})

	Context("without pods, as file mode builds it", func() {
		It("carries the structure, the desired scale and the requested resources", func() {
			view := describeFixture("pytorchjob.yaml")

			Expect(view.Name).To(Equal("llama-finetune"))
			Expect(view.Kind).To(Equal("PyTorchJob"))
			Expect(view.Definition).To(Equal("kubeflow-org-pytorchjob-v1"))
			Expect(view.Origin).To(Equal(string(definitions.OriginCatalog)))

			master := componentNamed(view.Components, "master")
			Expect(master).NotTo(BeNil())
			Expect(master.Replicas).To(Equal(Replicas{Desired: 1}))
			Expect(master.Resources.GPUs).To(Equal(int64(1)))

			worker := componentNamed(view.Components, "worker")
			Expect(worker.Replicas).To(Equal(Replicas{Desired: 4}))
			Expect(worker.Resources.GPUs).To(Equal(int64(32)), "8 per replica across 4 replicas")

			Expect(view.Resources.GPUs).To(Equal(int64(33)))
		})

		It("leaves every live field empty rather than reporting zeroes as facts", func() {
			view := describeFixture("pytorchjob.yaml")

			for _, component := range view.Components {
				Expect(component.Pods).To(BeEmpty())
				Expect(component.Nodes).To(BeEmpty())
				Expect(component.Replicas.Current).To(BeZero())
				Expect(component.Replicas.Ready).To(BeZero())
			}
		})
	})

	Context("with live pods", func() {
		It("attributes each pod to the component its selector names", func() {
			view := describeFixture("pytorchjob.yaml",
				livePod("llama-finetune-master-0", "node-01", masterLabels(), "1"),
				livePod("llama-finetune-worker-1", "node-03", workerLabels(), "8"),
				livePod("llama-finetune-worker-0", "node-02", workerLabels(), "8"),
				livePod("llama-finetune-worker-2", "node-04", workerLabels(), "8"),
				unschedulablePod("llama-finetune-worker-3", workerLabels()),
			)

			master := componentNamed(view.Components, "master")
			Expect(master.Replicas).To(Equal(Replicas{Desired: 1, Current: 1, Ready: 1}))
			Expect(master.Nodes).To(Equal([]string{"node-01"}))

			worker := componentNamed(view.Components, "worker")
			Expect(worker.Replicas).To(Equal(Replicas{Desired: 4, Current: 4, Ready: 3}))
			Expect(worker.Nodes).To(Equal([]string{"node-02", "node-03", "node-04"}))

			names := make([]string, 0, len(worker.Pods))
			for _, pod := range worker.Pods {
				names = append(names, pod.Name)
			}
			Expect(names).To(Equal([]string{
				"llama-finetune-worker-0", "llama-finetune-worker-1",
				"llama-finetune-worker-2", "llama-finetune-worker-3",
			}), "pod rows are name-ordered, so a re-run reads the same")
		})

		It("reports an unscheduled pod as a null node with its reason", func() {
			view := describeFixture("pytorchjob.yaml",
				unschedulablePod("llama-finetune-worker-3", workerLabels()))

			pending := componentNamed(view.Components, "worker").Pods[0]
			Expect(pending.Node).To(BeNil())
			Expect(pending.Ready).To(BeFalse())
			Expect(pending.Phase).To(Equal("Pending"))
			Expect(pending.Reason).To(Equal("Unschedulable"))
		})

		// The selector says which role a pod plays, so a worker pod must not
		// land under master just because both belong to the workload.
		It("does not claim a pod for a component whose selector rejects it", func() {
			view := describeFixture("pytorchjob.yaml",
				livePod("llama-finetune-worker-0", "node-02", workerLabels(), "8"))

			Expect(componentNamed(view.Components, "master").Pods).To(BeEmpty())
			Expect(componentNamed(view.Components, "worker").Pods).To(HaveLen(1))
		})

		// Requested resources come from the spec, so they do not move when a
		// replica is missing; only the counts do.
		It("keeps the requested totals independent of how many pods exist", func() {
			withPods := describeFixture("pytorchjob.yaml",
				livePod("llama-finetune-master-0", "node-01", masterLabels(), "1"))

			Expect(withPods.Resources.GPUs).To(Equal(describeFixture("pytorchjob.yaml").Resources.GPUs))
		})
	})

	// tree.Build drops the root, so a Deployment's own pod template is only
	// visible to a consumer that asks the root component for it.
	It("renders a workload whose pod template lives on the root", func() {
		view := describeFixture("deployment.yaml")

		Expect(view.Components).To(HaveLen(1))
		Expect(view.Components[0].Name).To(Equal("deployment"))
		Expect(view.Components[0].Replicas.Desired).To(Equal(int32(3)))
		Expect(view.Resources.GPUs).To(Equal(int64(6)), "a limit counts when no request is set")
	})

	// The Deployment definition names a ReplicaSet child that carries no pods,
	// no scale and no descendants of its own.
	It("collapses an intermediate component that carries nothing", func() {
		Expect(componentNamed(describeFixture("deployment.yaml").Components, "replicaset")).To(BeNil())
	})

	// Scaled to zero is a state a workload is deliberately in, not plumbing the
	// definition named and the workload never used.
	It("keeps a pod-bearing component scaled to zero", func() {
		view := describeObject([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: embed-svc
  namespace: ml-team
spec:
  replicas: 0
  template:
    spec:
      containers:
        - name: server
`))

		Expect(view.Components).To(HaveLen(1))
		Expect(view.Components[0].Name).To(Equal("deployment"))
		Expect(view.Components[0].Replicas).To(Equal(Replicas{}))
	})

	// Each child is named by its instance key, not by the component.
	It("splits a multi-instance component into one child per instance", func() {
		view := describeFixture("dynamographdeployment.yaml")

		frontend := componentNamed(view.Components, "Frontend")
		Expect(frontend).NotTo(BeNil())
		Expect(frontend.Replicas.Desired).To(Equal(int32(2)))
		Expect(frontend.Resources.GPUs).To(Equal(int64(2)))

		prefill := componentNamed(view.Components, "PrefillWorker")
		Expect(prefill.Replicas.Desired).To(Equal(int32(4)))
		Expect(prefill.Resources.GPUs).To(Equal(int64(32)))

		Expect(view.Resources.GPUs).To(Equal(int64(34)))
	})

	// A root can carry a pod template and a selector at once, so the pods it
	// claims are only the ones that selector accepts.
	It("applies the root's own component-type selector to its pods", func() {
		karta := kartaNamed("apps-deployment-v1")
		karta.Spec.StructureDefinition.RootComponent.PodSelector = &v1alpha1.PodSelector{
			ComponentTypeSelector: &v1alpha1.ComponentTypeSelector{
				KeyPath: `.metadata.labels["role"]`,
				Value:   ptr.To("serve"),
			},
		}

		obj := &unstructured.Unstructured{}
		Expect(yaml.Unmarshal([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata: {name: embed-svc, namespace: ml-team}
spec:
  replicas: 2
  template:
    spec:
      containers: [{name: server}]
`), obj)).To(Succeed())

		view, err := ResolveDescribe(context.Background(), obj,
			definitions.Definition{Karta: karta, Origin: definitions.OriginCatalog},
			[]corev1.Pod{
				livePod("embed-svc-0", "node-01", map[string]string{"role": "serve"}, "1"),
				livePod("embed-svc-sidecar", "node-02", map[string]string{"role": "proxy"}, "1"),
			})
		Expect(err).NotTo(HaveOccurred())

		pods := view.Components[0].Pods
		Expect(pods).To(HaveLen(1))
		Expect(pods[0].Name).To(Equal("embed-svc-0"))
	})

	// Nothing else reports this component's scale, so dropping it loses a
	// replica count the manifest states outright.
	It("keeps a grouping component that declares its own scale", func() {
		view := describeObject([]byte(`
apiVersion: grove.io/v1alpha1
kind: PodCliqueSet
metadata:
  name: serve
  namespace: ml-team
spec:
  replicas: 1
  template:
    cliques:
      - name: worker
        spec:
          replicas: 2
          podSpec:
            containers: [{name: main}]
    podCliqueScalingGroups:
      - name: sg
        replicas: 3
`))

		group := componentNamed(view.Components, "scalinggroup")
		Expect(group).NotTo(BeNil())
		Expect(group.Replicas.Desired).To(Equal(int32(3)))
	})

	// A group's scale multiplies through to leader and worker, so counting it
	// again on the group itself would report twice the workload.
	It("does not count a grouping component's scale that already reached its children", func() {
		group := componentNamed(describeFixture("leaderworkerset.yaml").Components, "group")

		Expect(group.Replicas.Desired).To(Equal(int32(8)), "leader 2 plus worker 6, not plus the group's own 2")
	})

	// Succeeded leaves no status reason, so without the ready condition a
	// finished pod is indistinguishable from one that is stuck.
	It("explains a pod that ran to completion", func() {
		view := describeFixture("pytorchjob.yaml",
			completedPod("llama-finetune-master-0", masterLabels()))

		pod := componentNamed(view.Components, "master").Pods[0]
		Expect(pod.Phase).To(Equal("Succeeded"))
		Expect(pod.Reason).To(Equal("PodCompleted"))
	})

	// Milvus names 18 pod-bearing components and gives only 12 a selector. Left
	// unchecked the other six each claim the whole workload, so one pod reports
	// under seven components and ready counts exceed desired.
	It("does not let a selectorless component claim a sibling's pods", func() {
		view := describeObject([]byte(`
apiVersion: milvus.io/v1beta1
kind: Milvus
metadata:
  name: vectors
  namespace: ml-team
spec:
  components:
    proxy:
      replicas: 1
`), milvusPod("vectors-proxy-0", "proxy"))

		Expect(componentNamed(view.Components, "proxy").Pods).To(HaveLen(1))
		for _, name := range []string{"etcd", "minio", "pulsar-broker"} {
			Expect(componentNamed(view.Components, name).Pods).To(BeEmpty(), name+" has no selector and owns no pod")
		}
	})

	// With one pod-bearing component there is nothing to confuse a pod with, so
	// a definition that names no selector still attributes its pods.
	It("lets the only pod-bearing component claim pods without a selector", func() {
		view := describeObject([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: embed-svc
  namespace: ml-team
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: server
`), livePod("embed-svc-0", "node-01", nil, "0"))

		Expect(view.Components[0].Pods).To(HaveLen(1))
	})

	// A definition may set several fragmented paths at once, and a container
	// override that declares no resources must not hide the request the CR
	// states at its own level.
	It("reads the CR-level request when a container override declares none", func() {
		view := describeObject([]byte(`
apiVersion: nvidia.com/v1alpha1
kind: DynamoGraphDeployment
metadata:
  name: my-pipeline
  namespace: ml-team
spec:
  services:
    Frontend:
      replicas: 1
      resources:
        requests:
          nvidia.com/gpu: "4"
      extraPodSpec:
        mainContainer:
          name: main
          image: svc:v1
`))

		Expect(view.Resources.GPUs).To(Equal(int64(4)))
	})

	// Containers and Container name different containers, so a definition
	// setting both is declaring two, not restating one.
	It("sums the containers a fragmented spec names through separate paths", func() {
		request := fragmentedRequest(resource.FragmentedPodSpec{
			Containers: []corev1.Container{gpuContainer("2")},
			Container:  ptr.To(gpuContainer("3")),
			Resources: &corev1.ResourceRequirements{
				Requests: corev1.ResourceList{gpuResourceName: resourceQuantity("99")},
			},
		})

		Expect(request.GPUs).To(Equal(int64(5)), "the CR-level request restates what the containers declare")
	})

	// One instance is still an instance: a component whose pods are told apart
	// by instance id must filter by it even when the spec is down to one, or a
	// pod left over from a removed instance lands on the survivor.
	It("filters by instance when a component resolves to a single instance", func() {
		view := describeObject([]byte(`
apiVersion: nvidia.com/v1alpha1
kind: DynamoGraphDeployment
metadata:
  name: my-pipeline
  namespace: ml-team
spec:
  services:
    Frontend:
      replicas: 1
`),
			dynamoPod("frontend-0", "Frontend"),
			dynamoPod("prefill-0-terminating", "PrefillWorker"))

		frontend := componentNamed(view.Components, "Frontend")
		Expect(frontend).NotTo(BeNil(), "the row is named for the instance, as it is with several")
		Expect(frontend.Pods).To(HaveLen(1))
		Expect(frontend.Pods[0].Name).To(Equal("frontend-0"))
	})

	It("sums cpu as millicores and memory as bytes", func() {
		view := describeObject([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: embed-svc
  namespace: ml-team
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: server
          resources:
            requests:
              cpu: "500m"
              memory: "1Gi"
`))

		Expect(view.Resources.CPUMillis).To(Equal(int64(1000)))
		Expect(view.Resources.MemoryBytes).To(Equal(int64(2 * 1024 * 1024 * 1024)))
	})

	DescribeTable("accounts for native sidecars in init-container order", func(sidecarFirst bool, expectedCPU, expectedMemory, expectedGPUs apiresource.Quantity) {
		sidecar := corev1.Container{
			Name:          "proxy",
			RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways),
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
				corev1.ResourceCPU:    resourceQuantity("1"),
				corev1.ResourceMemory: resourceQuantity("1Gi"),
				gpuResourceName:       resourceQuantity("1"),
			}},
		}
		setup := corev1.Container{
			Name: "setup",
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
				corev1.ResourceCPU:    resourceQuantity("4"),
				corev1.ResourceMemory: resourceQuantity("4Gi"),
				gpuResourceName:       resourceQuantity("2"),
			}},
		}
		spec := corev1.PodSpec{
			Containers: []corev1.Container{{
				Name: "app",
				Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
					corev1.ResourceCPU:    resourceQuantity("1"),
					corev1.ResourceMemory: resourceQuantity("1Gi"),
				}},
			}},
			InitContainers: []corev1.Container{setup, sidecar},
		}
		if sidecarFirst {
			spec.InitContainers = []corev1.Container{sidecar, setup}
		}

		request := podRequest(spec)
		Expect(request.CPUMillis).To(Equal(expectedCPU.MilliValue()))
		Expect(request.MemoryBytes).To(Equal(expectedMemory.Value()))
		Expect(request.GPUs).To(Equal(expectedGPUs.Value()))
	},
		Entry("includes a sidecar running before setup", true, resourceQuantity("5"), resourceQuantity("5Gi"), resourceQuantity("3")),
		Entry("excludes a sidecar that starts after setup", false, resourceQuantity("4"), resourceQuantity("4Gi"), resourceQuantity("2")),
	)

	It("includes all preceding native sidecars in the init-container resource peak", func() {
		spec := corev1.PodSpec{
			Containers: []corev1.Container{{
				Name: "app",
				Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
					corev1.ResourceCPU:    resourceQuantity("1"),
					corev1.ResourceMemory: resourceQuantity("1Gi"),
				}},
			}},
			InitContainers: []corev1.Container{
				{
					Name:          "proxy",
					RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways),
					Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
						corev1.ResourceCPU:    resourceQuantity("1"),
						corev1.ResourceMemory: resourceQuantity("1Gi"),
						gpuResourceName:       resourceQuantity("1"),
					}},
				},
				{
					Name:          "dns",
					RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways),
					Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
						corev1.ResourceCPU:    resourceQuantity("1"),
						corev1.ResourceMemory: resourceQuantity("512Mi"),
						gpuResourceName:       resourceQuantity("1"),
					}},
				},
				{
					Name: "setup",
					Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
						corev1.ResourceCPU:    resourceQuantity("4"),
						corev1.ResourceMemory: resourceQuantity("4Gi"),
						gpuResourceName:       resourceQuantity("2"),
					}},
				},
			},
		}

		request := podRequest(spec)
		expectedCPU, expectedMemory, expectedGPUs := resourceQuantity("6"), resourceQuantity("5.5Gi"), resourceQuantity("4")
		Expect(request.CPUMillis).To(Equal(expectedCPU.MilliValue()))
		Expect(request.MemoryBytes).To(Equal(expectedMemory.Value()))
		Expect(request.GPUs).To(Equal(expectedGPUs.Value()))
	})

	// Reading only the containers reports a pod smaller than the one placed.
	It("prefers a pod-level request over the containers and adds the overhead", func() {
		view := describeObject([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: embed-svc
  namespace: ml-team
spec:
  replicas: 2
  template:
    spec:
      overhead:
        cpu: "100m"
        memory: "128Mi"
      resources:
        requests:
          cpu: "2"
          memory: "4Gi"
      containers:
        - name: server
          resources:
            requests:
              cpu: "500m"
              memory: "1Gi"
              nvidia.com/gpu: "1"
`))

		Expect(view.Resources.CPUMillis).To(Equal(int64(2*2100)), "2000m pod-level plus 100m overhead, twice")
		Expect(view.Resources.MemoryBytes).To(Equal(int64(2 * (4*1024*1024*1024 + 128*1024*1024))))
		Expect(view.Resources.GPUs).To(Equal(int64(2)), "a pod-level request cannot name an extended resource")
	})

	// A MIG slice is a fraction of a GPU, so it is counted per profile and never
	// added to the whole-GPU total.
	Context("MIG slices", func() {
		It("counts slice requests per profile, apart from whole GPUs", func() {
			view := describeObject([]byte(`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: slice-svc
  namespace: ml-team
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: server
          resources:
            limits:
              nvidia.com/mig-1g.10gb: "2"
              nvidia.com/mig-3g.20gb: "1"
              cpu: "500m"
`))

			Expect(view.Resources.GPUs).To(BeZero())
			Expect(view.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 4, "3g.20gb": 2}))

			deployment := componentNamed(view.Components, "deployment")
			Expect(deployment).NotTo(BeNil())
			Expect(deployment.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 4, "3g.20gb": 2}))
		})

		It("keeps whole GPUs and slices apart when a workload asks for both", func() {
			request := podRequest(corev1.PodSpec{Containers: []corev1.Container{
				gpuContainer("1"),
				migContainer(migRequests("1g.10gb", "3")),
			}})

			Expect(request.GPUs).To(Equal(int64(1)))
			Expect(request.MIG).To(Equal(map[string]int64{"1g.10gb": 3}))
		})

		It("reads a limit when no request is set, and a request before a limit", func() {
			limitOnly := podRequest(corev1.PodSpec{Containers: []corev1.Container{
				migContainer(migLimits("1g.10gb", "2")),
			}})
			Expect(limitOnly.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))

			both := podRequest(corev1.PodSpec{Containers: []corev1.Container{{
				Name: "main",
				Resources: corev1.ResourceRequirements{
					Requests: corev1.ResourceList{migResourceName("1g.10gb"): resourceQuantity("1")},
					Limits:   corev1.ResourceList{migResourceName("1g.10gb"): resourceQuantity("5")},
				},
			}}})
			Expect(both.MIG).To(Equal(map[string]int64{"1g.10gb": 1}), "the request is not added to its own limit")
		})

		It("sums the same profile across containers", func() {
			request := podRequest(corev1.PodSpec{Containers: []corev1.Container{
				migContainer(migRequests("1g.10gb", "1")),
				migContainer(migRequests("1g.10gb", "2")),
				migContainer(migRequests("3g.20gb", "1")),
			}})

			Expect(request.MIG).To(Equal(map[string]int64{"1g.10gb": 3, "3g.20gb": 1}))
		})

		It("leaves a declared zero out of the view", func() {
			request := podRequest(corev1.PodSpec{Containers: []corev1.Container{
				migContainer(migRequests("1g.10gb", "0")),
			}})

			Expect(request.MIG).To(BeEmpty())
			Expect(request.IsEmpty()).To(BeTrue())
		})

		It("ignores an extended resource that only resembles a slice", func() {
			request := podRequest(corev1.PodSpec{Containers: []corev1.Container{{
				Name: "main",
				Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{
					"example.com/mig-1g.10gb": resourceQuantity("1"),
					"nvidia.com/mig-":         resourceQuantity("1"),
				}},
			}}})

			Expect(request.MIG).To(BeEmpty())
		})

		It("takes the per-profile peak across init containers and sidecars", func() {
			sidecar := migContainer(migRequests("1g.10gb", "1"))
			sidecar.RestartPolicy = ptr.To(corev1.ContainerRestartPolicyAlways)

			request := podRequest(corev1.PodSpec{
				InitContainers: []corev1.Container{
					sidecar,
					migContainer(migRequests("3g.20gb", "1")),
				},
				Containers: []corev1.Container{migContainer(migRequests("1g.10gb", "1"))},
			})

			// The setup container runs beside the sidecar: one 1g.10gb and one
			// 3g.20gb at once. The app container needs one 1g.10gb, plus the
			// sidecar's, which keeps running.
			Expect(request.MIG).To(Equal(map[string]int64{"1g.10gb": 2, "3g.20gb": 1}))
		})

		It("scales by replicas without sharing the map it scaled", func() {
			request := Resources{MIG: map[string]int64{"1g.10gb": 2}}

			Expect(request.scaled(3).MIG).To(Equal(map[string]int64{"1g.10gb": 6}))
			Expect(request.scaled(0).MIG).To(BeEmpty(), "no replicas request no slices")

			// One replica returns the same counts, and still a map of its own.
			one := request.scaled(1)
			one.MIG["1g.10gb"] = 99
			Expect(request.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))
		})

		It("adds without sharing the map it added", func() {
			slices := Resources{MIG: map[string]int64{"1g.10gb": 1}}

			var total Resources
			total.add(slices)
			total.MIG["1g.10gb"] = 99
			Expect(slices.MIG).To(Equal(map[string]int64{"1g.10gb": 1}), "the first add copies into an empty total")

			total = Resources{}
			total.add(slices)
			total.add(slices)
			Expect(total.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))
			Expect(slices.MIG).To(Equal(map[string]int64{"1g.10gb": 1}), "the operand is left as it was")
		})

		It("subtracts a child's slices from its parent without touching either", func() {
			parent := Resources{GPUs: 2, MIG: map[string]int64{"1g.10gb": 5, "3g.20gb": 1}}
			child := Resources{GPUs: 1, MIG: map[string]int64{"1g.10gb": 3, "3g.20gb": 1}}

			own := parent.Minus(child)

			Expect(own.GPUs).To(Equal(int64(1)))
			Expect(own.MIG).To(Equal(map[string]int64{"1g.10gb": 2}), "a profile that nets to zero drops out")
			Expect(parent.MIG).To(Equal(map[string]int64{"1g.10gb": 5, "3g.20gb": 1}))
			Expect(child.MIG).To(Equal(map[string]int64{"1g.10gb": 3, "3g.20gb": 1}))
			Expect(parent.Minus(parent).IsEmpty()).To(BeTrue())

			// Taking nothing away still returns a map of its own.
			same := parent.Minus(Resources{})
			same.MIG["1g.10gb"] = 99
			Expect(parent.MIG).To(Equal(map[string]int64{"1g.10gb": 5, "3g.20gb": 1}))
		})

		It("reports the slices a live pod holds", func() {
			pod := livePod("slice-0", "node-01", map[string]string{"app": "slice"}, "0")
			pod.Spec.Containers = []corev1.Container{migContainer(migRequests("1g.10gb", "2"))}

			var view ComponentView
			view.attach([]corev1.Pod{pod})

			Expect(view.Pods).To(HaveLen(1))
			Expect(view.Pods[0].Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))
		})

		// The totals of a nested workload reach the root through ResolveDescribe
		// itself: scaled by the pods of each instance, the init container peak
		// taken per pod, and every level rolled up into its parent.
		It("rolls the slices of nested components up to their parents", func() {
			view := describeObject([]byte(`
apiVersion: jobset.x-k8s.io/v1alpha2
kind: JobSet
metadata:
  name: mixed-train
  namespace: ml-team
spec:
  replicatedJobs:
    - name: driver
      replicas: 1
      template:
        spec:
          parallelism: 1
          template:
            spec:
              containers:
                - name: main
                  resources:
                    limits:
                      nvidia.com/gpu: "1"
                      nvidia.com/mig-3g.20gb: "1"
    - name: workers
      replicas: 1
      template:
        spec:
          parallelism: 4
          template:
            spec:
              initContainers:
                - name: setup
                  resources:
                    limits:
                      nvidia.com/mig-1g.10gb: "2"
              containers:
                - name: main
                  resources:
                    limits:
                      nvidia.com/mig-1g.10gb: "1"
`))

			driver := componentNamed(view.Components, "driver")
			Expect(driver).NotTo(BeNil())
			Expect(driver.Resources.GPUs).To(Equal(int64(1)))
			Expect(driver.Resources.MIG).To(Equal(map[string]int64{"3g.20gb": 1}))

			workers := componentNamed(view.Components, "workers")
			Expect(workers).NotTo(BeNil())
			Expect(workers.Resources.GPUs).To(BeZero())
			Expect(workers.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 8}),
				"4 pods, each needing the 2 slices of its init container, not the 1 of its app container")

			group := componentNamed(view.Components, "replicatedjob")
			Expect(group).NotTo(BeNil())
			Expect(group.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 8, "3g.20gb": 1}))

			Expect(view.Resources.GPUs).To(Equal(int64(1)))
			Expect(view.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 8, "3g.20gb": 1}))
		})

		It("rolls the slices of a leader and its workers up to their group", func() {
			view := describeObject([]byte(`
apiVersion: leaderworkerset.x-k8s.io/v1
kind: LeaderWorkerSet
metadata:
  name: sliced-llm
  namespace: ml-team
spec:
  replicas: 2
  leaderWorkerTemplate:
    size: 4
    leaderTemplate:
      spec:
        containers:
          - name: leader
            resources:
              limits:
                nvidia.com/mig-1g.10gb: "1"
    workerTemplate:
      spec:
        containers:
          - name: worker
            resources:
              limits:
                nvidia.com/mig-1g.10gb: "2"
                nvidia.com/mig-3g.20gb: "1"
`))

			Expect(componentNamed(view.Components, "leader").Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))
			Expect(componentNamed(view.Components, "worker").Resources.MIG).To(
				Equal(map[string]int64{"1g.10gb": 12, "3g.20gb": 6}), "6 workers: 3 for each of the 2 groups")
			Expect(componentNamed(view.Components, "group").Resources.MIG).To(
				Equal(map[string]int64{"1g.10gb": 14, "3g.20gb": 6}))
			Expect(view.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 14, "3g.20gb": 6}))
		})

		// No built-in definition nests a pod-bearing component under another, so
		// the tree is built by hand to reach the roll-up of a parent that runs pods.
		It("rolls the slices of a pod-bearing component's children up to it", func() {
			podSpec := func(resources corev1.ResourceRequirements) *resource.ExtractedInstance {
				return &resource.ExtractedInstance{PodSpec: &corev1.PodSpec{Containers: []corev1.Container{migContainer(resources)}}}
			}
			node := tree.ComponentNode{
				Name:             "parent",
				HasPodDefinition: true,
				Instances: []tree.InstanceNode{{
					Scale:             &resource.Scale{Replicas: ptr.To(int32(1))},
					ExtractedInstance: podSpec(migRequests("1g.10gb", "1")),
					Children: []tree.ComponentNode{{
						Name:             "child",
						HasPodDefinition: true,
						Instances: []tree.InstanceNode{{
							Scale:             &resource.Scale{Replicas: ptr.To(int32(3))},
							ExtractedInstance: podSpec(migRequests("3g.20gb", "2")),
						}},
					}},
				}},
			}
			defs := map[string]v1alpha1.ComponentDefinition{"parent": {Name: "parent"}, "child": {Name: "child"}}

			parent, err := buildComponent(context.Background(), node, defs, nil)

			Expect(err).NotTo(HaveOccurred())
			Expect(parent.Children).To(HaveLen(1))
			Expect(parent.Children[0].Resources.MIG).To(Equal(map[string]int64{"3g.20gb": 6}))
			Expect(parent.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 1, "3g.20gb": 6}))
		})

		It("is not empty when slices are all it requests", func() {
			Expect(Resources{MIG: map[string]int64{"1g.10gb": 1}}.IsEmpty()).To(BeFalse())
			Expect(Resources{}.IsEmpty()).To(BeTrue())
		})

		// The CR-level request restates the containers, so it is a fallback for a
		// spec whose containers declare nothing. Slices count as a declaration.
		It("does not fall back to the CR-level request when the containers declare only slices", func() {
			request := fragmentedRequest(resource.FragmentedPodSpec{
				Containers: []corev1.Container{migContainer(migRequests("1g.10gb", "2"))},
				Resources: &corev1.ResourceRequirements{
					Requests: corev1.ResourceList{gpuResourceName: resourceQuantity("99")},
				},
			})

			Expect(request.GPUs).To(BeZero())
			Expect(request.MIG).To(Equal(map[string]int64{"1g.10gb": 2}))
		})

		It("keeps a component whose only request is slices", func() {
			sliced := ComponentView{Name: "sliced", Resources: Resources{MIG: map[string]int64{"1g.10gb": 1}}}

			kept := appendComponent(nil, sliced, false)

			Expect(kept).To(HaveLen(1))
			Expect(appendComponent(nil, ComponentView{Name: "plumbing"}, false)).To(BeEmpty())
		})

		It("leaves a workload without slices with no MIG entry at all", func() {
			Expect(describeFixture("deployment.yaml").Resources.MIG).To(BeNil())
		})

		// The field is per resources object: a component that requests no slice
		// has no "mig" key, even next to a component that requests some.
		It("writes the mig key only on a resources object that counts a slice", func() {
			sliced, err := yaml.Marshal(Resources{CPUMillis: 500, MIG: map[string]int64{"1g.10gb": 2}})
			Expect(err).NotTo(HaveOccurred())
			cpuOnly, err := yaml.Marshal(Resources{CPUMillis: 500})
			Expect(err).NotTo(HaveOccurred())
			zeroed, err := yaml.Marshal(Resources{MIG: map[string]int64{}})
			Expect(err).NotTo(HaveOccurred())

			Expect(string(sliced)).To(ContainSubstring("mig:"))
			Expect(string(cpuOnly)).NotTo(ContainSubstring("mig"))
			Expect(string(zeroed)).NotTo(ContainSubstring("mig"))
		})
	})
})

// describeObject resolves an inline manifest through the built-in catalog.
func describeObject(manifest []byte, pods ...corev1.Pod) *DescribeView {
	GinkgoHelper()

	obj := &unstructured.Unstructured{}
	Expect(yaml.Unmarshal(manifest, obj)).To(Succeed())

	def, err := definitions.New(catalog.List(), nil).Resolve(obj.GroupVersionKind())
	Expect(err).NotTo(HaveOccurred())

	view, err := ResolveDescribe(context.Background(), obj, def, pods)
	Expect(err).NotTo(HaveOccurred())
	return view
}

// dynamoPod carries the label the Dynamo instance selector reads.
func dynamoPod(name, service string) corev1.Pod {
	return livePod(name, "node-01", map[string]string{"nvidia.com/dynamo-component": service}, "0")
}

// milvusPod carries the label Milvus component selectors read.
func milvusPod(name, component string) corev1.Pod {
	return livePod(name, "node-01", map[string]string{"app.kubernetes.io/component": component}, "0")
}

// gpuContainer is a container whose only declared request is gpus.
func gpuContainer(gpus string) corev1.Container {
	return corev1.Container{
		Name: "main",
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{gpuResourceName: resourceQuantity(gpus)},
		},
	}
}

// migResourceName spells the resource the device plugin advertises for one
// MIG profile in the mixed strategy.
func migResourceName(profile string) corev1.ResourceName {
	return corev1.ResourceName("nvidia.com/mig-" + profile)
}

// migRequests declares count slices of one profile as a request.
func migRequests(profile, count string) corev1.ResourceRequirements {
	return corev1.ResourceRequirements{
		Requests: corev1.ResourceList{migResourceName(profile): resourceQuantity(count)},
	}
}

// migLimits declares count slices of one profile as a limit only.
func migLimits(profile, count string) corev1.ResourceRequirements {
	return corev1.ResourceRequirements{
		Limits: corev1.ResourceList{migResourceName(profile): resourceQuantity(count)},
	}
}

// migContainer is a container whose only declared resources are slices.
func migContainer(resources corev1.ResourceRequirements) corev1.Container {
	return corev1.Container{Name: "main", Resources: resources}
}

// resourceQuantity parses a quantity a fixture spells as a string.
func resourceQuantity(value string) apiresource.Quantity {
	GinkgoHelper()
	quantity, err := apiresource.ParseQuantity(value)
	Expect(err).NotTo(HaveOccurred())
	return quantity
}

// kartaNamed returns a copy of a catalog definition a test can adjust.
func kartaNamed(name string) *v1alpha1.Karta {
	GinkgoHelper()
	for _, karta := range catalog.List() {
		if karta.Name == name {
			return karta.DeepCopy()
		}
	}
	Fail("no catalog definition named " + name)
	return nil
}
