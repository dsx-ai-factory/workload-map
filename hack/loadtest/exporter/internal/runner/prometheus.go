// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package runner

import (
	"context"
	"fmt"
	"time"

	"github.com/prometheus/client_golang/api"
	promv1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"

	"github.com/dsx-ai-factory/workload-map/hack/loadtest/exporter/internal/report"
)

type prometheus struct {
	api promv1.API
}

// NewPrometheus returns a querier for the Prometheus at url.
func NewPrometheus(url string) (report.Querier, error) {
	client, err := api.NewClient(api.Config{Address: url})
	if err != nil {
		return nil, fmt.Errorf("prometheus client: %w", err)
	}
	return prometheus{api: promv1.NewAPI(client)}, nil
}

// Query runs an instant query that returns a vector.
func (p prometheus) Query(ctx context.Context, query string, at time.Time) (model.Vector, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	value, _, _, err := p.api.Query(ctx, query, at)
	if err != nil {
		return nil, fmt.Errorf("query %s: %w", query, err)
	}
	vec, ok := value.(model.Vector)
	if !ok {
		return nil, fmt.Errorf("query %s returned %s, not a vector", query, value.Type())
	}
	return vec, nil
}
