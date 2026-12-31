package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type app struct {
	store            *store
	version          string
	ctx              context.Context
	tasks            sync.WaitGroup
	secure, insecure *http.Client
	dialTCP          func(context.Context, string, string) (net.Conn, error)
	probeMu          sync.Mutex
	changeMu         sync.Mutex
	cacheMu          sync.Mutex
	probing          map[string]chan struct{} // Save-time probes by service revision.
	pve              map[string]cachedPVE
	fnos             map[string]cachedFNOS
	testedFNOS       *fnosClient
	testedFNOSUntil  time.Time
	linuxMu          sync.Mutex
	linuxSamples     map[string]linuxSample
	dialSSH          func(context.Context, string, string) (net.Conn, error)
	rosMu            sync.Mutex
	rosCounters      map[string]map[string]rosCounterSample
	composeTasks     map[string]*fnosComposeTask

	notifyMu            sync.Mutex
	notifyStates        map[string]telegramNotificationState
	resourceAlertStates map[string]resourceAlertState

	telegramHTTP *http.Client
	botReload    chan struct{} // Closed and replaced under changeMu on every successful save.
	updater      *updater
	updateMu     sync.Mutex
	restart      chan *RestartRequest
}

func newApp(s *store) *app {
	a := &app{
		store: s, ctx: context.Background(), secure: upstreamClient(false), insecure: upstreamClient(true),
		dialTCP:      (&net.Dialer{Timeout: 4 * time.Second}).DialContext,
		probing:      make(map[string]chan struct{}),
		pve:          map[string]cachedPVE{},
		fnos:         map[string]cachedFNOS{},
		linuxSamples: map[string]linuxSample{},
		dialSSH:      (&net.Dialer{Timeout: 8 * time.Second}).DialContext,
		rosCounters:  map[string]map[string]rosCounterSample{},
		composeTasks: map[string]*fnosComposeTask{},

		notifyStates:        map[string]telegramNotificationState{},
		resourceAlertStates: map[string]resourceAlertState{},

		botReload: make(chan struct{}),
		updater:   newUpdater(),
		restart:   make(chan *RestartRequest, 1),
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
		send(w, 200, a.health())
	})
	api.HandleFunc("GET /api/update/check", a.checkUpdate)
	api.HandleFunc("POST /api/update/apply", a.applyUpdate)
	api.HandleFunc("POST /api/update/rollback", a.rollbackUpdate)
	api.HandleFunc("GET /api/config/export", a.exportConfig)
	api.HandleFunc("POST /api/config/import", a.importConfig)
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
	api.HandleFunc("POST /api/services/{id}/probe", a.runProbe)
	api.HandleFunc("GET /api/groups", a.listGroups)
	api.HandleFunc("POST /api/groups", a.saveGroup)
	api.HandleFunc("DELETE /api/groups", a.deleteGroup)
	api.HandleFunc("POST /api/probes", a.runProbes)
	api.HandleFunc("GET /api/notify/telegram", a.getTelegramNotify)
	api.HandleFunc("PUT /api/notify/telegram", a.saveTelegramNotify)
	api.HandleFunc("POST /api/notify/telegram/test", a.testTelegramNotify)
	api.HandleFunc("GET /api/system", func(w http.ResponseWriter, r *http.Request) {
		send(w, 200, collectSystem(r.Context(), filepath.Dir(a.store.path)))
	})
	api.HandleFunc("POST /api/pve/test", a.testPVE)
	api.HandleFunc("POST /api/localdns/test", a.testLocalDNS)
	api.HandleFunc("GET /api/localdns/{id}/dashboard", a.dashboardLocalDNS)
	api.HandleFunc("GET /api/localdns/{id}/querylog/entries", a.entriesLocalDNS)
	api.HandleFunc("GET /api/localdns/{id}/querylog/rank/{type}", a.rankLocalDNS)
	api.HandleFunc("PUT /api/localdns/{id}/features", a.changeLocalDNS)
	api.HandleFunc("POST /api/localdns/{id}/querylog/{action}", a.changeLocalDNS)
	api.HandleFunc("POST /api/localdns/{id}/caches/{cacheId}/flush", a.changeLocalDNS)
	api.HandleFunc("POST /api/fnos/test", a.testFNOS)
	api.HandleFunc("GET /api/services/{id}/fnos/dashboard", a.dashboardFNOS)
	api.HandleFunc("GET /api/services/{id}/fnos/containers/{container}/logs", a.logsFNOS)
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
	const linuxAPI = "/api/services/{id}/linux/"
	api.HandleFunc("POST /api/linux/test", a.testLinux)
	api.HandleFunc("GET "+linuxAPI+"dashboard", a.dashboardLinux)
	api.HandleFunc("POST "+linuxAPI+"power", a.powerLinux)
	api.HandleFunc("PUT "+linuxAPI+"lock", a.lockLinux)
	for _, scope := range []string{"systemd", "docker"} {
		api.HandleFunc("POST "+linuxAPI+scope+"/{target}/action", a.actionLinux(scope))
		api.HandleFunc("GET "+linuxAPI+scope+"/{target}/logs", a.logsLinux(scope))
	}
	api.HandleFunc("POST "+linuxAPI+"processes/{pid}/signal", a.signalLinux)
	api.HandleFunc("GET "+linuxAPI+"terminal", a.terminalLinux)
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
	api.HandleFunc("GET "+nodeAPI+"/provision-options", a.provisionOptions)
	api.HandleFunc("POST "+nodeAPI+"/lxc", a.createLXC)
	api.HandleFunc("POST "+nodeAPI+"/qemu", a.createVM)
	api.HandleFunc("POST "+guestAPI+"/clone", a.cloneGuest)
	api.HandleFunc("DELETE "+guestAPI, a.deleteGuest)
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
		if strings.HasPrefix(r.URL.Path, "/api/") {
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
	return decodeLimited(w, r, value, 64<<10)
}

func decodeLimited(w http.ResponseWriter, r *http.Request, value any, limit int64) bool {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || kind != "application/json" {
		fail(w, 415, "请提交 JSON 数据")
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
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

// credentialSecurityChanged reports whether reusing a saved credential would
// send it under weaker (or simply different) transport security than it was
// saved with: toggling TLS verification, or downgrading https to http. In
// that case the user must re-enter the credential explicitly instead of the
// saved one being reused silently.
func credentialSecurityChanged(old, out record) bool {
	if old.Insecure != out.Insecure || old.HostFingerprint != out.HostFingerprint {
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
