package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"
)

func TestSystemAPI(t *testing.T) {
	a, dir := testApp(t)
	start := time.Now()
	res := request(t, a.routes(nil), http.MethodGet, "/api/system", nil, http.StatusOK)
	info := readJSON[systemInfo](t, res)
	if info.Hostname == "" || info.OS != runtime.GOOS || info.Arch != runtime.GOARCH || info.CPUCores < 1 {
		t.Fatalf("invalid host identity: %+v", info)
	}
	if info.Disk.Path != dir || info.Disk.Total == 0 || info.Disk.Used > info.Disk.Total || info.Memory.Used > info.Memory.Total {
		t.Fatalf("invalid storage or memory: %+v", info)
	}
	if info.CPUUsage != nil && (*info.CPUUsage < 0 || *info.CPUUsage > 1) {
		t.Fatalf("CPU ratio outside [0,1]: %v", *info.CPUUsage)
	}
	if runtime.GOOS == "linux" && (info.UptimeSeconds == nil || info.CPUUsage == nil || info.Memory.Total == 0 || len(info.Loadavg) != 3) {
		t.Fatalf("missing Linux metrics: %+v", info)
	}
	if info.CollectedAt.Before(start) || info.CollectedAt.After(time.Now()) {
		t.Fatalf("unexpected collected_at: %v", info.CollectedAt)
	}
	if info.IP != "" {
		ip := net.ParseIP(info.IP)
		if ip.To4() == nil || ip.IsLoopback() {
			t.Fatalf("unexpected LAN address: %q", info.IP)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "state.json")); !os.IsNotExist(err) {
		t.Fatalf("system collection wrote state: %v", err)
	}
}

func TestStateWithLegacyPins(t *testing.T) {
	a, dir := testApp(t)
	a.store.close()
	legacy := []byte(`{"services":{"old":{"id":"old","name":"旧服务","group":"旧分组"},"other":{"id":"other","name":"另一项服务"}},"locks":{},"audit":[],"pinned_ids":["other","old","missing","old"],"overview_widgets":{"trigger":"sparse","customized":true,"widgets":[{"id":"note","kind":"custom_notes","title":"备忘","span":"full"}]}}`)
	path := filepath.Join(dir, "state.json")
	if err := os.WriteFile(path, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if s != nil {
			s.close()
		}
	}()
	h := newApp(s).routes(nil)

	old := readJSON[Service](t, request(t, h, "GET", "/api/services/old", nil, 200))
	if old.Group != "旧分组" || request(t, h, "GET", "/api/groups", nil, 200).Body.String() != "[\"旧分组\"]\n" {
		t.Fatal("旧分组未保留")
	}
	request(t, h, http.MethodPost, "/api/services", sample("新服务", "http://new.invalid"), http.StatusCreated)
	checkPins := func(want ...string) {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var saved state
		if err := json.Unmarshal(data, &saved); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(saved.PinnedIDs, want) {
			t.Fatalf("saved pins = %v, want %v", saved.PinnedIDs, want)
		}
	}
	checkPins("other", "old")
	if got := readJSON[overviewPins](t, request(t, h, "GET", "/api/overview/pins", nil, 200)); !slices.Equal(got.PinnedIDs, []string{"other", "old"}) {
		t.Fatalf("legacy pins = %v", got.PinnedIDs)
	}
	before := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200))
	if len(before.Widgets) != 3 || before.Widgets[0].ServiceID != "other" || before.Widgets[1].ServiceID != "old" ||
		before.Widgets[1].Title != "旧服务" || before.Widgets[1].Kind != "service_card" || before.Widgets[2].ID != "note" {
		t.Fatalf("legacy migration: %+v", before.Widgets)
	}

	request(t, h, http.MethodDelete, "/api/services/old", nil, http.StatusNoContent)
	checkPins("other")
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "sparse", Widgets: []OverviewWidget{before.Widgets[2]}}, 200)
	s.close()
	s, err = openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	h = newApp(s).routes(nil)
	after := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200))
	if len(after.Widgets) != 1 || after.Widgets[0].ID != "note" {
		t.Fatalf("removed cards returned after restart: %+v", after.Widgets)
	}
}

func TestOverviewPins(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	const path = "/api/overview/pins"
	check := func(method string, body any, want ...string) {
		t.Helper()
		got := readJSON[overviewPins](t, request(t, h, method, path, body, 200)).PinnedIDs
		if got == nil || !slices.Equal(got, want) {
			t.Fatalf("%s pins = %#v, want %v", method, got, want)
		}
	}
	check("GET", nil)
	aID := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("A", "http://a.invalid"), 201)).ID
	bID := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("B", "http://b.invalid"), 201)).ID
	check("GET", nil)
	check("PUT", overviewPins{PinnedIDs: []string{bID, aID, bID}}, bID, aID)
	for _, invalid := range []json.RawMessage{
		json.RawMessage(`{}`),
		json.RawMessage(`null`),
		json.RawMessage(`{"pinned_ids":null}`),
		json.RawMessage(`{"pinned_ids":"invalid"}`),
		json.RawMessage(`{"pinned_ids":[null]}`),
		json.RawMessage(`{"pinned_ids":[],"extra":true}`),
		json.RawMessage(`{"pinned_ids":["unknown"]}`),
	} {
		request(t, h, "PUT", path, invalid, http.StatusBadRequest)
	}
	check("GET", nil, bID, aID)

	a.store.close()
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	h = newApp(s).routes(nil)
	check("GET", nil, bID, aID)
	request(t, h, "PUT", "/api/services/order", map[string][]string{"ids": {bID, aID}}, 200)
	request(t, h, "PUT", "/api/services/order", map[string][]string{"ids": {aID, bID}}, 200)
	check("GET", nil, bID, aID)
	request(t, h, "DELETE", "/api/services/"+bID, nil, http.StatusNoContent)
	check("GET", nil, aID)
	check("PUT", overviewPins{PinnedIDs: []string{}})
	check("GET", nil)
}

func TestSavedGroups(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	assertGroups := func(method string, body any, want ...string) {
		t.Helper()
		res := request(t, h, method, "/api/groups", body, 200)
		if got := readJSON[[]string](t, res); got == nil || !slices.Equal(got, want) {
			t.Fatalf("groups = %#v, want %v", got, want)
		}
	}
	assertGroups("GET", nil)
	request(t, h, "POST", "/api/groups", map[string]string{"name": "  "}, 400)
	request(t, h, "POST", "/api/groups", map[string]string{"name": "不\n合法"}, 400)
	assertGroups("POST", map[string]string{"name": " 工作 / 学习 "}, "工作 / 学习")
	assertGroups("POST", map[string]string{"name": "工作 / 学习"}, "工作 / 学习")

	first := sample("NAS", "http://nas.invalid")
	first.Group = " 自建服务 "
	nas := readJSON[Service](t, request(t, h, "POST", "/api/services", first, 201))
	second := sample("Wiki", "http://wiki.invalid")
	second.Group = "自建服务"
	wiki := readJSON[Service](t, request(t, h, "POST", "/api/services", second, 201))
	assertGroups("GET", nil, "工作 / 学习", "自建服务")

	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	h = newApp(reopened).routes(nil)
	assertGroups("GET", nil, "工作 / 学习", "自建服务")
	assertGroups("DELETE", map[string]string{"name": "自建服务"}, "工作 / 学习")
	reopened.close()
	reopened, err = openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	h = newApp(reopened).routes(nil)
	assertGroups("GET", nil, "工作 / 学习")
	for _, id := range []string{nas.ID, wiki.ID} {
		if got := readJSON[Service](t, request(t, h, "GET", "/api/services/"+id, nil, 200)); got.Group != "" {
			t.Fatalf("service %s still assigned to %q", id, got.Group)
		}
	}
	assertGroups("DELETE", map[string]string{"name": "工作 / 学习"})
}

func TestServiceOrderPersists(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	alpha := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("Alpha", "http://alpha.invalid"), 201))
	bravo := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("Bravo", "http://bravo.invalid"), 201))
	order := func(ids []string, status int) *httptest.ResponseRecorder {
		t.Helper()
		return request(t, h, "PUT", "/api/services/order", map[string][]string{"ids": ids}, status)
	}
	check := func(items []Service, ids ...string) {
		t.Helper()
		if len(items) != len(ids) {
			t.Fatalf("services = %v, want IDs %v", items, ids)
		}
		for index, item := range items {
			if item.ID != ids[index] || item.SortOrder != index {
				t.Fatalf("service %d = %+v, want %s", index, item, ids[index])
			}
		}
	}
	check(readJSON[[]Service](t, order([]string{bravo.ID, alpha.ID}, 200)), bravo.ID, alpha.ID)
	order([]string{alpha.ID, alpha.ID}, 400)
	order([]string{alpha.ID, "missing"}, 409)
	order([]string{alpha.ID}, 409)
	a.store.close()
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	h = newApp(s).routes(nil)
	check(readJSON[[]Service](t, request(t, h, "GET", "/api/services", nil, 200)), bravo.ID, alpha.ID)
	body := map[string]string{"name": "Renamed", "url": "http://alpha.invalid", "probe_type": "http", "adapter_type": "none"}
	request(t, h, "PUT", "/api/services/"+alpha.ID, body, 200)
	charlie := readJSON[Service](t, request(t, h, "POST", "/api/services", body, 201))
	check(readJSON[[]Service](t, request(t, h, "GET", "/api/services", nil, 200)), bravo.ID, alpha.ID, charlie.ID)
}
