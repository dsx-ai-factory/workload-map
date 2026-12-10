// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestVerifyTrackingIssue(t *testing.T) {
	const url = "https://github.com/example/repo/issues/1"
	installTestCommands(t, map[string]string{"gh": "#!/bin/sh\nprintf '%s' \"$TEST_ISSUE\"\n"})
	for _, tc := range []struct {
		url, issue string
		valid      bool
	}{
		{url, `{"state":"OPEN","repository":{"visibility":"PUBLIC"}}`, true},
		{url, `{"state":"CLOSED","repository":{"visibility":"PUBLIC"}}`, false},
		{url, `{"state":"OPEN","repository":{"visibility":"PRIVATE"}}`, false},
		{url, `{}`, false}, // A URL for a pull request has no Issue fields.
		{url, `invalid`, false},
		{"https://example.com/issues/1", `{"state":"OPEN","repository":{"visibility":"PUBLIC"}}`, false},
	} {
		t.Setenv("TEST_ISSUE", tc.issue)
		if err := verifyTrackingIssue(t.Context(), tc.url, executor{env: os.Environ()}); (err == nil) != tc.valid {
			t.Errorf("verifyTrackingIssue(%q, %s) = %v", tc.url, tc.issue, err)
		}
	}
}

func TestPublicationGuards(t *testing.T) {
	for _, tc := range []struct{ scenario, want string }{
		{"concurrentUpdate", "git: exit status"}, {"dirtyValidation", "validation changed"}, {"unexpectedParent", "directly on the fetched PR head"},
	} {
		t.Run(tc.scenario, func(t *testing.T) {
			f, plan := candidateFixture(t)
			head := f.git("rev-parse", "HEAD")
			remote := f.addOrigin()
			ref := "refs/heads/" + plan.Branch
			f.git("push", "origin", head+":"+ref)
			f.git("commit", "--allow-empty", "-m", "signed-off recording")
			want := head
			switch tc.scenario {
			case "concurrentUpdate":
				f.git("-C", remote, "update-ref", ref, f.base, head)
				want = f.base
			case "dirtyValidation":
				f.write("unexpected.txt", "validation generated a file")
			case "unexpectedParent":
				f.git("commit", "--allow-empty", "-m", "concurrent local commit")
			}
			installTestCommands(t, map[string]string{"gh": "#!/bin/sh\nexit 0\n"})
			cmd := executor{dir: f.root, env: os.Environ(), stdout: io.Discard, stderr: io.Discard}
			if err := publishRecordings(t.Context(), updateOptions{}, plan.Branch, head, cmd); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("publishRecordings() = %v, want %q", err, tc.want)
			}
			if got := f.git("-C", remote, "rev-parse", ref); got != want {
				t.Fatalf("remote SHA = %s, want %s", got, want)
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
	for _, tc := range []struct {
		state                                 string
		draft, failUndo, wantRecord, wantUndo bool
	}{
		{"SUCCESS", true, false, false, false},
		{"SUCCESS", false, false, false, false},
		{"", true, false, true, false},
		{"", false, false, true, true},
		{"FAILURE", false, true, false, true},
	} {
		log := filepath.Join(t.TempDir(), "calls")
		t.Setenv("CALLS", log)
		t.Setenv("FAIL_UNDO", strconv.FormatBool(tc.failUndo))
		installTestCommands(t, map[string]string{"gh": `#!/bin/sh
echo "$*" >> "$CALLS"
[ "$1 $2" != "pr ready" ] || [ "$FAIL_UNDO" = false ]
`})
		pr := updatePR{RecordingState: tc.state, IsDraft: tc.draft, URL: "https://github.com/example/repo/pull/1"}
		needed, err := needsRecording(t.Context(), updateOptions{}, pr, executor{env: os.Environ()})
		calls, _ := os.ReadFile(log)
		if needed != tc.wantRecord || (err != nil) != tc.failUndo || strings.Contains(string(calls), "pr ready --undo") != tc.wantUndo ||
			strings.Contains(string(calls), "state=failure") != tc.failUndo {
			t.Errorf("needsRecording(%+v) = %v, %v; gh calls: %s", tc, needed, err, calls)
		}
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
	var toolPins strings.Builder
	for _, key := range []string{"KIND_VERSION", "KUBECTL_VERSION", "HELM_VERSION"} {
		t.Setenv(key, "v1")
		fmt.Fprintf(&toolPins, "%s=\"${%s:-v1}\"\n", key, key)
	}
	for _, tc := range []struct{ fail, want string }{
		{"", ""}, {"make e2e-up", "install.log"}, {"make record-e2e", "recording.log"},
		{"wrong proof", "verification.log"}, {"missing proof", "verification.log"}, {"make verify-recordings", "replay.log"},
		{"kind delete", "clean recording environment"}, {"cleanup rewrites fixture", "changed after verification"}, {"make check", "make-check.log"},
	} {
		t.Run(tc.fail, func(t *testing.T) {
			f := newVerificationFixture(t)
			plan := examplePlan()
			f.write(".gitignore", "hack/e2e/operators/.installed-versions-*\n")
			f.write(pinsPath, toolPins.String()+verificationBefore)
			retired := filepath.Join(filepath.Dir(verificationRecording), "retired.yaml")
			f.write(retired, verificationBytes)
			f.base = f.commit()
			f.write(pinsPath, toolPins.String()+verificationAfter)
			oldFlow := filepath.Join(filepath.Dir(verificationRecording), "old-pr-flow.yaml")
			f.write(oldFlow, verificationBytes)
			head := f.commit()
			remote := f.addOrigin()
			ref := "refs/heads/" + plan.Branch
			f.git("push", "origin", head+":"+ref)

			temp := t.TempDir()
			opts := updateOptions{Root: f.root, Group: plan.Group, BaseSHA: f.base, Artifacts: temp, RunnerTemp: temp,
				RunID: "1", RunAttempt: "2", RunURL: "https://example.com/run", Author: verificationAuthor, Repository: "example/repo"}
			t.Setenv("TRACE", filepath.Join(temp, "trace"))
			t.Setenv("FAIL", tc.fail)
			t.Setenv("RECORDING", filepath.Join(f.root, verificationRecording))
			for _, key := range []string{"EXAMPLE_VERSION", "FLOW", "E2E_FOCUS", "E2E_LABELS", "KIND_NODE_IMAGE", "GITHUB_TOKEN", "GH_TOKEN", "RENOVATE_TOKEN"} {
				t.Setenv(key, "caller-override")
			}
			const stub = `#!/bin/sh
set -eu
step="${0##*/} $1"
echo "$step $*" >> "$TRACE"
if [ "$step" = 'kind delete' ] || [ "$step" = 'make check' ]; then git rev-parse HEAD >> "$TRACE"; fi
[ "$step" != "$FAIL" ] || exit 1
if [ "$step" = "kind delete" ] && [ "$FAIL" = "cleanup rewrites fixture" ]; then
  echo "changed during cleanup" >> "$RECORDING"
fi
case "$step" in
  'make e2e-up')
    test -z "${EXAMPLE_VERSION:-}${FLOW:-}${E2E_FOCUS:-}${E2E_LABELS:-}${KIND_NODE_IMAGE:-}"
    test -z "${GITHUB_TOKEN:-}${GH_TOKEN:-}${RENOVATE_TOKEN:-}"
    touch "$KUBECONFIG"; mkdir -p hack/e2e/operators
    echo example=v0.2.0 > "hack/e2e/operators/.installed-versions-$CLUSTER_NAME" ;;
  'gh api') case "$*" in *state=success*) git ls-remote --heads origin >> "$TRACE";; esac ;;
  'go test')
    if [ "$FAIL" != "missing proof" ]; then echo "$E2E_VERIFY_FLOWS" > "$E2E_FLOW_PROOF_DIR/expected.json"; fi ;;
  'make record-e2e')
    mkdir -p "$(dirname "$RECORDING")"; echo 'schemaVersion: 1' > "$RECORDING"
    label=$E2E_VERIFY_FLOWS
    if [ "$FAIL" = "wrong proof" ]; then label=unexpected; fi
    echo "$label" > "$E2E_FLOW_PROOF_DIR/recorded.json" ;;
  'kubectl version') echo '{"serverVersion":{"gitVersion":"v1.35.0"}}' ;;
  'kubectl get') echo '{"items":[]}' ;;
esac
`
			installTestCommands(t, map[string]string{"gh": stub, "go": stub, "make": stub, "kind": stub, "kubectl": stub})
			var output bytes.Buffer
			err := recordPullRequest(t.Context(), opts, plan, head, executor{dir: f.root, env: os.Environ(), stdout: &output, stderr: &output})
			if (err == nil) != (tc.want == "") || err != nil && !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("recordPullRequest() = %v, want %q\n%s", err, tc.want, &output)
			}
			var recorded candidate
			data, err := os.ReadFile(filepath.Join(temp, "candidate.json"))
			requireNoError(t, err)
			requireNoError(t, json.Unmarshal(data, &recorded))
			if recorded.Base != f.base || recorded.Pins["EXAMPLE_VERSION"] != (pinChange{"v0.1.0", "v0.2.0"}) {
				t.Fatalf("wrong candidate evidence: %+v", recorded)
			}
			data, err = os.ReadFile(os.Getenv("TRACE"))
			requireNoError(t, err)
			trace := string(data)
			if !strings.Contains(trace, "delete cluster --name renovate-example-1-2\n"+head) {
				t.Fatalf("cleanup did not run on the candidate head: %s", trace)
			}
			if _, err := os.Stat(filepath.Join(temp, "renovate-example-kubeconfig")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("kubeconfig cleanup: %v", err)
			}
			got := f.git("-C", remote, "rev-parse", ref)
			if tc.want != "" {
				if got != head || !strings.Contains(trace, "state=failure") || strings.Contains(trace, "state=success") {
					t.Fatalf("failed recording changed remote or status: %s\n%s", got, trace)
				}
				if tc.fail != "make check" && tc.fail != "kind delete" && tc.fail != "cleanup rewrites fixture" && !strings.Contains(trace, "kind export") {
					t.Fatalf("missing cluster diagnostics: %s", trace)
				}
				return
			}
			previous := -1
			for _, step := range []string{"go test", "make record-e2e", "make verify-recordings", "kind delete", "make check", "state=success"} {
				index := strings.Index(trace, step)
				if index <= previous {
					t.Fatalf("%s missing or out of order: %s", step, trace)
				}
				previous = index
			}
			if got == head || !strings.Contains(trace, "check VERSION=0.0.0-main-"+f.base[:7]+"\n"+got) || !strings.Contains(trace, "/statuses/"+got+" ") || !strings.Contains(trace, got+"\t"+ref+"\n") {
				t.Fatalf("published SHA %s differs from presubmit or status SHA: %s", got, trace)
			}
			if body := f.git("show", "-s", "--format=%an <%ae>%n%B", got); !strings.HasPrefix(body, opts.Author+"\n") || !strings.Contains(body, "Signed-off-by: "+opts.Author) || !strings.Contains(body, opts.RunURL) {
				t.Fatalf("unexpected bot recording attribution: %s", body)
			}
			if files := f.git("ls-tree", "-r", "--name-only", got, "--", retired, oldFlow, verificationRecording); files != verificationRecording {
				t.Fatalf("published recording paths: %s", files)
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
	artifacts := filepath.Join(temp, "operator-evidence")
	values := map[string]string{
		"GITHUB_ACTIONS":              "true",
		"E2E_UPDATE_GROUP":            "jobset",
		"E2E_UPDATE_BASE_BRANCH":      "main",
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
