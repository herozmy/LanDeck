package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
)

type localDNSClient struct {
	base string
	http *http.Client
}

func (a *app) localDNSClient(s Service) localDNSClient {
	return localDNSClient{strings.TrimRight(s.URL, "/") + "/api/v1/", a.upstream(s.Insecure)}
}

// Never relay upstream error bodies, request URLs, or transport errors to the client or audit log.
func (c localDNSClient) request(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return errors.New("LocalDNS 请求数据无效")
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, reader)
	if err != nil {
		return errors.New("LocalDNS 请求地址无效")
	}
	if reader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return errors.New("无法连接 LocalDNS，请检查地址、证书和网络")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("LocalDNS 请求失败（HTTP %d）", res.StatusCode)
	}
	if out == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		return nil
	}
	const maxResponse = 4 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse {
		return errors.New("LocalDNS 响应读取失败或超出大小限制")
	}
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) || json.Unmarshal(data, out) != nil {
		return errors.New("LocalDNS 响应格式无效")
	}
	return nil
}

type localDNSFeatures map[string]any

func validLocalDNSFeature(name string, value any) bool {
	switch name {
	case "request_blocking", "block_special_qtypes", "adguard", "block_aaaa", "full_cache", "route_cache":
		_, ok := value.(bool)
		return ok
	case "client_policy":
		policy, ok := value.(string)
		return ok && slices.Contains([]string{"normal", "listed_proxy_only", "listed_direct"}, policy)
	}
	return false
}

func (f localDNSFeatures) sanitize() {
	for key, value := range f {
		if !validLocalDNSFeature(key, value) && !(key == "prefer_family" && value == "none") {
			delete(f, key)
		}
	}
}

type localDNSStats struct {
	Total            int64 `json:"total"`
	CacheHits        int64 `json:"cache_hits"`
	Errors           int64 `json:"errors"`
	Domestic         int64 `json:"domestic"`
	Foreign          int64 `json:"foreign"`
	ForeignECS       int64 `json:"foreign_ecs"`
	FakeIP           int64 `json:"fakeip"`
	Blocked          int64 `json:"blocked"`
	AdguardBlocked   int64 `json:"adguard_blocked"`
	Rewritten        int64 `json:"rewritten"`
	OverloadRejected int64 `json:"overload_rejected"`
	Local            int64 `json:"local"`
}

type localDNSUpstream struct {
	Group         string  `json:"group"`
	Tag           string  `json:"tag"`
	Protocol      string  `json:"protocol"`
	Addr          string  `json:"addr"`
	Requests      int64   `json:"requests"`
	Errors        int64   `json:"errors"`
	Timeouts      int64   `json:"timeouts"`
	State         string  `json:"state"`
	SuspendedFor  int64   `json:"suspended_for_s"`
	SuspendReason string  `json:"suspend_reason"`
	SRTT          float64 `json:"srtt_ms"`
	LatencyP50    float64 `json:"latency_p50_ms"`
	LatencyP90    float64 `json:"latency_p90_ms"`
	LatencyP99    float64 `json:"latency_p99_ms"`
	LastErrorUnix int64   `json:"last_error_unix"`
	LastError     string  `json:"last_error"`
	RecentErrors  []struct {
		Time  int64  `json:"time"`
		Error string `json:"error"`
	} `json:"recent_errors"`
	Unhealthy bool `json:"unhealthy"`
}

// Upstream diagnostics can contain full URLs, proxy credentials or headers.
func localDNSDiagnostic(raw string) string {
	if raw == "" {
		return ""
	}
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "超时"), strings.Contains(lower, "timeout"), strings.Contains(lower, "deadline exceeded"):
		return "等待回应超时"
	case strings.Contains(lower, "refused"):
		return "连接被拒绝"
	case strings.Contains(lower, "certificate"):
		return "证书校验失败"
	default:
		return "上游请求失败"
	}
}

func (u *localDNSUpstream) sanitize() {
	if strings.ContainsAny(u.Addr, "@/?#") {
		addr, err := url.Parse(u.Addr)
		u.Addr = ""
		if err == nil {
			u.Addr = addr.Host
		}
	}
	u.LastError = localDNSDiagnostic(u.LastError)
	u.SuspendReason = localDNSDiagnostic(u.SuspendReason)
	for i := range u.RecentErrors {
		u.RecentErrors[i].Error = localDNSDiagnostic(u.RecentErrors[i].Error)
	}
	u.Unhealthy = u.State == "suspended" || u.SuspendedFor > 0 || len(u.RecentErrors) > 0
}

type localDNSStatus struct {
	Version      string             `json:"version"`
	Allocator    string             `json:"allocator"`
	DNSListen    string             `json:"dns_listen"`
	APIListen    string             `json:"api_listen"`
	Features     localDNSFeatures   `json:"features"`
	CacheEntries int64              `json:"cache_entries"`
	Stats        localDNSStats      `json:"stats"`
	Upstreams    []localDNSUpstream `json:"upstream_stats"`
}

type localDNSQueryStats struct {
	TotalQueries      int64   `json:"total_queries"`
	AverageDurationMS float64 `json:"average_duration_ms"`
	LiveDomainCount   int64   `json:"live_domain_count"`
	ClientCount       int64   `json:"client_count"`
	DomainCount       int64   `json:"domain_count"`
	Capturing         *bool   `json:"capturing"`
	Capacity          int64   `json:"capacity"`
}

type localDNSQueryStatus struct {
	Capturing     *bool `json:"capturing"`
	DroppedBlocks int64 `json:"dropped_blocks"`
}

type localDNSCacheSettings struct {
	CacheMemoryMB int64 `json:"cache_memory_mb"`
	DefaultMB     int64 `json:"default_mb"`
	RestartNeeded bool  `json:"restart_needed"`
	Caches        []struct {
		Tag          string `json:"tag"`
		Key          string `json:"key"`
		Entries      int64  `json:"entries"`
		Bytes        int64  `json:"bytes"`
		BudgetBytes  int64  `json:"budget_bytes"`
		MaxEntries   int64  `json:"max_entries"`
		StaleTTL     int64  `json:"stale_ttl"`
		SaveInterval int64  `json:"save_interval"`
	} `json:"caches"`
}

type localDNSDashboard struct {
	Status      *localDNSStatus        `json:"status"`
	QueryStats  *localDNSQueryStats    `json:"querylog_stats"`
	QueryStatus *localDNSQueryStatus   `json:"querylog_status"`
	Cache       *localDNSCacheSettings `json:"cache_settings"`
	Features    localDNSFeatures       `json:"features"`
	Aliases     map[string]string      `json:"client_aliases"`
	Overview    localDNSOverview       `json:"overview"`
	Warnings    []string               `json:"warnings"`
}

// Publish a section only after decoding succeeds. A partial decode could misreport a switch.
func localDNSGet[T any](ctx context.Context, c localDNSClient, path string, out *T) error {
	var value T
	if err := c.request(ctx, http.MethodGet, path, nil, &value); err != nil {
		return err
	}
	*out = value
	return nil
}

func (c localDNSClient) dashboard(ctx context.Context) (localDNSDashboard, error) {
	d := localDNSDashboard{Warnings: []string{}}
	var wg sync.WaitGroup
	sections := []struct {
		label string
		fetch func() error
		err   error
	}{
		{"运行状态", func() error { return localDNSGet(ctx, c, "status", &d.Status) }, nil},
		{"查询统计", func() error { return localDNSGet(ctx, c, "querylog/stats", &d.QueryStats) }, nil},
		{"日志捕获状态", func() error { return localDNSGet(ctx, c, "querylog/status", &d.QueryStatus) }, nil},
		{"缓存池", func() error { return localDNSGet(ctx, c, "cache/settings", &d.Cache) }, nil},
		{"功能开关", func() error { return localDNSGet(ctx, c, "features", &d.Features) }, nil},
		{"客户端别名", func() error { return localDNSGet(ctx, c, "client-aliases", &d.Aliases) }, nil},
	}
	for i := range sections {
		section := &sections[i]
		wg.Go(func() { section.err = section.fetch() })
	}
	wg.Wait()
	for _, section := range sections {
		if section.err != nil {
			d.Warnings = append(d.Warnings, "无法读取"+section.label+" · "+section.err.Error())
		}
	}
	if len(d.Warnings) == len(sections) {
		return d, errors.New("无法读取 LocalDNS 数据，请检查网络和服务地址")
	}
	if d.Status != nil {
		d.Status.Features.sanitize()
		for i := range d.Status.Upstreams {
			d.Status.Upstreams[i].sanitize()
		}
		if d.Features == nil {
			d.Features = d.Status.Features
		}
	}
	d.Features.sanitize()
	d.Overview = d.overview()
	return d, nil
}

type localDNSLog struct {
	QueryTime    int64   `json:"query_time"`
	ClientIP     string  `json:"client_ip"`
	QueryName    string  `json:"query_name"`
	QueryType    string  `json:"query_type"`
	QueryClass   string  `json:"query_class"`
	DomainSet    string  `json:"domain_set"`
	ResponseCode string  `json:"response_code"`
	DurationMS   float64 `json:"duration_ms"`
	TraceID      string  `json:"trace_id"`
	Cache        bool    `json:"cache"`
	Answers      []struct {
		Data string `json:"data"`
	} `json:"answers"`
	Learning        string `json:"learning"`
	UpstreamAttempt string `json:"upstream_attempt"`
}

type localDNSEntries struct {
	Logs       []localDNSLog `json:"logs"`
	Pagination struct {
		CurrentPage int   `json:"current_page"`
		TotalPages  int   `json:"total_pages"`
		TotalItems  int64 `json:"total_items"`
		Limit       int   `json:"limit"`
	} `json:"pagination"`
	Filters struct {
		QueryTypes    []string `json:"query_types"`
		DomainSets    []string `json:"domain_sets"`
		ResponseCodes []string `json:"response_codes"`
	} `json:"filters"`
}

type localDNSRank struct {
	Key   string `json:"key"`
	Count int64  `json:"count"`
}
