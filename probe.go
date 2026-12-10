package main

import (
	"context"
	"crypto/tls"
	"log"
	"net"
	"net/http"
	"net/url"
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
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
		if err == nil {
			res, err := a.upstream(s.Insecure).Do(req)
			if err == nil {
				res.Body.Close()
				out.HTTPStatus = res.StatusCode
				if res.StatusCode >= 200 && res.StatusCode < 500 {
					out.Status = "online"
				}
			}
		}
	} else {
		u, err := url.Parse(s.URL)
		if err == nil {
			port := u.Port()
			if port == "" {
				port = "80"
				if u.Scheme == "https" {
					port = "443"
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

func (a *app) probeAll(ctx context.Context) error {
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	services := a.store.list()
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
	return a.store.update(func(st *state) error {
		for i, previous := range services {
			if current, ok := st.Services[previous.ID]; ok && current.Revision == previous.Revision {
				current.Probe = results[i]
				st.Services[current.ID] = current
			}
		}
		return nil
	})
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
