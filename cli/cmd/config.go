// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/viper"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
)

const (
	envPrefix      = "KARTA"
	configEnvVar   = envPrefix + "_CONFIG"
	configDirName  = ".karta"
	configFileName = "config.yaml"
)

type Config struct {
	Output                         string `mapstructure:"output" yaml:"output" json:"output"`
	CatalogExperimentalDefinitions bool   `mapstructure:"catalog-experimental-definitions" yaml:"catalog-experimental-definitions" json:"catalog-experimental-definitions"`
}

// configKeys are the keys of Config. Each one is also the name of its flag.
var configKeys = []string{flagOutput, flagCatalogExperimentalDefinitions}

// envKeyReplacer turns a config key into the environment variable name that
// follows envPrefix.
var envKeyReplacer = strings.NewReplacer("-", "_")

// config is the single source of truth set by PersistentPreRunE before each RunE.
var config *Config

// loadConfig builds a viper instance holding config file and environment values.
func loadConfig(flagPath string) (*viper.Viper, error) {
	v := viper.New()
	v.SetEnvPrefix(envPrefix)
	v.SetEnvKeyReplacer(envKeyReplacer)
	v.AutomaticEnv()

	path, explicit := configFilePath(flagPath)
	if path == "" {
		return v, nil
	}
	v.SetConfigFile(path)

	err := v.ReadInConfig()
	switch {
	case err == nil:
		return v, nil
	case errors.Is(err, os.ErrNotExist) && !explicit:
		// The default config file is optional; environment values still apply.
		return v, nil
	default:
		return nil, fmt.Errorf("config file %s: %w", path, err)
	}
}

// configFilePath returns the config file path and whether it was named explicitly.
func configFilePath(flagPath string) (path string, explicit bool) {
	if flagPath != "" {
		return flagPath, true
	}
	if env := os.Getenv(configEnvVar); env != "" {
		return env, true
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", false
	}
	return filepath.Join(home, configDirName, configFileName), false
}

// buildConfig loads config and env, binds pflags, and unmarshals into Config.
func buildConfig(cmd *cobra.Command) (*Config, error) {
	v, err := bindConfig(cmd)
	if err != nil {
		return nil, err
	}
	return decodeConfig(cmd, v)
}

// bindConfig loads config and env, and binds the flags cmd reads on top.
func bindConfig(cmd *cobra.Command) (*viper.Viper, error) {
	configPath, err := cmd.Root().PersistentFlags().GetString(flagConfig)
	if err != nil {
		return nil, err
	}
	v, err := loadConfig(configPath)
	if err != nil {
		return nil, err
	}

	for _, key := range configKeys {
		// A command registering its own -o shadows the root's, so bind the
		// flag it actually reads.
		if flag := cmd.Flags().Lookup(key); flag != nil {
			if err := v.BindPFlag(key, flag); err != nil {
				return nil, err
			}
		}
	}
	return v, nil
}

// decodeConfig unmarshals v into Config, and sets the flags cmd reads to match.
func decodeConfig(cmd *cobra.Command, v *viper.Viper) (*Config, error) {
	var cfg Config
	if err := v.UnmarshalExact(&cfg); err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}
	if output := cmd.Flags().Lookup(flagOutput); output != nil {
		// Reached for a value from config or the environment; the same value
		// given as a flag is rejected by pflag before this runs.
		if err := output.Value.Set(cfg.Output); err != nil {
			// A format some other command renders is a preference this one
			// cannot honour, not a mistake. Only an unknown format is an error.
			if !slices.Contains(NewOutputFlag(generator.OutputWide, generator.OutputName).Allowed(), cfg.Output) {
				return nil, usageError(cmd, fmt.Errorf("output: %w", err))
			}
		}
	}
	if experimental := cmd.Flags().Lookup(flagCatalogExperimentalDefinitions); experimental != nil {
		if err := experimental.Value.Set(strconv.FormatBool(cfg.CatalogExperimentalDefinitions)); err != nil {
			return nil, err
		}
	}
	return &cfg, nil
}
