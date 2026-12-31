// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"k8s.io/cli-runtime/pkg/genericclioptions"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog/kartas"
)

var errWriteFailed = errors.New("write failed")

// failingWriter stands in for a closed or full stderr. It returns a sentinel so
// a test can assert the failure is wrapped rather than replaced.
type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errWriteFailed }

// Loading degrades to the catalog with a note rather than failing, so the note
// is the only thing telling a reader their cluster definitions were not read.
func TestWarningMessagesReachTheReader(t *testing.T) {
	var out bytes.Buffer

	messages := warningMessages([]definitions.Warning{
		{Reason: definitions.ReasonNoCRD, Message: "the Karta CRD is not installed"},
		{Reason: definitions.ReasonCollision, Message: "two definitions claim JobSet"},
	})
	if err := printWarnings(&out, messages); err != nil {
		t.Fatalf("print warnings: %v", err)
	}

	want := "warning: the Karta CRD is not installed\nwarning: two definitions claim JobSet\n"
	if out.String() != want {
		t.Errorf("expected %q, got %q", want, out.String())
	}
}

// A command with nothing to report must stay silent, not emit a bare prefix.
func TestPrintWarningsWritesNothingForNone(t *testing.T) {
	var out bytes.Buffer

	if err := printWarnings(&out, warningMessages(nil)); err != nil {
		t.Fatalf("print warnings: %v", err)
	}
	if out.Len() != 0 {
		t.Errorf("expected no output, got %q", out.String())
	}
}

// The messages share the printer with a command's own diagnostics, which are
// already plain strings, so both go through one path.
func TestPrintWarningsTakesPlainMessages(t *testing.T) {
	var out bytes.Buffer

	if err := printWarnings(&out, []string{"JobSet is not installed in this cluster"}); err != nil {
		t.Fatalf("print warnings: %v", err)
	}
	if !strings.HasPrefix(out.String(), "warning: JobSet") {
		t.Errorf("unexpected output: %q", out.String())
	}
}

// withoutLoadWarnings serves the catalog definitions with no load warning, so a
// command that succeeds prints no warning at all.
func withoutLoadWarnings(t *testing.T) {
	t.Helper()

	restore := loadDefinitions
	loadDefinitions = func(context.Context, genericclioptions.RESTClientGetter, bool) (*definitions.Resolver, []definitions.Warning) {
		return definitions.New([]*v1alpha1.Karta{kartas.Jobset()}, nil), nil
	}
	t.Cleanup(func() { loadDefinitions = restore })
}

// warningCommands are the commands that print warnings, each with a cluster
// that lets it succeed.
var warningCommands = []struct {
	name    string
	args    []string
	cluster func(t *testing.T)
}{
	{"get", []string{"get", "jobset"}, func(t *testing.T) { fakeCluster(t, jobSet("preprocess", 3)) }},
	{"describe", []string{"describe", "jobset/preprocess"}, func(t *testing.T) {
		describeCluster(t, jobSet("preprocess", 1), etlPod("preprocess-etl-0", "ml-team/preprocess", "node-01", true))
	}},
	{"definitions", []string{"definitions"}, func(*testing.T) {}},
}

const loadWarning = "the Karta CRD is not installed"

// A script that sets the flag stops on a partial result. The output and the
// warning stay as they are, so only the exit code tells the two runs apart.
func TestWarningsAsErrorsFailsACommandThatWarns(t *testing.T) {
	for _, command := range warningCommands {
		t.Run(command.name, func(t *testing.T) {
			command.cluster(t)
			withLoadWarning(t, loadWarning)

			wantOut, wantErrOut, code := runCmd(t, command.args[0], command.args[1:]...)
			if code != 0 {
				t.Fatalf("expected exit 0 without the flag, got %d\n%s", code, wantErrOut)
			}

			out, errOut, code := runCmd(t, command.args[0], append(command.args[1:], "--warnings-as-errors")...)
			if code != ExitError {
				t.Fatalf("expected exit %d, got %d\n%s", ExitError, code, errOut)
			}
			if out != wantOut {
				t.Errorf("expected the same stdout as without the flag\nwant %q\ngot  %q", wantOut, out)
			}
			if got := strings.Count(errOut, "warning: "+loadWarning); got != 1 {
				t.Errorf("expected the warning once, got %d\n%s", got, errOut)
			}
			if !strings.HasPrefix(errOut, wantErrOut) {
				t.Errorf("expected the stderr of the run without the flag first\nwant prefix %q\ngot %q", wantErrOut, errOut)
			}
			if !strings.Contains(errOut, "error: 1 warning(s) reported with --warnings-as-errors") {
				t.Errorf("expected the error to name the flag\n%s", errOut)
			}
		})
	}
}

func TestWarningsAsErrorsKeepsASuccessWithoutWarnings(t *testing.T) {
	for _, command := range warningCommands {
		t.Run(command.name, func(t *testing.T) {
			command.cluster(t)
			withoutLoadWarnings(t)

			_, errOut, code := runCmd(t, command.args[0], append(command.args[1:], "--warnings-as-errors")...)
			if code != 0 {
				t.Errorf("expected exit 0, got %d\n%s", code, errOut)
			}
			if errOut != "" {
				t.Errorf("expected no stderr, got %q", errOut)
			}
		})
	}
}

// The flag changes only a run that would succeed. A failure keeps its own exit
// code and message, so the warning never masks the reason the command failed.
func TestWarningsAsErrorsKeepsTheExitCodeOfAFailure(t *testing.T) {
	for _, tc := range []struct {
		name    string
		args    []string
		cluster func(t *testing.T)
	}{
		{"get of a type no definition covers", []string{"get", "flinkdeployment"}, func(t *testing.T) { fakeCluster(t) }},
		{"describe of a missing workload", []string{"describe", "jobset/absent"}, func(t *testing.T) { describeCluster(t) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.cluster(t)
			withLoadWarning(t, loadWarning)

			_, wantErrOut, wantCode := runCmd(t, tc.args[0], tc.args[1:]...)
			if wantCode == 0 || wantCode == ExitError {
				t.Fatalf("expected a failure with its own exit code, got %d\n%s", wantCode, wantErrOut)
			}
			if !strings.Contains(wantErrOut, "warning: "+loadWarning) {
				t.Fatalf("expected the failure to print the warning too\n%s", wantErrOut)
			}

			_, errOut, code := runCmd(t, tc.args[0], append(tc.args[1:], "--warnings-as-errors")...)
			if code != wantCode {
				t.Errorf("expected exit %d, got %d\n%s", wantCode, code, errOut)
			}
			if errOut != wantErrOut {
				t.Errorf("expected the same stderr as without the flag\nwant %q\ngot  %q", wantErrOut, errOut)
			}
		})
	}
}

// A closed pipe must surface, not be swallowed into a silent success.
func TestPrintWarningsReportsAWriteFailure(t *testing.T) {
	err := printWarnings(failingWriter{}, []string{"anything"})
	if err == nil {
		t.Fatal("expected an error")
	}
	if !errors.Is(err, errWriteFailed) {
		t.Errorf("expected the write failure to be wrapped, got %v", err)
	}
}
