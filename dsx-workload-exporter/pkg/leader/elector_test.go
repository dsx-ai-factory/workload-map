// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package leader

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	coordinationv1 "k8s.io/api/coordination/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

const (
	leaseName      = "exporter"
	leaseNamespace = "monitoring"
)

func TestNewRejectsTimingsClientGoRejects(t *testing.T) {
	_, err := New(Config{LeaseName: leaseName, LeaseNamespace: leaseNamespace, Identity: "a",
		LeaseDuration: time.Second, RenewDeadline: time.Second, RetryPeriod: 100 * time.Millisecond}, fake.NewClientset().CoordinationV1())
	require.Error(t, err, "the renew deadline must be shorter than the Lease")
}

func TestElectorCampaignsOnlyOnceReady(t *testing.T) {
	client := fake.NewClientset()
	var ready atomic.Bool
	elector := newTestElector(t, client, "a")
	start(t, elector, ready.Load)

	time.Sleep(300 * time.Millisecond)
	require.False(t, elector.Leading())
	_, err := client.CoordinationV1().Leases(leaseNamespace).Get(context.Background(), leaseName, metav1.GetOptions{})
	require.True(t, apierrors.IsNotFound(err), "a replica that is not ready does not touch the Lease: %v", err)

	ready.Store(true)
	require.Eventually(t, elector.Leading, 3*time.Second, 10*time.Millisecond)
}

func TestOnlyOneElectorLeadsAndShutdownHandsOver(t *testing.T) {
	client := fake.NewClientset()
	a, b := newTestElector(t, client, "a"), newTestElector(t, client, "b")
	stopA := start(t, a, alwaysReady)
	stopB := start(t, b, alwaysReady)
	require.Eventually(t, func() bool { return a.Leading() || b.Leading() }, 3*time.Second, 10*time.Millisecond)
	for deadline := time.Now().Add(1500 * time.Millisecond); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		require.False(t, a.Leading() && b.Leading(), "two replicas never lead at once")
	}

	holder, other, stopHolder, otherName := a, b, stopA, "b"
	if b.Leading() {
		holder, other, stopHolder, otherName = b, a, stopB, "a"
	}
	stopHolder()
	require.False(t, holder.Leading(), "a stopped replica no longer leads")
	require.Eventually(t, other.Leading, 600*time.Millisecond, 10*time.Millisecond,
		"the released Lease is taken on the next retry, not after it expires")
	lease, err := client.CoordinationV1().Leases(leaseNamespace).Get(context.Background(), leaseName, metav1.GetOptions{})
	require.NoError(t, err)
	require.Equal(t, otherName, ptr.Deref(lease.Spec.HolderIdentity, ""))
}

func TestElectorStopsLeadingBeforeItReleasesTheLease(t *testing.T) {
	client := fake.NewClientset()
	elector := newTestElector(t, client, "a")
	var released, leadingAtRelease atomic.Bool
	client.PrependReactor("update", "leases", func(action clienttesting.Action) (bool, runtime.Object, error) {
		lease := action.(clienttesting.UpdateAction).GetObject().(*coordinationv1.Lease)
		if ptr.Deref(lease.Spec.HolderIdentity, "") == "" && !released.Swap(true) {
			leadingAtRelease.Store(elector.Leading())
		}
		return false, nil, nil
	})
	stop := start(t, elector, alwaysReady)
	require.Eventually(t, elector.Leading, 3*time.Second, 10*time.Millisecond)

	stop()
	require.True(t, released.Load(), "the Lease is released when the replica stops")
	require.False(t, leadingAtRelease.Load(), "the replica stopped leading before the Lease was released")
}

func TestElectorCampaignsAgainAfterLosingTheLease(t *testing.T) {
	client := fake.NewClientset()
	// The fake client does not reject stale writes as the API server does, so
	// this rejects the replica's own writes while another one holds the Lease,
	// as a conflict or a lost connection to the API server would.
	var partitioned atomic.Bool
	client.PrependReactor("update", "leases", func(action clienttesting.Action) (bool, runtime.Object, error) {
		lease := action.(clienttesting.UpdateAction).GetObject().(*coordinationv1.Lease)
		if partitioned.Load() && ptr.Deref(lease.Spec.HolderIdentity, "") == "a" {
			return true, nil, apierrors.NewServiceUnavailable("partitioned")
		}
		return false, nil, nil
	})
	elector := newTestElector(t, client, "a")
	start(t, elector, alwaysReady)
	require.Eventually(t, elector.Leading, 3*time.Second, 10*time.Millisecond)

	// Another replica holds the Lease and renews it while this one cannot.
	partitioned.Store(true)
	leases := client.CoordinationV1().Leases(leaseNamespace)
	lost := false
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		lease, err := leases.Get(context.Background(), leaseName, metav1.GetOptions{})
		require.NoError(t, err)
		now := metav1.NewMicroTime(time.Now())
		lease.Spec.HolderIdentity, lease.Spec.RenewTime, lease.Spec.AcquireTime = ptr.To("b"), &now, &now
		lease.Spec.LeaseDurationSeconds = ptr.To[int32](1)
		_, err = leases.Update(context.Background(), lease, metav1.UpdateOptions{})
		require.NoError(t, err)
		lost = lost || !elector.Leading()
	}
	require.True(t, lost, "the replica stops leading once it cannot renew past the deadline")

	// The other holder stops renewing, and this replica can reach the API again.
	partitioned.Store(false)
	require.Eventually(t, elector.Leading, 4*time.Second, 10*time.Millisecond,
		"after the other holder's Lease expires, the replica campaigns again and takes it")
}

func TestRestartedHolderTakesItsLeaseBackBeforeItExpires(t *testing.T) {
	client := fake.NewClientset()
	// A holder killed without releasing the Lease left it valid for another 30s.
	now := metav1.NewMicroTime(time.Now())
	_, err := client.CoordinationV1().Leases(leaseNamespace).Create(context.Background(), &coordinationv1.Lease{
		ObjectMeta: metav1.ObjectMeta{Name: leaseName, Namespace: leaseNamespace},
		Spec: coordinationv1.LeaseSpec{
			HolderIdentity: ptr.To("a"), LeaseDurationSeconds: ptr.To[int32](30), AcquireTime: &now, RenewTime: &now,
		},
	}, metav1.CreateOptions{})
	require.NoError(t, err)

	standby := newTestElector(t, client, "b")
	start(t, standby, alwaysReady)
	// The container restarts in the same Pod, so the new process has the same identity.
	restarted := newTestElector(t, client, "a")
	start(t, restarted, alwaysReady)
	require.Eventually(t, restarted.Leading, time.Second, 10*time.Millisecond,
		"the restarted holder takes its Lease back without waiting for it to expire")
	require.False(t, standby.Leading())
}

func alwaysReady() bool { return true }

// newTestElector returns an Elector with short timings, as client-go accepts them.
func newTestElector(t *testing.T, client *fake.Clientset, identity string) *Elector {
	t.Helper()
	elector, err := New(Config{
		LeaseName: leaseName, LeaseNamespace: leaseNamespace, Identity: identity,
		LeaseDuration: time.Second, RenewDeadline: 800 * time.Millisecond, RetryPeriod: 100 * time.Millisecond,
	}, client.CoordinationV1())
	require.NoError(t, err)
	elector.readyPoll = 10 * time.Millisecond
	return elector
}

// start runs elector until the returned function, or the test's end, stops it.
// The function returns once Run has.
func start(t *testing.T, elector *Elector, ready func() bool) func() {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		elector.Run(ctx, ready)
	}()
	stop := func() {
		cancel()
		<-done
	}
	t.Cleanup(stop)
	return stop
}
