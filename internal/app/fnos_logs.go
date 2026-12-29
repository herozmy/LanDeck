package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const fnosLogLimit = 512 << 10

var fnosLogANSI = regexp.MustCompile(`(?:\x1b\[|\x{9b})[0-?]*[ -/]*[@-~]`)

type fnosContainerLogs struct {
	ContainerID string    `json:"container_id"`
	Tail        int       `json:"tail"`
	Logs        string    `json:"logs"`
	Lines       int       `json:"lines"`
	Truncated   bool      `json:"truncated"`
	FetchedAt   time.Time `json:"fetched_at"`
}

func (a *app) logsFNOS(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	id := r.PathValue("container")
	if !fnosContainerID.MatchString(id) {
		fail(w, 400, "请提供完整的 64 位容器 ID")
		return
	}
	tail := 200
	query, err := url.ParseQuery(r.URL.RawQuery)
	if values, exists := query["tail"]; exists && len(values) == 1 && err == nil {
		tail, err = strconv.Atoi(values[0])
	}
	if err != nil || len(query["tail"]) > 1 || tail < 10 || tail > 2000 {
		fail(w, 400, "日志行数必须是 10 到 2000 之间的整数")
		return
	}
	client, err := a.fnosClient(rec, true)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	result := fnosContainerLogs{ContainerID: id, Tail: tail}
	reason := "飞牛登录失败或未返回有效会话，无法获取日志授权，请检查凭证和二次验证"
	err = client.runTimeout(r.Context(), 8*time.Second, func(ctx context.Context, rpc *fnosRPC) error {
		cookie := http.Cookie{Name: "ost", Value: client.session.token}
		if cookie.Value == "" || cookie.Valid() != nil {
			return errFNOSWebSocketAuth
		}
		params := url.Values{"container": {id}, "follow": {"true"}, "tail": {strconv.Itoa(tail)}}
		var body []byte
		req := fnosStreamRequest{
			path: "/docker/logs", rawQuery: params.Encode(), cookie: cookie.String(), upgrade: true,
			readOK: func(r io.Reader) error {
				var err error
				body, err = io.ReadAll(io.LimitReader(r, fnosLogLimit+1))
				return err
			},
		}
		reason = "无法连接飞牛容器日志接口，请检查网络及 Docker 服务"
		socket, err := req.open(ctx, client.url, client.insecure, client.dial)
		// Stopped containers may require a plain GET with only the container ID.
		if errors.Is(err, fnosHTTPStatus(http.StatusBadRequest)) || (err == nil && socket == nil && len(body) == 0) {
			req.upgrade = false
			req.rawQuery = url.Values{"container": {id}}.Encode()
			socket, err = req.open(ctx, client.url, client.insecure, client.dial)
		}
		if err != nil {
			var status fnosHTTPStatus
			switch {
			case errors.Is(err, errFNOSWebSocketAuth):
				reason = err.Error() + "，请检查飞牛登录会话及 Docker 日志权限"
			case errors.As(err, &status):
				reason = "无法获取飞牛容器日志，" + status.Error()
			}
			return err
		}
		if socket != nil {
			defer socket.close()
			reason = "读取飞牛容器日志失败，请重试"
			err = result.read(ctx, socket, rpc.sensitive)
		} else {
			result.Truncated = len(body) > fnosLogLimit
			result.clean(string(body[:min(len(body), fnosLogLimit)]), rpc.sensitive)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	})
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			reason = "读取飞牛容器日志超时，请重试"
		}
		fail(w, 502, reason)
		return
	}
	result.FetchedAt = time.Now().UTC()
	send(w, 200, result)
}

func (result *fnosContainerLogs) read(ctx context.Context, socket *fnosSocket, sensitive []string) error {
	deadline, _ := ctx.Deadline()
	if err := socket.SetDeadline(deadline); err != nil && !errors.Is(err, io.ErrClosedPipe) {
		return err
	}
	var log strings.Builder
	remaining := fnosLogLimit
	var idle time.Time
	for {
		body, err := socket.readMessageLimit(remaining, true)
		if errors.Is(err, io.EOF) || (errors.Is(err, os.ErrDeadlineExceeded) && !idle.IsZero() && idle.Before(deadline)) {
			break
		}
		if errors.Is(err, errFNOSMessageLimit) {
			log.Write(body)
			result.Truncated = true
			break
		}
		if err != nil {
			return err
		}
		remaining -= len(body)
		log.WriteString(fnosLogText(body))
		// A peer may close immediately after the last frame. Drain buffered data until EOF.
		idle = time.Now().Add(400 * time.Millisecond)
		if err := socket.SetReadDeadline(minTime(deadline, idle)); err != nil && !errors.Is(err, io.ErrClosedPipe) {
			return err
		}
	}
	result.clean(log.String(), sensitive)
	return nil
}

func (result *fnosContainerLogs) clean(text string, sensitive []string) {
	text = fnosLogANSI.ReplaceAllString(text, "")
	text = strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(text, ""))
	for _, secret := range sensitive {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "***"[:min(3, len(secret))])
		}
	}
	text = strings.TrimSuffix(text, "\n")
	if text != "" {
		result.Lines = strings.Count(text, "\n") + 1
	}
	for result.Lines > result.Tail {
		_, text, _ = strings.Cut(text, "\n")
		result.Lines--
		result.Truncated = true
	}
	result.Logs = text
}

func fnosLogText(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return string(body)
	}
	var value any
	if json.Unmarshal(trimmed, &value) == nil {
		if text, ok := fnosLogValue(value, 0); ok {
			return text
		}
	}
	return string(body)
}

func fnosLogValue(value any, depth int) (string, bool) {
	if depth > 4 {
		return "", false
	}
	switch v := value.(type) {
	case string:
		return v, true
	case map[string]any:
		for _, key := range []string{"data", "log", "message"} {
			switch field := v[key].(type) {
			case string, []any:
				return fnosLogValue(field, depth+1)
			}
		}
	case []any:
		var out strings.Builder
		for i, entry := range v {
			line, ok := fnosLogValue(entry, depth+1)
			if !ok {
				return "", false
			}
			out.WriteString(line)
			if i < len(v)-1 && !strings.HasSuffix(line, "\n") {
				out.WriteByte('\n')
			}
		}
		return out.String(), true
	}
	return "", false
}
