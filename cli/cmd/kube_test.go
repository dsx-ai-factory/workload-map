// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"context"
	"path/filepath"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	"k8s.io/cli-runtime/pkg/genericclioptions"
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
