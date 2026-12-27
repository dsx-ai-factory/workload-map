// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/spf13/cobra"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

const (
	flagPhase     = "phase"
	flagSelector  = "selector"
	flagChunkSize = "chunk-size"
	flagAllTypes  = "all-types"
	flagSortBy    = "sort-by"

	usagePhase     = "Filter by normalized phase; repeatable, and applied after resolution so it does not reduce API cost. One of "
	usageSelector  = "Label selector on the workload root, kubectl syntax"
	usageChunkSize = "API list page size; 0 lists without paging. Bounds per-request pressure, not total memory or time to first row"
	usageAllTypes  = "List the top-level workloads of every type a Karta definition covers, instead of naming a TYPE"
	usageSortBy    = "Row order: age is newest first, name is alphabetical. One of "

	// defaultChunkSize follows the kubectl convention for list page size.
	defaultChunkSize = 500

	getUse   = "get (TYPE[/NAME] [NAME] | --all-types)"
	getShort = "List workloads of a type, or of every type"

	getLong = `List workloads with a normalized phase, read through the Karta definition that
covers each type.

Type matching is lenient: case-insensitive, singular or plural, and kubectl short names
all resolve.

--all-types lists the top-level workloads of every covered type; the table adds a TYPE column.

The phase comes from the workload spec, so no pods are listed. -o wide adds the ORIGIN
of the resolving definition; the component breakdown, requested GPUs and a NODES column
arrive with the describe command.

-o name prints one TYPE/NAME line per workload, which get and describe accept back.`

	getExample = `  # All JobSets in the current namespace
  kli get jobset

  # Failed JobSets
  kli get jobset --phase Failed

  # Degraded or failed JobSets matching a selector, as JSON
  kli get jobset --phase Degraded --phase Failed -l team=nlp -o json

  # Every running workload in the namespace, whatever its type
  kli get --all-types --phase Running

  # Describe every failed JobSet
  kli get jobset --phase Failed -o name | while IFS= read -r w; do kli describe "$w"; done

  # JobSets in alphabetical order
  kli get jobset --sort-by name`
)

// sortKey orders the rows of a listing.
type sortKey string

const (
	sortByAge  sortKey = "age"
	sortByName sortKey = "name"
)

// newDynamicClient is a variable so tests can inject a fake cluster.
var newDynamicClient = func(rcg genericclioptions.RESTClientGetter) (dynamic.Interface, error) {
	cfg, err := RESTConfig(rcg)
	if err != nil {
		return nil, err
	}
	// Set per-config: a global handler would land in machine-readable stderr.
	cfg.WarningHandler = rest.NoWarnings{}

	client, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes dynamic client: %w", err)
	}
	return client, nil
}

// newMetadataClient is a variable so tests can inject a fake cluster. Owner
// walks read through it, since they need object metadata alone.
var newMetadataClient = func(rcg genericclioptions.RESTClientGetter) (metadata.Interface, error) {
	cfg, err := RESTConfig(rcg)
	if err != nil {
		return nil, err
	}
	cfg.WarningHandler = rest.NoWarnings{}

	client, err := metadata.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes metadata client: %w", err)
	}
	return client, nil
}

// getOptions holds the resolved inputs for one run of the get command.
type getOptions struct {
	typeToken string
	name      string
	phases    []string
	selector  string
	chunkSize int64
	allTypes  bool
	noHeaders bool
	sortBy    sortKey
}

// newGetCommand builds the "kli get" command: one row per workload root.
func newGetCommand() *cobra.Command {
	opts := &getOptions{}
	var (
		output *Enum[generator.Output]
		phase  *EnumSlice[string]
		sortBy = NewEnum("sort", sortByAge, sortByAge, sortByName)
	)

	cmd := &cobra.Command{
		Use:     getUse,
		Short:   getShort,
		Long:    getLong,
		Example: getExample,
		// Flags are parsed before arguments are checked, so --all-types is set here.
		Args: usageArgs(func(cmd *cobra.Command, args []string) error {
			switch {
			case opts.allTypes && len(args) > 0:
				return fmt.Errorf("--%s cannot be combined with a TYPE", flagAllTypes)
			case opts.allTypes:
				return nil
			case len(args) == 0:
				return fmt.Errorf("a TYPE is required, or --%s", flagAllTypes)
			}
			if err := cobra.RangeArgs(1, 2)(cmd, args); err != nil {
				return err
			}
			return parseArgs(opts, args)
		}),
		ValidArgsFunction: func(cmd *cobra.Command, args []string, toComplete string) ([]string, cobra.ShellCompDirective) {
			// --all-types takes no TYPE, so offering one would complete to a usage error.
			if opts.allTypes {
				return nil, cobra.ShellCompDirectiveNoFileComp
			}
			return completeWorkloads(cmd, args, toComplete)
		},
		PreRunE: func(cmd *cobra.Command, _ []string) error {
			opts.phases = phase.Get()
			opts.sortBy = sortBy.Get()
			return validateOptions(cmd, opts)
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runGet(cmd, opts, output.Get())
		},
	}

	output = withOutput(cmd, cmd.Flags(), generator.OutputWide, generator.OutputName)
	phase = withPhase(cmd, cmd.Flags())
	cmd.Flags().StringVarP(&opts.selector, flagSelector, "l", "", usageSelector)
	cmd.Flags().Int64Var(&opts.chunkSize, flagChunkSize, defaultChunkSize, usageChunkSize)
	cmd.Flags().BoolVar(&opts.allTypes, flagAllTypes, false, usageAllTypes)
	withReadTimeout(cmd)
	withNoHeaders(cmd.Flags(), &opts.noHeaders)
	cmd.Flags().Var(sortBy, flagSortBy, usageSortBy+strings.Join(sortBy.Allowed(), ", "))
	cobra.CheckErr(cmd.RegisterFlagCompletionFunc(flagSortBy,
		func(*cobra.Command, []string, string) ([]string, cobra.ShellCompDirective) {
			return sortBy.Allowed(), cobra.ShellCompDirectiveNoFileComp
		}))

	return cmd
}

// validateOptions rejects the flag values and combinations the command cannot act on.
func validateOptions(cmd *cobra.Command, opts *getOptions) error {
	if opts.chunkSize < 0 {
		return usageError(cmd, fmt.Errorf("--%s must not be negative", flagChunkSize))
	}
	if _, err := labels.Parse(opts.selector); err != nil {
		return usageError(cmd, fmt.Errorf("--%s: %w", flagSelector, err))
	}
	if opts.selector != "" && opts.name != "" {
		return usageError(cmd, fmt.Errorf("--%s cannot be combined with a NAME", flagSelector))
	}
	return nil
}

// parseArgs accepts the three kubectl argument forms: TYPE, TYPE/NAME, and
// TYPE NAME. The count is already bounded by cobra.RangeArgs, so only the shape
// of the arguments is checked here.
func parseArgs(opts *getOptions, args []string) error {
	var qualified bool
	opts.typeToken, opts.name, qualified = strings.Cut(args[0], "/")
	if qualified && opts.name == "" {
		return fmt.Errorf("NAME is empty in %q", args[0])
	}
	if len(args) == 2 {
		if opts.name != "" {
			return fmt.Errorf("NAME given twice: as %q and as %q", args[0], args[1])
		}
		if args[1] == "" {
			return fmt.Errorf("NAME is empty")
		}
		opts.name = args[1]
	}
	if strings.Contains(opts.name, "/") {
		return fmt.Errorf("NAME must not contain %q: %q", "/", opts.name)
	}
	if opts.typeToken == "" {
		return fmt.Errorf("TYPE is empty in %q", args[0])
	}
	return nil
}

func runGet(cmd *cobra.Command, opts *getOptions, format generator.Output) (err error) {
	ctx, cancel := readContext(cmd)
	defer cancel()

	// Warnings go out last, after the rows and before main reports any error, so
	// a long table cannot scroll them out of view.
	var warnings []string
	defer func() {
		if writeErr := printWarnings(cmd.ErrOrStderr(), warnings); err == nil {
			err = writeErr
		}
	}()

	var look lookup
	look, warnings, err = resolveLookup(ctx, cmd, opts)
	if cause := context.Cause(ctx); cause != nil {
		return cause
	}
	if err != nil {
		return err
	}

	var (
		views        []workload.View
		searched     = look.namespace
		listWarnings []string
		typeOf       func(workload.View) string
	)
	if opts.allTypes {
		views, listWarnings, err = collectAllTypes(ctx, look, opts)
		typeOf = typeColumn(look.resolver)
	} else {
		views, searched, listWarnings, err = collect(ctx, look.dyn, look.mapper, look.definition, look.namespace, opts)
	}
	if cause := context.Cause(ctx); cause != nil {
		return cause
	}
	warnings = append(warnings, listWarnings...)
	if err != nil {
		return err
	}

	sortViews(views, opts.sortBy)

	if format == generator.OutputName {
		return printNames(cmd.OutOrStdout(), views)
	}
	return generator.RenderWorkloads(cmd.OutOrStdout(), cmd.ErrOrStderr(), views, generator.Options{
		Output:    format,
		ByName:    opts.name != "",
		Namespace: searched,
		// An empty namespace means the type is cluster-scoped, so the search
		// spanned the cluster.
		AllNamespaces: searched == "",
		TypeOf:        typeOf,
		NoHeaders:     opts.noHeaders,
	})
}

// printNames writes one TYPE/NAME token per view. An empty result writes
// nothing, so a script receives no identifiers.
func printNames(out io.Writer, views []workload.View) error {
	for _, view := range views {
		if _, err := fmt.Fprintf(out, "%s/%s\n", nameType(view), view.Name); err != nil {
			return fmt.Errorf("write names: %w", err)
		}
	}
	return nil
}

// nameType renders a view's type in a form get and describe resolve to exactly
// one definition. A core kind stays bare: kind.version. would end in a dot.
func nameType(view workload.View) string {
	gvk := schema.FromAPIVersionAndKind(view.APIVersion, view.Kind)
	if gvk.Group == "" {
		return strings.ToLower(gvk.Kind)
	}
	return qualifiedToken(gvk)
}

// sortViews orders views by key. Age is newest first, so a freshly submitted
// workload is at the top, and a missing creation time reads as the oldest and
// sorts last. Remaining ties fall back to kind, name, namespace and API
// version, so the order does not depend on the order the cluster listed them.
func sortViews(views []workload.View, key sortKey) {
	slices.SortStableFunc(views, func(a, b workload.View) int {
		switch key {
		case sortByName:
			if c := strings.Compare(a.Name, b.Name); c != 0 {
				return c
			}
		default:
			if c := b.CreatedAt.Compare(a.CreatedAt); c != 0 {
				return c
			}
		}
		return cmp.Or(
			strings.Compare(a.Kind, b.Kind),
			strings.Compare(a.Name, b.Name),
			strings.Compare(a.Namespace, b.Namespace),
			strings.Compare(a.APIVersion, b.APIVersion),
		)
	})
}

// lookup is everything get and describe settle before they read the cluster:
// where to look, how to reach it, and which definition covers the type asked for.
type lookup struct {
	namespace string
	dyn       dynamic.Interface
	metadata  metadata.Interface
	mapper    meta.RESTMapper
	resolver  *definitions.Resolver
	// definition is unset under --all-types, which names no type.
	definition definitions.Definition
	// failedGroups holds the API groups discovery could not read, by group,
	// and is read under --all-types only.
	failedGroups map[string]error
}

// resolveLookup runs the prologue both commands share. The definition-loading
// warnings come back with every error after loading, so a cluster whose
// definitions failed to load still says why.
func resolveLookup(ctx context.Context, cmd *cobra.Command, opts *getOptions) (lookup, []string, error) {
	access := clusterAccess()

	namespace, _, err := ResolvedNamespace(access)
	if err != nil {
		return lookup{}, nil, fmt.Errorf("resolve namespace: %w", err)
	}

	resolver, loadWarnings := loadDefinitions(ctx, access, isExperimentalEnabled(cmd))
	if err := context.Cause(ctx); err != nil {
		return lookup{}, nil, err
	}
	warnings := warningMessages(loadWarnings)
	if len(resolver.List()) == 0 {
		return lookup{}, warnings, exitError{code: ExitNotFound, err: errNoDefinitions}
	}

	mapper, err := access.ToRESTMapper()
	if err != nil {
		return lookup{}, warnings, fmt.Errorf("kubernetes discovery: %w", err)
	}
	dyn, err := newDynamicClient(access)
	if err != nil {
		return lookup{}, warnings, err
	}
	metadataClient, err := newMetadataClient(access)
	if err != nil {
		return lookup{}, warnings, err
	}

	look := lookup{namespace: namespace, dyn: dyn, metadata: metadataClient, mapper: mapper, resolver: resolver}
	if opts.allTypes {
		look.failedGroups, err = failedGroups(ctx, access)
		if err != nil {
			return lookup{}, warnings, err
		}
		return look, warnings, nil
	}

	look.definition, err = resolveTarget(ctx, opts, resolver, mapper)
	if err != nil {
		return lookup{}, warnings, err
	}
	return look, warnings, nil
}

// resolveTarget maps the requested type to the definition that covers it.
func resolveTarget(
	ctx context.Context,
	opts *getOptions,
	resolver *definitions.Resolver,
	mapper meta.RESTMapper,
) (definitions.Definition, error) {
	// Discovery resolves short names, plurals and qualified forms. A dotted
	// token has two readings, and ParseResourceArg leaves the choice to callers.
	qualified, groupResource := schema.ParseResourceArg(strings.ToLower(opts.typeToken))
	candidates := []schema.GroupVersionResource{groupResource.WithVersion("")}
	if qualified != nil {
		candidates = append([]schema.GroupVersionResource{*qualified}, candidates...)
	}
	for _, candidate := range candidates {
		def, ok, err := resolveVia(ctx, mapper, resolver, candidate)
		if err != nil {
			return definitions.Definition{}, err
		}
		if ok {
			return def, nil
		}
	}

	// Without discovery only an exact Kind matches, but a type whose CRD is
	// absent must still resolve, including the qualified form suggested below.
	switch matches := matchDefinitions(resolver, opts.typeToken); len(matches) {
	case 0:
		return definitions.Definition{}, noDefinitionForType(opts.typeToken)
	case 1:
		return matches[0], nil
	default:
		return definitions.Definition{}, exitError{code: ExitUsage,
			err: ambiguous(opts.typeToken, matches)}
	}
}

// ambiguous explains a type token several definitions claim. Identical root
// GVKs cannot be retried with a qualified token, so those name the definitions.
func ambiguous(token string, matches []definitions.Definition) error {
	tokens := make([]string, 0, len(matches))
	for _, match := range matches {
		tokens = append(tokens, qualifiedToken(catalog.RootKey(match.Karta)))
	}
	slices.Sort(tokens)
	if distinct := slices.Compact(slices.Clone(tokens)); len(distinct) > 1 {
		return fmt.Errorf("%q matches more than one Karta definition, retry with one of: %s",
			token, strings.Join(distinct, ", "))
	}

	names := make([]string, 0, len(matches))
	for _, match := range matches {
		names = append(names, fmt.Sprintf("%q", match.Karta.Name))
	}
	slices.Sort(names)
	return fmt.Errorf("%d Karta definitions claim %s: %s; remove one from the cluster",
		len(names), tokens[0], strings.Join(names, ", "))
}

// qualifiedToken renders the kind.version.group form that names one definition
// unambiguously.
func qualifiedToken(gvk schema.GroupVersionKind) string {
	return fmt.Sprintf("%s.%s.%s", strings.ToLower(gvk.Kind), gvk.Version, gvk.Group)
}

// matchDefinitions matches a type token against the definitions themselves,
// narrowing by group and version when the token carries them.
func matchDefinitions(resolver *definitions.Resolver, token string) []definitions.Definition {
	qualified, groupKind := schema.ParseKindArg(token)

	matches := resolver.ByRootKind(groupKind.Kind)
	if groupKind.Group == "" {
		return matches
	}

	narrowed := make([]definitions.Definition, 0, len(matches))
	for _, match := range matches {
		switch gvk := catalog.RootKey(match.Karta); {
		case qualified != nil && strings.EqualFold(gvk.Group, qualified.Group) &&
			strings.EqualFold(gvk.Version, qualified.Version):
			narrowed = append(narrowed, match)
		case strings.EqualFold(gvk.Group, groupKind.Group):
			narrowed = append(narrowed, match)
		}
	}
	return narrowed
}

// resolveVia turns a partial resource into a kind and looks it up. A miss lets
// the caller try the next reading; a collision must not fall through.
func resolveVia(
	ctx context.Context,
	mapper meta.RESTMapper,
	resolver *definitions.Resolver,
	gvr schema.GroupVersionResource,
) (definitions.Definition, bool, error) {
	gvk, err := meta.ToRESTMapperWithContext(mapper).KindForWithContext(ctx, gvr)
	switch {
	case err == nil:
	case meta.IsNoMatchError(err), meta.IsAmbiguousError(err):
		return definitions.Definition{}, false, nil
	default:
		// Discovery failing is not the same as the type being unknown, and
		// reporting it as unknown would depend on how the type was spelled.
		return definitions.Definition{}, false, fmt.Errorf("discover %q: %w", gvr.Resource, err)
	}

	def, err := resolver.Resolve(gvk)
	switch {
	case err == nil:
		return def, true, nil
	case errors.Is(err, definitions.ErrAmbiguous):
		return definitions.Definition{}, false, exitError{code: ExitUsage, err: err}
	default:
		return definitions.Definition{}, false, nil
	}
}

// collect lists the target type and resolves every object into a view. A single
// object that fails to resolve degrades to a warning; the listing itself does not.
func collect(
	ctx context.Context,
	dyn dynamic.Interface,
	mapper meta.RESTMapper,
	def definitions.Definition,
	namespace string,
	opts *getOptions,
) (views []workload.View, searched string, warnings []string, err error) {
	gvk := catalog.RootKey(def.Karta)

	mapping, err := meta.ToRESTMapperWithContext(mapper).RESTMappingWithContext(ctx, gvk.GroupKind(), gvk.Version)
	switch {
	case meta.IsNoMatchError(err) && opts.name != "":
		// The type is absent, so the named workload cannot exist: the caller
		// needs the same "no such workload" fallback as a plain miss.
		return nil, namespace, nil, exitError{code: ExitWorkloadNotFound,
			err: fmt.Errorf("%s is not installed in this cluster", gvk.Kind)}
	case meta.IsNoMatchError(err):
		// No object of this type can exist, so an empty result is the answer.
		return nil, namespace,
			[]string{fmt.Sprintf("%s is not installed in this cluster", gvk.Kind)}, nil
	case err != nil:
		// Discovery failed, so reporting this type as "not installed" would be
		// misleading.
		return nil, namespace, nil, fmt.Errorf("discover %s: %w", gvk.Kind, err)
	}

	// A cluster-scoped root is searched cluster-wide, so the namespace must drop
	// out of the diagnostics too.
	if mapping.Scope.Name() == meta.RESTScopeNameRoot {
		namespace = ""
	}

	objects, err := list(ctx, dyn, mapping, namespace, opts)
	switch {
	case err == nil:
	case apierrors.IsNotFound(err) && opts.name != "":
		return nil, namespace, nil, exitError{code: ExitWorkloadNotFound,
			err: fmt.Errorf("%s %q not found%s", gvk.Kind, opts.name, inNamespace(namespace))}
	case opts.name != "":
		return nil, namespace, nil, exitError{code: ExitError,
			err: fmt.Errorf("get %s %q: %w", gvk.Kind, opts.name, err)}
	case apierrors.IsForbidden(err):
		// Being denied is not an empty result: the caller cannot be told either
		// way, so it must not read as "no workloads found".
		return nil, namespace, nil, exitError{code: ExitError,
			err: fmt.Errorf("not allowed to list %s: %w", gvk.Kind, err)}
	default:
		return nil, namespace, nil, fmt.Errorf("list %s: %w", gvk.Kind, err)
	}

	var results workloadResolutions
	for i := range objects {
		if err := ctx.Err(); err != nil {
			return nil, namespace, nil, err
		}
		results.resolve(ctx, &objects[i], def, opts.phases)
	}
	views, warnings, err = results.result()
	return views, namespace, warnings, err
}

// Track resolutions before phase filtering so filtered workloads do not count
// as failures.
type workloadResolutions struct {
	views    []workload.View
	failures []string
	resolved int
}

func (r *workloadResolutions) resolve(
	ctx context.Context, object *unstructured.Unstructured, def definitions.Definition, phases []string,
) bool {
	view, err := workload.Resolve(ctx, object, def)
	if err != nil {
		r.failures = append(r.failures, fmt.Sprintf("could not resolve %s/%s: %v",
			object.GetKind(), object.GetName(), err))
		return false
	}
	r.resolved++
	if !matchesPhase(view, phases) {
		return false
	}
	r.views = append(r.views, *view)
	return true
}

func (r *workloadResolutions) result() ([]workload.View, []string, error) {
	if len(r.failures) == 0 {
		return r.views, nil, nil
	}
	if r.resolved == 0 {
		return nil, r.failures, fmt.Errorf("could not resolve any of the %d listed workloads", len(r.failures))
	}
	warnings := append(r.failures, fmt.Sprintf("workload results are incomplete: %d of %d could not be resolved",
		len(r.failures), r.resolved+len(r.failures)))
	return r.views, warnings, nil
}

// list reads one type, following continuation tokens. A named request is a Get,
// so a missing name is NotFound rather than an empty list.
func list(
	ctx context.Context,
	dyn dynamic.Interface,
	mapping *meta.RESTMapping,
	namespace string,
	opts *getOptions,
) ([]unstructured.Unstructured, error) {
	client := dyn.Resource(mapping.Resource).Namespace(namespace)

	if opts.name != "" {
		object, err := client.Get(ctx, opts.name, metav1.GetOptions{})
		if err != nil {
			return nil, err
		}
		return []unstructured.Unstructured{*object}, nil
	}

	var objects []unstructured.Unstructured
	options := metav1.ListOptions{Limit: opts.chunkSize, LabelSelector: opts.selector}
	for {
		page, err := client.List(ctx, options)
		if err != nil {
			return nil, err
		}
		objects = append(objects, page.Items...)

		options.Continue = page.GetContinue()
		if options.Continue == "" {
			return objects, nil
		}
	}
}

// inNamespace renders the namespace clause, which a cluster-wide search omits.
func inNamespace(namespace string) string {
	if namespace == "" {
		return ""
	}
	return " in namespace " + namespace
}

func matchesPhase(view *workload.View, requested []string) bool {
	if len(requested) == 0 {
		return true
	}
	// Both sides come from the ResourceStatus enum, so the match is exact.
	for _, want := range requested {
		if slices.Contains(view.Phases, want) {
			return true
		}
	}
	return false
}
