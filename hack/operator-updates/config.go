// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type updatePlan struct {
	Group       string            `json:"group"`
	Pins        []operatorPin     `json:"pins"`
	Workloads   []string          `json:"workloads"`
	Recordings  []recordingPlan   `json:"recordings"`
	WebhookMode string            `json:"webhookMode"`
	Branch      string            `json:"branch"`
	Defaults    map[string]string `json:"defaults"`
}

type operatorPin struct {
	Name         string   `json:"name"`
	Variable     string   `json:"variable"`
	CurrentValue string   `json:"currentValue"`
	Repository   string   `json:"repository"`
	Prefix       string   `json:"prefix"`
	Channel      string   `json:"channel"`
	Note         string   `json:"note"`
	ExcludedTags []string `json:"excludedTags"`
}

type recordingPlan struct {
	Operator         string   `json:"operator"`
	VersionVariables []string `json:"versionVariables"`
	VersionSeparator string   `json:"versionSeparator"`
}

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
	pins, err := capturePolicies(ctx, root, group, defaults)
	if err != nil {
		return updatePlan{}, err
	}
	workloads := slices.Clone(infrastructureWorkloads[group])
	if len(workloads) == 0 {
		workloads = []string{group}
	}
	var recordings []recordingPlan
	for _, name := range workloads {
		recording := recordingPlan{Operator: name, VersionVariables: []string{versionVariable(name)}}
		if name == "kubeflow" {
			recording.VersionVariables = append(recording.VersionVariables, versionVariable(companionPins[name]))
			recording.VersionSeparator = "+mpi"
		}
		recordings = append(recordings, recording)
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
		Group: group, Pins: pins, Workloads: workloads, Recordings: recordings,
		WebhookMode: webhookMode, Branch: "renovate-operators/" + group + "/" + suffix + "update", Defaults: defaults,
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

func capturePolicies(ctx context.Context, root, group string, defaults map[string]string) ([]operatorPin, error) {
	directory := "operators"
	if len(infrastructureWorkloads[group]) != 0 {
		directory = "infra"
	}
	cmd := exec.CommandContext(ctx, "bash", filepath.Join("hack/e2e", directory, group, "check-updates.sh"), "--print-args")
	cmd.Dir = root
	// Expand the wrapper's arguments against this checkout's pins, even if the caller set overrides.
	env := environment(os.Environ())
	maps.Copy(env, defaults)
	cmd.Env = environmentList(env)
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("capture %s release policy: %w", group, err)
	}
	args, ok := strings.CutSuffix(string(output), "\x00")
	if !ok {
		return nil, fmt.Errorf("invalid %s release policy output", group)
	}
	return parsePolicies(group, defaults, strings.Split(args, "\x00"))
}

func parsePolicies(group string, defaults map[string]string, args []string) ([]operatorPin, error) {
	policy, err := parseArgs(args)
	if err != nil {
		return nil, err
	}
	if policy.help || policy.noHeader || policy.includePrereleases || policy.failOnUpdate {
		return nil, fmt.Errorf("unexpected checker flags in %s release policy", group)
	}
	expected := map[string]bool{group: true}
	if extra := companionPins[group]; extra != "" {
		expected[extra] = true
	}
	var pins []operatorPin
	for _, op := range policy.operators {
		if !expected[op.name] || (op.channel != "stable" && op.channel != "alpha") {
			return nil, fmt.Errorf("unmapped or duplicate release policy for %s", op.name)
		}
		variable := versionVariable(op.name)
		if op.pinned == "" || defaults[variable] != op.pinned {
			return nil, fmt.Errorf("release policy for %s differs from its %s default", op.name, variable)
		}
		delete(expected, op.name)
		pins = append(pins, operatorPin{
			Name: op.name, Variable: variable, CurrentValue: op.pinned, Repository: op.repository,
			Prefix: op.prefix, Channel: op.channel, Note: op.note, ExcludedTags: append([]string{}, policy.excludedTags...),
		})
	}
	if len(expected) != 0 {
		return nil, fmt.Errorf("incomplete release policy for %s", group)
	}
	return pins, nil
}

func renovateConfig(plan updatePlan, env map[string]string) (map[string]any, error) {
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
	for _, pin := range plan.Pins {
		const buildMetadata = `(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`
		release := `[0-9]+\.[0-9]+\.[0-9]+`
		version := release + `(?:-[0-9A-Za-z.-]+)?` + buildMetadata
		versioning := "semver"
		if pin.Channel == "alpha" {
			release += `(?:-alpha\.[0-9]+)?`
			// Grove promotes alpha.N-rcM to alpha.N. Maven orders that promotion
			// correctly; SemVer ranks the RC above the promoted alpha.
			versioning = "maven"
			ignoreUnstable = false
		}
		pinPrefix := regexp.QuoteMeta(pinPrefixPattern.FindString(pin.CurrentValue))
		managers = append(managers, map[string]any{
			"customType":             "regex",
			"managerFilePatterns":    []string{`/^hack\/e2e\/global\.env$/`},
			"matchStrings":           []string{`(?:^|\n)` + pin.Variable + `="\$\{` + pin.Variable + `:-` + pinPrefix + `(?<currentValue>` + version + `)\}"`},
			"depNameTemplate":        pin.Repository,
			"datasourceTemplate":     "github-tags",
			"versioningTemplate":     versioning,
			"extractVersionTemplate": `^` + regexp.QuoteMeta(pin.Prefix) + `(?<version>` + release + buildMetadata + `)$`,
			"depTypeTemplate":        "e2e-operator",
		})
		if pin.Name == "kubeflow" {
			rules = append(rules, map[string]any{"matchPackageNames": []string{pin.Repository}, "allowedVersions": "<2.0.0"})
		}
		if len(pin.ExcludedTags) > 0 {
			excluded := make([]string, 0, len(pin.ExcludedTags))
			for _, tag := range pin.ExcludedTags {
				version, ok := strings.CutPrefix(tag, pin.Prefix)
				if !ok {
					return nil, fmt.Errorf("excluded tag %q does not use prefix %q", tag, pin.Prefix)
				}
				excluded = append(excluded, regexp.QuoteMeta(version))
			}
			rules = append(rules, map[string]any{"matchPackageNames": []string{pin.Repository}, "allowedVersions": "!/^(" + strings.Join(excluded, "|") + ")$/"})
		}
	}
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
		"separateMajorMinor":     false,
		"separateMinorPatch":     false,
		"prCreation":             "immediate",
		"draftPR":                true,
		"dependencyDashboard":    false,
		"pruneStaleBranches":     false,
		"automerge":              false,
		"ignoreTests":            false,
		"ignoreUnstable":         ignoreUnstable,
		"binarySource":           "global",
		"platformCommit":         "disabled",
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
