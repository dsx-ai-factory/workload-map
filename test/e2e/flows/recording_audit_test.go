// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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

type recordingFlow struct {
	recordingWorkload
	flow string
}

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

var versionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.+_-]*$`)
var flowPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

func init() {
	if dir := os.Getenv("E2E_FLOW_PROOF_DIR"); dir != "" {
		ReportAfterSuite("verify operator recordings", func(report Report) {
			Expect(auditReport(report, os.Getenv("E2E_VERIFY_FLOWS"), dir, recordedData)).To(Succeed())
		})
	}
}

func auditReport(report types.Report, labels, dir, root string) error {
	config := report.SuiteConfig
	if !report.SuiteSucceeded || report.SuiteHasProgrammaticFocus || config.LabelFilter != labels || config.SemVerFilter != "" ||
		len(config.FocusStrings)+len(config.SkipStrings)+len(config.FocusFiles)+len(config.SkipFiles) != 0 {
		return fmt.Errorf("expected successful, unfocused flow suite for %q", labels)
	}
	selected := map[string]bool{}
	remaining := map[string]bool{}
	for _, group := range strings.Split(labels, ",") {
		if selected[group] {
			return fmt.Errorf("duplicate workload group %q", group)
		}
		for name, w := range recordingWorkloads {
			if w.operator == group {
				selected[group], remaining[name] = true, true
			}
		}
		if !selected[group] {
			return fmt.Errorf("unknown workload group %q", group)
		}
	}

	flows := map[string]recordingFlow{}
	targets := map[string]string{}
	// Ginkgo has already validated the filter to construct this report.
	matches := types.MustParseLabelFilter(labels)
	for _, spec := range report.SpecReports.WithLeafNodeType(types.NodeTypeIt) {
		if !matches(spec.Labels()) {
			if spec.State != types.SpecStateSkipped || spec.Failure.Message != "" {
				return fmt.Errorf("unexpected execution outside selected workloads: %s", spec.FullText())
			}
			continue
		}
		if spec.State != types.SpecStatePassed || len(spec.ContainerHierarchyTexts) != 1 || !flowPattern.MatchString(spec.LeafNodeText) {
			return fmt.Errorf("expected a passed recording flow, got %s (%s)", spec.FullText(), spec.State)
		}
		description := spec.ContainerHierarchyTexts[0]
		w := recordingWorkloads[description]
		if !selected[w.operator] {
			return fmt.Errorf("unknown selected workload: %s", spec.FullText())
		}
		path := filepath.Join(w.operator, w.karta, spec.LeafNodeText+".yaml")
		if _, duplicate := flows[path]; duplicate {
			return fmt.Errorf("multiple flow cases write %s", path)
		}
		flows[path] = recordingFlow{w, spec.LeafNodeText}
		targets[spec.FullText()+" ["+strings.Join(spec.Labels(), ", ")+"]"] = path
		delete(remaining, description)
	}
	if len(remaining) != 0 {
		return fmt.Errorf("no flows for selected workloads %v", slices.Sorted(maps.Keys(remaining)))
	}
	receipt := "expected.json"
	if !config.DryRun {
		var candidate struct {
			Versions map[string]string `json:"versions"`
		}
		data, err := os.ReadFile(filepath.Join(filepath.Dir(dir), "candidate.json"))
		if err != nil {
			return err
		}
		if err := json.Unmarshal(data, &candidate); err != nil {
			return fmt.Errorf("read candidate versions: %w", err)
		}
		if err := verifyRecordings(root, flows, candidate.Versions); err != nil {
			return err
		}
		receipt = "recorded.json"
	}
	manifest, err := json.MarshalIndent(targets, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, receipt), manifest, 0o644)
}

func verifyRecordings(root string, flows map[string]recordingFlow, versions map[string]string) error {
	expected := make(map[string]recordingFlow)
	directories := make(map[string]bool)
	versionDirs := make(map[string]bool)
	for _, workload := range flows {
		version := versions[workload.operator]
		if !versionPattern.MatchString(version) {
			return fmt.Errorf("missing or unsafe %s version %q", workload.operator, version)
		}
		versionDir := filepath.Join(root, workload.operator, version)
		kindDir := filepath.Join(versionDir, workload.karta)
		path := filepath.Join(kindDir, workload.flow+".yaml")
		expected[path] = workload
		directories[kindDir] = true
		versionDirs[versionDir] = true
	}
	kinds := map[string]schema.GroupVersionKind{}
	for _, definition := range catalog.List() {
		kinds[definition.Name] = catalog.RootKey(definition)
	}
	for versionDir := range versionDirs {
		// WalkDir does not follow child symlinks. Check its ancestors too, so a
		// symlinked operator directory cannot import recordings from another run.
		for _, dir := range []string{root, filepath.Dir(versionDir), versionDir} {
			info, err := os.Lstat(dir)
			if err != nil {
				return fmt.Errorf("inspect recording directory: %w", err)
			}
			if !info.IsDir() {
				return fmt.Errorf("expected a real recording directory: %s", dir)
			}
		}
		err := filepath.WalkDir(versionDir, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.IsDir() && (path == versionDir || directories[path]) {
				return nil
			}
			workload, ok := expected[path]
			if !ok || !entry.Type().IsRegular() {
				return fmt.Errorf("unexpected recording file or directory: %s", path)
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			var recording recorder.Recording
			if err := yaml.UnmarshalStrict(data, &recording); err != nil {
				return fmt.Errorf("parse %s: %w", path, err)
			}
			if recording.SchemaVersion != 1 || recording.Operator != workload.operator ||
				recording.Version != versions[workload.operator] || recording.Flow != workload.flow ||
				recording.KartaName != workload.karta || recording.KartaFile != "docs/catalog/"+workload.karta+".yaml" {
				return fmt.Errorf("unexpected recording metadata in %s", path)
			}
			if !recording.Result.Succeeded || len(recording.Result.Failures) != 0 {
				return fmt.Errorf("recorded flow did not succeed: %s", path)
			}
			gvk := kinds[workload.karta]
			states := 0
			for _, event := range recording.Events {
				switch event.Kind {
				case recorder.EventState:
					if event.State == "" || gvk.Empty() || event.Object["kind"] != gvk.Kind || event.Object["apiVersion"] != gvk.GroupVersion().String() {
						return fmt.Errorf("invalid STATE event in %s", path)
					}
					states++
				case recorder.EventAction:
					if event.Action == nil || event.Action.Name == "" || event.Action.Operation.Verb == "" {
						return fmt.Errorf("invalid ACTION event in %s", path)
					}
				default:
					return fmt.Errorf("unknown event kind %q in %s", event.Kind, path)
				}
			}
			if states == 0 {
				return fmt.Errorf("no STATE events in %s", path)
			}
			delete(expected, path)
			return nil
		})
		if err != nil {
			return fmt.Errorf("verify recordings: %w", err)
		}
	}
	if len(expected) != 0 {
		return fmt.Errorf("missing recordings: %v", slices.Sorted(maps.Keys(expected)))
	}
	return nil
}
