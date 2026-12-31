package app

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func mockHTTP(handler http.HandlerFunc) *http.Client {
	return &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			w := httptest.NewRecorder()
			handler(w, req)
			res := w.Result()
			res.Request = req
			return res, nil
		}),
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func testApp(t *testing.T) (*app, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.close)
	a := newApp(store)
	a.ctx = t.Context()
	t.Cleanup(a.tasks.Wait)
	return a, dir
}

func request(t *testing.T, h http.Handler, method, path string, body any, want int) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	if res.Code != want {
		t.Fatalf("%s %s: got %d want %d: %s", method, path, res.Code, want, res.Body.String())
	}
	return res
}

func readJSON[T any](t *testing.T, res *httptest.ResponseRecorder) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(res.Body.Bytes(), &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func sample(name, address string) serviceInput {
	return serviceInput{Service: Service{Name: name, URL: address, ProbeType: "http", Adapter: "none"}}
}

func pveSample(mode string) serviceInput {
	in := sample("PVE", "https://pve.invalid:8006")
	in.ProbeType = "none" // Adapter fixtures only expect authenticated API requests.
	in.Adapter, in.AuthMode = "pve", mode
	if mode == "token" {
		in.TokenID, in.TokenSecret = "root@pam!landeck", "test-token-secret"
	}
	if mode == "ticket" {
		in.Username, in.Password = "user@pam", "test-password +&="
	}
	return in
}

func TestServiceCRUD(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	if got := request(t, h, "GET", "/api/services", nil, 200).Body.String(); got != "[]\n" {
		t.Fatal(got)
	}
	in := sample(" NAS ", "http://nas.invalid:8080")
	in.ExternalURL, in.Description, in.SortOrder = "https://nas.invalid", "存储", 10
	created := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	if created.ID == "" || created.Name != "NAS" || created.Group != "" || created.ExternalURL != in.ExternalURL || created.Description != in.Description {
		t.Fatalf("bad service: %+v", created)
	}
	const pins = "/api/overview/pins"
	if got := readJSON[overviewPins](t, request(t, h, "GET", pins, nil, 200)); len(got.PinnedIDs) != 0 {
		t.Fatalf("new service was pinned: %v", got.PinnedIDs)
	}
	request(t, h, "PUT", pins, overviewPins{PinnedIDs: []string{created.ID}}, 200)
	path := "/api/services/" + created.ID
	request(t, h, "GET", path, nil, 200)
	edited := sample("Media", "http://media.invalid")
	edited.Group, edited.SortOrder, edited.ProbeType = "家庭媒体", 8, "none"
	updated := readJSON[Service](t, request(t, h, "PUT", path, edited, 200))
	if updated.ID != created.ID || updated.Name != "Media" || updated.Group != "家庭媒体" || updated.ProbeType != "none" {
		t.Fatalf("%+v", updated)
	}
	last := sample("Router", "http://router.invalid")
	last.SortOrder = 15
	request(t, h, "POST", "/api/services", last, 201)
	list := readJSON[[]Service](t, request(t, h, "GET", "/api/services", nil, 200))
	if len(list) != 2 || list[0].ID != created.ID {
		t.Fatalf("%+v", list)
	}
	for _, address := range []string{"javascript:alert(1)", "http://user:password@host", "https://host:65536", "tcp://host:10"} {
		in.URL = address
		request(t, h, "POST", "/api/services", in, 400)
	}
	request(t, h, "DELETE", path, nil, 204)
	if got := readJSON[overviewPins](t, request(t, h, "GET", pins, nil, 200)); len(got.PinnedIDs) != 0 {
		t.Fatalf("deleted service stayed pinned: %v", got.PinnedIDs)
	}
	request(t, h, "GET", path, nil, 404)
	request(t, h, "PUT", path, edited, 404)
	request(t, h, "DELETE", path, nil, 404)
}

func TestCredentialEncryptionAndRedaction(t *testing.T) {
	for _, mode := range []string{"token", "ticket"} {
		t.Run(mode, func(t *testing.T) {
			a, dir := testApp(t)
			h := a.routes(nil)
			in := pveSample(mode)
			res := request(t, h, "POST", "/api/services", in, 201)
			s := readJSON[Service](t, res)
			if !s.HasCredential || s.AuthMode != mode {
				t.Fatalf("%+v", s)
			}
			path := "/api/services/" + s.ID
			for _, endpoint := range []string{path, "/api/services"} {
				res.Body.Write(request(t, h, "GET", endpoint, nil, 200).Body.Bytes())
			}
			for _, forbidden := range []string{"credential\"", "token_id", "token_secret", "username", "password", "master.key"} {
				if forbidden == "credential\"" {
					if strings.Contains(res.Body.String(), `"credential"`) {
						t.Fatal("ciphertext exposed")
					}
				} else if strings.Contains(res.Body.String(), forbidden) {
					t.Fatalf("field leaked: %s", forbidden)
				}
			}
			in.ID = s.ID
			in.TokenID, in.TokenSecret, in.Username, in.Password = "", "", "", ""
			in.Description = "updated"
			request(t, h, "PUT", path, in, 200)
			in.URL = "https://different.invalid:8006"
			request(t, h, "PUT", path, in, 400)

			disk, err := os.ReadFile(filepath.Join(dir, "state.json"))
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(disk, []byte("test-token-secret")) || bytes.Contains(disk, []byte("test-password")) ||
				bytes.Contains(disk, []byte("root@pam")) || bytes.Contains(disk, []byte("user@pam")) {
				t.Fatal("plaintext credential on disk")
			}
			for _, file := range []string{"master.key", "state.json"} {
				info, err := os.Stat(filepath.Join(dir, file))
				if err != nil {
					t.Fatal(err)
				}
				if info.Mode().Perm() != 0600 {
					t.Fatalf("%s mode: %v", file, info.Mode())
				}
				if file == "master.key" && info.Size() != 32 {
					t.Fatal("invalid AES key size")
				}
			}
			if other, err := openStore(dir); err == nil {
				other.close()
				t.Fatal("opened same data directory twice")
			}
			a.store.close()
			reopened, err := openStore(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer reopened.close()
			r, ok := reopened.get(s.ID)
			if !ok {
				t.Fatal("record lost")
			}
			c, err := reopened.decrypt(r)
			if err != nil {
				t.Fatal(err)
			}
			want := credential{Identity: "root@pam!landeck", Secret: "test-token-secret"}
			if mode == "ticket" {
				want = credential{Identity: "user@pam", Secret: "test-password +&="}
			}
			if c != want {
				t.Fatal("decrypted credential differs")
			}
			fresh, err := reopened.encrypt(r, c)
			if err != nil || bytes.Equal(fresh, r.Credential) {
				t.Fatal("expected a new nonce")
			}
			r.Credential[0] ^= 1
			if _, err := reopened.decrypt(r); err == nil {
				t.Fatal("accepted mutated ciphertext")
			}
		})
	}
}

func TestPVETokenDashboardPowerAndAudit(t *testing.T) {
	a, dir := testApp(t)
	posts := []string{}
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "PVEAPIToken=root@pam!landeck=test-token-secret" {
			t.Errorf("wrong token header: %q", got)
			w.WriteHeader(401)
			return
		}
		var data string
		switch r.URL.Path {
		case "/api2/json/nodes":
			data = `[{"node":"pve","status":"online"},{"node":"other","status":"offline"}]`
		case "/api2/json/nodes/pve/status":
			data = `{"cpu":0.246,"uptime":1576800,"loadavg":["0.92","0.61","0.55"],"memory":{"used":10,"total":16},"rootfs":{"used":112,"total":256}}`
		case "/api2/json/nodes/pve/qemu":
			data = `[{"vmid":100,"name":"router","status":"running","cpu":0.05,"cpus":2,"mem":256,"maxmem":512,"uptime":1234}]`
		case "/api2/json/nodes/pve/lxc":
			data = `[{"vmid":101,"name":"media","status":"stopped"}]`
		case "/api2/json/nodes/pve/qemu/100/status/shutdown",
			"/api2/json/nodes/pve/qemu/100/status/reboot",
			"/api2/json/nodes/pve/qemu/100/status/stop",
			"/api2/json/nodes/pve/lxc/101/status/start":
			if r.Method != http.MethodPost {
				t.Errorf("power used %s", r.Method)
			}
			posts = append(posts, r.URL.Path)
			data = `"UPID:pve:mock"`
		default:
			t.Errorf("unexpected PVE call: %s", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		fmt.Fprint(w, `{"data":`+data+`}`)
	})
	h := a.routes(nil)
	in := pveSample("token")
	test := readJSON[struct {
		Nodes   []pveNode `json:"nodes"`
		Count   int       `json:"instance_count"`
		Offline int       `json:"offline_nodes"`
	}](t, request(t, h, "POST", "/api/pve/test", in, 200))
	if test.Count != 2 || test.Offline != 1 || len(test.Nodes) != 2 || test.Nodes[0].Name != "pve" {
		t.Fatalf("%+v", test)
	}
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + s.ID + "/pve/nodes"
	request(t, h, "GET", base, nil, 200)
	vm, ct := base+"/pve/qemu/100", base+"/pve/lxc/101"
	locked := struct {
		Locked    bool `json:"locked"`
		Confirmed bool `json:"confirmed"`
	}{true, false}
	request(t, h, "PUT", vm+"/lock", locked, 200)
	request(t, h, "POST", vm+"/power", map[string]any{"action": "shutdown", "confirmed": true}, 409)
	request(t, h, "POST", base+"/another/qemu/0100/power", map[string]any{"action": "stop", "confirmed": true}, 409)
	request(t, h, "POST", vm+"/power", map[string]string{"action": "reboot"}, 409)
	if len(posts) != 0 {
		t.Fatalf("blocked requests reached PVE: %v", posts)
	}
	a.store.close()
	savedStore, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer savedStore.close()
	newApp := newApp(savedStore)
	newApp.secure = a.secure
	h = newApp.routes(nil)
	d := readJSON[struct {
		Host   hostStatus
		Guests []guest
	}](t, request(t, h, "GET", base+"/pve", nil, 200))
	if len(d.Guests) != 2 || d.Guests[0].Kind != "qemu" || !d.Guests[0].Locked ||
		d.Guests[1].Kind != "lxc" || d.Host.CPU != 0.246 || d.Host.Storage.Total != 256 {
		t.Fatalf("%+v", d)
	}
	if d.Guests[0].Uptime == nil || *d.Guests[0].Uptime != 1234 || d.Guests[1].Uptime != nil {
		t.Fatalf("unexpected guest uptime: %+v", d.Guests)
	}
	request(t, h, "POST", vm+"/power", map[string]any{"action": "shutdown", "confirmed": true}, 409)
	request(t, h, "POST", vm+"/power", map[string]any{"action": "reboot", "confirmed": true}, 409)
	request(t, h, "POST", ct+"/power", map[string]string{"action": "start"}, 202)
	locked.Locked = false
	request(t, h, "PUT", vm+"/lock", locked, 400)
	locked.Confirmed = true
	request(t, h, "PUT", vm+"/lock", locked, 200)
	for _, action := range []string{"shutdown", "stop"} {
		request(t, h, "POST", vm+"/power", map[string]any{"action": action, "confirmed": true}, 202)
	}
	audit := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
	if len(posts) != 3 || len(audit) != 11 || audit[0].Result != "PVE 已受理" || audit[5].Result != "核心锁定已拦截" ||
		audit[10].Action != "test" || audit[10].Result != "连接成功" {
		t.Fatalf("posts=%v audit=%+v", posts, audit)
	}
	for _, want := range []struct {
		index          int
		action, result string
	}{
		{9, "lock", "已开启核心锁定"},
		{2, "unlock", "已解除核心锁定"},
	} {
		entry := audit[want.index]
		if entry.Action != want.action || entry.Result != want.result || entry.Target != "qemu/100" ||
			entry.ServiceID != s.ID || entry.ServiceName != s.Name || entry.ID == "" || entry.Time.IsZero() {
			t.Errorf("unexpected %s audit entry: %+v", want.action, entry)
		}
	}
}

func TestPVETicketRefreshAndCSRF(t *testing.T) {
	a, _ := testApp(t)
	in := pveSample("ticket")
	in.ProbeType = "http"
	a.secure = mockHTTP(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	in.Username = "root"
	in.URL = "http://pve.invalid:8006"
	h := a.routes(nil)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	a.tasks.Wait()
	if s.URL != "https://pve.invalid:8006" || s.ProbeType != "http" {
		t.Fatalf("unexpected service address or probe type: %s, %s", s.URL, s.ProbeType)
	}
	var mu sync.Mutex
	logins, reject, writes := 0, false, 0
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Header.Get("Authorization") != "" {
			t.Error("unexpected token header")
		}
		if r.URL.Scheme != "https" || r.URL.Port() != "8006" {
			t.Errorf("unexpected PVE URL: %s", r.URL)
		}
		if r.URL.Path == "/api2/json/access/ticket" {
			if r.Method != "POST" || r.ParseForm() != nil || r.Form.Get("username") != "root@pam" || r.Form.Get("password") != in.Password {
				t.Error("invalid login request")
			}
			logins++
			fmt.Fprintf(w, `{"data":{"ticket":"PVE:ticket-%d","CSRFPreventionToken":"csrf-%d"}}`, logins, logins)
			return
		}
		cookie, err := r.Cookie("PVEAuthCookie")
		if err != nil || cookie.Value != fmt.Sprintf("PVE:ticket-%d", logins) {
			t.Error("incorrect ticket cookie")
			w.WriteHeader(401)
			return
		}
		if r.Method == "POST" {
			writes++
			if r.Header.Get("CSRFPreventionToken") != fmt.Sprintf("csrf-%d", logins) {
				t.Error("invalid or stale CSRF token")
				w.WriteHeader(403)
				return
			}
		} else if r.Header.Get("CSRFPreventionToken") != "" {
			t.Error("CSRF token sent with read request")
		}
		if reject {
			reject = false
			w.WriteHeader(401)
			return
		}
		if r.Method == "POST" {
			fmt.Fprint(w, `{"data":"UPID:pve:mock"}`)
			return
		}
		fmt.Fprint(w, `{"data":[{"node":"pve","status":"online"}]}`)
	})
	base := "/api/services/" + s.ID + "/pve/nodes"
	request(t, h, "GET", base, nil, 200)
	request(t, h, "GET", base, nil, 200)
	if logins != 1 {
		t.Fatalf("session was not cached: %d", logins)
	}
	client := a.pve[s.ID].client
	clock := client.now()
	client.now = func() time.Time { return clock.Add(111 * time.Minute) }
	request(t, h, "GET", base, nil, 200)
	if logins != 2 {
		t.Fatal("did not renew before expiration")
	}
	reject = true
	request(t, h, "POST", base+"/pve/qemu/100/power", map[string]any{"action": "reboot", "confirmed": true}, 202)
	if logins != 3 || writes != 2 {
		t.Fatalf("logins=%d writes=%d", logins, writes)
	}
}

func TestPVECredentialValidation(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	for _, tc := range []struct {
		name, mode, identity, secret, want string
	}{
		{"token without separator", "token", "root@pam", "secret", "Token ID 需为 user@realm!tokenname 格式"},
		{"missing token secret", "token", "root@pam!landeck", "", "请填写 Token Secret"},
		{"missing password", "ticket", "root", "", "请填写 PVE 登录密码"},
		{"bang in username", "ticket", "root!admin", "password", "用户名不能包含 ! 或空白字符"},
		{"space in username", "ticket", "root\u3000admin", "password", "用户名不能包含 ! 或空白字符"},
		{"empty realm", "ticket", "root@", "password", "请填写有效的 PVE 用户名"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := pveSample(tc.mode)
			if tc.mode == "token" {
				in.TokenID, in.TokenSecret = tc.identity, tc.secret
			} else {
				in.Username, in.Password = tc.identity, tc.secret
			}
			res := readJSON[map[string]string](t, request(t, h, "POST", "/api/services", in, 400))
			if !strings.Contains(res["error"], tc.want) {
				t.Fatalf("got %q, want %q", res["error"], tc.want)
			}
		})
	}
	in := pveSample("ticket")
	in.Username = "user@pve"
	in.URL = "http://proxy.invalid:8080"
	rec, err := a.prepare(in, randomID(), record{})
	if err != nil {
		t.Fatal(err)
	}
	c, err := a.store.decrypt(rec)
	if err != nil || c.Identity != "user@pve" || rec.URL != in.URL {
		t.Fatal("explicit realm or non-default port was changed")
	}
}

func TestPVEHTTPSUpgradeRetainsStoredCredential(t *testing.T) {
	a, _ := testApp(t)
	in := pveSample("token")
	in.ID, in.URL = randomID(), "http://pve.invalid:8006"
	in.ProbeType = "none"
	in.HasCredential = true
	old := record{Service: in.Service}
	c := credential{Identity: in.TokenID, Secret: in.TokenSecret}
	var err error
	old.Credential, err = a.store.encrypt(old, c)
	if err != nil {
		t.Fatal(err)
	}
	in.TokenID, in.TokenSecret = "", ""
	rec, err := a.prepare(in, old.ID, old)
	if err != nil {
		t.Fatal(err)
	}
	if rec.URL != "https://pve.invalid:8006" || rec.ProbeType != "none" || !rec.HasCredential {
		t.Fatal("unexpected URL, probe settings, or credential status after upgrade")
	}
	if got, err := a.store.decrypt(rec); err != nil || got != c {
		t.Fatal("credential did not survive the upgrade")
	}
}

func TestCredentialReuseRequiresReentryOnSecurityChange(t *testing.T) {
	a, _ := testApp(t)
	blank := func(in serviceInput) serviceInput {
		in.TokenID, in.TokenSecret, in.Username, in.Password, in.OTP = "", "", "", "", ""
		return in
	}
	for _, tc := range []struct {
		name   string
		in     serviceInput
		mutate func(*serviceInput)
	}{
		{"pve insecure on", pveSample("token"), func(in *serviceInput) { in.Insecure = true }},
		{"pve https to http", pveSample("token"), func(in *serviceInput) { in.URL = "http://pve.invalid:8080" }},
		{"fnos insecure on", fnosSample("https://nas.invalid:5667"), func(in *serviceInput) { in.Insecure = true }},
		{"fnos https to http", fnosSample("https://nas.invalid:5667"), func(in *serviceInput) { in.URL = "http://nas.invalid:5666" }},
		{"ros insecure on", rosSample("https://router.invalid"), func(in *serviceInput) { in.Insecure = true }},
		{"ros https to http", rosSample("https://router.invalid"), func(in *serviceInput) { in.URL = "http://router.invalid" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old, err := a.prepare(tc.in, randomID(), record{})
			if err != nil {
				t.Fatal(err)
			}
			// Unchanged security settings still reuse the saved credential.
			if _, err := a.prepare(blank(tc.in), old.ID, old); err != nil {
				t.Fatalf("unchanged reuse rejected: %v", err)
			}
			changed := blank(tc.in)
			tc.mutate(&changed)
			if _, err := a.prepare(changed, old.ID, old); err == nil ||
				!strings.Contains(err.Error(), "重新填写") {
				t.Fatalf("downgraded reuse error = %v, want re-entry error", err)
			}
			// Explicitly re-entering the credential is allowed.
			full := tc.in
			tc.mutate(&full)
			if _, err := a.prepare(full, old.ID, old); err != nil {
				t.Fatalf("re-entered credential rejected: %v", err)
			}
		})
	}
}

func TestCredentialAADMigrationAndTamper(t *testing.T) {
	a, dir := testApp(t)
	rec := record{Service: Service{
		ID: randomID(), Name: "NAS", URL: "https://nas.invalid:5667",
		ProbeType: "http", Adapter: "fnos", AuthMode: "password", HasCredential: true,
	}}
	want := credential{Identity: "nas-admin", Secret: "nas-password"}
	plain, err := json.Marshal(want)
	if err != nil {
		t.Fatal(err)
	}
	// Seal with the legacy AAD, as an older version would have.
	rec.Credential = a.store.aead.Seal(nil, nil, plain, legacyCredentialContext(rec))
	if got, err := a.store.decrypt(rec); err != nil || got != want {
		t.Fatalf("legacy ciphertext did not decrypt: %v %+v", err, got)
	}
	if err := a.store.update(func(st *state) error {
		st.Services[rec.ID] = rec
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	migrated, ok := reopened.get(rec.ID)
	if !ok {
		t.Fatal("record lost")
	}
	if bytes.Equal(migrated.Credential, rec.Credential) {
		t.Fatal("legacy ciphertext was not re-encrypted on load")
	}
	if got, err := reopened.decrypt(migrated); err != nil || got != want {
		t.Fatalf("migrated ciphertext did not decrypt: %v %+v", err, got)
	}
	tampered := migrated
	tampered.Insecure = true
	if _, err := reopened.decrypt(tampered); err == nil {
		t.Fatal("flipping insecure_skip_verify in state still decrypts")
	}
	tampered = migrated
	tampered.Adapter = "ros"
	if _, err := reopened.decrypt(tampered); err == nil {
		t.Fatal("switching adapter in state still decrypts")
	}
}

func TestPVEConnectionDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&tls.CertificateVerificationError{Err: x509.UnknownAuthorityError{}}, "PVE TLS 证书校验失败"},
		{http.ErrSchemeMismatch, "协议与目标端口不匹配"},
		{tls.RecordHeaderError{Msg: "first record does not look like a TLS handshake"}, "协议与目标端口不匹配"},
		{errors.New("remote error: tls: handshake failure"), "PVE TLS 握手失败"},
		{errors.New("private upstream failure"), "请检查主机地址、端口和网络连通性"},
	} {
		p := pveClient{base: "https://pve.invalid:8006", mode: "token", http: &http.Client{
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, tc.err }),
		}}
		err := p.call(context.Background(), http.MethodGet, "/nodes", nil)
		if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), tc.err.Error()) {
			t.Fatalf("got %v, want diagnostic %q without raw upstream details", err, tc.want)
		}
	}
}

func TestPVEUpstreamErrorRedaction(t *testing.T) {
	a, _ := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, "private upstream details and test-token-secret")
	})
	h := a.routes(nil)
	in := pveSample("token")
	res := request(t, h, "POST", "/api/pve/test", in, 502)
	if strings.Contains(res.Body.String(), "test-token-secret") {
		t.Fatal("upstream body leaked")
	}
	audits := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
	if len(audits) != 1 || audits[0].Result != pveStatus(http.StatusForbidden).Error() || strings.Contains(audits[0].Result, "test-token-secret") {
		t.Fatalf("%+v", audits)
	}
}

func TestProbeHTTP(t *testing.T) {
	a, _ := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("HTTP probe method = %s", r.Method)
		}
		switch r.URL.Path {
		case "/login":
			w.WriteHeader(401)
		case "/redirect":
			http.Redirect(w, r, "http://never.invalid/wrong", 302)
		case "/failure":
			w.WriteHeader(503)
		default:
			t.Errorf("unexpected probe request %s", r.URL)
			w.WriteHeader(500)
		}
	})
	for _, tc := range []struct {
		path   string
		status int
		state  string
	}{
		{"/login", 401, "online"}, {"/redirect", 302, "online"}, {"/failure", 503, "offline"},
	} {
		r := a.probe(context.Background(), sample("http", "https://probe.invalid"+tc.path).Service)
		if r.HTTPStatus != tc.status || r.Status != tc.state || r.CheckedAt.IsZero() || r.LatencyMS < 0 {
			t.Fatalf("%+v", r)
		}
	}
	a.insecure = mockHTTP(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	m := sample("TLS", "https://probe.invalid")
	m.Insecure = true
	if r := a.probe(context.Background(), m.Service); r.Status != "online" || r.HTTPStatus != 204 {
		t.Fatalf("%+v", r)
	}
	if !upstreamClient(true).Transport.(*http.Transport).TLSClientConfig.InsecureSkipVerify ||
		upstreamClient(false).Transport.(*http.Transport).TLSClientConfig.InsecureSkipVerify {
		t.Fatal("incorrect TLS verification policy")
	}
}

func TestProbeTCPAndAll(t *testing.T) {
	a, _ := testApp(t)
	a.dialTCP = func(_ context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" {
			t.Errorf("network = %s", network)
		}
		switch address {
		case "[::1]:8080", "host.invalid:443":
			conn, peer := net.Pipe()
			peer.Close()
			return conn, nil
		case "host.invalid:80":
			return nil, errors.New("connection refused")
		default:
			t.Errorf("unexpected address %s", address)
			return nil, errors.New("unexpected address")
		}
	}
	h := a.routes(nil)
	for _, in := range []serviceInput{
		{Service: Service{Name: "tcp", URL: "tcp://[::1]:8080", Group: "其他", ProbeType: "tcp", Adapter: "none"}},
		{Service: Service{Name: "implicit", URL: "https://host.invalid", Group: "其他", ProbeType: "tcp", Adapter: "none"}},
		{Service: Service{Name: "offline", URL: "http://host.invalid", Group: "其他", ProbeType: "tcp", Adapter: "none"}},
		{Service: Service{Name: "none", URL: "http://never.invalid", Group: "其他", ProbeType: "none", Adapter: "none"}},
	} {
		request(t, h, "POST", "/api/services", in, 201)
	}
	a.tasks.Wait()
	out := readJSON[[]Service](t, request(t, h, "POST", "/api/probes", nil, 200))
	if len(out) != 4 {
		t.Fatalf("%+v", out)
	}
	for _, s := range out {
		if s.Name == "none" {
			if s.Probe != nil || s.ProbeHistory != nil {
				t.Fatal("disabled probe got a result")
			}
			continue
		}
		want := "online"
		if s.Name == "offline" {
			want = "offline"
		}
		if s.Probe == nil || s.Probe.Status != want || s.Probe.HTTPStatus != 0 || s.Probe.CheckedAt.IsZero() {
			t.Fatalf("%+v probe: %+v", s, s.Probe)
		}
		if len(s.ProbeHistory) != 2 || s.ProbeHistory[0].Status != want || s.ProbeHistory[1] != *s.Probe {
			t.Fatalf("probe history for %s: %+v", s.Name, s.ProbeHistory)
		}
		if rec, _ := a.store.get(s.ID); rec.Probe == nil || rec.Probe.CheckedAt != s.Probe.CheckedAt {
			t.Fatal("probe result not saved")
		}
	}
}

func TestHealthAndStaticRoutes(t *testing.T) {
	a, _ := testApp(t)
	a.version = "1.2.3"
	h := a.routes(frontendHandler(fstest.MapFS{
		"index.html":                {Data: []byte("LanDeck")},
		"manifest.webmanifest":      {Data: []byte("{}")},
		"assets/index-B-wy5nXx.css": {},
		"assets/index-CY_g5pL3.js":  {},
		"assets/app.js":             {},
	}))
	res := request(t, h, "GET", "/api/health", nil, 200)
	if got := readJSON[map[string]string](t, res); got["status"] != "ok" || got["version"] != a.version {
		t.Fatalf("health = %v", got)
	}
	if got := res.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("health Cache-Control = %q", got)
	}
	request(t, h, "GET", "/api/unknown", nil, http.StatusNotFound)
	const immutable = "public, max-age=31536000, immutable"
	for _, tc := range []struct {
		path   string
		status int
		cache  string
	}{
		{"/", 200, "no-cache"},
		{"/index.html", http.StatusMovedPermanently, "no-cache"},
		{"/manifest.webmanifest", 200, "no-cache"},
		{"/assets/index-B-wy5nXx.css", 200, immutable},
		{"/assets/index-CY_g5pL3.js", 200, immutable},
		{"/assets/app.js", 200, ""},
		{"/assets/missing-12345678.js", 404, ""},
	} {
		header := request(t, h, "GET", tc.path, nil, tc.status).Result().Header
		if got := header.Values("Cache-Control"); len(got) > 1 || header.Get("Cache-Control") != tc.cache {
			t.Errorf("%s Cache-Control = %q, want %q", tc.path, got, tc.cache)
		}
	}
}

func TestDefaultListenAddress(t *testing.T) {
	t.Setenv("LANDECK_ADDR", "")
	t.Setenv("HOMELABLE_ADDR", "")
	if got := listenAddress(); got != "0.0.0.0:8080" {
		t.Fatalf("default listen address = %q", got)
	}
	a, _ := testApp(t)
	handler := protectLocalAddress(listenAddress(), a.routes(nil))
	request(t, handler, http.MethodGet, "http://192.168.1.20:8080/api/health", nil, http.StatusOK)

	t.Setenv("HOMELABLE_ADDR", "127.0.0.1:9090")
	if got := listenAddress(); got != "127.0.0.1:9090" {
		t.Fatalf("legacy listen address = %q", got)
	}

	t.Setenv("LANDECK_ADDR", "127.0.0.1:9191")
	if got := listenAddress(); got != "127.0.0.1:9191" {
		t.Fatalf("explicit listen address = %q", got)
	}
}

func TestLocalOriginProtection(t *testing.T) {
	a, _ := testApp(t)
	h := protectLocalAddress("127.0.0.1:8080", a.routes(nil))
	for _, tc := range []struct {
		url, method, origin string
		status              int
	}{
		{"http://127.0.0.1:8080/api/health", "GET", "", 200},
		{"http://localhost:8080/api/probes", "POST", "http://localhost:8080", 200},
		{"http://localhost:8080/api/probes", "POST", "http://another.invalid", 403},
		{"http://localhost:8080/api/services/web/probe", "POST", "http://another.invalid", 403},
		{"http://another.invalid/api/health", "GET", "", 403},
	} {
		req := httptest.NewRequest(tc.method, tc.url, nil)
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != tc.status {
			t.Fatalf("%s %s: got %d want %d", tc.method, tc.url, res.Code, tc.status)
		}
	}
}

func TestLANHostProtection(t *testing.T) {
	t.Setenv("LANDECK_ALLOWED_HOSTS", "")
	t.Setenv("HOMELABLE_ALLOWED_HOSTS", "")
	a, _ := testApp(t)
	for _, tc := range []struct {
		addr, host string
		status     int
	}{
		// 局域网/通配监听：IP 字面量与 localhost 放行，域名拒绝（防 DNS rebinding）。
		{"0.0.0.0:8080", "192.168.1.20:8080", 200},
		{"0.0.0.0:8080", "10.0.0.5", 200},
		{"0.0.0.0:8080", "localhost:8080", 200},
		{"0.0.0.0:8080", "LocalHost.:8080", 200},
		{"0.0.0.0:8080", "[::1]:8080", 200},
		{"0.0.0.0:8080", "[fe80::1]:8080", 200},
		{"0.0.0.0:8080", "[2001:db8::1]", 200},
		{"0.0.0.0:8080", "attacker.example.com:8080", 403},
		{"0.0.0.0:8080", "nas.local:8080", 403},
		{"0.0.0.0:8080", "", 403},
		{":8080", "192.168.1.20:8080", 200},
		{":8080", "attacker.example.com:8080", 403},
		{"192.168.1.20:8080", "192.168.1.99:8080", 200},
		{"192.168.1.20:8080", "attacker.example.com:8080", 403},
		// 监听地址写主机名时，该主机名放行，其他域名仍拒绝。
		{"nas.local:8080", "NAS.local.:8080", 200},
		{"nas.local:8080", "other.local:8080", 403},
		// 监听地址解析失败时按局域网规则校验，不直接放行。
		{"not-an-address", "192.168.1.20:8080", 200},
		{"not-an-address", "attacker.example.com:8080", 403},
		{"not-an-address", "not-an-address", 403},
		{"not-an-address", "", 403},
		// loopback 监听保持原有语义：只允许 loopback Host。
		{"127.0.0.1:8080", "127.0.0.1:8080", 200},
		{"127.0.0.1:8080", "[::1]:8080", 200},
		{"127.0.0.1:8080", "localhost.:8080", 200},
		{"127.0.0.1:8080", "192.168.1.20:8080", 403},
		{"127.0.0.1:8080", "attacker.example.com:8080", 403},
		{"127.0.0.1:8080", "", 403},
	} {
		h := protectLocalAddress(tc.addr, a.routes(nil))
		req := httptest.NewRequest(http.MethodGet, "http://placeholder/api/health", nil)
		req.Host = tc.host
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != tc.status {
			t.Fatalf("listen %q host %q: got %d want %d: %s", tc.addr, tc.host, res.Code, tc.status, res.Body.String())
		}
	}
}

func TestAllowedHostsEnv(t *testing.T) {
	a, _ := testApp(t)
	check := func(h http.Handler, host string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "http://placeholder/api/health", nil)
		req.Host = host
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("host %q: got %d want %d: %s", host, res.Code, want, res.Body.String())
		}
	}

	// 条目可带端口，大小写不敏感、忽略尾随点；请求端口不影响匹配。
	t.Setenv("LANDECK_ALLOWED_HOSTS", "Nas.Local.:8080, panel.example.com")
	t.Setenv("HOMELABLE_ALLOWED_HOSTS", "")
	h := protectLocalAddress("0.0.0.0:8080", a.routes(nil))
	check(h, "nas.local:8080", 200)
	check(h, "NAS.LOCAL", 200)
	check(h, "nas.local.:9999", 200)
	check(h, "panel.example.com:8080", 200)
	check(h, "other.example.com:8080", 403)

	// 兼容旧变量 HOMELABLE_ALLOWED_HOSTS。
	t.Setenv("LANDECK_ALLOWED_HOSTS", "")
	t.Setenv("HOMELABLE_ALLOWED_HOSTS", "legacy.local")
	h = protectLocalAddress("0.0.0.0:8080", a.routes(nil))
	check(h, "legacy.local:8080", 200)
	check(h, "nas.local:8080", 403)

	// loopback 监听不因配置了允许主机名而放宽。
	t.Setenv("LANDECK_ALLOWED_HOSTS", "nas.local")
	h = protectLocalAddress("127.0.0.1:8080", a.routes(nil))
	check(h, "nas.local:8080", 403)
	check(h, "localhost:8080", 200)
}

func TestProbeHistoryLimitAndSnapshots(t *testing.T) {
	a, _ := testApp(t)
	s := a.store
	seedUnprobedServices(t, a, sample("web", "https://web.invalid").Service)
	previous := s.list()
	for i := range 63 {
		s.saveProbeResults(previous, []*ProbeResult{{Status: "online", LatencyMS: int64(i)}})
	}
	s.saveProbeResults(previous, []*ProbeResult{nil})
	rec, _ := s.get(previous[0].ID)
	if len(rec.ProbeHistory) != 60 || rec.Probe == nil || rec.Probe.LatencyMS != 62 {
		t.Fatalf("history length = %d, latest = %+v", len(rec.ProbeHistory), rec.Probe)
	}
	for i, result := range rec.ProbeHistory {
		if result.LatencyMS != int64(i+3) {
			t.Fatalf("history[%d] = %+v", i, result)
		}
	}
	rec.ProbeHistory[0].LatencyMS = -1
	s.list()[0].ProbeHistory[1].LatencyMS = -1
	fresh, _ := s.get(rec.ID)
	if fresh.ProbeHistory[0].LatencyMS != 3 || fresh.ProbeHistory[1].LatencyMS != 4 {
		t.Fatal("get or list exposed the history backing array")
	}

	// Even writing back a complete snapshot must not persist probe data.
	if err := s.update(func(st *state) error { st.Services[fresh.ID] = fresh; return nil }); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte(`"probe"`)) || bytes.Contains(data, []byte(`"probe_history"`)) {
		t.Fatal("probe data persisted in state.json")
	}
}

func TestProbeResultsStayInMemoryAndInvalidateSafely(t *testing.T) {
	a, dir := testApp(t)
	a.secure = mockHTTP(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	a.insecure = a.secure
	a.dialTCP = func(context.Context, string, string) (net.Conn, error) {
		conn, peer := net.Pipe()
		peer.Close()
		return conn, nil
	}
	h := a.routes(nil)
	in := sample("probe", "tcp://host.invalid:80")
	in.ProbeType = "tcp"
	created := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	path := filepath.Join(dir, "state.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	a.tasks.Wait()
	res := request(t, h, "GET", "/api/services", nil, 200)
	updated := readJSON[[]Service](t, res)[0]
	if !bytes.Contains(res.Body.Bytes(), []byte(`"probe_history":`)) || updated.Probe == nil || updated.Probe.Status != "online" ||
		len(updated.ProbeHistory) != 1 || updated.ProbeHistory[0] != *updated.Probe {
		t.Fatalf("probe or history missing from API: %+v", updated)
	}
	endpoint := "/api/services/" + created.ID
	got := readJSON[Service](t, request(t, h, "GET", endpoint, nil, 200))
	if got.Probe == nil || len(got.ProbeHistory) != 1 || got.ProbeHistory[0] != *updated.Probe {
		t.Fatal("single-service API omitted probe or history")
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
		t.Fatal("save-time probe rewrote state.json")
	}

	stale, _ := a.store.get(created.ID)
	in.Name = "renamed"
	in.ProbeHistory = []ProbeResult{{Status: "offline"}}
	request(t, h, "PUT", endpoint, in, 200)
	a.store.saveProbeResults([]record{stale}, []*ProbeResult{{Status: "offline"}})
	current, _ := a.store.get(created.ID)
	if current.Probe != stale.Probe || len(current.ProbeHistory) != 1 || current.ProbeHistory[0] != *stale.Probe {
		t.Fatal("rename, client data or stale revision changed cached results")
	}
	for _, field := range []string{"url", "probe_type", "insecure_skip_verify"} {
		rec, _ := a.store.get(created.ID)
		a.store.saveProbeResults([]record{rec}, []*ProbeResult{{Status: "online", CheckedAt: time.Now().UTC()}})
		switch field {
		case "url":
			in.URL = "https://other.invalid:81"
		case "probe_type":
			in.ProbeType = "http"
		case "insecure_skip_verify":
			in.Insecure = true
		}
		current := readJSON[Service](t, request(t, h, "PUT", endpoint, in, 200))
		a.tasks.Wait()
		if current.Probe != nil || current.ProbeHistory != nil {
			t.Fatalf("probe or history remained after %s change", field)
		}
	}
	a.store.saveProbeResults(a.store.list(), []*ProbeResult{{Status: "online"}})
	request(t, h, "DELETE", endpoint, nil, 204)
	if len(a.store.probes) != 0 || len(a.store.probeHistory) != 0 {
		t.Fatal("deleted service left probe data in memory")
	}
}

func TestAppendAuditCapsAndCompletes(t *testing.T) {
	st := state{}
	for i := range maxAuditEntries + 2 {
		st.appendAudit(Audit{ID: fmt.Sprint(i), Result: "pending"})
	}
	if len(st.Audit) != maxAuditEntries || st.Audit[0].ID != "2" || st.Audit[len(st.Audit)-1].ID != fmt.Sprint(maxAuditEntries+1) {
		t.Fatalf("audit cap/order: %d, %q..%q", len(st.Audit), st.Audit[0].ID, st.Audit[len(st.Audit)-1].ID)
	}
	a, _ := testApp(t)
	if err := a.store.addAudit(Audit{ID: "target", Result: "pending"}); err != nil {
		t.Fatal(err)
	}
	if err := a.store.completeAudit("target", "done"); err != nil {
		t.Fatal(err)
	}
	a.store.mu.RLock()
	got := a.store.state.Audit[0].Result
	a.store.mu.RUnlock()
	if got != "done" {
		t.Fatalf("completeAudit result = %q", got)
	}
}

func TestLoadLegacyPersistedProbeIntoMemory(t *testing.T) {
	dir := t.TempDir()
	checked := time.Now().UTC().Truncate(time.Second)
	legacy := fmt.Sprintf(`{"services":{"id":{"id":"id","name":"legacy","group":"","url":"http://example.invalid","probe_type":"http","adapter_type":"none","revision":"rev","probe":{"status":"online","checked_at":%q}}},"groups":[],"locks":{}}`, checked.Format(time.RFC3339))
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "master.key"), make([]byte, 32), 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	rec, ok := s.get("id")
	if !ok || rec.Probe == nil || rec.Probe.Status != "online" {
		t.Fatalf("legacy probe not loaded: %+v", rec)
	}
	if s.state.Services["id"].Probe != nil {
		t.Fatal("legacy probe remained in persisted state")
	}
}
