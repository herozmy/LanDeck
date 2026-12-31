package app

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

var mockDockerID = strings.Repeat("a", 64)

func fnosSample(address string) serviceInput {
	in := sample("飞牛 NAS", address)
	in.ProbeType = "none"
	in.Adapter, in.Username, in.Password = "fnos", "nas-admin", "nas-password +&="
	return in
}

func readMockClientFrame(r *bufio.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	if hdr[0]&0x80 == 0 || hdr[1]&0x80 == 0 {
		return 0, nil, fmt.Errorf("expected final masked frame")
	}
	n := uint64(hdr[1] & 127)
	switch n {
	case 126:
		var size uint16
		if err := binary.Read(r, binary.BigEndian, &size); err != nil {
			return 0, nil, err
		}
		n = uint64(size)
	case 127:
		if err := binary.Read(r, binary.BigEndian, &n); err != nil {
			return 0, nil, err
		}
	}
	if n > 65536 {
		return 0, nil, fmt.Errorf("oversized request")
	}
	var mask [4]byte
	if _, err := io.ReadFull(r, mask[:]); err != nil {
		return 0, nil, err
	}
	body := make([]byte, int(n))
	if _, err := io.ReadFull(r, body); err != nil {
		return 0, nil, err
	}
	for i := range body {
		body[i] ^= mask[i%4]
	}
	return hdr[0] & 15, body, nil
}

func mockServerFrame(w io.Writer, header byte, body []byte) error {
	frame := []byte{header}
	if len(body) < 126 {
		frame = append(frame, byte(len(body)))
	} else {
		frame = binary.BigEndian.AppendUint16(append(frame, 126), uint16(len(body)))
	}
	_, err := w.Write(append(frame, body...))
	return err
}

func mockFNOSHandshake(r *bufio.Reader, conn net.Conn, valid bool) (*http.Request, error) {
	req, err := http.ReadRequest(r)
	if err != nil {
		return nil, err
	}
	key := req.Header.Get("Sec-WebSocket-Key")
	if req.URL.RequestURI() != "/websocket?type=main" || req.Method != "GET" || key == "" ||
		req.Header.Get("Connection") != "Upgrade" || req.Header.Get("Sec-WebSocket-Version") != "13" {
		return nil, fmt.Errorf("bad handshake: %s", req.URL)
	}
	h := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	accept := base64.StdEncoding.EncodeToString(h[:])
	if !valid {
		accept = "incorrect"
	}
	_, err = fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	return req, err
}

type mockFNOS struct {
	key   *rsa.PrivateKey
	mu    sync.Mutex
	seen  []string
	pulls []string
	rpc   func(string, map[string]any) []map[string]any
}

func (m *mockFNOS) serve(conn net.Conn) error {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	r := bufio.NewReader(conn)
	if _, err := mockFNOSHandshake(r, conn, true); err != nil {
		return err
	}
	secret := []byte("signing key from fake fnOS")
	signed := false
	for {
		op, body, err := readMockClientFrame(r)
		if err != nil || op == 8 {
			return err
		}
		var args map[string]any
		var block cipher.Block
		var iv []byte
		if body[0] == '{' {
			if err := json.Unmarshal(body, &args); err != nil {
				return err
			}
			if args["req"] == "encrypted" {
				var wrapped struct{ RSA, IV, AES []byte }
				if err := json.Unmarshal(body, &wrapped); err != nil {
					return err
				}
				key, err := rsa.DecryptPKCS1v15(rand.Reader, m.key, wrapped.RSA)
				if err != nil || len(key) != 32 || len(wrapped.IV) != 16 {
					return fmt.Errorf("invalid encrypted auth envelope: %v", err)
				}
				block, _ = aes.NewCipher(key)
				iv = wrapped.IV
				cipher.NewCBCDecrypter(block, iv).CryptBlocks(wrapped.AES, wrapped.AES)
				padding := int(wrapped.AES[len(wrapped.AES)-1])
				args = nil
				if err := json.Unmarshal(wrapped.AES[:len(wrapped.AES)-padding], &args); err != nil {
					return err
				}
			}
		} else {
			const signatureLen = 44
			if op != 1 || len(body) <= signatureLen {
				return fmt.Errorf("invalid signed frame")
			}
			mac := hmac.New(sha256.New, secret)
			mac.Write(body[signatureLen:])
			if string(body[:signatureLen]) != base64.StdEncoding.EncodeToString(mac.Sum(nil)) {
				return fmt.Errorf("signature mismatch")
			}
			if err := json.Unmarshal(body[signatureLen:], &args); err != nil {
				return err
			}
			signed = true
		}
		method, _ := args["req"].(string)
		id, _ := args["reqid"].(string)
		if id == "" || (method != "util.crypto.getRSAPub" && block == nil && !signed) {
			return fmt.Errorf("missing request ID or auth for %s", method)
		}
		m.mu.Lock()
		m.seen = append(m.seen, method)
		m.mu.Unlock()
		if m.rpc != nil {
			if responses := m.rpc(method, args); responses != nil {
				for _, response := range responses {
					response["reqid"] = id
					body, err := json.Marshal(response)
					if err != nil {
						return err
					}
					if err := mockServerFrame(conn, 0x81, body); err != nil {
						return err
					}
				}
				continue
			}
		}
		var fields string
		status := `,"result":"succ"`
		switch method {
		case "util.crypto.getRSAPub":
			pub := pem.EncodeToMemory(&pem.Block{Type: "RSA PUBLIC KEY", Bytes: x509.MarshalPKCS1PublicKey(&m.key.PublicKey)})
			fields = fmt.Sprintf(`"pub":%q,"si":"session"`, pub)
		case "user.login":
			if args["si"] != "session" || args["user"] != "nas-admin" || args["password"] != "nas-password +&=" ||
				args["otp"] != "012345" || args["stay"] != true {
				return fmt.Errorf("unexpected login fields")
			}
			fields = `"accessToken":"challenge","isBindTwofaSecret":true,"isTrustedDevice":false`
		case "user.2fa.loginVerify":
			if args["si"] != "session" || args["code"] != "012345" || args["accessToken"] != "challenge" {
				return fmt.Errorf("invalid OTP challenge response")
			}
			pad := aes.BlockSize - len(secret)%aes.BlockSize
			padded := append(bytes.Clone(secret), bytes.Repeat([]byte{byte(pad)}, pad)...)
			cipher.NewCBCEncrypter(block, iv).CryptBlocks(padded, padded)
			fields = fmt.Sprintf(`"token":"short-token","longToken":"long-token","secret":%q`, base64.StdEncoding.EncodeToString(padded))
		case "user.authToken":
			if args["si"] != "session" || args["main"] != true {
				return fmt.Errorf("invalid authToken request")
			}
			if args["token"] == "short-token" {
				if err := mockServerFrame(conn, 0x81, []byte(fmt.Sprintf(`{"result":"fail","errno":135168,"reqid":%q}`, id))); err != nil {
					return err
				}
				continue
			}
			if args["token"] != "new-token" {
				return fmt.Errorf("unexpected session token")
			}
			status = `,"errno":0`
		case "user.tokenLogin":
			if args["token"] != "long-token" {
				return fmt.Errorf("unexpected long token")
			}
			fields = `"token":"new-token"`
		case fnosHostMethod:
			// Unrelated events and interleaved control frames must not complete a request.
			if err := mockServerFrame(conn, 0x81, []byte(`{"result":"fail","reqid":"other"}`)); err != nil {
				return err
			}
			if err := mockServerFrame(conn, 0x89, []byte("ping")); err != nil {
				return err
			}
			op, pong, err := readMockClientFrame(r)
			if err != nil || op != 10 || string(pong) != "ping" {
				return fmt.Errorf("missing pong: %v", err)
			}
			fields = `"data":{"hostName":"nas.local","trimVersion":"1.2.1000"}`
		case "appcgi.resmon.cpu":
			status = ""
			fields = `"data":{"cpu":{"name":"Test CPU","core":"4","thread":8,"temp":[41,"55",0],"busy":{"all":"12.5"},"loadavg":{"avg1min":0.2,"avg5min":0.3,"avg15min":0.4}}}`
		case "appcgi.resmon.mem":
			fields = `"data":{"mem":{"total":"1024","used":256,"available":700}}`
		case "appcgi.sysinfo.getUptime":
			fields = `"data":{"uptime":"4200"}`
		case "stor.general":
			status = `,"errno":"0"`
			fields = `"array":[{"name":"md0","uuid":"pool-1","mountpoint":"/vol1","fssize":"4096","frsize":1024,"fstype":"ext4"}]`
		case "stor.state":
			fields = `"state":[{"uuid":"pool-1","md":[{"level":"raid1","arrayState":"active","disk":[{"name":"sda2","arrState":"faulty"}]}]}]`
		case "stor.listDisk":
			if args["noHotSpare"] != false {
				return fmt.Errorf("expected boolean noHotSpare=false to include hot spares")
			}
			// pyfnos integration tests accept a disk list without a result field.
			status = ""
			fields = `"disk":[{"name":"sda","modelName":"Example Disk","type":"HDD","size":8192},{"name":"sdb","size":16384}]`
		case "stor.diskSmart":
			status = `,"errno":0`
			switch args["disk"] {
			case "sda":
				fields = `"smart":{"smart_status":{"passed":false},"temperature":{"current":37},"power_on_time":{"hours":168}}`
			case "sdb":
				fields = `"diskStandby":1`
			default:
				return fmt.Errorf("missing disk name")
			}
		case "appcgi.dockermgr.composeList":
			fields = `"rsp":[{"Name":"test","ConfigFiles":"vol1/1000/test/docker-compose.yml","Status":"created","Containers":{"running":0,"total":1}}]`
		case "file.download":
			fields = `"download":[{"uri":"/compose-source"}]`
		case "file.checkUpload":
			if args["overwrite"] != float64(1) {
				return fmt.Errorf("expected replacement")
			}
		case "appcgi.dockermgr.composeBuild", "appcgi.dockermgr.composeStart", "appcgi.dockermgr.composeStop", "appcgi.dockermgr.composeRestart":
			if args["project_name"] != "test" {
				return fmt.Errorf("unexpected project")
			}
			if err := mockServerFrame(conn, 0x81, fmt.Appendf(nil, `{"reqid":%q,"rsp":["pulling image"]}`, id)); err != nil {
				return err
			}
			if method == "appcgi.dockermgr.composeBuild" {
				fields = `"rsp":["container started"]`
			} else {
				fields = `"rsp":["project operation complete"]`
			}
		case "appcgi.dockermgr.imageList", "appcgi.dockermgr.imageDownloadList":
			fields = `"rsp":[]`
		case "appcgi.dockermgr.imagePull":
			if args["retry"] != false || args["fromImage"] == nil || args["tag"] == nil {
				return fmt.Errorf("unexpected image pull arguments: %#v", args)
			}
			m.mu.Lock()
			m.pulls = append(m.pulls, fmt.Sprint(args["fromImage"])+":"+fmt.Sprint(args["tag"]))
			m.mu.Unlock()
		case "appcgi.dockermgr.containerList":
			if args["all"] != true {
				return fmt.Errorf("expected all containers")
			}
			fields = fmt.Sprintf(`"rsp":[{"Id":%q,"Names":["/web"],"Image":"web:1","State":"running","Status":"Up 2 hours","Project":"test"}]`, mockDockerID)
		case "appcgi.dockermgr.containerStart", "appcgi.dockermgr.containerStop", "appcgi.dockermgr.containerRestart":
			if args["containerId"] != mockDockerID {
				return fmt.Errorf("incorrect container ID")
			}
		default:
			return fmt.Errorf("unexpected RPC: %s", method)
		}
		out := fmt.Appendf(nil, `{"reqid":%q%s`, id, status)
		if fields != "" {
			out = append(out, ',')
			out = append(out, fields...)
		}
		out = append(out, '}')
		if method == fnosHostMethod {
			mid := len(out) / 2
			if err := mockServerFrame(conn, 1, out[:mid]); err != nil {
				return err
			}
			out = out[mid:]
			op = 0x80
		} else {
			op = 0x81
		}
		if err := mockServerFrame(conn, op, out); err != nil {
			return err
		}
	}
}

func mockFNOSDial(t *testing.T, mock *mockFNOS) (string, fnosDial) {
	t.Helper()
	var wg sync.WaitGroup
	t.Cleanup(wg.Wait)
	serve := func(server net.Conn) {
		defer wg.Done()
		if err := mock.serve(server); err != nil {
			t.Error(err)
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err == nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				server, err := listener.Accept()
				if err != nil {
					return
				}
				wg.Add(1)
				go serve(server)
			}
		}()
		t.Cleanup(func() { _ = listener.Close() })
		return "http://" + listener.Addr().String(), (&net.Dialer{}).DialContext
	}
	t.Logf("loopback bind unavailable, using a local in-memory WebSocket server: %v", err)
	return "http://fnos.invalid:5666", func(ctx context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" || address != "fnos.invalid:5666" {
			t.Errorf("incorrect dial target: %s %s", network, address)
		}
		client, server := net.Pipe()
		wg.Add(1)
		go serve(server)
		return client, nil
	}
}

func TestFNOSDashboardAndControl(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockFNOS{key: key}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	in := fnosSample(address)
	in.OTP = "012345"
	test := readJSON[fnosHost](t, request(t, h, "POST", "/api/fnos/test", in, 200))
	if test.Hostname != "nas.local" || test.Version != "1.2.1000" {
		t.Fatalf("test response: %+v", test)
	}
	res := request(t, h, "POST", "/api/services", in, 201)
	service := readJSON[Service](t, res)
	base := "/api/services/" + service.ID
	state, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{in.Username, in.Password, in.OTP, "long-token", "short-token"} {
		if strings.Contains(res.Body.String(), secret) || bytes.Contains(state, []byte(secret)) {
			t.Fatal("credential or session leaked")
		}
	}
	rec, _ := a.store.get(service.ID)
	creds, err := a.store.decrypt(rec)
	if err != nil || creds != (credential{Identity: in.Username, Secret: in.Password, OTP: in.OTP}) ||
		!service.HasCredential || service.AuthMode != "password" || service.URL != address {
		t.Fatal("failed to save and decrypt fnOS credential")
	}
	in.Username, in.Password, in.OTP = "", "", ""
	request(t, h, "PUT", base, in, 200)
	retained, _ := a.store.get(service.ID)
	if !bytes.Equal(rec.Credential, retained.Credential) {
		t.Fatal("blank credential edit replaced saved ciphertext")
	}
	dash := func() fnosDashboard {
		return readJSON[fnosDashboard](t, request(t, h, "GET", base+"/fnos/dashboard", nil, 200))
	}
	data := dash()
	host := data.Host
	if host.CPUCores != 4 || host.CPUUsage == nil || *host.CPUUsage != .125 || host.CPUTemp == nil || *host.CPUTemp != 55 ||
		!slices.Equal(host.Loadavg, []float64{.2, .3, .4}) || host.UptimeSeconds == nil || *host.UptimeSeconds != 4200 ||
		host.Memory != (systemUsage{Used: 256, Total: 1024}) || len(data.Warnings) != 0 {
		t.Fatalf("host or warnings: %+v %v", host, data.Warnings)
	}
	if len(data.Pools) != 1 || data.Pools[0].Name != "/vol1" || data.Pools[0].Used != 3072 ||
		data.Pools[0].RAID != "raid1" || data.Pools[0].Status != "degraded" {
		t.Fatalf("pools: %+v", data.Pools)
	}
	if len(data.Disks) != 2 || data.Disks[0].SMART != "failed" || data.Disks[0].Pool != "/vol1" ||
		data.Disks[0].Temp == nil || *data.Disks[0].Temp != 37 || data.Disks[0].PowerHours == nil ||
		*data.Disks[0].PowerHours != 168 || data.Disks[1].SMART != "standby" {
		t.Fatalf("disks: %+v", data.Disks)
	}
	if len(data.Containers) != 1 || data.Containers[0].Name != "web" || data.Containers[0].State != "running" || data.Containers[0].Locked {
		t.Fatalf("containers: %+v", data.Containers)
	}
	container := base + "/fnos/containers/" + mockDockerID
	power := func(action string, confirmed bool, status int) {
		request(t, h, "POST", container+"/power", map[string]any{"action": action, "confirmed": confirmed}, status)
	}
	request(t, h, "PUT", container+"/lock", map[string]bool{"locked": true}, 200)
	if !dash().Containers[0].Locked {
		t.Fatal("dashboard did not report core lock")
	}
	power("stop", true, 409)
	power("restart", true, 409)
	request(t, h, "POST", base+"/fnos/containers/aaaaaaaaaaaa/power", map[string]any{"action": "stop", "confirmed": true}, 400)
	power("start", false, 409)
	request(t, h, "PUT", container+"/lock", map[string]bool{"locked": false}, 400)
	request(t, h, "PUT", container+"/lock", map[string]bool{"locked": false, "confirmed": true}, 200)
	power("restart", false, 400)
	power("restart", true, 202)
	power("stop", true, 202)
	mock.mu.Lock()
	seen := slices.Clone(mock.seen)
	mock.mu.Unlock()
	for _, method := range []string{"user.login", "user.2fa.loginVerify", "user.tokenLogin",
		fnosPowerMethods["restart"], fnosPowerMethods["stop"]} {
		if count := len(slices.DeleteFunc(slices.Clone(seen), func(value string) bool { return value != method })); count != 1 {
			t.Errorf("%s called %d times", method, count)
		}
	}
	audit := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit?service_id="+service.ID, nil, 200))
	if len(audit) != 8 || audit[0].Action != "stop" || audit[0].Result != "飞牛已受理" ||
		audit[5].Result != "核心锁定已拦截" || audit[6].Result != "核心锁定已拦截" {
		t.Fatalf("audit: %+v", audit)
	}
	in.URL = "http://another.invalid:5666"
	request(t, h, "PUT", base, in, 400)
	in = fnosSample(address)
	in.OTP = "abc123"
	request(t, h, "POST", "/api/services", in, 400)
}

func TestFNOSWebSocketTransport(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	t.Run("reject invalid upgrade", func(t *testing.T) {
		dial := func(context.Context, string, string) (net.Conn, error) {
			c, s := net.Pipe()
			go func() {
				defer s.Close()
				_, _ = mockFNOSHandshake(bufio.NewReader(s), s, false)
			}()
			return c, nil
		}
		ws, err := dialFNOS(ctx, "http://fnos.invalid:5666", false, dial)
		if err == nil || ws != nil {
			t.Fatal("accepted mismatched WebSocket key")
		}
	})
	t.Run("TLS validation", func(t *testing.T) {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		cert := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{"fnos.invalid"},
			NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
		der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
		if err != nil {
			t.Fatal(err)
		}
		dial := func(_ context.Context, network, address string) (net.Conn, error) {
			if network != "tcp" || address != "fnos.invalid:5667" {
				t.Errorf("TLS dial %s %s", network, address)
			}
			c, s := net.Pipe()
			go func() {
				defer s.Close()
				tc := tls.Server(s, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
				reader := bufio.NewReader(tc)
				if _, err := mockFNOSHandshake(reader, tc, true); err == nil {
					_, _, _ = readMockClientFrame(reader)
				}
			}()
			return c, nil
		}
		const address = "https://fnos.invalid:5667"
		if conn, err := dialFNOS(ctx, address, false, dial); err == nil {
			conn.close()
			t.Fatal("accepted untrusted certificate")
		}
		conn, err := dialFNOS(ctx, address, true, dial)
		if err != nil {
			t.Fatal(err)
		}
		conn.close()
	})
	t.Run("cancel blocked RPC and open a new connection", func(t *testing.T) {
		connected := make(chan struct{}, 1)
		dial := func(context.Context, string, string) (net.Conn, error) {
			c, s := net.Pipe()
			go func() {
				defer s.Close()
				reader := bufio.NewReader(s)
				if _, err := mockFNOSHandshake(reader, s, true); err == nil {
					_, _, _ = readMockClientFrame(reader)
					connected <- struct{}{}
					_, _, _ = readMockClientFrame(reader)
				}
			}()
			return c, nil
		}
		c := newFNOSClient(record{Service: Service{URL: "http://fnos.invalid:5666"}}, credential{}, dial)
		for range 2 {
			callCtx, cancel := context.WithCancel(ctx)
			go func() { <-connected; cancel() }()
			err := c.run(callCtx, func(context.Context, *fnosRPC) error { t.Error("called without authentication"); return nil })
			cancel()
			if err == nil {
				t.Fatal("request succeeded despite cancellation")
			}
		}
	})
}

func TestFNOSReplyStatus(t *testing.T) {
	tests := []struct {
		name, method, body, want string
	}{
		{"disk list without result", "stor.listDisk", `{"disk":[{"name":"sda"}]}`, ""},
		{"empty disk list with numeric zero", "stor.listDisk", `{"errno":0,"disk":[]}`, ""},
		{"disk list with string zero", "stor.listDisk", `{"errno":"0","disk":[],"err":false}`, ""},
		{"disk list missing payload", "stor.listDisk", `{"reqid":"abc"}`, "缺少成功状态或有效响应数据"},
		{"directory list without result", "file.ls", `{"files":[{"name":"1000","dir":1}],"uver":117741847445509}`, ""},
		{"empty directory list without result", "file.ls", `{"files":[],"uver":117741847445509}`, ""},
		{"directory list missing payload", "file.ls", `{"reqid":"abc"}`, "缺少成功状态或有效响应数据"},
		{"directory list null payload", "file.ls", `{"files":null}`, "缺少成功状态或有效响应数据"},
		{"directory list failure with data", "file.ls", `{"result":"fail","files":[]}`, `result="fail"`},
		{"directory list denied with data", "file.ls", `{"errno":4352,"files":[]}`, "请检查账号的管理员权限"},
		{"mkdir still requires acknowledgement", "file.mkdir", `{"files":[]}`, "缺少成功状态或有效响应数据"},
		{"HOST data", fnosHostMethod, `{"data":{"hostName":"nas"}}`, ""},
		{"memory data", "appcgi.resmon.mem", `{"data":{"mem":{"total":4096,"used":1024}}}`, ""},
		{"uptime data", "appcgi.sysinfo.getUptime", `{"data":{"uptime":42}}`, ""},
		{"pool state", "stor.state", `{"state":[]}`, ""},
		{"standby state", "stor.diskSmart", `{"diskStandby":1}`, ""},
		{"Docker list", "appcgi.dockermgr.containerList", `{"rsp":[]}`, ""},
		{"auth acknowledgement", "user.authToken", `{"errno":0}`, ""},
		{"login challenge", "user.login", `{"accessToken":"challenge"}`, ""},
		{"2FA credentials", "user.2fa.loginVerify", `{"token":"mock-token","secret":"mock-data"}`, ""},
		{"refreshed token", "user.tokenLogin", `{"token":"mock-token"}`, ""},
		{"Docker success acknowledgement", fnosPowerMethods["start"], `{"result":"succ"}`, ""},
		{"Docker missing acknowledgement", fnosPowerMethods["stop"], `{"reqid":"abc"}`, "缺少成功状态或有效响应数据"},
		{"failure with zero and data", "stor.listDisk", `{"result":"fail","errno":0,"disk":[],"msg":"参数无效"}`, `result="fail" · 参数无效`},
		{"unrecognized status", "stor.listDisk", `{"result":"unsupported","errno":0,"errmsg":"firmware limit"}`, `result="unsupported" · firmware limit`},
		{"err with zero", "stor.listDisk", `{"err":"磁盘服务未就绪","errno":0,"disk":[]}`, "磁盘服务未就绪"},
		{"reported failure without message", "stor.listDisk", `{"result":"fail"}`, `result="fail"`},
		{"admin role required", "stor.listDisk", `{"errno":"4352","disk":[]}`, "请检查账号的管理员权限"},
		{"nonzero overrides succ", "stor.listDisk", `{"result":"succ","errno":1234}`, "错误码 1234"},
		{"Docker image prune exception", "appcgi.dockermgr.imagePrune", `{"result":"fail","errno":52428800}`, "Docker处理异常，请确认服务是否正常"},
		{"negative errno", "stor.listDisk", `{"errno":-1,"disk":[]}`, "错误码 -1"},
		{"invalid errno", "stor.listDisk", `{"errno":"broken","disk":[]}`, "errno 格式无效"},
		{"redacted status details", "user.login", `{"result":"fail","msg":"mock-token rejected\nsecond line"}`, "*** rejected"},
	}
	rpc := &fnosRPC{sensitive: []string{"mock-token"}}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			raw := []byte(tt.body)
			var reply fnosReply
			if err := json.Unmarshal(raw, &reply); err != nil {
				t.Fatal(err)
			}
			err := rpc.checkReply(tt.method, "abc", raw, reply)
			if tt.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("got %v, want %q", err, tt.want)
			}
			if tt.method != "file.ls" && strings.Contains(err.Error(), "diagnostic[file.ls:") {
				t.Fatalf("unrelated method received file.ls diagnostics: %v", err)
			}
			if strings.Contains(err.Error(), "mock-token") || strings.Contains(err.Error(), "second line") {
				t.Fatal("error leaked sensitive or multiline details")
			}
		})
	}
}

func TestFNOSFileListFailureShapeDiagnostics(t *testing.T) {
	tests := []struct {
		name, expectedID, body, want string
	}{
		{"unexpected envelope and secret fields", "expected", "{\"reqid\":\"expected\",\"result\":\"fail\",\"errno\":0,\"files\":null,\"data\":{\"token\":\"secret-value\"},\"secret-key\":\"secret-value\"}", "keys=[data,errno,files,reqid,result],other_keys=1,result=string,errno=number,files=null,reqid_match=true"},
		{"case-variant field names", "expected", "{\"reqid\":\"expected\",\"Result\":\"fail\",\"Errno\":\"0\",\"Files\":[]}", "keys=[errno,files,reqid,result],other_keys=0,result=string,errno=string,files=array,reqid_match=true"},
		{"canonical spelling wins over aliases", "expected", `{"reqid":"expected","Files":[],"files":null,"Result":"fail","result":""}`, "keys=[files,reqid,result],other_keys=0,result=string,errno=missing,files=null,reqid_match=true"},
		{"request id mismatch", "expected", "{\"reqid\":\"other\",\"files\":null}", "keys=[files,reqid],other_keys=0,result=missing,errno=missing,files=null,reqid_match=false"},
	}
	rpc := &fnosRPC{sensitive: []string{"secret-value"}}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var reply fnosReply
			if err := json.Unmarshal([]byte(tt.body), &reply); err != nil {
				t.Fatal(err)
			}
			err := rpc.checkReply("file.ls", tt.expectedID, []byte(tt.body), reply)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("got %v, want diagnostic %q", err, tt.want)
			}
			for _, forbidden := range []string{"secret-value", "secret-key", "\"token\"", "/vol1/"} {
				if strings.Contains(err.Error(), forbidden) {
					t.Fatalf("diagnostic leaked %q: %v", forbidden, err)
				}
			}
		})
	}
}

func TestFNOSFileListDiagnosticsRPC(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name, body, want string
	}{
		{"missing payload", `{}`, "keys=[reqid],other_keys=0,result=missing,errno=missing,files=missing,reqid_match=true"},
		{"null payload", `{"files":null}`, "files=null,reqid_match=true"},
		{"nested payload and unknown secret key", `{"data":{"files":[],"token":"secret-value"},"secret-key":"secret-value"}`, "keys=[data,reqid],other_keys=1,result=missing,errno=missing,files=missing,reqid_match=true"},
		{"uppercase payload stays rejected", `{"Files":[]}`, "files=array,reqid_match=true"},
		{"upstream credentials are redacted", `{"result":"fail","msg":"nas-password +&= short-token rejected\nsecond line"}`, "*** *** rejected"},
		{"permission denial stays authoritative", `{"errno":4352,"files":[]}`, "请检查账号的管理员权限"},
		{"empty directory succeeds without status", `{"files":[],"uver":117741847445509}`, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			calls := 0
			mock := &mockFNOS{key: key, rpc: func(method string, args map[string]any) []map[string]any {
				if method != "file.ls" {
					return nil
				}
				if args["path"] != "vol1/1000/test" {
					t.Errorf("unexpected file.ls path: %v", args["path"])
				}
				calls++
				if calls > 1 {
					return []map[string]any{{"files": []any{map[string]any{"name": "recovered", "dir": 1}}}}
				}
				var response map[string]any
				if err := json.Unmarshal([]byte(tt.body), &response); err != nil {
					t.Error(err)
				}
				return []map[string]any{response}
			}}
			address, dial := mockFNOSDial(t, mock)
			client := newFNOSClient(record{Service: Service{URL: address}}, credential{
				Identity: "nas-admin", Secret: "nas-password +&=", OTP: "012345",
			}, dial)
			err := client.run(context.Background(), func(ctx context.Context, rpc *fnosRPC) error {
				files, err := rpc.directoryFiles(ctx, "/vol1/1000/test")
				if tt.want == "" {
					if err != nil || len(files) != 0 {
						t.Fatalf("empty directory = %v, error = %v", files, err)
					}
				} else {
					if err == nil || !strings.Contains(err.Error(), tt.want) {
						t.Fatalf("got %v, want %q", err, tt.want)
					}
					if tt.name != "permission denial stays authoritative" && !strings.Contains(err.Error(), "diagnostic[file.ls:") {
						t.Fatalf("RPC failure lost its diagnostic: %v", err)
					}
					for _, forbidden := range []string{"secret-value", "secret-key", "nas-admin", "nas-password", "short-token", "second line", "/vol1/"} {
						if strings.Contains(err.Error(), forbidden) {
							t.Fatalf("RPC diagnostic leaked %q: %v", forbidden, err)
						}
					}
				}
				// A rejected response must still allow a refresh on the same socket.
				files, err = rpc.directoryFiles(ctx, "/vol1/1000/test")
				if err != nil || len(files) != 1 || files[0].Name != "recovered" || !files[0].directory() {
					t.Fatalf("refresh = %v, error = %v", files, err)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestFNOSPublicKeyStrength(t *testing.T) {
	pemOf := func(key *rsa.PublicKey) string {
		return string(pem.EncodeToMemory(&pem.Block{
			Type: "RSA PUBLIC KEY", Bytes: x509.MarshalPKCS1PublicKey(key),
		}))
	}
	weak, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fnosPublicKey(pemOf(&weak.PublicKey)); err == nil ||
		!strings.Contains(err.Error(), "强度不足") {
		t.Fatalf("1024-bit key error = %v, want strength rejection", err)
	}
	strong, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fnosPublicKey(pemOf(&strong.PublicKey)); err != nil {
		t.Fatalf("2048-bit key rejected: %v", err)
	}
	modulus := new(big.Int).Lsh(big.NewInt(1), 2047)
	modulus.Add(modulus, big.NewInt(1))
	for _, exponent := range []int{1, 2, 4} {
		key := &rsa.PublicKey{N: modulus, E: exponent}
		if _, err := fnosPublicKey(pemOf(key)); err == nil {
			t.Fatalf("exponent %d accepted", exponent)
		}
	}
}
