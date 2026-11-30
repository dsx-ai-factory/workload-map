// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

func TestAnnotate(t *testing.T) {
	var got struct {
		Tags []string `json:"tags"`
		Text string   `json:"text"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if r.URL.Path != "/api/annotations" || !ok || user != "admin" || pass != "s3cret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
	}))
	defer srv.Close()

	kube := fake.NewClientset(&corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "loadtest-grafana", Namespace: "loadtest-monitoring"},
		Data:       map[string][]byte{"admin-user": []byte("admin"), "admin-password": []byte("s3cret")},
	})
	g := config.Grafana{URL: srv.URL + "/", SecretNamespace: "loadtest-monitoring", SecretName: "loadtest-grafana"}
	if err := annotate(context.Background(), kube, g, []string{"karta-load", "steady"}, "steady - tier 10k"); err != nil {
		t.Fatalf("annotate: %v", err)
	}
	if len(got.Tags) != 2 || got.Tags[1] != "steady" || got.Text != "steady - tier 10k" {
		t.Fatalf("annotation = %+v", got)
	}

	g.SecretName = "missing"
	if err := annotate(context.Background(), kube, g, nil, "x"); err == nil {
		t.Fatal("annotate succeeded without the Secret")
	}
}
