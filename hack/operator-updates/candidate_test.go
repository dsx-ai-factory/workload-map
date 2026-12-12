// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const (
	verificationAuthor    = "renovate-example[bot] <123+renovate-example[bot]@users.noreply.github.com>"
	verificationRecording = "test/e2e/recorded_data/example/v0.2.0/example-org-workload-v1/running.yaml"
	verificationExisting  = "test/e2e/recorded_data/example/v0.1.0/example-org-workload-v1/running.yaml"
	verificationBefore    = "EXAMPLE_VERSION=\"${EXAMPLE_VERSION:-v0.1.0}\"\n"
	verificationAfter     = "EXAMPLE_VERSION=\"${EXAMPLE_VERSION:-v0.2.0}\"\n"
	verificationBytes     = "schemaVersion: 1\nresult:\n  succeeded: true\n"
)

type verificationFixture struct {
	t    *testing.T
	root string
	base string
}

func newVerificationFixture(t *testing.T) *verificationFixture {
	t.Helper()
	fixture := &verificationFixture{t: t, root: t.TempDir()}
	fixture.git("init", "--quiet")
	fixture.git("config", "core.fileMode", "true")
	fixture.git("config", "user.name", "renovate-example[bot]")
	fixture.git("config", "user.email", "123+renovate-example[bot]@users.noreply.github.com")
	fixture.write(pinsPath, verificationBefore)
	fixture.write(verificationExisting, verificationBytes)
	fixture.base = fixture.commit()
	return fixture
}

func (fixture *verificationFixture) git(args ...string) string {
	fixture.t.Helper()
	args = append([]string{"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"}, args...)
	command := exec.CommandContext(fixture.t.Context(), "git", args...)
	command.Dir = fixture.root
	output, err := command.CombinedOutput()
	if err != nil {
		fixture.t.Fatalf("git %v: %v\n%s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

func (fixture *verificationFixture) write(name, content string) {
	fixture.t.Helper()
	path := filepath.Join(fixture.root, name)
	requireNoError(fixture.t, os.MkdirAll(filepath.Dir(path), 0o755))
	requireNoError(fixture.t, os.WriteFile(path, []byte(content), 0o644))
}

func (fixture *verificationFixture) commit() string {
	fixture.t.Helper()
	fixture.git("add", "--all")
	fixture.git("commit", "--quiet", "--signoff", "-m", "build(e2e): update example")
	return fixture.git("rev-parse", "HEAD")
}

func (fixture *verificationFixture) prepare(plan updatePlan) candidate {
	fixture.t.Helper()
	c, err := prepareCandidate(fixture.t.Context(), executor{dir: fixture.root}, plan, fixture.base)
	requireNoError(fixture.t, err)
	return c
}

func (fixture *verificationFixture) addOrigin() string {
	fixture.t.Helper()
	remote := filepath.Join(fixture.t.TempDir(), "remote.git")
	fixture.git("clone", "--bare", fixture.root, remote)
	fixture.git("remote", "add", "origin", remote)
	return remote
}

func examplePlan() updatePlan {
	return updatePlan{Group: "example", Branch: "renovate-operators/example/update", WebhookMode: "auto",
		Pins: map[string]string{"EXAMPLE_VERSION": "v0.1.0"}, Workloads: []string{"example"}}
}

func candidateFixture(t *testing.T) (*verificationFixture, updatePlan) {
	t.Helper()
	f := newVerificationFixture(t)
	f.write(pinsPath, verificationAfter)
	f.commit()
	return f, examplePlan()
}

func TestCandidatePins(t *testing.T) {
	f := newVerificationFixture(t)
	plan := examplePlan()
	comment := "# " + verificationBefore
	f.write(pinsPath, comment+verificationBefore)
	f.base = f.commit()
	f.write(pinsPath, comment+verificationAfter)
	f.write(verificationRecording, verificationBytes)
	f.commit()
	dir := path.Dir(path.Dir(verificationRecording))
	want := candidate{Base: f.base, Group: "example", Versions: map[string]string{"example": "v0.2.0"}, Directories: []string{dir},
		Pins: map[string]pinChange{"EXAMPLE_VERSION": {"v0.1.0", "v0.2.0"}}, Defaults: map[string]string{"EXAMPLE_VERSION": "v0.2.0"}}
	if got := f.prepare(plan); !reflect.DeepEqual(got, want) {
		t.Fatalf("candidate = %#v, want %#v", got, want)
	}
	for _, tc := range []struct{ name, data, want string }{
		{"comment", "# " + verificationAfter + verificationAfter, "other than"},
		{"extra", comment + verificationAfter + "# extra\n", "other than"},
		{"same", comment + verificationBefore, "no changed pins"},
		{"unsafe", comment + strings.Replace(verificationAfter, "v0.2.0", "../other", 1), "invalid candidate version"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.write(pinsPath, tc.data)
			_, err := prepareCandidate(t.Context(), executor{dir: f.root}, plan, f.base)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("prepareCandidate() = %v, want %q", err, tc.want)
			}
		})
	}
	f.write(pinsPath, comment+verificationAfter)
	plan.Pins = nil
	if _, err := prepareCandidate(t.Context(), executor{dir: f.root}, plan, f.base); err == nil {
		t.Fatal("accepted another group's pin")
	}
}

func TestCandidateRecordingScopes(t *testing.T) {
	f, plan := candidateFixture(t)
	for _, workloads := range [][]string{nil, {"missing"}, {"example", "example"}, {"../example"}} {
		plan.Workloads = workloads
		if _, err := prepareCandidate(t.Context(), executor{dir: f.root}, plan, f.base); err == nil {
			t.Errorf("accepted invalid recording scope %v", workloads)
		}
	}
}

func TestInstalledVersions(t *testing.T) {
	for _, tc := range []struct {
		group     string
		candidate candidate
		installed string
	}{
		{"jobset", candidate{Versions: map[string]string{"jobset": "v0.13.0"}}, "jobset=v0.13.0"},
		{"kubeflow", candidate{Versions: map[string]string{"kubeflow": "v1.9.0+mpiv0.8.2"}}, "kubeflow=v1.9.0+mpiv0.8.2"},
		{"knative", candidate{Versions: map[string]string{"knative": "v1"}, Defaults: map[string]string{"KOURIER_VERSION": "v2"}}, "knative=v1\nkourier=v2"},
		{"fake-gpu-operator", candidate{Versions: map[string]string{"grove": "v1"}, Defaults: map[string]string{"FAKE_GPU_VERSION": "v2"}}, "grove=v1\nfake-gpu-operator=v2"},
	} {
		t.Run(tc.group, func(t *testing.T) {
			original := maps.Clone(tc.candidate.Versions)
			tc.candidate.Group = tc.group
			requireNoError(t, verifyInstalled(tc.candidate, tc.installed))
			for _, bad := range []string{"", tc.installed + "-wrong", tc.installed + "\n" + tc.installed, tc.installed + "\nmalformed", tc.installed + "\nextra=../outside"} {
				if err := verifyInstalled(tc.candidate, bad); err == nil {
					t.Errorf("accepted installed versions %q", bad)
				}
			}
			if !maps.Equal(tc.candidate.Versions, original) {
				t.Fatalf("verification modified expected recording versions: %v", tc.candidate.Versions)
			}
		})
	}
}

func TestRecordingFileScope(t *testing.T) {
	for _, tc := range []struct {
		file, change string
		after        bool
	}{
		{"Makefile", "commit", false}, {"untracked.go", "write", false}, {verificationExisting, "write", false},
		{verificationRecording + "/nested.yaml", "write", false}, {verificationRecording, "executable", false},
		{verificationRecording, "delete", false}, {verificationRecording, "symlink", false},
		{pinsPath, "write", true}, {pinsPath, "delete", true}, {verificationExisting, "delete", true},
	} {
		t.Run(tc.change+"/"+tc.file, func(t *testing.T) {
			f, plan := candidateFixture(t)
			value := f.prepare(plan)
			file := filepath.Join(f.root, tc.file)
			f.write(tc.file, "changed by recording")
			switch tc.change {
			case "commit":
				f.commit()
			case "executable":
				requireNoError(t, os.Chmod(file, 0o755))
			case "delete":
				value.Base = f.commit()
				requireNoError(t, os.Remove(file))
			case "symlink":
				requireNoError(t, os.Remove(file))
				requireNoError(t, os.Symlink(f.root, file))
			}
			if _, err := validateCandidateChanges(t.Context(), executor{dir: f.root}, value, tc.after); err == nil {
				t.Fatalf("accepted %s of %s", tc.change, tc.file)
			}
		})
	}
}

func TestStageRecordings(t *testing.T) {
	f, plan := candidateFixture(t)
	value := f.prepare(plan)
	cmd := executor{dir: f.root, env: os.Environ()}
	if err := stageRecordings(t.Context(), value, cmd); err == nil {
		t.Fatal("accepted empty recording directory")
	}
	f.write(verificationRecording, verificationBytes)
	requireNoError(t, stageRecordings(t.Context(), value, cmd))
	requireNoError(t, stageRecordings(t.Context(), value, cmd))
	if got := f.git("show", ":"+verificationRecording); strings.Count(got, "# SPDX-License-Identifier:") != 1 {
		t.Fatalf("unexpected staged recording header: %s", got)
	}
	catalog := filepath.Dir(filepath.Join(f.root, verificationRecording))
	outside := filepath.Join(t.TempDir(), "catalog")
	requireNoError(t, os.Rename(catalog, outside))
	requireNoError(t, os.Symlink(outside, catalog))
	if err := stageRecordings(t.Context(), value, cmd); err == nil {
		t.Fatal("accepted symlinked recording directory")
	}
	operator := filepath.Join(f.root, recordingsPath, "example")
	moved := filepath.Join(t.TempDir(), "operator")
	requireNoError(t, os.Rename(operator, moved))
	requireNoError(t, os.Symlink(moved, operator))
	if _, err := prepareCandidate(t.Context(), executor{dir: f.root}, plan, f.base); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("candidate with symlinked operator directory = %v", err)
	}
	for _, name := range []string{"../outside", outside, verificationRecording} {
		if err := checkRecordingPath(f.root, name, false); err == nil {
			t.Errorf("accepted unsafe path %s", name)
		}
	}
}
