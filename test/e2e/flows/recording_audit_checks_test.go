// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package flows

import (
	"encoding/json"
	"encoding/xml"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
	"github.com/onsi/ginkgo/v2/reporters"
	"github.com/onsi/ginkgo/v2/types"
	. "github.com/onsi/gomega"
	"sigs.k8s.io/yaml"
)

// Negative cases stop at the first assertion. Keep this handler private to the case
// so unrelated Go and Ginkgo tests retain their own failure handling.
func auditError(report types.Report, labels, dir, root string) (err error) {
	g := NewGomega(func(message string, _ ...int) {
		err = errors.New(message)
		panic(err)
	})
	defer func() {
		if p := recover(); p != nil && p != err {
			panic(p)
		}
	}()
	auditReport(g, report, labels, dir, root)
	return nil
}

func discoverRecordingFlows(t *testing.T, labels string, args ...string) (types.Report, string, error) {
	t.Helper()
	g := NewWithT(t)
	dir := t.TempDir()
	proof := filepath.Join(dir, "proof")
	g.Expect(os.Mkdir(proof, 0o755)).To(Succeed())
	binary, err := os.Executable()
	g.Expect(err).NotTo(HaveOccurred())
	jsonPath := filepath.Join(dir, "ginkgo.json")
	flags := []string{"-test.run=^TestFlows$", "-ginkgo.dry-run", "-ginkgo.label-filter=" + labels, "-ginkgo.json-report=" + jsonPath}
	cmd := exec.CommandContext(t.Context(), binary, append(flags, args...)...)
	cmd.Env = append(os.Environ(), "E2E_VERIFY_FLOWS="+labels, "E2E_FLOW_PROOF_DIR="+proof, "KUBECONFIG="+os.DevNull)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Logf("%s", output)
		return types.Report{}, proof, err
	}
	var reports []types.Report
	g.Expect(json.Unmarshal(mustReadAuditFile(t, jsonPath), &reports)).To(Succeed())
	g.Expect(reports).To(HaveLen(1))
	return reports[0], proof, nil
}

func mustReadAuditFile(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	NewWithT(t).Expect(err).NotTo(HaveOccurred())
	return data
}

func TestRecordingAuditDiscovery(t *testing.T) {
	g := NewWithT(t)
	// Every selected group must discover all of its recorded kinds, including both
	// KServe, Kubeflow and KubeRay kinds, without maintaining a second test inventory.
	labels := "jobset,kubeflow,kserve,kuberay,lws,grove,dynamo,nim,agent-sandbox,knative,milvus"
	_, proof, err := discoverRecordingFlows(t, labels)
	g.Expect(err).NotTo(HaveOccurred())
	var manifest map[string]string
	g.Expect(json.Unmarshal(mustReadAuditFile(t, filepath.Join(proof, "expected.json")), &manifest)).To(Succeed())
	kinds := map[string]bool{}
	for _, target := range manifest {
		kinds[filepath.Dir(target)] = true
	}
	for _, op := range strings.Split(labels, ",") {
		paths, err := filepath.Glob(filepath.Join(recordedData, op, "*", "*"))
		g.Expect(err).NotTo(HaveOccurred())
		g.Expect(paths).NotTo(BeEmpty(), op)
		for _, path := range paths {
			g.Expect(kinds).To(HaveKey(filepath.Join(op, filepath.Base(path))))
		}
	}
	_, err = os.Stat(filepath.Join(proof, "recorded.json"))
	g.Expect(os.IsNotExist(err)).To(BeTrue())
	for _, flag := range []string{"-ginkgo.focus=running", "-ginkgo.skip=running", "-ginkgo.focus-file=sandbox_test.go", "-ginkgo.skip-file=sandbox_test.go", "-ginkgo.sem-ver-filter=1.5.0"} {
		_, rejected, err := discoverRecordingFlows(t, "agent-sandbox", flag)
		g.Expect(err).To(HaveOccurred(), flag)
		contents, err := os.ReadDir(rejected)
		g.Expect(err).NotTo(HaveOccurred())
		g.Expect(contents).To(BeEmpty(), flag)
	}
}

func TestRecordingAuditJobSetLabels(t *testing.T) {
	g := NewWithT(t)
	report, proof, err := discoverRecordingFlows(t, "jobset")
	g.Expect(err).NotTo(HaveOccurred())
	g.Expect(string(mustReadAuditFile(t, filepath.Join(proof, "expected.json")))).To(ContainSubstring("JobSet running [jobset]"))
	for i := range report.SpecReports {
		spec := &report.SpecReports[i]
		if spec.FullText() == "JobSet running" {
			spec.ContainerHierarchyLabels = [][]string{{"JOBSET"}}
		}
	}
	auditReport(g, report, "jobset", proof, recordedData)
	g.Expect(string(mustReadAuditFile(t, filepath.Join(proof, "expected.json")))).To(ContainSubstring("JobSet running [JOBSET]"))
}

func TestRecordingAuditSandbox(t *testing.T) {
	g := NewWithT(t)
	report, proof, err := discoverRecordingFlows(t, "agent-sandbox")
	g.Expect(err).NotTo(HaveOccurred())
	candidate := filepath.Join(filepath.Dir(proof), "candidate.json")
	g.Expect(os.WriteFile(candidate, []byte(`{"versions":{"agent-sandbox":"v1.0.5"}}`), 0o644)).To(Succeed())
	report.SuiteConfig.DryRun = false
	auditReport(g, report, "agent-sandbox", proof, recordedData)
	actual := mustReadAuditFile(t, filepath.Join(proof, "recorded.json"))
	g.Expect(actual).To(Equal(mustReadAuditFile(t, filepath.Join(proof, "expected.json"))))
	// Compare against the producer's fixed JUnit and checked-in recordings.
	var suite reporters.JUnitTestSuites
	g.Expect(xml.Unmarshal(mustReadAuditFile(t, "testdata/sandbox.xml"), &suite)).To(Succeed())
	var targets map[string]string
	g.Expect(json.Unmarshal(actual, &targets)).To(Succeed())
	cases := suite.TestSuites[0].TestCases
	g.Expect(targets).To(HaveLen(len(cases)))
	for _, tc := range cases {
		id := strings.TrimPrefix(tc.Name, "[It] ")
		flow, _, _ := strings.Cut(strings.TrimPrefix(id, "Sandbox "), " [")
		g.Expect(targets).To(HaveKeyWithValue(id, "agent-sandbox/agents-x-k8s-io-sandbox-v1beta1/"+flow+".yaml"))
	}

	selected := slices.IndexFunc(report.SpecReports, func(s types.SpecReport) bool {
		return s.LeafNodeType == types.NodeTypeIt && s.State == types.SpecStatePassed
	})
	for name, change := range map[string]func(*types.Report){
		"suite failure":      func(r *types.Report) { r.SuiteSucceeded = false },
		"programmatic focus": func(r *types.Report) { r.SuiteHasProgrammaticFocus = true },
		"wrong filter":       func(r *types.Report) { r.SuiteConfig.LabelFilter = "jobset" },
		"missing workload":   func(r *types.Report) { r.SpecReports = nil },
		"duplicate flow":     func(r *types.Report) { r.SpecReports = append(r.SpecReports, r.SpecReports[selected]) },
		"selected skipped":   func(r *types.Report) { r.SpecReports[selected].State = types.SpecStateSkipped },
		"selected failed":    func(r *types.Report) { r.SpecReports[selected].State = types.SpecStateFailed },
		"nonselected ran": func(r *types.Report) {
			r.SpecReports[slices.IndexFunc(r.SpecReports, func(s types.SpecReport) bool { return s.State == types.SpecStateSkipped })].State = types.SpecStatePassed
		},
		"extra flow":       func(r *types.Report) { r.SpecReports[selected].LeafNodeText = "extra" },
		"path traversal":   func(r *types.Report) { r.SpecReports[selected].LeafNodeText = "../outside" },
		"unknown workload": func(r *types.Report) { r.SpecReports[selected].ContainerHierarchyTexts = []string{"Unknown"} },
	} {
		t.Run(name, func(t *testing.T) {
			r := report
			r.SpecReports = slices.Clone(report.SpecReports)
			change(&r)
			NewWithT(t).Expect(auditError(r, "agent-sandbox", proof, recordedData)).To(HaveOccurred())
		})
	}
	for _, contents := range []string{`{}`, `{"versions":{"agent-sandbox":"../escape"}}`, "invalid"} {
		g.Expect(os.WriteFile(candidate, []byte(contents), 0o644)).To(Succeed())
		g.Expect(auditError(report, "agent-sandbox", proof, recordedData)).To(HaveOccurred(), contents)
	}
}

func TestRecordingAuditEvidence(t *testing.T) {
	g := NewWithT(t)
	report, proof, err := discoverRecordingFlows(t, "agent-sandbox")
	g.Expect(err).NotTo(HaveOccurred())
	report.SuiteConfig.DryRun = false
	g.Expect(os.WriteFile(filepath.Join(filepath.Dir(proof), "candidate.json"), []byte(`{"versions":{"agent-sandbox":"v1.0.5"}}`), 0o644)).To(Succeed())
	const op = "agent-sandbox"
	const slug = "agents-x-k8s-io-sandbox-v1beta1"
	changes := map[string]func(*recorder.Recording){
		"schema":                    func(r *recorder.Recording) { r.SchemaVersion++ },
		"fallback version":          func(r *recorder.Recording) { r.Version = "v1.34.0" },
		"operator":                  func(r *recorder.Recording) { r.Operator = "lws" },
		"flow":                      func(r *recorder.Recording) { r.Flow = "suspended" },
		"catalog name":              func(r *recorder.Recording) { r.KartaName = "wrong" },
		"catalog path":              func(r *recorder.Recording) { r.KartaFile = "../../elsewhere" },
		"failed result":             func(r *recorder.Recording) { r.Result.Succeeded = false },
		"failure alongside success": func(r *recorder.Recording) { r.Result.Failures = []string{"cleanup"} },
		"no events":                 func(r *recorder.Recording) { r.Events = nil },
		"empty state":               func(r *recorder.Recording) { r.Events[0].State = "" },
		"wrong source kind":         func(r *recorder.Recording) { r.Events[0].Object["kind"] = "Other" },
		"wrong source API":          func(r *recorder.Recording) { r.Events[0].Object["apiVersion"] = "v1" },
		"missing object":            func(r *recorder.Recording) { r.Events[0].Object = nil },
		"unknown event":             func(r *recorder.Recording) { r.Events[0].Kind = "UNKNOWN" },
		"invalid action":            func(r *recorder.Recording) { r.Events[0].Kind = recorder.EventAction },
		"actions only": func(r *recorder.Recording) {
			r.Events = []recorder.Event{{Kind: recorder.EventAction, Action: &recorder.RecordedAction{Name: "resume", Operation: recorder.Operation{Verb: "patch"}}}}
		},
	}
	cases := []string{"missing", "extra", "unexpected directory", "file symlink", "operator symlink", "version symlink", "unknown field", "malformed"}
	for _, name := range append(cases, slices.Sorted(maps.Keys(changes))...) {
		t.Run(name, func(t *testing.T) {
			g := NewWithT(t)
			root := t.TempDir()
			operator := filepath.Join(root, op)
			g.Expect(os.CopyFS(operator, os.DirFS(filepath.Join(recordedData, op)))).To(Succeed())
			version := filepath.Join(operator, "v1.0.5")
			path := filepath.Join(version, slug, "running.yaml")
			switch name {
			case "missing":
				g.Expect(os.Remove(path)).To(Succeed())
			case "extra":
				g.Expect(os.WriteFile(filepath.Join(version, slug, "extra.yaml"), nil, 0o644)).To(Succeed())
			case "unexpected directory":
				g.Expect(os.Mkdir(filepath.Join(version, "other"), 0o755)).To(Succeed())
			case "file symlink", "operator symlink", "version symlink":
				target := map[string]string{"file symlink": path, "operator symlink": operator, "version symlink": version}[name]
				moved := filepath.Join(t.TempDir(), "moved")
				g.Expect(os.Rename(target, moved)).To(Succeed())
				g.Expect(os.Symlink(moved, target)).To(Succeed())
			case "unknown field":
				data := append(mustReadAuditFile(t, path), []byte("unknownField: value\n")...)
				g.Expect(os.WriteFile(path, data, 0o644)).To(Succeed())
			case "malformed":
				g.Expect(os.WriteFile(path, []byte("events: ["), 0o644)).To(Succeed())
			default:
				var recording recorder.Recording
				g.Expect(yaml.UnmarshalStrict(mustReadAuditFile(t, path), &recording)).To(Succeed())
				changes[name](&recording)
				data, err := yaml.Marshal(recording)
				g.Expect(err).NotTo(HaveOccurred())
				g.Expect(os.WriteFile(path, data, 0o644)).To(Succeed())
			}
			g.Expect(auditError(report, op, proof, root)).To(HaveOccurred())
		})
	}
}
