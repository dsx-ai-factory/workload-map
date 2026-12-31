// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/spf13/cobra"
	yamlv3 "go.yaml.in/yaml/v3"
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
from stdin. The input must hold exactly one definition.

Validation is static and fully local, so the command needs no cluster and no kubeconfig.
It reports whether the definition is well formed, not whether it maps a workload
correctly. The exit code is the machine interface: 0 when the definition is valid, 1 when
it is not, and 2 when the file cannot be read as YAML or holds more than one document.

With -o json the report is one JSON object on stdout, for every outcome: the file
("stdin" for "-"), whether it is valid, the GVK of its root component when known, and
its findings, each with a message. A file that cannot be read or parsed, or that holds
more than one document, is reported with that error as its finding. Errors still go to
stderr and the exit code is unchanged. Only the flag selects JSON; an output format from
the config file or KARTA_OUTPUT does not.`

	validateExample = `  # Validate before applying
  kli validate ./my-karta.yaml

  # In a pipeline
  cat my-karta.yaml | kli validate -

  # For an editor or CI
  kli validate ./my-karta.yaml -o json`
)

// yamlLineBreak matches everything the YAML parsers count as one line break.
var yamlLineBreak = regexp.MustCompile("\r\n|[\r\n\u0085\u2028\u2029]")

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
				if data, err = blankLeadingEmptyDocuments(data); err != nil {
					err = fmt.Errorf("parse %s: %w", report.File, err)
				}
			}
			if err == nil {
				// UnmarshalStrict rejects an unknown field (a misspelled key) and a
				// duplicate mapping key, both of which plain Unmarshal drops silently.
				if err = yaml.UnmarshalStrict(data, &karta); err != nil {
					err = fmt.Errorf("parse %s: %w", report.File, err)
				} else if err = requireSingleDocument(data); err != nil {
					err = fmt.Errorf("%s %w", report.File, err)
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

// blankLeadingEmptyDocuments blanks out the documents without content that come before
// the first one with content, since the strict parse reads only the first document.
// Keeping their line breaks keeps the line numbers in parse errors. The comments and
// directives of the document with content stay, so the strict parse still checks them.
func blankLeadingEmptyDocuments(data []byte) ([]byte, error) {
	// Lines cannot be found by byte in UTF-16, which YAML also allows.
	if !utf8.Valid(data) {
		return data, nil
	}

	decoder := yamlv3.NewDecoder(bytes.NewReader(data))
	for skipped := false; ; skipped = true {
		var document yamlv3.Node
		err := decoder.Decode(&document)
		switch {
		case errors.Is(err, io.EOF):
			return data, nil
		case err != nil && skipped:
			return nil, err
		case err != nil:
			return data, nil // The strict parse reports it.
		case isEmptyDocument(data, &document):
			continue
		case !skipped:
			return data, nil
		}

		// A document starts at its first directive, or at its separator without one.
		blank := bytes.Repeat([]byte("\n"), document.Line-1)
		return append(blank, data[lineStart(data, document.Line):]...), nil
	}
}

var errMultipleDocuments = errors.New(
	"holds more than one YAML document; validate checks one definition")

// requireSingleDocument rejects any content after the first document. The caller has
// already parsed that one, so whatever fails to decode here comes after it. Documents
// without content do not count.
func requireSingleDocument(data []byte) error {
	decoder := yamlv3.NewDecoder(bytes.NewReader(data))
	found := false
	for {
		var document yamlv3.Node
		err := decoder.Decode(&document)
		switch {
		case errors.Is(err, io.EOF):
			return nil
		case err != nil:
			return errMultipleDocuments
		}

		if isEmptyDocument(data, &document) {
			continue
		}
		if found {
			return errMultipleDocuments
		}
		found = true
	}
}

// isEmptyDocument reports whether a document has no content. An explicit null is content,
// and so is a tag or an anchor without a value.
func isEmptyDocument(data []byte, document *yamlv3.Node) bool {
	content := document.Content[0]
	return content.Tag == "!!null" && content.Value == "" && content.Anchor == "" &&
		content.Style&yamlv3.TaggedStyle == 0 && !isBareTag(data, content)
}

// isBareTag reports whether a node without a value was written as "!". The parser drops
// that tag, so only the input tells it apart from no content at all.
func isBareTag(data []byte, node *yamlv3.Node) bool {
	line := bytes.TrimPrefix(data[lineStart(data, node.Line):], []byte("\ufeff"))
	for range node.Column - 1 {
		_, size := utf8.DecodeRune(line)
		line = line[size:]
	}
	return bytes.HasPrefix(line, []byte("!"))
}

// lineStart returns the offset at which a line starts, counting lines from 1.
func lineStart(data []byte, line int) int {
	breaks := yamlLineBreak.FindAllIndex(data, line-1)
	if len(breaks) == 0 {
		return 0
	}
	return breaks[len(breaks)-1][1]
}
