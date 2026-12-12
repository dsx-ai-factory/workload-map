// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"encoding/json"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	"github.com/onsi/ginkgo/v2/types"
	. "github.com/onsi/gomega"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

type recordingWorkload struct{ operator, karta string }

// Keep the required kinds independent of the registered specs. A forgotten
// Describe must fail discovery even when the operator's other kinds still run.
var recordingWorkloads = map[string]recordingWorkload{
	"LeaderWorkerSet":         {"lws", "leaderworkerset-x-k8s-io-leaderworkerset-v1"},
	"JobSet":                  {"jobset", "jobset-x-k8s-io-jobset-v1alpha2"},
	"RayCluster":              {"kuberay", "ray-io-raycluster-v1"},
	"RayJob":                  {"kuberay", "ray-io-rayjob-v1"},
	"PyTorchJob":              {"kubeflow", "kubeflow-org-pytorchjob-v1"},
	"MPIJob":                  {"kubeflow", "kubeflow-org-mpijob-v2beta1"},
	"KnativeService":          {"knative", "serving-knative-dev-service-v1"},
	"KServe InferenceService": {"kserve", "serving-kserve-io-inferenceservice-v1beta1"},
	"LLMInferenceService":     {"kserve", "serving-kserve-io-llminferenceservice-v1alpha2"},
	"Milvus":                  {"milvus", "milvus-io-milvus-v1beta1"},
	"Grove PodCliqueSet":      {"grove", "grove-io-podcliqueset-v1alpha1"},
	"DynamoGraphDeployment":   {"dynamo", "nvidia-com-dynamographdeployment-v1alpha1"},
	"NIMService":              {"nim", "apps-nvidia-com-nimservice-v1alpha1"},
	"Sandbox":                 {"agent-sandbox", "agents-x-k8s-io-sandbox-v1beta1"},
}

const versionPattern = `^[A-Za-z0-9][A-Za-z0-9.+_-]*$`
const flowPattern = `^[a-z0-9][a-z0-9-]*$`

func init() {
	if dir := os.Getenv("E2E_FLOW_PROOF_DIR"); dir != "" {
		ReportAfterSuite("verify operator recordings", func(report Report) {
			auditReport(Default, report, os.Getenv("E2E_VERIFY_FLOWS"), dir, recordedData)
		})
	}
}

func auditReport(g Gomega, report types.Report, labels, dir, root string) {
	config := report.SuiteConfig
	g.Expect(report.SuiteSucceeded && !report.SuiteHasProgrammaticFocus).To(BeTrue(), "expected a successful, unfocused flow suite")
	g.Expect(config.LabelFilter).To(Equal(labels))
	g.Expect(config.SemVerFilter).To(BeEmpty())
	g.Expect(len(config.FocusStrings)+len(config.SkipStrings)+len(config.FocusFiles)+len(config.SkipFiles)).To(BeZero(), "unexpected Ginkgo filters")

	selected, remaining := map[string]bool{}, map[string]bool{}
	for _, group := range strings.Split(labels, ",") {
		g.Expect(selected).NotTo(HaveKey(group), "duplicate workload group")
		for name, w := range recordingWorkloads {
			if w.operator == group {
				selected[group], remaining[name] = true, true
			}
		}
		g.Expect(selected).To(HaveKey(group), "unknown workload group")
	}
	matches := types.MustParseLabelFilter(labels)
	targets, seen := map[string]string{}, map[string]bool{}
	for _, spec := range report.SpecReports.WithLeafNodeType(types.NodeTypeIt) {
		if !matches(spec.Labels()) {
			g.Expect(spec.State == types.SpecStateSkipped && spec.Failure.Message == "").To(BeTrue(), "unexpected execution outside selected workloads: %s", spec.FullText())
			continue
		}
		g.Expect(spec.State).To(Equal(types.SpecStatePassed), spec.FullText())
		g.Expect(spec.ContainerHierarchyTexts).To(HaveLen(1))
		g.Expect(spec.LeafNodeText).To(MatchRegexp(flowPattern))
		description := spec.ContainerHierarchyTexts[0]
		w := recordingWorkloads[description]
		g.Expect(selected).To(HaveKey(w.operator), "unknown selected workload: %s", description)
		target := path.Join(w.operator, w.karta, spec.LeafNodeText+".yaml")
		g.Expect(seen).NotTo(HaveKey(target), "multiple flow cases write this recording")
		seen[target] = true
		targets[spec.FullText()+" ["+strings.Join(spec.Labels(), ", ")+"]"] = target
		delete(remaining, description)
	}
	g.Expect(remaining).To(BeEmpty(), "selected workloads missing flows")
	receipt := "expected.json"
	if !config.DryRun {
		var candidate struct {
			Versions map[string]string `json:"versions"`
		}
		data, err := os.ReadFile(filepath.Join(filepath.Dir(dir), "candidate.json"))
		g.Expect(err).NotTo(HaveOccurred())
		g.Expect(json.Unmarshal(data, &candidate)).To(Succeed())
		verifyRecordings(g, root, targets, candidate.Versions)
		receipt = "recorded.json"
	}
	data, err := json.MarshalIndent(targets, "", "  ")
	g.Expect(err).NotTo(HaveOccurred())
	g.Expect(os.WriteFile(filepath.Join(dir, receipt), data, 0o644)).To(Succeed())
}

func verifyRecordings(g Gomega, root string, targets, versions map[string]string) {
	// Each selected version has an exact set of directories and YAML files.
	layout := map[string]map[string]string{}
	for _, target := range targets {
		op, name, _ := strings.Cut(target, "/")
		version := versions[op]
		g.Expect(version).To(MatchRegexp(versionPattern), "missing or unsafe version for %s", op)
		dir := filepath.Join(root, op, version)
		if layout[dir] == nil {
			layout[dir] = map[string]string{".": ""}
		}
		layout[dir][path.Dir(name)] = ""
		layout[dir][name] = target
	}
	kinds := map[string]schema.GroupVersionKind{}
	for _, definition := range catalog.List() {
		kinds[definition.Name] = catalog.RootKey(definition)
	}
	for dir, entries := range layout {
		// WalkDir does not follow nested symlinks. The root and its parents must also be real directories.
		for _, parent := range []string{root, filepath.Dir(dir), dir} {
			info, err := os.Lstat(parent)
			g.Expect(err).NotTo(HaveOccurred())
			g.Expect(info.IsDir()).To(BeTrue(), "expected a real recording directory: %s", parent)
		}
		err := fs.WalkDir(os.DirFS(dir), ".", func(name string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			g.Expect(entries).To(HaveKey(name), "unexpected recording in %s", dir)
			target := entries[name]
			delete(entries, name)
			if target == "" {
				g.Expect(entry.IsDir()).To(BeTrue(), "expected a recording directory: %s", name)
			} else {
				g.Expect(entry.Type().IsRegular()).To(BeTrue(), "expected a regular recording file: %s", name)
				checkRecording(g, filepath.Join(dir, name), target, versions, kinds)
			}
			return nil
		})
		g.Expect(err).NotTo(HaveOccurred())
		g.Expect(entries).To(BeEmpty(), "missing recordings in %s", dir)
	}
}

func checkRecording(g Gomega, path, target string, versions map[string]string, kinds map[string]schema.GroupVersionKind) {
	data, err := os.ReadFile(path)
	g.Expect(err).NotTo(HaveOccurred())
	var r recorder.Recording
	g.Expect(yaml.UnmarshalStrict(data, &r)).To(Succeed(), path)
	// Compare the literal components so unsafe metadata cannot normalize to the expected path.
	g.Expect(r.Operator+"/"+r.KartaName+"/"+r.Flow+".yaml").To(Equal(target), path)
	g.Expect(r.Version).To(Equal(versions[r.Operator]), path)
	g.Expect(r.KartaFile).To(Equal("docs/catalog/"+r.KartaName+".yaml"), path)
	g.Expect(r.SchemaVersion).To(Equal(1), path)
	g.Expect(r.Result.Succeeded).To(BeTrue(), path)
	g.Expect(r.Result.Failures).To(BeEmpty(), path)
	gvk := kinds[r.KartaName]
	g.Expect(gvk.Empty()).To(BeFalse(), "unknown catalog kind for %s", path)
	states := 0
	for _, event := range r.Events {
		switch event.Kind {
		case recorder.EventState:
			g.Expect(event.State).NotTo(BeEmpty(), path)
			g.Expect(event.Object).To(HaveKeyWithValue("kind", gvk.Kind), path)
			g.Expect(event.Object).To(HaveKeyWithValue("apiVersion", gvk.GroupVersion().String()), path)
			states++
		case recorder.EventAction:
			g.Expect(event.Action).NotTo(BeNil(), path)
			g.Expect(event.Action.Name).NotTo(BeEmpty(), path)
			g.Expect(event.Action.Operation.Verb).NotTo(BeEmpty(), path)
		default:
			g.Expect(event.Kind).To(BeElementOf(recorder.EventState, recorder.EventAction), path)
		}
	}
	g.Expect(states).NotTo(BeZero(), "no STATE events in %s", path)
}
