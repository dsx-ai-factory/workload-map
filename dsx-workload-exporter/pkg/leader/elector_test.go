// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

package leader

import (
	"context"
	"sync"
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
	require.False(t, elector.IsLeading())
	_, err := client.CoordinationV1().Leases(leaseNamespace).Get(context.Background(), leaseName, metav1.GetOptions{})
	require.True(t, apierrors.IsNotFound(err), "a replica that is not ready does not touch the Lease: %v", err)

	ready.Store(true)
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)
}

func TestOnlyOneElectorLeadsAndShutdownHandsOver(t *testing.T) {
	client := fake.NewClientset()
	a, b := newTestElector(t, client, "a"), newTestElector(t, client, "b")
	stopA := start(t, a, alwaysReady)
	stopB := start(t, b, alwaysReady)
	require.Eventually(t, func() bool { return a.IsLeading() || b.IsLeading() }, 3*time.Second, 10*time.Millisecond)
	for deadline := time.Now().Add(1500 * time.Millisecond); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		require.False(t, a.IsLeading() && b.IsLeading(), "two replicas never lead at once")
	}

	holder, other, stopHolder, otherName := a, b, stopA, "b"
	if b.IsLeading() {
		holder, other, stopHolder, otherName = b, a, stopB, "a"
	}
	stopHolder()
	require.False(t, holder.IsLeading(), "a stopped replica no longer leads")
	require.Eventually(t, other.IsLeading, 600*time.Millisecond, 10*time.Millisecond,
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
			leadingAtRelease.Store(elector.IsLeading())
		}
		return false, nil, nil
	})
	stop := start(t, elector, alwaysReady)
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)

	stop()
	require.True(t, released.Load(), "the Lease is released when the replica stops")
	require.False(t, leadingAtRelease.Load(), "the replica stopped leading before the Lease was released")
}

func TestElectorStopsLeadingBeforeItReleasesALeaseItCannotRenew(t *testing.T) {
	client := fake.NewClientset()
	elector := newTestElector(t, client, "a")
	var failing atomic.Bool
	leadingAtRelease := make(chan bool, 1)
	client.PrependReactor("update", "leases", func(action clienttesting.Action) (bool, runtime.Object, error) {
		lease := action.(clienttesting.UpdateAction).GetObject().(*coordinationv1.Lease)
		switch {
		case ptr.Deref(lease.Spec.HolderIdentity, "") == "":
			// The release waits, as one sent to a slow API server does.
			leading := elector.IsLeading()
			time.Sleep(300 * time.Millisecond)
			select {
			case leadingAtRelease <- leading || elector.IsLeading():
			default:
			}
		case failing.Load():
			return true, nil, apierrors.NewServiceUnavailable("renewals fail")
		}
		return false, nil, nil
	})
	start(t, elector, alwaysReady)
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)

	failing.Store(true)
	select {
	case leading := <-leadingAtRelease:
		require.False(t, leading, "the replica stopped leading before it released the Lease it could not renew")
	case <-time.After(5 * time.Second):
		t.Fatal("the replica did not release the Lease after its renewals failed")
	}
}

func TestElectorStopsLeadingWhileARenewalHangs(t *testing.T) {
	client := fake.NewClientset()
	elector := newTestElector(t, client, "a")
	renewals := hangRenewals(t, client, "a")
	start(t, elector, alwaysReady)
	// Runs before the elector stops, so a hung renewal cannot block it.
	t.Cleanup(renewals.resume)
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)

	renewals.hang.Store(true)
	renewals.waitHung(t)
	require.Eventually(t, func() bool { return !elector.IsLeading() }, 1200*time.Millisecond, 10*time.Millisecond,
		"the replica stops leading once the renew deadline passes, while client-go still waits on the renewal")

	renewals.hang.Store(false)
	renewals.resume()
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond, "the next renewal restores leading")
}

func TestElectorIgnoresARenewalThatCompletesAfterItStops(t *testing.T) {
	client := fake.NewClientset()
	elector := newTestElector(t, client, "a")
	renewals := hangRenewals(t, client, "a")
	stop := start(t, elector, alwaysReady)
	t.Cleanup(renewals.resume)
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)

	renewals.hang.Store(true)
	renewals.waitHung(t)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		stop()
	}()
	// Well inside the renew deadline, so only stopping ends leading.
	require.Eventually(t, func() bool { return !elector.IsLeading() }, 200*time.Millisecond, 5*time.Millisecond,
		"stopping ends leading at once")

	renewals.hang.Store(false)
	renewals.resume()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the elector did not return")
	}
	require.False(t, elector.IsLeading(), "a renewal sent before the replica stopped does not make it lead again")
}

func TestALateStartCallbackDoesNotMakeAnEndedCampaignLead(t *testing.T) {
	elector := newTestElector(t, fake.NewClientset(), "a")
	campaign, ok := elector.begin(context.Background())
	require.True(t, ok)
	callbacks := elector.campaignConfig(campaign).Callbacks
	elector.held(campaign, time.Now())
	require.True(t, elector.IsLeading())

	// client-go starts OnStartedLeading in a goroutine that can run last.
	callbacks.OnStoppedLeading()
	callbacks.OnStartedLeading(context.Background())
	require.False(t, elector.IsLeading())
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
	require.Eventually(t, elector.IsLeading, 3*time.Second, 10*time.Millisecond)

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
		lost = lost || !elector.IsLeading()
	}
	require.True(t, lost, "the replica stops leading once it cannot renew past the deadline")

	// The other holder stops renewing, and this replica can reach the API again.
	partitioned.Store(false)
	require.Eventually(t, elector.IsLeading, 4*time.Second, 10*time.Millisecond,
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
	require.Eventually(t, restarted.IsLeading, time.Second, 10*time.Millisecond,
		"the restarted holder takes its Lease back without waiting for it to expire")
	require.False(t, standby.IsLeading())
}

func alwaysReady() bool { return true }

// hungRenewals holds the identity's renewals while hang is set, until resume.
type hungRenewals struct {
	hang       atomic.Bool
	hung       chan struct{}
	resumed    chan struct{}
	hungOnce   sync.Once
	resumeOnce sync.Once
}

func hangRenewals(t *testing.T, client *fake.Clientset, identity string) *hungRenewals {
	t.Helper()
	r := &hungRenewals{hung: make(chan struct{}), resumed: make(chan struct{})}
	client.PrependReactor("update", "leases", func(action clienttesting.Action) (bool, runtime.Object, error) {
		lease := action.(clienttesting.UpdateAction).GetObject().(*coordinationv1.Lease)
		if r.hang.Load() && ptr.Deref(lease.Spec.HolderIdentity, "") == identity {
			r.hungOnce.Do(func() { close(r.hung) })
			<-r.resumed
		}
		return false, nil, nil
	})
	return r
}

func (r *hungRenewals) waitHung(t *testing.T) {
	t.Helper()
	select {
	case <-r.hung:
	case <-time.After(3 * time.Second):
		t.Fatal("no renewal was sent")
	}
}

func (r *hungRenewals) resume() { r.resumeOnce.Do(func() { close(r.resumed) }) }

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
