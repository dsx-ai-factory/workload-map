// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

type updatePlan struct {
	Group       string              `json:"group"`
	Pins        map[string]string   `json:"pins"`
	Workloads   []string            `json:"workloads"`
	WebhookMode string              `json:"webhookMode"`
	Branch      string              `json:"branch"`
	VersionPins map[string][]string `json:"versionPins"`
	policy      options
}

const pinsPath = "hack/e2e/global.env"

var groups = []string{
	"cert-manager", "fake-gpu-operator", "kai-scheduler", "lws", "jobset", "kuberay", "kubeflow",
	"knative", "kserve", "milvus", "grove", "dynamo", "nim", "agent-sandbox",
}

var infrastructureWorkloads = map[string][]string{
	"cert-manager": {"kserve"}, "fake-gpu-operator": {"grove"}, "kai-scheduler": {"grove", "dynamo"},
}

var companionPins = map[string]string{"kubeflow": "mpi-operator", "knative": "kourier"}

var defaultPattern = regexp.MustCompile(`(?m)^([A-Z_]+)="\$\{([A-Z_]+):-([^$"}\r\n]+)\}"$`)

var (
	branchPattern    = regexp.MustCompile(`[\s~^:?*\[\\]`)
	pinPrefixPattern = regexp.MustCompile(`^[^0-9]*`)
)

func versionVariable(name string) string {
	switch name {
	case "milvus", "nim":
		name += "-operator"
	case "fake-gpu-operator":
		name = "fake-gpu"
	}
	return strings.ToUpper(strings.ReplaceAll(name, "-", "_")) + "_VERSION"
}

func operatorGroups(group string) ([]string, error) {
	if group == "all" {
		return slices.Clone(groups), nil
	}
	if slices.Contains(groups, group) {
		return []string{group}, nil
	}
	return nil, fmt.Errorf("unknown operator group %q", group)
}

func makePlan(ctx context.Context, root, group, baseBranch string) (updatePlan, error) {
	if !slices.Contains(groups, group) {
		return updatePlan{}, fmt.Errorf("unknown operator group %q", group)
	}
	data, err := os.ReadFile(filepath.Join(root, pinsPath))
	if err != nil {
		return updatePlan{}, fmt.Errorf("read operator defaults: %w", err)
	}
	defaults, err := parseDefaults(data)
	if err != nil {
		return updatePlan{}, err
	}
	policy, err := capturePolicies(ctx, root, group, defaults)
	if err != nil {
		return updatePlan{}, err
	}
	pins, err := checkedPins(group, defaults, policy)
	if err != nil {
		return updatePlan{}, err
	}
	workloads := slices.Clone(infrastructureWorkloads[group])
	if len(workloads) == 0 {
		workloads = []string{group}
	}
	versionPins := map[string][]string{group: {versionVariable(group)}}
	for _, workload := range workloads {
		versionPins[workload] = []string{versionVariable(workload)}
	}
	switch group {
	case "kubeflow":
		versionPins[group] = append(versionPins[group], "MPI_OPERATOR_VERSION")
	case "knative":
		versionPins["kourier"] = []string{"KOURIER_VERSION"}
	}
	webhookMode := "auto"
	if group == "cert-manager" {
		webhookMode = "cert-manager"
	}
	suffix := ""
	if baseBranch != "" && baseBranch != "main" {
		digest := sha256.Sum256([]byte(baseBranch))
		suffix = fmt.Sprintf("%x/", digest[:4])
	}
	return updatePlan{
		Group: group, Pins: pins, Workloads: workloads, VersionPins: versionPins, policy: policy,
		WebhookMode: webhookMode, Branch: "renovate-operators/" + group + "/" + suffix + "update",
	}, nil
}

func parseDefaults(data []byte) (map[string]string, error) {
	defaults := make(map[string]string)
	for _, match := range defaultPattern.FindAllSubmatch(data, -1) {
		name := string(match[1])
		if name != string(match[2]) {
			return nil, fmt.Errorf("default for %s refers to %s", name, match[2])
		}
		if _, exists := defaults[name]; exists {
			return nil, fmt.Errorf("duplicate default for %s", name)
		}
		defaults[name] = string(match[3])
	}
	return defaults, nil
}

func capturePolicies(ctx context.Context, root, group string, defaults map[string]string) (options, error) {
	directory := "operators"
	if len(infrastructureWorkloads[group]) != 0 {
		directory = "infra"
	}
	cmd := exec.CommandContext(ctx, "bash", filepath.Join("hack/e2e", directory, group, "check-updates.sh"), "--print-args")
	cmd.Dir = root
	// os/exec gives these checkout defaults precedence over inherited pin overrides.
	cmd.Env = os.Environ()
	for pin, value := range defaults {
		cmd.Env = append(cmd.Env, pin+"="+value)
	}
	output, err := cmd.Output()
	if err != nil {
		return options{}, fmt.Errorf("capture %s release policy: %w", group, err)
	}
	args, ok := strings.CutSuffix(string(output), "\x00")
	if !ok {
		return options{}, fmt.Errorf("invalid %s release policy output", group)
	}
	return parseArgs(strings.Split(args, "\x00"))
}

func checkedPins(group string, defaults map[string]string, policy options) (map[string]string, error) {
	if policy.help || policy.noHeader || policy.includePrereleases || policy.failOnUpdate {
		return nil, fmt.Errorf("unexpected checker flags in %s release policy", group)
	}
	expected := map[string]bool{group: true}
	if extra := companionPins[group]; extra != "" {
		expected[extra] = true
	}
	pins := make(map[string]string, len(expected))
	for _, op := range policy.operators {
		if !expected[op.name] || (op.channel != "stable" && op.channel != "alpha") {
			return nil, fmt.Errorf("unmapped or duplicate release policy for %s", op.name)
		}
		variable := versionVariable(op.name)
		if op.pinned == "" || defaults[variable] != op.pinned {
			return nil, fmt.Errorf("release policy for %s differs from its %s default", op.name, variable)
		}
		delete(expected, op.name)
		pins[variable] = op.pinned
	}
	if len(expected) != 0 {
		return nil, fmt.Errorf("incomplete release policy for %s", group)
	}
	return pins, nil
}

func renovateConfig(plan updatePlan, env map[string]string, now time.Time) (map[string]any, error) {
	repository := env["GITHUB_REPOSITORY"]
	if !repositoryPattern.MatchString(repository) {
		return nil, fmt.Errorf("invalid GITHUB_REPOSITORY %q", repository)
	}
	base := env["E2E_UPDATE_BASE_BRANCH"]
	if base == "" || base == "$default" || branchPattern.MatchString(base) {
		return nil, fmt.Errorf("invalid E2E_UPDATE_BASE_BRANCH %q", base)
	}
	if repository == "dsx-ai-factory/workload-map" && base != "main" {
		return nil, fmt.Errorf("upstream operator updates target main only")
	}
	managers := make([]map[string]any, 0, len(plan.Pins))
	rules := []map[string]any{}
	ignoreUnstable := true
	for _, op := range plan.policy.operators {
		variable := versionVariable(op.name)
		const buildMetadata = `(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`
		release := `[0-9]+\.[0-9]+\.[0-9]+`
		version := release + `(?:-[0-9A-Za-z.-]+)?` + buildMetadata
		versioning := "semver"
		if op.channel == "alpha" {
			release += `(?:-alpha\.[0-9]+)?`
			// Grove promotes alpha.N-rcM to alpha.N. Maven orders that promotion
			// correctly; SemVer ranks the RC above the promoted alpha.
			versioning = "maven"
			ignoreUnstable = false
		}
		pinPrefix := regexp.QuoteMeta(pinPrefixPattern.FindString(op.pinned))
		managers = append(managers, map[string]any{
			"customType":             "regex",
			"managerFilePatterns":    []string{`/^hack\/e2e\/global\.env$/`},
			"matchStrings":           []string{`(?:^|\n)` + variable + `="\$\{` + variable + `:-` + pinPrefix + `(?<currentValue>` + version + `)\}"`},
			"depNameTemplate":        op.repository,
			"datasourceTemplate":     "github-tags",
			"versioningTemplate":     versioning,
			"extractVersionTemplate": `^` + regexp.QuoteMeta(op.prefix) + `(?<version>` + release + buildMetadata + `)$`,
			"depTypeTemplate":        "e2e-operator",
		})
		if op.name == "kubeflow" {
			rules = append(rules, map[string]any{"matchPackageNames": []string{op.repository}, "allowedVersions": "<2.0.0"})
		}
		if len(plan.policy.excludedTags) > 0 {
			excluded := make([]string, 0, len(plan.policy.excludedTags))
			for _, tag := range plan.policy.excludedTags {
				version, ok := strings.CutPrefix(tag, op.prefix)
				if !ok {
					return nil, fmt.Errorf("excluded tag %q does not use prefix %q", tag, op.prefix)
				}
				excluded = append(excluded, regexp.QuoteMeta(version))
			}
			rules = append(rules, map[string]any{"matchPackageNames": []string{op.repository}, "allowedVersions": "!/^(" + strings.Join(excluded, "|") + ")$/"})
		}
	}
	// A grouped branch inherits one schedule. Filter majors before grouping
	// and keep minor releases selectable when a newer major is unavailable.
	_, month, day := now.UTC().Date()
	allowMajor := base == "main" && day == 1 && (month-1)%3 == 0
	return map[string]any{
		"platform":               "github",
		"repositories":           []string{repository},
		"onboarding":             false,
		"requireConfig":          "ignored",
		"forkProcessing":         "enabled",
		"enabledManagers":        []string{"custom.regex"},
		"includePaths":           []string{"hack/e2e/global.env"},
		"baseBranchPatterns":     []string{base},
		"branchPrefix":           strings.TrimSuffix(plan.Branch, "update"),
		"additionalBranchPrefix": "",
		"branchTopic":            "update",
		"groupName":              "e2e " + plan.Group,
		"groupSlug":              plan.Group,
		"group":                  map[string]string{"branchTopic": "update"},
		"major":                  map[string]bool{"enabled": allowMajor},
		"separateMajorMinor":     !allowMajor,
		"separateMinorPatch":     false,
		"rebaseWhen":             "behind-base-branch",
		"prCreation":             "immediate",
		"draftPR":                true,
		"dependencyDashboard":    false,
		"pruneStaleBranches":     false,
		"automerge":              false,
		"ignoreTests":            false,
		"ignoreUnstable":         ignoreUnstable,
		"binarySource":           "global",
		"platformCommit":         "enabled",
		"semanticCommits":        "enabled",
		"semanticCommitType":     "build",
		"semanticCommitScope":    "e2e",
		"commitBody":             "Signed-off-by: {{{gitAuthor}}}",
		"customManagers":         managers,
		"packageRules":           rules,
		"prBodyNotes": []string{
			"CI records and validates this update in a fresh kind cluster, then adds the recordings as a signed-off bot commit. The PR stays draft for review. Failed validation leaves the version bump here without a recording commit.",
			"[Recording and validation run](" + env["E2E_UPDATE_RUN_URL"] + "). Related to " + env["E2E_OPERATOR_TRACKING_ISSUE"] + ".",
		},
	}, nil
}
