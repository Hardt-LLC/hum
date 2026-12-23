package main

import (
	"context"
	"regexp"
	"time"
)

type failoverConfig struct {
	StandbyPort  int    `json:"standbyPort"`
	DeploymentID string `json:"deploymentId"`
}

var deploymentIDPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)

func (c *failoverConfig) valid(edgePort, activePort int) bool {
	return c.StandbyPort > 0 && c.StandbyPort <= 65535 && c.StandbyPort != edgePort && c.StandbyPort != activePort && deploymentIDPattern.MatchString(c.DeploymentID)
}

type failoverMetrics struct {
	StandbyPort             int    `json:"standbyPort"`
	State                   string `json:"state"`
	Reason                  string `json:"reason"`
	LastSwitchReason        string `json:"lastSwitchReason,omitempty"`
	LastActiveFailureReason string `json:"lastActiveFailureReason,omitempty"`
	LastRejectionReason     string `json:"lastRejectionReason,omitempty"`
	ConsecutiveFailures     uint64 `json:"consecutiveFailures"`
	ActiveProbeFailures     uint64 `json:"activeProbeFailures"`
	CandidateRejections     uint64 `json:"candidateRejections"`
}

const (
	probeInterval    = 2 * time.Second
	failureThreshold = 3
	switchHold       = 30 * time.Second
	sampleFreshness  = 12 * time.Second // 2s interval + three bounded 3s checks + scheduling margin
)

// The sole routing writer after startup in automatic mode. Sleep between
// completed samples; slow probes must not queue up and simulate an outage.
func (g *gateway) monitor(ctx context.Context) {
	t := time.NewTimer(probeInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			g.sample(ctx, time.Now)
			t.Reset(probeInterval)
		}
	}
}

// Per listener: one startup scan, at most two subsequent scans per rolling
// minute, and at most two keyed checks per two-second health sample. At 64
// principals that still fits the native 480 keyed probes/minute budget. Both
// recovery and standby validation share this limit, successful or otherwise.
func (g *gateway) tryFull(ctx context.Context, port int, now func() time.Time) (bool, error) {
	index := 0
	if port == g.auto.StandbyPort {
		index = 1
	}
	if now().Before(g.nextFull[index]) {
		return false, nil
	}
	err := g.validate(ctx, port)
	g.nextFull[index] = now().Add(switchHold)
	return true, err
}

// Called with g.mu held. Admission, readiness and publication change together.
func (g *gateway) healthyLocked(now time.Time, reason string) {
	g.readyUntil = now.Add(sampleFreshness)
	f := &g.stats.Failover
	f.ConsecutiveFailures = 0
	f.State, f.Reason = "healthy", reason
}

func (g *gateway) sample(ctx context.Context, now func() time.Time) {
	m := g.snapshot()
	issue := g.healthIssue(ctx, m.Port)
	if ctx.Err() != nil {
		return
	}
	f := &g.stats.Failover
	if issue == "" {
		g.mu.Lock()
		at := now()
		if at.Before(g.readyUntil) {
			g.healthyLocked(at, "active_ready")
			g.mu.Unlock()
			return
		}
		// A missed/failed sample breaks continuity. A database and one key
		// cannot vouch for other users' bindings when that port comes back.
		g.readyUntil = time.Time{}
		f.State, f.Reason = "validating", "active_revalidation"
		g.mu.Unlock()
		attempted, err := g.tryFull(ctx, m.Port, now)
		if ctx.Err() != nil {
			return
		}
		if !attempted || err == nil {
			g.mu.Lock()
			if attempted {
				g.healthyLocked(now(), "active_recovered")
			} else {
				f.State, f.Reason = "degraded", "active_validation_hold"
			}
			g.mu.Unlock()
			return
		}
		issue = "active_revalidation_failed"
	}

	g.mu.Lock()
	g.readyUntil = time.Time{} // keep old slots alive only for admitted traffic
	f.ActiveProbeFailures++
	f.ConsecutiveFailures++
	f.State, f.Reason, f.LastActiveFailureReason = "degraded", issue, issue
	if f.ConsecutiveFailures < failureThreshold {
		g.mu.Unlock()
		return
	}
	if now().Before(g.nextAttempt) {
		f.Reason = "switch_hold_down"
		g.mu.Unlock()
		return
	}
	f.State, f.Reason = "validating", "consecutive_active_probe_failures"
	candidate := f.StandbyPort
	g.mu.Unlock()

	// After three failed active samples, publish only a fully validated
	// standby. Do not undo that decision based on a cheap active-port probe.
	attempted, err := g.tryFull(ctx, candidate, now)
	g.mu.Lock()
	defer g.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	if !attempted {
		f.State, f.Reason = "degraded", "standby_validation_hold"
		return
	}
	g.nextAttempt = now().Add(switchHold)
	if err != nil {
		g.stats.Rejected++
		f.CandidateRejections++
		f.State, f.Reason = "degraded", "candidate_rejected"
		f.LastRejectionReason = err.Error()
		return
	}
	g.publishLocked(candidate)
	f.StandbyPort = m.Port
	f.LastSwitchReason = "consecutive_active_probe_failures"
	g.healthyLocked(now(), "switched")
}
