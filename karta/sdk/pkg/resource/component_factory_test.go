// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package resource

import (
	"context"
	"errors"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"go.uber.org/mock/gomock"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/utils/ptr"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/jq/execution"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/test/types"
	testutils "github.com/dsx-ai-factory/workload-map/karta/sdk/test/types/jsonutils"
)

var _ = Describe("ComponentFactory", func() {
	var (
		ctrl         *gomock.Controller
		mockAccessor *MockComponentAccessor
		karta        *v1alpha1.Karta
		factory      *ComponentFactory
	)

	BeforeEach(func() {
		ctrl = gomock.NewController(GinkgoT())
		mockAccessor = NewMockComponentAccessor(ctrl)
		karta = types.PyFlowKarta()
		factory = NewComponentFactory(karta, mockAccessor)
	})

	AfterEach(func() {
		ctrl.Finish()
	})

	// expectMatchingWorkload lets GetComponent read a workload whose type is
	// the current factory's root kind, however often it is called.
	expectMatchingWorkload := func() {
		mockAccessor.EXPECT().GetObject().DoAndReturn(func() (map[string]interface{}, error) {
			return workloadOfKind(factory.karta.Spec.StructureDefinition.RootComponent.Kind), nil
		}).AnyTimes()
	}

	Context("component access", func() {
		BeforeEach(expectMatchingWorkload)

		It("should get root component", func() {
			component, err := factory.GetRootComponent()
			Expect(err).NotTo(HaveOccurred())
			Expect(component).NotTo(BeNil())
			Expect(component.name).To(Equal("pyflow"))
		})

		It("should get child components by name", func() {
			master, err := factory.GetComponent("master")
			Expect(err).NotTo(HaveOccurred())
			Expect(master.name).To(Equal("master"))

			worker, err := factory.GetComponent("worker")
			Expect(err).NotTo(HaveOccurred())
			Expect(worker.name).To(Equal("worker"))
		})

		It("should return error for non-existent component", func() {
			component, err := factory.GetComponent("non-existent")
			Expect(err).To(HaveOccurred())
			Expect(component).To(BeNil())
			Expect(err.Error()).To(ContainSubstring("component non-existent not found"))
		})

		It("should return error when Karta is nil", func() {
			// Note: NewComponentFactory panics with nil Karta (by design)
			// Testing GetRootComponent with nil Karta after factory creation
			factory.karta = nil // Simulate nil Karta scenario
			component, err := factory.GetRootComponent()
			Expect(err).To(HaveOccurred())
			Expect(component).To(BeNil())
			Expect(err.Error()).To(ContainSubstring("karta is nil"))
		})
	})

	Context("component sharing", func() {
		BeforeEach(expectMatchingWorkload)

		It("should share the same accessor instance across components", func() {
			master, err := factory.GetComponent("master")
			Expect(err).NotTo(HaveOccurred())

			worker, err := factory.GetComponent("worker")
			Expect(err).NotTo(HaveOccurred())

			Expect(master.accessor).To(Equal(mockAccessor))
			Expect(worker.accessor).To(Equal(mockAccessor))
		})
	})

	Context("GetChildComponents", func() {
		BeforeEach(expectMatchingWorkload)

		It("should get all child components", func() {
			components, err := factory.GetChildComponents()
			Expect(err).NotTo(HaveOccurred())
			Expect(components).NotTo(BeNil())
			Expect(components).To(HaveLen(2))

			Expect([]string{components[0].name, components[1].name}).To(ConsistOf("master", "worker"))
		})

		It("should return error when Karta is nil", func() {
			factory.karta = nil
			components, err := factory.GetChildComponents()
			Expect(err).To(HaveOccurred())
			Expect(components).To(BeNil())
			Expect(err.Error()).To(ContainSubstring("karta is nil"))
		})
	})

	Context("GetResource", func() {
		It("should return updated client.Object", func() {
			var object map[string]interface{}
			convertViaJSON(types.NewPyFlowObject(), &object)

			mockAccessor.EXPECT().
				GetObject().
				Return(object, nil)

			result, err := factory.GetResource()
			Expect(err).NotTo(HaveOccurred())
			Expect(result).NotTo(BeNil())
			Expect(result).To(testutils.BeJSONEquivalentTo(object))
		})

		It("should propagate GetObject errors", func() {
			expectedError := errors.New("failed to get updated data")

			mockAccessor.EXPECT().
				GetObject().
				Return(nil, expectedError)

			result, err := factory.GetResource()
			Expect(err).To(HaveOccurred())
			Expect(err).To(MatchError(expectedError))
			Expect(result).To(BeNil())
		})

		It("should return error when object is not client.Object", func() {
			nonClientObject := map[string]interface{}{
				"kind": "SomeKind",
			}

			mockAccessor.EXPECT().
				GetObject().
				Return(nonClientObject, nil)

			result, err := factory.GetResource()
			Expect(err).To(HaveOccurred())
			Expect(err.Error()).To(ContainSubstring("invalid Kubernetes object"))
			Expect(result).To(BeNil())
		})
	})

	Context("IsContainSpecDefinition", func() {
		BeforeEach(expectMatchingWorkload)

		Context("components with spec definitions", func() {
			It("should return true when child components have PodTemplateSpecPath", func() {
				// PyFlowKarta has master/worker with PodTemplateSpecPath
				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeTrue())
			})

			It("should return true when child components have PodSpecPath", func() {
				// JobGroupKarta has job component with PodSpecPath
				factory.karta = types.JobGroupKarta()
				factory = NewComponentFactory(factory.karta, mockAccessor)

				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeTrue())
			})

			It("should return true when child components have FragmentedPodSpecDefinition", func() {
				// ReactorKarta has service component with FragmentedPodSpecDefinition
				factory.karta = types.ReactorKarta()
				factory = NewComponentFactory(factory.karta, mockAccessor)

				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeTrue())
			})

			It("should return true when root component has spec definition", func() {
				factory.karta = kartaWithRootSpecOnly()
				factory = NewComponentFactory(factory.karta, mockAccessor)

				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeTrue())
			})
		})

		Context("components without spec definitions", func() {
			It("should return false when all components have nil SpecDefinition", func() {
				factory.karta = kartaWithNoSpecs()
				factory = NewComponentFactory(factory.karta, mockAccessor)

				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeFalse())
			})

			It("should return false when all components have empty SpecDefinition", func() {
				factory.karta = kartaWithEmptySpecs()
				factory = NewComponentFactory(factory.karta, mockAccessor)

				result, err := factory.IsContainSpecDefinition()
				Expect(err).NotTo(HaveOccurred())
				Expect(result).To(BeFalse())
			})
		})
	})
})

var _ = Describe("ComponentFactory workload type check", func() {
	// constructors covers both ways a caller can build a factory over an object.
	constructors := []struct {
		name       string
		newFactory func(*v1alpha1.Karta, KubernetesObject) *ComponentFactory
	}{
		{"NewComponentFactoryFromObject", NewComponentFactoryFromObject},
		{"NewComponentFactory", func(k *v1alpha1.Karta, obj KubernetesObject) *ComponentFactory {
			return NewComponentFactory(k, NewAccessor(execution.NewDefaultRunner(obj)))
		}},
	}

	pyflowWithType := func(apiVersion, kind string) KubernetesObject {
		obj := types.NewPyFlowObject()
		obj.APIVersion = apiVersion
		obj.Kind = kind
		return obj
	}

	for _, constructor := range constructors {
		newFactory := constructor.newFactory
		Context("built with "+constructor.name, func() {
			DescribeTable("root and child components",
				func(obj KubernetesObject, wantErr string) {
					factory := newFactory(types.PyFlowKarta(), obj)
					for _, component := range []string{"pyflow", "master"} {
						got, err := factory.GetComponent(component)
						if wantErr == "" {
							Expect(err).NotTo(HaveOccurred())
							Expect(got).NotTo(BeNil())
							continue
						}
						Expect(err).To(MatchError(ContainSubstring(wantErr)))
						Expect(got).To(BeNil())
					}
					_, err := factory.GetRootComponent()
					if wantErr == "" {
						Expect(err).NotTo(HaveOccurred())
					} else {
						Expect(err).To(MatchError(ContainSubstring(wantErr)))
					}
				},
				Entry("exact match", pyflowWithType("jobs.example.com/v1", "PyFlow"), ""),
				Entry("kind mismatch", pyflowWithType("jobs.example.com/v1", "Reactor"),
					"expected jobs.example.com/v1 PyFlow; got jobs.example.com/v1 Reactor"),
				Entry("version mismatch", pyflowWithType("jobs.example.com/v2", "PyFlow"),
					"expected jobs.example.com/v1 PyFlow; got jobs.example.com/v2 PyFlow"),
				Entry("group mismatch", pyflowWithType("example.com/v1", "PyFlow"),
					"expected jobs.example.com/v1 PyFlow; got example.com/v1 PyFlow"),
				Entry("kind differs only in case", pyflowWithType("jobs.example.com/v1", "pyflow"),
					"expected jobs.example.com/v1 PyFlow; got jobs.example.com/v1 pyflow"),
				Entry("empty TypeMeta", pyflowWithType("", ""), "workload is missing apiVersion or kind"),
				Entry("missing kind", pyflowWithType("jobs.example.com/v1", ""), "workload is missing apiVersion or kind"),
				Entry("apiVersion with three parts", pyflowWithType("a/b/c", "PyFlow"), `malformed apiVersion "a/b/c"`),
				Entry("apiVersion with an empty version", pyflowWithType("apps/", "PyFlow"), `malformed apiVersion "apps/"`),
				Entry("apiVersion with a leading slash", pyflowWithType("/v1", "PyFlow"), `malformed apiVersion "/v1"`),
			)

			DescribeTable("returns type errors that callers can match",
				func(obj KubernetesObject, want, other error) {
					factory := newFactory(types.PyFlowKarta(), obj)
					_, rootErr := factory.GetRootComponent()
					_, childErr := factory.GetChildComponents()
					for _, err := range []error{rootErr, childErr} {
						Expect(errors.Is(err, want)).To(BeTrue(), "got %v", err)
						Expect(errors.Is(err, other)).To(BeFalse(), "got %v", err)
					}
				},
				Entry("another version", pyflowWithType("jobs.example.com/v2", "PyFlow"), ErrWorkloadTypeMismatch, ErrWorkloadTypeMissing),
				Entry("empty TypeMeta", pyflowWithType("", ""), ErrWorkloadTypeMissing, ErrWorkloadTypeMismatch),
			)

			It("accepts a core v1 Pod whose group is empty on both sides", func() {
				karta := types.PyFlowKarta()
				karta.Spec.StructureDefinition.RootComponent.Kind = &v1alpha1.GroupVersionKind{Version: "v1", Kind: "Pod"}
				pod := &corev1.Pod{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"}}
				_, err := newFactory(karta, pod).GetRootComponent()
				Expect(err).NotTo(HaveOccurred())
			})

			It("rejects the non-canonical core spelling /v1 for a Pod", func() {
				karta := types.PyFlowKarta()
				karta.Spec.StructureDefinition.RootComponent.Kind = &v1alpha1.GroupVersionKind{Version: "v1", Kind: "Pod"}
				pod := &corev1.Pod{TypeMeta: metav1.TypeMeta{APIVersion: "/v1", Kind: "Pod"}}
				_, err := newFactory(karta, pod).GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring(`malformed apiVersion "/v1"`)))
			})

			It("checks against the root definition indexed at construction", func() {
				karta := types.PyFlowKarta()
				karta.Spec.StructureDefinition.RootComponent.Kind = &v1alpha1.GroupVersionKind{Group: "batch", Version: "v1", Kind: "CronJob"}
				job := &batchv1.Job{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"}}
				factory := newFactory(karta, job)
				// Swapping the root after construction does not change what
				// GetComponent returns, so it must not change the check either.
				karta.Spec.StructureDefinition.RootComponent = v1alpha1.ComponentDefinition{
					Name: "pyflow",
					Kind: &v1alpha1.GroupVersionKind{Group: "batch", Version: "v1", Kind: "Job"},
				}
				component, err := factory.GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring("expected batch/v1 CronJob; got batch/v1 Job")))
				Expect(component).To(BeNil())
			})

			It("names both types for a Job given to a CronJob definition", func() {
				karta := types.PyFlowKarta()
				karta.Spec.StructureDefinition.RootComponent.Kind = &v1alpha1.GroupVersionKind{Group: "batch", Version: "v1", Kind: "CronJob"}
				job := &batchv1.Job{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"}}
				_, err := newFactory(karta, job).GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring("expected batch/v1 CronJob; got batch/v1 Job")))
			})

			It("rejects a karta whose root declares no kind", func() {
				karta := types.PyFlowKarta()
				karta.Spec.StructureDefinition.RootComponent.Kind = nil
				_, err := newFactory(karta, types.NewPyFlowObject()).GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring(`karta root component "pyflow" declares no kind`)))
			})

			It("checks the working copy, not the object the caller passed in", func() {
				factory := newFactory(types.PyFlowKarta(), types.NewPyFlowObject())
				_, err := factory.GetRootComponent()
				Expect(err).NotTo(HaveOccurred())
				// GetResource wraps the accessor's working copy, so this edits it.
				working, err := factory.GetResource()
				Expect(err).NotTo(HaveOccurred())
				working.(*unstructured.Unstructured).Object["kind"] = "Reactor"

				_, err = factory.GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring("got jobs.example.com/v1 Reactor")))
				_, err = factory.GetComponent("master")
				Expect(err).To(MatchError(ContainSubstring("got jobs.example.com/v1 Reactor")))
			})

			DescribeTable("returns an error for a typed nil workload",
				func(obj KubernetesObject) {
					_, err := newFactory(types.PyFlowKarta(), obj).GetRootComponent()
					Expect(err).To(MatchError(ContainSubstring("failed to read workload")))
				},
				Entry("nil *Unstructured", (*unstructured.Unstructured)(nil)),
				Entry("nil typed object", (*batchv1.Job)(nil)),
			)

			It("returns the root indexed at construction after the karta's root name changes", func() {
				karta := types.PyFlowKarta()
				factory := newFactory(karta, types.NewPyFlowObject())
				factory.GetKarta().Spec.StructureDefinition.RootComponent.Name = "master"
				root, err := factory.GetRootComponent()
				Expect(err).NotTo(HaveOccurred())
				Expect(root.Name()).To(Equal("pyflow"))
			})

			It("checks against the root kind captured at construction after the karta's root kind changes", func() {
				karta := types.PyFlowKarta()
				matching := newFactory(karta, types.NewPyFlowObject())
				mismatched := newFactory(karta, pyflowWithType("jobs.example.com/v1", "Reactor"))
				// Editing the kind in place reaches through the shared pointer.
				karta.Spec.StructureDefinition.RootComponent.Kind.Kind = "Reactor"

				_, err := matching.GetRootComponent()
				Expect(err).NotTo(HaveOccurred())
				_, err = mismatched.GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring("expected jobs.example.com/v1 PyFlow; got jobs.example.com/v1 Reactor")))
			})

			It("bounds an oversized group and kind in the mismatch error", func() {
				long := strings.Repeat("x", 1000)
				_, err := newFactory(types.PyFlowKarta(), pyflowWithType(long+".example.com/v1", long)).GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring("workload type mismatch")))
				Expect(err.Error()).NotTo(ContainSubstring(strings.Repeat("x", 65)))
			})

			It("keeps the version visible when the group is oversized", func() {
				long := strings.Repeat("x", 1000)
				_, err := newFactory(types.PyFlowKarta(), pyflowWithType(long+".example.com/v9", "PyFlow")).GetRootComponent()
				Expect(err).To(MatchError(ContainSubstring(strings.Repeat("x", 64) + "/v9 PyFlow")))
				Expect(err.Error()).NotTo(ContainSubstring(strings.Repeat("x", 65)))
			})

			DescribeTable("answers IsContainSpecDefinition from the definitions alone",
				func(karta *v1alpha1.Karta, want bool) {
					// The workload's type matches no definition here.
					result, err := newFactory(karta, pyflowWithType("other.example.com/v1", "Other")).IsContainSpecDefinition()
					Expect(err).NotTo(HaveOccurred())
					Expect(result).To(Equal(want))
				},
				Entry("child spec definitions", types.PyFlowKarta(), true),
				Entry("root spec definition only", kartaWithRootSpecOnly(), true),
				Entry("no spec definitions", kartaWithNoSpecs(), false),
			)

			It("still reports an unknown component name first", func() {
				_, err := newFactory(types.PyFlowKarta(), pyflowWithType("", "")).GetComponent("non-existent")
				Expect(err).To(MatchError(ContainSubstring("component non-existent not found")))
			})
		})
	}

	It("reports a workload the accessor cannot convert at the first extraction", func() {
		obj, err := runtime.DefaultUnstructuredConverter.ToUnstructured(types.NewPyFlowObject())
		Expect(err).NotTo(HaveOccurred())
		// A channel cannot be marshalled, so any JSON conversion of the workload fails.
		obj["unmarshallable"] = make(chan int)
		workload := &unstructured.Unstructured{Object: obj}

		for _, constructor := range constructors {
			component, err := constructor.newFactory(types.PyFlowKarta(), workload).GetComponent("master")
			Expect(err).NotTo(HaveOccurred())
			_, err = component.GetPodTemplateSpec(context.Background())
			Expect(err).To(MatchError(ContainSubstring("failed to marshal value to JSON")))
		}
	})

	DescribeTable("gives the same answer before and after the workload is converted",
		func(newObject func() KubernetesObject, wantErr string) {
			for _, constructor := range constructors {
				for _, convertFirst := range []bool{false, true} {
					factory := constructor.newFactory(types.PyFlowKarta(), newObject())
					if convertFirst {
						_, err := factory.accessor.GetObject()
						Expect(err).NotTo(HaveOccurred())
					}
					_, err := factory.GetRootComponent()
					if wantErr == "" {
						Expect(err).NotTo(HaveOccurred())
						continue
					}
					Expect(err).To(MatchError(wantErr))
				}
			}
		},
		Entry("typed", func() KubernetesObject { return types.NewPyFlowObject() }, ""),
		Entry("typed with a non-canonical apiVersion", func() KubernetesObject { return pyflowWithType("/v1", "PyFlow") },
			`workload has malformed apiVersion "/v1"`),
		Entry("typed without a kind", func() KubernetesObject { return pyflowWithType("jobs.example.com/v1", "") },
			"workload is missing apiVersion or kind"),
		Entry("unstructured", unstructuredWithType("jobs.example.com/v1", "PyFlow"), ""),
		Entry("unstructured of another kind", unstructuredWithType("jobs.example.com/v1", "Reactor"),
			"workload type mismatch: expected jobs.example.com/v1 PyFlow; got jobs.example.com/v1 Reactor"),
		Entry("unstructured without an apiVersion", unstructuredWithType(nil, "PyFlow"), "workload is missing apiVersion or kind"),
		Entry("unstructured without a kind", unstructuredWithType("jobs.example.com/v1", nil), "workload is missing apiVersion or kind"),
		Entry("unstructured with a numeric apiVersion", unstructuredWithType(int64(1), "PyFlow"),
			"workload has malformed apiVersion: float64, expected string"),
		Entry("unstructured with a map as kind", unstructuredWithType("jobs.example.com/v1", map[string]any{"a": "b"}),
			"workload has malformed kind: map[string]interface {}, expected string"),
	)

	It("keeps an edit of the working copy out of an unstructured source", func() {
		source := unstructuredWithType("jobs.example.com/v1", "PyFlow")().(*unstructured.Unstructured)
		factory := NewComponentFactoryFromObject(types.PyFlowKarta(), source)
		working, err := factory.GetResource()
		Expect(err).NotTo(HaveOccurred())
		working.(*unstructured.Unstructured).Object["kind"] = "Reactor"
		working.(*unstructured.Unstructured).Object["metadata"].(map[string]any)["name"] = "edited"

		Expect(source.GetKind()).To(Equal("PyFlow"))
		Expect(source.GetName()).To(Equal("test"))
		_, err = factory.GetRootComponent()
		Expect(err).To(MatchError(ErrWorkloadTypeMismatch))
	})

	It("checks the type while another goroutine runs the first extraction", func() {
		object, err := runtime.DefaultUnstructuredConverter.ToUnstructured(types.NewPyFlowObject())
		Expect(err).NotTo(HaveOccurred())
		for range 50 {
			factory := NewComponentFactoryFromObject(types.PyFlowKarta(), &unstructured.Unstructured{Object: object})
			master, err := factory.GetComponent("master")
			Expect(err).NotTo(HaveOccurred())

			errs := make(chan error, 8)
			for i := range cap(errs) {
				go func() {
					if i%2 == 0 {
						_, err := factory.GetComponent("master")
						errs <- err
						return
					}
					_, err := master.GetPodTemplateSpec(context.Background())
					errs <- err
				}()
			}
			for range cap(errs) {
				Expect(<-errs).NotTo(HaveOccurred())
			}
		}
	})

	DescribeTable("returns an error instead of panicking for a nil accessor",
		func(accessor ComponentAccessor) {
			factory := NewComponentFactory(types.PyFlowKarta(), accessor)
			_, err := factory.GetRootComponent()
			Expect(err).To(MatchError("workload accessor is nil"))
		},
		Entry("untyped nil", nil),
		Entry("typed nil *Accessor", (*Accessor)(nil)),
	)

	Context("with a mock accessor", func() {
		var (
			ctrl         *gomock.Controller
			mockAccessor *MockComponentAccessor
			factory      *ComponentFactory
		)

		BeforeEach(func() {
			ctrl = gomock.NewController(GinkgoT())
			mockAccessor = NewMockComponentAccessor(ctrl)
			factory = NewComponentFactory(types.PyFlowKarta(), mockAccessor)
		})

		AfterEach(func() {
			ctrl.Finish()
		})

		It("re-reads the workload on every call instead of caching the first result", func() {
			kind := types.PyFlowKarta().Spec.StructureDefinition.RootComponent.Kind
			mismatched := workloadOfKind(kind)
			mismatched["kind"] = "Reactor"
			gomock.InOrder(
				mockAccessor.EXPECT().GetObject().Return(workloadOfKind(kind), nil),
				mockAccessor.EXPECT().GetObject().Return(mismatched, nil),
			)

			_, err := factory.GetRootComponent()
			Expect(err).NotTo(HaveOccurred())
			_, err = factory.GetComponent("master")
			Expect(err).To(MatchError(ContainSubstring("got jobs.example.com/v1 Reactor")))
		})

		It("wraps an error from reading the workload", func() {
			readErr := errors.New("object is not a map")
			mockAccessor.EXPECT().GetObject().Return(nil, readErr)

			_, err := factory.GetRootComponent()
			Expect(err).To(MatchError(readErr))
			Expect(err).To(MatchError(ContainSubstring("failed to read workload")))
		})
	})
})

// unstructuredWithType builds a workload whose apiVersion and kind can hold any value; nil leaves the field out.
func unstructuredWithType(apiVersion, kind any) func() KubernetesObject {
	return func() KubernetesObject {
		object := map[string]any{"metadata": map[string]any{"name": "test"}}
		if apiVersion != nil {
			object["apiVersion"] = apiVersion
		}
		if kind != nil {
			object["kind"] = kind
		}
		return &unstructured.Unstructured{Object: object}
	}
}

// workloadOfKind returns a minimal workload map carrying the given type.
func workloadOfKind(kind *v1alpha1.GroupVersionKind) map[string]interface{} {
	return map[string]interface{}{
		"apiVersion": schema.GroupVersion{Group: kind.Group, Version: kind.Version}.String(),
		"kind":       kind.Kind,
	}
}

// Helper functions for test Karta instances

// kartaWithNoSpecs creates a Karta where all components have nil SpecDefinition
func kartaWithNoSpecs() *v1alpha1.Karta {
	return &v1alpha1.Karta{
		ObjectMeta: metav1.ObjectMeta{
			Name: "no-specs",
		},
		Spec: v1alpha1.KartaSpec{
			StructureDefinition: v1alpha1.StructureDefinition{
				RootComponent: v1alpha1.ComponentDefinition{
					Name: "root",
					Kind: &v1alpha1.GroupVersionKind{
						Group:   "test.example.com",
						Version: "v1",
						Kind:    "NoSpecs",
					},
					// SpecDefinition is nil
				},
				ChildComponents: []v1alpha1.ComponentDefinition{
					{
						Name:     "child1",
						OwnerRef: ptr.To("root"),
						// SpecDefinition is nil
					},
					{
						Name:     "child2",
						OwnerRef: ptr.To("root"),
						// SpecDefinition is nil
					},
				},
			},
		},
	}
}

// kartaWithEmptySpecs creates a Karta where all components have empty SpecDefinition
func kartaWithEmptySpecs() *v1alpha1.Karta {
	return &v1alpha1.Karta{
		ObjectMeta: metav1.ObjectMeta{
			Name: "empty-specs",
		},
		Spec: v1alpha1.KartaSpec{
			StructureDefinition: v1alpha1.StructureDefinition{
				RootComponent: v1alpha1.ComponentDefinition{
					Name: "root",
					Kind: &v1alpha1.GroupVersionKind{
						Group:   "test.example.com",
						Version: "v1",
						Kind:    "EmptySpecs",
					},
					SpecDefinition: &v1alpha1.SpecDefinition{
						// All fields nil
					},
				},
				ChildComponents: []v1alpha1.ComponentDefinition{
					{
						Name:           "child1",
						OwnerRef:       ptr.To("root"),
						SpecDefinition: &v1alpha1.SpecDefinition{
							// All fields nil
						},
					},
					{
						Name:           "child2",
						OwnerRef:       ptr.To("root"),
						SpecDefinition: &v1alpha1.SpecDefinition{
							// All fields nil
						},
					},
				},
			},
		},
	}
}

// kartaWithRootSpecOnly creates a Karta where only root has spec definition
func kartaWithRootSpecOnly() *v1alpha1.Karta {
	return &v1alpha1.Karta{
		ObjectMeta: metav1.ObjectMeta{
			Name: "root-spec-only",
		},
		Spec: v1alpha1.KartaSpec{
			StructureDefinition: v1alpha1.StructureDefinition{
				RootComponent: v1alpha1.ComponentDefinition{
					Name: "root",
					Kind: &v1alpha1.GroupVersionKind{
						Group:   "test.example.com",
						Version: "v1",
						Kind:    "RootSpecOnly",
					},
					SpecDefinition: &v1alpha1.SpecDefinition{
						PodTemplateSpecPath: ptr.To(".spec.template"),
					},
				},
				ChildComponents: []v1alpha1.ComponentDefinition{
					{
						Name:     "child1",
						OwnerRef: ptr.To("root"),
						// SpecDefinition is nil
					},
					{
						Name:     "child2",
						OwnerRef: ptr.To("root"),
						// SpecDefinition is nil
					},
				},
			},
		},
	}
}
