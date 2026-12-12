// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"bytes"
	"context"
	"errors"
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

func prepareCandidate(ctx context.Context, commands executor, plan updatePlan, base string) (candidate, error) {
	var result candidate
	before, err := commands.output(ctx, "git", "show", base+":"+pinsPath)
	if err != nil {
		return result, err
	}
	after, err := os.ReadFile(filepath.Join(commands.dir, pinsPath))
	if err != nil {
		return result, fmt.Errorf("read candidate pins: %w", err)
	}
	updated, err := parseDefaults(after)
	if err != nil {
		return result, fmt.Errorf("read candidate defaults: %w", err)
	}
	changes := make(map[string]pinChange)
	lines := strings.Split(string(before), "\n")
	for i, line := range lines {
		match := defaultPattern.FindStringSubmatch(line)
		if match == nil || match[1] != match[2] {
			continue
		}
		key, old := match[1], match[3]
		version := updated[key]
		if _, allowed := plan.Pins[key]; !allowed || old == version {
			continue
		}
		if !safeVersion.MatchString(version) {
			return result, fmt.Errorf("invalid candidate version for %s: %q", key, version)
		}
		changes[key] = pinChange{Before: old, After: version}
		lines[i] = fmt.Sprintf(`%s="${%s:-%s}"`, key, key, version)
	}
	if strings.Join(lines, "\n") != string(after) {
		return result, fmt.Errorf("global.env contains changes other than the selected pins for %s", plan.Group)
	}
	if len(changes) == 0 {
		return result, fmt.Errorf("no changed pins for operator group %q", plan.Group)
	}

	versions := make(map[string]string)
	var directories []string
	if len(plan.Workloads) == 0 {
		return result, fmt.Errorf("operator group %q has no recording coverage", plan.Group)
	}
	for _, workload := range plan.Workloads {
		if !groupPattern.MatchString(workload) || versions[workload] != "" {
			return result, fmt.Errorf("invalid or duplicate recording workload %q", workload)
		}
		version, err := recordingVersion(workload, updated)
		if err != nil {
			return result, err
		}
		directory := path.Join(recordingsPath, workload, version)
		if err := checkRecordingPath(commands.dir, directory, true); err != nil {
			return result, err
		}
		versions[workload] = version
		directories = append(directories, directory)
	}
	result = candidate{Base: base, Group: plan.Group, Versions: versions, Directories: directories, Pins: changes, Defaults: updated}
	_, err = validateCandidateChanges(ctx, commands, result, false)
	return result, err
}

func verifyInstalled(candidate candidate, installed string) error {
	values := make(map[string]string)
	for line := range strings.SplitSeq(strings.TrimSpace(installed), "\n") {
		name, version, ok := strings.Cut(line, "=")
		if !ok || !groupPattern.MatchString(name) || !safeVersion.MatchString(version) {
			return fmt.Errorf("invalid installed version entry %q", line)
		}
		if _, exists := values[name]; exists {
			return fmt.Errorf("duplicate installed version for %q", name)
		}
		values[name] = version
	}
	expected := make(map[string]string, len(candidate.Versions))
	maps.Copy(expected, candidate.Versions)
	if candidate.Group == "knative" {
		expected["kourier"] = candidate.Defaults["KOURIER_VERSION"]
	}
	if _, infrastructure := infrastructureWorkloads[candidate.Group]; infrastructure {
		expected[candidate.Group] = candidate.Defaults[versionVariable(candidate.Group)]
	}
	for operator, version := range expected {
		if version == "" || values[operator] != version {
			return fmt.Errorf("installed version for %s is %q, expected %q", operator, values[operator], version)
		}
	}
	return nil
}

func stageRecordings(ctx context.Context, candidate candidate, commands executor) error {
	files, err := validateCandidateChanges(ctx, commands, candidate, true)
	if err != nil {
		return err
	}
	for _, directory := range candidate.Directories {
		if err := checkRecordingPath(commands.dir, directory, true); err != nil {
			return err
		}
		entries, err := fs.Glob(os.DirFS(commands.dir), directory+"/*/*.yaml")
		if err != nil {
			return fmt.Errorf("find recordings in %s: %w", directory, err)
		}
		if len(entries) == 0 {
			return fmt.Errorf("no generated recordings in %s", directory)
		}
		for _, name := range entries {
			if err := checkRecordingPath(commands.dir, name, false); err != nil {
				return err
			}
			path := filepath.Join(commands.dir, name)
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if !bytes.HasPrefix(data, []byte("# SPDX-License-Identifier:")) {
				const header = "# SPDX-License-Identifier: Apache-2.0\n# Copyright (c) 2026 NVIDIA Corporation\n\n"
				if err := os.WriteFile(path, append([]byte(header), data...), 0o644); err != nil {
					return err
				}
			}
		}
		files = append(files, entries...)
	}
	return commands.run(ctx, append([]string{"git", "add", "--"}, files...)...)
}

// A selected directory may be new. Existing files and parents must not be symlinks.
func checkRecordingPath(root, name string, directory bool) error {
	if !filepath.IsLocal(name) {
		return fmt.Errorf("unsafe candidate path %q", name)
	}
	var info fs.FileInfo
	for part := range strings.SplitSeq(filepath.Clean(name), string(filepath.Separator)) {
		root = filepath.Join(root, part)
		var err error
		info, err = os.Lstat(root)
		if directory && os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("inspect changed file %s: %w", name, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("candidate path contains a symlink: %s", name)
		}
	}
	if directory && !info.IsDir() {
		return fmt.Errorf("expected a recording directory: %s", name)
	}
	if !directory && (!info.Mode().IsRegular() || info.Mode().Perm()&^0o644 != 0) {
		return fmt.Errorf("candidate must contain regular, non-executable files: %s", name)
	}
	return nil
}

func (c candidate) allowsRecording(name string) bool {
	catalog := path.Dir(name)
	flow, yaml := strings.CutSuffix(path.Base(name), ".yaml")
	return yaml && groupPattern.MatchString(flow) && groupPattern.MatchString(path.Base(catalog)) &&
		slices.Contains(c.Directories, path.Dir(catalog))
}

func validateCandidateChanges(ctx context.Context, commands executor, candidate candidate, afterRecording bool) ([]string, error) {
	var deleted []string
	base := candidate.Base
	if afterRecording {
		// Stage changes relative to the PR head, including retired recordings added by the PR.
		base = "HEAD"
	}
	for _, args := range [][]string{{"git", "diff", "--name-only", "--no-renames", "-z", base}, {"git", "ls-files", "--others", "--exclude-standard", "-z"}} {
		changed, err := commands.output(ctx, args...)
		if err != nil {
			return nil, err
		}
		for name := range strings.SplitSeq(string(changed), "\x00") {
			if name == "" {
				continue
			}
			allowedPin := !afterRecording && name == pinsPath
			if !allowedPin && !candidate.allowsRecording(name) {
				return nil, fmt.Errorf("unexpected changed file: %s", name)
			}
			err := checkRecordingPath(commands.dir, name, false)
			if afterRecording && args[1] == "diff" && errors.Is(err, fs.ErrNotExist) {
				deleted = append(deleted, name)
			} else if err != nil {
				return nil, err
			}
		}
	}
	return deleted, nil
}
