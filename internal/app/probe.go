package app

import (
	"context"
	"crypto/tls"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type ProbeResult struct {
	Status     string    `json:"status"`
	HTTPStatus int       `json:"http_status,omitempty"`
	LatencyMS  int64     `json:"latency_ms"`
	CheckedAt  time.Time `json:"checked_at"`
}

func upstreamClient(insecure bool) *http.Client {
	transport := &http.Transport{
		DialContext:     (&net.Dialer{Timeout: 4 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: insecure},
		MaxIdleConns:    32,
		IdleConnTimeout: 60 * time.Second,
	}
	return &http.Client{
		Timeout: 5 * time.Second, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func (a *app) upstream(insecure bool) *http.Client {
	if insecure {
		return a.insecure
	}
	return a.secure
}

func (a *app) probe(ctx context.Context, s Service) *ProbeResult {
	if s.ProbeType == "none" {
		return nil
	}
	start := time.Now()
	out := &ProbeResult{Status: "offline"}
	if s.ProbeType == "http" {
		target, upper := s.URL, 500
		if s.Adapter == "localdns" {
			target, upper = strings.TrimRight(s.URL, "/")+"/healthz", 300
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err == nil {
			res, err := a.upstream(s.Insecure).Do(req)
			if err == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
				res.Body.Close()
				out.HTTPStatus = res.StatusCode
				if res.StatusCode >= 200 && res.StatusCode < upper {
					out.Status = "online"
				}
			}
		}
	} else {
		u, err := url.Parse(s.URL)
		if err == nil {
			port := u.Port()
			if port == "" {
				switch u.Scheme {
				case "ssh":
					port = "22"
				case "https":
					port = "443"
				default:
					port = "80"
				}
			}
			conn, err := a.dialTCP(ctx, "tcp", net.JoinHostPort(u.Hostname(), port))
			if err == nil {
				conn.Close()
				out.Status = "online"
			}
		}
	}
	out.CheckedAt = time.Now().UTC()
	out.LatencyMS = time.Since(start).Milliseconds()
	return out
}

func (a *app) probeOne(ctx context.Context, id string) (Service, bool) {
	rec, ok := a.store.get(id)
	if !ok || rec.ProbeType == "none" {
		return rec.Service, ok
	}
	result := a.probe(ctx, rec.Service)
	if ctx.Err() == nil {
		a.store.saveProbeResults([]record{rec}, []*ProbeResult{result})
		a.observeProbeIfCurrent(rec.Service, rec.Revision, result)
	}
	current, ok := a.store.get(id)
	return current.Service, ok
}

// Saving and opening the menu must not count as two consecutive failures.
// Register the check before returning the save response, even on fast LANs.
func (a *app) probeAfterSave(rec record) {
	done := make(chan struct{})
	a.cacheMu.Lock()
	a.probing[rec.Revision] = done
	a.cacheMu.Unlock()
	a.trackTask(func() {
		a.probeOne(a.ctx, rec.ID)
		a.cacheMu.Lock()
		delete(a.probing, rec.Revision)
		close(done)
		a.cacheMu.Unlock()
	})
}

func (a *app) probeAll(ctx context.Context) error {
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	// Probing only needs the configuration and revision, not a copy of every history.
	a.store.mu.RLock()
	services := sortedRecords(a.store.state.Services)
	a.store.mu.RUnlock()
	if len(services) == 0 {
		return nil
	}
	results := make([]*ProbeResult, len(services))
	jobs := make(chan int)
	var workers sync.WaitGroup
	for range min(8, len(services)) {
		workers.Go(func() {
			for i := range jobs {
				results[i] = a.probe(ctx, services[i].Service)
			}
		})
	}
	for i := range services {
		if ctx.Err() != nil {
			break
		}
		jobs <- i
	}
	close(jobs)
	workers.Wait()
	if err := ctx.Err(); err != nil {
		return err
	}
	a.store.saveProbeResults(services, results)
	for i, result := range results {
		a.observeProbeIfCurrent(services[i].Service, services[i].Revision, result)
	}
	return nil
}

func (a *app) watch(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if err := a.probeAll(ctx); err != nil && ctx.Err() == nil {
			log.Print("周期探活: ", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
