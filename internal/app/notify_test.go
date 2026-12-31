package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newNotifyTestTransport(t *testing.T, handler http.Handler) (string, *http.Client, func()) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		if !errors.Is(err, os.ErrPermission) {
			t.Fatal(err)
		}
		t.Logf("loopback unavailable, using in-process HTTP transport: %v", err)
		return "http://telegram.invalid", &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			res := w.Result()
			res.Request = req
			return res, nil
		})}, func() {}
	}
	listener.Close()
	server := httptest.NewServer(handler)
	return server.URL, server.Client(), server.Close
}

func configureTelegramForTest(t *testing.T, a *app, apiBase, token string, threshold int) {
	t.Helper()
	if err := a.store.update(func(st *state) error {
		st.Telegram = telegramConfig{
			Enabled:          true,
			ChatID:           "-100123",
			APIBase:          apiBase,
			FailureThreshold: threshold,
			NotifyRecovery:   true,
			BotToken:         a.store.encryptTelegramToken(token, apiBase),
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func waitNotifyTasks(t *testing.T, a *app) {
	t.Helper()
	a.tasks.Wait()
}

func TestTelegramClientSendMessageAndRedactsErrors(t *testing.T) {
	const token = "12345:super-secret-token"
	var requests atomic.Int32
	base, clientHTTP, closeServer := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/bot"+token+"/sendMessage" {
			t.Errorf("path = %q", r.URL.Path)
		}
		if got := r.Header.Get("Content-Type"); got != "application/json" {
			t.Errorf("content type = %q", got)
		}
		var body botReply
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		checkTelegramHTML(t, body)
		if body.ChatID != "-100123" || body.Text != "<b>hello [已隐藏]</b>" {
			t.Errorf("body = %#v", body)
		}
		_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":1}}`)
	}))
	defer closeServer()

	client := newTelegramClient(token, base+"/")
	client.http = clientHTTP
	if err := client.sendHTML(context.Background(), "-100123", "<b>hello "+token+"</b>"); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 {
		t.Fatalf("requests = %d", requests.Load())
	}

	failureBase, failureHTTP, closeFailure := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"ok":false,"description":"bad `+token+`"}`)
	}))
	defer closeFailure()
	failureClient := newTelegramClient(token, failureBase)
	failureClient.http = failureHTTP
	err := failureClient.sendHTML(context.Background(), "-100123", "hello")
	if err == nil || strings.Contains(err.Error(), token) || strings.Contains(err.Error(), failureBase) {
		t.Fatalf("unsafe error: %v", err)
	}
	if !strings.Contains(err.Error(), "HTTP 401") {
		t.Fatalf("error = %v", err)
	}
}

func TestTelegramClientRejectsRedirects(t *testing.T) {
	const token = "12345:redirect-secret"
	for _, status := range []int{http.StatusFound, http.StatusTemporaryRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var sourceRequests, targetRequests atomic.Int32
			target := "https://redirect-target.example/collect"
			transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.Host == "redirect-target.example" {
					targetRequests.Add(1)
				} else {
					sourceRequests.Add(1)
				}
				return &http.Response{
					StatusCode: status,
					Header:     http.Header{"Location": []string{target}},
					Body:       io.NopCloser(strings.NewReader("redirect " + token)),
					Request:    req,
				}, nil
			})

			var client *telegramClient
			if status == http.StatusFound {
				client = newTelegramClient(token, "https://telegram-source.example")
				client.http.Transport = transport
			} else {
				a, _ := testApp(t)
				// The reused client follows redirects by default; telegramClient must
				// copy it and explicitly restore the Telegram redirect policy.
				a.telegramHTTP = &http.Client{Transport: transport}
				client = a.telegramClient(token, "https://telegram-source.example")
			}

			err := client.sendHTML(context.Background(), "-100123", "hello")
			if err == nil || err.Error() != "Telegram HTTP "+strconv.Itoa(status) {
				t.Fatalf("redirect error = %v", err)
			}
			if strings.Contains(err.Error(), token) || sourceRequests.Load() != 1 || targetRequests.Load() != 0 {
				t.Fatalf("redirect safety: err=%v source=%d target=%d", err, sourceRequests.Load(), targetRequests.Load())
			}
		})
	}
}

func TestTelegramNotifyStateMachineDebouncesAndRecovers(t *testing.T) {
	a, _ := testApp(t)
	var messages []string
	telegramBase, clientHTTP, closeServer := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body botReply
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		checkTelegramHTML(t, body)
		messages = append(messages, body.Text)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer closeServer()
	a.telegramHTTP = clientHTTP
	configureTelegramForTest(t, a, telegramBase, "12345:state-secret", 2)
	service := Service{ID: "svc", Name: `媒体</b><a href="x">&'`, URL: "http://service.invalid", ProbeType: "http"}
	base := time.Date(2026, 12, 28, 15, 59, 0, 0, time.UTC)
	offlineAt, recoveredAt := base.Add(30*time.Second), base.Add(2*time.Minute)

	a.observeProbe(service, &ProbeResult{Status: "offline", CheckedAt: base})
	if len(messages) != 0 || a.notifyStates[service.ID].consecutiveFailures != 1 {
		t.Fatalf("first failure state = %+v, messages = %d", a.notifyStates[service.ID], len(messages))
	}
	a.observeProbe(service, &ProbeResult{Status: "offline", CheckedAt: offlineAt})
	waitNotifyTasks(t, a)
	const serviceLine = "\n\n• 服务：<b>媒体&lt;/b&gt;&lt;a href=&#34;x&#34;&gt;&amp;&#39;</b>"
	wantOffline := "🚨 <b>LanDeck · 服务离线</b>" + serviceLine + "\n• 连续失败：<code>2 次</code>\n• 时间：<code>" + offlineAt.Local().Format(time.DateTime) + "</code>"
	if len(messages) != 1 || messages[0] != wantOffline {
		t.Fatalf("offline notification = %#v", messages)
	}
	a.observeProbe(service, &ProbeResult{Status: "offline", CheckedAt: base.Add(time.Minute)})
	waitNotifyTasks(t, a)
	if len(messages) != 1 {
		t.Fatalf("continued offline sent %d messages", len(messages))
	}
	a.observeProbe(service, &ProbeResult{Status: "online", LatencyMS: 23, CheckedAt: recoveredAt})
	waitNotifyTasks(t, a)
	wantRecovery := "✅ <b>LanDeck · 服务恢复</b>" + serviceLine + "\n• 中断时长：<code>2 分 0 秒</code>\n• 当前延迟：<code>23 ms</code>\n• 时间：<code>" + recoveredAt.Local().Format(time.DateTime) + "</code>"
	if len(messages) != 2 || messages[1] != wantRecovery {
		t.Fatalf("recovery notification = %#v", messages)
	}
	if _, ok := a.notifyStates[service.ID]; ok {
		t.Fatal("recovery did not reset alert state")
	}

	a.notifyStates[service.ID] = telegramNotificationState{consecutiveFailures: 5, alerting: true, downSince: base}
	a.resetNotifyState(service.ID)
	if _, ok := a.notifyStates[service.ID]; ok {
		t.Fatal("explicit state reset failed")
	}
}

func TestTelegramNotifyStateResetsWhenServiceChangesOrDeletes(t *testing.T) {
	a, _ := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) })
	h := a.routes(nil)
	created := readJSON[Service](t, request(t, h, http.MethodPost, "/api/services", sample("服务", "http://service.invalid"), http.StatusCreated))
	a.tasks.Wait()
	a.notifyStates[created.ID] = telegramNotificationState{consecutiveFailures: 2, alerting: true}
	changed := sample("服务", "http://other.invalid")
	request(t, h, http.MethodPut, "/api/services/"+created.ID, changed, http.StatusOK)
	a.tasks.Wait()
	if state := a.notifyStates[created.ID]; state.alerting || state.consecutiveFailures != 1 {
		t.Fatal("new address inherited the previous failure streak")
	}
	a.notifyStates[created.ID] = telegramNotificationState{consecutiveFailures: 2, alerting: true}
	changed.ProbeType = "none"
	request(t, h, http.MethodPut, "/api/services/"+created.ID, changed, http.StatusOK)
	if _, ok := a.notifyStates[created.ID]; ok {
		t.Fatal("probe disable left notification state")
	}
	a.notifyStates[created.ID] = telegramNotificationState{consecutiveFailures: 2, alerting: true}
	request(t, h, http.MethodDelete, "/api/services/"+created.ID, nil, http.StatusNoContent)
	if _, ok := a.notifyStates[created.ID]; ok {
		t.Fatal("deleted service left notification state")
	}
}

func TestTelegramNotifyConfigEncryptsTokenAndReusesIt(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	const token = "98765:config-secret"
	started := time.Now().Truncate(time.Second)
	base, clientHTTP, closeServer := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body botReply
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		checkTelegramHTML(t, body)
		stamp := strings.TrimPrefix(body.Text, "🔔 <b>LanDeck · Telegram 测试</b>\n\n通知通道连接正常\n• 发送时间：<code>")
		stamp = strings.TrimSuffix(stamp, "</code>")
		sentAt, err := time.ParseInLocation(time.DateTime, stamp, time.Local)
		if err != nil || sentAt.Before(started) || sentAt.After(time.Now()) {
			t.Errorf("unexpected local send time: %q", stamp)
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer closeServer()
	a.telegramHTTP = clientHTTP

	put := map[string]any{
		"enabled":           true,
		"bot_token":         token,
		"chat_id":           "-100123",
		"api_base":          base,
		"failure_threshold": 3,
		"notify_recovery":   false,
	}
	got := readJSON[telegramNotifyResponse](t, request(t, h, http.MethodPut, "/api/notify/telegram", put, http.StatusOK))
	if !got.HasToken || got.FailureThreshold != 3 || got.NotifyRecovery {
		t.Fatalf("saved config = %+v", got)
	}
	stateBytes, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(stateBytes, []byte(token)) || !bytes.Contains(stateBytes, []byte(`"bot_token"`)) {
		t.Fatalf("state.json leaked or omitted encrypted token: %s", stateBytes)
	}
	get := request(t, h, http.MethodGet, "/api/notify/telegram", nil, http.StatusOK)
	if bytes.Contains(get.Body.Bytes(), []byte(token)) || bytes.Contains(get.Body.Bytes(), []byte("bot_token")) {
		t.Fatalf("GET leaked token: %s", get.Body.String())
	}

	modified := map[string]any{"enabled": true, "chat_id": "-100456", "failure_threshold": 4, "notify_recovery": true, "bot_token": ""}
	got = readJSON[telegramNotifyResponse](t, request(t, h, http.MethodPut, "/api/notify/telegram", modified, http.StatusOK))
	if !got.HasToken || got.FailureThreshold != 4 || got.ChatID != "-100456" {
		t.Fatalf("modified config = %+v", got)
	}
	a.store.mu.RLock()
	decrypted, err := a.store.decryptTelegramToken(a.store.state.Telegram.BotToken, a.store.state.Telegram.APIBase)
	a.store.mu.RUnlock()
	if err != nil || decrypted != token {
		t.Fatalf("reused token = %q, err = %v", decrypted, err)
	}

	before := len(a.store.state.Audit)
	request(t, h, http.MethodPost, "/api/notify/telegram/test", map[string]any{
		"enabled": true, "bot_token": token, "chat_id": "-100789", "api_base": base,
		"failure_threshold": 2, "notify_recovery": true,
	}, http.StatusOK)
	if len(a.store.state.Audit) <= before {
		t.Fatal("test notification did not append audit")
	}
	for _, audit := range a.store.state.Audit {
		if strings.Contains(audit.Result, token) || strings.Contains(audit.Target, token) {
			t.Fatalf("audit leaked token: %+v", audit)
		}
	}
	failureBase, failureHTTP, closeFailure := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"ok":false,"description":"bad `+token+`"}`)
	}))
	defer closeFailure()
	a.telegramHTTP = failureHTTP
	failureResponse := request(t, h, http.MethodPost, "/api/notify/telegram/test", map[string]any{
		"enabled": true, "bot_token": token, "chat_id": "-100789", "api_base": failureBase,
		"failure_threshold": 2, "notify_recovery": true,
	}, http.StatusBadGateway)
	if strings.Contains(failureResponse.Body.String(), token) {
		t.Fatalf("test error leaked token: %s", failureResponse.Body.String())
	}
	for _, audit := range a.store.state.Audit {
		if strings.Contains(audit.Result, token) {
			t.Fatalf("failed test audit leaked token: %+v", audit)
		}
	}
}

func TestTelegramAPIBaseChangeRequiresNewToken(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	const oldToken = "12345:old-secret"
	configureTelegramForTest(t, a, defaultTelegramAPIBase, oldToken, 2)

	for _, apiBase := range []string{"https://proxy.example/telegram", "http://api.telegram.org"} {
		for _, endpoint := range []struct {
			method string
			path   string
		}{
			{http.MethodPut, "/api/notify/telegram"},
			{http.MethodPost, "/api/notify/telegram/test"},
		} {
			res := request(t, h, endpoint.method, endpoint.path, map[string]any{
				"enabled": true, "chat_id": "-100123", "api_base": apiBase,
				"failure_threshold": 2, "notify_recovery": true,
			}, http.StatusBadRequest)
			if !strings.Contains(res.Body.String(), "重新填写 Bot Token") || strings.Contains(res.Body.String(), oldToken) {
				t.Fatalf("%s %s error = %s", endpoint.method, apiBase, res.Body.String())
			}
		}
	}

	const newToken = "67890:new-secret"
	newBase := "https://proxy.example/telegram/"
	request(t, h, http.MethodPut, "/api/notify/telegram", map[string]any{
		"enabled": true, "chat_id": "-100123", "api_base": newBase, "bot_token": newToken,
		"failure_threshold": 2, "notify_recovery": true,
	}, http.StatusOK)
	a.store.mu.RLock()
	config := a.store.state.Telegram
	decrypted, err := a.store.decryptTelegramToken(config.BotToken, config.APIBase)
	_, oldBaseErr := a.store.decryptTelegramToken(config.BotToken, defaultTelegramAPIBase)
	a.store.mu.RUnlock()
	if err != nil || decrypted != newToken || oldBaseErr == nil {
		t.Fatalf("replacement token binding: decrypted=%q err=%v old-base err=%v", decrypted, err, oldBaseErr)
	}

	var sent atomic.Int32
	a.telegramHTTP = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		sent.Add(1)
		if req.URL.Host != "new-proxy.example" || !strings.Contains(req.URL.Path, "/bot"+newToken+"/sendMessage") {
			t.Errorf("test request URL = %s", req.URL)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"ok":true}`)), Header: make(http.Header), Request: req}, nil
	})}
	request(t, h, http.MethodPost, "/api/notify/telegram/test", map[string]any{
		"enabled": true, "chat_id": "-100123", "api_base": "http://new-proxy.example/tg", "bot_token": newToken,
		"failure_threshold": 2, "notify_recovery": true,
	}, http.StatusOK)
	if sent.Load() != 1 {
		t.Fatalf("test requests = %d", sent.Load())
	}
}

func TestTelegramAPIBaseAliasesDoNotRequireTokenReentry(t *testing.T) {
	aliases := [][2]string{
		{"", defaultTelegramAPIBase},
		{"", defaultTelegramAPIBase + "/"},
		{defaultTelegramAPIBase, ""},
		{defaultTelegramAPIBase + "/", ""},
	}
	for _, pair := range aliases {
		apiBase, emptyToken := pair[1], ""
		current := telegramConfig{ChatID: "-100123", APIBase: pair[0], BotToken: []byte{1}}
		got, token, err := mergeTelegramInput(current, "saved-token", telegramNotifyInput{
			APIBase: &apiBase, BotToken: &emptyToken,
		}, false)
		if err != nil || token != "saved-token" {
			t.Fatalf("%q -> %q: token=%q err=%v", pair[0], pair[1], token, err)
		}
		if normalizedTelegramAPIBase(got.APIBase) != defaultTelegramAPIBase {
			t.Fatalf("normalized API base = %q", got.APIBase)
		}
	}
}

func TestTelegramTokenAADDetectsAPIBaseTamperingInState(t *testing.T) {
	dir := t.TempDir()
	store, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.close)
	const token = "12345:bound-secret"
	apiBase := "https://trusted.example/telegram"
	if err := store.update(func(st *state) error {
		st.Telegram = telegramConfig{APIBase: apiBase, BotToken: store.encryptTelegramToken(token, apiBase)}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(store.path)
	if err != nil {
		t.Fatal(err)
	}
	var persisted state
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatal(err)
	}
	persisted.Telegram.APIBase = "https://attacker.example/telegram"
	data, err = json.Marshal(persisted)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(store.path, data, 0600); err != nil {
		t.Fatal(err)
	}
	store.close()

	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	if _, err := reopened.decryptTelegramToken(reopened.state.Telegram.BotToken, reopened.state.Telegram.APIBase); err == nil {
		t.Fatal("tampered API base still decrypted the Bot Token")
	}
}

func TestLegacyTelegramTokenMigratesToAPIBaseBoundAAD(t *testing.T) {
	dir := t.TempDir()
	store, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	const token = "12345:legacy-secret"
	apiBase := "https://legacy-proxy.example/telegram"
	if err := store.update(func(st *state) error {
		st.Telegram = telegramConfig{
			APIBase:  apiBase,
			BotToken: store.aead.Seal(nil, nil, []byte(token), []byte(legacyTelegramTokenContext)),
		}
		return nil
	}); err != nil {
		store.close()
		t.Fatal(err)
	}
	store.close()

	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	decrypted, err := reopened.decryptTelegramToken(reopened.state.Telegram.BotToken, apiBase)
	if err != nil || decrypted != token {
		t.Fatalf("migrated token = %q, err = %v", decrypted, err)
	}
	if _, err := reopened.decryptTelegramToken(reopened.state.Telegram.BotToken, "https://attacker.example"); err == nil {
		t.Fatal("migrated token is not bound to API base")
	}
}

func TestObserveProbeIfCurrentIgnoresStaleRevisionConcurrently(t *testing.T) {
	a, _ := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	var notifications atomic.Int32
	a.telegramHTTP = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		notifications.Add(1)
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"ok":true}`)), Header: make(http.Header), Request: req}, nil
	})}
	configureTelegramForTest(t, a, "https://telegram.example", "12345:stale-secret", 1)
	h := a.routes(nil)
	created := readJSON[Service](t, request(t, h, http.MethodPost, "/api/services", sample("旧服务", "http://service.invalid"), http.StatusCreated))
	a.tasks.Wait()
	old, ok := a.store.get(created.ID)
	if !ok {
		t.Fatal("created service not found")
	}
	request(t, h, http.MethodPut, "/api/services/"+created.ID, sample("新服务", "http://service.invalid"), http.StatusOK)

	const callers = 24
	var workers sync.WaitGroup
	workers.Add(callers)
	for range callers {
		go func() {
			defer workers.Done()
			a.observeProbeIfCurrent(old.Service, old.Revision, &ProbeResult{Status: "offline", CheckedAt: time.Now().UTC()})
		}()
	}
	workers.Wait()
	waitNotifyTasks(t, a)

	a.notifyMu.Lock()
	_, hasState := a.notifyStates[created.ID]
	a.notifyMu.Unlock()
	if hasState || notifications.Load() != 0 {
		t.Fatalf("stale revision mutated state or sent notifications: state=%v requests=%d", hasState, notifications.Load())
	}
}

func TestNormalProbeDoesNotWriteStateForDisabledNotifications(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	base, clientHTTP, closeServer := newNotifyTestTransport(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer closeServer()
	a.secure = clientHTTP
	created := readJSON[Service](t, request(t, h, http.MethodPost, "/api/services", sample("探活", base), http.StatusCreated))
	a.tasks.Wait()
	path := filepath.Join(dir, "state.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.probeAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	afterInfo, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) || !os.SameFile(info, afterInfo) || !info.ModTime().Equal(afterInfo.ModTime()) {
		t.Fatal("normal probe rewrote state.json")
	}
	if got, ok := a.store.get(created.ID); !ok || got.Probe == nil || got.Probe.Status != "online" {
		t.Fatalf("probe result missing: %+v", got)
	}
}
