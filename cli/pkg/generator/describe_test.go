// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package generator

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	"k8s.io/utils/ptr"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
)

// decodeYAML reads yaml through json, so one struct tag set serves both.
func decodeYAML(data []byte, into any) error { return yaml.Unmarshal(data, into) }

// detailView is the worked example from the describe design: a PyTorchJob with
// a ready master and a worker whose last replica cannot be scheduled.
func detailView() *workload.DescribeView {
	return &workload.DescribeView{
		View: workload.View{
			Name:       "llama-finetune",
			Namespace:  "ml-team",
			Kind:       "PyTorchJob",
			CreatedAt:  time.Now().Add(-2 * time.Hour),
			Definition: "kubeflow-org-pytorchjob-v1",
			Origin:     "catalog",
			Phases:     []string{"Running"},
		},
		Resources: workload.Resources{GPUs: 33, CPUMillis: 20000, MemoryBytes: 80 << 30},
		Components: []workload.ComponentView{
			{
				Name:      "master",
				Replicas:  workload.Replicas{Desired: 1, Current: 1, Ready: 1},
				Resources: workload.Resources{GPUs: 1, CPUMillis: 4000, MemoryBytes: 16 << 30},
				Nodes:     []string{"node-01"},
				Pods: []workload.PodView{
					{Name: "master-0", Phase: "Running", Ready: true, Node: ptr.To("node-01")},
				},
			},
			{
				Name:      "worker",
				Replicas:  workload.Replicas{Desired: 4, Current: 4, Ready: 3},
				Resources: workload.Resources{GPUs: 32, CPUMillis: 16000, MemoryBytes: 64 << 30},
				Nodes:     []string{"node-02", "node-03"},
				Pods: []workload.PodView{
					{Name: "worker-0", Phase: "Running", Ready: true, Node: ptr.To("node-02")},
					{Name: "worker-1", Phase: "Running", Ready: true, Node: ptr.To("node-02")},
					{Name: "worker-2", Phase: "Running", Ready: true, Node: ptr.To("node-03")},
					{Name: "worker-3", Phase: "Pending", Reason: "Unschedulable"},
				},
			},
		},
	}
}

// nestedView is a definition-driven shape the catalog does not produce but a
// custom Karta does: a pod-bearing component that also owns a child.
func nestedView() *workload.DescribeView {
	return &workload.DescribeView{
		View:      workload.View{Name: "svc", Namespace: "ml-team", Kind: "Deployment", Phases: []string{"Running"}},
		Resources: workload.Resources{GPUs: 13},
		Components: []workload.ComponentView{{
			Name:      "mid",
			Replicas:  workload.Replicas{Desired: 2, Current: 2, Ready: 2},
			Resources: workload.Resources{GPUs: 13},
			Pods: []workload.PodView{
				{Name: "mid-0", Phase: "Running", Ready: true, Node: ptr.To("node-02")},
				{Name: "mid-1", Phase: "Running", Ready: true, Node: ptr.To("node-02")},
			},
			Children: []workload.ComponentView{{
				Name:      "leaf",
				Replicas:  workload.Replicas{Desired: 3, Current: 3, Ready: 3},
				Resources: workload.Resources{GPUs: 3},
				Pods:      []workload.PodView{{Name: "leaf-0", Phase: "Running", Ready: true, Node: ptr.To("node-03")}},
			}},
		}},
	}
}

// sliceView is a workload on a node with a mixed MIG layout: a server holding
// slices of two profiles beside one whole GPU, and a client holding none.
func sliceView() *workload.DescribeView {
	server := workload.Resources{
		GPUs: 2, CPUMillis: 2000, MemoryBytes: 8 << 30,
		MIG: map[string]int64{"3g.20gb": 2, "1g.10gb": 4},
	}
	client := workload.Resources{CPUMillis: 1000, MemoryBytes: 2 << 30}
	total := workload.Resources{
		GPUs: 2, CPUMillis: 3000, MemoryBytes: 10 << 30,
		MIG: map[string]int64{"3g.20gb": 2, "1g.10gb": 4},
	}
	return &workload.DescribeView{
		View:      workload.View{Name: "slices", Namespace: "ml-team", Kind: "Deployment", Phases: []string{"Running"}},
		Resources: total,
		Components: []workload.ComponentView{
			{
				Name:      "server",
				Replicas:  workload.Replicas{Desired: 2, Current: 1, Ready: 1},
				Resources: server,
				Pods: []workload.PodView{{
					Name: "server-0", Phase: "Running", Ready: true, Node: ptr.To("node-01"),
					Resources: workload.Resources{MIG: map[string]int64{"3g.20gb": 1, "1g.10gb": 2}},
				}},
			},
			{
				Name:      "client",
				Replicas:  workload.Replicas{Desired: 1, Current: 1, Ready: 1},
				Resources: client,
			},
		},
	}
}

// wideView is a workload whose root fans out into n components with one ready
// pod each, the shape --component-limit exists for.
func wideView(n int) *workload.DescribeView {
	children := make([]workload.ComponentView, 0, n)
	for i := range n {
		name := fmt.Sprintf("job-%d", i)
		children = append(children, workload.ComponentView{
			Name:     name,
			Replicas: workload.Replicas{Desired: 1, Current: 1, Ready: 1},
			Pods: []workload.PodView{
				{Name: name + "-0", Phase: "Running", Ready: true, Node: ptr.To("node-01")},
			},
		})
	}
	return &workload.DescribeView{
		View: workload.View{Name: "train", Namespace: "ml-team", Kind: "JobSet", Phases: []string{"Running"}},
		Components: []workload.ComponentView{{
			Name:     "train",
			Replicas: workload.Replicas{Desired: int32(n), Current: int32(n), Ready: int32(n)},
			Children: children,
		}},
	}
}

func renderWorkload(view *workload.DescribeView, opts DescribeOptions) string {
	GinkgoHelper()
	var out bytes.Buffer
	Expect(RenderWorkload(&out, view, opts)).To(Succeed())
	return out.String()
}

// treeLines returns the rows between the header and the status section.
func treeLines(out string) []string {
	GinkgoHelper()
	_, rest, found := strings.Cut(out, "\n")
	Expect(found).To(BeTrue())
	tree, _, found := strings.Cut(strings.TrimLeft(rest, "\n"), "\nPhase:")
	Expect(found).To(BeTrue())
	return strings.Split(strings.TrimRight(tree, "\n"), "\n")
}

var _ = Describe("RenderWorkload", func() {
	Context("the human rendering", func() {
		It("names the workload, its definition and its origin in the header", func() {
			header := strings.SplitN(renderWorkload(detailView(), DescribeOptions{}), "\n", 2)[0]

			Expect(header).To(ContainSubstring("PyTorchJob/llama-finetune"))
			Expect(header).To(ContainSubstring("namespace: ml-team"))
			Expect(header).To(ContainSubstring("definition: kubeflow-org-pytorchjob-v1 (catalog)"))
			Expect(header).To(ContainSubstring("age: "))
		})

		It("renders every pod by default, the way kubectl-tree renders every descendant", func() {
			lines := treeLines(renderWorkload(detailView(), DescribeOptions{}))

			Expect(lines).To(HaveLen(7), "two components and five pods")
			Expect(lines[0]).To(HavePrefix("|-- master"))
			Expect(lines[1]).To(HavePrefix("|   `-- master-0"))
			Expect(lines[2]).To(HavePrefix("`-- worker"))
			Expect(lines[6]).To(HavePrefix("    `-- worker-3"))
		})

		It("reads ready counts against the desired scale, not against the pods that exist", func() {
			Expect(treeLines(renderWorkload(detailView(), DescribeOptions{}))[2]).
				To(ContainSubstring("3/4 ready"))
		})

		It("names why a pod is not running", func() {
			Expect(renderWorkload(detailView(), DescribeOptions{})).
				To(ContainSubstring("Pending (Unschedulable)"))
		})

		It("marks an unscheduled pod rather than leaving the node column blank", func() {
			Expect(treeLines(renderWorkload(detailView(), DescribeOptions{}))[6]).
				To(HaveSuffix("<none>"))
		})

		It("breaks resources down per component with the workload total last", func() {
			_, resources, found := strings.Cut(renderWorkload(detailView(), DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())

			rows := cells(resources)
			Expect(rows[0]).To(Equal([]string{"COMPONENT", "REPLICAS", "GPU", "CPU", "MEMORY"}))
			Expect(rows[1]).To(Equal([]string{"master", "1", "1", "4", "16Gi"}))
			Expect(rows[2]).To(Equal([]string{"worker", "4", "32", "16", "64Gi"}))
			Expect(rows[3]).To(Equal([]string{"TOTAL", "5", "33", "20", "80Gi"}))
		})

		// A request written as 70M is not a binary multiple, so binary units
		// alone would render it as a raw byte count.
		It("renders a decimal memory request in decimal units", func() {
			view := detailView()
			view.Resources = workload.Resources{MemoryBytes: 70_000_000}
			view.Components = []workload.ComponentView{{
				Name:      "loop",
				Replicas:  workload.Replicas{Desired: 1},
				Resources: workload.Resources{MemoryBytes: 70_000_000},
			}}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())
			Expect(cells(resources)[1]).To(Equal([]string{"loop", "1", "0", "0", "70M"}))
		})

		It("names every matched phase, since status mappings are not exclusive", func() {
			view := detailView()
			view.Phases = []string{"Running", "Degraded"}

			Expect(renderWorkload(view, DescribeOptions{})).To(ContainSubstring("Phase: Running,Degraded"))
		})

		Context("file mode", func() {
			It("says the status is absent rather than rendering an empty one", func() {
				view := detailView()
				view.FileMode = true

				out := renderWorkload(view, DescribeOptions{})
				Expect(out).To(ContainSubstring("(file mode: no live status)"))
				Expect(out).NotTo(ContainSubstring("Phase:"))
				Expect(out).NotTo(ContainSubstring("age:"), "a manifest has no age")
			})

			// "0/4 ready" would read as four pods that failed to start, where
			// the truth is that there are no pods to be ready yet.
			It("reports the desired scale rather than a readiness of zero", func() {
				view := detailView()
				view.FileMode = true

				out := renderWorkload(view, DescribeOptions{})
				Expect(out).To(ContainSubstring("replicas: 4"))
				Expect(out).NotTo(ContainSubstring("ready"))
			})
		})
	})

	Context("--pod-limit", func() {
		It("shows the unhealthy pod first, so truncation cannot hide it", func() {
			lines := treeLines(renderWorkload(detailView(), DescribeOptions{PodLimit: 2}))

			Expect(lines[3]).To(ContainSubstring("worker-3"), "the first worker row is the failing one")
			Expect(lines[5]).To(ContainSubstring("`-- ..."))
			Expect(lines[5]).To(ContainSubstring("and 2 more (1 unhealthy shown)"))
		})

		It("reports what it hid rather than truncating silently", func() {
			Expect(renderWorkload(detailView(), DescribeOptions{PodLimit: 1})).
				To(ContainSubstring("and 3 more (1 unhealthy shown)"))
		})

		// A completed pod is not ready either, so ranking it unhealthy would let
		// it take the row truncation reserves for the failing one.
		It("ranks a failing pod above one that ran to completion", func() {
			view := detailView()
			view.Components[1].Pods = []workload.PodView{
				{Name: "worker-0", Phase: "Succeeded", Reason: "PodCompleted"},
				{Name: "worker-1", Phase: "Succeeded", Reason: "PodCompleted"},
				{Name: "worker-2", Phase: "Pending", Reason: "Unschedulable"},
			}

			lines := treeLines(renderWorkload(view, DescribeOptions{PodLimit: 1}))

			Expect(lines[3]).To(ContainSubstring("worker-2"), "the failing pod keeps the only row")
			Expect(lines[4]).To(ContainSubstring("and 2 more (1 unhealthy shown)"))
		})

		// Sorting the failing pods first only saves them while they fit, so the
		// note names the total rather than implying it covered them all.
		It("says how many unhealthy pods the rows could not reach", func() {
			view := detailView()
			view.Components[1].Pods = []workload.PodView{
				{Name: "worker-0", Phase: "Pending", Reason: "Unschedulable"},
				{Name: "worker-1", Phase: "Pending", Reason: "Unschedulable"},
				{Name: "worker-2", Phase: "Pending", Reason: "Unschedulable"},
			}

			Expect(renderWorkload(view, DescribeOptions{PodLimit: 1})).
				To(ContainSubstring("and 2 more (1 of 3 unhealthy shown)"))
		})

		It("leaves a component alone when its pods fit", func() {
			Expect(renderWorkload(detailView(), DescribeOptions{PodLimit: 4})).
				NotTo(ContainSubstring("and 0 more"))
		})

		// The zero value is what an unset int carries, and no pod rows at all
		// would hide the point of the command.
		It("treats an unset limit as showing every pod", func() {
			Expect(treeLines(renderWorkload(detailView(), DescribeOptions{}))).
				To(Equal(treeLines(renderWorkload(detailView(), DescribeOptions{PodLimit: ShowAllPods}))))
		})

		// A tabwriter ends a column block at a line with fewer cells, so a note
		// without them realigns every row below it. The note must land above
		// another row for that to show.
		It("keeps one column block across the truncation note", func() {
			lines := treeLines(renderWorkload(nestedView(), DescribeOptions{PodLimit: 1}))

			column := strings.Index(lines[0], "2/2 ready")
			Expect(column).To(BeNumerically(">", 0))
			for _, line := range lines {
				if status := strings.Index(line, "Running"); status > 0 {
					Expect(status).To(Equal(column), "status column moved on: "+line)
				}
			}
		})
	})

	Context("--component-limit", func() {
		It("shows the first components and reports how many it hid", func() {
			tree := treeLines(renderWorkload(wideView(5), DescribeOptions{ComponentLimit: 3}))

			Expect(strings.Join(tree, "\n")).To(ContainSubstring("job-2"))
			Expect(strings.Join(tree, "\n")).NotTo(ContainSubstring("job-3"))
			Expect(tree[len(tree)-1]).To(SatisfyAll(
				ContainSubstring("`-- ..."), ContainSubstring("and 2 more components")))
		})

		It("names a single hidden component in the singular", func() {
			tree := treeLines(renderWorkload(wideView(4), DescribeOptions{ComponentLimit: 3}))

			Expect(tree[len(tree)-1]).To(HaveSuffix("and 1 more component"))
		})

		// The note owns the closing glyph, so the last shown component must not
		// read as the end of the list.
		It("leaves the closing glyph to the note", func() {
			lines := treeLines(renderWorkload(wideView(5), DescribeOptions{ComponentLimit: 1}))

			Expect(lines[1]).To(HavePrefix("    |-- job-0"))
			Expect(lines[len(lines)-1]).To(HavePrefix("    `-- ..."))
		})

		It("keeps an unhealthy component in view, in the order the workload declares", func() {
			view := wideView(5)
			view.Components[0].Children[4].Pods[0] = workload.PodView{
				Name: "job-4-0", Phase: "Pending", Reason: "Unschedulable",
			}

			out := strings.Join(treeLines(renderWorkload(view, DescribeOptions{ComponentLimit: 2})), "\n")

			Expect(out).To(ContainSubstring("job-0"))
			Expect(out).To(ContainSubstring("job-4"))
			Expect(out).NotTo(ContainSubstring("job-1"))
			Expect(strings.Index(out, "job-0")).To(BeNumerically("<", strings.Index(out, "job-4")))
		})

		It("names the unhealthy components it could not fit", func() {
			view := wideView(4)
			for i := range view.Components[0].Children {
				view.Components[0].Children[i].Pods[0].Ready = false
				view.Components[0].Children[i].Pods[0].Phase = "Pending"
			}

			Expect(renderWorkload(view, DescribeOptions{ComponentLimit: 1})).
				To(ContainSubstring("and 3 more components (3 unhealthy)"))
		})

		// The breakdown is what the workload costs, so hiding a row there would
		// leave TOTAL summing components the reader cannot see.
		It("leaves the resources breakdown whole", func() {
			out := renderWorkload(wideView(5), DescribeOptions{ComponentLimit: 1})
			_, resources, found := strings.Cut(out, "Resources:")

			Expect(found).To(BeTrue())
			Expect(resources).To(ContainSubstring("job-4"))
		})

		// A component whose pods were never created has no pod to flag, yet it is
		// the one a reader most needs to see.
		It("keeps a component whose pods are missing", func() {
			view := wideView(5)
			view.Components[0].Children[4].Pods = nil
			view.Components[0].Children[4].Replicas = workload.Replicas{Desired: 1}

			tree := strings.Join(treeLines(renderWorkload(view, DescribeOptions{ComponentLimit: 1})), "\n")

			Expect(tree).To(ContainSubstring("job-4"))
			Expect(tree).NotTo(ContainSubstring("job-0"))
		})

		// A completed pod is not ready, so ranking on readiness would hand a
		// finished component the row a failing one needs.
		It("does not rank a component that ran to completion as unhealthy", func() {
			view := wideView(5)
			view.Components[0].Children[4].Replicas.Ready = 0
			view.Components[0].Children[4].Pods[0] = workload.PodView{
				Name: "job-4-0", Phase: "Succeeded", Reason: "PodCompleted",
			}

			tree := strings.Join(treeLines(renderWorkload(view, DescribeOptions{ComponentLimit: 1})), "\n")

			Expect(tree).To(ContainSubstring("job-0"))
			Expect(tree).NotTo(ContainSubstring("job-4"))
		})

		// A finished component whose pods were cleaned up also has fewer pods than
		// it desires, so missing pods must not outrank a pod that is failing.
		It("keeps a failing component ahead of ones missing their pods", func() {
			view := wideView(5)
			for i := range 3 {
				view.Components[0].Children[i].Pods = nil
				view.Components[0].Children[i].Replicas = workload.Replicas{Desired: 1}
			}
			view.Components[0].Children[3].Pods[0] = workload.PodView{
				Name: "job-3-0", Phase: "Running", Reason: "CrashLoopBackOff",
			}

			tree := treeLines(renderWorkload(view, DescribeOptions{ComponentLimit: 1}))

			Expect(strings.Join(tree, "\n")).To(ContainSubstring("job-3"))
			Expect(tree[len(tree)-1]).To(ContainSubstring("and 4 more components (3 with missing pods)"))
		})

		It("names hidden unhealthy and missing-pod components apart", func() {
			view := wideView(5)
			view.Components[0].Children[1].Pods[0].Ready = false
			view.Components[0].Children[2].Pods[0].Ready = false
			view.Components[0].Children[4].Pods = nil
			view.Components[0].Children[4].Replicas = workload.Replicas{Desired: 1}

			Expect(renderWorkload(view, DescribeOptions{ComponentLimit: 1})).
				To(ContainSubstring("and 4 more components (1 unhealthy, 1 with missing pods)"))
		})

		// A manifest has no pods at all, which must not read as every component
		// missing its pods.
		It("reports no unhealthy component in file mode", func() {
			view := wideView(3)
			view.FileMode = true
			for i := range view.Components[0].Children {
				view.Components[0].Children[i].Pods = nil
				view.Components[0].Children[i].Replicas = workload.Replicas{Desired: 1}
			}

			out := renderWorkload(view, DescribeOptions{ComponentLimit: 1})

			Expect(out).To(ContainSubstring("and 2 more components"))
			Expect(out).NotTo(ContainSubstring("unhealthy"))
			Expect(out).NotTo(ContainSubstring("missing pods"))
		})

		It("treats an unset limit as showing every component", func() {
			out := renderWorkload(wideView(5), DescribeOptions{})

			Expect(out).To(ContainSubstring("job-4"))
			Expect(out).NotTo(ContainSubstring("more components"))
		})

		It("leaves the machine formats whole", func() {
			out := renderWorkload(wideView(5), DescribeOptions{Output: OutputJSON, ComponentLimit: 1})

			Expect(out).To(ContainSubstring("job-4"))
		})
	})

	// A component with no GPUs and no nodes has empty trailing cells, and a
	// line cut short there would end the column block for every row below it.
	Context("a component with empty trailing cells", func() {
		view := func() *workload.DescribeView {
			view := detailView()
			view.Components[1].Resources = workload.Resources{}
			view.Components[1].Nodes = nil
			return view
		}

		It("keeps one column block across the tree", func() {
			column := -1
			for _, line := range treeLines(renderWorkload(view(), DescribeOptions{})) {
				index := strings.Index(line, "node-0")
				if index < 0 {
					continue
				}
				if column < 0 {
					column = index
				}
				Expect(index).To(Equal(column), "node column moved on: "+line)
			}
			Expect(column).To(BeNumerically(">", 0))
		})

		It("leaves no trailing whitespace on any row", func() {
			for _, line := range treeLines(renderWorkload(view(), DescribeOptions{PodLimit: 1})) {
				Expect(line).To(Equal(strings.TrimRight(line, " \t")), "trailing whitespace: "+line)
			}
		})
	})

	Context("a component that owns both pods and children", func() {
		// The component's own request is real, and charging only the leaves
		// drops it from the breakdown while TOTAL still counts it.
		It("breaks the request down into rows that sum to the total", func() {
			_, resources, found := strings.Cut(renderWorkload(nestedView(), DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())

			Expect(resources).To(ContainSubstring("mid         2          10"))
			Expect(resources).To(ContainSubstring("leaf        3          3"))
			Expect(resources).To(ContainSubstring("TOTAL       5          13"))
		})

		// The children follow the pods at the same depth, so a pod never closes
		// the branch its siblings continue.
		It("leaves the closing glyph to the last row at that depth", func() {
			lines := treeLines(renderWorkload(nestedView(), DescribeOptions{}))

			Expect(lines[2]).To(ContainSubstring("|-- mid-1"))
			Expect(lines[3]).To(ContainSubstring("`-- leaf"))
		})

		// Declaring no resources does not make a component grouping, and its
		// replicas are its own however little it requests.
		It("keeps a component that requests nothing but runs replicas", func() {
			view := nestedView()
			view.Components[0].Resources = workload.Resources{GPUs: 3}
			view.Resources = workload.Resources{GPUs: 3}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())
			Expect(resources).To(ContainSubstring("mid         2          0"))
			Expect(resources).To(ContainSubstring("TOTAL       5          3"))
		})

		// Matching replica counts do not make a pod-bearing component grouping:
		// its pods are work no child row accounts for.
		It("keeps a pod-bearing component whose replicas match its children's", func() {
			view := nestedView()
			view.Components[0].Resources = workload.Resources{GPUs: 3}
			view.Components[0].Children[0].Replicas = workload.Replicas{Desired: 2, Current: 2, Ready: 2}
			view.Resources = workload.Resources{GPUs: 3}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())
			Expect(resources).To(ContainSubstring("mid         2          0"))
			Expect(resources).To(ContainSubstring("TOTAL       4          3"))
		})

		// A grouping component repeats the rows below it, so a row of its own
		// would double the workload in the reader's head.
		It("leaves a grouping component out of the breakdown", func() {
			view := nestedView()
			view.Components[0].Pods = nil
			view.Components[0].Replicas = workload.Replicas{Desired: 3, Current: 3, Ready: 3}
			view.Components[0].Resources = workload.Resources{GPUs: 3}
			view.Resources = workload.Resources{GPUs: 3}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())
			Expect(resources).NotTo(ContainSubstring("mid"))
			Expect(resources).To(ContainSubstring("TOTAL       3          3"))
		})
	})

	// A MIG slice is a fraction of a GPU: the GPU column keeps counting whole
	// devices, and the slices get a column of their own, per profile.
	Context("MIG slices", func() {
		It("adds a MIG column beside GPU, with the profiles in name order", func() {
			_, resources, found := strings.Cut(renderWorkload(sliceView(), DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())

			rows := cells(resources)
			Expect(rows[0]).To(Equal([]string{"COMPONENT", "REPLICAS", "GPU", "MIG", "CPU", "MEMORY"}))
			Expect(rows[1]).To(Equal([]string{"server", "2", "2", "1g.10gb=4,3g.20gb=2", "2", "8Gi"}))
			Expect(rows[2]).To(Equal([]string{"client", "1", "0", "<none>", "1", "2Gi"}))
			Expect(rows[3]).To(Equal([]string{"TOTAL", "3", "2", "1g.10gb=4,3g.20gb=2", "3", "10Gi"}))
		})

		It("leaves the resources table as it was for a workload without slices", func() {
			_, resources, found := strings.Cut(renderWorkload(detailView(), DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())

			Expect(cells(resources)[0]).To(Equal([]string{"COMPONENT", "REPLICAS", "GPU", "CPU", "MEMORY"}))
			Expect(resources).NotTo(ContainSubstring("MIG"))
		})

		It("names the slices in the tree rows of components and pods", func() {
			lines := treeLines(renderWorkload(sliceView(), DescribeOptions{}))

			Expect(lines[0]).To(ContainSubstring("gpu: 2, mig: 1g.10gb=4,3g.20gb=2"))
			Expect(lines[1]).To(ContainSubstring("mig: 1g.10gb=2,3g.20gb=1"))
			Expect(lines[1]).NotTo(ContainSubstring("gpu:"))
			Expect(lines[2]).NotTo(ContainSubstring("mig"), "a component with no slices has an empty cell")
		})

		It("breaks the slices down into rows that sum to the total", func() {
			view := sliceView()
			view.Components = []workload.ComponentView{{
				Name:      "mid",
				Replicas:  workload.Replicas{Desired: 2, Current: 2, Ready: 2},
				Resources: workload.Resources{MIG: map[string]int64{"1g.10gb": 5, "3g.20gb": 1}},
				Pods: []workload.PodView{
					{Name: "mid-0", Phase: "Running", Ready: true, Node: ptr.To("node-01")},
					{Name: "mid-1", Phase: "Running", Ready: true, Node: ptr.To("node-01")},
				},
				Children: []workload.ComponentView{{
					Name:      "leaf",
					Replicas:  workload.Replicas{Desired: 3, Current: 3, Ready: 3},
					Resources: workload.Resources{MIG: map[string]int64{"1g.10gb": 3, "3g.20gb": 1}},
				}},
			}}
			view.Resources = workload.Resources{MIG: map[string]int64{"1g.10gb": 5, "3g.20gb": 1}}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())

			rows := cells(resources)
			Expect(rows[1][3]).To(Equal("1g.10gb=2"), "the parent is charged only what its child does not hold")
			Expect(rows[2][3]).To(Equal("1g.10gb=3,3g.20gb=1"))
			Expect(rows[3][3]).To(Equal("1g.10gb=5,3g.20gb=1"))
			Expect(view.Components[0].Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 5, "3g.20gb": 1}),
				"rendering does not change the view")
		})

		It("does not mistake a component with slices of its own for a grouping one", func() {
			view := sliceView()
			view.Components = []workload.ComponentView{{
				Name:      "mid",
				Replicas:  workload.Replicas{Desired: 3, Current: 3, Ready: 3},
				Resources: workload.Resources{MIG: map[string]int64{"1g.10gb": 3}},
				Children: []workload.ComponentView{{
					Name:      "leaf",
					Replicas:  workload.Replicas{Desired: 3, Current: 3, Ready: 3},
					Resources: workload.Resources{MIG: map[string]int64{"1g.10gb": 1}},
				}},
			}}
			view.Resources = workload.Resources{MIG: map[string]int64{"1g.10gb": 3}}

			_, resources, found := strings.Cut(renderWorkload(view, DescribeOptions{}), "Resources:\n")
			Expect(found).To(BeTrue())
			Expect(resources).To(ContainSubstring("mid"), "its own two slices are not a child's")
		})

		It("emits slices as a number per profile in machine output, and omits them when absent", func() {
			var out bytes.Buffer
			Expect(RenderWorkload(&out, sliceView(), DescribeOptions{Output: OutputJSON})).To(Succeed())

			var decoded map[string]any
			Expect(json.Unmarshal(out.Bytes(), &decoded)).To(Succeed())
			Expect(decoded["resources"]).To(HaveKeyWithValue("gpus", BeNumerically("==", 2)))
			mig := decoded["resources"].(map[string]any)["mig"]
			Expect(mig).To(HaveKeyWithValue("1g.10gb", BeNumerically("==", 4)))
			Expect(mig).To(HaveKeyWithValue("3g.20gb", BeNumerically("==", 2)))

			out.Reset()
			Expect(RenderWorkload(&out, detailView(), DescribeOptions{Output: OutputJSON})).To(Succeed())
			Expect(out.String()).NotTo(ContainSubstring(`"mig"`))
		})

		It("agrees between json and yaml on a view with slices", func() {
			var asJSON, asYAML bytes.Buffer
			Expect(RenderWorkload(&asJSON, sliceView(), DescribeOptions{Output: OutputJSON})).To(Succeed())
			Expect(RenderWorkload(&asYAML, sliceView(), DescribeOptions{Output: OutputYAML})).To(Succeed())

			var fromJSON, fromYAML workload.DescribeView
			Expect(json.Unmarshal(asJSON.Bytes(), &fromJSON)).To(Succeed())
			Expect(decodeYAML(asYAML.Bytes(), &fromYAML)).To(Succeed())
			Expect(fromYAML).To(Equal(fromJSON))
			Expect(fromJSON.Resources.MIG).To(Equal(map[string]int64{"1g.10gb": 4, "3g.20gb": 2}))
		})
	})

	Context("machine output", func() {
		// An items/count envelope would say nothing about a single workload, and
		// would cost every consumer an items[0] hop.
		It("emits the view itself, not a list of one", func() {
			var out bytes.Buffer
			Expect(RenderWorkload(&out, detailView(), DescribeOptions{Output: OutputJSON})).To(Succeed())

			var decoded workload.DescribeView
			Expect(json.Unmarshal(out.Bytes(), &decoded)).To(Succeed())
			Expect(decoded.Name).To(Equal("llama-finetune"))
			Expect(decoded.Components).To(HaveLen(2))
		})

		// A consumer that has to re-parse "3/4" breaks silently when the human
		// rendering changes.
		It("carries counts and resources as numbers, never as display strings", func() {
			var out bytes.Buffer
			Expect(RenderWorkload(&out, detailView(), DescribeOptions{Output: OutputJSON})).To(Succeed())

			var decoded map[string]any
			Expect(json.Unmarshal(out.Bytes(), &decoded)).To(Succeed())
			Expect(decoded["resources"]).To(HaveKeyWithValue("gpus", BeNumerically("==", 33)))

			worker := decoded["components"].([]any)[1].(map[string]any)
			Expect(worker["replicas"]).To(HaveKeyWithValue("ready", BeNumerically("==", 3)))
			Expect(worker["replicas"]).To(HaveKeyWithValue("desired", BeNumerically("==", 4)))
		})

		It("reports an unscheduled pod as a null node", func() {
			var out bytes.Buffer
			Expect(RenderWorkload(&out, detailView(), DescribeOptions{Output: OutputJSON})).To(Succeed())

			Expect(out.String()).To(ContainSubstring(`"node": null`))
		})

		It("agrees with json on the same view", func() {
			view := detailView()

			var asJSON, asYAML bytes.Buffer
			Expect(RenderWorkload(&asJSON, view, DescribeOptions{Output: OutputJSON})).To(Succeed())
			Expect(RenderWorkload(&asYAML, view, DescribeOptions{Output: OutputYAML})).To(Succeed())

			var fromJSON, fromYAML workload.DescribeView
			Expect(json.Unmarshal(asJSON.Bytes(), &fromJSON)).To(Succeed())
			Expect(decodeYAML(asYAML.Bytes(), &fromYAML)).To(Succeed())
			Expect(fromYAML).To(Equal(fromJSON))
		})
	})
})
