package main

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func drainQueryPort(query string) int {
	s, ok := strings.CutPrefix(query, "waitDrained=")
	if !ok {
		return 0
	}
	port, err := strconv.ParseUint(s, 10, 16)
	if err != nil || s != strconv.FormatUint(port, 10) {
		return 0
	}
	return int(port)
}

func (g *gateway) notifyDrainLocked() {
	if g.drainChanged != nil {
		close(g.drainChanged)
		g.drainChanged = nil
	}
}

// A read-only wait after the ordinary metrics policy check. Never poll a backend
// or wait across a change to the slot that authorized this request.
func (g *gateway) waitDrained(ctx context.Context, authorized *backendSlot, port int) (metrics, int) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	g.mu.Lock()
	defer g.mu.Unlock()
	for {
		if g.lifetime.Err() != nil || g.auto != nil && !time.Now().Before(g.readyUntil) {
			return metrics{}, http.StatusServiceUnavailable
		}
		if ctx.Err() != nil {
			return metrics{}, http.StatusRequestTimeout
		}
		f := g.stats.Failover
		if authorized != g.current || port == g.current.port || port == g.selecting || port == f.StandbyPort && !f.Maintenance {
			return metrics{}, http.StatusConflict
		}
		if _, known := g.retired[port]; !known && port != f.StandbyPort {
			return metrics{}, http.StatusNotFound
		}
		if g.stats.UnconfirmedWritesByPort[port] != 0 {
			return metrics{}, http.StatusConflict
		}
		if g.stats.DrainingByPort[port] == 0 {
			return g.snapshotLocked(), http.StatusOK
		}
		if g.drainChanged == nil {
			g.drainChanged = make(chan struct{})
		}
		changed := g.drainChanged
		g.mu.Unlock()
		select {
		case <-changed:
		case <-ctx.Done():
		case <-g.lifetime.Done():
		}
		g.mu.Lock()
	}
}
