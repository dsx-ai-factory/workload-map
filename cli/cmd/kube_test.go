// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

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
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/dsx-ai-factory/workload-map/karta/sdk/pkg/definitions"
)

func contextWithNamespace(ns string) clientcmd.ClientConfig {
	cfg := clientcmdapi.NewConfig()
	cfg.CurrentContext = "ctx"
	cfg.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://localhost:6443"}
	cfg.Contexts["ctx"] = &clientcmdapi.Context{Cluster: "cluster", Namespace: ns}
	return clientcmd.NewDefaultClientConfig(*cfg, &clientcmd.ConfigOverrides{})
}

var _ = DescribeTable("ResolvedNamespace",
	func(rcg genericclioptions.RESTClientGetter, wantNS string, wantExplicit bool) {
		ns, explicit, err := ResolvedNamespace(rcg)
		Expect(err).NotTo(HaveOccurred())
		Expect(ns).To(Equal(wantNS))
		Expect(explicit).To(Equal(wantExplicit))
	},
	Entry("explicit flag wins",
		genericclioptions.NewTestConfigFlags().
			WithClientConfig(contextWithNamespace("ctx-ns")).
			WithNamespace("ml-team"),
		"ml-team", true,
	),
	Entry("kubeconfig context namespace",
		genericclioptions.NewTestConfigFlags().WithClientConfig(contextWithNamespace("ctx-ns")),
		"ctx-ns", false,
	),
	Entry("default fallback",
		genericclioptions.NewTestConfigFlags().WithClientConfig(contextWithNamespace("")),
		"default", false,
	),
)

var _ = Describe("loadClusterDefinitions", func() {
	It("loads the catalog silently when no kubeconfig is configured", func() {
		offline := genericclioptions.NewTestConfigFlags().WithClientConfig(
			clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
				&clientcmd.ClientConfigLoadingRules{}, &clientcmd.ConfigOverrides{}))

		resolver, warnings := loadClusterDefinitions(context.Background(), offline, false)
		Expect(warnings).To(BeEmpty())
		Expect(resolver.List()).NotTo(BeEmpty())
		for _, def := range resolver.List() {
			Expect(def.Origin).To(Equal(definitions.OriginCatalog))
		}
	})

	It("warns when an explicit kubeconfig path does not exist", func() {
		missing := filepath.Join(GinkgoT().TempDir(), "missing-kubeconfig")
		flags := genericclioptions.NewConfigFlags(false)
		flags.KubeConfig = &missing

		resolver, warnings := loadClusterDefinitions(context.Background(), flags, false)
		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(definitions.ReasonUnreachable))
		Expect(warnings[0].Message).To(ContainSubstring("kubernetes config"))
		Expect(warnings[0].Message).To(ContainSubstring("missing-kubeconfig"))
		Expect(resolver.List()).NotTo(BeEmpty())
	})
})

var _ = Describe("readDefinitions", func() {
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
		resolver, warnings := readDefinitions(context.Background(), serve("", nil), false)

		Expect(warnings).To(HaveLen(1))
		Expect(warnings[0].Reason).To(Equal(definitions.ReasonUnreachable))
		for _, def := range resolver.List() {
			Expect(def.Origin).To(Equal(definitions.OriginCatalog))
		}
	})

	It("lists Kartas cluster-scoped and merges them over the catalog", func() {
		var paths []string
		body := `{"apiVersion":"run.ai/v1alpha1","kind":"KartaList","metadata":{"resourceVersion":"1"},"items":[` +
			`{"apiVersion":"run.ai/v1alpha1","kind":"Karta","metadata":{"name":"cluster-deployment"},` +
			`"spec":{"structureDefinition":{"rootComponent":{"name":"root",` +
			`"kind":{"group":"apps","version":"v1","kind":"Deployment"}}}}}]}`

		resolver, warnings := readDefinitions(context.Background(), serve(body, &paths), false)

		Expect(warnings).To(BeEmpty())
		Expect(paths).To(Equal([]string{"/apis/run.ai/v1alpha1/kartas"}))
		def, err := resolver.Resolve(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"})
		Expect(err).NotTo(HaveOccurred())
		Expect(def.Karta.Name).To(Equal("cluster-deployment"))
		Expect(def.Origin).To(Equal(definitions.OriginCluster))
	})
})
