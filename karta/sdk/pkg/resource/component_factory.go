// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package resource

import (
	"context"
	"errors"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/jq/execution"
)

var (
	// ErrWorkloadTypeMismatch is returned when the workload's apiVersion and kind differ from the definition's root kind.
	ErrWorkloadTypeMismatch = errors.New("workload type mismatch")
	// ErrWorkloadTypeMissing is returned when the workload has no apiVersion or no kind.
	ErrWorkloadTypeMissing = errors.New("workload is missing apiVersion or kind")
)

type ComponentReader interface {
	ExtractPodTemplateSpec(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]corev1.PodTemplateSpec, error)
	ExtractPodSpec(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]corev1.PodSpec, error)
	ExtractPodMetadata(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]metav1.ObjectMeta, error)
	ExtractFragmentedPodSpec(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]FragmentedPodSpec, error)
	ExtractScale(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]Scale, error)
	ExtractStatus(ctx context.Context, definition v1alpha1.ComponentDefinition) (*Status, error)
	// ExtractInstanceIds returns the instance ids of the component. GetInstanceIds rejects empty ids (a lone "" means a
	// single instance); operations that key results by instance id reject duplicates.
	ExtractInstanceIds(ctx context.Context, definition v1alpha1.ComponentDefinition) ([]string, error)
	GetObject() (map[string]interface{}, error)
}

type ComponentWriter interface {
	UpdatePodTemplateSpec(ctx context.Context, definition v1alpha1.ComponentDefinition, podTemplateSpecs []corev1.PodTemplateSpec) error
	UpdatePodSpec(ctx context.Context, definition v1alpha1.ComponentDefinition, podSpecs []corev1.PodSpec) error
	UpdatePodMetadata(ctx context.Context, definition v1alpha1.ComponentDefinition, podMetadata []metav1.ObjectMeta) error
	UpdateFragmentedPodSpec(ctx context.Context, definition v1alpha1.ComponentDefinition, fragmentedPodSpecs []FragmentedPodSpec) error
	ApplySuspendActions(ctx context.Context, definition v1alpha1.ComponentDefinition) error
	ApplyResumeActions(ctx context.Context, definition v1alpha1.ComponentDefinition) error
}

//go:generate go run go.uber.org/mock/mockgen -source=component_factory.go -destination=accessor_mock.go -package=resource ComponentAccessor
type ComponentAccessor interface {
	ComponentReader
	ComponentWriter
}

type ComponentFactory struct {
	karta    *v1alpha1.Karta
	accessor ComponentAccessor
	// rootName names the root definition indexed at construction, which is the
	// one GetComponent returns for the root, so the check compares against it.
	rootName string
	// rootKind copies the root's type at construction (nil when it declares
	// none), so editing the karta's kind in place cannot change the check.
	rootKind *schema.GroupVersionKind

	componentDefinitionsByName map[string]v1alpha1.ComponentDefinition
	childNamesByParent         map[string][]string
}

// NewComponentFactory creates a new Karta-based component factory
func NewComponentFactory(karta *v1alpha1.Karta, accessor ComponentAccessor) *ComponentFactory {
	definitionsByName := make(map[string]v1alpha1.ComponentDefinition)
	childNamesByParent := make(map[string][]string)

	// Create single slice with all components (root + children)
	allDefinitions := make([]v1alpha1.ComponentDefinition, 0, len(karta.Spec.StructureDefinition.ChildComponents)+1)
	allDefinitions = append(allDefinitions, karta.Spec.StructureDefinition.ChildComponents...)
	allDefinitions = append(allDefinitions, karta.Spec.StructureDefinition.RootComponent)
	for _, componentDefinition := range allDefinitions {
		definitionsByName[componentDefinition.Name] = componentDefinition
		if componentDefinition.OwnerRef != nil {
			parent := *componentDefinition.OwnerRef
			childNamesByParent[parent] = append(childNamesByParent[parent], componentDefinition.Name)
		}
	}

	var rootKind *schema.GroupVersionKind
	if k := karta.Spec.StructureDefinition.RootComponent.Kind; k != nil {
		rootKind = &schema.GroupVersionKind{Group: k.Group, Version: k.Version, Kind: k.Kind}
	}

	return &ComponentFactory{
		karta:                      karta,
		accessor:                   accessor,
		rootName:                   karta.Spec.StructureDefinition.RootComponent.Name,
		rootKind:                   rootKind,
		componentDefinitionsByName: definitionsByName,
		childNamesByParent:         childNamesByParent,
	}
}

// NewComponentFactoryFromObject creates a new Karta-based component factory from a Kubernetes object
func NewComponentFactoryFromObject(karta *v1alpha1.Karta, object KubernetesObject) *ComponentFactory {
	jqRunner := execution.NewDefaultRunner(object)
	accessor := NewAccessor(jqRunner)
	return NewComponentFactory(karta, accessor)
}

// GetComponent retrieves a component by name
func (f *ComponentFactory) GetComponent(name string) (*Component, error) {
	definition, exists := f.componentDefinitionsByName[name]
	if !exists {
		return nil, fmt.Errorf("component %s not found", name)
	}
	if err := f.checkWorkloadType(); err != nil {
		return nil, err
	}

	return &Component{
		name:       name,
		definition: definition,
		accessor:   f.accessor,
	}, nil
}

// GetKarta returns the Karta definition the factory was built from.
func (f *ComponentFactory) GetKarta() *v1alpha1.Karta {
	return f.karta
}

// GetRootComponent retrieves the root component
func (f *ComponentFactory) GetRootComponent() (*Component, error) {
	if f.karta == nil {
		return nil, fmt.Errorf("karta is nil")
	}

	return f.GetComponent(f.rootName)
}

// GetChildComponentsOf retrieves the direct child components of the named parent,
// resolved from the structure's OwnerRef relationships.
func (f *ComponentFactory) GetChildComponentsOf(parentName string) ([]*Component, error) {
	names := f.childNamesByParent[parentName]
	children := make([]*Component, 0, len(names))
	for _, name := range names {
		component, err := f.GetComponent(name)
		if err != nil {
			return nil, fmt.Errorf("failed to get child component %s: %w", name, err)
		}
		children = append(children, component)
	}
	return children, nil
}

// GetChildComponents retrieves all child components
func (f *ComponentFactory) GetChildComponents() ([]*Component, error) {
	if f.karta == nil {
		return nil, fmt.Errorf("karta is nil")
	}

	childComponents := make([]*Component, 0, len(f.karta.Spec.StructureDefinition.ChildComponents))
	for _, childDefinition := range f.karta.Spec.StructureDefinition.ChildComponents {
		component, err := f.GetComponent(childDefinition.Name)
		if err != nil {
			return nil, fmt.Errorf("failed to get child component %s: %w", childDefinition.Name, err)
		}
		childComponents = append(childComponents, component)
	}

	return childComponents, nil
}

func (f *ComponentFactory) GetResource() (KubernetesObject, error) {
	object, err := f.accessor.GetObject()
	if err != nil {
		return nil, fmt.Errorf("failed to get updated data: %w", err)
	}
	u := &unstructured.Unstructured{Object: object}
	if err := validateKubernetesObject(u); err != nil {
		return nil, fmt.Errorf("invalid Kubernetes object: %w", err)
	}
	return u, nil
}

// IsContainSpecDefinition reports whether any indexed definition declares a
// pod spec. It reads definitions only, so it never checks or reads the workload.
func (f *ComponentFactory) IsContainSpecDefinition() (bool, error) {
	if f.karta == nil {
		return false, fmt.Errorf("failed to get child components: karta is nil")
	}
	for _, definition := range f.componentDefinitionsByName {
		if isComponentHasSpecDefinition(definition) {
			return true, nil
		}
	}
	return false, nil
}

func isComponentHasSpecDefinition(componentDefinition v1alpha1.ComponentDefinition) bool {
	if componentDefinition.SpecDefinition == nil {
		return false
	}

	return componentDefinition.SpecDefinition.PodTemplateSpecPath != nil ||
		componentDefinition.SpecDefinition.PodSpecPath != nil ||
		componentDefinition.SpecDefinition.FragmentedPodSpecDefinition != nil
}

func validateKubernetesObject(u *unstructured.Unstructured) error {
	gvk := u.GroupVersionKind()
	if gvk.Group == "" && gvk.Version == "" { // Core groups might have empty Group, but need Version
		return fmt.Errorf("missing apiVersion")
	}
	if gvk.Kind == "" {
		return fmt.Errorf("missing kind")
	}
	if u.GetName() == "" && u.GetGenerateName() == "" {
		return fmt.Errorf("missing metadata.name or metadata.generateName")
	}
	return nil
}

// checkWorkloadType verifies that the workload's apiVersion and kind equal the
// kind of the root definition indexed at construction, exactly and in canonical
// form. It runs at each lookup. A returned component is not checked again, so an
// edit made between the lookup and the first extraction goes unnoticed.
func (f *ComponentFactory) checkWorkloadType() error {
	if f.rootKind == nil {
		return fmt.Errorf("karta root component %q declares no kind", f.rootName)
	}
	// A typed-nil *Accessor is non-nil as an interface but panics in GetObject.
	a, ok := f.accessor.(*Accessor)
	if f.accessor == nil || (ok && a == nil) {
		return fmt.Errorf("workload accessor is nil")
	}
	var object map[string]interface{}
	if ok {
		object = a.unconvertedObject()
	}
	if object == nil {
		var err error
		if object, err = f.accessor.GetObject(); err != nil {
			return fmt.Errorf("failed to read workload: %w", err)
		}
	}
	rawAPIVersion, rawKind := object["apiVersion"], object["kind"]
	if rawAPIVersion == nil || rawAPIVersion == "" || rawKind == nil || rawKind == "" {
		return ErrWorkloadTypeMissing
	}
	// Name the type, not the value, so a map or list here cannot flood the error.
	apiVersion, ok := rawAPIVersion.(string)
	if !ok {
		return fmt.Errorf("workload has malformed apiVersion: %T, expected string", rawAPIVersion)
	}
	kind, ok := rawKind.(string)
	if !ok {
		return fmt.Errorf("workload has malformed kind: %T, expected string", rawKind)
	}
	// Unstructured.GroupVersionKind() drops parse errors, so parse here. The
	// round trip rejects non-canonical spellings such as "/v1" and "apps/".
	gv, err := schema.ParseGroupVersion(apiVersion)
	if err != nil || gv.Version == "" || gv.String() != apiVersion {
		return fmt.Errorf("workload has malformed apiVersion %.64q", apiVersion)
	}
	expected := *f.rootKind
	if actual := gv.WithKind(kind); actual != expected {
		// Bound each part separately so a long group cannot hide the version.
		got := fmt.Sprintf("%.64s", actual.Version)
		if actual.Group != "" {
			got = fmt.Sprintf("%.64s/%s", actual.Group, got)
		}
		return fmt.Errorf("%w: expected %s %s; got %s %.64s",
			ErrWorkloadTypeMismatch, expected.GroupVersion(), expected.Kind, got, actual.Kind)
	}
	return nil
}
