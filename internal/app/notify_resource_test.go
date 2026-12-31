package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestResourceConfigDefaultsAndPersistence(t *testing.T) {
	dir := t.TempDir()
	open := func() *store {
		t.Helper()
		s, err := openStore(dir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	defaults := func(tg telegramConfig) {
		t.Helper()
		if tg.ResourceAlertEnabled || tg.CPUThreshold != 90 || tg.MemoryThreshold != 90 || tg.StorageThreshold != 85 || tg.ResourceConsecutive != 2 || tg.ResourceCooldownMin != 60 {
			t.Fatal("wrong resource defaults")
		}
	}
	defaults(normalizeTelegramConfig(telegramConfig{}))
	initial := open()
	defaults(initial.state.Telegram)
	initial.close()
	// A real pre-resource state file has no resource keys, including thresholds.
	legacy := []byte(`{"services":{},"locks":{},"telegram":{"failure_threshold":4,"notify_recovery":false}}`)
	if err := os.WriteFile(initial.path, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	s := open()
	defaults(s.state.Telegram)
	if s.state.Telegram.FailureThreshold != 4 || s.state.Telegram.NotifyRecovery {
		t.Fatal("legacy settings changed")
	}
	h := newApp(s).routes(nil)
	put := func(fields map[string]any, status int) telegramNotifyResponse {
		t.Helper()
		res := request(t, h, "PUT", botConfigPath, fields, status)
		if status != 200 {
			return telegramNotifyResponse{}
		}
		return readJSON[telegramNotifyResponse](t, res)
	}
	got := put(map[string]any{"resource_alert_enabled": true, "cpu_threshold": 0, "memory_threshold": 50, "storage_threshold": 99,
		"resource_consecutive": 1, "resource_cooldown_minutes": 5}, 200)
	if got.Enabled || !got.ResourceAlertEnabled || got.CPUThreshold != 0 || got.MemoryThreshold != 50 || got.StorageThreshold != 99 || got.ResourceConsecutive != 1 || got.ResourceCooldownMin != 5 {
		t.Fatalf("wrong lower limits: %+v", got)
	}
	got = put(map[string]any{"resource_consecutive": 10, "resource_cooldown_minutes": 1440}, 200)
	if got.ResourceConsecutive != 10 || got.ResourceCooldownMin != 1440 || got.CPUThreshold != 0 || got.MemoryThreshold != 50 {
		t.Fatalf("partial update lost settings: %+v", got)
	}
	for _, field := range []string{"cpu_threshold", "memory_threshold", "storage_threshold"} {
		for _, value := range []any{-1, 1, 49, 100, 85.5} {
			put(map[string]any{field: value}, 400)
		}
	}
	for _, invalid := range []map[string]any{
		{"resource_consecutive": 0}, {"resource_consecutive": 11}, {"resource_cooldown_minutes": 4}, {"resource_cooldown_minutes": 1441},
		{"memory_threshold": 0, "storage_threshold": 0}, {"unknown_threshold": 90},
	} {
		put(invalid, 400)
	}
	if found := readJSON[telegramNotifyResponse](t, request(t, h, "GET", botConfigPath, nil, 200)); found != got {
		t.Fatal("rejected settings modified the saved config")
	}
	put(map[string]any{"resource_alert_enabled": false, "memory_threshold": 0, "storage_threshold": 0}, 200)
	s.close()
	reopened := open()
	defer reopened.close()
	tg := reopened.state.Telegram
	if tg.CPUThreshold != 0 || tg.MemoryThreshold != 0 || tg.StorageThreshold != 0 || tg.ResourceConsecutive != 10 || tg.ResourceCooldownMin != 1440 {
		t.Fatal("disabled thresholds did not survive reopen")
	}
}

func TestResourceConfigBackup(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	settings := map[string]any{"resource_alert_enabled": true, "cpu_threshold": 0, "memory_threshold": 83, "storage_threshold": 57,
		"resource_consecutive": 7, "resource_cooldown_minutes": 21}
	input := maps.Clone(settings)
	input["enabled"], input["chat_id"], input["bot_token"] = true, "-100123", botTestToken
	request(t, h, "PUT", botConfigPath, input, 200)
	before := a.store.state.Telegram
	export := request(t, h, "GET", "/api/config/export", nil, 200)
	if strings.Contains(export.Body.String(), "bot_token") || strings.Contains(export.Body.String(), botTestToken) {
		t.Fatal("backup included bot credentials")
	}
	backup := readJSON[map[string]any](t, export)
	tg := backup["telegram"].(map[string]any)
	for key, want := range settings {
		if fmt.Sprint(tg[key]) != fmt.Sprint(want) {
			t.Errorf("backup field %s = %v, want %v", key, tg[key], want)
		}
	}
	in := map[string]any{"mode": "replace", "confirmed": true, "config": backup}
	for _, invalid := range []map[string]any{
		{"cpu_threshold": -1}, {"memory_threshold": 49}, {"storage_threshold": 100}, {"resource_consecutive": 0},
		{"resource_consecutive": 11}, {"resource_cooldown_minutes": 0}, {"resource_cooldown_minutes": 1441},
		{"memory_threshold": 0, "storage_threshold": 0}, {"bot_token": "forbidden"},
	} {
		bad := maps.Clone(tg)
		maps.Copy(bad, invalid)
		backup["telegram"] = bad
		request(t, h, "POST", "/api/config/import", in, 400)
	}
	backup["telegram"] = tg
	request(t, h, "PUT", botConfigPath, map[string]any{"cpu_threshold": 77, "resource_alert_enabled": false}, 200)
	a.resourceAlertStates["old:host:memory"] = resourceAlertState{alerting: true}
	request(t, h, "POST", "/api/config/import", in, 200)
	if a.store.state.Telegram.settings() != before.settings() || !bytes.Equal(a.store.state.Telegram.BotToken, before.BotToken) || len(a.resourceAlertStates) != 0 {
		t.Fatal("replace lost settings or retained stale resource alerts")
	}
	fresh, _ := testApp(t)
	request(t, fresh.routes(nil), "POST", "/api/config/import", map[string]any{"mode": "merge", "config": backup}, 200)
	merged := fresh.store.state.Telegram
	if merged.Enabled || len(merged.BotToken) != 0 || !merged.ResourceAlertEnabled || merged.CPUThreshold != 0 || merged.StorageThreshold != 57 {
		t.Fatal("credential-free merge must retain resource preferences without enabling notifications")
	}
	for key := range settings {
		delete(tg, key)
	}
	request(t, h, "POST", "/api/config/import", in, 200)
	old := a.store.state.Telegram
	if !old.Enabled || old.ResourceAlertEnabled || old.CPUThreshold != 90 || old.MemoryThreshold != 90 || old.StorageThreshold != 85 || old.ResourceConsecutive != 2 || old.ResourceCooldownMin != 60 {
		t.Fatal("old backup did not receive resource defaults")
	}
}

func TestResourceAlertTransitions(t *testing.T) {
	cfg := defaultTelegramConfig()
	base := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	var state resourceAlertState
	for _, step := range []struct {
		minute int
		value  float64
		want   string
		active bool
	}{
		{0, 90, "", false}, {1, 89, "", false}, {2, 92, "", false}, {3, 90, "resource_alert", true},
		{4, 95, "", true}, {5, 85.1, "", true}, {6, 90, "", true}, {7, 85, "resource_recovery", false},
		{8, 100, "", false}, {9, 99, "", false}, {62, 99, "", false}, {63, 90, "resource_alert", true},
		{64, 84, "resource_recovery", false},
	} {
		now := base.Add(time.Duration(step.minute) * time.Minute)
		got := state.observe(resourceMetric{threshold: 90, value: step.value}, cfg, now)
		if got != step.want || state.alerting != step.active {
			t.Fatalf("minute %d: event %q, state %+v", step.minute, got, state)
		}
		if step.minute == 7 && (state.consecutive != 0 || !state.lastSentAt.Equal(base.Add(3*time.Minute))) {
			t.Fatal("recovery did not reset the count and preserve cooldown")
		}
		if step.minute == 7 {
			_, text := resourceTelegramMessage(&telegramNotification{kind: got, resource: &resourceMetric{value: step.value}, downSince: state.alertedAt, recoveredAt: now})
			if !strings.Contains(text, "持续时长：<code>4 分 0 秒</code>") {
				t.Fatal("recovery duration must start at the first alert")
			}
		}
	}
	for _, healthy := range []string{"clean", "healthy", "active"} {
		state = resourceAlertState{}
		observe := func(status string) string { return state.observe(resourceMetric{health: status}, cfg, base) }
		if observe("degraded") != "" || observe("error") != "resource_alert" || observe("rebuilding") != "" || !state.alerting || observe(healthy) != "resource_recovery" || state.alerting {
			t.Errorf("unexpected pool transitions for %s: %+v", healthy, state)
		}
	}
	cfg.NotifyRecovery = false
	state.alerting = true
	if kind := state.observe(resourceMetric{health: "clean"}, cfg, base); kind != "" || state.alerting || state.consecutive != 0 {
		t.Fatal("muted recovery did not clear alert")
	}
}

func enableResourceNotifications(t *testing.T, a *app) {
	t.Helper()
	request(t, a.routes(nil), "PUT", botConfigPath, map[string]any{
		"enabled": true, "bot_token": botTestToken, "chat_id": "-100123", "api_base": "https://bot.invalid", "resource_alert_enabled": true,
	}, 200)
}

func TestWatchResourcesGatingConcurrencyAndCancellation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		h := a.routes(nil)
		var reads, finished atomic.Int32
		a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			deadline, ok := r.Context().Deadline()
			if !ok || time.Until(deadline) != 15*time.Second || r.URL.Path != "/api2/json/nodes" {
				t.Error("missing per-device deadline or unexpected request")
			}
			reads.Add(1)
			<-r.Context().Done()
			finished.Add(1)
			w.WriteHeader(503)
		})
		for range 6 {
			request(t, h, "POST", "/api/services", pveSample("token"), 201)
		}
		unmonitored := sample("普通服务", "http://unmonitored.invalid")
		unmonitored.ProbeType = "none"
		request(t, h, "POST", "/api/services", unmonitored, 201)
		request(t, h, "PUT", botConfigPath, map[string]any{"resource_alert_enabled": true, "bot_token": botTestToken, "chat_id": "-100123"}, 200)
		a.checkResourcesOnce(t.Context())
		configureTelegramForTest(t, a, "https://bot.invalid", botTestToken, 2)
		a.checkResourcesOnce(t.Context())
		if err := a.store.update(func(st *state) error {
			st.Telegram.ResourceAlertEnabled, st.Telegram.BotToken = true, nil
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		a.checkResourcesOnce(t.Context())
		if reads.Load() != 0 {
			t.Fatal("disabled or unconfigured watcher contacted a device")
		}
		enableResourceNotifications(t, a)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan struct{})
		go func() { defer close(done); a.watchResources(ctx) }()
		synctest.Wait()
		if reads.Load() != 4 {
			t.Fatalf("initial workers = %d", reads.Load())
		}
		time.Sleep(119 * time.Second)
		synctest.Wait()
		if reads.Load() != 6 || finished.Load() != 6 {
			t.Fatal("incorrect target count or workers did not time out")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if reads.Load() != 10 {
			t.Fatal("expected the next cycle at two minutes")
		}
		cancel()
		synctest.Wait()
		select {
		case <-done:
		default:
			t.Fatal("resource watcher survived cancellation")
		}
		if finished.Load() != reads.Load() {
			t.Fatal("pending resource reads survived cancellation")
		}
	})
}

func TestResourceServiceChangesAndFailedSamples(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	enableResourceNotifications(t, a)
	in := pveSample("token")
	in.ProbeType = "none"
	svc := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	path := "/api/services/" + svc.ID
	key := svc.ID + ":node/main:cpu"
	var fail, hold atomic.Bool
	started, release := make(chan struct{}), make(chan struct{})
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api2/json/nodes" {
			fmt.Fprint(w, `{"data":[{"node":"main","status":"online"}]}`)
			return
		}
		if hold.Load() {
			close(started)
			<-release
		}
		if fail.Load() {
			http.Error(w, "device error "+in.TokenSecret, 503)
			return
		}
		fmt.Fprint(w, `{"data":{"cpu":0.99}}`)
	})
	var sends atomic.Int32
	a.telegramHTTP = mockHTTP(func(w http.ResponseWriter, _ *http.Request) {
		sends.Add(1)
		fmt.Fprintf(w, `{"ok":false,"description":"denied %s"}`, botTestToken)
	})
	a.checkResourcesOnce(t.Context())
	first := a.resourceAlertStates[key]
	if first.consecutive != 1 || first.alerting {
		t.Fatal("first sample did not start a streak independent of probing")
	}
	fail.Store(true)
	a.checkResourcesOnce(t.Context())
	if a.resourceAlertStates[key] != first {
		t.Fatal("failed node sample changed its alert state")
	}
	fail.Store(false)
	a.checkResourcesOnce(t.Context())
	waitNotifyTasks(t, a)
	last := a.store.state.Audit[len(a.store.state.Audit)-1]
	if sends.Load() != 1 || last.Action != "notify" || !strings.Contains(last.Result, "CPU") || !strings.Contains(last.Result, "发送失败") || !strings.Contains(last.Result, "denied") || strings.Contains(last.Result, botTestToken) {
		t.Fatal("missing or unsafe delivery failure audit")
	}
	other := svc.ID + ":pool/vol1:health"
	a.resourceAlertStates[other] = first
	request(t, h, "PUT", botConfigPath, map[string]any{"cpu_threshold": 0}, 200)
	a.checkResourcesOnce(t.Context())
	if _, found := a.resourceAlertStates[key]; found || a.resourceAlertStates[other] != first {
		t.Fatal("disabling one threshold must only clear that metric")
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"resource_alert_enabled": false}, 200)
	if len(a.resourceAlertStates) != 0 {
		t.Fatal("resource alerts remained after disabling")
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"resource_alert_enabled": true, "cpu_threshold": 90}, 200)
	a.checkResourcesOnce(t.Context())
	hold.Store(true)
	done := make(chan struct{})
	go func() { defer close(done); a.checkResourcesOnce(t.Context()) }()
	<-started
	in.Name = "重命名"
	request(t, h, "PUT", path, in, 200)
	close(release)
	<-done
	waitNotifyTasks(t, a)
	if len(a.resourceAlertStates) != 0 || sends.Load() != 1 {
		t.Fatal("a delayed response restored alerts after an edit")
	}
	a.resourceAlertStates[key], a.resourceAlertStates[other], a.resourceAlertStates["peer:host:cpu"] = first, first, first
	request(t, h, "DELETE", path, nil, 204)
	if len(a.resourceAlertStates) != 1 || a.resourceAlertStates["peer:host:cpu"] != first {
		t.Fatal("service deletion did not isolate alert state by service ID")
	}
}

func TestResourceNotificationsAcrossAdapters(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	enableResourceNotifications(t, a)
	var recovered atomic.Bool
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("resource monitoring issued an upstream mutation")
		}
		switch r.URL.Path {
		case "/api2/json/nodes":
			fmt.Fprint(w, `{"data":[{"node":"pve1","status":"online"},{"node":"pve2","status":"online"},{"node":"skip","status":"offline"}]}`)
		case "/api2/json/nodes/pve1/status":
			if recovered.Load() {
				fmt.Fprint(w, `{"data":{"cpu":0.85,"memory":{"used":80,"total":100},"rootfs":{"used":75,"total":100}}}`)
			} else {
				fmt.Fprint(w, `{"data":{"cpu":0.90,"memory":{"used":91,"total":100},"rootfs":{"used":85,"total":100}}}`)
			}
		case "/api2/json/nodes/pve2/status":
			fmt.Fprint(w, `{"data":{"cpu":0.2,"memory":{"total":0}}}`)
		case "/rest/system/resource":
			if recovered.Load() {
				fmt.Fprint(w, `{"cpu-load":"15","total-memory":"1073741824","free-memory":"536870912"}`)
			} else {
				fmt.Fprint(w, `{"cpu-load":"97","total-memory":"1073741824","free-memory":"67108864"}`)
			}
		case "/rest/system/routerboard", "/rest/system/identity", "/rest/system/health":
			fmt.Fprint(w, `[]`)
		default:
			t.Errorf("unexpected device endpoint: %s", r.URL.Path)
		}
	})
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockFNOS{key: key, rpc: func(method string, _ map[string]any) []map[string]any {
		var field string
		var value any
		switch method {
		case "appcgi.resmon.cpu":
			if recovered.Load() {
				return nil
			}
			field, value = "data", map[string]any{"cpu": map[string]any{"busy": map[string]any{"all": "92.5"}}}
		case "appcgi.resmon.mem":
			if recovered.Load() {
				return nil
			}
			field, value = "data", map[string]any{"mem": map[string]any{"used": 15 << 30, "total": 16 << 30}}
		case "stor.general":
			free := uint64(1 << 39)
			if recovered.Load() {
				free = 2 << 40
			}
			field, value = "array", []map[string]any{{"uuid": "pool-1", "name": "md0", "mountpoint": "/vol1<&> nas-password +&= 012345 long-token " + botTestToken, "fsSize": uint64(4 << 40), "frSize": free}}
		case "stor.state":
			if !recovered.Load() {
				return nil
			} // Default mock has a degraded RAID member.
			field, value = "state", []map[string]any{{"uuid": "pool-1", "arrayState": "clean"}}
		default:
			return nil
		}
		return []map[string]any{{"result": "succ", field: value}}
	}}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	nas := fnosSample(address)
	nas.OTP = "012345"
	pve := pveSample("token")
	pve.Name = "PVE <主机>&"
	var services []Service
	for _, input := range []serviceInput{pve, nas, rosSample("https://router.invalid")} {
		services = append(services, readJSON[Service](t, request(t, h, "POST", "/api/services", input, 201)))
	}
	var mu sync.Mutex
	var messages []string
	a.telegramHTTP = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		var body botReply
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.ChatID != "-100123" || r.Method != "POST" || r.URL.Path != "/bot"+botTestToken+"/sendMessage" {
			t.Error("invalid resource notification request")
		}
		checkTelegramHTML(t, body)
		mu.Lock()
		messages = append(messages, body.Text)
		mu.Unlock()
		fmt.Fprint(w, `{"ok":true}`)
	})
	poll := func() {
		a.checkResourcesOnce(t.Context())
		waitNotifyTasks(t, a)
	}
	// Atomic store updates replace the inode. Keep the original open so even
	// repeated writes of identical bytes cannot pass by reusing its inode.
	noWrite := func() {
		t.Helper()
		f, err := os.Open(a.store.path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		before, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		poll()
		after, err := os.Stat(a.store.path)
		if err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
			t.Fatal("silent resource check rewrote state.json")
		}
	}
	noWrite()
	if len(messages) != 0 || len(a.resourceAlertStates) != 9 || a.resourceAlertStates[services[1].ID+":pool/pool-1:health"].consecutive != 1 {
		t.Fatalf("first cycle: %d messages, %d pending metrics", len(messages), len(a.resourceAlertStates))
	}
	poll()
	noWrite()
	if len(messages) != 9 {
		t.Fatalf("expected one alert per metric, got %d", len(messages))
	}
	alerts := strings.Join(messages, "\n")
	for _, want := range []string{"PVE &lt;主机&gt;&amp;", "节点 pve1 · CPU 使用率", "节点 pve1 · 内存使用率", "节点 pve1 · 根分区存储使用率", "触发阈值：<code>85%", "92.5%", "15.0/16.0 GiB", "存储池 /vol1&lt;&amp;&gt;", "3.5/4.0 TiB", "健康状态", "当前值：<code>降级</code>", "Edge router", "97.0%", "93.8%"} {
		if !strings.Contains(alerts, want) {
			t.Errorf("missing alert text %q", want)
		}
	}
	recovered.Store(true)
	poll()
	noWrite()
	recovered.Store(false)
	noWrite()
	noWrite()
	if len(messages) != 18 {
		t.Fatalf("expected one recovery per metric and no rebound, got %d total messages", len(messages))
	}
	for i, message := range messages {
		if i < 9 && !strings.HasPrefix(message, "⚠️ <b>LanDeck · 资源告警</b>") || i >= 9 && (!strings.HasPrefix(message, "✅ <b>LanDeck · 资源恢复</b>") || !strings.Contains(message, "持续时长：")) {
			t.Errorf("unexpected template at message %d", i)
		}
	}
	counts := map[string]int{}
	for _, entry := range a.store.state.Audit {
		if entry.Action != "notify" {
			continue
		}
		counts[entry.ServiceID]++
		if entry.Target != "telegram" || !strings.Contains(entry.Result, "发送成功") || !strings.Contains(entry.Result, "使用率") && !strings.Contains(entry.Result, "健康状态") {
			t.Error("incomplete resource audit")
		}
	}
	if !maps.Equal(counts, map[string]int{services[0].ID: 6, services[1].ID: 8, services[2].ID: 4}) {
		t.Errorf("incomplete per-device audits: %v", counts)
	}
	disk, err := os.ReadFile(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{botTestToken, pve.TokenSecret, nas.Password, nas.OTP, "short-token", "long-token", "Router-Secret"} {
		if strings.Contains(strings.Join(messages, "\n"), secret) || bytes.Contains(disk, []byte(secret)) {
			t.Error("device or Telegram secret leaked into a message or persisted audit")
		}
	}
}
