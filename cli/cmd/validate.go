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
it is not, and 2 when the file cannot be read as YAML or holds more than one document.`

	validateExample = `  # Validate before applying
  kli validate ./my-karta.yaml

  # In a pipeline
  cat my-karta.yaml | kli validate -`
)

// yamlLineBreak matches everything the YAML parsers count as one line break.
var yamlLineBreak = regexp.MustCompile("\r\n|[\r\n\u0085\u2028\u2029]")

func newValidateCommand() *cobra.Command {
	return &cobra.Command{
		Use:     validateUse,
		Short:   validateShort,
		Long:    validateLong,
		Example: validateExample,
		Args:    usageArgs(cobra.ExactArgs(1)),
		PreRunE: func(cmd *cobra.Command, _ []string) error {
			if cmd.Flags().Changed(flagOutput) {
				return usageError(cmd, fmt.Errorf("--%s is not supported by %s",
					flagOutput, cmd.CommandPath()))
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			name, data, err := readDefinition(cmd, args[0])
			if err != nil {
				return usageError(cmd, err)
			}

			data, err = blankLeadingEmptyDocuments(data)
			if err != nil {
				return usageError(cmd, fmt.Errorf("parse %s: %w", name, err))
			}

			var karta v1alpha1.Karta
			// UnmarshalStrict rejects an unknown field (a misspelled key) and a
			// duplicate mapping key, both of which plain Unmarshal drops silently.
			if err := yaml.UnmarshalStrict(data, &karta); err != nil {
				return usageError(cmd, fmt.Errorf("parse %s: %w", name, err))
			}
			if err := requireSingleDocument(data); err != nil {
				return usageError(cmd, fmt.Errorf("%s %w", name, err))
			}

			out := cmd.OutOrStdout()
			if verr := v1alpha1.NewKartaValidator(&karta).Validate(); verr != nil {
				report := verr.Error()
				fmt.Fprintf(out, "INVALID: %s\n  %s\n", name,
					strings.ReplaceAll(report, "\n", "\n  "))
				return fmt.Errorf("%d finding(s) in %s",
					strings.Count(report, "\n")+1, name)
			}

			_, err = fmt.Fprintf(out, "OK: %s is a valid Karta definition (GVK: %s)\n",
				name, definitions.FormatGVK(catalog.RootKey(&karta)))
			return err
		},
	}
}

func readDefinition(cmd *cobra.Command, path string) (string, []byte, error) {
	if path == "-" {
		data, err := io.ReadAll(cmd.InOrStdin())
		if err != nil {
			return "", nil, fmt.Errorf("read definition from stdin: %w", err)
		}
		return "stdin", data, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", nil, fmt.Errorf("read definition: %w", err)
	}
	return path, data, nil
}

// blankLeadingEmptyDocuments blanks out the documents without content that come before
// the first one with content, since the strict parse reads only the first document.
// Keeping their line breaks keeps the line numbers in parse errors.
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
		case isEmptyDocument(&document):
			continue
		case !skipped:
			return data, nil
		}

		linesBefore := document.Content[0].Line - 1
		breaks := yamlLineBreak.FindAllIndex(data, linesBefore)
		contentStart := breaks[len(breaks)-1][1]
		return append(bytes.Repeat([]byte("\n"), linesBefore), data[contentStart:]...), nil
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

		if isEmptyDocument(&document) {
			continue
		}
		if found {
			return errMultipleDocuments
		}
		found = true
	}
}

// isEmptyDocument reports whether a document has no content. An explicit null is content.
func isEmptyDocument(document *yamlv3.Node) bool {
	content := document.Content[0]
	return content.Tag == "!!null" && content.Value == "" && content.Style&yamlv3.TaggedStyle == 0
}
