// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/spf13/cobra"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/apimachinery/pkg/version"
	"k8s.io/client-go/dynamic"
	"sigs.k8s.io/yaml"

	"github.com/dsx-ai-factory/workload-map/cli/pkg/definitions"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/generator"
	"github.com/dsx-ai-factory/workload-map/cli/pkg/workload"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
)

const (
	flagPodLimit       = "pod-limit"
	flagComponentLimit = "component-limit"
	flagFile           = "file"

	usagePodLimit = "Maximum pod rows per component; the default shows every pod. " +
		"When set, unhealthy pods are shown first. Table output only"
	usageComponentLimit = "Maximum components shown under each parent in the tree; the default shows " +
		"every component. When set, components with an unhealthy pod, then with missing pods, " +
		"are kept first. Table output only"
	usageFile = "Describe a workload that has not been submitted; \"-\" reads stdin. " +
		"No cluster is needed, and no TYPE/NAME is accepted"

	describeUse   = "describe TYPE[/NAME] [NAME]"
	describeShort = "Show one workload in full"

	describeLong = `Show one workload as Karta reads it through the definition covering its type:
the component tree with live pods attributed to the role they play, the
normalized phase, and the requested resources per component.

Type matching is lenient: case-insensitive, singular or plural, and kubectl short
names all resolve.

Pods are attributed by ownership, so only the pods of this workload are shown, and
by the definition's own pod selectors, so a pod lands under the component whose
role it plays rather than under the object that happens to own it.

With -f, the same view is built from a manifest alone, with no cluster and no
pods: the structure and the desired scale are real, everything live is absent.
It answers what a workload would look like before it is submitted.`

	describeExample = `  # Describe a workload, kubectl-style
  kli describe pytorchjob/llama-finetune

  # Two-token form, also kubectl-style
  kli describe pytorchjob llama-finetune

  # Large workloads: cap the pod rows, unhealthy pods first
  kli describe pytorchjob/llama-finetune --pod-limit 10

  # Workloads with many components: cap the tree, unhealthy components first
  kli describe jobset/llama-train --component-limit 3

  # Preview a manifest before submitting it, no cluster needed
  kli describe -f jobset.yaml

  # Preview using only built-in definitions without contacting a cluster
  kli describe -f jobset.yaml --catalog-only

  # Machine output for scripting or agents
  kli describe pytorchjob/llama-finetune -o json`

	noDefinitionReason  = "no_definition_for_type"
	noDefinitionMessage = "no Karta definition covers this workload type"
	noDefinitionHint    = `"kli definitions" lists the types Karta covers; ` +
		"apply a Karta definition to the cluster to cover this one"
	// noDefinitionCatalogOnlyHint replaces the plain hint under --catalog-only,
	// which reads no cluster definitions, so applying one would change nothing.
	noDefinitionCatalogOnlyHint = `"kli definitions --catalog-only" lists the types Karta covers; ` +
		"retry without --catalog-only to include definitions applied to the cluster"
)

// errNameRequired names both accepted forms, so a reader sees the one they did
// not use rather than only the one they did.
var errNameRequired = errors.New("a NAME is required: give it as TYPE/NAME or as TYPE NAME")

// errNoDefinitions separates "nothing loaded at all" from a type no definition
// covers, which sends the reader somewhere else entirely.
var errNoDefinitions = errors.New("no Karta definitions available (catalog empty and no cluster definitions)")

// describeOptions holds one run's inputs. Embedding getOptions is what makes
// describe accept the same TYPE/NAME forms as get.
type describeOptions struct {
	getOptions
	podLimit       int
	componentLimit int
	file           string
	catalogOnly    bool
}

// machineError is the shape a failure takes in the machine formats. Only the
// no-definition case uses it, being the one an agent handles differently.
type machineError struct {
	Error   string `json:"error"`
	GVK     string `json:"gvk,omitempty"`
	Type    string `json:"type,omitempty"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

// noDefinitionNotFound is the no-definition failure, with the payload the
// machine formats emit for it.
type noDefinitionNotFound struct {
	exitError
	subject machineError
}

// newDescribeCommand builds the "kli describe" command: one workload in full.
func newDescribeCommand() *cobra.Command {
	opts := &describeOptions{}
	var output *Enum[generator.Output]

	cmd := &cobra.Command{
		Use:     describeUse,
		Short:   describeShort,
		Long:    describeLong,
		Example: describeExample,
		Args: usageArgs(func(cmd *cobra.Command, args []string) error {
			if opts.catalogOnly && opts.file == "" {
				return fmt.Errorf("--%s requires --%s", flagCatalogOnly, flagFile)
			}
			if opts.file != "" {
				if len(args) > 0 {
					return fmt.Errorf(
						"--%s reads the kind from the manifest, so it cannot be combined with %q",
						flagFile, strings.Join(args, " "))
				}
				return nil
			}
			if err := cobra.RangeArgs(1, 2)(cmd, args); err != nil {
				return err
			}
			if err := parseArgs(&opts.getOptions, args); err != nil {
				return err
			}
			if opts.name == "" {
				return errNameRequired
			}
			return nil
		}),
		ValidArgsFunction: func(cmd *cobra.Command, args []string, toComplete string) ([]string, cobra.ShellCompDirective) {
			// -f takes the kind from the manifest, so no argument is accepted.
			if opts.file != "" {
				return nil, cobra.ShellCompDirectiveNoFileComp
			}
			return completeWorkloads(cmd, args, toComplete)
		},
		PreRunE: func(cmd *cobra.Command, _ []string) error {
			// A negative limit collides with the ShowAllPods sentinel.
			if opts.podLimit < 0 {
				return usageError(cmd, fmt.Errorf("--%s must not be negative", flagPodLimit))
			}
			if opts.componentLimit < 0 {
				return usageError(cmd, fmt.Errorf("--%s must not be negative", flagComponentLimit))
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runDescribe(cmd, opts, output.Get())
		},
	}

	withReadTimeout(cmd)
	// A single workload renders no extra columns, so wide is rejected at parse
	// time rather than silently treated as the table.
	output = withOutput(cmd, cmd.Flags())
	// Zero is the default rather than ShowAllPods: both mean no limit, and only
	// zero keeps pflag from advertising a value the flag then rejects.
	cmd.Flags().IntVar(&opts.podLimit, flagPodLimit, 0, usagePodLimit)
	cmd.Flags().IntVar(&opts.componentLimit, flagComponentLimit, 0, usageComponentLimit)
	cmd.Flags().StringVarP(&opts.file, flagFile, "f", "", usageFile)
	cmd.Flags().BoolVar(&opts.catalogOnly, flagCatalogOnly, false,
		"Use only built-in definitions with --file, without contacting the cluster")

	return cmd
}

func runDescribe(cmd *cobra.Command, opts *describeOptions, format generator.Output) (err error) {
	ctx := cmd.Context()

	// Warnings go out last, after the tree and before main reports any error, so
	// a long tree cannot scroll them out of view.
	view, warnings, err := resolveView(ctx, cmd, opts)
	defer func() {
		if writeErr := printWarnings(cmd.ErrOrStderr(), warnings); err == nil {
			err = writeErr
		}
	}()
	if err != nil {
		return reportNoDefinition(cmd, format, err)
	}

	return generator.RenderWorkload(cmd.OutOrStdout(), view, generator.DescribeOptions{
		Output:         format,
		PodLimit:       opts.podLimit,
		ComponentLimit: opts.componentLimit,
	})
}

// resolveView builds the view, returning the definition-loading warnings for
// the caller to print once the view is out.
func resolveView(
	ctx context.Context, cmd *cobra.Command, opts *describeOptions,
) (*workload.DescribeView, []string, error) {
	if opts.file != "" {
		return describeManifest(ctx, cmd, opts)
	}
	ctx, cancel := readContext(cmd)
	defer cancel()
	view, warnings, err := describeLive(ctx, cmd, opts)
	if cause := context.Cause(ctx); cause != nil {
		return nil, nil, cause
	}
	return view, warnings, err
}

// describeLive reads the named workload and its pods from the cluster.
func describeLive(
	ctx context.Context, cmd *cobra.Command, opts *describeOptions,
) (*workload.DescribeView, []string, error) {
	look, warnings, err := resolveLookup(ctx, cmd, &opts.getOptions)
	if err != nil {
		return nil, warnings, err
	}

	obj, err := getOne(ctx, look.dyn, look.mapper, look.definition, look.namespace, opts.name)
	if err != nil {
		return nil, warnings, err
	}

	// Pods are created beside the workload, so the list stays in its namespace.
	// A cluster-scoped root has none, so there it is cluster-wide.
	pods, err := workload.ListPods(ctx, look.dyn, obj.GetNamespace())
	if err != nil {
		return nil, warnings, fmt.Errorf("list pods: %w", err)
	}
	owned, attributeWarnings, err := workload.NewPodAttributor(look.metadata, look.mapper).Filter(ctx, pods, obj.GetUID())
	warnings = append(warnings, attributeWarnings...)
	if err != nil {
		return nil, warnings, fmt.Errorf("attribute pods: %w", err)
	}

	view, err := workload.ResolveDescribe(ctx, obj, look.definition, owned)
	if err != nil {
		return nil, warnings, fmt.Errorf("describe %s %q: %w", obj.GetKind(), obj.GetName(), err)
	}
	return view, warnings, nil
}

// describeManifest builds the view from a manifest alone. The kind comes from
// the manifest, so no discovery is involved and no cluster is required.
func describeManifest(
	ctx context.Context, cmd *cobra.Command, opts *describeOptions,
) (*workload.DescribeView, []string, error) {
	obj, err := readManifest(cmd, opts.file)
	if err != nil {
		return nil, nil, err
	}

	resolver, loadWarnings, err := readDefinitions(cmd, opts.catalogOnly, clusterAccess)
	if err != nil {
		return nil, nil, err
	}
	warnings := warningMessages(loadWarnings)

	gvk := obj.GroupVersionKind()
	if gvk.Kind == "" || gvk.Version == "" {
		return nil, warnings, usageError(cmd, fmt.Errorf(
			"%s declares no apiVersion and kind, so there is nothing to resolve it by", opts.file))
	}

	target, err := resolver.Resolve(gvk)
	switch {
	case err == nil:
	case errors.Is(err, definitions.ErrAmbiguous):
		return nil, warnings, usageError(cmd, err)
	default:
		return nil, warnings, unsupportedVersion(resolver, gvk, opts.catalogOnly)
	}

	// No pods: a manifest that never reached the cluster has none, and inventing
	// zeroes would read as a workload whose pods have all gone.
	view, err := workload.ResolveDescribe(ctx, obj, target, nil)
	if err != nil {
		return nil, warnings, fmt.Errorf("describe %s: %w", opts.file, err)
	}
	view.FileMode = true
	return view, warnings, nil
}

// readManifest decodes one workload manifest, from stdin when path is "-".
func readManifest(cmd *cobra.Command, path string) (*unstructured.Unstructured, error) {
	var (
		raw []byte
		err error
	)
	if path == "-" {
		raw, err = io.ReadAll(cmd.InOrStdin())
	} else {
		raw, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}

	// Unmarshal reads only the first document, so a stream is split first: a
	// leading ConfigMap would otherwise be described in place of the workload.
	var fields map[string]any
	reader := utilyaml.NewYAMLReader(bufio.NewReader(bytes.NewReader(raw)))
	for {
		doc, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, usageError(cmd, fmt.Errorf("parse %s: %w", path, err))
		}

		// A plain map, not Unstructured: its unmarshal rejects a missing kind
		// with a message about JSON internals rather than the field that is absent.
		var next map[string]any
		if err := yaml.Unmarshal(doc, &next); err != nil {
			return nil, usageError(cmd, fmt.Errorf("parse %s: %w", path, err))
		}
		switch {
		case len(next) == 0:
			// An empty or comment-only document is only a separator.
		case fields != nil:
			return nil, usageError(cmd, fmt.Errorf(
				"%s holds more than one document; describe reads one workload", path))
		default:
			fields = next
		}
	}
	return &unstructured.Unstructured{Object: fields}, nil
}

// noDefinitionForType is the miss for a type token that matched no definition.
// Without discovery there is no GVK, so the payload names the token instead.
func noDefinitionForType(token string) error {
	return noDefinitionNotFound{
		exitError: exitError{code: ExitNotFound,
			err: fmt.Errorf("no Karta definition covers %q", token)},
		subject: machineError{
			Error: noDefinitionReason, Type: token,
			Message: noDefinitionMessage, Hint: noDefinitionHint,
		},
	}
}

// unsupportedVersion is the miss for a manifest's GVK. When a definition covers
// the same group and kind at another version, it names the covered versions:
// the SDK rejects a workload whose type differs from the definition's root,
// because the definition's paths were written against that version's schema.
// Only versions that resolve to one definition are named, so a reader who
// retries with one is not sent to an ambiguity error. Under catalogOnly no
// cluster definition is read, so no hint suggests applying one.
func unsupportedVersion(resolver *definitions.Resolver, gvk schema.GroupVersionKind, catalogOnly bool) error {
	// The hint names one spelling of the kind with its own versions: the requested one if a
	// definition covers it, else the first listed, so a kind that differs only in case is corrected.
	covered := gvk.GroupKind()
	versionsByKind := map[schema.GroupKind][]string{}
	for _, def := range resolver.ListAll() {
		root := catalog.RootKey(def.Karta)
		if def.Status == definitions.StatusActive && root.Group == gvk.Group && strings.EqualFold(root.Kind, gvk.Kind) {
			if len(versionsByKind) == 0 {
				covered = root.GroupKind()
			}
			versionsByKind[root.GroupKind()] = append(versionsByKind[root.GroupKind()], root.Version)
		}
	}
	if _, ok := versionsByKind[gvk.GroupKind()]; ok {
		covered = gvk.GroupKind()
	}
	versions := versionsByKind[covered]
	if len(versions) == 0 {
		miss := noDefinitionFor(gvk)
		if catalogOnly {
			miss.subject.Hint = noDefinitionCatalogOnlyHint
		}
		return miss
	}
	// Most stable first, as get lists a kind's versions.
	slices.SortFunc(versions, func(a, b string) int { return version.CompareKubeAwareVersionStrings(b, a) })
	available := strings.Join(versions, ", ")
	// A version list alone would not tell a reader that the kind is misspelled.
	misspelled := covered != gvk.GroupKind()
	label := "available versions"
	if misspelled {
		label += " of kind " + covered.Kind
	}
	miss := noDefinitionFor(gvk)
	miss.err = fmt.Errorf("%w; %s: %s", miss.err, label, available)
	miss.subject.Hint = fmt.Sprintf("definitions cover %s at versions: %s; write the manifest at one of them",
		covered, available)
	switch {
	case misspelled:
		miss.subject.Hint += ", with the kind spelled " + covered.Kind
	case !catalogOnly:
		miss.subject.Hint += ", or apply a Karta definition for this version"
	}
	return miss
}

// noDefinitionFor is the miss for a manifest's GVK that no definition covers.
func noDefinitionFor(gvk schema.GroupVersionKind) noDefinitionNotFound {
	return noDefinitionNotFound{
		exitError: exitError{code: ExitNotFound,
			err: fmt.Errorf("%s: %s", noDefinitionMessage, definitions.FormatGVK(gvk))},
		subject: machineError{
			Error: noDefinitionReason, GVK: definitions.FormatGVK(gvk),
			Message: noDefinitionMessage, Hint: noDefinitionHint,
		},
	}
}

// reportNoDefinition puts the machine error on stdout, where an agent reads,
// and leaves the human message on stderr, where a reader does.
func reportNoDefinition(cmd *cobra.Command, format generator.Output, err error) error {
	if format != generator.OutputJSON && format != generator.OutputYAML {
		return err
	}

	// An empty definition set shares the exit code but not the payload: it
	// says nothing about this type, and the payload would claim it does.
	var structured noDefinitionNotFound
	if !errors.As(err, &structured) {
		return err
	}

	if writeErr := generator.RenderOne(cmd.OutOrStdout(), format, structured.subject,
		func(io.Writer) error { return nil }); writeErr != nil {
		return writeErr
	}
	return err
}

// getOne fetches the single named object of target's type, reporting a miss the
// way get reports one so a script sees the same code either way.
func getOne(
	ctx context.Context,
	dyn dynamic.Interface,
	mapper meta.RESTMapper,
	target definitions.Definition,
	namespace, name string,
) (*unstructured.Unstructured, error) {
	gvk := catalog.RootKey(target.Karta)

	mapping, err := meta.ToRESTMapperWithContext(mapper).RESTMappingWithContext(ctx, gvk.GroupKind(), gvk.Version)
	switch {
	case err == nil:
	case meta.IsNoMatchError(err):
		// The type is absent, so the named workload cannot exist.
		return nil, exitError{code: ExitWorkloadNotFound,
			err: fmt.Errorf("%s is not installed in this cluster", gvk.Kind)}
	default:
		return nil, fmt.Errorf("discover %s: %w", gvk.Kind, err)
	}

	// A cluster-scoped root is not addressed by namespace.
	if mapping.Scope.Name() == meta.RESTScopeNameRoot {
		namespace = ""
	}

	obj, err := dyn.Resource(mapping.Resource).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	switch {
	case err == nil:
		return obj, nil
	case apierrors.IsNotFound(err):
		return nil, exitError{code: ExitWorkloadNotFound,
			err: fmt.Errorf("%s %q not found%s", gvk.Kind, name, inNamespace(namespace))}
	case apierrors.IsForbidden(err):
		return nil, fmt.Errorf("not allowed to read %s: %w", gvk.Kind, err)
	default:
		return nil, fmt.Errorf("get %s %q: %w", gvk.Kind, name, err)
	}
}
