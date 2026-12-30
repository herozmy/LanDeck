package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func transferApp(t *testing.T, ids ...string) *app {
	t.Helper()
	a, _ := testApp(t)
	if err := a.store.update(func(st *state) error {
		for i, id := range append([]string{"main"}, ids...) {
			in := pveSample("token")
			in.Group, in.SortOrder = "本地", i
			rec, err := a.prepare(in, id, record{})
			if err != nil {
				return err
			}
			st.Services[id] = rec
		}
		st.rememberGroup("本地")
		st.Locks[pveLockKey(st.Services["main"], "qemu", "100")] = true
		st.appendAudit(Audit{ID: "previous", Action: "lock", Result: "private-audit-result"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	rec := a.store.state.Services["main"]
	a.store.saveProbeResults([]record{rec}, []*ProbeResult{{Status: "offline", LatencyMS: 123}})
	a.pve[rec.ID] = cachedPVE{record: rec}
	a.fnos["nas"] = cachedFNOS{}
	a.testedFNOS = &fnosClient{}
	a.rosCounters["router"] = map[string]rosCounterSample{"ether1": {}}
	a.notifyStates[rec.ID] = telegramNotificationState{alerting: true}
	return a
}

func checkBotReload(t *testing.T, a *app, before chan struct{}, want bool) {
	t.Helper()
	select {
	case <-before:
		if !want || a.botReload == before {
			t.Fatal("unexpected bot reload or channel not replaced")
		}
	default:
		if want || a.botReload != before {
			t.Fatal("bot reload channel was not closed as expected")
		}
	}
}

func TestConfigExportRedacted(t *testing.T) {
	a := transferApp(t)
	const token = "12345:private-bot-token"
	configureTelegramForTest(t, a, "https://bot.invalid", token, 3)
	main := a.store.state.Services["main"]
	ticket, err := a.prepare(pveSample("ticket"), "ticket", record{})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.store.update(func(st *state) error {
		st.Services[ticket.ID] = ticket
		st.Locks["main/qemu/101"] = true
		st.Locks[pveLockKey(main, "lxc", "102")] = false
		st.Locks["v2/invalid"] = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res := request(t, a.routes(nil), "GET", "/api/config/export", nil, 200)
	out := readJSON[configBackup](t, res)
	if out.SchemaVersion != 1 || out.ExportedAt.IsZero() || len(out.Services) != 2 || out.Telegram == nil || out.Telegram.ChatID != "-100123" {
		t.Fatal("missing exported configuration")
	}
	if got, want := res.Header().Get("Content-Disposition"), `attachment; filename="landeck-config-`+out.ExportedAt.Format("20060102")+`.json"`; got != want {
		t.Fatalf("Content-Disposition = %q, want %q", got, want)
	}
	if res.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(res.Header().Get("Content-Type"), "application/json") {
		t.Fatal("expected non-cacheable JSON")
	}
	if !slices.Equal(out.Locks, []string{pveLockKey(main, "qemu", "100")}) {
		t.Fatalf("exported locks = %v", out.Locks)
	}
	key, err := os.ReadFile(filepath.Join(filepath.Dir(a.store.path), "master.key"))
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"credential", "has_credential", "token_id", "token_secret", "password", "username", "otp", "probe", "probe_history", "audit", "bot_token", "has_token", "master.key"} {
		if strings.Contains(res.Body.String(), `"`+field+`"`) {
			t.Errorf("unexpected field %s", field)
		}
	}
	for _, secret := range []string{token, pveSample("token").TokenID, pveSample("token").TokenSecret, pveSample("ticket").Username, "test-password", "private-audit-result",
		base64.StdEncoding.EncodeToString(main.Credential), base64.StdEncoding.EncodeToString(ticket.Credential),
		base64.StdEncoding.EncodeToString(a.store.state.Telegram.BotToken), base64.StdEncoding.EncodeToString(key)} {
		if strings.Contains(res.Body.String(), secret) {
			t.Fatal("private material in configuration export")
		}
	}
}

func TestConfigImportMerge(t *testing.T) {
	for _, tc := range []struct {
		name       string
		customized bool
	}{{"empty layout and Telegram", false}, {"preserve local settings", true}} {
		t.Run(tc.name, func(t *testing.T) {
			a := transferApp(t)
			if tc.customized {
				configureTelegramForTest(t, a, "https://local.invalid", "12345:local-token", 3)
				if err := a.store.update(func(st *state) error {
					st.setOverviewPins([]string{"main"})
					st.OverviewWidgets.Customized = true
					return nil
				}); err != nil {
					t.Fatal(err)
				}
			}
			before, reload := a.store.state, a.botReload
			old := before.Services["main"]
			c := a.store.configBackup()
			c.Services[0].Name, c.Services[0].URL = "不要覆盖", "https://other.invalid"
			added := configService{ID: "new", Name: "新设备", URL: "https://nas.invalid", Adapter: "fnos", AuthMode: "password", ProbeType: "http", Group: "机房"}
			c.Services = append(c.Services, added)
			c.Groups = []string{"机房", "空分组"}
			lock := fnosLockKey(record{Service: Service{Adapter: added.Adapter, URL: added.URL}}, strings.Repeat("a", 64))
			c.Locks = []string{lock}
			c.PinnedIDs = []string{added.ID}
			c.OverviewWidgets = overviewWidgets{Customized: true, Widgets: []OverviewWidget{{ID: "new-card", Kind: "service_card", Title: added.Name, ServiceID: added.ID, Span: "1"}}}
			c.Telegram.Enabled, c.Telegram.CommandsEnabled, c.Telegram.AllowControl = true, true, true
			c.Telegram.APIBase, c.Telegram.ChatID, c.Telegram.FailureThreshold, c.Telegram.NotifyRecovery = "https://remote.invalid", "-123", 10, false
			res := request(t, a.routes(nil), "POST", "/api/config/import", configImportRequest{Mode: "merge", Config: c}, 200)
			want := map[string]int{"added_services": 1, "skipped_services": 1, "replaced_services": 0, "need_credentials_count": 1, "groups_count": 3, "locks_count": 2}
			if got := readJSON[map[string]int](t, res); !reflect.DeepEqual(got, want) {
				t.Fatalf("summary = %v, want %v", got, want)
			}
			st := a.store.state
			if !reflect.DeepEqual(st.Services[old.ID], old) || st.Services[added.ID].Name != added.Name || st.Services[added.ID].HasCredential || len(st.Services) != 2 {
				t.Fatal("existing record changed or new service not imported as credential-free")
			}
			if !slices.Equal(st.Groups, []string{"本地", "机房", "空分组"}) || !st.Locks[lock] || !st.Locks[pveLockKey(old, "qemu", "100")] {
				t.Fatal("merge lost a group or lock")
			}
			if tc.customized {
				if !reflect.DeepEqual(st.OverviewWidgets, before.OverviewWidgets) || !slices.Equal(st.PinnedIDs, before.PinnedIDs) || !reflect.DeepEqual(st.Telegram, before.Telegram) {
					t.Fatal("merge overwrote local layout, pins or Telegram configuration")
				}
			} else {
				if !reflect.DeepEqual(st.OverviewWidgets, c.OverviewWidgets) || !slices.Equal(st.PinnedIDs, c.PinnedIDs) {
					t.Fatal("merge did not apply imported layout to an uncustomized home page")
				}
				want := defaultTelegramConfig()
				want.APIBase, want.ChatID, want.FailureThreshold, want.NotifyRecovery = c.Telegram.APIBase, "-123", 10, false
				if !reflect.DeepEqual(st.Telegram, want) || len(a.notifyStates) != 0 {
					t.Fatal("merge must import only non-sensitive settings and reset alerts")
				}
			}
			checkBotReload(t, a, reload, !tc.customized)
		})
	}
}

func TestConfigImportReplace(t *testing.T) {
	a := transferApp(t, "url", "tls", "scheme", "mode", "adapter", "removed")
	h := a.routes(nil)
	const token = "12345:local-token"
	configureTelegramForTest(t, a, "https://bot.invalid/", token, 2)
	before, reload := a.store.state, a.botReload
	c := readJSON[configBackup](t, request(t, h, "GET", "/api/config/export", nil, 200))
	for i := range c.Services {
		s := &c.Services[i]
		s.Group = "迁入"
		switch s.ID {
		case "main":
			s.Name = "新名称"
		case "url":
			s.URL = "https://different.invalid:8006"
		case "tls":
			s.Insecure = true
		case "scheme":
			s.URL = "http://pve.invalid:8006" // normalized to the old URL, but still an edit
		case "mode":
			s.AuthMode = "ticket"
		case "adapter":
			s.Adapter, s.AuthMode = "ros", "password"
		case "removed":
			s.ID = "new"
		}
	}
	c.Groups = []string{"迁入"}
	c.PinnedIDs = []string{"main"}
	c.OverviewWidgets.Widgets = []OverviewWidget{{ID: "card", Kind: "service_card", Title: "新名称", ServiceID: "main", Span: "1"}}
	c.Locks = []string{rosLockKey(record{Service: Service{Adapter: "ros", URL: "https://pve.invalid:8006"}}, "interface", "*A")}
	c.Telegram.APIBase, c.Telegram.CommandsEnabled, c.Telegram.AllowControl = "https://bot.invalid", true, true
	in := configImportRequest{Mode: "replace", Config: c}
	request(t, h, "POST", "/api/config/import", in, 400)
	if !reflect.DeepEqual(a.store.state, before) || len(a.pve) != 1 {
		t.Fatal("unconfirmed replacement modified local data")
	}
	checkBotReload(t, a, reload, false)
	in.Confirmed = true
	res := request(t, h, "POST", "/api/config/import", in, 200)
	if got := readJSON[configImportSummary](t, res); got != (configImportSummary{Added: 1, Replaced: 6, NeedCredentials: 6, Groups: 1, Locks: 1}) {
		t.Fatalf("unexpected replace summary: %+v", got)
	}
	st := a.store.state
	main := st.Services["main"]
	cred, err := a.store.decrypt(main)
	if main.Name != "新名称" || !main.HasCredential || !bytes.Equal(main.Credential, before.Services["main"].Credential) || err != nil || cred.Secret != pveSample("token").TokenSecret {
		t.Fatal("matching service did not retain its usable ciphertext")
	}
	for _, id := range []string{"url", "tls", "scheme", "mode", "adapter", "new"} {
		if rec, ok := st.Services[id]; !ok || rec.HasCredential || len(rec.Credential) != 0 {
			t.Errorf("%s should exist without credentials", id)
		}
	}
	if _, ok := st.Services["removed"]; ok || !slices.Equal(st.Groups, c.Groups) || len(st.Locks) != 1 || !st.Locks[c.Locks[0]] {
		t.Fatal("replacement left obsolete services, groups or locks")
	}
	if !reflect.DeepEqual(st.OverviewWidgets, c.OverviewWidgets) || !slices.Equal(st.PinnedIDs, c.PinnedIDs) {
		t.Fatal("replacement did not apply imported layout and pins")
	}
	if tg, plain, err := a.currentTelegramConfig(); err != nil || plain != token || !bytes.Equal(tg.BotToken, before.Telegram.BotToken) || tg.settings() != *c.Telegram {
		t.Fatal("normalized Telegram API base should preserve usable token and apply switches")
	}
	checkBotReload(t, a, reload, true)
	if len(a.pve)+len(a.fnos)+len(a.rosCounters)+len(a.store.probes)+len(a.store.probeHistory)+len(a.notifyStates) != 0 || a.testedFNOS != nil {
		t.Fatal("stale clients, counters, probes or alerts after replacement")
	}
	if len(st.Audit) != 2 || st.Audit[0] != before.Audit[0] || st.Audit[1].Action != "config_import" || st.Audit[1].Target != "replace" {
		t.Fatal("expected previous audit followed by replacement audit")
	}
	data, err := os.ReadFile(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	if want, err := json.Marshal(st); err != nil || !bytes.Equal(data, want) {
		t.Fatal("replacement did not persist the committed state")
	}
}

func TestConfigImportReplaceTelegramWithoutReusableToken(t *testing.T) {
	for _, tc := range []struct{ name, token, base string }{
		{"changed destination", "12345:old-token", "https://other.invalid"},
		{"missing token with same destination", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := transferApp(t)
			if tc.token != "" {
				configureTelegramForTest(t, a, "https://bot.invalid", tc.token, 2)
			}
			c, reload := a.store.configBackup(), a.botReload
			c.Telegram.APIBase, c.Telegram.ChatID, c.Telegram.FailureThreshold = tc.base, "-456", 1
			c.Telegram.Enabled, c.Telegram.CommandsEnabled, c.Telegram.AllowControl = true, true, true
			request(t, a.routes(nil), "POST", "/api/config/import", configImportRequest{Mode: "replace", Confirmed: true, Config: c}, 200)
			want := defaultTelegramConfig()
			want.APIBase, want.ChatID, want.FailureThreshold = tc.base, "-456", 1
			if !reflect.DeepEqual(a.store.state.Telegram, want) {
				t.Fatal("without a reusable token all Telegram switches must be off")
			}
			checkBotReload(t, a, reload, true)
		})
	}
}

func TestConfigImportRejectsInvalidDataAtomically(t *testing.T) {
	a := transferApp(t)
	configureTelegramForTest(t, a, "https://bot.invalid", "12345:existing-token", 2)
	h, reload := a.routes(nil), a.botReload
	before, err := os.ReadFile(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	checkUnchanged := func(t *testing.T) {
		t.Helper()
		disk, err := os.ReadFile(a.store.path)
		if err != nil || !bytes.Equal(disk, before) {
			t.Fatal("rejected import changed persisted state")
		}
		if memory, err := json.Marshal(a.store.state); err != nil || !bytes.Equal(memory, before) {
			t.Fatal("rejected import changed in-memory state")
		}
		if len(a.pve) != 1 || len(a.fnos) != 1 || a.testedFNOS == nil || len(a.rosCounters["router"]) != 1 ||
			a.store.probes["main"] == nil || len(a.store.probeHistory["main"]) != 1 || !a.notifyStates["main"].alerting {
			t.Fatal("rejected import changed caches, probes or alerts")
		}
		checkBotReload(t, a, reload, false)
	}
	valid := func() configImportRequest {
		c := a.store.configBackup()
		c.Services[0].Name = "不应写入"
		c.Groups = []string{"不应新增"}
		c.Telegram.FailureThreshold = 4
		return configImportRequest{Mode: "replace", Confirmed: true, Config: c}
	}
	card := OverviewWidget{ID: "card", Kind: "service_card", Title: "服务", Span: "1", ServiceID: "missing"}
	for _, tc := range []struct {
		name string
		edit func(*configBackup)
	}{
		{"schema", func(c *configBackup) { c.SchemaVersion = 2 }},
		{"duplicate ID", func(c *configBackup) { c.Services = append(c.Services, c.Services[0]) }},
		{"invalid URL", func(c *configBackup) { c.Services[0].URL = "file:///not-a-service" }},
		{"invalid authentication mode", func(c *configBackup) { c.Services[0].AuthMode = "unknown" }},
		{"legacy lock", func(c *configBackup) { c.Locks = []string{"main/qemu/100"} }},
		{"invalid v2 target", func(c *configBackup) { c.Locks = []string{"v2/pve/invalid/qemu/100"} }},
		{"invalid v2 object", func(c *configBackup) { c.Locks[0] += "/extra" }},
		{"unknown desktop binding", func(c *configBackup) { c.OverviewWidgets.Widgets = []OverviewWidget{card} }},
		{"unknown mobile binding", func(c *configBackup) { c.OverviewWidgets.MobileWidgets = []OverviewWidget{card} }},
		{"wrong widget adapter", func(c *configBackup) {
			c.OverviewWidgets.Widgets = []OverviewWidget{{ID: "host", Kind: "fnos_host", Title: "设备", Span: "1", ServiceID: "main"}}
		}},
		{"invalid columns", func(c *configBackup) { c.OverviewWidgets.DesktopColumns = "9" }},
		{"invalid Telegram API", func(c *configBackup) { c.Telegram.APIBase = "ftp://bot.invalid" }},
		{"threshold below minimum", func(c *configBackup) { c.Telegram.FailureThreshold = 0 }},
		{"threshold above maximum", func(c *configBackup) { c.Telegram.FailureThreshold = 11 }},
		{"invalid Telegram chat", func(c *configBackup) { c.Telegram.ChatID = "invalid" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := valid()
			tc.edit(&in.Config)
			request(t, h, "POST", "/api/config/import", in, 400)
			checkUnchanged(t)
		})
	}
	body, err := json.Marshal(valid())
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []struct{ at, extra string }{
		{`"mode":`, `"unknown":true,`},
		{`"schema_version":`, `"audit":[],`},
		{`"adapter_type":`, `"credential":"fake",`},
		{`"api_base":`, `"bot_token":"fake",`},
	} {
		t.Run("unknown field "+field.at, func(t *testing.T) {
			bad := strings.Replace(string(body), field.at, field.extra+field.at, 1)
			request(t, h, "POST", "/api/config/import", json.RawMessage(bad), 400)
			checkUnchanged(t)
		})
	}
	// Pad a valid request, not a service field with its own smaller limit.
	for _, size := range []int{512*1024 + 1, 512 * 1024} {
		req := httptest.NewRequest("POST", "/api/config/import", strings.NewReader(string(body)+strings.Repeat(" ", size-len(body))))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if size > 512*1024 {
			if res.Code != 400 {
				t.Fatalf("oversized import: status %d", res.Code)
			}
			checkUnchanged(t)
		} else if res.Code != 200 {
			t.Fatalf("exactly 512 KiB should be accepted: status %d", res.Code)
		}
	}
}
