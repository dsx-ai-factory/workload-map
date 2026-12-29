// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// Package leader chooses, through a Kubernetes Lease, the one replica that
// serves workload metrics.
package leader

import (
	"context"
	"log/slog"
	"sync"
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
//
// A replica leads while its last write that named it the holder was sent less
// than RenewDeadline ago. Another replica takes the Lease only LeaseDuration
// after it sees that write, and RenewDeadline is shorter. Leading therefore
// stops in time when renewals stop, even while client-go still waits on a
// renewal or a release.
type Elector struct {
	config leaderelection.LeaderElectionConfig
	lock   resourcelock.Interface
	log    *slog.Logger
	// readyPoll is how often Run checks readiness before it campaigns.
	readyPoll time.Duration

	mu sync.Mutex
	// campaign numbers the running campaign; zero when none runs. The writes
	// of an ended campaign no longer count.
	campaign  uint64
	campaigns uint64
	// leadsUntil is when the last write that named this replica the holder
	// stops counting.
	leadsUntil time.Time
}

// New checks the timings as client-go does, and returns an Elector that has not
// started campaigning.
func New(cfg Config, client coordinationv1.LeasesGetter) (*Elector, error) {
	e := &Elector{
		log:       slog.Default().With("lease", cfg.LeaseNamespace+"/"+cfg.LeaseName, "identity", cfg.Identity),
		readyPoll: time.Second,
		lock: &resourcelock.LeaseLock{
			LeaseMeta:  metav1.ObjectMeta{Name: cfg.LeaseName, Namespace: cfg.LeaseNamespace},
			Client:     client,
			LockConfig: resourcelock.ResourceLockConfig{Identity: cfg.Identity},
		},
	}
	e.config = leaderelection.LeaderElectionConfig{
		Lock:          e.lock,
		LeaseDuration: cfg.LeaseDuration,
		RenewDeadline: cfg.RenewDeadline,
		RetryPeriod:   cfg.RetryPeriod,
		// A replica that stops hands the Lease over at once, instead of
		// leaving the others to wait for it to expire.
		ReleaseOnCancel: true,
		Name:            cfg.LeaseName,
	}
	if _, err := leaderelection.NewLeaderElector(e.campaignConfig(0)); err != nil {
		return nil, err
	}
	return e, nil
}

// IsLeading reports whether this replica holds the Lease now.
func (e *Elector) IsLeading() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.campaign != 0 && time.Now().Before(e.leadsUntil)
}

// Run campaigns for the Lease once ready reports true, so a replica that is
// still starting never takes over from one with a warm cache, and again after
// it loses the Lease, until ctx ends. It stops leading before it releases the
// Lease, so the next holder never serves at the same time, and it returns once
// the Lease is released.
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
		e.end(0, "stopping")
		release()
	})
	defer stop()
	for {
		campaign, ok := e.begin(ctx)
		if !ok {
			return
		}
		elector, err := leaderelection.NewLeaderElector(e.campaignConfig(campaign))
		if err != nil {
			// New accepted the same configuration.
			e.log.Error("cannot campaign for the Lease", "error", err)
			e.end(campaign, "cannot campaign")
			return
		}
		// Run returns after this replica loses the Lease, or after electCtx
		// ends and the Lease is released.
		elector.Run(electCtx)
	}
}

// begin numbers a new campaign, unless ctx has ended.
func (e *Elector) begin(ctx context.Context) (uint64, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ctx.Err() != nil {
		return 0, false
	}
	e.campaigns++
	e.campaign = e.campaigns
	return e.campaign, true
}

// end stops the campaign, or with zero the running one, from leading. Its
// writes that complete later no longer count.
func (e *Elector) end(campaign uint64, reason string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.campaign == 0 || (campaign != 0 && campaign != e.campaign) {
		return
	}
	if !e.leadsUntil.IsZero() {
		e.log.Info("stopped serving workload metrics: serving only diagnostics", "reason", reason)
	}
	e.campaign = 0
	e.leadsUntil = time.Time{}
}

// held records a write, sent at sent, that named this replica the holder.
func (e *Elector) held(campaign uint64, sent time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if campaign == e.campaign {
		e.leadsUntil = sent.Add(e.config.RenewDeadline)
	}
}

// campaignConfig binds the Lease writes and the callbacks to one campaign.
func (e *Elector) campaignConfig(campaign uint64) leaderelection.LeaderElectionConfig {
	cfg := e.config
	cfg.Lock = &campaignLock{Interface: e.lock, elector: e, campaign: campaign}
	cfg.Callbacks = leaderelection.LeaderCallbacks{
		// client-go starts this callback in a goroutine and does not wait for
		// it, so it can run after the campaign ends. Leading follows the Lease
		// writes instead.
		OnStartedLeading: func(context.Context) {
			e.log.Info("holding the Lease: serving workload metrics")
		},
		OnStoppedLeading: func() { e.end(campaign, "lost the Lease") },
		OnNewLeader: func(identity string) {
			if identity != e.lock.Identity() {
				e.log.Info("another replica holds the Lease", "holder", identity)
			}
		},
	}
	return cfg
}

// campaignLock records the campaign's writes that name this replica the
// holder. client-go releases the Lease only after its renewals fail for
// RenewDeadline, or after Run's context ends, so leading has stopped by then.
type campaignLock struct {
	resourcelock.Interface
	elector  *Elector
	campaign uint64
}

func (l *campaignLock) Create(ctx context.Context, record resourcelock.LeaderElectionRecord) error {
	sent := time.Now()
	err := l.Interface.Create(ctx, record)
	if err == nil && record.HolderIdentity == l.Identity() {
		l.elector.held(l.campaign, sent)
	}
	return err
}

func (l *campaignLock) Update(ctx context.Context, record resourcelock.LeaderElectionRecord) error {
	sent := time.Now()
	err := l.Interface.Update(ctx, record)
	if err == nil && record.HolderIdentity == l.Identity() {
		l.elector.held(l.campaign, sent)
	}
	return err
}
