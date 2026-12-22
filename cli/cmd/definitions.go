// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"slices"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/genericclioptions"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
	v1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

const (
	flagGroup   = "group"
	flagKind    = "kind"
	flagVersion = "version"

	flagCatalogOnly = "catalog-only"
)

const (
	definitionsUse   = "definitions [NAME]"
	definitionsShort = "List the Karta definitions the CLI understands"

	definitionsLong = `List the Karta definitions the CLI understands, merging the built-in catalog
with the Karta definitions installed in the cluster. A cluster definition overrides a
catalog one describing the same workload type. The table lists both, and STATUS shows
which one the CLI selects: active, inactive when it is overridden or names no workload
type, or ambiguous when another definition from the same source covers the same type.
Definitions are not namespaced, and without cluster access the command still lists the
catalog definitions.

Give a NAME to address one definition, or use --group, and optionally --kind and
--version, to narrow the list to one workload type. The table is the human view; json
and yaml carry the definitions themselves, under an items key, and leave out the
catalog definitions a cluster definition overrides. A NAME addresses one definition, so
json and yaml emit it on its own instead, and the output applies and validates as it
stands.`

	definitionsExample = `  # Everything the CLI understands (catalog + cluster)
  kli definitions

  # One definition, by the name the list shows
  kli definitions kubeflow-org-pytorchjob-v1

  # Which definition covers JobSet?
  kli definitions --group jobset.x-k8s.io --kind JobSet

  # Only the built-in catalog, offline
  kli definitions --catalog-only

  # List every component instead of the first three
  kli definitions --component-limit 0

  # Dump them as YAML
  kli definitions -o yaml

  # One definition, straight into validate or kubectl
  kli definitions kubeflow-org-pytorchjob-v1 -o yaml | kli validate -`
)

const (
	usageGroup   = "Show the definitions covering this API group"
	usageKind    = "Show the definitions covering this kind; needs --" + flagGroup
	usageVersion = "Show the definitions covering this version; needs --" + flagKind

	usageCatalogOnly = "List only the built-in catalog definitions, without loading a kubeconfig or contacting the cluster"

	// defaultComponentLimit keeps a definition with many components to a row
	// that fits on one line.
	defaultComponentLimit = 3

	usageDefinitionsComponentLimit = "Maximum child components listed per definition after the root; " +
		"0 lists every component. Table output only"
)

// definitionRow is one row of the table. json and yaml emit the definitions
// themselves, so this never leaves the process and carries no tags.
type definitionRow struct {
	Name       string
	Kind       string
	APIVersion string
	Origin     string
	Status     string
	Components []string
}

// definitionFilter is the workload type --group, --kind and --version address.
type definitionFilter struct {
	group   string
	kind    string
	version string
	set     bool
}

// loadDefinitions is a variable so tests can supply a definition set.
var loadDefinitions = definitions.Load

// newDefinitionsCommand builds the "kli definitions" command. The client getter
// is a parameter so a test can inject a fake without mutating package state.
func newDefinitionsCommand(rcg genericclioptions.RESTClientGetter) *cobra.Command {
	var group, kind, version string
	var componentLimit int
	var catalogOnly bool
	var noHeaders bool
	var (
		output *Enum[generator.Output]
		filter definitionFilter
	)

	cmd := &cobra.Command{
		Use:     definitionsUse,
		Short:   definitionsShort,
		Long:    definitionsLong,
		Example: definitionsExample,
		Args:    usageArgs(cobra.MaximumNArgs(1)),
		// One NAME addresses one definition, and a NAME cannot be combined with
		// the type filters, so only a first argument without them is completed.
		ValidArgsFunction: func(cmd *cobra.Command, args []string, toComplete string) ([]string, cobra.ShellCompDirective) {
			if len(args) > 0 || cmd.Flags().Changed(flagGroup) || cmd.Flags().Changed(flagKind) ||
				cmd.Flags().Changed(flagVersion) {
				return nil, cobra.ShellCompDirectiveNoFileComp
			}
			return completeDefinitionNames(cmd, toComplete), cobra.ShellCompDirectiveNoFileComp
		},
		PreRunE: func(cmd *cobra.Command, args []string) error {
			if componentLimit < 0 {
				return usageError(cmd, fmt.Errorf("--%s must not be negative", flagComponentLimit))
			}
			var err error
			filter, err = definitionFilterFrom(cmd, args, group, kind, version)
			return err
		},
		RunE: func(cmd *cobra.Command, args []string) (err error) {
			resolver, warnings, err := readDefinitions(cmd, catalogOnly, func() genericclioptions.RESTClientGetter {
				return rcg
			})
			if err != nil {
				return err
			}
			// Warnings go out last, after the table and before main reports any
			// error, so a long table cannot scroll them out of view.
			defer func() {
				if writeErr := printWarnings(cmd.ErrOrStderr(), warningMessages(warnings)); err == nil {
					err = writeErr
				}
			}()

			// The table shows every entry, overridden catalog definitions included.
			// json and yaml keep to the definitions a lookup can select, so applying
			// the output never installs a second claimant for a workload type.
			entries := resolver.ListAll()
			matches := resolver.List()
			switch {
			case len(args) == 1:
				def, err := resolver.ByName(args[0])
				if err != nil {
					return fmt.Errorf(
						`no Karta definition named %q. Run "kli definitions" to see what is available`,
						args[0])
				}
				matches = []definitions.Definition{def}
				entries = slices.DeleteFunc(entries, func(e definitions.Definition) bool { return e.Karta != def.Karta })

			case filter.set:
				if matches = filter.narrow(matches); len(matches) == 0 {
					return fmt.Errorf(
						`no Karta definition covers %q. Run "kli definitions" to see what is available`,
						filter.String())
				}
				entries = slices.DeleteFunc(entries, func(e definitions.Definition) bool { return !filter.covers(e) })
			}

			kartas := make([]*v1alpha1.Karta, 0, len(matches))
			for _, def := range matches {
				kartas = append(kartas, def.Karta)
			}
			table := func(out io.Writer) error {
				return renderDefinitions(out, cmd.ErrOrStderr(), definitionRows(entries), componentLimit, output.Get() == generator.OutputWide, noHeaders)
			}
			return generator.Render(cmd.OutOrStdout(), output.Get(), kartas, len(args) == 1, table)
		},
	}

	output = withOutput(cmd, cmd.Flags(), generator.OutputWide)
	cmd.Flags().StringVar(&group, flagGroup, "", usageGroup)
	cmd.Flags().StringVar(&kind, flagKind, "", usageKind)
	cmd.Flags().StringVar(&version, flagVersion, "", usageVersion)
	cmd.Flags().IntVar(&componentLimit, flagComponentLimit, defaultComponentLimit, usageDefinitionsComponentLimit)
	cmd.Flags().BoolVar(&catalogOnly, flagCatalogOnly, false, usageCatalogOnly)
	withReadTimeout(cmd)
	withNoHeaders(cmd.Flags(), &noHeaders)
	for _, flag := range []string{flagGroup, flagKind, flagVersion} {
		cobra.CheckErr(cmd.RegisterFlagCompletionFunc(flag,
			func(cmd *cobra.Command, args []string, prefix string) ([]string, cobra.ShellCompDirective) {
				return completeDefinitionFilter(cmd, args, flag, prefix), cobra.ShellCompDirectiveNoFileComp
			}))
	}

	return cmd
}

func loadDefinitionsForCommand(cmd *cobra.Command, access genericclioptions.RESTClientGetter) (*definitions.Resolver, []definitions.Warning) {
	return loadDefinitions(cmd.Context(), access, isExperimentalEnabled(cmd))
}

// readDefinitions is for commands whose only cluster read is the definitions
// lookup. Live workloads share their timer with subsequent reads instead.
func readDefinitions(
	cmd *cobra.Command, catalogOnly bool, access func() genericclioptions.RESTClientGetter,
) (*definitions.Resolver, []definitions.Warning, error) {
	if catalogOnly {
		return definitions.LoadCatalog(isExperimentalEnabled(cmd)), nil, nil
	}
	ctx, cancel := readContext(cmd)
	defer cancel()
	resolver, warnings := loadDefinitions(ctx, access(), isExperimentalEnabled(cmd))
	// A command deadline must not turn into a successful catalog fallback.
	return resolver, warnings, context.Cause(ctx)
}

// definitionFilterFrom rejects a combination that addresses nothing: a kind
// outside a group would match across unrelated APIs, and a NAME addresses the
// same definition the flags do.
func definitionFilterFrom(cmd *cobra.Command, args []string, group, kind, version string) (definitionFilter, error) {
	groupSet := cmd.Flags().Changed(flagGroup)
	kindSet := cmd.Flags().Changed(flagKind)
	versionSet := cmd.Flags().Changed(flagVersion)

	var err error
	switch {
	case len(args) == 1 && groupSet:
		err = fmt.Errorf("a NAME and --%s address the same definition; give one or the other", flagGroup)
	case kindSet && !groupSet:
		err = fmt.Errorf("--%s needs --%s, for example --%s kubeflow.org --%s PyTorchJob",
			flagKind, flagGroup, flagGroup, flagKind)
	case versionSet && !kindSet:
		err = fmt.Errorf("--%s needs --%s, for example --%s kubeflow.org --%s PyTorchJob --%s v1",
			flagVersion, flagKind, flagGroup, flagKind, flagVersion)
	case kindSet && kind == "":
		err = fmt.Errorf("--%s needs a value, for example --%s PyTorchJob", flagKind, flagKind)
	case versionSet && version == "":
		err = fmt.Errorf("--%s needs a value, for example --%s v1", flagVersion, flagVersion)
	}
	if err != nil {
		return definitionFilter{}, usageError(cmd, err)
	}
	return definitionFilter{group: group, kind: kind, version: version, set: groupSet}, nil
}

// narrow returns every definition the filter covers. One kind can be covered at
// several versions, so a filter stopping short of one matches them all.
func (f definitionFilter) narrow(defs []definitions.Definition) []definitions.Definition {
	out := make([]definitions.Definition, 0, len(defs))
	for _, def := range defs {
		if f.covers(def) {
			out = append(out, def)
		}
	}
	return out
}

// covers reports whether def describes the workload type the filter addresses.
func (f definitionFilter) covers(def definitions.Definition) bool {
	gvk := catalog.RootKey(def.Karta)
	switch {
	case gvk.Version == "" || gvk.Kind == "":
		// Names no workload type, so no filter covers it.
		return false
	case gvk.Group != f.group:
		return false
	case f.kind != "" && !strings.EqualFold(gvk.Kind, f.kind):
		return false
	case f.version != "" && gvk.Version != f.version:
		return false
	}
	return true
}

// String renders the filter the way the CLI renders a GVK, trimmed to the
// segments given.
func (f definitionFilter) String() string {
	switch {
	case f.version != "":
		return definitions.FormatGVK(schema.GroupVersionKind{Group: f.group, Version: f.version, Kind: f.kind})
	case f.kind != "" && f.group == "":
		// The core group is the empty string, which would leave a bare "/".
		return f.kind
	case f.kind != "":
		return f.group + "/" + f.kind
	default:
		return f.group
	}
}

// definitionRows projects entries into rows sorted by name. Resolver.ListAll
// sorts by GVK, so display order is set here.
func definitionRows(entries []definitions.Definition) []definitionRow {
	rows := make([]definitionRow, 0, len(entries))
	for _, def := range entries {
		structure := def.Karta.Spec.StructureDefinition
		components := make([]string, 0, len(structure.ChildComponents)+1)
		components = append(components, structure.RootComponent.Name)
		for _, child := range structure.ChildComponents {
			components = append(components, child.Name)
		}
		gvk := catalog.RootKey(def.Karta)
		rows = append(rows, definitionRow{
			Name:       def.Karta.Name,
			Kind:       gvk.Kind,
			APIVersion: schema.GroupVersion{Group: gvk.Group, Version: gvk.Version}.String(),
			Origin:     string(def.Origin),
			Status:     string(def.Status),
			Components: components,
		})
	}
	// A cluster definition can reuse the name of the catalog one it overrides,
	// so origin breaks the tie and keeps the order stable.
	slices.SortFunc(rows, func(a, b definitionRow) int {
		return cmp.Or(strings.Compare(a.Name, b.Name), strings.Compare(a.Origin, b.Origin))
	})
	return rows
}

// renderDefinitions writes the table, with the APIVERSION column when wide is
// set and without the header row when noHeaders is set. The empty note goes to
// errOut so stdout stays parseable.
func renderDefinitions(out, errOut io.Writer, rows []definitionRow, componentLimit int, wide, noHeaders bool) error {
	if len(rows) == 0 {
		fmt.Fprintln(errOut, "No Karta definitions found.")
		return nil
	}
	w := tabwriter.NewWriter(out, 0, 8, 2, ' ', 0)
	switch {
	case noHeaders:
	case wide:
		fmt.Fprintln(w, "NAME\tKIND\tAPIVERSION\tORIGIN\tSTATUS\tCOMPONENTS")
	default:
		fmt.Fprintln(w, "NAME\tKIND\tORIGIN\tSTATUS\tCOMPONENTS")
	}
	for _, row := range rows {
		// Still listed, so its author can see the one they wrote.
		kind := row.Kind
		if kind == "" {
			kind = "<none>"
		}
		if wide {
			apiVersion := row.APIVersion
			if apiVersion == "" {
				apiVersion = "<none>"
			}
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\n",
				row.Name, kind, apiVersion, row.Origin, row.Status, componentsCell(row.Components, componentLimit))
		} else {
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n",
				row.Name, kind, row.Origin, row.Status, componentsCell(row.Components, componentLimit))
		}
	}
	if err := w.Flush(); err != nil {
		return fmt.Errorf("write definitions table: %w", err)
	}
	return nil
}

// componentsCell lists the root and at most limit children. The root only
// repeats the kind, so it does not count toward the limit; zero lists them all.
func componentsCell(components []string, limit int) string {
	if limit == 0 || len(components) <= limit+1 {
		return strings.Join(components, ", ")
	}
	hidden := len(components) - 1 - limit
	return fmt.Sprintf("%s, +%d more", strings.Join(components[:limit+1], ", "), hidden)
}
