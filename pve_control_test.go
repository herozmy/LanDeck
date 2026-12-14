package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
)

const controlUPID = "UPID:pve:00000001:00000002:00000003:vzdump:100:root@pam!landeck:"
const backupVolID = "local:backup/vm/100/2026-12-10T00:00:00Z"

type pveExchange struct {
	method, path, data string
	form               url.Values
}

func TestPVEEnhancedControl(t *testing.T) {
	const node = "/nodes/pve"
	const snapshots = node + "/qemu/100/snapshot"
	const volume = node + "/storage/local/content/"
	task := node + "/tasks/" + url.PathEscape(controlUPID)
	upidJSON := fmt.Sprintf("%q", controlUPID)
	const storages = `[{"storage":"local","type":"dir","used":10,"total":100,"avail":90,"content":"iso,backup","active":1,"enabled":true},
		{"storage":"pbs","type":"pbs","content":"backup","active":true,"enabled":1},
		{"storage":"offline","content":"backup","active":0,"enabled":1},
		{"storage":"disabled","content":"backup","active":1,"enabled":0},
		{"storage":"images","content":"images,backup-copy","active":1,"enabled":1}]`
	const localBackups = `[{"volid":"local:backup/vm/100/2026-12-10T00:00:00Z","vmid":100,"size":42,"ctime":12,"format":"pbs","notes":"daily","protected":1},
		{"volid":"local:backup/vzdump-lxc-101.tar.zst","vmid":101,"ctime":1},
		{"volid":"local:iso/other","vmid":100}]`
	exchanges := []pveExchange{
		{"GET", snapshots, `[{"name":"before","vmstate":1},{"name":"current","parent":"before"}]`, nil},
		{"GET", node + "/lxc/101/snapshot", `[{"name":"current"}]`, nil},
		{"POST", snapshots, upidJSON, url.Values{"snapname": {"new_snap"}, "description": {"中文 +&="}, "vmstate": {"1"}}},
		{"POST", node + "/lxc/101/snapshot", upidJSON, url.Values{"snapname": {"A" + strings.Repeat("x", 39)}}},
		{"POST", snapshots + "/before/rollback", upidJSON, nil},
		{"DELETE", snapshots + "/before", "null", nil},
		{"DELETE", snapshots + "/after", upidJSON, nil},
		{"GET", node + "/storage", storages, nil},
		{"GET", node + "/storage", storages, nil},
		{"GET", node + "/storage/local/content?content=backup", localBackups, nil},
		{"GET", node + "/storage/pbs/content?content=backup", `[{"volid":"pbs:backup/ct/100/now","vmid":100,"ctime":13}]`, nil},
		{"GET", node + "/storage", storages, nil},
		{"GET", node + "/storage/local/content?content=backup", localBackups, nil},
		{"POST", node + "/vzdump", upidJSON, url.Values{"storage": {"local"}, "vmid": {"100"}, "mode": {"snapshot"}, "compress": {"zstd"}, "notes-template": {"daily +&="}, "protected": {"1"}, "remove": {"0"}}},
		{"POST", node + "/vzdump", upidJSON, url.Values{"storage": {"pbs"}, "vmid": {"101"}, "mode": {"stop"}, "compress": {"0"}, "remove": {"0"}}},
		{"PUT", volume + url.PathEscape(backupVolID), "null", url.Values{"protected": {"1"}}},
		{"PUT", volume + url.PathEscape(backupVolID), "null", url.Values{"protected": {"0"}}},
		{"DELETE", volume + url.PathEscape(backupVolID), upidJSON, nil},
		{"DELETE", volume + url.PathEscape(backupVolID), "null", nil},
		{"GET", task + "/status", `{"status":"running","type":"vzdump","id":"100","starttime":12}`, nil},
		{"GET", task + "/log?start=0&limit=80", `[{"n":1,"t":"Starting backup"}]`, nil},
		{"GET", task + "/status", `{"status":"stopped","exitstatus":"OK","type":"vzdump","id":"100","starttime":12,"endtime":17}`, nil},
		{"GET", task + "/log?start=1&limit=80", `[{"n":2,"t":"Done"}]`, nil},
	}
	a, _ := testApp(t)
	seen := 0
	var upstream sync.Mutex
	fake := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstream.Lock()
		defer upstream.Unlock()
		if seen >= len(exchanges) {
			t.Errorf("unexpected call: %s %s", r.Method, r.URL)
			w.WriteHeader(404)
			return
		}
		want := exchanges[seen]
		seen++
		assertPVEExchange(t, r, want)
		if r.Header.Get("Authorization") != "PVEAPIToken=root@pam!landeck=test-token-secret" {
			t.Error("missing token auth")
		}
		fmt.Fprintf(w, `{"data":%s}`, want.data)
	})
	h := a.routes(nil)
	in := pveSample("token")
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err == nil {
		server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: fake}}
		server.Start()
		t.Cleanup(server.Close)
		in.URL, a.secure = server.URL, server.Client()
	} else {
		t.Logf("loopback bind unavailable, using httptest recorder transport: %v", err)
		a.secure = mockHTTP(fake)
	}
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + s.ID + "/pve" + node
	guest := base + "/qemu/100"
	snaps := guest + "/snapshots"
	backups := base + "/backups"
	obj := func(values ...any) map[string]any {
		result := map[string]any{}
		for i := 0; i < len(values); i += 2 {
			result[values[i].(string)] = values[i+1]
		}
		return result
	}
	checkUPID := func(res *httptest.ResponseRecorder, expected string) {
		t.Helper()
		got := readJSON[map[string]*string](t, res)
		if upid, exists := got["upid"]; !exists || (expected == "" && upid != nil) || (expected != "" && (upid == nil || *upid != expected)) {
			t.Errorf("unexpected UPID response: %s", res.Body)
		}
	}

	list := readJSON[[]map[string]any](t, request(t, h, "GET", snaps, nil, 200))
	if len(list) != 2 || list[1]["name"] != "current" || list[0]["vmstate"] != float64(1) {
		t.Fatalf("snapshots: %+v", list)
	}
	request(t, h, "GET", base+"/lxc/101/snapshots", nil, 200)
	request(t, h, "PUT", guest+"/lock", obj("locked", true), 200)
	checkUPID(request(t, h, "POST", snaps, obj("snapname", "new_snap", "description", "中文 +&=", "vmstate", true), 202), controlUPID)
	checkUPID(request(t, h, "POST", base+"/lxc/101/snapshots", obj("snapname", "A"+strings.Repeat("x", 39)), 202), controlUPID)
	request(t, h, "POST", snaps+"/before/rollback", obj("confirmed", true), 409)
	request(t, h, "POST", snaps+"/before/rollback", obj("confirmed", false), 409)
	request(t, h, "DELETE", snaps+"/before", obj("confirmed", true), 409)
	request(t, h, "PUT", guest+"/lock", obj("locked", false), 400)
	request(t, h, "PUT", guest+"/lock", obj("locked", false, "confirmed", true), 200)
	checkUPID(request(t, h, "POST", snaps+"/before/rollback", obj("confirmed", true), 202), controlUPID)
	checkUPID(request(t, h, "DELETE", snaps+"/before?confirmed=true", nil, 200), "")
	checkUPID(request(t, h, "DELETE", snaps+"/after", obj("confirmed", true), 202), controlUPID)
	gotStorages := readJSON[[]pveStorage](t, request(t, h, "GET", base+"/storages", nil, 200))
	if len(gotStorages) != 2 || gotStorages[0] != (pveStorage{"local", "dir", 10, 100, 90, "iso,backup", true, true}) || gotStorages[1].ID != "pbs" {
		t.Fatalf("storages: %+v", gotStorages)
	}
	gotBackups := readJSON[[]pveBackup](t, request(t, h, "GET", backups, nil, 200))
	if len(gotBackups) != 3 || gotBackups[0].Storage != "pbs" ||
		gotBackups[1] != (pveBackup{"local", backupVolID, 100, 42, 12, "pbs", "daily", true}) {
		t.Fatalf("backups: %+v", gotBackups)
	}
	filtered := readJSON[[]pveBackup](t, request(t, h, "GET", backups+"?vmid=100&storage=local", nil, 200))
	if len(filtered) != 1 || filtered[0].VolID != backupVolID {
		t.Fatalf("filtered backups: %+v", filtered)
	}
	request(t, h, "PUT", guest+"/lock", obj("locked", true), 200)
	request(t, h, "POST", guest+"/backups", obj("storage", "local", "mode", "stop", "compress", "zstd"), 409)
	request(t, h, "POST", guest+"/backups", obj("storage", "local", "mode", "suspend", "compress", "zstd"), 409)
	checkUPID(request(t, h, "POST", guest+"/backups", obj("storage", "local", "mode", "snapshot", "compress", "zstd", "notes", "daily +&=", "protected", true), 202), controlUPID)
	checkUPID(request(t, h, "POST", base+"/lxc/101/backups", obj("storage", "pbs", "mode", "stop", "compress", "0"), 202), controlUPID)
	request(t, h, "PUT", backups+"/protect", obj("storage", "local", "volid", backupVolID, "protected", false), 409)
	request(t, h, "DELETE", backups, obj("storage", "local", "volid", backupVolID, "confirmed", true), 409)
	request(t, h, "PUT", guest+"/lock", obj("locked", false, "confirmed", true), 200)
	for _, flag := range []bool{true, false} {
		checkUPID(request(t, h, "PUT", backups+"/protect", obj("storage", "local", "volid", backupVolID, "protected", flag), 200), "")
	}
	checkUPID(request(t, h, "DELETE", backups, obj("storage", "local", "volid", backupVolID, "confirmed", true), 202), controlUPID)
	checkUPID(request(t, h, "DELETE", backups+"?"+url.Values{"storage": {"local"}, "volid": {backupVolID}, "confirmed": {"true"}}.Encode(), nil, 200), "")

	taskAPI := base + "/tasks/" + url.PathEscape(controlUPID)
	running := readJSON[pveTask](t, request(t, h, "GET", taskAPI, nil, 200))
	request(t, h, "GET", taskAPI+"?start=-1", nil, 400)
	finished := readJSON[pveTask](t, request(t, h, "GET", taskAPI+"?start=1", nil, 200))
	if running.UPID != controlUPID || running.Status != "running" || running.EndTime != nil || len(running.Log) != 1 ||
		finished.Status != "stopped" || finished.ExitStatus != "OK" || finished.Type != "vzdump" ||
		string(finished.ID) != `"100"` || finished.StartTime != 12 || finished.EndTime == nil || *finished.EndTime != 17 ||
		len(finished.Log) != 1 || finished.Log[0] != (pveLogLine{2, "Done"}) {
		t.Fatalf("task status: %+v / %+v", running, finished)
	}
	upstream.Lock()
	totalCalls := seen
	upstream.Unlock()
	if totalCalls != len(exchanges) {
		t.Fatalf("upstream calls: %d/%d", totalCalls, len(exchanges))
	}
	counts := map[string]int{}
	for _, entry := range readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200)) {
		counts[entry.Action]++
		if entry.Action == "snapshot_rollback" && entry.Result == "核心锁定已拦截" {
			counts["blocked"]++
		}
	}
	for action, n := range map[string]int{"snapshot_create": 2, "snapshot_rollback": 3, "snapshot_delete": 3,
		"backup_create": 4, "backup_protect": 3, "backup_delete": 3, "blocked": 2} {
		if counts[action] != n {
			t.Errorf("audit %s: got %d want %d", action, counts[action], n)
		}
	}
}

func assertPVEExchange(t *testing.T, r *http.Request, want pveExchange) {
	t.Helper()
	if r.Method != want.method || r.URL.RequestURI() != "/api2/json"+want.path {
		t.Errorf("upstream request: got %s %s, want %s %s", r.Method, r.URL.RequestURI(), want.method, want.path)
	}
	if want.form != nil {
		if err := r.ParseForm(); err != nil {
			t.Errorf("parse form: %v", err)
		}
		if r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" || !reflect.DeepEqual(r.PostForm, want.form) {
			t.Errorf("upstream form: got %v want %v", r.PostForm, want.form)
		}
	}
}

func TestPVEControlTicketMutationRelogin(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	in := pveSample("ticket")
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	logins, writes := 0, 0
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api2/json/access/ticket" {
			assertPVEExchange(t, r, pveExchange{method: "POST", path: "/access/ticket",
				form: url.Values{"username": {in.Username}, "password": {in.Password}}})
			logins++
			fmt.Fprintf(w, `{"data":{"ticket":"PVE:ticket-%d","CSRFPreventionToken":"csrf-%d"}}`, logins, logins)
			return
		}
		writes++
		cookie, err := r.Cookie("PVEAuthCookie")
		if err != nil || cookie.Value != fmt.Sprintf("PVE:ticket-%d", logins) ||
			r.Header.Get("CSRFPreventionToken") != fmt.Sprintf("csrf-%d", logins) {
			t.Error("ticket or CSRF token missing or stale")
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("unexpected token authorization")
		}
		if writes <= 2 {
			assertPVEExchange(t, r, pveExchange{method: "POST", path: "/nodes/pve/qemu/100/snapshot",
				form: url.Values{"snapname": {"retry"}, "description": {"first +&="}, "vmstate": {"0"}}})
		} else {
			assertPVEExchange(t, r, pveExchange{method: "PUT", path: "/nodes/pve/storage/local/content/" + url.PathEscape(backupVolID),
				form: url.Values{"protected": {"0"}}})
		}
		if writes%2 == 1 {
			w.WriteHeader(401)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": nil})
	})
	base := "/api/services/" + s.ID + "/pve/nodes/pve"
	request(t, h, "POST", base+"/qemu/100/snapshots", map[string]any{"snapname": "retry", "description": "first +&=", "vmstate": false}, 200)
	request(t, h, "PUT", base+"/backups/protect", map[string]any{"storage": "local", "volid": backupVolID, "protected": false}, 200)
	if logins != 3 || writes != 4 {
		t.Fatalf("logins=%d, writes=%d", logins, writes)
	}
}

func TestPVEControlValidation(t *testing.T) {
	a, _ := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("invalid request reached PVE: %s", r.URL)
		w.WriteHeader(500)
	})
	h := a.routes(nil)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", pveSample("token"), 201))
	base := "/api/services/" + s.ID + "/pve/nodes/"
	snaps := "pve/qemu/100/snapshots"
	for _, name := range []string{"", "current", "1test", "_test", "a/b", "a b", "a.", "a" + strings.Repeat("b", 40), "a\n"} {
		request(t, h, "POST", base+snaps, map[string]string{"snapname": name}, 400)
	}
	for _, storage := range []string{"", ".local", "local/name", "local store", strings.Repeat("s", 65)} {
		request(t, h, "GET", base+"pve/backups?storage="+url.QueryEscape(storage), nil, 400)
		request(t, h, "POST", base+"pve/qemu/100/backups", map[string]any{"storage": storage, "mode": "snapshot", "compress": "zstd"}, 400)
	}
	for _, value := range []string{"", "99", "100x", "1000000000"} {
		request(t, h, "GET", base+"pve/backups?vmid="+value, nil, 400)
	}
	for _, upid := range []string{"", "UPID:", "upid:x", "UPID:x/y", "UPID:x?y", "UPID:x y", "UPID:x\u00a0y", "UPID:x\x7fy"} {
		if upid == "" {
			continue // No route matches a missing path segment.
		}
		request(t, h, "GET", base+"pve/tasks/"+url.PathEscape(upid), nil, 400)
	}
	for _, volume := range []string{"other:backup/a", "local:iso/a", "local:backup/", "local:backup/a..b", "local:backup/x\x00y"} {
		request(t, h, "PUT", base+"pve/backups/protect", map[string]any{"storage": "local", "volid": volume, "protected": false}, 400)
		request(t, h, "DELETE", base+"pve/backups", map[string]any{"storage": "local", "volid": volume, "confirmed": true}, 400)
	}
	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{"GET", "pve%2Fbad/storages", nil},
		{"GET", "pve/bad/100/snapshots", nil},
		{"GET", "pve/qemu/99/snapshots", nil},
		{"POST", "pve/lxc/101/snapshots", map[string]any{"snapname": "valid", "vmstate": true}},
		{"POST", snaps + "/before/rollback", map[string]any{"confirmed": false}},
		{"DELETE", snaps + "/current?confirmed=true", nil},
		{"DELETE", snaps + "/a%2Fb?confirmed=true", nil},
		{"DELETE", snaps + "/before", nil},
		{"POST", "pve/qemu/100/backups", map[string]string{"storage": "local", "mode": "live", "compress": "zstd"}},
		{"POST", "pve/qemu/100/backups", map[string]string{"storage": "local", "mode": "stop", "compress": "xz"}},
		{"PUT", "pve/backups/protect", map[string]string{"storage": "local", "volid": backupVolID}},
		{"DELETE", "pve/backups", map[string]any{"storage": "local", "volid": backupVolID, "confirmed": false}},
	} {
		request(t, h, tc.method, base+tc.path, tc.body, 400)
	}
}
