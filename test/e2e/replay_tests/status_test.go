// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package replay

import (
	"os"
	"path/filepath"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"sigs.k8s.io/yaml"

	kartav1alpha1 "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/api/runai/v1alpha1"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/catalog"
	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/resource"
	"github.com/dsx-ai-factory/workload-map/test/e2e/recorder"
)

const (
	repoRoot     = "../../.."
	recordedGlob = "../recorded_data/*/*/*/*.yaml"
)

// Each recording is a real flow the recorder captured. Walk it step by step through the recording reader:
// Karta must parse every CR, and the statuses it reads must include the state the recorder observed from
// the CR's own fields.
var _ = Describe("Karta reads the recorded state", func() {
	recordings, _ := filepath.Glob(recordedGlob)
	if len(recordings) == 0 {
		It("has recordings to replay", func() {
			Fail("no recordings under test/e2e/recorded_data; run make record-e2e")
		})
		return
	}

	for _, path := range recordings {
		path := path
		relative := strings.TrimPrefix(filepath.ToSlash(path), "../recorded_data/")
		It(relative, func(ctx SpecContext) {
			r, err := recorder.OpenRecording(path)
			Expect(err).NotTo(HaveOccurred())

			recording := r.Recording()
			parts := []string{recording.Operator, recording.Version, recording.KartaName, recording.Flow + ".yaml"}
			Expect(strings.Join(parts, "/")).To(Equal(relative))
			Expect(recording.KartaName).To(MatchRegexp(`^[A-Za-z0-9._-]+$`))
			Expect(recording.KartaFile).To(Equal("docs/catalog/" + recording.KartaName + ".yaml"))
			Expect(recording.SchemaVersion).To(Equal(1))
			Expect(recording.Result.Succeeded).To(BeTrue())
			Expect(recording.Result.Failures).To(BeEmpty())
			Expect(recording.Events).To(ContainElement(HaveField("Kind", recorder.EventState)))
			for _, event := range recording.Events {
				if event.Kind == recorder.EventState {
					continue
				}
				Expect(event.Kind).To(Equal(recorder.EventAction))
				Expect(event.Action).NotTo(BeNil())
				Expect(event.Action.Name).NotTo(BeEmpty())
				Expect(event.Action.Operation.Verb).NotTo(BeEmpty())
			}
			kartaYAML, err := os.ReadFile(filepath.Join(repoRoot, recording.KartaFile))
			Expect(err).NotTo(HaveOccurred())
			karta := &kartav1alpha1.Karta{}
			Expect(yaml.Unmarshal(kartaYAML, karta)).To(Succeed())

			for r.Next() {
				state, cr := r.State(), r.Object()
				Expect(cr.GroupVersionKind()).To(Equal(catalog.RootKey(karta)))
				Expect(state).NotTo(BeEmpty())
				root, err := resource.NewComponentFactoryFromObject(karta, cr).GetRootComponent()
				Expect(err).NotTo(HaveOccurred(), "Karta could not parse the %q CR", state)
				status, err := root.GetStatus(ctx)
				Expect(err).NotTo(HaveOccurred(), "Karta could not read the %q CR", state)
				Expect(status).NotTo(BeNil(), "Karta read no status from the %q CR", state)
				Expect(status.MatchedStatuses).To(ContainElement(kartav1alpha1.ResourceStatus(state)),
					"Karta read %v, recorded state was %q", status.MatchedStatuses, state)
			}
		})
	}
})
