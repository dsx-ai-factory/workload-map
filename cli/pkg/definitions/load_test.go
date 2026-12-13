// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package definitions

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	sdk "github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
)

var _ = Describe("Load", func() {
	It("loads the catalog silently when no kubeconfig is configured", func() {
		offline := genericclioptions.NewTestConfigFlags().WithClientConfig(
			clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
				&clientcmd.ClientConfigLoadingRules{}, &clientcmd.ConfigOverrides{}))

		resolver, warnings := Load(context.Background(), offline, false)
		Expect(warnings).To(BeEmpty())
		Expect(resolver.List()).NotTo(BeEmpty())
		for _, def := range resolver.List() {
			Expect(def.Origin).To(Equal(sdk.OriginCatalog))
		}
	})

	It("warns when an explicit kubeconfig path does not exist", func() {
		missing := filepath.Join(GinkgoT().TempDir(), "missing-kubeconfig")
		flags := genericclioptions.NewConfigFlags(false)
		flags.KubeConfig = &missing

		resolver, warnings := Load(context.Background(), flags, false)
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(sdk.ReasonUnreachable))
		Expect(warnings[0].Message).To(ContainSubstring("kubernetes config"))
		Expect(warnings[0].Message).To(ContainSubstring("missing-kubeconfig"))
		Expect(resolver.List()).NotTo(BeEmpty())
	})
})

var _ = Describe("readCluster", func() {
	// serve answers every request with body, or with a server error when body is empty.
	serve := func(body string, paths *[]string) dynamic.Interface {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if paths != nil {
				*paths = append(*paths, r.URL.Path)
			}
			if body == "" {
				http.Error(w, "boom", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, body)
		}))
		DeferCleanup(server.Close)
		client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
		Expect(err).NotTo(HaveOccurred())
		return client
	}

	It("degrades to the catalog with a warning when the cluster read fails", func() {
		resolver, warnings := readCluster(context.Background(), serve("", nil), false)

		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(sdk.ReasonUnreachable))
		for _, def := range resolver.List() {
			Expect(def.Origin).To(Equal(sdk.OriginCatalog))
		}
	})

	It("lists Kartas cluster-scoped and merges them over the catalog", func() {
		var paths []string
		body := `{"apiVersion":"run.ai/v1alpha1","kind":"KartaList","metadata":{"resourceVersion":"1"},"items":[` +
			`{"apiVersion":"run.ai/v1alpha1","kind":"Karta","metadata":{"name":"cluster-deployment"},` +
			`"spec":{"structureDefinition":{"rootComponent":{"name":"root",` +
			`"kind":{"group":"apps","version":"v1","kind":"Deployment"}}}}}]}`

		resolver, warnings := readCluster(context.Background(), serve(body, &paths), false)

		Expect(warnings).To(BeEmpty())
		Expect(paths).To(Equal([]string{"/apis/run.ai/v1alpha1/kartas"}))
		def, err := resolver.Resolve(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"})
		Expect(err).NotTo(HaveOccurred())
		Expect(def.Karta.Name).To(Equal("cluster-deployment"))
		Expect(def.Origin).To(Equal(sdk.OriginCluster))
	})
})
