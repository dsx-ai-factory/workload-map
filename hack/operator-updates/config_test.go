// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func testPlan(t *testing.T, group, base string) updatePlan {
	t.Helper()
	plan, err := makePlan(t.Context(), "../..", group, base)
	requireNoError(t, err)
	return plan
}

func TestOperatorGroups(t *testing.T) {
	checker, err := os.ReadFile("../e2e/check-updates.sh")
	requireNoError(t, err)
	inventory := regexp.MustCompile(`(?m)^ALL_OPERATORS=\(([^)]+)\)$`).FindSubmatch(checker)
	if inventory == nil {
		t.Fatal("missing checker inventory")
	}
	all, err := operatorGroups("all")
	requireNoError(t, err)
	manual := []string{"kueue", "argo-rollouts", "openkruise", "volcano"}
	registered := slices.Concat(all, manual)
	checkerGroups := strings.Fields(string(inventory[1]))
	slices.Sort(registered)
	slices.Sort(checkerGroups)
	if !slices.Equal(registered, checkerGroups) {
		t.Fatalf("automated %v and manual %v differ from the checker inventory %s", all, manual, inventory[1])
	}
	data, err := os.ReadFile("../e2e/global.env")
	requireNoError(t, err)
	t.Setenv("JOBSET_VERSION", "v99.99.99")
	t.Setenv("E2E_OPERATOR_UPDATES_BIN", "/unused-checker")
	components := 0
	for _, group := range all {
		plan := testPlan(t, group, "main")
		components += len(plan.Pins)
		workloads := map[string]string{"cert-manager": "kserve", "fake-gpu-operator": "grove", "kai-scheduler": "grove,dynamo"}[group]
		if workloads == "" {
			workloads = group
		}
		webhook := "auto"
		if group == "cert-manager" {
			webhook = "cert-manager"
		}
		if strings.Join(plan.Workloads, ",") != workloads || plan.WebhookMode != webhook || plan.Branch != "renovate-operators/"+group+"/update" {
			t.Fatalf("%s: unexpected plan %+v", group, plan)
		}
		one, err := operatorGroups(group)
		if err != nil || !slices.Equal(one, []string{group}) {
			t.Fatalf("operatorGroups(%s) = %v, %v", group, one, err)
		}
		config := configFor(t, plan, "main")
		for i, manager := range config["customManagers"].([]map[string]any) {
			op := plan.policy.operators[i]
			variable := versionVariable(op.name)
			re := regexp.MustCompile(manager["matchStrings"].([]string)[0])
			matches := re.FindAllStringSubmatch(string(data), -1)
			if len(matches) != 1 || !strings.Contains(matches[0][0], variable+"=\"") {
				t.Fatalf("%s: expected exactly one matching assignment, got %v", variable, matches)
			}
			if pinPrefixPattern.FindString(op.pinned)+matches[0][re.SubexpIndex("currentValue")] != plan.Pins[variable] {
				t.Fatalf("%s: captured version and prefix differ from the checked-in pin", variable)
			}
		}
	}
	if components != 16 {
		t.Fatalf("configured %d pins, want 16", components)
	}
}

func TestRecordingVersion(t *testing.T) {
	pins := map[string]string{"KNATIVE_VERSION": "knative-v1.0.0", "KOURIER_VERSION": "v2.1.0", "KUBEFLOW_VERSION": "v1.8.0", "MPI_OPERATOR_VERSION": "v0.9.0"}
	for group, want := range map[string]string{"knative": "knative-v1.0.0", "kubeflow": "v1.8.0+mpiv0.9.0"} {
		if got, err := recordingVersion(group, pins); got != want || err != nil {
			t.Fatalf("%s: got %q, %v; want %q", group, got, err, want)
		}
	}
	for _, v := range []string{"", "../outside"} {
		pins["MPI_OPERATOR_VERSION"] = v
		if _, err := recordingVersion("kubeflow", pins); err == nil {
			t.Fatalf("accepted MPI version %q", v)
		}
	}
}

func TestPlanForkBranches(t *testing.T) {
	first := testPlan(t, "jobset", "validation-one")
	second := testPlan(t, "jobset", "validation-two")
	if first.Branch == second.Branch || !regexp.MustCompile(`^renovate-operators/jobset/[a-f0-9]{8}/update$`).MatchString(first.Branch) {
		t.Fatalf("fork branches are not isolated: %s and %s", first.Branch, second.Branch)
	}
	if got := testPlan(t, "jobset", "renovate-operator-ci-validation").Branch; got != "renovate-operators/jobset/27d4c1e9/update" {
		t.Errorf("fork branch = %s, want existing validation branch", got)
	}
}

func TestPlanErrors(t *testing.T) {
	if _, err := operatorGroups("../jobset"); err == nil {
		t.Error("operatorGroups accepted an unknown group")
	}
	if _, err := makePlan(t.Context(), "", "../jobset", ""); err == nil {
		t.Error("makePlan accepted an unknown group")
	}
	if _, err := makePlan(t.Context(), t.TempDir(), "jobset", ""); err == nil {
		t.Error("makePlan accepted missing defaults")
	}
	root := t.TempDir()
	requireNoError(t, os.MkdirAll(filepath.Join(root, "hack/e2e"), 0o755))
	requireNoError(t, os.WriteFile(filepath.Join(root, "hack/e2e/global.env"), nil, 0o644))
	if _, err := makePlan(t.Context(), root, "jobset", ""); err == nil {
		t.Error("makePlan accepted a failed capture command")
	}
}

func TestParseDefaults(t *testing.T) {
	data := []byte("# comment\nJOBSET_VERSION=\"${JOBSET_VERSION:-v0.10.1}\"\nGO_VERSION=\"${GO_VERSION:-$(awk 'x')}\"\n")
	got, err := parseDefaults(data)
	want := map[string]string{"JOBSET_VERSION": "v0.10.1"}
	if err != nil || !maps.Equal(got, want) {
		t.Errorf("parseDefaults() = %v, %v; want %v", got, err, want)
	}
	for _, line := range []string{`PIN="${OTHER:-v1.2.3}"`, `JOBSET_VERSION="${JOBSET_VERSION:-v1.2.3}"`} {
		if _, err := parseDefaults(append(data, line...)); err == nil {
			t.Errorf("accepted extra assignment %s", line)
		}
	}
}

func TestCheckedPins(t *testing.T) {
	op := operator{name: "jobset", pinned: "v1.0.0", channel: "stable"}
	pins := map[string]string{"JOBSET_VERSION": op.pinned, "OTHER_VERSION": op.pinned}
	for name, policy := range map[string]options{
		"missing": {}, "report-only flags": {operators: []operator{op}, failOnUpdate: true},
		"duplicate": {operators: []operator{op, op}}, "unknown": {operators: []operator{{name: "other", channel: op.channel, pinned: op.pinned}}},
		"wrong version":       {operators: []operator{{name: op.name, channel: op.channel, pinned: "v2.0.0"}}},
		"unsupported channel": {operators: []operator{{name: op.name, channel: "nightly", pinned: op.pinned}}},
	} {
		if _, err := checkedPins("jobset", pins, policy); err == nil {
			t.Errorf("accepted %s", name)
		}
	}
}

func configFor(t *testing.T, plan updatePlan, base string) map[string]any {
	t.Helper()
	config, err := renovateConfig(plan, map[string]string{"GITHUB_REPOSITORY": "example/workload-map", "E2E_UPDATE_BASE_BRANCH": base})
	requireNoError(t, err)
	_, err = json.Marshal(config)
	requireNoError(t, err)
	return config
}

func testConfig(t *testing.T, group string) map[string]any {
	t.Helper()
	return configFor(t, testPlan(t, group, "validation"), "validation")
}

func TestConfigReleasePolicies(t *testing.T) {
	manager := testConfig(t, "jobset")["customManagers"].([]map[string]any)[0]
	pattern := regexp.MustCompile(manager["matchStrings"].([]string)[0])
	match := pattern.FindStringSubmatch(`JOBSET_VERSION="${JOBSET_VERSION:-v1.2.3+build.7}"`)
	if match == nil || match[pattern.SubexpIndex("currentValue")] != "1.2.3+build.7" {
		t.Fatalf("expected the complete JobSet pin, got %v", match)
	}
	cases := []struct{ group, tag, want string }{
		{"kuberay", "kuberay-operator-1.7.0", "1.7.0"},
		{"kuberay", "ray-2.40.0", ""},
		{"milvus", "milvus-operator-1.4.0", "1.4.0"},
		{"milvus", "v1.4.0", ""},
		{"agent-sandbox", "v1.0.6.post1", ""},
		{"jobset", "v1.2.4", "1.2.4"},
		{"jobset", "v1.2.4+build.7", "1.2.4+build.7"},
		{"jobset", "v0.12.0-rc.1", ""},
		{"grove", "v0.1.0-alpha.11", "0.1.0-alpha.11"},
		{"grove", "v0.1.0-alpha.11-rc1", ""},
		{"grove", "operator/v0.1.0", ""},
	}
	for _, tc := range cases {
		manager := testConfig(t, tc.group)["customManagers"].([]map[string]any)[0]
		pattern := regexp.MustCompile(manager["extractVersionTemplate"].(string))
		match := pattern.FindStringSubmatch(tc.tag)
		got := ""
		if match != nil {
			got = match[pattern.SubexpIndex("version")]
		}
		if got != tc.want {
			t.Errorf("%s tag %s: extracted %q, want %q", tc.group, tc.tag, got, tc.want)
		}
	}
	grove := testConfig(t, "grove")
	if grove["ignoreUnstable"] != false || grove["customManagers"].([]map[string]any)[0]["versioningTemplate"] != "maven" {
		t.Error("Grove config must use Maven ordering and allow alpha releases")
	}
	trainer := testConfig(t, "kubeflow")["packageRules"].([]map[string]any)
	if got := trainer[0]["allowedVersions"]; got != "<2.0.0" {
		t.Errorf("Trainer allowedVersions = %v, want <2.0.0", got)
	}
	kai := testConfig(t, "kai-scheduler")["packageRules"].([]map[string]any)
	if got := kai[0]["allowedVersions"]; got != `!/^(0\.20\.0|0\.20\.1)$/` {
		t.Errorf("KAI allowedVersions = %v, want retracted versions excluded", got)
	}
	if got := len(testConfig(t, "knative")["customManagers"].([]map[string]any)); got != 2 {
		t.Errorf("Knative manager count = %d, want 2", got)
	}
}

func TestConfigDraftPR(t *testing.T) {
	config := testConfig(t, "jobset")
	for name, want := range map[string]any{
		"requireConfig": "ignored", "platformCommit": "disabled", "prCreation": "immediate",
		"draftPR": true, "automerge": false, "ignoreTests": false, "dependencyDashboard": false,
	} {
		if config[name] != want {
			t.Errorf("config[%s] = %v, want %v", name, config[name], want)
		}
	}
	if !slices.Equal(config["enabledManagers"].([]string), []string{"custom.regex"}) {
		t.Error("only operator extraction must be enabled")
	}
	for _, name := range []string{"postUpgradeTasks", "allowedCommands", "customEnvVariables", "gitNoVerify"} {
		if _, exists := config[name]; exists {
			t.Errorf("obsolete publication setting %s", name)
		}
	}
	plan := testPlan(t, "jobset", "validation")
	if got := config["branchPrefix"].(string) + config["group"].(map[string]string)["branchTopic"]; got != plan.Branch {
		t.Errorf("configured branch = %s, want %s", got, plan.Branch)
	}
}

func TestConfigErrors(t *testing.T) {
	plan := testPlan(t, "jobset", "main")
	cases := map[string]map[string]string{
		"MissingRepository": {"E2E_UPDATE_BASE_BRANCH": "main"},
		"InvalidRepository": {"GITHUB_REPOSITORY": "example/repo/extra", "E2E_UPDATE_BASE_BRANCH": "main"},
		"MissingBase":       {"GITHUB_REPOSITORY": "example/repo"},
		"InvalidBase":       {"GITHUB_REPOSITORY": "example/repo", "E2E_UPDATE_BASE_BRANCH": "invalid branch"},
		"ReservedBase":      {"GITHUB_REPOSITORY": "example/repo", "E2E_UPDATE_BASE_BRANCH": "$default"},
		"UpstreamOtherBase": {"GITHUB_REPOSITORY": "dsx-ai-factory/workload-map", "E2E_UPDATE_BASE_BRANCH": "other"},
	}
	for name, env := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := renovateConfig(plan, env); err == nil {
				t.Errorf("renovateConfig accepted invalid environment: %v", env)
			}
		})
	}
	plan.policy.excludedTags = []string{"wrong-prefix-1.2.3"}
	if _, err := renovateConfig(plan, map[string]string{"GITHUB_REPOSITORY": "example/repo", "E2E_UPDATE_BASE_BRANCH": "main"}); err == nil {
		t.Error("renovateConfig accepted an excluded tag with a different prefix")
	}
}
