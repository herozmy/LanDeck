package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const localDNSStatusJSON = `{
    "version":"FJMOS","allocator":"jemalloc","dns_listen":"[::]:53","api_listen":"0.0.0.0:9099",
    "features":{"full_cache":true,"client_policy":"normal"},"cache_entries":24991,
    "stats":{"total":2872533,"cache_hits":2855285,"errors":24,"domestic":1651674,"foreign":137301,"foreign_ecs":137746,"fakeip":455602,"blocked":388243,"local":6967},
    "upstream_stats":[{"tag":"阿里UDP","addr":"223.5.5.5","protocol":"udp","state":"suspended","suspended_for_s":0,"last_error":"等待回应超时","suspend_reason":"token=private-marker","socks5":"private-marker","recent_errors":[{"time":1798234810,"error":"等待回应超时 private-marker"}]},
    {"tag":"上游二","addr":"https://user:private-marker@dns.invalid/private-marker","recent_errors":[]},
    {"tag":"上游三","recent_errors":[{"time":1798234810,"error":"private-marker"}]}]}`
const localDNSCacheJSON = `{"cache_memory_mb":128,"default_mb":128,"restart_needed":false,"caches":[
    {"tag":"cache_main","key":"main","entries":24991,"bytes":7938772,"budget_bytes":80530636,"max_entries":300000,"stale_ttl":604800,"save_interval":1800},
    {"tag":"cache_alt","key":"alt-2","entries":0,"bytes":10,"budget_bytes":2000,"max_entries":200}]}`
const localDNSLogJSON = `{"query_time":1798712840593,"client_ip":"10.10.10.10","query_name":"av1.xdrig.com","query_type":"A","query_class":"IN","domain_set":"cache_main","response_code":"NOERROR","duration_ms":0.49,"trace_id":"","cache":true,"answers":[{"data":"28.0.3.119"}],"learning":"none evidence=none","upstream_attempt":""}`

// rosTestServer uses httptest.NewServer on a host, and the same handler with
// mockHTTP (NewRecorder + RoundTripper) if the sandbox forbids loopback.
func localDNSFixture(t *testing.T, handler http.HandlerFunc) (*app, http.Handler, string) {
	t.Helper()
	a, _ := testApp(t)
	base := rosTestServer(t, a, false, handler)
	h := a.routes(nil)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", Service{Name: "家庭 DNS", Adapter: "localdns", URL: base + "/", ProbeType: "none"}, 201))
	if s.HasCredential || s.AuthMode != "" || s.URL != base {
		t.Fatalf("bad LocalDNS service: %+v", s)
	}
	return a, h, "/api/localdns/" + s.ID
}

func checkNoLocalDNSWrites(t *testing.T, a *app) func() {
	t.Helper()
	before, err := os.Stat(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		a.tasks.Wait()
		after, err := os.Stat(a.store.path)
		if err != nil || !os.SameFile(before, after) || before.ModTime() != after.ModTime() {
			t.Fatal("read-only LocalDNS activity persisted state", err)
		}
	}
}

func TestLocalDNSConnectionAndHealthProbe(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	var health, version atomic.Int32
	health.Store(200)
	base := rosTestServer(t, a, false, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected method or credentials")
		}
		switch r.URL.Path {
		case "/proxy/healthz":
			w.WriteHeader(int(health.Load()))
			fmt.Fprint(w, "ok\n")
		case "/proxy/api/v1/status":
			version.Add(1)
			fmt.Fprint(w, localDNSStatusJSON)
		default:
			t.Error(r.URL)
			w.WriteHeader(404)
		}
	}) + "/proxy"
	for _, bad := range []string{"tcp://dns.invalid:53", "http://user:password@dns.invalid", base + "?query", base + "#frag", ""} {
		request(t, h, "POST", "/api/localdns/test", map[string]any{"url": bad}, 400)
	}
	request(t, h, "POST", "/api/localdns/test", map[string]any{"url": base, "password": "no"}, 400)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", map[string]any{"adapter_type": "localdns", "name": "测试", "url": base + "///", "has_credential": true, "password": "private-marker"}, 201))
	a.tasks.Wait()
	rec, _ := a.store.get(s.ID)
	if s.URL != base || s.ProbeType != "http" || s.HasCredential || len(rec.Credential) > 0 || rec.Probe == nil || rec.Probe.Status != "online" {
		t.Fatalf("unexpected service: %+v", rec.Service)
	}
	defer checkNoLocalDNSWrites(t, a)()
	result := readJSON[map[string]any](t, request(t, h, "POST", "/api/localdns/test", map[string]string{"url": base + "/"}, 200))
	if result["version"] != "FJMOS" || result["online"] != true || result["dns_listen"] != "[::]:53" {
		t.Fatal(result)
	}
	for _, code := range []int32{200, 204, 302, 404, 500} {
		health.Store(code)
		current, ok := a.probeOne(t.Context(), s.ID)
		if !ok || current.URL != base || current.Probe.HTTPStatus != int(code) || (current.Probe.Status == "online") != (code < 300) {
			t.Fatal(code, current)
		}
	}
	request(t, h, "POST", "/api/localdns/test", map[string]string{"url": base}, 502)
	if version.Load() != 1 {
		t.Fatal("status must only be fetched after successful health check")
	}
}

func TestLocalDNSDashboard(t *testing.T) {
	replies := map[string]string{
		"status":          localDNSStatusJSON,
		"querylog/stats":  `{"total_queries":2872533,"average_duration_ms":0.49,"live_domain_count":3399,"client_count":1,"domain_count":22290,"capturing":false,"capacity":100000}`,
		"querylog/status": `{"capturing":true,"dropped_blocks":0}`,
		"cache/settings":  localDNSCacheJSON,
		"features":        `{"adguard":false,"full_cache":true,"prefer_family":"none","client_policy":"private-marker","token":"private-marker"}`,
		"client-aliases":  `{"10.10.10.10":"ROS"}`,
	}
	var calls atomic.Int32
	ready := make(chan struct{})
	var mode atomic.Int32
	a, h, path := localDNSFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error(r.Method)
		}
		key := strings.TrimPrefix(r.URL.Path, "/api/v1/")
		if calls.Add(1) == 6 {
			close(ready)
		}
		select {
		case <-ready:
		case <-time.After(2 * time.Second):
			t.Error("dashboard requests were serialized")
			w.WriteHeader(500)
			return
		}
		if mode.Load() == 2 || mode.Load() == 1 && (key == "features" || key == "querylog/status") {
			http.Error(w, "private-marker", 503)
			return
		}
		if mode.Load() == 1 && key == "querylog/stats" {
			fmt.Fprint(w, `{"total_queries":99,"client_count":"bad"}`)
			return
		}
		if mode.Load() == 3 && key == "status" {
			fmt.Fprint(w, strings.Repeat("x", 4<<20+1))
			return
		}
		data, ok := replies[key]
		if !ok {
			t.Error(r.URL)
		}
		fmt.Fprint(w, data)
	})
	defer checkNoLocalDNSWrites(t, a)()
	get := func() localDNSDashboard {
		res := request(t, h, "GET", path+"/dashboard", nil, 200)
		if strings.Contains(res.Body.String(), "private-marker") {
			t.Fatal("diagnostics or invalid settings leaked")
		}
		return readJSON[localDNSDashboard](t, res)
	}
	d := get()
	o := d.Overview
	if calls.Load() != 6 || len(d.Warnings) != 0 || d.Status.Stats.Domestic != 1651674 || d.Features["adguard"] != false || d.Aliases["10.10.10.10"] != "ROS" || d.Status.Upstreams[0].RecentErrors[0].Error != "等待回应超时" {
		t.Fatal(d)
	}
	if *o.TotalQueries != 2872533 || *o.ClientCount != 1 || *o.AverageDurationMS != 0.49 || !*o.Capturing || *o.CacheEntries != 24991 || *o.CacheBytes != 7938782 || *o.BudgetBytes != 80532636 || *o.Healthy != 1 || *o.Unhealthy != 2 {
		t.Fatal(o)
	}
	mode.Store(1)
	d = get()
	if len(d.Warnings) != 3 || d.QueryStats != nil || d.Overview.AverageDurationMS != nil || *d.Overview.TotalQueries != 2872533 || d.Features["full_cache"] != true || d.Overview.Capturing != nil {
		t.Fatal(d)
	}
	mode.Store(2)
	request(t, h, "GET", path+"/dashboard", nil, 502)
	mode.Store(3)
	d = get()
	if len(d.Warnings) != 1 || d.Status != nil || *d.Overview.CacheEntries != 24991 || *d.Overview.TotalQueries != 2872533 {
		t.Fatal(d)
	}
	request(t, h, "GET", "/api/localdns/missing/dashboard", nil, 404)
}

func TestLocalDNSQueryLogAndRank(t *testing.T) {
	var calls atomic.Int32
	filtered := url.Values{"page": {"2"}, "limit": {"200"}, "q": {"av1.xdrig.com&x=1"}, "exact": {"true"}, "query_type": {"A"}, "domain_set": {"cache_main"}, "response_code": {"NOERROR"}, "client_contains": {"10.10.10."}}
	a, h, path := localDNSFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "GET" {
			t.Error(r.Method)
		}
		switch r.URL.Path {
		case "/api/v1/querylog/entries":
			q := r.URL.Query()
			if !reflect.DeepEqual(q, filtered) && q.Encode() != "limit=50&page=1" {
				t.Error(q)
			}
			fmt.Fprintf(w, `{"logs":[%s],"pagination":{"current_page":%s,"total_pages":500,"total_items":100000,"limit":%s},"filters":{"query_types":["A","AAAA","64"],"domain_sets":["cache_main"],"response_codes":["NOERROR"]}}`, localDNSLogJSON, q.Get("page"), q.Get("limit"))
		case "/api/v1/client-aliases":
			fmt.Fprint(w, `{"10.10.10.10":"ROS"}`)
		case "/api/v1/querylog/rank/client", "/api/v1/querylog/rank/domain", "/api/v1/querylog/rank/domain_set":
			if r.URL.RawQuery != "limit=100" {
				t.Error(r.URL)
			}
			fmt.Fprint(w, `[{"key":"10.10.10.10","count":100000}]`)
		case "/api/v1/querylog/rank/slowest":
			fmt.Fprint(w, "["+localDNSLogJSON+"]")
		default:
			t.Error(r.URL)
			w.WriteHeader(404)
		}
	})
	defer checkNoLocalDNSWrites(t, a)()
	path += "/querylog/"
	get := func(suffix string) localDNSPage {
		return readJSON[localDNSPage](t, request(t, h, "GET", path+"entries"+suffix, nil, 200))
	}
	page := get("?" + filtered.Encode())
	if page.Pagination.CurrentPage != 2 || page.Pagination.Limit != 200 || page.Aliases["10.10.10.10"] != "ROS" || page.Logs[0].Answers[0].Data != "28.0.3.119" || !slices.Contains(page.Filters.QueryTypes, "64") {
		t.Fatal(page)
	}
	if d := get(""); d.Pagination.Limit != 50 || d.Pagination.CurrentPage != 1 {
		t.Fatal(d)
	}
	for _, kind := range []string{"client", "domain", "domain_set"} {
		rank := readJSON[[]localDNSRank](t, request(t, h, "GET", path+"rank/"+kind+"?limit=100", nil, 200))
		if len(rank) != 1 || rank[0].Count != 100000 {
			t.Fatal(rank)
		}
	}
	slow := readJSON[[]localDNSLog](t, request(t, h, "GET", path+"rank/slowest?limit=1", nil, 200))
	if slow[0].QueryTime != 1798712840593 || slow[0].DurationMS != 0.49 {
		t.Fatal(slow)
	}
	for _, bad := range []string{"rank/all", "rank/Client", "rank/client?limit=0", "rank/domain?limit=101", "rank/slowest?q=test", "entries?limit=0", "entries?limit=201", "entries?limit=1&limit=2", "entries?page=-1", "entries?exact=on", "entries?query_type=A%0A", "entries?client_contains=%00", "entries?x=test", "entries?q=%FF", "entries?domain_set=x%26y", "entries?q=" + strings.Repeat("a", 513)} {
		request(t, h, "GET", path+bad, nil, 400)
	}
	if calls.Load() != 8 {
		t.Fatal("invalid query reached upstream", calls.Load())
	}
}

func TestLocalDNSWritesAndAudit(t *testing.T) {
	var writes atomic.Int32
	var patch = localDNSFeatures{"request_blocking": true, "adguard": false, "block_aaaa": false, "block_special_qtypes": true, "full_cache": true, "route_cache": true, "client_policy": "listed_proxy_only"}
	var sent = make(chan string, 12)
	a, h, path := localDNSFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && r.URL.Path == "/api/v1/cache/settings" {
			fmt.Fprint(w, localDNSCacheJSON)
			return
		}
		writes.Add(1)
		if r.Method == "PUT" {
			var got localDNSFeatures
			if r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&got) != nil || !reflect.DeepEqual(got, patch) {
				t.Error("feature patch was modified")
			}
		} else if r.Body != nil {
			data, _ := io.ReadAll(r.Body)
			if len(data) != 0 {
				t.Error("unexpected body")
			}
		}
		sent <- r.Method + " " + r.URL.RequestURI()
		if strings.HasSuffix(r.URL.Path, "/domestic/flush") {
			http.Error(w, "private-marker", 403)
			return
		}
		w.WriteHeader(204)
	})
	for _, bad := range []any{localDNSFeatures{}, localDNSFeatures{"block_aaaa": "true"}, localDNSFeatures{"block_aaaa": nil}, localDNSFeatures{"adguard": 1}, localDNSFeatures{"ADGUARD": true}, localDNSFeatures{"prefer_family": "none"}, localDNSFeatures{"client_policy": "private-marker"}, localDNSFeatures{"client_policy": true}, localDNSFeatures{"route_cache": true, "unknown": true}, localDNSFeatures{"unknown": strings.Repeat("X", 65<<10)}} {
		res := request(t, h, "PUT", path+"/features", bad, 400)
		if strings.Contains(res.Body.String(), "private-marker") {
			t.Fatal("parameter leaked")
		}
	}
	for _, bad := range []string{"/querylog/restart", "/querylog/clear?extra=x", "/caches/unknown/flush", "/caches/alt%2Fother/flush", "/caches/ALT/flush", "/caches/cache_alt/flush"} {
		request(t, h, "POST", path+bad, nil, 400)
	}
	request(t, h, "POST", path+"/querylog/stop", map[string]int{"unknown": 1}, 400)
	if writes.Load() != 0 {
		t.Fatal("invalid request sent")
	}
	tests := []struct {
		method, suffix, action string
		body                   any
		status                 int
	}{
		{"PUT", "features", "localdns_features", patch, 204},
		{"POST", "querylog/start", "localdns_querylog_start", nil, 204},
		{"POST", "querylog/stop", "localdns_querylog_stop", struct{}{}, 204},
		{"POST", "querylog/clear", "localdns_querylog_clear", nil, 204},
		{"POST", "caches/main/flush", "localdns_cache_flush", nil, 204},
		{"POST", "caches/alt-2/flush", "localdns_cache_flush", nil, 204},
		{"POST", "caches/domestic/flush", "localdns_cache_flush", nil, 502},
	}
	for i, tc := range tests {
		res := request(t, h, tc.method, path+"/"+tc.suffix, tc.body, tc.status)
		if writes.Load() != int32(i+1) || <-sent != tc.method+" /api/v1/"+tc.suffix {
			t.Fatal(tc.suffix)
		}
		audit := request(t, h, "GET", "/api/audit", nil, 200)
		for _, secret := range []string{"private-marker", "listed_proxy_only", "client_policy", "http://"} {
			if strings.Contains(res.Body.String()+audit.Body.String(), secret) {
				t.Fatal("sensitive details leaked")
			}
		}
		entries := readJSON[[]Audit](t, audit)
		if len(entries) != i+1 || entries[0].Action != tc.action || entries[0].Result == "发起" || (entries[0].Result == "操作成功") != (tc.status == 204) || !strings.HasSuffix(path, entries[0].ServiceID) {
			t.Fatal(entries)
		}
	}
	rec, _ := a.store.get(strings.TrimPrefix(path, "/api/localdns/"))
	if err := a.store.update(func(st *state) error { st.Locks[physicalLockKey(rec, "device")] = true; return nil }); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", path+"/querylog/clear", nil, 409)
	if int(writes.Load()) != len(tests) {
		t.Fatal("locked target was modified")
	}
}

func TestLocalDNSOverviewWidgetAndV1Backup(t *testing.T) {
	_, h, path := localDNSFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected device request") })
	id := strings.TrimPrefix(path, "/api/localdns/")
	other := readJSON[Service](t, request(t, h, "POST", "/api/services", Service{Name: "普通", Adapter: "none", ProbeType: "none", URL: "https://site.invalid"}, 201))
	request(t, h, "GET", "/api/localdns/"+other.ID+"/dashboard", nil, 404)
	request(t, h, "PUT", "/api/localdns/"+other.ID+"/features", localDNSFeatures{"adguard": true}, 404)
	widget := OverviewWidget{ID: "dns", Kind: "localdns_overview", Title: "LocalDNS 概览", Span: "1"}
	for _, target := range []string{"", other.ID, "missing", id} {
		widget.ServiceID = target
		want := 400
		if target == id {
			want = 200
		}
		request(t, h, "PUT", "/api/overview/widgets", overviewWidgets{Widgets: []OverviewWidget{widget}, MobileWidgets: []OverviewWidget{widget}}, want)
	}
	backup := readJSON[configBackup](t, request(t, h, "GET", "/api/config/export", nil, 200))
	if backup.SchemaVersion != 1 || backup.Services[0].Adapter != "localdns" || backup.Services[0].AuthMode != "" || backup.OverviewWidgets.Widgets[0].Kind != "localdns_overview" {
		t.Fatal(backup)
	}
	b, _ := testApp(t)
	dest := b.routes(nil)
	in := configImportRequest{Mode: "replace", Confirmed: true, Config: backup}
	result := readJSON[configImportSummary](t, request(t, dest, "POST", "/api/config/import", in, 200))
	restored, ok := b.store.get(id)
	if !ok || restored.Adapter != "localdns" || restored.HasCredential || result.NeedCredentials != 0 || result.Added != 2 {
		t.Fatal(result)
	}
	layout := readJSON[overviewWidgets](t, request(t, dest, "GET", "/api/overview/widgets", nil, 200))
	if layout.MobileWidgets[0].ServiceID != id || layout.Widgets[0].Kind != "localdns_overview" {
		t.Fatal(layout)
	}
	in.Config.OverviewWidgets.Widgets[0].ServiceID = other.ID
	request(t, dest, "POST", "/api/config/import", in, 400)
	in.Config.OverviewWidgets.Widgets[0].ServiceID = id
	in.Config.Services[0].URL += "?invalid"
	request(t, dest, "POST", "/api/config/import", in, 400)
}
