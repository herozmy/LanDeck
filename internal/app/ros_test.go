package app

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func rosSample(address string) serviceInput {
	in := sample("Edge router", address)
	in.ProbeType = "none"
	in.Adapter, in.AuthMode = "ros", "password"
	in.Username, in.Password = "router-secret-account", "Router-Secret /+PASS"
	return in
}

// Match the PVE tests' in-process transport when the workspace sandbox denies binding.
func rosTestServer(t *testing.T, a *app, tls bool, handler http.HandlerFunc) string {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		if !errors.Is(err, os.ErrPermission) {
			t.Fatal(err)
		}
		t.Logf("loopback unavailable, using in-process HTTP transport: %v", err)
		if tls {
			a.secure = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, errors.New("untrusted test certificate")
			})}
			a.insecure = mockHTTP(handler)
			return "https://router.invalid"
		}
		a.secure = mockHTTP(handler)
		return "http://router.invalid"
	}
	listener.Close()
	var server *httptest.Server
	if tls {
		server = httptest.NewTLSServer(handler)
	} else {
		server = httptest.NewServer(handler)
	}
	t.Cleanup(server.Close)
	return server.URL
}

func TestROSConnectionPermissionsAndRedaction(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	in := rosSample("")
	var mode atomic.Value
	mode.Store("rw")
	address := rosTestServer(t, a, false, func(w http.ResponseWriter, r *http.Request) {
		username, password, ok := r.BasicAuth()
		if !ok || username != in.Username || password != in.Password {
			t.Error("missing Basic Auth")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/rest/system/resource":
			switch mode.Load() {
			case "error":
				w.WriteHeader(401)
				json.NewEncoder(w).Encode(rosRow{"message": "denied", "detail": username + " " + password + " " + url.QueryEscape(password) + " " + r.Header.Get("Authorization")})
			case "large":
				w.WriteHeader(500)
				json.NewEncoder(w).Encode(rosRow{"message": strings.Repeat("x", 8200) + password})
			default:
				fmt.Fprint(w, `[{"board-name":"CHR","version":"7.1.1","cpu-load":"17"}]`)
			}
		case "/rest/system/routerboard":
			fmt.Fprint(w, `{"model":"CCR2004"}`)
		case "/rest/system/identity":
			fmt.Fprint(w, `[{"name":"edge"}]`)
		case "/rest/system/health":
			w.WriteHeader(404)
		case "/rest/user":
			if mode.Load() == "unreadable" {
				w.WriteHeader(403)
				return
			}
			json.NewEncoder(w).Encode([]rosRow{{"name": username, "group": "lan", "password": password}})
		case "/rest/user/group":
			policy := " read, WRITE,api,rest-api,test,!sensitive "
			if mode.Load() == "ro" {
				policy = "read,!write,api,!rest-api,!test"
			}
			json.NewEncoder(w).Encode([]rosRow{{"name": "other", "policy": "write"}, {"name": "lan", "policy": policy}})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	in.URL = address + "/rest/"
	type result struct {
		rosSystem
		Transport string
		Access    AccountAccess
		Warnings  []string
	}
	run := func(want int) *httptest.ResponseRecorder {
		return request(t, h, "POST", "/api/ros/test", in, want)
	}

	got := readJSON[result](t, run(200))
	if got.Access != (AccountAccess{Known: true, Writable: true, API: true, RESTAPI: true, Test: true}) ||
		got.Model != "CCR2004" || got.Identity != "edge" || got.Transport != "http" || got.Resource["version"] != "7.1.1" {
		t.Fatalf("connection: %#v", got)
	}
	mode.Store("ro")
	got = readJSON[result](t, run(200))
	if got.Access != (AccountAccess{Known: true, API: true}) || len(got.Warnings) != 3 {
		t.Fatalf("read-only access: %#v", got)
	}
	mode.Store("unreadable")
	got = readJSON[result](t, run(200))
	if got.Access.Known || len(got.Warnings) != 2 || !strings.Contains(got.Warnings[0], "/rest/user") {
		t.Fatalf("unreadable users: %#v", got)
	}
	secrets := []string{in.Username, in.Password, url.QueryEscape(in.Password), base64.StdEncoding.EncodeToString([]byte(in.Username + ":" + in.Password))}
	for _, name := range []string{"error", "large"} {
		mode.Store(name)
		res := run(502)
		for _, value := range secrets {
			if strings.Contains(res.Body.String(), value) {
				t.Fatal("credential returned in error")
			}
		}
		if name == "error" && !strings.Contains(res.Body.String(), "[已隐藏]") {
			t.Fatal("expected redaction marker")
		}
		if name == "large" && len(res.Body.Bytes()) > 100 {
			t.Fatal("oversized body exposed")
		}
	}
	for _, value := range secrets {
		if strings.Contains(request(t, h, "GET", "/api/audit", nil, 200).Body.String(), value) {
			t.Fatal("credential returned in audit")
		}
	}
}

func TestROSTransportErrors(t *testing.T) {
	const handshake = "RouterOS TLS 握手失败，请确认路由器 www-ssl 已绑定有效证书"
	const certificate = "RouterOS TLS 证书校验失败，自签证书请勾选「跳过自签 TLS 证书校验」"
	const timeout = "RouterOS 连接超时，请检查地址、端口与 /ip service address 白名单"
	const refused = "RouterOS 拒绝连接，请检查 www-ssl / www 服务及端口是否开启"
	const noRoute = "无法路由到 RouterOS 主机（若在 macOS 运行，请从系统终端启动并确认本地网络权限）"
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"alert 40", tls.AlertError(40), handshake},
		{"remote handshake", errors.New("remote error: tls: handshake failure"), handshake},
		{"unknown authority", x509.UnknownAuthorityError{}, certificate},
		{"invalid certificate", x509.CertificateInvalidError{Cert: &x509.Certificate{}, Reason: x509.Expired}, certificate},
		{"hostname", x509.HostnameError{Certificate: &x509.Certificate{}, Host: "router.invalid"}, certificate},
		{"generic verification", errors.New("x509: untrusted certificate"), certificate},
		{"deadline", context.DeadlineExceeded, timeout},
		{"socket timeout", &net.OpError{Op: "dial", Err: syscall.ETIMEDOUT}, timeout},
		{"refused", &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}, refused},
		{"no route", &net.OpError{Op: "dial", Err: syscall.EHOSTUNREACH}, noRoute},
		{"fallback", errors.New("random transport failure"), "RouterOS 连接失败"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, _ := testApp(t)
			in := rosSample("https://router.invalid")
			a.secure = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return nil, fmt.Errorf("credentials %s %s %s: %w", in.Username, in.Password, r.Header.Get("Authorization"), tc.err)
			})}
			h := a.routes(nil)
			res := request(t, h, "POST", "/api/ros/test", in, 502)
			if got := readJSON[map[string]string](t, res)["error"]; got != tc.want {
				t.Errorf("transport message = %q, want %q", got, tc.want)
			}
			entries := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
			if len(entries) != 1 || entries[0].Result != tc.want {
				t.Fatal("audit did not receive only the classified transport error")
			}
		})
	}
}

func TestROSTLS(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	address := rosTestServer(t, a, true, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/rest/system/resource" {
			fmt.Fprint(w, `{"version":"7.1"}`)
			return
		}
		w.WriteHeader(404)
	})
	in := rosSample(address)
	request(t, h, "POST", "/api/ros/test", in, 502)
	in.Insecure = true
	request(t, h, "POST", "/api/ros/test", in, 200)
}

func TestROSDashboardMutationsAndWidgets(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	in := rosSample("")
	var mu sync.Mutex
	ifaceDisabled, ifaceName := "false", "WAN / uplink"
	ruleDisabled := map[string]string{"filter": "false", "nat": "false", "mangle": "false"}
	var changes []string
	address := rosTestServer(t, a, false, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		u, p, ok := r.BasicAuth()
		if !ok || u != in.Username || p != in.Password {
			t.Error("upstream auth missing")
			w.WriteHeader(401)
			return
		}
		if strings.Contains(strings.ToUpper(r.URL.EscapedPath()), "%2A") {
			t.Error("RouterOS requires a literal star in object IDs")
			w.WriteHeader(500)
			return
		}
		var body rosRow
		if r.Method != "GET" && json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("missing command body")
			w.WriteHeader(400)
			return
		}
		write := func(value any) { json.NewEncoder(w).Encode(value) }
		switch r.URL.Path {
		case "/rest/system/resource":
			write(rosRow{"board-name": "CHR", "version": "7.14", "architecture-name": "x86_64"})
		case "/rest/system/identity":
			write(rosRow{"name": "edge"})
		case "/rest/system/health", "/rest/system/routerboard", "/rest/interface/wireguard/peers":
			w.WriteHeader(404)
		case "/rest/interface":
			write([]rosRow{{".id": "*A", "name": ifaceName, "running": "true", "disabled": ifaceDisabled, "type": "ether"}})
		case "/rest/interface/print":
			if r.Method != "POST" || body[".proplist"] != "name,rx-byte,tx-byte" {
				t.Error("bad stats command")
			}
			write([]rosRow{{"name": ifaceName, "rx-byte": "4096", "tx-byte": "6144"}})
		case "/rest/interface/monitor-traffic":
			if _, ok := body["once"]; !ok || body["interface"] != ifaceName {
				t.Error("bad monitor command")
			}
			write([]rosRow{{"name": ifaceName, "rx-bits-per-second": "800", "tx-bits-per-second": "400"}})
		case "/rest/interface/*A":
			if r.Method != "PATCH" || body["disabled"] == ifaceDisabled || (body["disabled"] != "true" && body["disabled"] != "false") {
				t.Error("bad interface toggle")
			}
			changes = append(changes, "interface")
			ifaceDisabled = body["disabled"]
			w.WriteHeader(204)
		case "/rest/ip/address":
			write([]rosRow{{"address": "192.0.2.2/24"}})
		case "/rest/ip/dhcp-client":
			write([]rosRow{{"interface": ifaceName, "status": "bound"}})
		case "/rest/ip/route":
			write([]rosRow{{"dst-address": "0.0.0.0/0", "active": "true"}})
		case "/rest/ip/dhcp-server/lease":
			write([]rosRow{{".id": "*B", "dynamic": "true", "status": "bound"}})
		case "/rest/ip/dhcp-server/lease/make-static":
			if r.Method != "POST" || body["numbers"] != "*B" {
				t.Error("bad make-static command")
			}
			changes = append(changes, "static")
			write([]rosRow{})
		case "/rest/ip/dhcp-server/lease/*B":
			if r.Method != "PATCH" || body["comment"] != "workstation" {
				t.Error("bad lease comment")
			}
			changes = append(changes, "comment")
			write(rosRow{".id": "*B"})
		case "/rest/log":
			rows := make([]rosRow, 105)
			for i := range rows {
				rows[i] = rosRow{"message": fmt.Sprintf("log %d %s", i, p), "password": p}
			}
			write(rows)
		case "/rest/tool/ping":
			if r.Method != "POST" || body["count"] != "5" {
				t.Error("bad ping count")
			}
			if body["address"] == "router.example" {
				w.WriteHeader(404)
				return
			}
			if body["address"] != "2001:db8::1" {
				t.Error("bad ping target")
			}
			write([]rosRow{{"host": body["address"], "time": "2ms"}})
		case "/rest/ping":
			if r.Method != "POST" || body["address"] != "router.example" || body["count"] != "5" {
				t.Error("bad fallback ping")
			}
			write([]rosRow{{"host": "192.0.2.3", "time": "1ms"}})
		default:
			kind, object, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/rest/ip/firewall/"), "/")
			disabled, exists := ruleDisabled[kind]
			if !strings.HasPrefix(r.URL.Path, "/rest/ip/firewall/") || !exists || (object != "" && object != "*F") {
				t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				w.WriteHeader(404)
				return
			}
			row := rosRow{".id": "*F", "disabled": disabled, "chain": "forward", "action": "accept"}
			if r.Method == "PATCH" {
				if object != "*F" || body["disabled"] != "true" {
					t.Error("bad firewall toggle")
				}
				ruleDisabled[kind] = body["disabled"]
				changes = append(changes, kind)
			} else if object == "" {
				write([]rosRow{row})
			} else {
				write(row)
			}
		}
	})
	in.URL = address
	created := request(t, h, "POST", "/api/services", in, 201)
	service := readJSON[Service](t, created)
	if !service.HasCredential || service.AuthMode != "password" {
		t.Fatalf("service: %#v", service)
	}
	stored, err := os.ReadFile(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	for _, response := range []string{created.Body.String(), string(stored)} {
		if strings.Contains(response, in.Username) || strings.Contains(response, in.Password) {
			t.Fatal("credential exposed")
		}
	}
	update := serviceInput{Service: service}
	request(t, h, "PUT", "/api/services/"+service.ID, update, 200)
	base := "/api/services/" + service.ID + "/ros"
	get := func() rosDashboard {
		return readJSON[rosDashboard](t, request(t, h, "GET", base+"/dashboard", nil, 200))
	}
	data := get()
	if data.System.Model != "CHR" || data.System.Identity != "edge" || data.System.Health == nil ||
		data.Peers == nil || len(data.Peers) != 0 || len(data.Warnings) != 0 {
		t.Fatalf("optional fallbacks: %#v", data)
	}
	if len(data.Addresses) != 1 || len(data.DHCPClients) != 1 || len(data.Routes) != 1 || len(data.Leases) != 1 ||
		len(data.Firewall) != 3 || len(data.Interfaces) != 1 || data.Interfaces[0]["rx-bits-per-second"] != "800" ||
		data.Interfaces[0]["rx-byte"] != "4096" || data.Interfaces[0]["locked"] != "false" {
		t.Fatalf("dashboard: %#v", data)
	}
	if len(data.Logs) != 100 || data.Logs[0]["message"] != "log 5 [已隐藏]" || data.Logs[0]["password"] != "" {
		t.Fatal("log cap or sanitization failed")
	}
	lock := func(object string, locked bool) {
		request(t, h, "PUT", base+object+"/lock", map[string]bool{"locked": locked, "confirmed": !locked}, 200)
	}
	toggle := func(object string, status int) {
		request(t, h, "POST", base+object+"/toggle", map[string]bool{"disabled": true}, status)
	}
	iface := "/interfaces/" + url.PathEscape(ifaceName)
	lock(iface, true)
	if get().Interfaces[0]["locked"] != "true" {
		t.Fatal("interface lock missing from dashboard")
	}
	toggle(iface, 409)
	mu.Lock()
	ifaceName = "renamed"
	mu.Unlock()
	iface = "/interfaces/renamed"
	toggle(iface, 409)
	request(t, h, "PUT", base+iface+"/lock", map[string]bool{"locked": false}, 400)
	lock(iface, false)
	request(t, h, "POST", base+iface+"/toggle", nil, 415)
	request(t, h, "POST", base+iface+"/toggle", map[string]bool{}, 400)
	toggle(iface, 200)
	toggle(iface, 200)
	request(t, h, "POST", base+iface+"/toggle", map[string]bool{"disabled": false}, 200)
	for _, kind := range []string{"filter", "nat", "mangle"} {
		rule := "/firewall/" + kind + "/*f"
		lock(rule, true)
		if get().Firewall[kind][0]["locked"] != "true" {
			t.Fatal("firewall lock missing from dashboard")
		}
		toggle(rule, 409)
		lock(rule, false)
		toggle(rule, 200)
		toggle(rule, 200)
	}
	toggle("/firewall/raw/*F", 400)
	toggle("/firewall/filter/0", 400)
	lock("/leases/*B", true)
	if get().Leases[0]["locked"] != "true" {
		t.Fatal("lease lock missing from dashboard")
	}
	request(t, h, "POST", base+"/leases/*B/static", nil, 409)
	request(t, h, "PUT", base+"/leases/*B/comment", rosRow{"comment": "workstation"}, 409)
	lock("/leases/*B", false)
	request(t, h, "POST", base+"/leases/*B/static", nil, 200)
	request(t, h, "PUT", base+"/leases/*B/comment", rosRow{"comment": "workstation"}, 200)
	for _, target := range []string{"2001:db8::1", "router.example"} {
		ping := request(t, h, "POST", base+"/ping", map[string]any{"target": target, "count": 5}, 200)
		if got := readJSON[[]rosRow](t, ping); len(got) != 1 || got[0]["time"] == "" {
			t.Fatalf("ping: %#v", got)
		}
	}
	for _, body := range []map[string]any{{"target": "192.0.2.3", "count": 6}, {"target": "192.0.2.3", "count": 0},
		{"target": "http://host", "count": 1}, {"target": "bad;host", "count": 1}, {"target": "fe80::1%eth0", "count": 1}} {
		request(t, h, "POST", base+"/ping", body, 400)
	}
	mu.Lock()
	if !slices.Equal(changes, []string{"interface", "interface", "filter", "nat", "mangle", "static", "comment"}) {
		t.Errorf("unexpected mutations: %v", changes)
	}
	mu.Unlock()
	audit := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit?service_id="+service.ID, nil, 200))
	for _, action := range []string{"lock", "unlock", "toggle", "static", "comment", "ping"} {
		if !slices.ContainsFunc(audit, func(entry Audit) bool { return entry.Action == action }) {
			t.Errorf("missing audit %s", action)
		}
	}
	if !slices.ContainsFunc(audit, func(entry Audit) bool { return entry.Result == "核心锁定已拦截" }) {
		t.Fatal("missing audit for blocked request")
	}
	widgets := []OverviewWidget{}
	for _, kind := range []string{"ros_host", "ros_ifaces", "ros_leases", "ros_audit"} {
		widgets = append(widgets, OverviewWidget{ID: kind, Kind: kind, Title: kind, Span: "1", ServiceID: service.ID})
	}
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Widgets: widgets}, 200)
	if got := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200)); len(got.Widgets) != 4 {
		t.Fatalf("ROS widgets: %#v", got)
	}
	widgets[0].ServiceID = ""
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Widgets: widgets}, 400)
	widgets[0].ServiceID = "unknown"
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Widgets: widgets}, 400)
}

func TestROSTrafficEndpointAndFallback(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	var mu sync.Mutex
	var commands []string
	var counters rosRow
	server := rosTestServer(t, a, false, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.URL.Path {
		case "/rest/interface":
			json.NewEncoder(w).Encode([]rosRow{
				{".id": "*1", "name": "lo", "type": "ether", "running": "true", "rx-byte": "0", "tx-byte": "0"},
				{".id": "*2", "name": "loop-custom", "type": "loopback", "running": "true", "rx-byte": "0", "tx-byte": "0"},
				{".id": "*3", "name": "ether1", "type": "ether", "running": "true", "rx-byte": "10", "tx-byte": "20"},
				counters,
			})
		case "/rest/interface/monitor-traffic":
			var in rosRow
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
				t.Errorf("monitor body: %v", err)
			}
			commands = append(commands, in["interface"])
			if in["interface"] == "ether1" {
				json.NewEncoder(w).Encode([]rosRow{{"name": "ether1", "rx-bits-per-second": "800", "tx-bits-per-second": "1000"}})
			} else {
				w.WriteHeader(400)
			}
		default:
			t.Errorf("traffic endpoint made unrelated request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	counters = rosRow{".id": "*4", "name": "unsupported", "running": "true", "rx-byte": "1000", "tx-byte": "2000"}
	svc := readJSON[Service](t, request(t, h, "POST", "/api/services", rosSample(server), 201))
	path := "/api/services/" + svc.ID + "/ros/traffic"
	if err := a.store.update(func(st *state) error {
		st.Locks[rosLockKey(st.Services[svc.ID], "interface", "*3")] = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	first := readJSON[rosTraffic](t, request(t, h, "GET", path, nil, 200))
	if len(first.Interfaces) != 4 || first.Interfaces[2]["rx-bits-per-second"] != "800" ||
		first.Interfaces[2]["locked"] != "true" || first.Interfaces[3]["rx-bits-per-second"] != "" || len(first.Warnings) != 1 {
		t.Fatalf("first traffic sample: %#v", first)
	}
	mu.Lock()
	if len(commands) != 3 || commands[0] != "ether1,unsupported" ||
		!slices.Contains(commands[1:], "ether1") || !slices.Contains(commands[1:], "unsupported") {
		t.Errorf("expected batch and two individual requests without loopback: %v", commands)
	}
	counters["rx-byte"], counters["tx-byte"] = "3000", "2500"
	mu.Unlock()
	a.rosMu.Lock()
	previous := a.rosCounters[svc.ID]["unsupported"]
	previous.at = time.Now().Add(-2 * time.Second)
	a.rosCounters[svc.ID]["unsupported"] = previous
	a.rosMu.Unlock()

	second := readJSON[rosTraffic](t, request(t, h, "GET", path, nil, 200))
	rx, _ := strconv.Atoi(second.Interfaces[3]["rx-bits-per-second"])
	tx, _ := strconv.Atoi(second.Interfaces[3]["tx-bits-per-second"])
	if rx < 7000 || rx > 8000 || tx < 1750 || tx > 2000 || len(second.Warnings) != 0 {
		t.Fatalf("expected near 8000/2000 bps from counters: %#v", second)
	}
	if second.Interfaces[2]["rx-bits-per-second"] != "800" {
		t.Fatalf("direct monitor sample must win over delta: %#v", second.Interfaces[2])
	}
	request(t, h, "GET", "/api/services/unknown/ros/traffic", nil, 404)
}

func TestROSByteRatesResetAndOrdering(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	svc := readJSON[Service](t, request(t, h, "POST", "/api/services", rosSample("https://router.invalid"), 201))
	rec, _ := a.store.get(svc.ID)
	at := time.Now()
	sample := func(when time.Time, rx, tx string) rosRow {
		return a.rosByteRates(rec, []rosRow{{"name": "ether1", "running": "true", "rx-byte": rx, "tx-byte": tx}}, when)["ether1"]
	}
	if got := sample(at, "500", "200"); len(got) != 0 {
		t.Fatalf("first sample: %v", got)
	}
	if got := sample(at.Add(2*time.Second), "2500", "700"); got["rx-bits-per-second"] != "8000" || got["tx-bits-per-second"] != "2000" {
		t.Fatalf("exact delta: %v", got)
	}
	sample(at.Add(time.Second), "1000", "300")
	if got := sample(at.Add(4*time.Second), "100", "900"); got["rx-bits-per-second"] != "" || got["tx-bits-per-second"] != "800" {
		t.Fatalf("counter reset or out-of-order sample: %v", got)
	}
}
