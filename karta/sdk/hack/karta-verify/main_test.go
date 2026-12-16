// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package main

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// definitionPath locates the committed CronJob definition relative to this file.
func definitionPath(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test file")
	}
	return filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "..", "docs", "catalog", "batch-cronjob-v1.yaml")
}

func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRunVerifiesWorkloadKind(t *testing.T) {
	dir := t.TempDir()
	karta := definitionPath(t)
	matching := writeFile(t, dir, "matching.yaml", "apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: demo\n")
	mismatched := writeFile(t, dir, "mismatched.yaml", "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: demo\n")
	wrongGroup := writeFile(t, dir, "wrong-group.yaml", "apiVersion: apps/v1\nkind: CronJob\nmetadata:\n  name: demo\n")
	wrongVersion := writeFile(t, dir, "wrong-version.yaml", "apiVersion: batch/v1beta1\nkind: CronJob\nmetadata:\n  name: demo\n")
	missing := writeFile(t, dir, "missing.yaml", "metadata:\n  name: demo\n")
	missingKind := writeFile(t, dir, "missing-kind.yaml", "apiVersion: batch/v1\nmetadata:\n  name: demo\n")

	cases := []struct {
		name        string
		workload    string
		wantCode    int
		wantErr     bool
		wantContain []string
	}{
		{
			name:     "matching kind passes",
			workload: matching,
			wantCode: 0,
		},
		{
			name:        "mismatched kind is rejected",
			workload:    mismatched,
			wantCode:    1,
			wantErr:     true,
			wantContain: []string{"expected batch/v1 CronJob", "got apps/v1 Deployment"},
		},
		{
			name:        "mismatched group is rejected",
			workload:    wrongGroup,
			wantCode:    1,
			wantErr:     true,
			wantContain: []string{"expected batch/v1 CronJob", "got apps/v1 CronJob"},
		},
		{
			name:        "mismatched version is rejected",
			workload:    wrongVersion,
			wantCode:    1,
			wantErr:     true,
			wantContain: []string{"expected batch/v1 CronJob", "got batch/v1beta1 CronJob"},
		},
		{
			name:        "missing type metadata is rejected",
			workload:    missing,
			wantCode:    1,
			wantErr:     true,
			wantContain: []string{"expected batch/v1 CronJob", "got <missing apiVersion> <missing kind>"},
		},
		{
			name:        "missing kind is rejected",
			workload:    missingKind,
			wantCode:    1,
			wantErr:     true,
			wantContain: []string{"expected batch/v1 CronJob", "got batch/v1 <missing kind>"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, err := run(context.Background(), karta, tc.workload, "", "", false)
			if code != tc.wantCode {
				t.Fatalf("exit code = %d, want %d (err: %v)", code, tc.wantCode, err)
			}
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tc.wantErr)
			}
			for _, sub := range tc.wantContain {
				if err == nil || !strings.Contains(err.Error(), sub) {
					t.Fatalf("err = %v, want it to contain %q", err, sub)
				}
			}
		})
	}
}
