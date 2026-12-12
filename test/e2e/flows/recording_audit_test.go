// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	. "github.com/onsi/ginkgo/v2"
	"github.com/onsi/ginkgo/v2/types"
	. "github.com/onsi/gomega"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

// Keep required kinds independent of the specs: losing one of KServe's two
// Describe blocks must still fail even when the remaining kind passes.
var recordingDirectories = map[string]string{
	"LeaderWorkerSet":         "lws/leaderworkerset-x-k8s-io-leaderworkerset-v1",
	"JobSet":                  "jobset/jobset-x-k8s-io-jobset-v1alpha2",
	"RayCluster":              "kuberay/ray-io-raycluster-v1",
	"RayJob":                  "kuberay/ray-io-rayjob-v1",
	"PyTorchJob":              "kubeflow/kubeflow-org-pytorchjob-v1",
	"MPIJob":                  "kubeflow/kubeflow-org-mpijob-v2beta1",
	"KnativeService":          "knative/serving-knative-dev-service-v1",
	"KServe InferenceService": "kserve/serving-kserve-io-inferenceservice-v1beta1",
	"LLMInferenceService":     "kserve/serving-kserve-io-llminferenceservice-v1alpha2",
	"Milvus":                  "milvus/milvus-io-milvus-v1beta1",
	"Grove PodCliqueSet":      "grove/grove-io-podcliqueset-v1alpha1",
	"DynamoGraphDeployment":   "dynamo/nvidia-com-dynamographdeployment-v1alpha1",
	"NIMService":              "nim/apps-nvidia-com-nimservice-v1alpha1",
	"Sandbox":                 "agent-sandbox/agents-x-k8s-io-sandbox-v1beta1",
}

func init() {
	if dir := os.Getenv("E2E_FLOW_PROOF_DIR"); dir != "" {
		ReportAfterSuite("verify operator recordings", func(report Report) {
			auditReport(report, os.Getenv("E2E_VERIFY_FLOWS"), dir, recordedData)
		})
	}
}

func auditReport(report Report, labels, dir, root string) {
	cfg := report.SuiteConfig
	Expect(report.SuiteSucceeded && !report.SuiteHasProgrammaticFocus).To(BeTrue(), "expected successful unfocused suite")
	Expect(cfg.LabelFilter).To(Equal(labels))
	Expect(cfg.SemVerFilter).To(BeEmpty())
	Expect(len(cfg.FocusStrings)+len(cfg.SkipStrings)+len(cfg.FocusFiles)+len(cfg.SkipFiles)).To(BeZero(), "unexpected Ginkgo filters")
	required := map[string]bool{}
	for _, op := range strings.Split(labels, ",") {
		before := len(required)
		for _, kind := range recordingDirectories {
			if strings.HasPrefix(kind, op+"/") {
				required[kind] = true
			}
		}
		Expect(len(required)).To(BeNumerically(">", before), "unknown or duplicate operator %s", op)
	}
	targets := map[string]string{}
	matches := types.MustParseLabelFilter(labels)
	for _, spec := range report.SpecReports.WithLeafNodeType(types.NodeTypeIt) {
		if !matches(spec.Labels()) {
			Expect(spec.State).To(Equal(types.SpecStateSkipped), spec.FullText())
			Expect(spec.Failure.Message).To(BeEmpty(), spec.FullText())
			continue
		}
		Expect(spec.State).To(Equal(types.SpecStatePassed), spec.FullText())
		Expect(spec.ContainerHierarchyTexts).To(HaveLen(1))
		kind := recordingDirectories[spec.ContainerHierarchyTexts[0]]
		Expect(required).To(HaveKey(kind), spec.FullText())
		required[kind] = false
		Expect(spec.LeafNodeText).To(MatchRegexp(`^[a-z0-9][a-z0-9-]*$`))
		target := kind + "/" + spec.LeafNodeText + ".yaml"
		Expect(targets).NotTo(ContainElement(target), "duplicate recording")
		targets[spec.FullText()+" ["+strings.Join(spec.Labels(), ", ")+"]"] = target
	}
	Expect(required).NotTo(ContainElement(true), "missing operator kind")
	receipt := "expected.json"
	if !cfg.DryRun {
		var candidate struct{ Versions map[string]string }
		data, err := os.ReadFile(filepath.Join(filepath.Dir(dir), "candidate.json"))
		Expect(err).NotTo(HaveOccurred())
		Expect(json.Unmarshal(data, &candidate)).To(Succeed())
		Expect(slices.Collect(maps.Keys(candidate.Versions))).To(ConsistOf(strings.Split(labels, ",")))
		var files []string
		for op, version := range candidate.Versions {
			Expect(version).To(MatchRegexp(`^[A-Za-z0-9][A-Za-z0-9.+_-]*$`))
			dir := os.DirFS(filepath.Join(root, op, version))
			err := fs.WalkDir(dir, ".", func(name string, entry fs.DirEntry, err error) error {
				if err != nil || entry.IsDir() {
					return err
				}
				Expect(entry.Type().IsRegular()).To(BeTrue(), name)
				target := op + "/" + name
				Expect(targets).To(ContainElement(target), "unexpected recording %s", target)
				data, err := fs.ReadFile(dir, name)
				Expect(err).NotTo(HaveOccurred())
				Expect(yaml.UnmarshalStrict(data, &recorder.Recording{})).To(Succeed(), name)
				files = append(files, target)
				return nil
			})
			Expect(err).NotTo(HaveOccurred())
		}
		Expect(files).To(ConsistOf(slices.Collect(maps.Values(targets))), "files differ from selected flows")
		receipt = "recorded.json"
	}
	data, err := json.MarshalIndent(targets, "", "  ")
	Expect(err).NotTo(HaveOccurred())
	Expect(os.WriteFile(filepath.Join(dir, receipt), data, 0o644)).To(Succeed())
}

func TestRecordingAudit(t *testing.T) {
	RegisterFailHandler(Fail)
	g := NewWithT(t)
	const labels = "agent-sandbox,jobset"
	root := t.TempDir()
	proof := filepath.Join(root, "proof")
	g.Expect(os.Mkdir(proof, 0o755)).To(Succeed())
	native := filepath.Join(root, "ginkgo.json")
	junit := filepath.Join(root, "ginkgo.xml")
	binary, err := os.Executable()
	g.Expect(err).NotTo(HaveOccurred())
	cmd := exec.CommandContext(t.Context(), binary, "-test.run=^TestFlows$", "-ginkgo.dry-run", "-ginkgo.label-filter="+labels, "-ginkgo.json-report="+native, "-ginkgo.junit-report="+junit)
	cmd.Env = append(os.Environ(), "KUBECONFIG="+os.DevNull, "E2E_VERIFY_FLOWS="+labels, "E2E_FLOW_PROOF_DIR="+proof)
	output, err := cmd.CombinedOutput()
	g.Expect(err).NotTo(HaveOccurred(), string(output))
	// A fixed case from the Sandbox pilot ties Ginkgo's independent JUnit output
	// to the real recordings. All five JobSet cases also have checked-in fixtures.
	const realCase = "Sandbox running [agent-sandbox, sandbox]"
	g.Expect(os.ReadFile(junit)).To(ContainSubstring(`name="[It] ` + realCase + `"`))
	expected, err := os.ReadFile(filepath.Join(proof, "expected.json"))
	g.Expect(err).NotTo(HaveOccurred())
	g.Expect(string(expected)).To(ContainSubstring(`"` + realCase + `": "agent-sandbox/agents-x-k8s-io-sandbox-v1beta1/running.yaml"`))
	var reports []types.Report
	data, err := os.ReadFile(native)
	g.Expect(err).NotTo(HaveOccurred())
	g.Expect(json.Unmarshal(data, &reports)).To(Succeed())
	report := reports[0]
	report.SuiteConfig.DryRun = false
	g.Expect(os.WriteFile(filepath.Join(root, "candidate.json"), []byte(`{"versions":{"agent-sandbox":"v1.0.5","jobset":"v1.34.0"}}`), 0o644)).To(Succeed())
	audit := func(records string) error {
		return InterceptGomegaFailure(func() { auditReport(report, labels, proof, records) })
	}
	g.Expect(audit(recordedData)).To(Succeed())
	g.Expect(os.ReadFile(filepath.Join(proof, "recorded.json"))).To(Equal(expected))
	report.SuiteHasProgrammaticFocus = true
	g.Expect(audit(recordedData)).To(HaveOccurred())
	report.SuiteHasProgrammaticFocus = false
	i := slices.IndexFunc(report.SpecReports, func(spec types.SpecReport) bool { return spec.FullText() == "JobSet running" })
	g.Expect(i).To(BeNumerically(">=", 0), "expected JobSet running in native Ginkgo report")
	spec := &report.SpecReports[i]
	spec.ContainerHierarchyLabels = [][]string{{"JOBSET"}}
	g.Expect(audit(recordedData)).To(Succeed())
	g.Expect(os.ReadFile(filepath.Join(proof, "recorded.json"))).To(ContainSubstring("JobSet running [JOBSET]"))
	spec.State = types.SpecStateSkipped
	g.Expect(audit(recordedData)).To(HaveOccurred())
	spec.State = types.SpecStatePassed
	fixtures := t.TempDir()
	g.Expect(os.CopyFS(fixtures, os.DirFS(recordedData))).To(Succeed())
	file := filepath.Join(fixtures, "agent-sandbox/v1.0.5/agents-x-k8s-io-sandbox-v1beta1/running.yaml")
	g.Expect(os.WriteFile(file+".extra", nil, 0o644)).To(Succeed())
	g.Expect(audit(fixtures)).To(HaveOccurred())
	g.Expect(os.Remove(file + ".extra")).To(Succeed())
	g.Expect(os.WriteFile(file, []byte("unexpectedField: true\n"), 0o644)).To(Succeed())
	g.Expect(audit(fixtures)).To(MatchError(ContainSubstring("unknown field")))
	g.Expect(os.Remove(file)).To(Succeed())
	g.Expect(audit(fixtures)).To(HaveOccurred())
}
