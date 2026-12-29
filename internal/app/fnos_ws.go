package app

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

const fnosMaxMessage = 8 << 20
const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

var errFNOSWebSocketAuth = errors.New("飞牛 WebSocket 鉴权失败")
var errFNOSMessageLimit = errors.New("飞牛 WebSocket 消息过大")

type fnosSocket struct {
	net.Conn
	reader *bufio.Reader
	cancel func() bool
}

func wsAccept(key string) string {
	sum := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func wsHeaderHas(h http.Header, key, token string) bool {
	for _, value := range h.Values(key) {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

type fnosDial func(context.Context, string, string) (net.Conn, error)

type fnosHTTPStatus int

func (status fnosHTTPStatus) Error() string {
	return fmt.Sprintf("飞牛接口返回 HTTP %d", status)
}

type fnosStreamRequest struct {
	path, rawQuery, cookie string
	upgrade                bool
	readOK                 func(io.Reader) error
}

func dialFNOS(ctx context.Context, address string, insecure bool, dial fnosDial) (*fnosSocket, error) {
	req := fnosStreamRequest{path: "/websocket", rawQuery: "type=main", upgrade: true}
	return req.open(ctx, address, insecure, dial)
}

// open returns a validated WebSocket or consumes an HTTP 200 via readOK and closes the connection.
func (r fnosStreamRequest) open(ctx context.Context, baseURL string, insecure bool, dial fnosDial) (*fnosSocket, error) {
	u, err := url.Parse(baseURL)
	if err != nil || !validURL(baseURL, false) {
		return nil, errors.New("飞牛地址无效")
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	endpoint := net.JoinHostPort(u.Hostname(), port)
	handshakeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := dial(handshakeCtx, "tcp", endpoint)
	if err != nil {
		return nil, fmt.Errorf("飞牛 WebSocket 连接失败: %w", err)
	}
	raw := conn
	if u.Scheme == "https" {
		secured := tls.Client(conn, &tls.Config{
			ServerName: u.Hostname(), InsecureSkipVerify: insecure, MinVersion: tls.VersionTLS12,
		})
		if err := secured.HandshakeContext(handshakeCtx); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("飞牛 WebSocket TLS 握手失败: %w", err)
		}
		conn = secured
	}
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	ok := false
	defer func() {
		if !ok {
			stop()
			_ = conn.Close()
		}
	}()
	deadline, _ := handshakeCtx.Deadline()
	_ = conn.SetDeadline(deadline)
	req := &http.Request{Method: http.MethodGet, Host: u.Host,
		URL: &url.URL{Path: r.path, RawQuery: r.rawQuery}, Header: make(http.Header)}
	if r.upgrade {
		var nonce [16]byte
		rand.Read(nonce[:])
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		req.Header.Set("Sec-WebSocket-Version", "13")
		req.Header.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(nonce[:]))
		req.Header.Set("Origin", u.Scheme+"://"+u.Host)
	}
	if r.cookie != "" {
		req.Header.Set("Cookie", r.cookie)
	}
	if err := req.Write(conn); err != nil {
		return nil, errors.New("无法发送飞牛 WebSocket 握手")
	}
	limited := &io.LimitedReader{R: conn, N: 32 << 10}
	reader := bufio.NewReader(limited)
	res, err := http.ReadResponse(reader, req)
	if err != nil {
		return nil, errors.New("无法读取飞牛 WebSocket 握手")
	}
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w（HTTP %d）", errFNOSWebSocketAuth, res.StatusCode)
	}
	if res.StatusCode == http.StatusOK && r.readOK != nil {
		// Lift the handshake header cap. Close the connection without draining a large body.
		limited.N = 1 << 62
		deadline, _ := ctx.Deadline()
		_ = conn.SetDeadline(deadline)
		return nil, r.readOK(res.Body)
	}
	if !r.upgrade || res.StatusCode != http.StatusSwitchingProtocols {
		return nil, fnosHTTPStatus(res.StatusCode)
	}
	key := req.Header.Get("Sec-WebSocket-Key")
	origins := res.Header.Values("Origin")
	if !wsHeaderHas(res.Header, "Upgrade", "websocket") || !wsHeaderHas(res.Header, "Connection", "upgrade") ||
		(len(origins) != 0 && !slices.Equal(origins, req.Header.Values("Origin"))) ||
		!slices.Equal(res.Header.Values("Sec-WebSocket-Accept"), []string{wsAccept(key)}) ||
		res.Header.Get("Sec-WebSocket-Extensions") != "" || res.Header.Get("Sec-WebSocket-Protocol") != "" {
		return nil, errors.New("飞牛 WebSocket 握手无效")
	}
	limited.N = 1 << 62
	ok = true
	return &fnosSocket{Conn: conn, reader: reader, cancel: stop}, nil
}

func (s *fnosSocket) close() {
	_ = s.SetWriteDeadline(time.Now().Add(150 * time.Millisecond))
	_ = s.writeFrame(8, []byte{3, 232})
	s.cancel()
	_ = s.Close()
}

func (s *fnosSocket) writeFrame(op byte, body []byte) error {
	frame := []byte{0x80 | op}
	switch n := len(body); {
	case n < 126:
		frame = append(frame, 0x80|byte(n))
	case n <= 65535:
		frame = binary.BigEndian.AppendUint16(append(frame, 0x80|126), uint16(n))
	default:
		frame = binary.BigEndian.AppendUint64(append(frame, 0x80|127), uint64(n))
	}
	var mask [4]byte
	rand.Read(mask[:])
	frame = append(frame, mask[:]...)
	for i, value := range body {
		frame = append(frame, value^mask[i%4])
	}
	_, err := s.Write(frame)
	return err
}

func (s *fnosSocket) readMessage() ([]byte, error) {
	return s.readMessageLimit(fnosMaxMessage, false)
}

func (s *fnosSocket) readMessageLimit(limit int, logs bool) ([]byte, error) {
	var message []byte
	fragmented := false
	for {
		var header [2]byte
		if _, err := io.ReadFull(s.reader, header[:]); err != nil {
			return nil, err
		}
		fin, op := header[0]&0x80 != 0, header[0]&0x0f
		size := uint64(header[1] & 0x7f)
		if header[0]&0x70 != 0 || header[1]&0x80 != 0 || (op >= 8 && (!fin || size > 125)) {
			return nil, errors.New("飞牛 WebSocket 帧无效")
		}
		switch size {
		case 126:
			var n uint16
			if err := binary.Read(s.reader, binary.BigEndian, &n); err != nil {
				return nil, err
			}
			size = uint64(n)
			if size < 126 {
				return nil, errors.New("飞牛 WebSocket 帧长度无效")
			}
		case 127:
			if err := binary.Read(s.reader, binary.BigEndian, &size); err != nil {
				return nil, err
			}
			if size <= 65535 {
				return nil, errors.New("飞牛 WebSocket 帧长度无效")
			}
		}
		switch op {
		case 0, 1, 2:
			if op == 2 && !logs {
				return nil, errors.New("飞牛 WebSocket 帧类型无效")
			}
			if (op == 0) != fragmented {
				return nil, errors.New("飞牛 WebSocket 分片无效")
			}
			start := len(message)
			oversized := size > uint64(limit-start)
			if oversized {
				if !logs {
					return nil, errFNOSMessageLimit
				}
				size = uint64(limit - start)
			}
			message = slices.Grow(message, int(size))[:start+int(size)]
			if _, err := io.ReadFull(s.reader, message[start:]); err != nil {
				return nil, err
			}
			if oversized {
				return message, errFNOSMessageLimit
			}
			if fin {
				if !logs && !utf8.Valid(message) {
					return nil, errors.New("飞牛 WebSocket 文本编码无效")
				}
				return message, nil
			}
			fragmented = true
		case 8, 9, 10:
			var body [125]byte
			if _, err := io.ReadFull(s.reader, body[:size]); err != nil {
				return nil, err
			}
			if op == 8 {
				if size != 1 && (size == 0 || utf8.Valid(body[2:size])) {
					_ = s.writeFrame(8, body[:size])
				}
				_ = s.Close()
				return nil, io.EOF
			}
			if op == 9 {
				if err := s.writeFrame(10, body[:size]); err != nil {
					return nil, err
				}
			}
		default:
			return nil, errors.New("飞牛 WebSocket 帧类型无效")
		}
	}
}
