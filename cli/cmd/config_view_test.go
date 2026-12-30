// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

// Each setting is listed with the value that applies and where it comes from. A
// rejected value is listed too, ahead of the error.
func TestConfigView(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	const (
		bothInFile = "output: wide\ncatalog-experimental-definitions: true\n"

		outputEnv       = "environment: KARTA_OUTPUT"
		experimentalEnv = "environment: KARTA_CATALOG_EXPERIMENTAL_DEFINITIONS"

		outputFlag       = "flag: --output"
		experimentalFlag = "flag: --catalog-experimental-definitions"
	)
	fromFile := "file: " + path

	for _, tc := range []struct {
		name string
		// file is the content of the config file; empty runs without one.
		file string
		// An empty variable counts as unset, so most cases leave these empty.
		envOutput       string
		envExperimental string
		flags           []string

		wantOutput       string
		wantExperimental string
		wantCode         int
		wantErr          string
	}{
		{
			name:             "defaults",
			wantOutput:       "table default",
			wantExperimental: "false default",
		},
		{
			name:             "config file",
			file:             bothInFile,
			wantOutput:       "wide " + fromFile,
			wantExperimental: "true " + fromFile,
		},
		{
			name:             "environment",
			envOutput:        "json",
			envExperimental:  "true",
			wantOutput:       "json " + outputEnv,
			wantExperimental: "true " + experimentalEnv,
		},
		{
			name:             "flags",
			flags:            []string{"-o", "yaml", "--catalog-experimental-definitions"},
			wantOutput:       "yaml " + outputFlag,
			wantExperimental: "true " + experimentalFlag,
		},
		{
			name:             "environment over config file",
			file:             bothInFile,
			envOutput:        "json",
			envExperimental:  "false",
			wantOutput:       "json " + outputEnv,
			wantExperimental: "false " + experimentalEnv,
		},
		{
			name:             "flags over config file",
			file:             bothInFile,
			flags:            []string{"-o", "yaml", "--catalog-experimental-definitions=false"},
			wantOutput:       "yaml " + outputFlag,
			wantExperimental: "false " + experimentalFlag,
		},
		{
			name:             "flags over environment, at their default values",
			envOutput:        "json",
			envExperimental:  "true",
			flags:            []string{"-o", "table", "--catalog-experimental-definitions=false"},
			wantOutput:       "table " + outputFlag,
			wantExperimental: "false " + experimentalFlag,
		},
		{
			name:             "one setting from each source",
			file:             bothInFile,
			envOutput:        "json",
			wantOutput:       "json " + outputEnv,
			wantExperimental: "true " + fromFile,
		},
		{
			name:             "key without a value in the config file",
			file:             "output:\ncatalog-experimental-definitions: true\n",
			wantOutput:       "table default",
			wantExperimental: "true " + fromFile,
		},
		{
			name:             "format only get renders, in the environment",
			envOutput:        "name",
			wantOutput:       "name " + outputEnv,
			wantExperimental: "false default",
		},
		{
			name:             "format only get renders, as a flag",
			flags:            []string{"-o", "name"},
			wantOutput:       "name " + outputFlag,
			wantExperimental: "false default",
		},
		{
			name:             "rejected output",
			envOutput:        "bogus",
			wantOutput:       "bogus " + outputEnv,
			wantExperimental: "false default",
			wantCode:         ExitUsage,
			wantErr:          "output: invalid value: must be one of table, wide, name, json, yaml",
		},
		{
			name:             "rejected output that does not apply",
			file:             "output: bogus\n",
			envOutput:        "json",
			wantOutput:       "json " + outputEnv,
			wantExperimental: "false default",
		},
		{
			name:             "output rejected for a trailing space",
			file:             "output: 'json '\n",
			wantOutput:       `"json " ` + fromFile,
			wantExperimental: "false default",
			wantCode:         ExitUsage,
			wantErr:          "output: invalid value",
		},
		{
			name:             "output rejected for a carriage return",
			envOutput:        "json\r",
			wantOutput:       `"json\r" ` + outputEnv,
			wantExperimental: "false default",
			wantCode:         ExitUsage,
			wantErr:          "output: invalid value",
		},
		{
			name:             "output rejected as empty",
			file:             "output: ''\n",
			wantOutput:       `"" ` + fromFile,
			wantExperimental: "false default",
			wantCode:         ExitUsage,
			wantErr:          "output: invalid value",
		},
		{
			name:             "rejected experimental definitions",
			envExperimental:  "maybe",
			wantOutput:       "table default",
			wantExperimental: "maybe " + experimentalEnv,
			wantCode:         ExitError,
			wantErr:          "'catalog-experimental-definitions' cannot parse value as 'bool'",
		},
		{
			name:             "unknown key in the config file",
			file:             "output: json\nformat: json\n",
			wantOutput:       "json " + fromFile,
			wantExperimental: "false default",
			wantCode:         ExitError,
			wantErr:          "invalid keys: format",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateConfig(t)
			t.Setenv("KARTA_OUTPUT", tc.envOutput)
			t.Setenv("KARTA_CATALOG_EXPERIMENTAL_DEFINITIONS", tc.envExperimental)
			flags := tc.flags
			if tc.file != "" {
				if err := os.WriteFile(path, []byte(tc.file), 0o600); err != nil {
					t.Fatal(err)
				}
				flags = append(flags, "--config", path)
			}

			out, errOut, code := runCmd(t, "config", append([]string{"view"}, flags...)...)
			want := []string{
				"KEY VALUE SOURCE",
				"output " + tc.wantOutput,
				"catalog-experimental-definitions " + tc.wantExperimental,
			}
			if got := tableCells(out); !slices.Equal(got, want) {
				t.Errorf("expected rows\n%s\ngot\n%s", strings.Join(want, "\n"), out)
			}
			if code != tc.wantCode {
				t.Errorf("expected exit %d, got %d\n%s", tc.wantCode, code, errOut)
			}
			if !strings.Contains(errOut, tc.wantErr) || (tc.wantErr == "") != (errOut == "") {
				t.Errorf("expected stderr %q, got %q", tc.wantErr, errOut)
			}
		})
	}
}

// The whole output, next to a kubeconfig that is not valid and a server that
// must not be called.
func TestConfigViewIsOffline(t *testing.T) {
	isolateConfig(t)
	t.Setenv("KARTA_OUTPUT", "json")
	t.Setenv("KARTA_CATALOG_EXPERIMENTAL_DEFINITIONS", "")
	t.Setenv("KUBECONFIG", writeManifest(t, "not a kubeconfig\n"))
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { requests.Add(1) }))
	t.Cleanup(server.Close)

	out, errOut, code := runCmd(t, "config", "view", "--server", server.URL)
	const want = `KEY                               VALUE  SOURCE
output                            json   environment: KARTA_OUTPUT
catalog-experimental-definitions  false  default
`
	if code != 0 || errOut != "" || out != want {
		t.Errorf("exit %d, stderr %q, stdout\n%s\nwant\n%s", code, errOut, out, want)
	}
	if n := requests.Load(); n != 0 {
		t.Errorf("expected no cluster requests, got %d", n)
	}
}

// A config file that cannot be read leaves nothing to list.
func TestConfigViewUnreadableFile(t *testing.T) {
	isolateConfig(t)
	for name, path := range map[string]string{
		"missing":   filepath.Join(t.TempDir(), "absent.yaml"),
		"malformed": writeManifest(t, "output: [\n"),
	} {
		out, errOut, code := runCmd(t, "config", "view", "--config", path)
		if code != ExitError || out != "" || !strings.Contains(errOut, path) {
			t.Errorf("%s: exit %d, stdout %q, stderr %q", name, code, out, errOut)
		}
	}
}

func TestConfigViewReportsAWriteFailure(t *testing.T) {
	isolateConfig(t)
	root := NewRootCommand()
	root.SetOut(failingWriter{})
	root.SetErr(io.Discard)
	root.SetArgs([]string{"config", "view"})
	if err := root.Execute(); !errors.Is(err, errWriteFailed) {
		t.Errorf("expected the write failure, got %v", err)
	}
}

func TestConfigWithoutView(t *testing.T) {
	isolateConfig(t)
	// The help has to stay in reach of someone with a bad config file.
	t.Setenv(configEnvVar, writeManifest(t, "output: bogus\n"))
	if out, errOut, code := runCmd(t, "config"); code != 0 || !strings.Contains(out, configViewShort) {
		t.Errorf("expected the help, got exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	for _, args := range [][]string{{"veiw"}, {"view", "output"}} {
		if out, errOut, code := runCmd(t, "config", args...); code != ExitUsage || out != "" {
			t.Errorf("%v: expected a usage error, got exit %d, stdout %q, stderr %q", args, code, out, errOut)
		}
	}
}

func TestCompleteConfig(t *testing.T) {
	if got, want := complete(t, "config", ""), []string{"view\t" + configViewShort}; !slices.Equal(got, want) {
		t.Errorf("expected %q, got %q", want, got)
	}
	// view takes no argument, so offering files would complete to a usage error.
	out, errOut, _ := runCmd(t, "__complete", "config", "view", "")
	if want := "Completion ended with directive: ShellCompDirectiveNoFileComp\n"; errOut != want {
		t.Errorf("expected %q, got %q\n%s", want, errOut, out)
	}
}

// A setting left out of configKeys gets no row, and its flag has no effect.
func TestConfigKeysCoverConfig(t *testing.T) {
	var keys []string
	for _, field := range reflect.VisibleFields(reflect.TypeFor[Config]()) {
		keys = append(keys, field.Tag.Get("mapstructure"))
	}
	if !slices.Equal(configKeys, keys) {
		t.Errorf("expected %q, got %q", keys, configKeys)
	}
}
