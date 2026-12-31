// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Run this file explicitly from test/e2e to use its Ginkgo and recorder dependencies
// while keeping the operator update checker standard-library only.
//go:build ignore

package main

import (
	"encoding/json"
	"flag"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/onsi/ginkgo/v2/types"
	. "github.com/onsi/gomega"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

const recordedData = "../../test/e2e/recorded_data"

// Keep required kinds independent of the specs: losing one of KServe's two
// Describe blocks must still fail even when the remaining kind passes.
var recordingDirectories = map[string]string{
	"LeaderWorkerSet":               "lws/leaderworkerset-x-k8s-io-leaderworkerset-v1",
	"JobSet":                        "jobset/jobset-x-k8s-io-jobset-v1alpha2",
	"RayCluster":                    "kuberay/ray-io-raycluster-v1",
	"RayJob":                        "kuberay/ray-io-rayjob-v1",
	"PyTorchJob":                    "kubeflow/kubeflow-org-pytorchjob-v1",
	"MPIJob":                        "kubeflow/kubeflow-org-mpijob-v2beta1",
	"KnativeService":                "knative/serving-knative-dev-service-v1",
	"KServe InferenceService":       "kserve/serving-kserve-io-inferenceservice-v1beta1",
	"LLMInferenceService":           "kserve/serving-kserve-io-llminferenceservice-v1alpha2",
	"Milvus":                        "milvus/milvus-io-milvus-v1beta1",
	"Grove PodCliqueSet":            "grove/grove-io-podcliqueset-v1alpha1",
	"DynamoGraphDeployment":         "dynamo/nvidia-com-dynamographdeployment-v1alpha1",
	"DynamoGraphDeployment v1beta1": "dynamo/nvidia-com-dynamographdeployment-v1beta1",
	"NIMService":                    "nim/apps-nvidia-com-nimservice-v1alpha1",
	"Sandbox":                       "agent-sandbox/agents-x-k8s-io-sandbox-v1beta1",
}

func readReport(path string) types.Report {
	var reports []types.Report
	data, err := os.ReadFile(path)
	Expect(err).NotTo(HaveOccurred())
	Expect(json.Unmarshal(data, &reports)).To(Succeed(), path)
	Expect(reports).To(HaveLen(1))
	return reports[0]
}

func selectedFlows(report types.Report, labels string) map[string]string {
	Expect(report.SuiteDescription).To(Equal("Karta E2E Flows"))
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
		Expect(targets).NotTo(HaveKey(target), "duplicate recording")
		targets[target] = spec.FullText() + " [" + strings.Join(spec.Labels(), ", ") + "]"
	}
	Expect(required).NotTo(ContainElement(true), "missing operator kind")
	return targets
}

func checkRecordings(root, labels string, versions map[string]string, discovery, live types.Report) {
	Expect(discovery.SuiteConfig.DryRun).To(BeTrue())
	Expect(live.SuiteConfig.DryRun).To(BeFalse())
	targets := selectedFlows(discovery, labels)
	Expect(selectedFlows(live, labels)).To(Equal(targets))
	Expect(slices.Collect(maps.Keys(versions))).To(ConsistOf(strings.Split(labels, ",")))
	for op, version := range versions {
		Expect(version).To(MatchRegexp(`^[A-Za-z0-9][A-Za-z0-9.+_-]*$`))
		dir := os.DirFS(filepath.Join(root, op, version))
		err := fs.WalkDir(dir, ".", func(name string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			Expect(entry.Type().IsRegular()).To(BeTrue(), name)
			target := op + "/" + name
			Expect(targets).To(HaveKey(target), "unexpected recording %s", target)
			data, err := fs.ReadFile(dir, name)
			Expect(err).NotTo(HaveOccurred())
			var rec recorder.Recording
			Expect(yaml.UnmarshalStrict(data, &rec)).To(Succeed(), name)
			Expect([]string{rec.Operator, rec.Version, rec.KartaName, rec.Flow + ".yaml"}).
				To(Equal([]string{op, version, filepath.Dir(name), filepath.Base(name)}), name)
			checkRecording(rec)
			delete(targets, target)
			return nil
		})
		Expect(err).NotTo(HaveOccurred())
	}
	Expect(targets).To(BeEmpty(), "missing recordings")
}

func checkRecording(rec recorder.Recording) {
	Expect(rec.SchemaVersion).To(Equal(1))
	Expect(rec.Result.Succeeded).To(BeTrue())
	Expect(rec.Result.Failures).To(BeEmpty())
	Expect(rec.KartaFile).To(Equal("docs/catalog/" + rec.KartaName + ".yaml"))
	Expect(rec.Events).To(ContainElement(HaveField("Kind", recorder.EventState)))
	for _, event := range rec.Events {
		if event.Kind == recorder.EventState {
			Expect(event.State).NotTo(BeEmpty())
			obj := unstructured.Unstructured{Object: event.Object}
			karta, err := catalog.Get(obj.GroupVersionKind())
			Expect(err).NotTo(HaveOccurred())
			Expect(karta.Name).To(Equal(rec.KartaName))
			continue
		}
		Expect(event.Kind).To(Equal(recorder.EventAction))
		Expect(event.Action).NotTo(BeNil())
		Expect(event.Action.Name).NotTo(BeEmpty())
		Expect(event.Action.Operation.Verb).NotTo(BeEmpty())
	}
}

func TestRecordingAudit(t *testing.T) {
	RegisterFailHandler(func(message string, _ ...int) { t.Fatal(message) })
	if flag.NArg() != 0 {
		Expect(flag.Args()).To(HaveLen(2))
		dir, labels := flag.Arg(0), flag.Arg(1)
		var candidate struct{ Versions map[string]string }
		data, err := os.ReadFile(filepath.Join(filepath.Dir(dir), "candidate.json"))
		Expect(err).NotTo(HaveOccurred())
		Expect(json.Unmarshal(data, &candidate)).To(Succeed())
		discovery := readReport(filepath.Join(dir, "expected.json"))
		live := readReport(filepath.Join(dir, "actual.json"))
		checkRecordings(recordedData, labels, candidate.Versions, discovery, live)
		return
	}

	// Exercise real Ginkgo selection and checked-in recordings without a cluster.
	const labels = "agent-sandbox,jobset"
	root := t.TempDir()
	native, junit := filepath.Join(root, "ginkgo.json"), filepath.Join(root, "ginkgo.xml")
	cmd := exec.CommandContext(t.Context(), "go", "test", "-count=1", "-run", "^TestFlows$", "./flows", "-args",
		"-ginkgo.dry-run", "-ginkgo.label-filter="+labels, "-ginkgo.json-report="+native, "-ginkgo.junit-report="+junit)
	cmd.Dir = "../../test/e2e"
	cmd.Env = append(os.Environ(), "KUBECONFIG="+os.DevNull)
	output, err := cmd.CombinedOutput()
	Expect(err).NotTo(HaveOccurred(), string(output))
	Expect(os.ReadFile(junit)).To(ContainSubstring(`name="[It] Sandbox running [agent-sandbox, sandbox]"`))
	discovery, live := readReport(native), readReport(native)
	live.SuiteConfig.DryRun = false
	versions := map[string]string{"agent-sandbox": "v1.0.5", "jobset": "v1.34.0"}
	audit := func(records string) error {
		return InterceptGomegaFailure(func() { checkRecordings(records, labels, versions, discovery, live) })
	}
	Expect(audit(recordedData)).To(Succeed())
	live.SuiteDescription = "Other suite"
	Expect(audit(recordedData)).To(HaveOccurred())
	live.SuiteDescription = discovery.SuiteDescription
	live.SuiteHasProgrammaticFocus = true
	Expect(audit(recordedData)).To(HaveOccurred())
	live.SuiteHasProgrammaticFocus = false
	i := slices.IndexFunc(live.SpecReports, func(s types.SpecReport) bool { return s.FullText() == "JobSet running" })
	Expect(i).To(BeNumerically(">=", 0), "expected JobSet running in Ginkgo report")
	live.SpecReports[i].ContainerHierarchyLabels = [][]string{{"JOBSET"}}
	Expect(audit(recordedData)).To(HaveOccurred(), "labels changed between runs")
	discovery.SpecReports[i].ContainerHierarchyLabels = [][]string{{"JOBSET"}}
	Expect(audit(recordedData)).To(Succeed())
	live.SpecReports[i].State = types.SpecStateSkipped
	Expect(audit(recordedData)).To(HaveOccurred())
	live.SpecReports[i].State = types.SpecStatePassed
	fixtures := t.TempDir()
	for op, version := range versions {
		subdir := filepath.Join(op, version)
		Expect(os.CopyFS(filepath.Join(fixtures, subdir), os.DirFS(filepath.Join(recordedData, subdir)))).To(Succeed())
	}
	file := filepath.Join(fixtures, "agent-sandbox/v1.0.5/agents-x-k8s-io-sandbox-v1beta1/running.yaml")
	Expect(os.WriteFile(file+".extra", nil, 0o644)).To(Succeed())
	Expect(audit(fixtures)).To(HaveOccurred())
	Expect(os.Remove(file + ".extra")).To(Succeed())
	Expect(os.WriteFile(file, []byte("unexpectedField: true\n"), 0o644)).To(Succeed())
	Expect(audit(fixtures)).To(MatchError(ContainSubstring("unknown field")))
	Expect(os.Remove(file)).To(Succeed())
	Expect(audit(fixtures)).To(HaveOccurred())
}
