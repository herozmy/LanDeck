package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/binary"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Exercise the HTTP upgrade even in sandboxes that prohibit listening on loopback.
type fnosLogListener struct {
	conns chan net.Conn
	once  sync.Once
}

func (l *fnosLogListener) Addr() net.Addr {
	return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 5666}
}
func (l *fnosLogListener) Close() error {
	l.once.Do(func() { close(l.conns) })
	return nil
}
func (l *fnosLogListener) Accept() (net.Conn, error) {
	conn, ok := <-l.conns
	if !ok {
		return nil, net.ErrClosed
	}
	return conn, nil
}

func TestFNOSContainerLogs(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	address, mainDial := mockFNOSDial(t, &mockFNOS{key: key})
	listener := &fnosLogListener{conns: make(chan net.Conn)}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/websocket" {
			fmt.Fprint(w, "not a WebSocket")
			return
		}
		query := r.URL.Query()
		tail := query.Get("tail")
		if r.Method != "GET" || r.URL.Path != "/docker/logs" || query.Get("container") != mockDockerID {
			t.Error("invalid log request")
		}
		if r.Header.Get("Upgrade") == "" {
			if len(query) != 1 || r.Header.Get("Cookie") != "ost=new-token" ||
				r.Header.Get("Sec-WebSocket-Key") != "" || wsHeaderHas(r.Header, "Connection", "upgrade") {
				t.Error("invalid plain GET fallback")
			}
			fmt.Fprint(w, "stopped\r\nnew-token\n")
			return
		}
		if len(query) != 3 || query.Get("follow") != "true" ||
			r.Header.Get("Origin") != address || r.Header.Get("Upgrade") != "websocket" ||
			r.Header.Get("Connection") != "Upgrade" || r.Header.Get("Sec-WebSocket-Key") == "" {
			t.Error("invalid log handshake")
		}
		want := "ost=new-token"
		if tail == "200" {
			want = "ost=short-token"
		}
		if r.Header.Get("Cookie") != want {
			t.Error("wrong session cookie")
		}
		switch tail {
		case "201":
			fmt.Fprint(w, "\x1b[31m已停止\x1b[0m\r\nA\x00B new-token 012345 nas-password +&=\n")
			return
		case "202":
			fmt.Fprint(w, strings.Repeat("x", fnosLogLimit+1))
			return
		case "203":
			fmt.Fprint(w, strings.Repeat("x", fnosLogLimit))
			return
		case "204":
			w.WriteHeader(http.StatusOK)
			return
		case "302":
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		case "400", "401", "403", "404", "500":
			status, _ := strconv.Atoi(tail)
			http.Error(w, "ost=new-token nas-password +&= 012345", status)
			return
		}
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n", wsAccept(r.Header.Get("Sec-WebSocket-Key")))
		frame := func(text string) { _ = mockServerFrame(conn, 0x81, []byte(text)) }
		switch tail {
		case "200":
			frame("飞牛\x1b[3")
			frame("1m红色\x1b[0m\r\nA\x00\tB\x7f\n")
			frame(`{"data":"one\n"}`)
			frame(`{"log":"two\n"}`)
			frame(`[{"message":"three"},{"data":["four","five"]}]`)
		case "10":
			frame("old\n" + strings.Repeat("line\n", 9) + "last\n")
			return
		case "100":
			_ = mockServerFrame(conn, 0x82, []byte("binary\n"))
			frame("idle")
			lastFrame := time.Now()
			_ = mockServerFrame(conn, 0x89, []byte("ping"))
			if op, _, _ := readMockClientFrame(rw.Reader); op != 10 {
				t.Error("missing pong")
			}
			if op, _, _ := readMockClientFrame(rw.Reader); op != 8 {
				t.Error("idle log connection not closed")
			}
			if time.Since(lastFrame) < 350*time.Millisecond {
				t.Error("log stream closed before idle timeout")
			}
			return
		case "501", "1000":
			if tail == "501" {
				frame("prefix")
			}
			header := binary.BigEndian.AppendUint64([]byte{0x81, 127}, fnosLogLimit+1)
			_, _ = conn.Write(append(header, bytes.Repeat([]byte("x"), fnosLogLimit+1)...))
			return
		case "2000":
			frame("new-token long-token 012345 nas-password +&=")
		case "20":
			// Empty snapshot.
		default:
			t.Errorf("unexpected tail %q", tail)
		}
		_ = mockServerFrame(conn, 0x88, nil)
		_, _, _ = readMockClientFrame(rw.Reader)
	})
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: handler}}
	server.Start()
	t.Cleanup(server.Close)
	logDial := func(context.Context, string, string) (net.Conn, error) {
		client, peer := net.Pipe()
		listener.conns <- peer
		return client, nil
	}
	if socket, err := dialFNOS(t.Context(), address, false, logDial); err == nil || socket != nil {
		t.Fatal("main RPC accepted HTTP 200")
	}
	dials := 0
	a.dialTCP = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dials++
		if dials == 1 {
			return mainDial(ctx, network, addr)
		}
		return logDial(ctx, network, addr)
	}
	in := fnosSample(address)
	in.OTP = "012345"
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + service.ID + "/fnos/containers/"
	path := base + mockDockerID + "/logs"
	for _, id := range []string{"web", mockDockerID[:12], strings.ToUpper(mockDockerID), mockDockerID + "%26tail=10"} {
		request(t, h, "GET", base+id+"/logs", nil, 400)
	}
	for _, tail := range []string{"", "9", "2001", "1.5", "200&tail=100", "%ZZ"} {
		request(t, h, "GET", path+"?tail="+tail, nil, 400)
	}
	getLogs := func(tail, want int) *httptest.ResponseRecorder {
		t.Helper()
		dials = 0
		target := path
		if tail != 200 {
			target += "?tail=" + strconv.Itoa(tail)
		}
		res := request(t, h, "GET", target, nil, want)
		wantDials := 2 // Main RPC, then the log stream.
		if tail == 204 || tail == 400 {
			wantDials++
		}
		if dials != wantDials {
			t.Errorf("tail %d: got %d connections, want %d", tail, dials, wantDials)
		}
		return res
	}
	for _, tc := range []struct {
		tail, lines int
		logs        string
		truncated   bool
	}{
		{200, 7, "飞牛红色\nA\tB\none\ntwo\nthree\nfour\nfive", false},
		{10, 10, strings.Repeat("line\n", 9) + "last", true},
		{100, 2, "binary\nidle", false},
		{201, 2, "已停止\nAB *** *** ***", false},
		{202, 1, strings.Repeat("x", fnosLogLimit), true},
		{203, 1, strings.Repeat("x", fnosLogLimit), false},
		{204, 2, "stopped\n***", false},
		{400, 2, "stopped\n***", false},
		{501, 1, "prefix" + strings.Repeat("x", fnosLogLimit-6), true},
		{1000, 1, strings.Repeat("x", fnosLogLimit), true},
		{2000, 1, "*** *** *** ***", false},
		{20, 0, "", false},
	} {
		got := readJSON[fnosContainerLogs](t, getLogs(tc.tail, 200))
		if got.ContainerID != mockDockerID || got.Tail != tc.tail || got.Lines != tc.lines ||
			got.Logs != tc.logs || got.Truncated != tc.truncated || got.FetchedAt.IsZero() {
			t.Errorf("tail %d: got %d lines, %d bytes, truncated=%v", tc.tail, got.Lines, len(got.Logs), got.Truncated)
		}
	}
	for _, status := range []int{302, 401, 403, 404, 500} {
		res := getLogs(status, 502).Body.String()
		auth := status == 401 || status == 403
		if strings.Contains(res, "鉴权失败") != auth || !strings.Contains(res, fmt.Sprintf("HTTP %d", status)) ||
			strings.Contains(res, "ost=") || strings.Contains(res, "token") ||
			strings.Contains(res, "password") || strings.Contains(res, in.OTP) {
			t.Errorf("HTTP %d: missing status, wrong guidance or leaked credential", status)
		}
	}
}

func TestFNOSLogsMissingSession(t *testing.T) {
	a, _ := testApp(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	address, dial := mockFNOSDial(t, &mockFNOS{key: key, rpc: func(method string, _ map[string]any) []map[string]any {
		if method == "user.login" {
			return []map[string]any{{"result": "succ"}}
		}
		return nil
	}})
	a.dialTCP = dial
	h := a.routes(nil)
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", fnosSample(address), 201))
	path := "/api/services/" + service.ID + "/fnos/containers/" + mockDockerID + "/logs"
	if !strings.Contains(request(t, h, "GET", path, nil, 502).Body.String(), "未返回有效会话") {
		t.Error("missing guidance for unavailable session")
	}
}

func TestFNOSLogTextFallback(t *testing.T) {
	for _, input := range []string{`{"level":"info"}`, `[INFO] ready`, `[[[[["nested"]]]]]`} {
		if fnosLogText([]byte(input)) != input {
			t.Error("unrecognized log text was modified")
		}
	}
}
