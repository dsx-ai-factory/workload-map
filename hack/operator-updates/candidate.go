// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type candidate struct {
	Base        string               `json:"base"`
	Group       string               `json:"group"`
	Versions    map[string]string    `json:"versions"`
	Directories []string             `json:"directories"`
	Pins        map[string]pinChange `json:"pins"`
	Defaults    map[string]string    `json:"defaults"`
}

type pinChange struct {
	Before string `json:"before"`
	After  string `json:"after"`
}

const (
	pinsPath       = "hack/e2e/global.env"
	recordingsPath = "test/e2e/recorded_data"
)

var safeVersion = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.+_-]*$`)

func prepareCandidate(ctx context.Context, root string, plan updatePlan, base string) (candidate, error) {
	var result candidate
	before, err := gitOutput(ctx, root, "show", base+":"+pinsPath)
	if err != nil {
		return result, err
	}
	after, err := os.ReadFile(filepath.Join(root, pinsPath))
	if err != nil {
		return result, fmt.Errorf("read candidate pins: %w", err)
	}
	old, err := parseDefaults(before)
	if err != nil {
		return result, fmt.Errorf("read base defaults: %w", err)
	}
	updated, err := parseDefaults(after)
	if err != nil {
		return result, fmt.Errorf("read candidate defaults: %w", err)
	}
	changes := make(map[string]pinChange)
	keys := maps.Clone(old)
	maps.Copy(keys, updated)
	for key := range keys {
		oldValue, newValue := old[key], updated[key]
		if oldValue == newValue {
			continue
		}
		if !slices.ContainsFunc(plan.Pins, func(p operatorPin) bool { return p.Variable == key }) {
			return result, fmt.Errorf("pin %q is outside operator group %q", key, plan.Group)
		}
		if oldValue == "" || !safeVersion.MatchString(newValue) {
			return result, fmt.Errorf("invalid candidate version for %q: %q", key, newValue)
		}
		changes[key] = pinChange{Before: oldValue, After: newValue}
	}
	if len(changes) == 0 {
		return result, fmt.Errorf("no changed pins for operator group %q", plan.Group)
	}
	expected := defaultPattern.ReplaceAllFunc(before, func(assignment []byte) []byte {
		key, _, _ := bytes.Cut(assignment, []byte("="))
		if change, ok := changes[string(key)]; ok {
			return fmt.Appendf(nil, `%s="${%s:-%s}"`, key, key, change.After)
		}
		return assignment
	})
	if !bytes.Equal(expected, after) {
		return result, fmt.Errorf("global.env contains changes other than the selected version pins")
	}
	versions := make(map[string]string, len(plan.Recordings))
	directories := make([]string, 0, len(plan.Recordings))
	for _, recording := range plan.Recordings {
		values := make([]string, 0, len(recording.VersionVariables))
		for _, variable := range recording.VersionVariables {
			value, ok := updated[variable]
			if !ok {
				return result, fmt.Errorf("missing recording version pin %q", variable)
			}
			values = append(values, value)
		}
		version := strings.Join(values, recording.VersionSeparator)
		if !safeVersion.MatchString(version) {
			return result, fmt.Errorf("unsafe recording version %q", version)
		}
		if !groupPattern.MatchString(recording.Operator) {
			return result, fmt.Errorf("invalid recording operator %q", recording.Operator)
		}
		if _, exists := versions[recording.Operator]; exists {
			return result, fmt.Errorf("duplicate recording operator %q", recording.Operator)
		}
		versions[recording.Operator] = version
		name := recordingsPath + "/" + recording.Operator + "/" + version
		if _, err := candidatePath(root, name); err != nil {
			return result, err
		}
		directories = append(directories, name)
	}
	if len(directories) == 0 {
		return result, fmt.Errorf("operator group %q has no recording coverage", plan.Group)
	}
	result = candidate{Base: base, Group: plan.Group, Versions: versions, Directories: directories, Pins: changes, Defaults: updated}
	_, err = validateCandidateChanges(ctx, root, result, false)
	return result, err
}

func verifyInstalled(candidate candidate, plan updatePlan, installed string) error {
	values := make(map[string]string)
	for line := range strings.SplitSeq(strings.TrimSpace(installed), "\n") {
		name, version, ok := strings.Cut(line, "=")
		if !ok || name == "" || version == "" {
			return fmt.Errorf("invalid installed version entry %q", line)
		}
		if _, exists := values[name]; exists {
			return fmt.Errorf("duplicate installed version for %q", name)
		}
		values[name] = version
	}
	expected := make(map[string]string, len(candidate.Versions))
	maps.Copy(expected, candidate.Versions)
	switch plan.Group {
	case "knative":
		expected["kourier"] = candidate.Defaults["KOURIER_VERSION"]
	case "cert-manager", "fake-gpu-operator", "kai-scheduler":
		if len(plan.Pins) != 1 {
			return fmt.Errorf("expected one infrastructure pin for %q", plan.Group)
		}
		expected[plan.Group] = candidate.Defaults[plan.Pins[0].Variable]
	}
	for operator, version := range expected {
		if version == "" || values[operator] != version {
			return fmt.Errorf("installed version for %s is %q, expected %q", operator, values[operator], version)
		}
	}
	return nil
}

func candidateFiles(root string, candidate candidate) ([]string, error) {
	var result []string
	for _, directory := range candidate.Directories {
		if _, err := candidatePath(root, directory); err != nil {
			return nil, err
		}
		entries, err := fs.Glob(os.DirFS(root), directory+"/*/*.yaml")
		if err != nil {
			return nil, fmt.Errorf("find recordings in %q: %w", directory, err)
		}
		if len(entries) == 0 {
			return nil, fmt.Errorf("no generated recordings in %s", directory)
		}
		for _, name := range entries {
			if _, err := checkCandidateFile(root, name); err != nil {
				return nil, err
			}
		}
		result = append(result, entries...)
	}
	slices.Sort(result)
	return result, nil
}

// A missing path is valid while preparing a new recording directory.
func candidatePath(root, name string) (fs.FileInfo, error) {
	if !filepath.IsLocal(name) {
		return nil, fmt.Errorf("unsafe candidate path %q", name)
	}
	path, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, fmt.Errorf("resolve candidate root: %w", err)
	}
	var info fs.FileInfo
	for part := range strings.SplitSeq(filepath.Clean(name), string(filepath.Separator)) {
		path = filepath.Join(path, part)
		info, err = os.Lstat(path)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, fmt.Errorf("inspect candidate path: %w", err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("candidate path contains a symlink: %s", name)
		}
	}
	return info, nil
}

func checkCandidateFile(root, name string) (missing bool, err error) {
	info, err := candidatePath(root, name)
	if err != nil {
		return false, err
	}
	if info == nil {
		return true, fmt.Errorf("inspect changed file %s: %w", name, fs.ErrNotExist)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&^0o644 != 0 {
		return false, fmt.Errorf("candidate must contain regular, non-executable files: %s", name)
	}
	return false, nil
}

func (c candidate) allowsRecording(name string) bool {
	catalog := path.Dir(name)
	flow, yaml := strings.CutSuffix(path.Base(name), ".yaml")
	return yaml && groupPattern.MatchString(flow) && groupPattern.MatchString(path.Base(catalog)) &&
		slices.Contains(c.Directories, path.Dir(catalog))
}

func addRecordingHeaders(root string, candidate candidate) error {
	files, err := candidateFiles(root, candidate)
	if err != nil {
		return err
	}
	const header = "# SPDX-License-Identifier: Apache-2.0\n# Copyright (c) 2026 NVIDIA Corporation\n\n"
	for _, name := range files {
		path := filepath.Join(root, name)
		data, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("read recording header: %w", err)
		}
		if bytes.HasPrefix(data, []byte("# SPDX-License-Identifier:")) {
			continue
		}
		if err := os.WriteFile(path, append([]byte(header), data...), 0o644); err != nil {
			return fmt.Errorf("write recording header: %w", err)
		}
	}
	return nil
}

func validateCandidateChanges(ctx context.Context, root string, candidate candidate, afterRecording bool) ([]string, error) {
	var deleted []string
	base := candidate.Base
	if afterRecording {
		// Stage changes relative to the PR head, including retired recordings added by the PR.
		base = "HEAD"
	}
	for _, args := range [][]string{{"diff", "--name-only", "--no-renames", "-z", base}, {"ls-files", "--others", "--exclude-standard", "-z"}} {
		changed, err := gitOutput(ctx, root, args...)
		if err != nil {
			return nil, err
		}
		for name := range strings.SplitSeq(strings.TrimSuffix(string(changed), "\x00"), "\x00") {
			if name == "" {
				continue
			}
			allowedPin := !afterRecording && name == pinsPath
			if !allowedPin && !candidate.allowsRecording(name) {
				return nil, fmt.Errorf("unexpected changed file: %s", name)
			}
			missing, err := checkCandidateFile(root, name)
			if afterRecording && args[0] == "diff" && missing {
				deleted = append(deleted, name)
			} else if err != nil {
				return nil, err
			}
		}
	}
	return deleted, nil
}
