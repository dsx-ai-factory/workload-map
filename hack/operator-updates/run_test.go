// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func TestVerifyTrackingIssue(t *testing.T) {
	for _, test := range []struct {
		name, url, repository, issue string
		wantError                    bool
	}{
		{"openPublic", "https://github.com/example/repo/issues/1", `{"private":false}`, `{"state":"open"}`, false},
		{"private", "https://github.com/example/repo/issues/1", `{"private":true}`, `{"state":"open"}`, true},
		{"closed", "https://github.com/example/repo/issues/1", `{"private":false}`, `{"state":"closed"}`, true},
		{"pullRequest", "https://github.com/example/repo/issues/1", `{"private":false}`, `{"state":"open","pull_request":{}}`, true},
		{"missingVisibility", "https://github.com/example/repo/issues/1", `{}`, `{"state":"open"}`, true},
		{"malformedResponse", "https://github.com/example/repo/issues/1", `invalid`, `{"state":"open"}`, true},
		{"invalidURL", "https://example.com/issues/1", `{"private":false}`, `{"state":"open"}`, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			installTestCommands(t, map[string]string{"gh": `#!/bin/sh
set -eu
case "$2" in
  repos/example/repo) printf '%s\n' "$TEST_REPOSITORY" ;;
  repos/example/repo/issues/1) printf '%s\n' "$TEST_ISSUE" ;;
  *) exit 2 ;;
esac
`})
			t.Setenv("TEST_REPOSITORY", test.repository)
			t.Setenv("TEST_ISSUE", test.issue)
			commands := executor{env: os.Environ(), stdout: io.Discard, stderr: io.Discard}
			err := verifyTrackingIssue(t.Context(), test.url, commands)
			if (err != nil) != test.wantError {
				t.Fatalf("verifyTrackingIssue() = %v, want error %v", err, test.wantError)
			}
		})
	}
}

func TestPublishRecordings(t *testing.T) {
	for _, scenario := range []string{"success", "concurrentUpdate", "dirtyValidation", "unexpectedParent"} {
		t.Run(scenario, func(t *testing.T) {
			fixture, plan := candidateFixture(t)
			head := fixture.git("rev-parse", "HEAD")
			candidate := fixture.prepare(plan)
			remote := fixture.addOrigin()
			branch := "renovate-operators/example/update"
			fixture.git("push", "origin", head+":refs/heads/"+branch)
			fixture.write(verificationRecording, verificationBytes)
			commands := executor{dir: fixture.root, env: os.Environ(), stdout: io.Discard, stderr: io.Discard}
			opts := updateOptions{Root: fixture.root, Group: "example", Author: verificationAuthor, Repository: "example/repo", RunURL: "https://github.com/example/repo/actions/runs/1"}
			requireNoError(t, commitRecordings(t.Context(), opts, candidate, commands))
			published := fixture.git("rev-parse", "HEAD")
			if got := fixture.git("show", "-s", "--format=%an <%ae>", "HEAD"); got != opts.Author {
				t.Fatalf("author = %s", got)
			}
			if got := fixture.git("show", "-s", "--format=%B", "HEAD"); !strings.Contains(got, "Signed-off-by: "+opts.Author) || !strings.Contains(got, opts.RunURL) {
				t.Fatalf("commit message = %s", got)
			}
			switch scenario {
			case "concurrentUpdate":
				fixture.git("-C", remote, "update-ref", "refs/heads/"+branch, fixture.base, head)
			case "dirtyValidation":
				fixture.write("unexpected.txt", "validation generated a file")
			case "unexpectedParent":
				fixture.git("commit", "--allow-empty", "-m", "concurrent local commit")
			}
			log := filepath.Join(t.TempDir(), "commands.log")
			t.Setenv("TEST_COMMAND_LOG", log)
			installTestCommands(t, map[string]string{"gh": "#!/bin/sh\nprintf '%s\n' \"$*\" >> \"$TEST_COMMAND_LOG\"\n"})
			commands.env = os.Environ()
			err := publishRecordings(t.Context(), opts, branch, head, commands)
			if (err == nil) != (scenario == "success") {
				t.Fatalf("publishRecordings = %v", err)
			}
			got := fixture.git("-C", remote, "rev-parse", "refs/heads/"+branch)
			want := head
			if scenario == "concurrentUpdate" {
				want = fixture.base
			}
			if scenario == "success" {
				want = published
			}
			if got != want {
				t.Fatalf("remote SHA = %s, want %s", got, want)
			}
			calls, _ := os.ReadFile(log)
			if strings.Contains(string(calls), "state=success") != (scenario == "success") {
				t.Fatalf("unexpected status calls: %s", calls)
			}
		})
	}
}

func TestCheckoutCandidateUsesCurrentBase(t *testing.T) {
	fixture := newVerificationFixture(t)
	oldBase := fixture.base
	fixture.write("README.md", "base advanced during workflow setup")
	currentBase := fixture.commit()
	fixture.git("branch", "validation-base", currentBase)
	fixture.write(pinsPath, verificationAfter)
	head := fixture.commit()
	fixture.addOrigin()
	fixture.git("checkout", "--detach", oldBase)
	commands := executor{dir: fixture.root, env: os.Environ(), stdout: io.Discard, stderr: io.Discard}
	base, err := checkoutCandidate(t.Context(), "validation-base", head, commands)
	requireNoError(t, err)
	if base != currentBase || fixture.git("rev-parse", "HEAD") != head {
		t.Fatalf("base = %s, expected %s at candidate %s", base, currentBase, head)
	}
}

func TestNeedsRecording(t *testing.T) {
	fullPage := "[" + strings.Repeat(`{"context":"other"},`, 99) + `{"context":"other"}]`
	for _, test := range []struct {
		name, statuses               string
		draft, failDraft, need, undo bool
	}{
		{"verifiedDraft", `[{"context":"e2e/operator-recording","state":"success"}]`, true, false, false, false},
		{"verifiedReady", `[{"context":"e2e/operator-recording","state":"success"}]`, false, false, false, false},
		{"pageTwoSuccess", fullPage, false, false, false, false},
		{"unverifiedDraft", `[]`, true, false, true, false},
		{"unverifiedReady", `[]`, false, false, true, true},
		{"latestFailure", `[{"context":"e2e/operator-recording","state":"failure"},{"context":"e2e/operator-recording","state":"success"}]`, true, false, true, false},
		{"draftConversionFails", `[]`, false, true, false, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			log := filepath.Join(t.TempDir(), "calls")
			t.Setenv("TEST_COMMAND_LOG", log)
			t.Setenv("TEST_STATUSES", test.statuses)
			t.Setenv("TEST_DRAFT_FAIL", strconv.FormatBool(test.failDraft))
			installTestCommands(t, map[string]string{"gh": `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$TEST_COMMAND_LOG"
case "$1 $2" in
  'pr ready') test "$TEST_DRAFT_FAIL" = false ;;
  api*) case "$2" in
    */commits/*/statuses\?per_page=100\&page=2) printf '%s\n' '[{"context":"e2e/operator-recording","state":"success"}]' ;;
    */commits/*/statuses\?per_page=100\&page=1) printf '%s\n' "$TEST_STATUSES" ;;
    */statuses/*) ;;
    *) exit 2 ;;
  esac ;;
  *) exit 2 ;;
esac
`})
			commands := executor{env: os.Environ(), stdout: io.Discard, stderr: io.Discard}
			needed, err := needsRecording(t.Context(), updateOptions{Repository: "example/repo"}, updatePR{HeadRefOid: strings.Repeat("a", 40), URL: "https://github.com/example/repo/pull/1", IsDraft: test.draft}, commands)
			if needed != test.need || (err != nil) != test.failDraft {
				t.Fatalf("needsRecording = %v, %v", needed, err)
			}
			calls, err := os.ReadFile(log)
			requireNoError(t, err)
			if strings.Contains(string(calls), "&page=2") != (test.name == "pageTwoSuccess") {
				t.Fatalf("unexpected status pages: %s", calls)
			}
			if strings.Contains(string(calls), "pr ready --undo") != test.undo {
				t.Fatalf("draft conversion calls: %s", calls)
			}
			if strings.Contains(string(calls), "state=failure") != test.failDraft {
				t.Fatalf("failure status calls: %s", calls)
			}
		})
	}
}

func installTestCommands(t *testing.T, scripts map[string]string) {
	t.Helper()
	binaries := t.TempDir()
	for name, script := range scripts {
		requireNoError(t, os.WriteFile(filepath.Join(binaries, name), []byte(script), 0o755))
	}
	t.Setenv("PATH", binaries+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestRecordUpdateRejectsMismatchedTools(t *testing.T) {
	pins := map[string]string{"KIND_VERSION": "v0.30.0", "KUBECTL_VERSION": "v1.34.0", "HELM_VERSION": "v3.16.4"}
	for key, version := range pins {
		t.Run(key, func(t *testing.T) {
			installed := maps.Clone(pins)
			installed[key] = version + "-old"
			err := recordUpdate(t.Context(), updateOptions{}, updatePlan{}, candidate{Defaults: pins}, executor{env: environmentList(installed)})
			if err == nil || !strings.Contains(err.Error(), key) || !strings.Contains(err.Error(), "rerun") {
				t.Fatalf("recordUpdate() = %v, want rerun for %s", err, key)
			}
		})
	}
}

func TestRecordPullRequestLifecycle(t *testing.T) {
	const toolPins = `KIND_VERSION="${KIND_VERSION:-v0.30.0}"
KUBECTL_VERSION="${KUBECTL_VERSION:-v1.34.0}"
HELM_VERSION="${HELM_VERSION:-v3.16.4}"
`
	t.Setenv("KIND_VERSION", "v0.30.0")
	t.Setenv("KUBECTL_VERSION", "v1.34.0")
	t.Setenv("HELM_VERSION", "v3.16.4")
	for _, test := range []struct {
		name, failStage, want string
	}{
		{"completed", "", ""},
		{"installationFailed", "install", "install.log"},
		{"cleanupFailed", "cleanup", "clean recording environment"},
		{"recordingFailed", "record-e2e", "recording.log"},
		{"verificationFailed", "verify", "verification.log"},
		{"replayFailed", "verify-recordings", "replay.log"},
		{"presubmitFailed", "check", "make-check.log"},
	} {
		t.Run(test.name, func(t *testing.T) {
			fixture := newVerificationFixture(t)
			fixture.write(".gitignore", "hack/e2e/operators/.installed-versions-*\n")
			fixture.write(pinsPath, toolPins+verificationBefore)
			retired := filepath.Join(filepath.Dir(verificationRecording), "retired.yaml")
			fixture.write(retired, verificationBytes)
			fixture.base = fixture.commit()
			fixture.write(pinsPath, toolPins+verificationAfter)
			retiredInPR := filepath.Join(filepath.Dir(verificationRecording), "old-pr-flow.yaml")
			fixture.write(retiredInPR, verificationBytes)
			head := fixture.commit()
			plan := updatePlan{Group: "example", Branch: "renovate-operators/example/update", Pins: []operatorPin{{Variable: "EXAMPLE_VERSION"}}, Workloads: []string{"example"}, WebhookMode: "auto", Recordings: []recordingPlan{{Operator: "example", VersionVariables: []string{"EXAMPLE_VERSION"}}}}
			remote := fixture.addOrigin()
			fixture.git("push", "origin", head+":refs/heads/"+plan.Branch)
			realGit, err := exec.LookPath("git")
			requireNoError(t, err)
			t.Setenv("TEST_GIT_BINARY", realGit)
			temp := t.TempDir()
			artifacts := filepath.Join(temp, "evidence")
			requireNoError(t, os.Mkdir(artifacts, 0o755))
			const logCommand = `#!/bin/sh
set -eu
printf '%s %s\n' "${0##*/}" "$*" >> "$TEST_COMMAND_LOG"
`
			installTestCommands(t, map[string]string{
				"git": logCommand + `exec "$TEST_GIT_BINARY" "$@"
`,
				"gh": logCommand,
				"kind": logCommand + `if [ "$1" = delete ] && [ "$TEST_FAIL_STAGE" = cleanup ]; then
  exit 1
fi
`,
				"make": logCommand + `if [ "$1" = "$TEST_FAIL_STAGE" ]; then exit 1; fi
case "$1" in
  e2e-up)
    test -z "${EXAMPLE_VERSION:-}"
    test -z "${FLOW:-}"
    test -z "${E2E_FOCUS:-}"
    test -z "${E2E_LABELS:-}"
    test -z "${KIND_NODE_IMAGE:-}"
    touch "$KUBECONFIG"
    if [ "$TEST_FAIL_STAGE" = install ]; then exit 1; fi
    mkdir -p hack/e2e/operators
    printf 'example=v0.2.0\n' > "hack/e2e/operators/.installed-versions-$CLUSTER_NAME"
    ;;
  record-e2e)
    mkdir -p "$(dirname "$TEST_RECORDING")"
    printf 'schemaVersion: 1\nresult:\n  succeeded: true\n' > "$TEST_RECORDING"
    ;;
esac
`,
				"kubectl": logCommand + `case "$1" in
  version) printf '{"serverVersion":{"gitVersion":"v1.35.0"}}\n' ;;
  get) printf '{"items":[]}\n' ;;
  *) exit 1 ;;
esac
`,
				"go": logCommand + `if [ "$1" = run ] && [ "$TEST_FAIL_STAGE" = verify ]; then exit 1; fi
`,
			})
			t.Setenv("TEST_COMMAND_LOG", filepath.Join(artifacts, "commands.log"))
			t.Setenv("TEST_RECORDING", filepath.Join(fixture.root, verificationRecording))
			t.Setenv("TEST_FAIL_STAGE", test.failStage)
			for _, variable := range []string{"EXAMPLE_VERSION", "FLOW", "E2E_FOCUS", "E2E_LABELS", "KIND_NODE_IMAGE"} {
				t.Setenv(variable, "caller-override")
			}
			opts := updateOptions{Root: fixture.root, Group: "example", BaseSHA: fixture.base, Artifacts: artifacts, RunnerTemp: temp, RunID: "1", RunAttempt: "2", RunURL: "https://example.com/run", Author: verificationAuthor, Repository: "example/repo"}
			expected := fixture.prepare(plan)
			var output, diagnostics bytes.Buffer
			err = recordPullRequest(t.Context(), opts, plan, head, executor{dir: fixture.root, env: os.Environ(), stdout: &output, stderr: &diagnostics})
			if test.want == "" && err != nil || test.want != "" && (err == nil || !strings.Contains(err.Error(), test.want)) {
				t.Fatalf("recordPullRequest() = %v, want %q\nstdout: %s\nstderr: %s", err, test.want, output.String(), diagnostics.String())
			}
			data, readErr := os.ReadFile(filepath.Join(artifacts, "candidate.json"))
			requireNoError(t, readErr)
			var recorded candidate
			requireNoError(t, json.Unmarshal(data, &recorded))
			if !reflect.DeepEqual(recorded, expected) {
				t.Fatalf("candidate evidence = %#v, want %#v", recorded, expected)
			}
			calls, readErr := os.ReadFile(filepath.Join(artifacts, "commands.log"))
			requireNoError(t, readErr)
			if !strings.Contains(string(calls), "kind delete cluster --name renovate-example-1-2\n") {
				t.Fatalf("temporary cluster was not deleted: %s", calls)
			}
			if test.failStage != "" && test.failStage != "cleanup" && test.failStage != "check" && !strings.Contains(string(calls), "kind export logs ") {
				t.Fatalf("failed recording did not collect diagnostics: %s", calls)
			}
			if (test.failStage == "" || test.failStage == "cleanup") && !strings.Contains(string(calls), "make verify-recordings test-replay") {
				t.Fatalf("recording did not reach replay before cleanup: %s", calls)
			}
			if _, err := os.Stat(filepath.Join(temp, "renovate-example-kubeconfig")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("temporary kubeconfig remains: %v", err)
			}
			got := fixture.git("-C", remote, "rev-parse", "refs/heads/"+plan.Branch)
			passed := test.want == ""
			if (got != head) != passed || strings.Contains(string(calls), "state=success") != passed {
				t.Fatalf("recording commit/status mismatch: remote head %s, calls %s", got, calls)
			}
			if !passed {
				if !strings.Contains(string(calls), "state=failure") {
					t.Fatalf("failed CI did not mark the draft head failed: %s", calls)
				}
				return
			}
			previous := -1
			for _, step := range []string{"make record-e2e", "go run ./cmd/verify-operator-update", "make verify-recordings test-replay", "kind delete cluster", "commit --allow-empty", "make check", "git push", "state=success"} {
				index := strings.Index(string(calls), step)
				if index <= previous {
					t.Fatalf("step %q missing or out of order: %s", step, calls)
				}
				previous = index
			}
			if got := fixture.git("ls-tree", "-r", "--name-only", got, "--", retired, retiredInPR); got != "" {
				t.Fatalf("published commit retained retired recordings: %s", got)
			}
			data, err = os.ReadFile(filepath.Join(fixture.root, verificationRecording))
			requireNoError(t, err)
			if !bytes.HasPrefix(data, []byte("# SPDX-License-Identifier: Apache-2.0\n")) {
				t.Fatalf("recording is missing its license header: %s", data)
			}
		})
	}
}

func TestOutputJSON(t *testing.T) {
	for _, test := range []struct {
		name, script, wantError string
		wantValue               int
	}{
		{"success", `printf '{"value":7}'`, "", 7},
		{"invalidJSON", `printf 'invalid'`, "decode sh output: invalid character 'i' looking for beginning of value", 0},
		{"commandFailure", `printf '{"value":7}'; printf 'failed\n' >&2; exit 2`, "sh: failed: exit status 2", 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			var value struct{ Value int }
			err := (executor{}).outputJSON(t.Context(), &value, "sh", "-c", test.script)
			if test.wantError == "" {
				requireNoError(t, err)
			} else if err == nil || err.Error() != test.wantError {
				t.Fatalf("outputJSON() error = %v, want %q", err, test.wantError)
			}
			if value.Value != test.wantValue {
				t.Fatalf("decoded value = %d, want %d", value.Value, test.wantValue)
			}
			switch test.name {
			case "invalidJSON":
				var syntax *json.SyntaxError
				if !errors.As(err, &syntax) {
					t.Fatalf("expected a JSON syntax error, got %v", err)
				}
			case "commandFailure":
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.ExitCode() != 2 {
					t.Fatalf("command error must retain exit status: %v", err)
				}
			}
		})
	}
}

func TestAutomationCommands(t *testing.T) {
	t.Setenv("GITHUB_ACTIONS", "")
	for _, test := range []struct {
		args []string
		want string
		code int
	}{
		{[]string{"matrix", "jobset"}, `["jobset"]`, 0},
		{[]string{"matrix"}, "usage:", 1},
		{[]string{"matrix", "../jobset"}, "unknown operator group", 1},
		{[]string{"run", "jobset"}, "CI environment", 1},
		{[]string{"run"}, "GitHub Actions", 1},
	} {
		var output bytes.Buffer
		if got := run(t.Context(), test.args, &output, &output, nil); got != test.code || !strings.Contains(output.String(), test.want) {
			t.Errorf("run(%v) = %d, %q; want %d and %q", test.args, got, &output, test.code, test.want)
		}
	}
}

func TestOptionsFromEnvironment(t *testing.T) {
	fixture := newVerificationFixture(t)
	t.Chdir(fixture.root)
	temp := t.TempDir()
	artifacts := filepath.Join(temp, "evidence")
	requireNoError(t, os.Mkdir(artifacts, 0o755))
	values := map[string]string{
		"GITHUB_ACTIONS":              "true",
		"E2E_UPDATE_GROUP":            "jobset",
		"E2E_UPDATE_BASE_BRANCH":      "main",
		"E2E_UPDATE_ARTIFACTS":        artifacts,
		"E2E_UPDATE_RUN_URL":          "https://github.com/example/workload-map/actions/runs/1",
		"GITHUB_RUN_ID":               "1",
		"GITHUB_RUN_ATTEMPT":          "2",
		"RUNNER_TEMP":                 temp,
		"GITHUB_REPOSITORY":           "example/workload-map",
		"RENOVATE_GIT_AUTHOR":         verificationAuthor,
		"E2E_OPERATOR_TRACKING_ISSUE": "https://github.com/example/workload-map/issues/1",
		"RENOVATE_TOKEN":              "test-token",
	}
	for key, value := range values {
		t.Setenv(key, value)
	}
	opts, err := optionsFromEnvironment(t.Context())
	requireNoError(t, err)
	if opts.Group != "jobset" || opts.Artifacts != artifacts || opts.Repository != "example/workload-map" {
		t.Fatalf("unexpected CI options: %+v", opts)
	}
	for key := range values {
		if key == "GITHUB_ACTIONS" {
			continue
		}
		t.Run("missing_"+key, func(t *testing.T) {
			t.Setenv(key, "")
			_, err := optionsFromEnvironment(t.Context())
			if err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("optionsFromEnvironment() = %v, want missing %s", err, key)
			}
		})
	}
}

func requireNoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
