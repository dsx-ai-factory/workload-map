// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

func TestAnnotate(t *testing.T) {
	var got struct {
		Tags []string `json:"tags"`
		Text string   `json:"text"`
		Time int64    `json:"time"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if r.URL.Path != "/api/annotations" || !ok || user != "admin" || pass != "s3cret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	kube := fake.NewClientset(&corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "loadtest-grafana", Namespace: "loadtest-monitoring"},
		Data:       map[string][]byte{"admin-user": []byte("admin"), "admin-password": []byte("s3cret")},
	})
	g := config.Grafana{URL: srv.URL + "/", SecretNamespace: "loadtest-monitoring", SecretName: "loadtest-grafana"}
	at := time.UnixMilli(1_700_000_000_000)
	if err := annotate(context.Background(), kube, g, at, []string{"karta-load", "steady"}, "steady - tier 10k"); err != nil {
		t.Fatalf("annotate: %v", err)
	}
	// The dashboard selects annotations by the karta-load tag.
	if !slices.Equal(got.Tags, []string{"karta-load", "steady"}) || got.Text != "steady - tier 10k" || got.Time != at.UnixMilli() {
		t.Fatalf("annotation = %+v", got)
	}

	g.SecretName = "missing"
	if err := annotate(context.Background(), kube, g, at, nil, "x"); err == nil {
		t.Fatal("annotate succeeded without the Secret")
	}
}
