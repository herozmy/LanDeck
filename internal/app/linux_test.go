package app

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type linuxMock struct {
	dialed, auth, reads atomic.Int32
	low, partial        atomic.Bool
	mu                  sync.Mutex
	commands            []string
	resized             chan [2]uint32
	closed              chan struct{}
	key                 string
}

func linuxFixture(t *testing.T) (*app, *linuxMock, serviceInput) {
	t.Helper()
	a, _ := testApp(t)
	a.dialTCP = func(_ context.Context, _, address string) (net.Conn, error) {
		if address != "server.invalid:22" {
			t.Errorf("unexpected Linux probe address: %s", address)
		}
		c, s := net.Pipe()
		_ = s.Close()
		return c, nil
	}
	m := &linuxMock{resized: make(chan [2]uint32, 1), closed: make(chan struct{}, 1)}
	_, host, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(host)
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ssh.NewPublicKey(key.Public())
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKeyWithPassphrase(key, "test", []byte("linux-passphrase"))
	if err != nil {
		t.Fatal(err)
	}
	m.key = string(pem.EncodeToMemory(block))
	config := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			m.auth.Add(1)
			if (c.User() == "operator" || c.User() == "root") && string(pass) == "linux-password" {
				return nil, nil
			}
			return nil, errors.New("拒绝")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
			m.auth.Add(1)
			if c.User() == "operator" && bytes.Equal(k.Marshal(), pub.Marshal()) {
				return nil, nil
			}
			return nil, errors.New("拒绝")
		},
	}
	config.AddHostKey(signer)
	var wg sync.WaitGroup
	t.Cleanup(wg.Wait)
	a.dialSSH = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "server.invalid:22" || network != "tcp" {
			t.Errorf("意外的地址 %s", address)
		}
		m.dialed.Add(1)
		// SSH peers both write the version first. Two in-memory relays buffer each direction.
		c, left := net.Pipe()
		right, s := net.Pipe()
		wg.Go(func() { defer left.Close(); defer right.Close(); _, _ = io.Copy(left, right) })
		wg.Go(func() { defer left.Close(); defer right.Close(); _, _ = io.Copy(right, left) })
		wg.Go(func() {
			defer s.Close()
			conn, channels, reqs, err := ssh.NewServerConn(s, config)
			if err != nil {
				return
			}
			defer conn.Close()
			go ssh.DiscardRequests(reqs)
			for next := range channels {
				ch, requests, err := next.Accept()
				if err != nil {
					return
				}
				wg.Go(func() { m.serve(t, ch, requests) })
			}
		})
		return c, nil
	}
	return a, m, serviceInput{Service: Service{Name: "机房", URL: "ssh://server.invalid", Adapter: "linux", AuthMode: "password", HostFingerprint: ssh.FingerprintSHA256(signer.PublicKey())}, Username: "operator", Password: "linux-password"}
}

func (m *linuxMock) serve(t *testing.T, ch ssh.Channel, requests <-chan *ssh.Request) {
	defer ch.Close()
	var pty bool
	for req := range requests {
		switch req.Type {
		case "exec":
			var x struct{ Command string }
			_ = ssh.Unmarshal(req.Payload, &x)
			_ = req.Reply(true, nil)
			m.mu.Lock()
			m.commands = append(m.commands, x.Command)
			m.mu.Unlock()
			switch {
			case strings.Contains(x.Command, "section info"):
				fmt.Fprint(ch, "__LANDECK_info__\nnode1\n6.1.2\nx86_64\n\"Debian 12\"\n__LANDECK_available__\nyes\n")
				if strings.Contains(x.Command, "/proc/stat") {
					m.dashboard(ch)
				}
			case strings.HasPrefix(x.Command, "journalctl "), strings.HasPrefix(x.Command, "docker logs "):
				fmt.Fprint(ch, "日志正常 linux-password\n")
			}
			_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
			return
		case "pty-req":
			pty = bytes.Contains(req.Payload, []byte("xterm-256color"))
			_ = req.Reply(pty, nil)
		case "shell":
			if !pty {
				t.Error("未配置 PTY")
			}
			_ = req.Reply(pty, nil)
			_, _ = io.WriteString(ch, "ready")
			go func() { _, _ = io.Copy(ch, ch); m.closed <- struct{}{} }()
		case "window-change":
			var size struct{ Cols, Rows, X, Y uint32 }
			_ = ssh.Unmarshal(req.Payload, &size)
			m.resized <- [2]uint32{size.Cols, size.Rows}
		default:
			_ = req.Reply(false, nil)
		}
	}
}
func (m *linuxMock) dashboard(w io.Writer) {
	n := m.reads.Add(1)
	free, used := 5, 91
	if m.low.Load() {
		free, used = 85, 15
	}
	fmt.Fprintf(w, `__LANDECK_stat__
cpu  %d 0 0 %d 0 0 0 0 0 0
cpu0 10 0 0 10
cpu1 10 0 0 10
__LANDECK_memory__
MemTotal: 100 kB
MemAvailable: %d kB
SwapTotal: 64 kB
SwapFree: 32 kB
__LANDECK_disks__
Filesystem Type 1-blocks Used Available Capacity Mounted on
/dev/sda1 ext4 100 %d 9 91%% /
/dev/sdb1 xfs 100 23 77 23%% /my files
tmpfs tmpfs 100 90 10 90%% /run
overlay overlay 100 90 10 90%% /docker
__LANDECK_uptime__
1324.74 365.4
__LANDECK_load__
0.1 0.2 0.3 2/123 45
__LANDECK_network__
lo: 20 0 0 0 0 0 0 0 30
eth0: %d 1 0 0 0 0 0 0 %d 1 0 0 0 0 0 0
__LANDECK_systemd__
sshd.service loaded active running OpenSSH Server
__LANDECK_docker__
abc123	web	nginx:alpine	running	Up 3 hours
__LANDECK_processes__
42 root 7.5 1.4 128 worker
__LANDECK_ports__
tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=42,fd=3))
udp UNCONN 0 0 [::]:53 [::]:*
`, 95*n, 5*n, free, used, 100*n, 200*n)
	if m.partial.Load() {
		fmt.Fprint(w, "__LANDECK_no_systemd__\n__LANDECK_no_ports__\n")
	}
}

func TestLinuxAuthAndConfiguration(t *testing.T) {
	a, m, in := linuxFixture(t)
	h := a.routes(nil)
	pin := in.HostFingerprint
	in.HostFingerprint = ""
	test := func(status int) string { return request(t, h, "POST", "/api/linux/test", in, status).Body.String() }
	if body := test(502); !strings.Contains(body, pin) || m.auth.Load() != 0 {
		t.Fatal("未知指纹时未在认证前拦截")
	}
	in.Insecure = true
	if body := test(200); !strings.Contains(body, pin) || !strings.Contains(body, "Debian 12") || !strings.Contains(body, `"docker":true`) {
		t.Fatal(body)
	}
	in.HostFingerprint = "SHA256:" + strings.Repeat("A", 43)
	before := m.auth.Load()
	test(502)
	if m.auth.Load() != before {
		t.Fatal("显式指纹不匹配仍发送了凭证")
	}
	in.Insecure = false
	in.HostFingerprint = pin
	in.Password = "wrong-secret"
	if strings.Contains(test(502), in.Password) {
		t.Fatal("错误泄露密码")
	}
	in.AuthMode = ""
	in.Password = m.key
	in.Passphrase = "bad"
	test(400)
	in.Passphrase = "linux-passphrase"
	test(200)
	saved := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	if saved.AuthMode != "ssh_key" || saved.ProbeType != "tcp" || saved.HostFingerprint != pin {
		t.Fatal(saved)
	}
	rec, _ := a.store.get(saved.ID)
	c, err := a.store.decrypt(rec)
	if err != nil || c.Secret != m.key || c.Passphrase != in.Passphrase {
		t.Fatal("私钥或口令不正确")
	}
	rec.HostFingerprint = ""
	if _, err := a.store.decrypt(rec); err == nil {
		t.Fatal("更换指纹后仍可解密")
	}
	raw, _ := os.ReadFile(a.store.path)
	if bytes.Contains(raw, []byte("PRIVATE KEY")) || bytes.Contains(raw, []byte(in.Passphrase)) {
		t.Fatal("凭证未加密")
	}
	in.ID = saved.ID
	in.Password = ""
	in.Username = ""
	in.Passphrase = ""
	test(200)
	in.Insecure = true
	test(400)
	in.Insecure = false
	in.HostFingerprint = ""
	test(400)
	in.HostFingerprint = pin
	for _, addr := range []string{"http://example.org", "ssh://u@host", "ssh://host/", "ssh://host?", "ssh://host#x", "ssh://host:0", "ssh://host:65536", "ssh://host:022", "ssh://host:"} {
		if _, ok := sshAddress(addr); ok {
			t.Error(addr)
		}
	}
	if v, ok := sshAddress("ssh://[::1]:2222"); !ok || v != "[::1]:2222" {
		t.Fatal(v)
	}
	for _, mutate := range []func(*Service){func(s *Service) { s.ExternalURL = "ssh://server" }, func(s *Service) { s.ProbeType = "http" }, func(s *Service) { s.AuthMode = "ticket" }, func(s *Service) { s.HostFingerprint = "SHA256:bad" }} {
		s := saved
		mutate(&s)
		if _, err := prepareServiceConfig(s, s.ID, record{}); err == nil {
			t.Error("无效的 Linux 配置")
		}
	}
	a.tasks.Wait()
	if rec, _ := a.store.get(saved.ID); rec.Probe == nil || rec.Probe.Status != "online" {
		t.Fatal("SSH 默认端口")
	}
}

func TestLinuxDashboardAndResources(t *testing.T) {
	a, m, in := linuxFixture(t)
	h := a.routes(nil)
	enableResourceNotifications(t, a)
	saved := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	rec, _ := a.store.get(saved.ID)
	path := "/api/services/" + saved.ID
	dash := func() linuxDashboard {
		return readJSON[linuxDashboard](t, request(t, h, "GET", path+"/linux/dashboard", nil, 200))
	}
	before, _ := os.Stat(a.store.path)
	d := dash()
	host := d.Host
	if host.Hostname != "node1" || host.OS != "Debian 12" || host.Kernel != "6.1.2" || host.Arch != "x86_64" || host.CPUCores != 2 || host.CPUPercent != nil || host.Uptime != 1324 || !slices.Equal(host.Loadavg, []float64{.1, .2, .3}) || host.Memory != (systemUsage{95 * 1024, 100 * 1024}) || host.Swap.Used != 32*1024 {
		t.Fatalf("主机 %+v", host)
	}
	if len(d.Disks) != 2 || d.Disks[1].Mount != "/my files" || len(d.Interfaces) != 1 || len(d.Systemd) != 1 || d.Systemd[0].Description != "OpenSSH Server" || !d.Docker.Available || len(d.Docker.Containers) != 1 || d.Docker.Containers[0].Name != "web" || len(d.Processes) != 1 || d.Processes[0].RSS != 128*1024 || len(d.Ports) != 2 || d.Ports[0].PID != 42 || d.Ports[1].Local != "[::]:53" || len(d.Warnings) != 0 {
		t.Fatalf("解析 %+v", d)
	}
	m.partial.Store(true)
	d = dash()
	if d.Host.CPUPercent == nil || *d.Host.CPUPercent != 95 || d.Interfaces[0].RXRate <= 0 || d.Interfaces[0].TXRate != 2*d.Interfaces[0].RXRate || len(d.Warnings) != 2 || m.dialed.Load() != 2 {
		t.Fatalf("差值或降级 %+v", d)
	}
	cfg := a.store.state.Telegram
	metrics := a.collectResourceMetrics(t.Context(), rec, cfg)
	if len(metrics) != 4 || metrics[0].value != 95 || metrics[1].value != 95 || metrics[2].key != "mount//:storage" || metrics[3].key != "mount//my files:storage" {
		t.Fatal(metrics)
	}
	var messages atomic.Int32
	a.telegramHTTP = mockHTTP(func(w http.ResponseWriter, r *http.Request) { messages.Add(1); fmt.Fprint(w, `{"ok":true}`) })
	check := func() { a.checkResourcesOnce(t.Context()); a.tasks.Wait() }
	check()
	after, _ := os.Stat(a.store.path)
	if !os.SameFile(before, after) || messages.Load() != 0 {
		t.Fatal("常规采样写盘或提前通知")
	}
	check()
	check()
	if messages.Load() != 3 {
		t.Fatalf("应各告警一次，收到 %d", messages.Load())
	}
	m.low.Store(true)
	check()
	if messages.Load() != 5 {
		t.Fatalf("内存、磁盘恢复未触发，收到 %d", messages.Load())
	}
	request(t, h, "PUT", path, saved, 200)
	if len(a.linuxSamples) != 0 {
		t.Fatal("编辑未清理样本")
	}
	dash()
	request(t, h, "DELETE", path, nil, 204)
	if len(a.linuxSamples) != 0 {
		t.Fatal("删除未清理样本")
	}
}

func TestLinuxControlLocksAndBackup(t *testing.T) {
	a, m, in := linuxFixture(t)
	h := a.routes(nil)
	save := func() Service { return readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201)) }
	s := save()
	in.URL += "\u003a22"
	peer := save()
	base := "/api/services/" + s.ID + "/linux/"
	other := "/api/services/" + peer.ID + "/linux/"
	post := func(p string, body any, status int) { t.Helper(); request(t, h, "POST", p, body, status) }
	for _, obj := range []struct{ scope, target, path, action string }{{"systemd", "sshd.service", "systemd/sshd.service/action", "restart"}, {"docker", "abc123", "docker/abc123/action", "stop"}, {"host", "", "power", "reboot"}} {
		lock := func(locked, confirmed bool, status int) {
			request(t, h, "PUT", base+"lock", map[string]any{"scope": obj.scope, "target": obj.target, "locked": locked, "confirmed": confirmed}, status)
		}
		post(base+obj.path, linuxAction{obj.action, false}, 400)
		post(base+obj.path, linuxAction{"bad", true}, 400)
		lock(true, false, 200)
		dials := m.dialed.Load()
		post(other+obj.path, linuxAction{obj.action, true}, 409)
		if dials != m.dialed.Load() {
			t.Fatal("锁定后访问了上游")
		}
		backup := a.store.configBackup()
		if len(backup.Locks) != 1 || !strings.HasPrefix(backup.Locks[0], "v2/linux/") || backup.Services[0].HostFingerprint != s.HostFingerprint {
			t.Fatal(backup.Locks)
		}
		if _, err := (&configImportRequest{Config: backup}).validate(); err != nil {
			t.Fatal(err)
		}
		lock(false, false, 400)
		lock(false, true, 200)
		post(other+obj.path, linuxAction{obj.action, true}, 200)
	}
	for _, path := range []string{"systemd/-x/action", "systemd/a%3Bb/action", "docker/-x/action", "docker/a%24b/action", "docker/a%2Fb/action"} {
		post(base+path, linuxAction{"start", true}, 400)
	}
	for _, path := range []string{"systemd/sshd.service/logs?lines=9", "systemd/sshd.service/logs?lines=501", "docker/web/logs?lines=1001", "docker/web/logs?lines=bad", "docker/web/logs?lines=12&lines=40"} {
		request(t, h, "GET", base+path, nil, 400)
	}
	for _, path := range []string{"systemd/sshd.service/logs?lines=500", "docker/web/logs"} {
		body := request(t, h, "GET", base+path, nil, 200).Body.String()
		if !strings.Contains(body, "日志正常") || strings.Contains(body, in.Password) {
			t.Fatal("日志脱敏错误")
		}
	}
	for _, pid := range []string{"-1", "0", "1", "2%3Bbad", "2147483648"} {
		post(base+"processes/"+pid+"/signal", map[string]any{"signal": "KILL", "confirmed": true}, 400)
	}
	for _, signal := range []string{"INT", "TERM", "KILL"} {
		post(base+"processes/42/signal", map[string]any{"signal": signal, "confirmed": signal == "INT"}, 400)
	}
	post(base+"processes/42/signal", map[string]any{"signal": "TERM", "confirmed": true}, 200)
	post(base+"power", linuxAction{"poweroff", true}, 200)
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, expected := range []string{"sudo -n systemctl 'restart' 'sshd.service'", "sudo -n docker 'stop' 'abc123'", "sudo -n systemctl 'reboot'", "sudo -n kill -s 'TERM' '42'", "sudo -n systemctl 'poweroff'"} {
		if !slices.Contains(m.commands, expected) {
			t.Error(expected)
		}
	}
	logs := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
	for _, action := range []string{"systemd_restart", "docker_stop", "process_signal", "poweroff", "reboot", "lock", "unlock"} {
		if !slices.ContainsFunc(logs, func(e Audit) bool { return e.Action == action && e.Result != "发起" }) {
			t.Error(action)
		}
	}
}

type linuxHijack struct {
	*httptest.ResponseRecorder
	conn net.Conn
}

func (w linuxHijack) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

func linuxTerminalRequest(path string) *http.Request {
	req := httptest.NewRequest("GET", path, nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	req.Header.Set("Sec-WebSocket-Version", "13")
	return req
}

func TestTerminalHandshake(t *testing.T) {
	const httpOrigin, httpsOrigin = "http://localhost:8080", "https://localhost:8080"
	for _, tc := range []struct {
		name, base string
		origins    []string
		allowed    bool
	}{
		{"direct HTTP", httpOrigin, []string{httpOrigin}, true},
		{"direct HTTPS", httpsOrigin, []string{httpsOrigin}, true},
		{"HTTPS proxy", httpOrigin, []string{"https://LOCALHOST:8080"}, true},
		{"HTTP origin over TLS", httpsOrigin, []string{httpOrigin}, false},
		{"other host", httpOrigin, []string{"https://other.invalid:8080"}, false},
		{"other port", httpOrigin, []string{"https://localhost"}, false},
		{"invalid scheme", httpOrigin, []string{"ftp://localhost:8080"}, false},
		{"malformed", httpOrigin, []string{"https://["}, false},
		{"missing", httpOrigin, nil, false},
		{"duplicate", httpOrigin, []string{httpOrigin, httpOrigin}, false},
		{"userinfo", httpOrigin, []string{"http://user@localhost:8080"}, false},
		{"path", httpOrigin, []string{httpOrigin + "/path"}, false},
		{"query", httpOrigin, []string{httpOrigin + "?x"}, false},
		{"fragment", httpOrigin, []string{httpOrigin + "#x"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := linuxTerminalRequest(tc.base + "/terminal")
			for _, origin := range tc.origins {
				req.Header.Add("Origin", origin)
			}
			res := httptest.NewRecorder()
			if ok := terminalHandshake(res, req); ok != tc.allowed || (!ok && res.Code != http.StatusForbidden) {
				t.Fatalf("handshake allowed=%v, status=%d", ok, res.Code)
			}
		})
	}
}

func TestLinuxTerminal(t *testing.T) {
	a, m, in := linuxFixture(t)
	h := a.routes(nil)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	req := linuxTerminalRequest("http://localhost:8080/api/services/" + s.ID + "/linux/terminal")
	for _, origin := range []string{"", "ftp://localhost:8080", "http://evil.invalid", "http://localhost"} {
		req.Header.Set("Origin", origin)
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != 403 || m.dialed.Load() != 0 {
			t.Fatal(origin, res.Code)
		}
	}
	req.Header.Set("Origin", "https://localhost:8080")
	client, server := net.Pipe()
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(6 * time.Second))
	done := make(chan struct{})
	go func() { defer close(done); h.ServeHTTP(linuxHijack{httptest.NewRecorder(), server}, req) }()
	ws := &fnosSocket{Conn: client, reader: bufio.NewReader(client)}
	res, err := http.ReadResponse(ws.reader, req)
	if err != nil || res.StatusCode != 101 || res.Header.Get("Sec-WebSocket-Accept") != wsAccept(req.Header.Get("Sec-WebSocket-Key")) {
		t.Fatal("升级失败", err)
	}
	read := func(want string) {
		t.Helper()
		p, err := ws.readMessageLimit(1024, true)
		if err != nil || string(p) != want {
			t.Fatalf("PTY %q %v", p, err)
		}
	}
	read("ready")
	if err := ws.writeFrame(1, []byte(`{"type":"resize","cols":92,"rows":22}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case size := <-m.resized:
		if size != [2]uint32{92, 22} {
			t.Fatal(size)
		}
	case <-time.After(time.Second):
		t.Fatal("resize 未转发")
	}
	for _, op := range []byte{1, 2} {
		if err := ws.writeFrame(op, []byte("echo 测试\r")); err != nil {
			t.Fatal(err)
		}
		read("echo 测试\r")
	}
	if err := ws.writeFrame(8, []byte{3, 232}); err != nil {
		t.Fatal(err)
	}
	if _, err := ws.readMessageLimit(1024, true); !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	for _, ch := range []chan struct{}{done, m.closed} {
		select {
		case <-ch:
		case <-time.After(time.Second):
			t.Fatal("终端未关闭")
		}
	}
	logs := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
	if len(logs) != 1 || logs[0].Action != "terminal_open" || logs[0].Result != "终端已关闭" {
		t.Fatal(logs)
	}
}
