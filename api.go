package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

var nodeName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
var identity = regexp.MustCompile(`^[^\s@!=]+@[^\s@!=]+$`)

type cachedPVE struct {
	record record
	client *pveClient
}

type app struct {
	store            *store
	ctx              context.Context
	tasks            sync.WaitGroup
	secure, insecure *http.Client
	dialTCP          func(context.Context, string, string) (net.Conn, error)
	probeMu          sync.Mutex
	changeMu         sync.Mutex
	cacheMu          sync.Mutex
	pve              map[string]cachedPVE
	fnos             map[string]cachedFNOS
	testedFNOS       *fnosClient
	testedFNOSUntil  time.Time
	rosMu            sync.Mutex
	rosCounters      map[string]map[string]rosCounterSample
	composeTasks     map[string]*fnosComposeTask
}

func newApp(s *store) *app {
	a := &app{
		store: s, ctx: context.Background(), secure: upstreamClient(false), insecure: upstreamClient(true),
		dialTCP:      (&net.Dialer{Timeout: 4 * time.Second}).DialContext,
		pve:          map[string]cachedPVE{},
		fnos:         map[string]cachedFNOS{},
		rosCounters:  map[string]map[string]rosCounterSample{},
		composeTasks: map[string]*fnosComposeTask{},
	}
	return a
}

func (a *app) trackTask(run func()) {
	a.tasks.Add(1)
	go func() {
		defer a.tasks.Done()
		run()
	}()
}

func (a *app) taskInterrupted(err error) bool {
	return errors.Is(err, context.Canceled) || a.ctx.Err() == context.Canceled
}

func (a *app) routes(static http.Handler) http.Handler {
	api := http.NewServeMux()
	api.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		send(w, 200, map[string]string{"status": "ok"})
	})
	api.HandleFunc("GET /api/services", a.listServices)
	api.HandleFunc("POST /api/services", a.saveService)
	api.HandleFunc("PUT /api/services/order", a.orderServices)
	api.HandleFunc("GET /api/overview/pins", a.listPins)
	api.HandleFunc("PUT /api/overview/pins", a.savePins)
	api.HandleFunc("GET /api/overview/widgets", a.listWidgets)
	api.HandleFunc("PUT /api/overview/widgets", a.saveWidgets)
	api.HandleFunc("GET /api/services/{id}", a.getService)
	api.HandleFunc("PUT /api/services/{id}", a.saveService)
	api.HandleFunc("DELETE /api/services/{id}", a.deleteService)
	api.HandleFunc("GET /api/groups", a.listGroups)
	api.HandleFunc("POST /api/groups", a.saveGroup)
	api.HandleFunc("DELETE /api/groups", a.deleteGroup)
	api.HandleFunc("POST /api/probes", a.runProbes)
	api.HandleFunc("GET /api/system", func(w http.ResponseWriter, r *http.Request) {
		send(w, 200, collectSystem(r.Context(), filepath.Dir(a.store.path)))
	})
	api.HandleFunc("POST /api/pve/test", a.testPVE)
	api.HandleFunc("POST /api/fnos/test", a.testFNOS)
	api.HandleFunc("GET /api/services/{id}/fnos/dashboard", a.dashboardFNOS)
	api.HandleFunc("POST /api/services/{id}/fnos/containers/{container}/power", a.powerFNOS)
	api.HandleFunc("PUT /api/services/{id}/fnos/containers/{container}/lock", a.lockFNOS)
	api.HandleFunc("GET /api/services/{id}/fnos/compose", a.listFNOSCompose)
	api.HandleFunc("GET /api/services/{id}/fnos/compose/{project}", a.readFNOSCompose)
	api.HandleFunc("PUT /api/services/{id}/fnos/compose/{project}", a.saveFNOSCompose)
	api.HandleFunc("POST /api/services/{id}/fnos/compose/{project}/deploy", a.deployFNOSCompose)
	api.HandleFunc("POST /api/services/{id}/fnos/compose/{project}/power", a.powerFNOSCompose)
	api.HandleFunc("POST /api/services/{id}/fnos/compose/{project}/pull", a.pullFNOSCompose)
	api.HandleFunc("GET /api/services/{id}/fnos/compose-task", a.taskFNOSCompose)
	api.HandleFunc("GET /api/services/{id}/fnos/compose/{project}/pull-preflight", a.preflightFNOSCompose)
	api.HandleFunc("GET /api/services/{id}/fnos/images", a.listFNOSImages)
	api.HandleFunc("GET /api/services/{id}/fnos/images/{image}/preflight", a.preflightFNOSImage)
	api.HandleFunc("POST /api/services/{id}/fnos/images/{image}/upgrade", a.upgradeFNOSImage)
	api.HandleFunc("POST /api/services/{id}/fnos/images/{image}/remove", a.removeFNOSImage)
	api.HandleFunc("POST /api/services/{id}/fnos/images/prune", a.pruneFNOSImages)
	api.HandleFunc("GET /api/services/{id}/fnos/directories", a.browseFNOSDirectories)
	api.HandleFunc("POST /api/services/{id}/fnos/directories", a.mkdirFNOSDirectory)
	api.HandleFunc("POST /api/ros/test", a.testROS)
	api.HandleFunc("GET /api/services/{id}/ros/dashboard", a.dashboardROS)
	api.HandleFunc("GET /api/services/{id}/ros/traffic", a.trafficROS)
	api.HandleFunc("POST /api/services/{id}/ros/interfaces/{name}/toggle", a.changeROS("toggle"))
	api.HandleFunc("PUT /api/services/{id}/ros/interfaces/{name}/lock", a.changeROS("lock"))
	api.HandleFunc("POST /api/services/{id}/ros/leases/{leaseID}/static", a.changeROS("static"))
	api.HandleFunc("PUT /api/services/{id}/ros/leases/{leaseID}/comment", a.changeROS("comment"))
	api.HandleFunc("PUT /api/services/{id}/ros/leases/{leaseID}/lock", a.changeROS("lock"))
	api.HandleFunc("POST /api/services/{id}/ros/firewall/{kind}/{ruleID}/toggle", a.changeROS("toggle"))
	api.HandleFunc("PUT /api/services/{id}/ros/firewall/{kind}/{ruleID}/lock", a.changeROS("lock"))
	api.HandleFunc("POST /api/services/{id}/ros/ping", a.pingROS)
	api.HandleFunc("GET /api/services/{id}/pve/nodes", a.listNodes)
	api.HandleFunc("GET /api/services/{id}/pve/nodes/{node}", a.dashboard)
	api.HandleFunc("POST /api/services/{id}/pve/nodes/{node}/{kind}/{vmid}/power", a.power)
	api.HandleFunc("PUT /api/services/{id}/pve/nodes/{node}/{kind}/{vmid}/lock", a.lockGuest)
	const nodeAPI = "/api/services/{id}/pve/nodes/{node}"
	const guestAPI = nodeAPI + "/{kind}/{vmid}"
	api.HandleFunc("GET "+guestAPI+"/snapshots", a.listSnapshots)
	api.HandleFunc("POST "+guestAPI+"/snapshots", a.createSnapshot)
	api.HandleFunc("POST "+guestAPI+"/snapshots/{snap}/rollback", a.changeSnapshot)
	api.HandleFunc("DELETE "+guestAPI+"/snapshots/{snap}", a.changeSnapshot)
	api.HandleFunc("GET "+nodeAPI+"/storages", a.listBackupStorages)
	api.HandleFunc("GET "+nodeAPI+"/backups", a.listBackups)
	api.HandleFunc("POST "+guestAPI+"/backups", a.createBackup)
	api.HandleFunc("PUT "+nodeAPI+"/backups/protect", a.changeBackup)
	api.HandleFunc("DELETE "+nodeAPI+"/backups", a.changeBackup)
	api.HandleFunc("GET "+nodeAPI+"/tasks/{upid}", a.readTask)
	api.HandleFunc("GET /api/audit", a.listAudit)
	api.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "接口不存在") })
	api.HandleFunc("/api", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "接口不存在") })
	if static != nil {
		api.Handle("/", static)
	}
	protected := http.NewCrossOriginProtection().Handler(api)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.URL.Path == "/" || strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		protected.ServeHTTP(w, r)
	})
}

func send(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func fail(w http.ResponseWriter, status int, message string) {
	send(w, status, map[string]string{"error": message})
}

func internal(w http.ResponseWriter, err error) {
	log.Print(err)
	fail(w, 500, "本地数据操作失败")
}

func decode(w http.ResponseWriter, r *http.Request, value any) bool {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || kind != "application/json" {
		fail(w, 415, "请提交 JSON 数据")
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(w, 400, "请求数据格式无效")
		return false
	}
	return true
}

func validURL(raw string, tcp bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Opaque != "" {
		return false
	}
	if u.Port() != "" {
		port, err := strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return false
		}
	}
	return u.Scheme == "http" || u.Scheme == "https" ||
		(tcp && u.Scheme == "tcp" && u.Port() != "" && u.Path == "" && u.RawQuery == "" && u.Fragment == "")
}

func normalizePVEURL(raw string) string {
	u, err := url.Parse(raw)
	if err == nil && u.Scheme == "http" && u.Port() == "8006" {
		return "https" + raw[strings.IndexByte(raw, ':'):]
	}
	return raw
}

// credentialSecurityChanged reports whether reusing a saved credential would
// send it under weaker (or simply different) transport security than it was
// saved with: toggling TLS verification, or downgrading https to http. In
// that case the user must re-enter the credential explicitly instead of the
// saved one being reused silently.
func credentialSecurityChanged(old, out record) bool {
	if old.Insecure != out.Insecure {
		return true
	}
	oldURL, oldErr := url.Parse(old.URL)
	newURL, newErr := url.Parse(out.URL)
	return oldErr == nil && newErr == nil &&
		strings.EqualFold(oldURL.Scheme, "https") && strings.EqualFold(newURL.Scheme, "http")
}

func credentialReentryError(name string) error {
	return errors.New("连接安全设置已变更（TLS 校验或 http/https），为防止已保存凭证被降级发送，请重新填写" + name + "凭证")
}

func (a *app) prepare(in serviceInput, id string, old record) (record, error) {
	s := in.Service
	s.ID, s.Probe, s.HasCredential = id, nil, false
	s.Name = strings.TrimSpace(s.Name)
	s.Group = strings.TrimSpace(s.Group)
	s.URL, s.ExternalURL = strings.TrimSpace(s.URL), strings.TrimSpace(s.ExternalURL)
	if s.Name == "" || len(s.Name) > 240 || len(s.Description) > 4000 || (s.Group != old.Group && !validGroup(s.Group)) {
		return record{}, errors.New("请检查服务名称、分组和描述")
	}
	if !slices.Contains([]string{"http", "tcp", "none"}, s.ProbeType) || !slices.Contains([]string{"none", "pve", "fnos", "ros"}, s.Adapter) {
		return record{}, errors.New("请选择有效的探活方式和适配器")
	}
	if !validURL(s.URL, s.ProbeType == "tcp" && s.Adapter == "none") ||
		(s.ExternalURL != "" && !validURL(s.ExternalURL, false)) {
		return record{}, errors.New("请输入有效地址，TCP 探活也可使用 tcp://主机:端口")
	}
	if s.Adapter == "pve" {
		s.URL = normalizePVEURL(s.URL)
	}
	if old.URL == s.URL && old.ProbeType == s.ProbeType && old.Insecure == s.Insecure {
		s.Probe = old.Probe
	}
	out := record{Service: s, Revision: randomID()}
	if s.Adapter == "none" {
		out.AuthMode = ""
		return out, nil
	}
	if s.Adapter == "fnos" {
		return a.prepareFNOS(in, out, old)
	}
	if s.Adapter == "ros" {
		return a.prepareROS(in, out, old)
	}
	var c credential
	switch s.AuthMode {
	case "token":
		c = credential{Identity: strings.TrimSpace(in.TokenID), Secret: in.TokenSecret}
	case "ticket":
		c = credential{Identity: in.Username, Secret: in.Password}
	default:
		return record{}, errors.New("请选择 PVE 认证方式")
	}
	if c.Identity == "" && c.Secret == "" && old.Adapter == "pve" &&
		old.AuthMode == s.AuthMode && old.HasCredential && credentialSecurityChanged(old, out) {
		return record{}, credentialReentryError("PVE ")
	}
	if c.Identity == "" && c.Secret == "" && old.Adapter == "pve" &&
		old.AuthMode == s.AuthMode && normalizePVEURL(old.URL) == s.URL && old.HasCredential {
		if old.URL == s.URL {
			out.Credential, out.HasCredential = old.Credential, true
			return out, nil
		}
		// The stored ciphertext is bound to the original URL.
		var err error
		c, err = a.store.decrypt(old)
		if err != nil {
			return record{}, errors.New("无法读取已保存的 PVE 凭证，请重新填写")
		}
	}
	switch s.AuthMode {
	case "token":
		account, token, hasToken := strings.Cut(c.Identity, "!")
		if c.Identity == "" {
			return record{}, errors.New("请填写 Token ID")
		}
		if !identity.MatchString(account) || !hasToken || token == "" || strings.ContainsAny(token, "!@=") ||
			strings.ContainsFunc(c.Identity, unicode.IsSpace) || len(c.Identity) > 256 {
			return record{}, errors.New("Token ID 需为 user@realm!tokenname 格式，最多 256 字节")
		}
		if c.Secret == "" {
			return record{}, errors.New("请填写 Token Secret")
		}
		if len(c.Secret) > 4096 || strings.ContainsFunc(c.Secret, unicode.IsSpace) {
			return record{}, errors.New("Token Secret 不能包含空白字符，最多 4096 字节")
		}
	case "ticket":
		if c.Identity == "" {
			return record{}, errors.New("请填写 PVE 用户名")
		}
		if strings.ContainsRune(c.Identity, '!') || strings.ContainsFunc(c.Identity, unicode.IsSpace) {
			return record{}, errors.New("用户名不能包含 ! 或空白字符")
		}
		if !strings.ContainsRune(c.Identity, '@') {
			c.Identity += "@pam"
		}
		if !identity.MatchString(c.Identity) || len(c.Identity) > 256 {
			return record{}, errors.New("请填写有效的 PVE 用户名，例如 root 或 user@pve，最多 256 字节")
		}
		if c.Secret == "" {
			return record{}, errors.New("请填写 PVE 登录密码")
		}
		if len(c.Secret) > 4096 {
			return record{}, errors.New("PVE 登录密码不能超过 4096 字节")
		}
	}
	var err error
	out.Credential, err = a.store.encrypt(out, c)
	out.HasCredential = err == nil
	return out, err
}

func (a *app) listServices(w http.ResponseWriter, r *http.Request) {
	out := []Service{}
	for _, record := range a.store.list() {
		out = append(out, record.Service)
	}
	send(w, 200, out)
}

func (a *app) getService(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok {
		fail(w, 404, "服务不存在")
		return
	}
	send(w, 200, rec.Service)
}

func validGroup(name string) bool {
	return utf8.RuneCountInString(name) <= 80 && !strings.ContainsFunc(name, unicode.IsControl)
}

func (a *app) listGroups(w http.ResponseWriter, _ *http.Request) {
	send(w, 200, a.store.groups())
}

func (a *app) saveGroup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || !validGroup(name) {
		fail(w, 400, "请输入有效的分组名称（最多 80 字）")
		return
	}
	if err := a.store.update(func(st *state) error {
		st.rememberGroup(name)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.listGroups(w, r)
}

func (a *app) deleteGroup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Name == "" {
		fail(w, 400, "请指定分组名称")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if err := a.store.update(func(st *state) error {
		st.Groups = slices.DeleteFunc(st.Groups, func(name string) bool { return name == in.Name })
		for id, rec := range st.Services {
			if rec.Group == in.Name {
				rec.Group = ""
				st.Services[id] = rec
			}
		}
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.listGroups(w, r)
}

type overviewPins struct {
	PinnedIDs []string `json:"pinned_ids"`
}

func (a *app) listPins(w http.ResponseWriter, _ *http.Request) {
	send(w, 200, overviewPins{PinnedIDs: a.store.pins()})
}

func (a *app) savePins(w http.ResponseWriter, r *http.Request) {
	var in overviewPins
	if !decode(w, r, &in) {
		return
	}
	if in.PinnedIDs == nil {
		fail(w, 400, "请提交首页服务 ID 列表")
		return
	}
	ids := make([]string, 0, len(in.PinnedIDs))
	seen := make(map[string]bool, len(in.PinnedIDs))
	unknown := errors.New("首页服务列表包含未知服务 ID")
	if err := a.store.update(func(st *state) error {
		for _, id := range in.PinnedIDs {
			if id == "" {
				return unknown
			}
			if _, ok := st.Services[id]; !ok {
				return unknown
			}
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
		st.setOverviewPins(ids)
		return nil
	}); errors.Is(err, unknown) {
		fail(w, 400, err.Error())
		return
	} else if err != nil {
		internal(w, err)
		return
	}
	send(w, 200, overviewPins{PinnedIDs: ids})
}

func (a *app) orderServices(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []string `json:"ids"`
	}
	if !decode(w, r, &in) {
		return
	}
	seen := make(map[string]bool, len(in.IDs))
	for _, id := range in.IDs {
		if id == "" || seen[id] {
			fail(w, 400, "服务排序包含空白或重复 ID")
			return
		}
		seen[id] = true
	}
	if in.IDs == nil {
		fail(w, 400, "请提交服务 ID 列表")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	outdated := errors.New("服务列表已变化，请刷新后重试")
	if err := a.store.update(func(st *state) error {
		if len(in.IDs) != len(st.Services) {
			return outdated
		}
		for i, id := range in.IDs {
			rec, ok := st.Services[id]
			if !ok {
				return outdated
			}
			rec.SortOrder = i
			st.Services[id] = rec
		}
		return nil
	}); errors.Is(err, outdated) {
		fail(w, 409, err.Error())
		return
	} else if err != nil {
		internal(w, err)
		return
	}
	a.listServices(w, r)
}

func (a *app) saveService(w http.ResponseWriter, r *http.Request) {
	var in struct {
		serviceInput
		SortOrder *int `json:"sort_order"`
	}
	if !decode(w, r, &in) {
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	id := r.PathValue("id")
	var old record
	status := 200
	if id == "" {
		id, status = randomID(), 201
	} else {
		var ok bool
		old, ok = a.store.get(id)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	}
	in.serviceInput.SortOrder = old.SortOrder
	if in.SortOrder != nil {
		in.serviceInput.SortOrder = *in.SortOrder
	}
	next, err := a.prepare(in.serviceInput, id, old)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if err := a.store.update(func(st *state) error {
		if status == 201 && in.SortOrder == nil {
			for _, rec := range st.Services {
				next.SortOrder = max(rec.SortOrder, next.SortOrder)
			}
			if next.SortOrder == math.MaxInt {
				for i, rec := range sortedRecords(st.Services) {
					rec.SortOrder = i
					st.Services[rec.ID] = rec
				}
				next.SortOrder = len(st.Services)
			} else if len(st.Services) > 0 {
				next.SortOrder++
			}
		}
		current := st.Services[id]
		if current.URL == next.URL && current.ProbeType == next.ProbeType && current.Insecure == next.Insecure {
			next.Probe = current.Probe
		}
		if old.ID != "" {
			// Locks follow the physical target across address edits and
			// are only dropped when the adapter itself changes and no
			// peer record still points at the old target.
			st.retargetLocks(old, next)
		}
		st.Services[id] = next
		st.rememberGroup(next.Group)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	if saved, ok := a.store.get(id); ok {
		next = saved
	}
	if old.Adapter != next.Adapter || !sameCredential(old, next) {
		a.forgetPVE(id)
		a.forgetFNOS(id)
		a.forgetROSCounters(id)
	}
	send(w, status, next.Service)
}

func (a *app) deleteService(w http.ResponseWriter, r *http.Request) {
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	id := r.PathValue("id")
	rec, ok := a.store.get(id)
	if !ok {
		fail(w, 404, "服务不存在")
		return
	}
	if err := a.store.update(func(st *state) error {
		delete(st.Services, id)
		st.PinnedIDs = slices.DeleteFunc(st.PinnedIDs, func(pinned string) bool { return pinned == id })
		deleted := func(serviceID string) bool { return serviceID == id }
		st.OverviewWidgets.Widgets = removeServiceCards(st.OverviewWidgets.Widgets, deleted)
		st.OverviewWidgets.MobileWidgets = removeServiceCards(st.OverviewWidgets.MobileWidgets, deleted)
		for key := range st.Locks {
			if strings.HasPrefix(key, id+"/") {
				delete(st.Locks, key)
			}
		}
		// Physical locks survive while a peer record still points at the
		// same device; deleting the last record clears them.
		if !st.hasAdapterPeer(rec) {
			st.clearPhysicalLocks(rec)
		}
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.forgetPVE(id)
	a.forgetFNOS(id)
	a.forgetROSCounters(id)
	w.WriteHeader(http.StatusNoContent)
}

func (a *app) runProbes(w http.ResponseWriter, r *http.Request) {
	if err := a.probeAll(r.Context()); err != nil {
		internal(w, err)
		return
	}
	a.listServices(w, r)
}

func (a *app) client(rec record) (*pveClient, error) {
	c, err := a.store.decrypt(rec)
	if err != nil {
		return nil, errors.New("无法读取 PVE 凭证")
	}
	u, err := url.Parse(rec.URL)
	if err != nil {
		return nil, errors.New("PVE 地址无效")
	}
	return &pveClient{base: u.Scheme + "://" + u.Host, mode: rec.AuthMode, auth: c, http: a.upstream(rec.Insecure), now: time.Now}, nil
}

func (a *app) forgetPVE(id string) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	delete(a.pve, id)
}

func (a *app) savedPVE(w http.ResponseWriter, r *http.Request) (*pveClient, record) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	id := r.PathValue("id")
	rec, ok := a.store.get(id)
	if !ok || rec.Adapter != "pve" {
		fail(w, 404, "PVE 服务不存在")
		return nil, rec
	}
	if cached, ok := a.pve[id]; ok && sameCredential(rec, cached.record) {
		return cached.client, rec
	}
	client, err := a.client(rec)
	if err != nil {
		internal(w, err)
		return nil, rec
	}
	a.pve[id] = cachedPVE{rec, client}
	return client, rec
}

func (a *app) testPVE(w http.ResponseWriter, r *http.Request) {
	var in serviceInput
	if !decode(w, r, &in) {
		return
	}
	id := in.ID
	var old record
	if id == "" {
		id = randomID()
	} else {
		var ok bool
		old, ok = a.store.get(id)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	}
	rec, err := a.prepare(in, id, old)
	if err != nil || rec.Adapter != "pve" {
		if err != nil {
			fail(w, 400, err.Error())
		} else {
			fail(w, 400, "请选择 PVE 适配器")
		}
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: old.ID, ServiceName: rec.Name, Action: "test", Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	client, err := a.client(rec)
	nodes := []pveNode{}
	count, skipped := 0, 0
	if err == nil {
		nodes, err = client.nodes(r.Context())
	}
	if err == nil {
		for _, n := range nodes {
			if n.Status == "offline" {
				skipped++
				continue
			}
			var guests []guest
			guests, err = client.guests(r.Context(), n.Name)
			if err != nil {
				break
			}
			count += len(guests)
		}
	}
	if !a.finishAudit(w, entry.ID, "连接成功", err) {
		return
	}
	send(w, 200, map[string]any{"nodes": nodes, "instance_count": count, "offline_nodes": skipped})
}

func (a *app) finishAudit(w http.ResponseWriter, id, success string, operationErr error) bool {
	result := success
	if operationErr != nil {
		result = operationErr.Error()
	}
	if err := a.store.completeAudit(id, result); err != nil {
		log.Print(err)
		fail(w, 500, "请求已处理，但审计结果保存失败，请先刷新确认状态")
		return false
	}
	if operationErr != nil {
		fail(w, 502, result)
		return false
	}
	return true
}

func (a *app) listNodes(w http.ResponseWriter, r *http.Request) {
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	nodes, err := client.nodes(r.Context())
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, nodes)
}

func (a *app) dashboard(w http.ResponseWriter, r *http.Request) {
	node := r.PathValue("node")
	if !nodeName.MatchString(node) {
		fail(w, 400, "节点名无效")
		return
	}
	client, rec := a.savedPVE(w, r)
	if client == nil {
		return
	}
	var host hostStatus
	if err := client.call(r.Context(), http.MethodGet, "/nodes/"+node+"/status", &host); err != nil {
		fail(w, 502, err.Error())
		return
	}
	guests, err := client.guests(r.Context(), node)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	for i := range guests {
		guests[i].Locked = a.store.locked(pveLockKey(rec, guests[i].Kind, strconv.Itoa(guests[i].ID)))
	}
	send(w, 200, map[string]any{"host": host, "guests": guests})
}

func guestPath(w http.ResponseWriter, r *http.Request) (node, kind, vmid string, ok bool) {
	node, kind, vmid = r.PathValue("node"), r.PathValue("kind"), r.PathValue("vmid")
	id, err := strconv.Atoi(vmid)
	if err != nil || id < 100 || id > 999999999 || !nodeName.MatchString(node) || (kind != "qemu" && kind != "lxc") {
		fail(w, 400, "实例参数无效")
		return "", "", "", false
	}
	return node, kind, strconv.Itoa(id), true
}

func (a *app) lockGuest(w http.ResponseWriter, r *http.Request) {
	_, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Locked    *bool `json:"locked"`
		Confirmed bool  `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Locked == nil {
		fail(w, 400, "请指定锁定状态")
		return
	}
	if !*in.Locked && !in.Confirmed {
		fail(w, 400, "解除核心锁定需要二次确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, exists := a.store.get(r.PathValue("id"))
	if !exists || rec.Adapter != "pve" {
		fail(w, 404, "PVE 服务不存在")
		return
	}
	key := pveLockKey(rec, kind, vmid)
	entry := Audit{
		ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Target: kind + "/" + vmid, Action: "unlock", Result: "已解除核心锁定",
	}
	if err := a.store.update(func(st *state) error {
		if *in.Locked {
			st.Locks[key] = true
			entry.Action, entry.Result = "lock", "已开启核心锁定"
		} else {
			delete(st.Locks, key)
		}
		st.appendAudit(entry)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	send(w, 200, map[string]bool{"locked": *in.Locked})
}

func (a *app) power(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Action    string `json:"action"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !slices.Contains([]string{"start", "shutdown", "reboot", "stop"}, in.Action) {
		fail(w, 400, "电源操作无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	client, rec := a.savedPVE(w, r)
	if client == nil {
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: in.Action, Target: node + "/" + kind + "/" + vmid, Result: "发起"}
	status := 0
	if a.store.locked(pveLockKey(rec, kind, vmid)) {
		status, entry.Result = 409, "核心锁定已拦截"
	} else if in.Action != "start" && !in.Confirmed {
		status, entry.Result = 400, "需要二次确认"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if status != 0 {
		fail(w, status, entry.Result)
		return
	}
	err := client.call(r.Context(), http.MethodPost, "/nodes/"+entry.Target+"/status/"+in.Action, nil)
	if !a.finishAudit(w, entry.ID, "PVE 已受理", err) {
		return
	}
	send(w, 202, map[string]string{"status": "accepted"})
}

func (a *app) listAudit(w http.ResponseWriter, r *http.Request) {
	a.store.mu.RLock()
	defer a.store.mu.RUnlock()
	out := []Audit{}
	for i := len(a.store.state.Audit) - 1; i >= 0 && len(out) < 50; i-- {
		entry := a.store.state.Audit[i]
		if id := r.URL.Query().Get("service_id"); id == "" || entry.ServiceID == id {
			out = append(out, entry)
		}
	}
	send(w, 200, out)
}

var snapshotName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,39}$`)
var storageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func validSnapshot(name string) bool {
	return snapshotName.MatchString(name) && !strings.EqualFold(name, "current")
}

func validUPID(upid string) bool {
	return strings.HasPrefix(upid, "UPID:") && len(upid) > len("UPID:") &&
		!strings.ContainsAny(upid, "/?") && strings.IndexFunc(upid, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}) == -1
}

func validBackupVolume(storage, volume string) bool {
	prefix := storage + ":backup/"
	return storageName.MatchString(storage) && strings.HasPrefix(volume, prefix) && len(volume) > len(prefix) &&
		!strings.Contains(volume, "..") && strings.IndexFunc(volume, unicode.IsControl) == -1
}

func pveNodePath(node string) string {
	return "/nodes/" + url.PathEscape(node)
}

func pveGuestTarget(node, kind, vmid string) string {
	return url.PathEscape(node) + "/" + url.PathEscape(kind) + "/" + url.PathEscape(vmid)
}

func pveNodeRequest(w http.ResponseWriter, r *http.Request) string {
	node := r.PathValue("node")
	if !nodeName.MatchString(node) {
		fail(w, 400, "节点名无效")
		return ""
	}
	return pveNodePath(node)
}

func boolParam(value bool) string {
	if value {
		return "1"
	}
	return "0"
}

func (a *app) pveMutation(w http.ResponseWriter, r *http.Request, client *pveClient, rec record, action, target, path string, form url.Values, blocked bool) {
	entry := Audit{
		ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Action: action, Target: target, Result: "发起",
	}
	if blocked {
		entry.Result = "核心锁定已拦截"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if blocked {
		fail(w, 409, entry.Result)
		return
	}
	var upid *string
	err := client.callForm(r.Context(), r.Method, path, form, &upid)
	if upid != nil && *upid == "" {
		upid = nil
	}
	if err == nil && upid != nil && !validUPID(*upid) {
		err = errors.New("PVE 返回了无效的任务 ID")
	}
	result, status := "操作完成", http.StatusOK
	if upid != nil {
		result, status = "PVE 已受理", http.StatusAccepted
	}
	if a.finishAudit(w, entry.ID, result, err) {
		send(w, status, struct {
			UPID *string `json:"upid"`
		}{upid})
	}
}

func (a *app) listSnapshots(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	var items []json.RawMessage
	path := "/nodes/" + pveGuestTarget(node, kind, vmid) + "/snapshot"
	if err := client.call(r.Context(), http.MethodGet, path, &items); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if items == nil {
		items = []json.RawMessage{}
	}
	send(w, 200, items)
}

func (a *app) createSnapshot(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Name        string `json:"snapname"`
		Description string `json:"description"`
		VMState     *bool  `json:"vmstate"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !validSnapshot(in.Name) || (in.VMState != nil && kind != "qemu") {
		fail(w, 400, "快照名称或内存选项无效")
		return
	}
	form := url.Values{"snapname": {in.Name}}
	if in.Description != "" {
		form.Set("description", in.Description)
	}
	if in.VMState != nil {
		form.Set("vmstate", boolParam(*in.VMState))
	}
	if client, rec := a.savedPVE(w, r); client != nil {
		target := pveGuestTarget(node, kind, vmid)
		a.pveMutation(w, r, client, rec, "snapshot_create", target+"/"+in.Name, "/nodes/"+target+"/snapshot", form, false)
	}
}

func (a *app) changeSnapshot(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	name := r.PathValue("snap")
	if !validSnapshot(name) {
		fail(w, 400, "快照名称无效")
		return
	}
	rollback := r.Method == http.MethodPost
	var in struct {
		Confirmed bool `json:"confirmed"`
	}
	if rollback || r.ContentLength != 0 {
		if !decode(w, r, &in) {
			return
		}
	} else {
		in.Confirmed = r.URL.Query().Get("confirmed") == "true"
	}
	target := pveGuestTarget(node, kind, vmid)
	path := "/nodes/" + target + "/snapshot/" + url.PathEscape(name)
	action := "snapshot_delete"
	if rollback {
		action, path = "snapshot_rollback", path+"/rollback"
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		blocked := a.store.locked(pveLockKey(rec, kind, vmid))
		if !blocked && !in.Confirmed {
			fail(w, 400, "需要二次确认")
			return
		}
		a.pveMutation(w, r, client, rec, action, target+"/"+name, path, nil, blocked)
	}
}

func (a *app) listBackupStorages(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	if client, _ := a.savedPVE(w, r); client != nil {
		items, err := client.backupStorages(r.Context(), path)
		if err != nil {
			fail(w, 502, err.Error())
			return
		}
		send(w, 200, items)
	}
}

func (a *app) listBackups(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	query := r.URL.Query()
	storage := query.Get("storage")
	if query.Has("storage") && !storageName.MatchString(storage) {
		fail(w, 400, "存储名称无效")
		return
	}
	vmid := 0
	if query.Has("vmid") {
		var err error
		vmid, err = strconv.Atoi(query.Get("vmid"))
		if err != nil || vmid < 100 || vmid > 999999999 {
			fail(w, 400, "实例 ID 无效")
			return
		}
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	storages, err := client.backupStorages(r.Context(), path)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	backups := []pveBackup{}
	for _, item := range storages {
		if storage != "" && storage != item.ID {
			continue
		}
		var entries []pveBackup
		content := path + "/storage/" + url.PathEscape(item.ID) + "/content?content=backup"
		if err := client.call(r.Context(), http.MethodGet, content, &entries); err != nil {
			fail(w, 502, err.Error())
			return
		}
		for _, entry := range entries {
			if (vmid == 0 || vmid == entry.VMID) && validBackupVolume(item.ID, entry.VolID) {
				entry.Storage = item.ID
				backups = append(backups, entry)
			}
		}
	}
	slices.SortStableFunc(backups, func(a, b pveBackup) int { return cmp.Compare(b.Created, a.Created) })
	send(w, 200, backups)
}

func (a *app) createBackup(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Storage   string `json:"storage"`
		Mode      string `json:"mode"`
		Compress  string `json:"compress"`
		Notes     string `json:"notes"`
		Protected *bool  `json:"protected"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !storageName.MatchString(in.Storage) || !slices.Contains([]string{"snapshot", "suspend", "stop"}, in.Mode) ||
		!slices.Contains([]string{"zstd", "lzo", "gzip", "0"}, in.Compress) {
		fail(w, 400, "存储名称、备份模式或压缩格式无效")
		return
	}
	form := url.Values{"vmid": {vmid}, "storage": {in.Storage}, "mode": {in.Mode}, "compress": {in.Compress}, "remove": {"0"}}
	if in.Notes != "" {
		form.Set("notes-template", in.Notes)
	}
	if in.Protected != nil {
		form.Set("protected", boolParam(*in.Protected))
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		// Snapshot-mode backup is protective and stays available while
		// locked; suspend/stop modes change the guest state.
		blocked := in.Mode != "snapshot" && a.store.locked(pveLockKey(rec, kind, vmid))
		a.pveMutation(w, r, client, rec, "backup_create", pveGuestTarget(node, kind, vmid)+"/"+in.Storage, pveNodePath(node)+"/vzdump", form, blocked)
	}
}

type backupVolumeInput struct {
	Storage string `json:"storage"`
	VolID   string `json:"volid"`
}

var backupGuestPattern = regexp.MustCompile(`(?:^|/)(?:vzdump-(qemu|lxc)-([0-9]+)(?:[-.]|$)|(vm|ct)/([0-9]+)(?:/|$))`)

// backupGuestLocked reports whether the guest owning a backup volume is
// core-locked. Volume IDs that do not reveal their guest fail closed: any
// lock on the physical target blocks the mutation.
func (a *app) backupGuestLocked(rec record, volID string) bool {
	match := backupGuestPattern.FindStringSubmatch(volID)
	if match == nil {
		return a.store.anyPhysicalLock(rec)
	}
	kind, vmid := match[1], match[2]
	if kind == "" {
		kind, vmid = match[3], match[4]
		if kind == "vm" {
			kind = "qemu"
		} else {
			kind = "lxc"
		}
	}
	return a.store.locked(pveLockKey(rec, kind, vmid))
}

func (a *app) changeBackup(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	var volume backupVolumeInput
	var form url.Values
	action := "backup_delete"
	if r.Method == http.MethodPut {
		in := struct {
			backupVolumeInput
			Protected *bool `json:"protected"`
		}{}
		if !decode(w, r, &in) {
			return
		}
		if in.Protected == nil {
			fail(w, 400, "请指定备份保护状态")
			return
		}
		volume = in.backupVolumeInput
		form = url.Values{"protected": {boolParam(*in.Protected)}}
		action = "backup_protect"
	} else {
		in := struct {
			backupVolumeInput
			Confirmed bool `json:"confirmed"`
		}{}
		if r.ContentLength != 0 {
			if !decode(w, r, &in) {
				return
			}
		} else {
			query := r.URL.Query()
			in.backupVolumeInput = backupVolumeInput{Storage: query.Get("storage"), VolID: query.Get("volid")}
			in.Confirmed = query.Get("confirmed") == "true"
		}
		if !in.Confirmed {
			fail(w, 400, "需要二次确认")
			return
		}
		volume = in.backupVolumeInput
	}
	if !validBackupVolume(volume.Storage, volume.VolID) {
		fail(w, 400, "备份卷或存储名称无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		content := path + "/storage/" + url.PathEscape(volume.Storage) + "/content/" + url.PathEscape(volume.VolID)
		a.pveMutation(w, r, client, rec, action, r.PathValue("node")+"/"+volume.VolID, content, form, a.backupGuestLocked(rec, volume.VolID))
	}
}

func (a *app) readTask(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	upid := r.PathValue("upid")
	if !validUPID(upid) {
		fail(w, 400, "任务 ID 无效")
		return
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	start := 0
	if raw := r.URL.Query().Get("start"); raw != "" {
		offset, err := strconv.Atoi(raw)
		if err != nil || offset < 0 {
			fail(w, 400, "日志偏移量无效")
			return
		}
		start = offset
	}
	path += "/tasks/" + url.PathEscape(upid)
	var task pveTask
	if err := client.call(r.Context(), http.MethodGet, path+"/status", &task); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if err := client.call(r.Context(), http.MethodGet, path+"/log?start="+strconv.Itoa(start)+"&limit=80", &task.Log); err != nil {
		fail(w, 502, err.Error())
		return
	}
	task.MoreLog = len(task.Log) == 80
	task.UPID = upid
	if task.Log == nil {
		task.Log = []pveLogLine{}
	}
	send(w, 200, task)
}
