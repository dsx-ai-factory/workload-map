// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package generator

import (
	"bytes"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/cli-runtime/pkg/printers"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/view"
)

// ShowAllPods is the --pod-limit default: a hidden pod is the one a reader most
// needs to see. Zero means the same, so no limit is the only reading of 0.
const ShowAllPods = -1

// fileModeNote marks output built from a manifest that never reached a cluster,
// so an empty status section reads as "not applicable" and not as "healthy".
const fileModeNote = "(file mode: no live status)"

// DescribeOptions controls how one workload is rendered.
type DescribeOptions struct {
	// Output selects the format. The zero value renders the default table, so
	// DescribeOptions{} is usable as-is.
	Output Output
	// PodLimit caps the pod rows per component. Zero and negative both show
	// every pod, so DescribeOptions{} and an explicit --pod-limit 0 agree.
	PodLimit int
	// ComponentLimit caps the components shown under each parent in the tree.
	// Zero and negative both show every component, as PodLimit does.
	ComponentLimit int
}

// treeLimits are the row caps the component tree applies at every level.
type treeLimits struct {
	pods       int
	components int
}

// RenderWorkload writes one workload to out. The machine formats emit the view
// itself, so what a human reads and what an agent parses cannot drift.
func RenderWorkload(out io.Writer, dv *view.DescribeView, opts DescribeOptions) error {
	format := opts.Output
	if format == "" {
		format = OutputTable
	}

	limits := treeLimits{pods: opts.PodLimit, components: opts.ComponentLimit}
	if limits.pods == 0 {
		limits.pods = ShowAllPods
	}

	return RenderOne(out, format, dv, func(w io.Writer) error {
		return workloadText(w, dv, limits)
	})
}

func workloadText(out io.Writer, dv *view.DescribeView, limits treeLimits) error {
	if err := writeHeader(out, dv); err != nil {
		return err
	}
	if err := writeTree(out, dv, limits); err != nil {
		return err
	}
	if err := writeStatus(out, dv); err != nil {
		return err
	}
	return writeResources(out, dv)
}

func writeHeader(out io.Writer, dv *view.DescribeView) error {
	fields := []string{
		fmt.Sprintf("%s/%s", dv.Kind, dv.Name),
		"namespace: " + orNone(dv.Namespace),
		fmt.Sprintf("definition: %s (%s)", dv.Definition, dv.Origin),
	}
	if !dv.FileMode {
		fields = append(fields, "age: "+age(time.Now(), dv.CreatedAt))
	}

	if _, err := fmt.Fprintln(out, strings.Join(fields, "   ")); err != nil {
		return fmt.Errorf("write header: %w", err)
	}
	if dv.FileMode {
		if _, err := fmt.Fprintln(out, fileModeNote); err != nil {
			return fmt.Errorf("write header: %w", err)
		}
	}
	return nil
}

// writeTree renders the component hierarchy, one row per component and one per
// pod, through a tab writer so every column lines up across both row kinds.
func writeTree(out io.Writer, dv *view.DescribeView, limits treeLimits) error {
	if len(dv.Components) == 0 {
		return nil
	}
	if _, err := fmt.Fprintln(out); err != nil {
		return fmt.Errorf("write tree: %w", err)
	}

	// Every row keeps all its cells so the columns stay aligned down the tree.
	var tree bytes.Buffer
	writer := printers.GetNewTabWriter(&tree)
	writeComponents(writer, dv.Components, "", limits, dv.FileMode)
	if err := writer.Flush(); err != nil {
		return fmt.Errorf("write tree: %w", err)
	}
	for line := range strings.Lines(tree.String()) {
		if _, err := fmt.Fprintln(out, strings.TrimRight(line, " \n")); err != nil {
			return fmt.Errorf("write tree: %w", err)
		}
	}
	return nil
}

func writeComponents(out io.Writer, components []view.ComponentView, prefix string, limits treeLimits, fileMode bool) {
	shown, hidden, hiddenUnhealthy, hiddenMissing := limitComponents(components, limits.components, fileMode)

	for i, component := range shown {
		last := i == len(shown)-1 && hidden == 0
		fmt.Fprintln(out, strings.Join([]string{
			prefix + branch(last) + component.Name,
			scale(component.Replicas, fileMode),
			resourceCell(component.Resources),
			strings.Join(component.Nodes, ","),
		}, "\t"))

		childPrefix := prefix + indent(last)
		writePods(out, component.Pods, childPrefix, limits.pods, len(component.Children) > 0)
		writeComponents(out, component.Children, childPrefix, limits, fileMode)
	}

	if hidden > 0 {
		noun := "components"
		if hidden == 1 {
			noun = "component"
		}
		note := fmt.Sprintf("and %d more %s", hidden, noun)
		var counts []string
		if hiddenUnhealthy > 0 {
			counts = append(counts, fmt.Sprintf("%d unhealthy", hiddenUnhealthy))
		}
		if hiddenMissing > 0 {
			counts = append(counts, fmt.Sprintf("%d with missing pods", hiddenMissing))
		}
		if len(counts) > 0 {
			note += " (" + strings.Join(counts, ", ") + ")"
		}
		// The prose sits in the status cell so it cannot widen the name column.
		fmt.Fprintln(out, strings.Join([]string{prefix + branch(true) + "...", note, "", ""}, "\t"))
	}
}

// limitComponents applies --component-limit. Components claim the shown rows
// in health order, as pods do under --pod-limit, but the shown ones keep the
// definition's order so the tree still reads in the order the workload declares.
func limitComponents(
	components []view.ComponentView, limit int, fileMode bool,
) (shown []view.ComponentView, hidden, hiddenUnhealthy, hiddenMissing int) {
	if limit <= 0 || len(components) <= limit {
		return components, 0, 0, 0
	}

	// A manifest in file mode has no live status, so all of its components rank
	// as healthy.
	health := make([]view.Health, len(components))
	for i, component := range components {
		health[i] = view.HealthOK
		if !fileMode {
			health[i] = component.Health()
		}
	}

	keep := make([]bool, len(components))
	kept := 0
	for _, want := range []view.Health{view.HealthUnhealthy, view.HealthMissingPods, view.HealthOK} {
		for i := range components {
			if kept < limit && health[i] == want {
				keep[i] = true
				kept++
			}
		}
	}

	for i, component := range components {
		switch {
		case keep[i]:
			shown = append(shown, component)
		case health[i] == view.HealthUnhealthy:
			hiddenUnhealthy++
		case health[i] == view.HealthMissingPods:
			hiddenMissing++
		}
	}
	return shown, len(components) - limit, hiddenUnhealthy, hiddenMissing
}

// writePods draws a component's pods. childComponents says whether component
// rows follow at this same depth, which decides who owns the closing glyph.
func writePods(out io.Writer, pods []view.PodView, prefix string, limit int, childComponents bool) {
	shown, hidden, shownUnhealthy, allUnhealthy := limitPods(pods, limit)

	for i, pod := range shown {
		last := i == len(shown)-1 && hidden == 0 && !childComponents
		fmt.Fprintln(out, strings.Join([]string{
			prefix + branch(last) + pod.Name,
			podStatus(pod),
			resourceCell(pod.Resources),
			orNone(deref(pod.Node)),
		}, "\t"))
	}

	if hidden > 0 {
		// Naming the unhealthy total keeps the note from implying every failing
		// pod survived the cut, which holds only while they fit.
		coverage := fmt.Sprintf("%d unhealthy shown", shownUnhealthy)
		if shownUnhealthy < allUnhealthy {
			coverage = fmt.Sprintf("%d of %d unhealthy shown", shownUnhealthy, allUnhealthy)
		}
		// The prose sits in the status cell so it cannot widen the name column.
		fmt.Fprintln(out, strings.Join([]string{
			prefix + branch(!childComponents) + "...",
			fmt.Sprintf("and %d more (%s)", hidden, coverage),
			"", "",
		}, "\t"))
	}
}

// limitPods applies --pod-limit. Unhealthy pods sort first, so the rows that
// survive truncation go to the failing pods before the healthy ones.
func limitPods(pods []view.PodView, limit int) (shown []view.PodView, hidden, shownUnhealthy, allUnhealthy int) {
	for _, pod := range pods {
		if pod.Unhealthy() {
			allUnhealthy++
		}
	}
	if limit < 0 || len(pods) <= limit {
		return pods, 0, allUnhealthy, allUnhealthy
	}

	ordered := slices.Clone(pods)
	slices.SortStableFunc(ordered, func(a, b view.PodView) int {
		switch {
		case a.Unhealthy() == b.Unhealthy():
			return 0
		case a.Unhealthy():
			return -1
		default:
			return 1
		}
	})

	shown = ordered[:limit]
	for _, pod := range shown {
		if pod.Unhealthy() {
			shownUnhealthy++
		}
	}
	return shown, len(ordered) - limit, shownUnhealthy, allUnhealthy
}

func writeStatus(out io.Writer, dv *view.DescribeView) error {
	if dv.FileMode {
		return nil
	}
	// Several status mappings can match at once, and hiding one would misreport
	// the workload, so every matched phase is named.
	if _, err := fmt.Fprintf(out, "\nPhase: %s\n", strings.Join(dv.Phases, ",")); err != nil {
		return fmt.Errorf("write status: %w", err)
	}
	return nil
}

// writeResources breaks the request down per component, with the workload total
// last, so a reader can see which component accounts for the bill.
func writeResources(out io.Writer, dv *view.DescribeView) error {
	if _, err := fmt.Fprintln(out, "\nResources:"); err != nil {
		return fmt.Errorf("write resources: %w", err)
	}

	writer := printers.GetNewTabWriter(out)
	fmt.Fprintln(writer, "COMPONENT\tREPLICAS\tGPU\tCPU\tMEMORY")

	var replicas int32
	for _, row := range resourceRows(dv.Components) {
		replicas += row.replicas
		writeResourceRow(writer, row.name, row.replicas, row.request)
	}
	writeResourceRow(writer, "TOTAL", replicas, dv.Resources)

	if err := writer.Flush(); err != nil {
		return fmt.Errorf("write resources: %w", err)
	}
	return nil
}

func writeResourceRow(out io.Writer, name string, replicas int32, request view.Resources) {
	fmt.Fprintf(out, "%s\t%d\t%d\t%s\t%s\n",
		name, replicas, request.GPUs, cpu(request.CPUMillis), memory(request.MemoryBytes))
}

type resourceRow struct {
	name     string
	replicas int32
	request  view.Resources
}

// resourceRows charges a component only what it requests beyond its children,
// whose totals already roll up into it, so the rows sum to TOTAL.
func resourceRows(components []view.ComponentView) []resourceRow {
	var rows []resourceRow
	for _, component := range components {
		if !component.IsGrouping() {
			rows = append(rows, resourceRow{component.Name, component.Replicas.Desired, component.OwnRequest()})
		}
		rows = append(rows, resourceRows(component.Children)...)
	}
	return rows
}

func branch(last bool) string {
	if last {
		return "`-- "
	}
	return "|-- "
}

func indent(last bool) string {
	if last {
		return "    "
	}
	return "|   "
}

// scale reports readiness against the desired count. File mode has no pods, so
// it reports the count alone; "0/9 ready" would read as nine that failed.
func scale(replicas view.Replicas, fileMode bool) string {
	if fileMode {
		return fmt.Sprintf("replicas: %d", replicas.Desired)
	}
	return fmt.Sprintf("%d/%d ready", replicas.Ready, replicas.Desired)
}

func podStatus(pod view.PodView) string {
	if pod.Reason == "" {
		return pod.Phase
	}
	return fmt.Sprintf("%s (%s)", pod.Phase, pod.Reason)
}

func resourceCell(request view.Resources) string {
	if request.GPUs == 0 {
		return ""
	}
	return fmt.Sprintf("gpu: %d", request.GPUs)
}

// cpu renders millicores the way a request is written, so 20000m reads as 20.
func cpu(millis int64) string {
	return resource.NewMilliQuantity(millis, resource.DecimalSI).String()
}

// memory prefers binary units and falls back to decimal, so a request written
// as 70M renders as 70M rather than as a raw byte count.
func memory(bytes int64) string {
	if binary := resource.NewQuantity(bytes, resource.BinarySI).String(); strings.HasSuffix(binary, "i") {
		return binary
	}
	return resource.NewQuantity(bytes, resource.DecimalSI).String()
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func orNone(value string) string {
	if value == "" {
		return "<none>"
	}
	return value
}
