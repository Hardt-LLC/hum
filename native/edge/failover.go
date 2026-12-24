package main

import (
	"context"
	"errors"
	"regexp"
	"time"
)

type failoverConfig struct {
	StandbyPort  int             `json:"standbyPort"`
	DeploymentID string          `json:"deploymentId"`
	Maintenance  maintenanceFlag `json:"maintenance,omitempty"`
}

// In particular, don't let encoding/json interpret null as a request to rearm.
// Omitting the flag retains the normal automatic failover configuration.
type maintenanceFlag bool

func (m *maintenanceFlag) UnmarshalJSON(raw []byte) error {
	switch string(raw) {
	case "true":
		*m = true
	case "false":
		*m = false
	default:
		return errors.New("maintenance must be true or false")
	}
	return nil
}

var deploymentIDPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)

func (c *failoverConfig) valid(edgePort, activePort int) bool {
	return c.StandbyPort > 0 && c.StandbyPort <= 65535 && c.StandbyPort != edgePort && c.StandbyPort != activePort && deploymentIDPattern.MatchString(c.DeploymentID)
}

type failoverMetrics struct {
	StandbyPort             int    `json:"standbyPort"`
	Maintenance             bool   `json:"maintenance,omitempty"`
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

// Sleep between completed samples; slow probes must not queue up and simulate an outage.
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
// automatic recovery and operator handoffs share this limit, successful or otherwise.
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

// A SIGHUP may select only a member of the original pair. A failed handoff
// never changes routing, maintenance policy or the active slot's health lease.
func (g *gateway) planned(ctx context.Context, port int, maintenance bool) error {
	g.routing.Lock()
	defer g.routing.Unlock()
	g.mu.Lock()
	defer g.mu.Unlock()
	f := &g.stats.Failover
	if err := ctx.Err(); err != nil {
		return err
	}
	if port != g.current.port {
		if port != f.StandbyPort || time.Now().Before(g.nextAttempt) {
			g.stats.Rejected++
			return errors.New("handoff refused: outside current pair or switch hold-down; check gateway status")
		}
		g.selecting = port
		g.notifyDrainLocked()
		g.mu.Unlock()
		attempted, err := g.tryFull(ctx, port, time.Now)
		g.mu.Lock()
		g.selecting = 0
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !attempted {
			g.stats.Rejected++
			return errors.New("handoff refused: candidate validation is on hold; retry after 30 seconds")
		}
		g.nextAttempt = time.Now().Add(switchHold)
		if err != nil {
			g.rejectCandidateLocked(err)
			return err
		}
		g.promoteLocked(port, time.Now(), "operator_handoff")
	}
	if f.Maintenance != maintenance {
		f.Maintenance = maintenance
		g.notifyDrainLocked()
	}
	return nil
}

func (g *gateway) rejectCandidateLocked(err error) {
	g.stats.Rejected++
	g.stats.Failover.CandidateRejections++
	g.stats.Failover.LastRejectionReason = err.Error()
}

func (g *gateway) promoteLocked(port int, now time.Time, reason string) {
	g.stats.Failover.StandbyPort = g.current.port
	g.stats.Failover.LastSwitchReason = reason
	g.publishLocked(port)
	g.healthyLocked(now, "switched")
}

func (g *gateway) sample(ctx context.Context, now func() time.Time) {
	// The monitor is single-threaded. Keep refreshing the active lease even
	// while an operator is waiting for the standby's full principal scan.
	g.mu.Lock()
	active := g.current
	g.mu.Unlock()
	issue := g.healthIssue(ctx, active.port)
	g.mu.Lock()
	if ctx.Err() != nil || active != g.current {
		g.mu.Unlock()
		return
	}
	if at := now(); issue == "" && at.Before(g.readyUntil) {
		g.healthyLocked(at, "active_ready")
		g.mu.Unlock()
		return
	}
	g.readyUntil = time.Time{} // quarantine before waiting for the promotion lock
	g.mu.Unlock()

	g.routing.Lock()
	defer g.routing.Unlock()
	g.mu.Lock()
	if ctx.Err() != nil || active != g.current {
		g.mu.Unlock()
		return
	}
	f := &g.stats.Failover
	if issue == "" {
		// A missed/failed sample breaks continuity. A database and one key
		// cannot vouch for other users' bindings when that port comes back.
		f.State, f.Reason = "validating", "active_revalidation"
		g.mu.Unlock()
		attempted, err := g.tryFull(ctx, active.port, now)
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
		g.mu.Lock()
	}

	f.ActiveProbeFailures++
	f.ConsecutiveFailures++
	f.State, f.Reason, f.LastActiveFailureReason = "degraded", issue, issue
	if f.ConsecutiveFailures < failureThreshold {
		g.mu.Unlock()
		return
	}
	if f.Maintenance {
		f.Reason = "standby_in_maintenance"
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
		g.rejectCandidateLocked(err)
		f.State, f.Reason = "degraded", "candidate_rejected"
		return
	}
	g.promoteLocked(candidate, now(), "consecutive_active_probe_failures")
}
