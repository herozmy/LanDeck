package app

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"
)

func terminalHandshake(w http.ResponseWriter, r *http.Request) bool {
	// A proxy can terminate HTTPS before the HTTP hop. Still require a bare origin with the exact Host and port.
	origin := r.Header.Get("Origin")
	originURL, err := url.Parse(origin)
	if len(r.Header.Values("Origin")) != 1 || err != nil || r.Host == "" || !strings.EqualFold(originURL.Host, r.Host) ||
		(originURL.Scheme != "http" && originURL.Scheme != "https") || (r.TLS != nil && originURL.Scheme != "https") ||
		!strings.EqualFold(origin, originURL.Scheme+"://"+originURL.Host) {
		fail(w, 403, "仅允许同源终端连接")
		return false
	}
	key, err := base64.StdEncoding.Strict().DecodeString(r.Header.Get("Sec-WebSocket-Key"))
	if r.Method != "GET" || r.ProtoMajor != 1 || r.ProtoMinor != 1 || !wsHeaderHas(r.Header, "Connection", "upgrade") || !wsHeaderHas(r.Header, "Upgrade", "websocket") ||
		len(r.Header.Values("Sec-WebSocket-Version")) != 1 || r.Header.Get("Sec-WebSocket-Version") != "13" || len(r.Header.Values("Sec-WebSocket-Key")) != 1 || err != nil || len(key) != 16 || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
		w.Header().Set("Sec-WebSocket-Version", "13")
		fail(w, 400, "WebSocket 握手无效")
		return false
	}
	return true
}

type terminalSocket struct {
	net.Conn
	reader *bufio.Reader
	mu     sync.Mutex
	closed bool
}

func (s *terminalSocket) frame(op byte, p []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return net.ErrClosed
	}
	s.closed = op == 8
	frame := []byte{128 | op}
	switch {
	case len(p) < 126:
		frame = append(frame, byte(len(p)))
	case len(p) <= 65535:
		frame = binary.BigEndian.AppendUint16(append(frame, 126), uint16(len(p)))
	default:
		frame = binary.BigEndian.AppendUint64(append(frame, 127), uint64(len(p)))
	}
	_ = s.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err := s.Conn.Write(append(frame, p...))
	return err
}

// PTY byte boundaries need not coincide with UTF-8 character boundaries.
func (s *terminalSocket) Write(p []byte) (int, error) {
	if err := s.frame(2, p); err != nil {
		_ = s.Close()
		return 0, err
	}
	return len(p), nil
}
func validTerminalClose(p []byte) bool {
	if len(p) == 0 {
		return true
	}
	if len(p) < 2 || !utf8.Valid(p[2:]) {
		return false
	}
	code := binary.BigEndian.Uint16(p)
	return code >= 3000 && code < 5000 || code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006
}
func (s *terminalSocket) readInput(session *ssh.Session, stdin io.Writer) {
	var message []byte
	var kind byte
	closeCode := uint16(1002)
	defer func() { _ = s.frame(8, binary.BigEndian.AppendUint16(nil, closeCode)) }()
	for {
		var h [2]byte
		if _, err := io.ReadFull(s.reader, h[:]); err != nil {
			return
		}
		fin, op, n := h[0]&128 != 0, h[0]&15, uint64(h[1]&127)
		if h[0]&112 != 0 || h[1]&128 == 0 || (op >= 8 && (!fin || n > 125)) {
			return
		}
		switch n {
		case 126:
			var v uint16
			if binary.Read(s.reader, binary.BigEndian, &v) != nil || v < 126 {
				return
			}
			n = uint64(v)
		case 127:
			if binary.Read(s.reader, binary.BigEndian, &n) != nil || n <= 65535 || n>>63 != 0 {
				return
			}
		}
		if op < 8 && n > uint64((1<<20)-len(message)) {
			closeCode = 1009
			return
		}
		var mask [4]byte
		if _, err := io.ReadFull(s.reader, mask[:]); err != nil {
			return
		}
		p := make([]byte, int(n))
		if _, err := io.ReadFull(s.reader, p); err != nil {
			return
		}
		for i := range p {
			p[i] ^= mask[i%4]
		}
		switch op {
		case 8:
			if validTerminalClose(p) {
				_ = s.frame(8, p)
			}
			return
		case 9:
			if s.frame(10, p) != nil {
				return
			}
			continue
		case 10:
			continue
		case 0:
			if kind == 0 {
				return
			}
		case 1, 2:
			if kind != 0 {
				return
			}
			kind = op
		default:
			return
		}
		message = append(message, p...)
		if !fin {
			continue
		}
		text := kind == 1
		p, message, kind = message, nil, 0
		if text {
			if !utf8.Valid(p) {
				closeCode = 1007
				return
			}
			var control struct {
				Type string `json:"type"`
				Cols int    `json:"cols"`
				Rows int    `json:"rows"`
				Data string `json:"data"`
			}
			if json.Unmarshal(p, &control) == nil {
				switch control.Type {
				case "resize":
					if control.Cols < 1 || control.Cols > 1000 || control.Rows < 1 || control.Rows > 1000 {
						return
					}
					if session.WindowChange(control.Rows, control.Cols) != nil {
						return
					}
					continue
				case "input":
					p = []byte(control.Data)
				}
			}
		}
		if _, err := stdin.Write(p); err != nil {
			return
		}
	}
}

func (a *app) terminalLinux(w http.ResponseWriter, r *http.Request) {
	if !terminalHandshake(w, r) {
		return
	}
	rec, ok := a.savedLinux(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(a.ctx, cancel)
	defer stop()
	c, err := a.connectLinux(ctx, rec)
	if err != nil {
		linuxFailure(w, err)
		return
	}
	defer c.close()
	setup := time.AfterFunc(15*time.Second, cancel)
	defer setup.Stop()
	session, err := c.NewSession()
	if err != nil {
		fail(w, 502, "无法建立 SSH 会话")
		return
	}
	defer session.Close()
	stdin, err := session.StdinPipe()
	if err != nil || session.RequestPty("xterm-256color", 36, 120, ssh.TerminalModes{ssh.ECHO: 1}) != nil {
		fail(w, 502, "服务器拒绝分配交互终端")
		return
	}
	entry := a.linuxAudit(rec, "terminal_open", "host")
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	result := "终端连接失败"
	defer func() {
		if err := a.store.completeAudit(entry.ID, result); err != nil {
			log.Print(err)
		}
	}()
	a.tasks.Add(1)
	defer a.tasks.Done()
	conn, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		fail(w, 500, "当前连接不支持 WebSocket 升级")
		return
	}
	defer conn.Close()
	stopSocket := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopSocket()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	_, err = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", wsAccept(r.Header.Get("Sec-WebSocket-Key")))
	if err != nil || rw.Flush() != nil {
		return
	}
	_ = conn.SetDeadline(time.Time{})
	socket := &terminalSocket{Conn: conn, reader: rw.Reader}
	session.Stdout, session.Stderr = socket, socket
	if session.Shell() != nil {
		_ = socket.frame(8, []byte{3, 243})
		return
	}
	setup.Stop()
	if err := a.store.completeAudit(entry.ID, "终端已连接"); err != nil {
		log.Print(err)
		return
	}
	result = "终端已关闭"
	// A hard lifetime also bounds sessions blocked writing to an unresponsive PTY.
	lifetime := time.AfterFunc(2*time.Hour, cancel)
	defer lifetime.Stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = session.Wait()
		_ = socket.frame(8, []byte{3, 232})
		cancel()
	}()
	socket.readInput(session, stdin)
	cancel()
	_ = conn.Close()
	_ = c.Close()
	<-done
}
