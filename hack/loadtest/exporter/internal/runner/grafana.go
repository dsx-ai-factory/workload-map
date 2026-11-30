// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/config"
)

// annotate posts a Grafana annotation now, on every dashboard panel that shows
// annotations with one of the tags. The admin credentials are read from the
// Secret on every call, so a Grafana that restarted with a new password still works.
func annotate(ctx context.Context, kube kubernetes.Interface, g config.Grafana, tags []string, text string) error {
	secret, err := kube.CoreV1().Secrets(g.SecretNamespace).Get(ctx, g.SecretName, metav1.GetOptions{})
	if err != nil {
		return fmt.Errorf("read the Grafana credentials: %w", err)
	}
	user := string(secret.Data["admin-user"])
	if user == "" {
		user = "admin"
	}
	body, err := json.Marshal(map[string]any{"tags": tags, "text": text, "time": time.Now().UnixMilli()})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimSuffix(g.URL, "/")+"/api/annotations", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.SetBasicAuth(user, string(secret.Data["admin-password"]))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fmt.Errorf("post the annotation: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("post the annotation: %s", resp.Status)
	}
	return nil
}
