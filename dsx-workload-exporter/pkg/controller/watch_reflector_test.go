// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package controller

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	kruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/rest"
	clienttesting "k8s.io/client-go/testing"
)

// These tests run the real client-go reflector on the exporter's list and watch
// functions, so they check what client-go does, not only what watchResource does.

var reflectorDeployments = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}

// watchErr reads the health error of the watch for key under the state lock.
func watchErr(r *Runtime, key watchKey) error {
	r.state.stateMu.RLock()
	defer r.state.stateMu.RUnlock()
	if w := r.state.watches[key]; w != nil {
		return w.err
	}
	return nil
}

func TestReflectorStreamingListClosedAfterBookmark(t *testing.T) {
	for name, tc := range map[string]struct {
		liveEvent bool
		healthy   bool
	}{
		"closed right after the initial-events-end bookmark": {},
		"closed after one live event":                        {liveEvent: true, healthy: true},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRootLifetimeRuntime(t, Config{})
			r.state.reader.clients.Mapper.(*meta.DefaultRESTMapper).AddSpecific(lifetimeDeploymentGVK, reflectorDeployments, reflectorDeployments, meta.RESTScopeNamespace)
			client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(kruntime.NewScheme(),
				map[schema.GroupVersionResource]string{reflectorDeployments: "DeploymentList"})
			existing := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "existing", "existing")
			bookmark := rootLifetimeObject(lifetimeDeploymentGVK, "", "", "")
			bookmark.SetResourceVersion("10")
			bookmark.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
			done := make(chan struct{})
			t.Cleanup(func() { close(done) })
			retried := make(chan struct{})
			var calls atomic.Int32
			client.PrependWatchReactor("*", func(clienttesting.Action) (bool, watch.Interface, error) {
				if calls.Add(1) > 1 {
					// The reflector retried after the close; hold it so health stays as the
					// close left it.
					close(retried)
					<-done
					return true, watch.NewFake(), nil
				}
				fake := watch.NewFake()
				go func() {
					// A streaming list: the snapshot, its end bookmark, then the live watch.
					fake.Add(existing.DeepCopy())
					fake.Action(watch.Bookmark, bookmark.DeepCopy())
					if tc.liveEvent {
						modified := existing.DeepCopy()
						modified.SetResourceVersion("11")
						fake.Modify(modified)
					}
					fake.Stop()
				}()
				return true, fake, nil
			})
			r.state.reader.clients.Dynamic = client

			key, err := r.state.ensureWatch(t.Context(), lifetimeDeploymentGVK, "", false)
			require.NoError(t, err)
			select {
			case <-retried:
			case <-time.After(10 * time.Second):
				t.Fatal("the reflector did not retry the watch")
			}
			r.state.stateMu.RLock()
			_, cached := r.state.objects[keyOf(refOf(existing))]
			r.state.stateMu.RUnlock()
			// The fake tracker holds nothing, so the object can only come from the stream.
			require.True(t, cached, "the reflector must sync through the streaming list")
			if tc.healthy {
				require.NoError(t, watchErr(r, key))
				return
			}
			require.ErrorIs(t, watchErr(r, key), errShortWatch, "a watch that ends with the snapshot failed")
		})
	}
}

func TestReflectorDroppedWatchConnectionMarksSourceUnhealthy(t *testing.T) {
	if testing.Short() {
		t.Skip("client-go retries a dropped watch for about 10s before it returns")
	}
	var watches atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Query().Get("watch") != "true" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"apps/v1","kind":"DeploymentList","metadata":{"resourceVersion":"5"},"items":[]}`))
			return
		}
		if watches.Add(1) == 1 {
			// The first watch works: a streaming list that ends with its bookmark, then a
			// live watch that the server ends normally after more than shortWatch.
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"type":"BOOKMARK","object":{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"resourceVersion":"5","annotations":{"k8s.io/initial-events-end":"true"}}}}` + "\n"))
			w.(http.Flusher).Flush()
			time.Sleep(shortWatch + 500*time.Millisecond)
			return
		}
		// Then a proxy drops every watch: after its retries, client-go returns an
		// already closed watch with no error.
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = connection.Close()
		}
	}))
	t.Cleanup(server.Close)
	r := newRootLifetimeRuntime(t, Config{})
	r.state.reader.clients.Mapper.(*meta.DefaultRESTMapper).AddSpecific(lifetimeDeploymentGVK, reflectorDeployments, reflectorDeployments, meta.RESTScopeNamespace)
	client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
	require.NoError(t, err)
	r.state.reader.clients.Dynamic = client

	key, err := r.state.ensureWatch(t.Context(), lifetimeDeploymentGVK, "", false)
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		r.state.stateMu.RLock()
		defer r.state.stateMu.RUnlock()
		return r.state.sources[key].synced
	}, 5*time.Second, 10*time.Millisecond, "the first streaming list must sync the source")
	require.NoError(t, watchErr(r, key))
	require.Eventually(t, func() bool { return watchErr(r, key) != nil }, 30*time.Second, 10*time.Millisecond,
		"a dropped watch connection must not leave a synced source healthy")
	require.ErrorIs(t, watchErr(r, key), errShortWatch)
	require.GreaterOrEqual(t, watches.Load(), int32(2))
}

func TestReflectorIncompleteStreamingListKeepsSourceUnhealthy(t *testing.T) {
	for name, tc := range map[string]struct {
		relist  func(fake *watch.FakeWatcher, existing, bookmark *unstructured.Unstructured)
		healthy bool
	}{
		"relist delivers an object, then closes before its bookmark": {
			relist: func(fake *watch.FakeWatcher, existing, _ *unstructured.Unstructured) {
				fake.Add(existing.DeepCopy())
				fake.Stop()
			},
		},
		"relist stays empty past shortWatch, then closes before its bookmark": {
			relist: func(fake *watch.FakeWatcher, _, _ *unstructured.Unstructured) {
				time.Sleep(shortWatch + 200*time.Millisecond)
				fake.Stop()
			},
		},
		"relist completes with its bookmark": {
			relist: func(fake *watch.FakeWatcher, existing, bookmark *unstructured.Unstructured) {
				fake.Add(existing.DeepCopy())
				fake.Action(watch.Bookmark, bookmark.DeepCopy())
			},
			healthy: true,
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRootLifetimeRuntime(t, Config{})
			r.state.reader.clients.Mapper.(*meta.DefaultRESTMapper).AddSpecific(lifetimeDeploymentGVK, reflectorDeployments, reflectorDeployments, meta.RESTScopeNamespace)
			client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(kruntime.NewScheme(),
				map[schema.GroupVersionResource]string{reflectorDeployments: "DeploymentList"})
			existing := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "existing", "existing")
			bookmark := rootLifetimeObject(lifetimeDeploymentGVK, "", "", "")
			bookmark.SetResourceVersion("10")
			bookmark.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
			expired := apierrors.NewResourceExpired("too old resource version").ErrStatus
			done := make(chan struct{})
			t.Cleanup(func() { close(done) })
			settled := make(chan struct{})
			var calls atomic.Int32
			client.PrependWatchReactor("*", func(clienttesting.Action) (bool, watch.Interface, error) {
				fake := watch.NewFake()
				switch calls.Add(1) {
				case 1:
					// A complete streaming list and one live event, then the cached
					// resource version expires.
					go func() {
						fake.Add(existing.DeepCopy())
						fake.Action(watch.Bookmark, bookmark.DeepCopy())
						modified := existing.DeepCopy()
						modified.SetResourceVersion("11")
						fake.Modify(modified)
						fake.Error(&expired)
					}()
				case 2:
					go func() {
						tc.relist(fake, existing, bookmark)
						if tc.healthy {
							close(settled)
						}
					}()
				default:
					// The reflector retries the discarded list; hold it so health stays
					// as the incomplete list left it.
					close(settled)
					<-done
				}
				return true, fake, nil
			})
			r.state.reader.clients.Dynamic = client

			key, err := r.state.ensureWatch(t.Context(), lifetimeDeploymentGVK, "", false)
			require.NoError(t, err)
			select {
			case <-settled:
			case <-time.After(15 * time.Second):
				t.Fatal("the reflector did not finish the new streaming list")
			}
			if tc.healthy {
				require.Eventually(t, func() bool { return watchErr(r, key) == nil }, 5*time.Second, 10*time.Millisecond,
					"a complete snapshot must recover the source")
				return
			}
			r.state.stateMu.RLock()
			_, cached := r.state.objects[keyOf(refOf(existing))]
			r.state.stateMu.RUnlock()
			require.True(t, cached, "the old snapshot stays cached")
			require.ErrorIs(t, watchErr(r, key), errIncompleteSnapshot,
				"an incomplete snapshot must not report the old cached data as healthy")
		})
	}
}

// The reflector times a streaming list's live watch from the end of Replace, so a
// slow Replace must not make a watch that closes right after it look routine.
func TestReflectorStreamingListClosedSoonAfterSlowReplace(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.reader.clients.Mapper.(*meta.DefaultRESTMapper).AddSpecific(lifetimeDeploymentGVK, reflectorDeployments, reflectorDeployments, meta.RESTScopeNamespace)
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(kruntime.NewScheme(),
		map[schema.GroupVersionResource]string{reflectorDeployments: "DeploymentList"})
	existing := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "existing", "existing")
	existing.SetResourceVersion("10")
	bookmark := rootLifetimeObject(lifetimeDeploymentGVK, "", "", "")
	bookmark.SetResourceVersion("10")
	bookmark.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
	updated := existing.DeepCopy()
	updated.SetResourceVersion("20")
	updatedBookmark := bookmark.DeepCopy()
	updatedBookmark.SetResourceVersion("20")
	cachedVersion := func() string {
		r.state.stateMu.RLock()
		defer r.state.stateMu.RUnlock()
		if object := r.state.objects[keyOf(refOf(existing))].object; object != nil {
			return object.GetResourceVersion()
		}
		return ""
	}

	done := make(chan struct{})
	t.Cleanup(func() { close(done) })
	retried, release, abort := make(chan struct{}), make(chan struct{}), make(chan struct{})
	// A failed assertion must not leave the retry held, or cleanup waits on it.
	t.Cleanup(func() { close(abort) })
	var calls atomic.Int32
	client.PrependWatchReactor("*", func(clienttesting.Action) (bool, watch.Interface, error) {
		fake := watch.NewFake()
		switch calls.Add(1) {
		case 1:
			go func() {
				fake.Add(existing.DeepCopy())
				// Holding the state lock keeps Replace applying the snapshot past shortWatch.
				r.state.stateMu.Lock()
				fake.Action(watch.Bookmark, bookmark.DeepCopy())
				time.Sleep(shortWatch + 500*time.Millisecond)
				r.state.stateMu.Unlock()
				for cachedVersion() != "10" {
					time.Sleep(time.Millisecond)
				}
				fake.Stop()
			}()
		case 2:
			// Hold the retry so health stays as the close left it, then deliver the update.
			close(retried)
			select {
			case <-release:
				go func() {
					fake.Add(updated.DeepCopy())
					fake.Action(watch.Bookmark, updatedBookmark.DeepCopy())
				}()
			case <-abort:
			}
		default:
			<-done
		}
		return true, fake, nil
	})
	r.state.reader.clients.Dynamic = client

	key, err := r.state.ensureWatch(t.Context(), lifetimeDeploymentGVK, "", false)
	require.NoError(t, err)
	select {
	case <-retried:
	case <-time.After(10 * time.Second):
		t.Fatal("the reflector did not retry the watch")
	}
	require.ErrorIs(t, watchErr(r, key), errShortWatch,
		"a watch that closes within shortWatch of Replace failed, however long Replace took")
	require.Equal(t, "10", cachedVersion(), "the cache keeps the snapshot until the retry")

	close(release)
	require.Eventually(t, func() bool { return cachedVersion() == "20" && watchErr(r, key) == nil },
		5*time.Second, 10*time.Millisecond, "the retry must deliver the update and recover the source")
}

func TestReflectorStreamingListClosedWhileStateLockIsHeld(t *testing.T) {
	r := newRootLifetimeRuntime(t, Config{})
	r.state.reader.clients.Mapper.(*meta.DefaultRESTMapper).AddSpecific(lifetimeDeploymentGVK, reflectorDeployments, reflectorDeployments, meta.RESTScopeNamespace)
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(kruntime.NewScheme(),
		map[schema.GroupVersionResource]string{reflectorDeployments: "DeploymentList"})
	existing := rootLifetimeObject(lifetimeDeploymentGVK, "ns", "existing", "existing")
	existing.SetResourceVersion("10")
	bookmark := rootLifetimeObject(lifetimeDeploymentGVK, "", "", "")
	bookmark.SetResourceVersion("10")
	bookmark.SetAnnotations(map[string]string{metav1.InitialEventsAnnotationKey: "true"})
	updated := existing.DeepCopy()
	updated.SetResourceVersion("20")
	updatedBookmark := bookmark.DeepCopy()
	updatedBookmark.SetResourceVersion("20")
	cachedVersion := func() string {
		r.state.stateMu.RLock()
		defer r.state.stateMu.RUnlock()
		if object := r.state.objects[keyOf(refOf(existing))].object; object != nil {
			return object.GetResourceVersion()
		}
		return ""
	}

	done := make(chan struct{})
	t.Cleanup(func() { close(done) })
	retried, release, abort, unlocked := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	// A failed assertion must not leave the retry held, or cleanup waits on it.
	t.Cleanup(func() { close(abort) })
	var calls atomic.Int32
	client.PrependWatchReactor("*", func(clienttesting.Action) (bool, watch.Interface, error) {
		fake := watch.NewFake()
		switch calls.Add(1) {
		case 1:
			go func() {
				fake.Add(existing.DeepCopy())
				fake.Action(watch.Bookmark, bookmark.DeepCopy())
				for cachedVersion() != "10" {
					time.Sleep(time.Millisecond)
				}
				// Replace has finished. The stream closes at once, while other work holds
				// the state lock past shortWatch.
				r.state.stateMu.Lock()
				fake.Stop()
				time.Sleep(shortWatch + 400*time.Millisecond)
				r.state.stateMu.Unlock()
				close(unlocked)
			}()
		case 2:
			// Hold the retry so health stays as the close left it, then deliver the update.
			close(retried)
			select {
			case <-release:
				go func() {
					fake.Add(updated.DeepCopy())
					fake.Action(watch.Bookmark, updatedBookmark.DeepCopy())
				}()
			case <-abort:
			}
		default:
			<-done
		}
		return true, fake, nil
	})
	r.state.reader.clients.Dynamic = client

	key, err := r.state.ensureWatch(t.Context(), lifetimeDeploymentGVK, "", false)
	require.NoError(t, err)
	for name, ch := range map[string]chan struct{}{"retry the watch": retried, "release the state lock": unlocked} {
		select {
		case <-ch:
		case <-time.After(10 * time.Second):
			t.Fatalf("the test did not %s", name)
		}
	}
	require.Eventually(t, func() bool { return errors.Is(watchErr(r, key), errShortWatch) },
		2*time.Second, 10*time.Millisecond,
		"a watch that closes right after Replace failed, however long the close waits for the state lock")
	require.Equal(t, "10", cachedVersion(), "the cache keeps the snapshot until the retry")

	close(release)
	require.Eventually(t, func() bool { return cachedVersion() == "20" && watchErr(r, key) == nil },
		5*time.Second, 10*time.Millisecond, "the retry must deliver the update and recover the source")
}
