// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package cmd

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	restfake "k8s.io/client-go/rest/fake"
)

func TestReadTimeout(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		path string
	}{
		{"definitions", []string{"definitions"}, "/apis/run.ai/v1alpha1/kartas"},
		{"live discovery", []string{"get", "--all-types"}, "/api"},
		{"type discovery", []string{"describe", "job/demo"}, "/api"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateConfig(t)
			t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
			var cancelled atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != tc.path {
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, `{"apiVersion":"run.ai/v1alpha1","kind":"KartaList","items":[]}`)
					return
				}
				select {
				case <-r.Context().Done():
					cancelled.Store(true)
				case <-time.After(2 * time.Second):
					http.Error(w, "request was not cancelled", http.StatusBadRequest)
				}
			}))

			out, errOut, code := runCmd(t, tc.args[0], append(tc.args[1:],
				"--server", server.URL, "--cache-dir", t.TempDir(), "--timeout=300ms", "--request-timeout=3s")...)
			server.Close()
			if code != ExitError || out != "" || errOut != "error: command timed out after 300ms\n" {
				t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errOut)
			}
			if !cancelled.Load() {
				t.Fatalf("server did not observe cancellation of %s", tc.path)
			}
		})
	}
}

func TestReadTimeoutOptions(t *testing.T) {
	isolateConfig(t)
	for _, flag := range []string{"--timeout=-1s", "--timeout=invalid"} {
		if code, err := runRoot(t, "definitions", "--catalog-only", flag); code != ExitUsage || !strings.Contains(err.Error(), "timeout") {
			t.Errorf("%s: expected usage error, got %d, %v", flag, code, err)
		}
	}
	for _, timeout := range []string{"0", "1ns"} {
		if code, err := runRoot(t, "definitions", "--catalog-only", "--timeout="+timeout); code != 0 {
			t.Errorf("offline read with timeout %s: %v", timeout, err)
		}
	}
}

func TestReadTimeoutAcrossPages(t *testing.T) {
	isolateConfig(t)
	fakeCluster(t)

	// Each page fits individually. On the second run the client exhausts
	// its burst and has to wait for a token before reading the next page.
	for _, tc := range []struct {
		name  string
		qps   float32
		pages int
	}{
		{"in flight", 5, 2},
		{"throttled", 0.5, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var pages int
				client := restfake.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
					pages++
					select {
					case <-req.Context().Done():
						return nil, req.Context().Err()
					case <-time.After(600 * time.Millisecond):
					}
					resp := httptest.NewRecorder()
					resp.Header().Set("Content-Type", "application/json")
					if pages == 1 {
						fmt.Fprint(resp, `{"apiVersion":"jobset.x-k8s.io/v1alpha2","kind":"JobSetList","metadata":{"continue":"next"},"items":[]}`)
					} else {
						fmt.Fprint(resp, `{"apiVersion":"jobset.x-k8s.io/v1alpha2","kind":"JobSetList","items":[]}`)
					}
					return resp.Result(), nil
				})
				newDynamicClient = func(genericclioptions.RESTClientGetter) (dynamic.Interface, error) {
					return dynamic.NewForConfigAndClient(&rest.Config{Host: "http://localhost", QPS: tc.qps, Burst: 1}, client)
				}

				start := time.Now()
				out, errOut, code := runGetCmd(t, "jobset", "--timeout=1s")
				if pages != tc.pages || time.Since(start) != time.Second || code != ExitError || out != "" ||
					!strings.Contains(errOut, "command timed out after 1s") {
					t.Fatalf("%d pages in %s, exit %d, stdout %q, stderr %q", pages, time.Since(start), code, out, errOut)
				}
			})
		})
	}
}

func TestReadTimeoutPreservesRequestTimeout(t *testing.T) {
	isolateConfig(t)
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	for _, timeout := range []string{"0", "5s"} {
		var cancelled atomic.Bool
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
				cancelled.Store(true)
			case <-time.After(2 * time.Second):
				http.Error(w, "request was not cancelled", http.StatusBadRequest)
			}
		}))

		out, errOut, code := runCmd(t, "definitions", "--server", server.URL, "--timeout="+timeout, "--request-timeout=100ms")
		server.Close()
		if !cancelled.Load() {
			t.Errorf("timeout %s: server did not observe request cancellation", timeout)
		}
		if code != 0 || out == "" || !strings.Contains(errOut, "showing built-in definitions only") {
			t.Errorf("timeout %s: expected catalog fallback, exit %d, stderr %q", timeout, code, errOut)
		}
	}
}
