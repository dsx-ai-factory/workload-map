// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const jobKarta = `kind: Karta
apiVersion: run.ai/v1alpha1
metadata:
  name: batch-job-v1
spec:
  structureDefinition:
    rootComponent:
      name: job
      kind:
        group: batch
        version: v1
        kind: Job
      specDefinition:
        podTemplateSpecPath: .spec.template
      statusDefinition:
        statusMappings: {}
`

// workloadYAML returns a minimal workload of the given type with one container.
func workloadYAML(apiVersion, kind string) string {
	return `apiVersion: ` + apiVersion + `
kind: ` + kind + `
metadata:
  name: pi
spec:
  template:
    spec:
      containers:
        - name: pi
          image: perl:5.34
`
}

func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	return path
}

func TestRunChecksTheWorkloadType(t *testing.T) {
	tests := []struct {
		name     string
		workload string // empty means validate-only mode
		wantCode int
		wantErr  string
	}{
		{name: "validate-only mode", wantCode: 0},
		{name: "matching workload", workload: workloadYAML("batch/v1", "Job"), wantCode: 0},
		{
			name:     "different kind",
			workload: workloadYAML("batch/v1", "CronJob"),
			wantCode: 1,
			wantErr:  "expected batch/v1 Job; got batch/v1 CronJob",
		},
		{
			name:     "different version",
			workload: workloadYAML("batch/v2", "Job"),
			wantCode: 1,
			wantErr:  "expected batch/v1 Job; got batch/v2 Job",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			kartaPath := writeFile(t, dir, "karta.yaml", jobKarta)
			workloadPath := ""
			if tt.workload != "" {
				workloadPath = writeFile(t, dir, "workload.yaml", tt.workload)
			}

			code, err := run(context.Background(), kartaPath, workloadPath, "", "", false)

			if code != tt.wantCode {
				t.Fatalf("run() code = %d, want %d (err: %v)", code, tt.wantCode, err)
			}
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("run() error = %v, want nil", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("run() error = %v, want it to contain %q", err, tt.wantErr)
			}
		})
	}
}
