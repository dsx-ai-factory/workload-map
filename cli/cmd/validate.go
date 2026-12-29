// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

const (
	validateUse   = "validate <FILE>"
	validateShort = "Check a Karta definition file before applying it"

	validateLong = `Check a Karta definition file before applying it to a cluster: schema shape,
required fields, and JQ expression validity. Give a path, or "-" to read the definition
from stdin.

Validation is static and fully local, so the command needs no cluster and no kubeconfig.
It reports whether the definition is well formed, not whether it maps a workload
correctly. The exit code is the machine interface: 0 when the definition is valid, 1 when
it is not, and 2 when the file cannot be read as YAML.

With -o json the report is one JSON object on stdout, for every outcome: the file
("stdin" for "-"), whether it is valid, the GVK of its root component when known, and
its findings, each with a message. A file that cannot be read or parsed is reported
with that error as its finding. Errors still go to stderr and the exit code is unchanged.
Only the flag selects JSON; an output format from the config file or KARTA_OUTPUT does not.`

	validateExample = `  # Validate before applying
  kli validate ./my-karta.yaml

  # In a pipeline
  cat my-karta.yaml | kli validate -

  # For an editor or CI
  kli validate ./my-karta.yaml -o json`
)

// validateReport is the -o json shape. Every field is always present, so a
// consumer can read it without checking which outcome produced it.
type validateReport struct {
	File     string            `json:"file"`
	Valid    bool              `json:"valid"`
	GVK      string            `json:"gvk"`
	Findings []validateFinding `json:"findings"`
}

// validateFinding is an object rather than a string so that fields such as a
// path can be added later without changing the type of findings.
type validateFinding struct {
	Message string `json:"message"`
}

func newValidateCommand() *cobra.Command {
	output := NewEnum("output", generator.OutputTable, generator.OutputTable, generator.OutputJSON)
	cmd := &cobra.Command{
		Use:     validateUse,
		Short:   validateShort,
		Long:    validateLong,
		Example: validateExample,
		Args:    usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			// A format from the config file or the environment is set on this
			// flag too, but it is meant for the commands that list workloads,
			// and honouring it would change the text existing scripts read.
			isJSON := cmd.Flags().Changed(flagOutput) && output.Get() == generator.OutputJSON
			out := cmd.OutOrStdout()
			report := validateReport{File: args[0], Findings: []validateFinding{}}
			if args[0] == "-" {
				report.File = "stdin"
			}
			writeJSON := func() error {
				return generator.RenderOne(out, generator.OutputJSON, report, nil)
			}

			var karta v1alpha1.Karta
			data, err := readDefinition(cmd, args[0])
			if err == nil {
				// UnmarshalStrict rejects an unknown field (a misspelled key) and a
				// duplicate mapping key, both of which plain Unmarshal drops silently.
				if parseErr := yaml.UnmarshalStrict(data, &karta); parseErr != nil {
					err = fmt.Errorf("parse %s: %w", report.File, parseErr)
				}
			}
			if err != nil {
				if isJSON {
					report.Findings = append(report.Findings, validateFinding{Message: err.Error()})
					if writeErr := writeJSON(); writeErr != nil {
						return writeErr
					}
				}
				return usageError(cmd, err)
			}

			gvk := catalog.RootKey(&karta)
			if !gvk.Empty() {
				report.GVK = definitions.FormatGVK(gvk)
			}
			verr := v1alpha1.NewKartaValidator(&karta).Validate()
			if verr == nil {
				report.Valid = true
				if isJSON {
					return writeJSON()
				}
				_, err = fmt.Fprintf(out, "OK: %s is a valid Karta definition (GVK: %s)\n",
					report.File, definitions.FormatGVK(gvk))
				return err
			}

			// The validator joins its findings, and a message can span lines (a
			// multi-line JQ expression), so the findings come from the joined
			// errors rather than from the lines of the text.
			findings := []error{verr}
			if joined, ok := verr.(interface{ Unwrap() []error }); ok {
				findings = joined.Unwrap()
			}
			for _, finding := range findings {
				report.Findings = append(report.Findings, validateFinding{Message: finding.Error()})
			}
			if isJSON {
				if writeErr := writeJSON(); writeErr != nil {
					return writeErr
				}
			} else {
				fmt.Fprintf(out, "INVALID: %s\n  %s\n", report.File, strings.ReplaceAll(verr.Error(), "\n", "\n  "))
			}
			return fmt.Errorf("%d finding(s) in %s", len(findings), report.File)
		},
	}
	cmd.Flags().VarP(output, flagOutput, "o",
		"Output format: one of "+strings.Join(output.Allowed(), ", "))
	cobra.CheckErr(cmd.RegisterFlagCompletionFunc(flagOutput,
		func(*cobra.Command, []string, string) ([]string, cobra.ShellCompDirective) {
			return output.Allowed(), cobra.ShellCompDirectiveNoFileComp
		}))
	return cmd
}

func readDefinition(cmd *cobra.Command, path string) ([]byte, error) {
	if path == "-" {
		data, err := io.ReadAll(cmd.InOrStdin())
		if err != nil {
			return nil, fmt.Errorf("read definition from stdin: %w", err)
		}
		return data, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read definition: %w", err)
	}
	return data, nil
}
