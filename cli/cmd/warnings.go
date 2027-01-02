// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"errors"
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
)

var errWarnings = errors.New("warning(s) reported")

// reportWarnings prints the warnings of a command after its output and returns
// the result of the command. With --warnings-as-errors, a command that would
// otherwise succeed fails when it printed a warning, so a script can stop on a
// partial result. A failure that the command already has keeps its own message
// and exit code.
func reportWarnings(cmd *cobra.Command, messages []string, err error) error {
	if writeErr := printWarnings(cmd.ErrOrStderr(), messages); err == nil {
		err = writeErr
	}
	if err != nil || len(messages) == 0 {
		return err
	}
	if asErrors, _ := cmd.Flags().GetBool(flagWarningsAsErrors); asErrors {
		return fmt.Errorf("%d %w with --%s", len(messages), errWarnings, flagWarningsAsErrors)
	}
	return nil
}

// printWarnings writes each message with a warning: prefix. Callers pass stderr,
// so a diagnostic never lands in the machine-readable output on stdout.
func printWarnings(out io.Writer, messages []string) error {
	for _, message := range messages {
		if _, err := fmt.Fprintf(out, "warning: %s\n", message); err != nil {
			return fmt.Errorf("write warning: %w", err)
		}
	}
	return nil
}

// warningMessages drops the Reason from each warning. It is there for a caller
// that branches on the kind of failure; one that only prints them wants the
// message alone.
func warningMessages(warnings []definitions.Warning) []string {
	messages := make([]string, 0, len(warnings))
	for _, warning := range warnings {
		messages = append(messages, warning.Message)
	}
	return messages
}
