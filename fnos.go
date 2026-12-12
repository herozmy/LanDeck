package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const fnosHostMethod = "appcgi.sysinfo.getHostName"

var fnosOTP = regexp.MustCompile(`^[0-9]{6}$`)

type fnosClient struct {
	url      string
	insecure bool
	creds    credential
	dial     fnosDial
	gate     chan struct{}
	session  fnosSession
	did      string
}

type fnosSession struct {
	token, longToken string
	key              []byte
}

type fnosRPC struct {
	socket       *fnosSocket
	key          []byte
	disconnected error
	sensitive    []string
}

type fnosRemoteError struct {
	method string
	code   int
	detail string
}

func (e *fnosRemoteError) Error() string {
	if e.code == 4352 || e.code == 52429312 {
		return "飞牛拒绝访问，请检查账号的管理员权限"
	}
	if e.code == 0 {
		return fmt.Sprintf("飞牛请求 %s 失败（%s）", e.method, e.detail)
	}
	return fmt.Sprintf("飞牛请求 %s 被拒绝（错误码 %d）", e.method, e.code)
}

type fnosReply struct {
	ID     string          `json:"reqid"`
	Result string          `json:"result"`
	Errno  fnosNumber      `json:"errno"`
	Msg    string          `json:"msg"`
	ErrMsg string          `json:"errmsg"`
	Err    json.RawMessage `json:"err"`
}

// Some firmware replies carry method-specific data without result or errno.
func fnosHasPayload(method string, body []byte) bool {
	var fields []string
	switch method {
	case "util.crypto.getRSAPub":
		fields = []string{"pub"}
	case "user.login", "user.2fa.loginVerify":
		fields = []string{"token", "accessToken"}
	case "user.tokenLogin":
		fields = []string{"token"}
	case fnosHostMethod, "appcgi.resmon.cpu", "appcgi.resmon.mem", "appcgi.sysinfo.getUptime":
		fields = []string{"data"}
	case "appcgi.dockermgr.containerList":
		fields = []string{"rsp"}
	case "stor.general":
		fields = []string{"array"}
	case "stor.state":
		fields = []string{"state"}
	case "stor.listDisk":
		fields = []string{"disk"}
	case "stor.diskSmart":
		fields = []string{"smart", "data", "diskStandby", "smart_status", "model_name", "temperature", "power_on_time"}
	default:
		return false
	}
	var payload map[string]json.RawMessage
	_ = json.Unmarshal(body, &payload)
	for _, field := range fields {
		if len(payload[field]) > 0 && string(payload[field]) != "null" {
			return true
		}
	}
	return false
}

func (r *fnosRPC) checkReply(method string, body []byte, reply fnosReply) error {
	errno := strings.TrimSpace(string(reply.Errno))
	hasCode := errno != "" && errno != "null"
	if hasCode {
		code, err := strconv.Atoi(errno)
		if err != nil {
			return fmt.Errorf("飞牛请求 %s 的 errno 格式无效", method)
		}
		if code != 0 {
			return &fnosRemoteError{method: method, code: code}
		}
	}
	var upstreamErr string
	if len(reply.Err) > 0 && json.Unmarshal(reply.Err, &upstreamErr) != nil {
		upstreamErr = string(reply.Err)
		if upstreamErr != "false" && upstreamErr != "0" {
			upstreamErr = "上游返回 err"
		}
	}
	upstreamErr = strings.TrimSpace(upstreamErr)
	if upstreamErr == "false" || upstreamErr == "0" {
		upstreamErr = ""
	}
	result := strings.TrimSpace(reply.Result)
	if upstreamErr == "" && (strings.EqualFold(result, "succ") ||
		(result == "" && (hasCode || fnosHasPayload(method, body)))) {
		return nil
	}
	detail := "缺少成功状态或有效响应数据"
	if result != "" {
		detail = fmt.Sprintf("result=%q", r.safeReplyText(result))
	}
	for _, msg := range []string{reply.Msg, reply.ErrMsg, upstreamErr} {
		if msg = r.safeReplyText(msg); msg != "" {
			detail += " · " + msg
			break
		}
	}
	return &fnosRemoteError{method: method, detail: detail}
}

func (r *fnosRPC) safeReplyText(text string) string {
	for _, value := range r.sensitive {
		if value != "" {
			text = strings.ReplaceAll(text, value, "***")
		}
	}
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	if chars := []rune(line); len(chars) > 160 {
		line = string(chars[:160]) + "…"
	}
	return line
}

func newFNOSClient(rec record, creds credential, dial fnosDial) *fnosClient {
	return &fnosClient{url: rec.URL, insecure: rec.Insecure, creds: creds, dial: dial, gate: make(chan struct{}, 1), did: fnosDeviceID()}
}

func (c *fnosClient) run(ctx context.Context, operation func(context.Context, *fnosRPC) error) error {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	select {
	case c.gate <- struct{}{}:
		defer func() { <-c.gate }()
	case <-ctx.Done():
		return ctx.Err()
	}
	socket, err := dialFNOS(ctx, c.url, c.insecure, c.dial)
	if err != nil {
		return err
	}
	defer socket.close()
	rpc := &fnosRPC{socket: socket, sensitive: []string{
		c.creds.Identity, c.creds.Secret, c.creds.OTP, c.session.token, c.session.longToken,
	}}
	if err := c.authenticate(ctx, rpc); err != nil {
		return err
	}
	return operation(ctx, rpc)
}

func (r *fnosRPC) exchange(ctx context.Context, method, id string, wire []byte, out any) error {
	if r.disconnected != nil {
		return r.disconnected
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	timeout := 7 * time.Second
	switch method {
	case "appcgi.dockermgr.containerStart", "appcgi.dockermgr.containerStop", "appcgi.dockermgr.containerRestart":
		timeout = 20 * time.Second
	}
	deadline, _ := ctx.Deadline()
	if err := r.socket.SetDeadline(minTime(deadline, time.Now().Add(timeout))); err != nil {
		r.disconnected = fmt.Errorf("飞牛 WebSocket 已断开: %w", err)
		return r.disconnected
	}
	if err := r.socket.writeFrame(1, wire); err != nil {
		r.disconnected = fmt.Errorf("发送飞牛请求 %s 失败: %w", method, err)
		return r.disconnected
	}
	for {
		body, err := r.socket.readMessage()
		if err != nil {
			r.disconnected = fmt.Errorf("读取飞牛请求 %s 失败: %w", method, err)
			return r.disconnected
		}
		var reply fnosReply
		decodeErr := json.Unmarshal(body, &reply)
		if reply.ID != id {
			continue
		}
		if decodeErr != nil {
			return fmt.Errorf("飞牛请求 %s 的响应格式无效", method)
		}
		if err := r.checkReply(method, body, reply); err != nil {
			return err
		}
		if out != nil && json.Unmarshal(body, out) != nil {
			return fmt.Errorf("飞牛请求 %s 的响应格式无效", method)
		}
		return nil
	}
}

func minTime(a, b time.Time) time.Time {
	if !a.IsZero() && a.Before(b) {
		return a
	}
	return b
}

func fnosDeviceID() string {
	encoding := base32.StdEncoding.WithPadding(base32.NoPadding)
	var random [18]byte
	rand.Read(random[:])
	return strings.ToLower(encoding.EncodeToString(fmt.Appendf(nil, "%d", time.Now().UnixMilli())) +
		"-" + encoding.EncodeToString(random[:9]) + "-" + encoding.EncodeToString(random[9:]))
}

func fnosRequest(method string, args map[string]any) (string, []byte) {
	id := fmt.Sprintf("%d%s", time.Now().UnixMilli(), randomID()[:12])
	payload := map[string]any{"req": method, "reqid": id}
	maps.Copy(payload, args)
	body, _ := json.Marshal(payload)
	return id, body
}

func (r *fnosRPC) call(ctx context.Context, method string, args map[string]any, out any) error {
	id, body := fnosRequest(method, args)
	if len(r.key) > 0 {
		mac := hmac.New(sha256.New, r.key)
		_, _ = mac.Write(body)
		body = append([]byte(base64.StdEncoding.EncodeToString(mac.Sum(nil))), body...)
	}
	return r.exchange(ctx, method, id, body, out)
}

func fnosPublicKey(text string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(text))
	if block != nil {
		var key *rsa.PublicKey
		if parsed, err := x509.ParsePKCS1PublicKey(block.Bytes); err == nil {
			key = parsed
		} else if parsed, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
			key, _ = parsed.(*rsa.PublicKey)
		}
		if key != nil {
			// The key arrives over an unauthenticated connection, so a weak
			// one (e.g. substituted by a LAN man-in-the-middle) must not be
			// trusted to wrap the login secret.
			if key.N == nil || key.N.BitLen() < 2048 || key.E < 3 || key.E%2 == 0 {
				return nil, errors.New("飞牛 RSA 公钥强度不足（需至少 2048 位），已拒绝登录")
			}
			return key, nil
		}
	}
	return nil, errors.New("飞牛 RSA 公钥无效")
}

type fnosLoginReply struct {
	Token       string `json:"token"`
	LongToken   string `json:"longToken"`
	Secret      string `json:"secret"`
	AccessToken string `json:"accessToken"`
	Bound2FA    bool   `json:"isBindTwofaSecret"`
	Enforced2FA bool   `json:"isTwofaEnforced"`
}

func fnosEncrypt(block cipher.Block, iv, body []byte) []byte {
	padding := block.BlockSize() - len(body)%block.BlockSize()
	padded := append(body, bytes.Repeat([]byte{byte(padding)}, padding)...)
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(padded, padded)
	return padded
}

func fnosDecrypt(block cipher.Block, iv, body []byte) ([]byte, error) {
	size := block.BlockSize()
	bad := errors.New("飞牛会话密钥无效")
	if len(body) == 0 || len(body)%size != 0 {
		return nil, bad
	}
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(body, body)
	padding := int(body[len(body)-1])
	if padding == 0 || padding > size || !bytes.Equal(body[len(body)-padding:], bytes.Repeat([]byte{byte(padding)}, padding)) {
		return nil, bad
	}
	return body[:len(body)-padding], nil
}

func (r *fnosRPC) encrypted(ctx context.Context, method string, args map[string]any, pub *rsa.PublicKey) (fnosLoginReply, []byte, error) {
	var reply fnosLoginReply
	key, iv := make([]byte, 32), make([]byte, aes.BlockSize)
	rand.Read(key)
	rand.Read(iv)
	wrapped, err := rsa.EncryptPKCS1v15(rand.Reader, pub, key)
	if err != nil {
		return reply, nil, errors.New("无法使用飞牛 RSA 公钥加密登录请求")
	}
	id, body := fnosRequest(method, args)
	block, _ := aes.NewCipher(key)
	wire, _ := json.Marshal(map[string]any{"req": "encrypted", "rsa": wrapped, "iv": iv, "aes": fnosEncrypt(block, iv, body)})
	if err := r.exchange(ctx, method, id, wire, &reply); err != nil || reply.Secret == "" {
		return reply, nil, err
	}
	secret, err := base64.StdEncoding.DecodeString(reply.Secret)
	if err != nil {
		return reply, nil, errors.New("飞牛会话密钥编码无效")
	}
	secret, err = fnosDecrypt(block, iv, secret)
	return reply, secret, err
}

func (c *fnosClient) authenticate(ctx context.Context, r *fnosRPC) error {
	var hello struct {
		Pub string `json:"pub"`
		SI  string `json:"si"`
	}
	if err := r.call(ctx, "util.crypto.getRSAPub", nil, &hello); err != nil {
		return err
	}
	if hello.SI == "" {
		return errors.New("飞牛未提供 WebSocket 会话 ID")
	}
	device := map[string]any{"si": hello.SI, "deviceType": "Browser", "deviceName": "LanDeck", "did": c.did}
	if c.session.token != "" {
		r.key = c.session.key
		err := r.call(ctx, "user.authToken", map[string]any{"main": true, "token": c.session.token, "si": hello.SI}, nil)
		if err == nil {
			return nil
		}
		var rejected *fnosRemoteError
		if !errors.As(err, &rejected) {
			return err
		}
		if c.session.longToken != "" {
			var renewed fnosLoginReply
			refresh := maps.Clone(device)
			refresh["token"] = c.session.longToken
			err = r.call(ctx, "user.tokenLogin", refresh, &renewed)
			if err == nil && renewed.Token != "" {
				c.session.token = renewed.Token
				r.sensitive = append(r.sensitive, renewed.Token, renewed.LongToken)
				if renewed.LongToken != "" {
					c.session.longToken = renewed.LongToken
				}
				return nil
			}
			if err != nil && !errors.As(err, &rejected) {
				return err
			}
		}
		c.session, r.key = fnosSession{}, nil
	}
	pub, err := fnosPublicKey(hello.Pub)
	if err != nil {
		return err
	}
	login := maps.Clone(device)
	login["user"], login["password"], login["stay"] = c.creds.Identity, c.creds.Secret, true
	if c.creds.OTP != "" {
		login["otp"] = c.creds.OTP
	}
	reply, key, err := r.encrypted(ctx, "user.login", login, pub)
	if err != nil {
		return err
	}
	if reply.Token == "" && reply.AccessToken != "" {
		if reply.Enforced2FA && !reply.Bound2FA {
			return errors.New("请先在飞牛 Web 界面设置二次验证")
		}
		if c.creds.OTP == "" {
			return errors.New("飞牛登录需要二次验证码")
		}
		r.sensitive = append(r.sensitive, reply.AccessToken)
		verify := maps.Clone(device)
		verify["code"], verify["accessToken"], verify["stay"], verify["isTrustedDevice"] = c.creds.OTP, reply.AccessToken, 1, false
		reply, key, err = r.encrypted(ctx, "user.2fa.loginVerify", verify, pub)
		if err != nil {
			return err
		}
	}
	if reply.Token == "" || len(key) == 0 {
		return errors.New("飞牛登录未返回有效会话")
	}
	c.session = fnosSession{token: reply.Token, longToken: reply.LongToken, key: key}
	r.key = key
	r.sensitive = append(r.sensitive, reply.Token, reply.LongToken)
	return nil
}
