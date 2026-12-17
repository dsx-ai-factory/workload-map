// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package leader chooses, through a Kubernetes Lease, the one replica that
// serves workload metrics.
package leader

import (
	"context"
	"log/slog"
	"sync/atomic"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	coordinationv1 "k8s.io/client-go/kubernetes/typed/coordination/v1"
	"k8s.io/client-go/tools/leaderelection"
	"k8s.io/client-go/tools/leaderelection/resourcelock"
)

// Config names the Lease and this replica, and sets the election timings.
type Config struct {
	LeaseName      string
	LeaseNamespace string
	// Identity names this replica in the Lease, such as its Pod name.
	Identity      string
	LeaseDuration time.Duration
	RenewDeadline time.Duration
	RetryPeriod   time.Duration
}

// Elector campaigns for a Lease and reports whether this replica holds it.
type Elector struct {
	config  leaderelection.LeaderElectionConfig
	leading atomic.Bool
	log     *slog.Logger
	// readyPoll is how often Run checks readiness before it campaigns.
	readyPoll time.Duration
}

// New checks the timings as client-go does, and returns an Elector that has not
// started campaigning.
func New(cfg Config, client coordinationv1.LeasesGetter) (*Elector, error) {
	e := &Elector{log: slog.Default().With("lease", cfg.LeaseNamespace+"/"+cfg.LeaseName, "identity", cfg.Identity), readyPoll: time.Second}
	e.config = leaderelection.LeaderElectionConfig{
		Lock: &resourcelock.LeaseLock{
			LeaseMeta:  metav1.ObjectMeta{Name: cfg.LeaseName, Namespace: cfg.LeaseNamespace},
			Client:     client,
			LockConfig: resourcelock.ResourceLockConfig{Identity: cfg.Identity},
		},
		LeaseDuration: cfg.LeaseDuration,
		RenewDeadline: cfg.RenewDeadline,
		RetryPeriod:   cfg.RetryPeriod,
		// A replica that stops hands the Lease over at once, instead of
		// leaving the others to wait for it to expire.
		ReleaseOnCancel: true,
		Name:            cfg.LeaseName,
		Callbacks: leaderelection.LeaderCallbacks{
			OnStartedLeading: func(context.Context) {
				e.leading.Store(true)
				e.log.Info("holding the Lease: serving workload metrics")
			},
			OnStoppedLeading: func() {
				if e.leading.Swap(false) {
					e.log.Info("lost the Lease: serving only diagnostics")
				}
			},
			OnNewLeader: func(identity string) {
				if identity != cfg.Identity {
					e.log.Info("another replica holds the Lease", "holder", identity)
				}
			},
		},
	}
	if _, err := leaderelection.NewLeaderElector(e.config); err != nil {
		return nil, err
	}
	return e, nil
}

// Leading reports whether this replica holds the Lease now.
func (e *Elector) Leading() bool {
	return e.leading.Load()
}

// Run campaigns for the Lease once ready reports true, so a replica that is
// still starting never takes over from one with a warm cache, and again after
// it loses the Lease, until ctx ends. When ctx ends, it stops leading before it
// releases the Lease, so the next holder never serves at the same time, and it
// returns once the Lease is released.
func (e *Elector) Run(ctx context.Context, ready func() bool) {
	ticker := time.NewTicker(e.readyPoll)
	for !ready() {
		select {
		case <-ctx.Done():
			ticker.Stop()
			return
		case <-ticker.C:
		}
	}
	ticker.Stop()

	// The elector runs on its own context, so leading always stops first.
	electCtx, release := context.WithCancel(context.Background())
	defer release()
	stop := context.AfterFunc(ctx, func() {
		e.leading.Store(false)
		release()
	})
	defer stop()
	for electCtx.Err() == nil {
		elector, err := leaderelection.NewLeaderElector(e.config)
		if err != nil {
			// New accepted the same configuration.
			e.log.Error("cannot campaign for the Lease", "error", err)
			return
		}
		// Run returns after this replica loses the Lease, or after electCtx
		// ends and the Lease is released.
		elector.Run(electCtx)
	}
}
