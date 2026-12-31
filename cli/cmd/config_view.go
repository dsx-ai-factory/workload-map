// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"text/tabwriter"
	"unicode"

	"github.com/spf13/cobra"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
)

const (
	configUse   = "config"
	configShort = "Inspect the CLI configuration"

	configViewUse   = "view"
	configViewShort = "Show each setting, its value, and where the value comes from"

	configViewLong = `Show each kli setting with the value that applies, as written, and where it comes from:
a flag, an environment variable, the config file, or the default. A flag overrides the
environment, and the environment overrides the config file. An empty variable counts as
unset.

The output is always a table: --output is one of the settings it shows. The command needs
no cluster and does not read the kubeconfig.

A value from the environment or the config file that kli rejects still has its row, and
the command then fails with the same error as kli get.`

	configViewExample = `  # Which output format applies, and what sets it?
  kli config view

  # Check a config file before using it
  kli config view --config ./config.yaml`
)

// newConfigCommand builds the "kli config" command group.
func newConfigCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   configUse,
		Short: configShort,
		// Without a RunE, Cobra answers an unknown subcommand with the help
		// and exit 0.
		Args: usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
		// Replaces the root's, which rejects a bad value before view can show
		// where it comes from.
		PersistentPreRunE: func(*cobra.Command, []string) error { return nil },
	}
	cmd.AddCommand(newConfigViewCommand())
	return cmd
}

// newConfigViewCommand builds the "kli config view" command: one row per setting.
func newConfigViewCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:               configViewUse,
		Short:             configViewShort,
		Long:              configViewLong,
		Example:           configViewExample,
		Args:              usageArgs(cobra.NoArgs),
		ValidArgsFunction: cobra.NoFileCompletions,
		RunE: func(cmd *cobra.Command, _ []string) error {
			v, err := bindConfig(cmd)
			if err != nil {
				return err
			}

			w := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 8, 2, ' ', 0)
			fmt.Fprintln(w, "KEY\tVALUE\tSOURCE")
			for _, key := range configKeys {
				value := fmt.Sprint(v.Get(key))
				// A stray space or carriage return gets a value rejected, and
				// would not show in the table without the quotes.
				if value == "" || strings.ContainsFunc(value, func(r rune) bool { return r == ' ' || !unicode.IsPrint(r) }) {
					value = strconv.Quote(value)
				}

				// Viper does not report which source it read, so this repeats
				// its order, in which an empty variable counts as unset.
				envVar := envPrefix + "_" + strings.ToUpper(envKeyReplacer.Replace(key))
				source := "default"
				switch {
				case cmd.Flags().Changed(key):
					source = "flag: --" + key
				case os.Getenv(envVar) != "":
					source = "environment: " + envVar
				case v.InConfig(key):
					source = "file: " + v.ConfigFileUsed()
				}
				fmt.Fprintf(w, "%s\t%s\t%s\n", key, value, source)
			}
			if err := w.Flush(); err != nil {
				return fmt.Errorf("write config table: %w", err)
			}

			// Checked last, so the rows show where a rejected value comes from.
			_, err = decodeConfig(cmd, v)
			return err
		},
	}
	// The root's -o leaves out a format only get renders, which is still a
	// valid setting.
	withOutput(cmd, cmd.Flags(), generator.OutputWide, generator.OutputName)
	return cmd
}
