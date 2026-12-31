package app

import (
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

func (a *app) testLocalDNS(w http.ResponseWriter, r *http.Request) {
	var in Service
	if !decode(w, r, &in) {
		return
	}
	if in.Adapter != "" && in.Adapter != "localdns" {
		fail(w, 400, "请选择 LocalDNS 服务")
		return
	}
	in.Name, in.Adapter, in.ProbeType = "LocalDNS", "localdns", "http"
	rec, err := prepareServiceConfig(in, "", record{})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	p := a.probe(r.Context(), rec.Service)
	if p.Status != "online" {
		fail(w, 502, "LocalDNS 健康检查失败，请检查地址、证书和网络")
		return
	}
	var status localDNSStatus
	if err := localDNSGet(r.Context(), a.localDNSClient(rec.Service), "status", &status); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if strings.TrimSpace(status.Version) == "" {
		fail(w, 502, "未读取到 LocalDNS 版本")
		return
	}
	send(w, 200, map[string]any{"version": status.Version, "dns_listen": status.DNSListen, "api_listen": status.APIListen, "latency_ms": p.LatencyMS, "online": true})
}

func (a *app) savedLocalDNS(w http.ResponseWriter, r *http.Request) (record, bool) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok || rec.Adapter != "localdns" {
		fail(w, 404, "LocalDNS 服务不存在")
		return record{}, false
	}
	return rec, true
}

func (a *app) dashboardLocalDNS(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedLocalDNS(w, r)
	if !ok {
		return
	}
	data, err := a.localDNSClient(rec.Service).dashboard(r.Context())
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, data)
}

var localDNSFilter = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
var localDNSCacheID = regexp.MustCompile(`^[a-z0-9_-]+$`)

func localDNSQuery(raw string, rank bool) (string, bool) {
	q, err := url.ParseQuery(raw)
	if err != nil {
		return "", false
	}
	maxLimit := 200
	if rank {
		maxLimit = 100
	} else if !q.Has("page") {
		q.Set("page", "1")
	}
	if !q.Has("limit") {
		q.Set("limit", "50")
	}
	for k, values := range q {
		if len(values) != 1 || rank && k != "limit" {
			return "", false
		}
		v := values[0]
		switch k {
		case "page", "limit":
			n, err := strconv.ParseUint(v, 10, 31)
			if err != nil || n < 1 || k == "limit" && n > uint64(maxLimit) {
				return "", false
			}
		case "exact":
			if !slices.Contains([]string{"true", "false", "1", "0"}, v) {
				return "", false
			}
		case "query_type", "domain_set", "response_code":
			if !localDNSFilter.MatchString(v) {
				return "", false
			}
		case "q", "client_contains":
			if !utf8.ValidString(v) || len(v) > 512 || strings.IndexFunc(v, unicode.IsControl) != -1 {
				return "", false
			}
		default:
			return "", false
		}
	}
	return q.Encode(), true
}

type localDNSPage struct {
	localDNSEntries
	Aliases map[string]string `json:"client_aliases"`
}

func (a *app) entriesLocalDNS(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedLocalDNS(w, r)
	if !ok {
		return
	}
	query, ok := localDNSQuery(r.URL.RawQuery, false)
	if !ok {
		fail(w, 400, "查询记录筛选参数无效")
		return
	}
	c := a.localDNSClient(rec.Service)
	var page localDNSPage
	var wg sync.WaitGroup
	wg.Go(func() { _ = localDNSGet(r.Context(), c, "client-aliases", &page.Aliases) })
	err := localDNSGet(r.Context(), c, "querylog/entries?"+query, &page.localDNSEntries)
	wg.Wait()
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, page)
}

func (a *app) rankLocalDNS(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedLocalDNS(w, r)
	if !ok {
		return
	}
	kind := r.PathValue("type")
	query, ok := localDNSQuery(r.URL.RawQuery, true)
	if !ok || !slices.Contains([]string{"client", "domain", "domain_set", "slowest"}, kind) {
		fail(w, 400, "排行类型或条数无效")
		return
	}
	var out any = new([]localDNSRank)
	if kind == "slowest" {
		out = new([]localDNSLog)
	}
	err := a.localDNSClient(rec.Service).request(r.Context(), http.MethodGet, "querylog/rank/"+kind+"?"+query, nil, out)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, out)
}

func (a *app) changeLocalDNS(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		fail(w, 400, "操作不接受查询参数")
		return
	}
	var body any
	var path, action, target string
	cacheID := r.PathValue("cacheId")
	if r.Method == http.MethodPut {
		var patch localDNSFeatures
		if !decode(w, r, &patch) {
			return
		}
		if len(patch) == 0 {
			fail(w, 400, "请指定要修改的功能")
			return
		}
		for key, value := range patch {
			if !validLocalDNSFeature(key, value) {
				fail(w, 400, "不支持的功能或参数值")
				return
			}
		}
		body, path, action, target = patch, "features", "localdns_features", "features"
	} else {
		if r.ContentLength != 0 {
			var empty *struct{}
			if !decode(w, r, &empty) {
				return
			}
			if empty == nil {
				fail(w, 400, "操作参数无效")
				return
			}
		}
		if cacheID != "" {
			if len(cacheID) > 128 || !localDNSCacheID.MatchString(cacheID) {
				fail(w, 400, "缓存池名称无效")
				return
			}
			path, action, target = "caches/"+cacheID+"/flush", "localdns_cache_flush", "caches/"+cacheID
		} else {
			verb := r.PathValue("action")
			if !slices.Contains([]string{"start", "stop", "clear"}, verb) {
				fail(w, 400, "不支持的日志操作")
				return
			}
			path, action, target = "querylog/"+verb, "localdns_querylog_"+verb, "querylog"
		}
	}

	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedLocalDNS(w, r)
	if !ok {
		return
	}
	if a.store.anyPhysicalLock(rec) {
		fail(w, 409, "目标设备已锁定")
		return
	}
	c := a.localDNSClient(rec.Service)
	if cacheID != "" && !slices.Contains([]string{"main", "domestic", "foreign", "foreign_ecs"}, cacheID) {
		var settings localDNSCacheSettings
		if err := localDNSGet(r.Context(), c, "cache/settings", &settings); err != nil {
			fail(w, 502, err.Error())
			return
		}
		found := false
		for _, pool := range settings.Caches {
			if pool.Key == cacheID {
				found = true
				break
			}
		}
		if !found {
			fail(w, 400, "未知缓存池")
			return
		}
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: action, Target: "localdns/" + target, Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	err := c.request(r.Context(), r.Method, path, body, nil)
	if a.finishAudit(w, entry.ID, "操作成功", err) {
		w.WriteHeader(http.StatusNoContent)
	}
}
