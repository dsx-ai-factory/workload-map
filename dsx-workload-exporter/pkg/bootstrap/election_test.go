// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package bootstrap_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	coordinationv1 "k8s.io/api/coordination/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/bootstrap"
	"github.com/dsx-ai-factory/workload-map/dsx-workload-exporter/pkg/config"
)

// leaseServer serves one Lease and records each holder it is given.
type leaseServer struct {
	mu      sync.Mutex
	lease   []byte
	holders []string
	paths   []string
}

func (s *leaseServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paths = append(s.paths, r.Method+" "+r.URL.Path)
	w.Header().Set("Content-Type", "application/json")
	switch r.Method {
	case http.MethodGet:
		if s.lease == nil {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`)
			return
		}
		_, _ = w.Write(s.lease)
	case http.MethodPost, http.MethodPut:
		body, err := io.ReadAll(r.Body)
		Expect(err).NotTo(HaveOccurred())
		// The client may send protobuf; the scheme decodes either encoding.
		object, _, err := scheme.Codecs.UniversalDeserializer().Decode(body, nil, nil)
		Expect(err).NotTo(HaveOccurred())
		lease := object.(*coordinationv1.Lease)
		lease.ResourceVersion = "1"
		lease.APIVersion, lease.Kind = "coordination.k8s.io/v1", "Lease"
		holder := ""
		if lease.Spec.HolderIdentity != nil {
			holder = *lease.Spec.HolderIdentity
		}
		s.holders = append(s.holders, holder)
		raw, err := json.Marshal(lease)
		Expect(err).NotTo(HaveOccurred())
		s.lease = raw
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
		}
		_, _ = w.Write(raw)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *leaseServer) recorded() (holders, paths []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.holders...), append([]string(nil), s.paths...)
}

var _ = Describe("exporter leader election", func() {
	It("leaves election off by default", func() {
		components, err := bootstrap.New(config.DefaultConfig(), &rest.Config{Host: "https://example.test"})
		Expect(err).NotTo(HaveOccurred())
		Expect(components.Elector).To(BeNil())
	})

	It("rejects timings the election cannot use", func() {
		cfg := config.DefaultConfig()
		cfg.LeaderElection = config.LeaderElectionConfig{Enabled: true, LeaseName: "exporter", LeaseNamespace: "karta", LeaseDuration: "10s", RenewDeadline: "10s", RetryPeriod: "2s"}
		_, err := bootstrap.New(cfg, &rest.Config{Host: "https://example.test"})
		Expect(err).To(MatchError(ContainSubstring("renewDeadline must be shorter than leaseDuration")))
	})

	for _, tc := range []struct{ name, podName string }{
		{name: "the Pod name", podName: "exporter-7c9d"},
		{name: "the host name without a Pod name"},
	} {
		It("holds the configured Lease as "+tc.name+", and releases it on shutdown", func() {
			GinkgoT().Setenv("POD_NAME", tc.podName)
			identity := tc.podName
			if identity == "" {
				var err error
				identity, err = os.Hostname()
				Expect(err).NotTo(HaveOccurred())
			}
			leases := &leaseServer{}
			server := httptest.NewServer(leases)
			defer server.Close()
			cfg := config.DefaultConfig()
			cfg.LeaderElection = config.LeaderElectionConfig{Enabled: true, LeaseName: "exporter", LeaseNamespace: "karta", LeaseDuration: "15s", RenewDeadline: "10s", RetryPeriod: "2s"}
			components, err := bootstrap.New(cfg, &rest.Config{Host: server.URL})
			Expect(err).NotTo(HaveOccurred())
			Expect(components.Elector).NotTo(BeNil())

			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() {
				defer close(done)
				components.Elector.Run(ctx, func() bool { return true })
			}()
			Eventually(components.Elector.IsLeading).WithTimeout(5 * time.Second).Should(BeTrue())
			cancel()
			Eventually(done).WithTimeout(5 * time.Second).Should(BeClosed())
			Expect(components.Elector.IsLeading()).To(BeFalse())

			holders, paths := leases.recorded()
			// Acquired and renewed as this replica, then released.
			Expect(len(holders)).To(BeNumerically(">=", 2))
			Expect(holders[len(holders)-1]).To(BeEmpty())
			Expect(holders[:len(holders)-1]).To(HaveEach(identity))
			Expect(paths).To(ContainElements(
				"POST /apis/coordination.k8s.io/v1/namespaces/karta/leases",
				"PUT /apis/coordination.k8s.io/v1/namespaces/karta/leases/exporter",
			))
			for _, path := range paths {
				Expect(path).To(Or(
					Equal("POST /apis/coordination.k8s.io/v1/namespaces/karta/leases"),
					HaveSuffix(" /apis/coordination.k8s.io/v1/namespaces/karta/leases/exporter"),
				), "only the configured Lease")
			}
		})
	}
})
