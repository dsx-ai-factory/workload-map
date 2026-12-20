// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package v1alpha1

import (
	"encoding/json"
	"testing"

	. "github.com/onsi/gomega"
)

func TestSuspendOnlySerialization(t *testing.T) {
	for _, tc := range []struct {
		name    string
		actions []SuspendAction
	}{
		{name: "omitted"},
		{name: "empty", actions: []SuspendAction{}},
		{name: "resumable", actions: []SuspendAction{{Path: ".spec.suspend", Value: "false"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := NewWithT(t)
			definition := SuspendDefinition{
				SuspendActions: []SuspendAction{{Path: ".spec.suspend", Value: "true"}},
				ResumeActions:  tc.actions,
			}
			encoded, err := json.Marshal(definition)
			g.Expect(err).NotTo(HaveOccurred())
			var fields map[string]json.RawMessage
			g.Expect(json.Unmarshal(encoded, &fields)).To(Succeed())
			if len(tc.actions) == 0 {
				g.Expect(fields).NotTo(HaveKey("resumeActions"))
			} else {
				g.Expect(fields).To(HaveKey("resumeActions"))
			}
			var decoded SuspendDefinition
			g.Expect(json.Unmarshal(encoded, &decoded)).To(Succeed())
			g.Expect(decoded.SuspendActions).To(Equal(definition.SuspendActions))
			if len(tc.actions) == 0 {
				g.Expect(decoded.ResumeActions).To(BeEmpty())
			} else {
				g.Expect(decoded.ResumeActions).To(Equal(tc.actions))
			}
		})
	}
}
