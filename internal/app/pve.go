package app

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type pveStatus int

func (s pveStatus) Error() string {
	if s == http.StatusForbidden {
		return "PVE 权限不足（HTTP 403），请确认账号或 API Token 具备 VM.Allocate / VM.Clone / Datastore.AllocateSpace / Datastore.Audit 等权限"
	}
	return fmt.Sprintf("PVE 返回 HTTP %d", s)
}

type pveTicket struct {
	Ticket  string `json:"ticket"`
	CSRF    string `json:"CSRFPreventionToken"`
	expires time.Time
}

type pveClient struct {
	base   string
	mode   string
	auth   credential
	http   *http.Client
	now    func() time.Time
	mu     sync.Mutex
	ticket pveTicket
}

func (p *pveClient) request(ctx context.Context, method, path string, form url.Values, ticket pveTicket, out any) error {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, p.base+"/api2/json"+path, body)
	if err != nil {
		return errors.New("无法创建 PVE 请求")
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if p.mode == "token" {
		req.Header.Set("Authorization", "PVEAPIToken="+p.auth.Identity+"="+p.auth.Secret)
	}
	if ticket.Ticket != "" {
		req.AddCookie(&http.Cookie{Name: "PVEAuthCookie", Value: ticket.Ticket})
		if method != http.MethodGet {
			req.Header.Set("CSRFPreventionToken", ticket.CSRF)
		}
	}
	res, err := p.http.Do(req)
	if err != nil {
		var certificate *tls.CertificateVerificationError
		var record tls.RecordHeaderError
		switch {
		case errors.As(err, &certificate):
			return errors.New("PVE TLS 证书校验失败。请检查证书信任、有效期和主机名。确认使用自签证书后，可勾选「跳过自签 TLS 证书校验」")
		case errors.Is(err, http.ErrSchemeMismatch), errors.As(err, &record):
			return errors.New("PVE 地址的协议与目标端口不匹配。请检查 HTTP/HTTPS 设置，PVE 默认使用 https://主机:8006")
		case strings.Contains(err.Error(), "tls:"):
			return errors.New("PVE TLS 握手失败。请检查 HTTPS 端口、TLS 配置和反向代理设置")
		default:
			return errors.New("无法连接 PVE。请检查主机地址、端口和网络连通性")
		}
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return pveStatus(res.StatusCode)
	}

	var envelope struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&envelope); err != nil || len(envelope.Data) == 0 {
		return errors.New("PVE 返回的数据格式无效")
	}
	if out != nil {
		if err := json.Unmarshal(envelope.Data, out); err != nil {
			return errors.New("PVE 返回的数据格式无效")
		}
	}
	return nil
}

func (p *pveClient) login(ctx context.Context, rejected string) (pveTicket, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ticket.Ticket != "" && p.ticket.Ticket != rejected && p.now().Before(p.ticket.expires) {
		return p.ticket, nil
	}
	p.ticket = pveTicket{}
	var fresh pveTicket
	form := url.Values{"username": {p.auth.Identity}, "password": {p.auth.Secret}}
	if err := p.request(ctx, http.MethodPost, "/access/ticket", form, pveTicket{}, &fresh); err != nil {
		return pveTicket{}, err
	}
	if !strings.HasPrefix(fresh.Ticket, "PVE:") || fresh.CSRF == "" {
		return pveTicket{}, errors.New("PVE 未返回完整会话，请检查账号认证设置")
	}
	fresh.expires = p.now().Add(110 * time.Minute)
	p.ticket = fresh
	return fresh, nil
}

func (p *pveClient) call(ctx context.Context, method, path string, out any) error {
	return p.callForm(ctx, method, path, nil, out)
}

func (p *pveClient) callForm(ctx context.Context, method, path string, form url.Values, out any) error {
	if p.mode == "token" {
		return p.request(ctx, method, path, form, pveTicket{}, out)
	}
	ticket, err := p.login(ctx, "")
	if err != nil {
		return err
	}
	err = p.request(ctx, method, path, form, ticket, out)
	if err != pveStatus(http.StatusUnauthorized) {
		return err
	}
	ticket, err = p.login(ctx, ticket.Ticket)
	if err != nil {
		return err
	}
	return p.request(ctx, method, path, form, ticket, out)
}

type pveNode struct {
	Name   string `json:"node"`
	Status string `json:"status"`
}

type usage struct {
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
}

type hostStatus struct {
	CPU     float64       `json:"cpu"`
	Uptime  int64         `json:"uptime"`
	Load    []json.Number `json:"loadavg"`
	Memory  usage         `json:"memory"`
	Storage usage         `json:"rootfs"`
}

type guest struct {
	ID       int     `json:"vmid"`
	Name     string  `json:"name"`
	Status   string  `json:"status"`
	CPU      float64 `json:"cpu"`
	CPUs     int     `json:"cpus"`
	Mem      uint64  `json:"mem"`
	MaxMem   uint64  `json:"maxmem"`
	Uptime   *int64  `json:"uptime,omitempty"`
	Kind     string  `json:"kind"`
	Locked   bool    `json:"locked"`
	Template pveFlag `json:"template,omitempty"`
}

func (p *pveClient) nodes(ctx context.Context) ([]pveNode, error) {
	nodes := []pveNode{}
	err := p.call(ctx, http.MethodGet, "/nodes", &nodes)
	if nodes == nil {
		nodes = []pveNode{}
	}
	for _, n := range nodes {
		if !nodeName.MatchString(n.Name) {
			return nil, errors.New("PVE 返回了无效节点名")
		}
	}
	return nodes, err
}

func (p *pveClient) guests(ctx context.Context, node string) ([]guest, error) {
	out := []guest{}
	for _, kind := range []string{"qemu", "lxc"} {
		var items []guest
		if err := p.call(ctx, http.MethodGet, "/nodes/"+node+"/"+kind, &items); err != nil {
			return nil, err
		}
		for i := range items {
			items[i].Kind = kind
		}
		out = append(out, items...)
	}
	return out, nil
}

// PVE may encode boolean properties as JSON booleans or as 0/1.
type pveFlag bool

func (f *pveFlag) UnmarshalJSON(data []byte) error {
	switch string(data) {
	case "true", "1", `"1"`:
		*f = true
	case "false", "0", `"0"`, "null":
		*f = false
	default:
		return errors.New("PVE 返回了无效的布尔值")
	}
	return nil
}

type pveStorage struct {
	ID      string  `json:"storage"`
	Type    string  `json:"type"`
	Used    uint64  `json:"used"`
	Total   uint64  `json:"total"`
	Avail   uint64  `json:"avail"`
	Content string  `json:"content"`
	Active  pveFlag `json:"active"`
	Enabled pveFlag `json:"enabled"`
}

func (p *pveClient) backupStorages(ctx context.Context, nodePath string) ([]pveStorage, error) {
	return p.storagesByContent(ctx, nodePath, "backup")
}

func (s pveStorage) supports(content string) bool {
	return slices.ContainsFunc(strings.Split(s.Content, ","), func(value string) bool {
		return strings.TrimSpace(value) == content
	})
}

// An empty filter lets provisioning select multiple content types from one request.
func (p *pveClient) storagesByContent(ctx context.Context, nodePath, wantContent string) ([]pveStorage, error) {
	items := []pveStorage{}
	if err := p.call(ctx, http.MethodGet, nodePath+"/storage", &items); err != nil {
		return nil, err
	}
	available := []pveStorage{}
	for _, item := range items {
		if bool(item.Active) && bool(item.Enabled) && storageName.MatchString(item.ID) && (wantContent == "" || item.supports(wantContent)) {
			available = append(available, item)
		}
	}
	return available, nil
}

func (p *pveClient) nextID(ctx context.Context) (int, error) {
	var raw json.Number
	if err := p.call(ctx, http.MethodGet, "/cluster/nextid", &raw); err != nil {
		return 0, err
	}
	id, err := strconv.Atoi(raw.String())
	if err != nil || id < 100 || id > 999999999 {
		return 0, errors.New("PVE 返回了无效的实例 ID")
	}
	return id, nil
}

type pveContentItem struct {
	VolID  string `json:"volid"`
	Size   uint64 `json:"size"`
	Format string `json:"format"`
	Notes  string `json:"notes"`
}

func (p *pveClient) storageContent(ctx context.Context, nodePath, storage, content string) ([]pveContentItem, error) {
	items := []pveContentItem{}
	path := nodePath + "/storage/" + url.PathEscape(storage) + "/content?content=" + url.QueryEscape(content)
	err := p.call(ctx, http.MethodGet, path, &items)
	return items, err
}

type pveBridge struct {
	Iface    string  `json:"iface"`
	Active   pveFlag `json:"active"`
	CIDR     string  `json:"cidr,omitempty"`
	Comments string  `json:"comments,omitempty"`
}

func (p *pveClient) bridges(ctx context.Context, nodePath string) ([]pveBridge, error) {
	var items []pveBridge
	if err := p.call(ctx, http.MethodGet, nodePath+"/network?type=any_bridge", &items); err != nil {
		return nil, err
	}
	available := []pveBridge{}
	for _, item := range items {
		if bool(item.Active) && bridgeName.MatchString(item.Iface) {
			available = append(available, item)
		}
	}
	return available, nil
}

type pveBackup struct {
	Storage   string  `json:"storage"`
	VolID     string  `json:"volid"`
	VMID      int     `json:"vmid"`
	Size      uint64  `json:"size"`
	Created   int64   `json:"ctime"`
	Format    string  `json:"format"`
	Notes     string  `json:"notes"`
	Protected pveFlag `json:"protected"`
}

type pveLogLine struct {
	Number int    `json:"n"`
	Text   string `json:"t"`
}

type pveTask struct {
	UPID       string          `json:"upid"`
	Status     string          `json:"status"`
	ExitStatus string          `json:"exitstatus"`
	Type       string          `json:"type"`
	ID         json.RawMessage `json:"id"`
	StartTime  int64           `json:"starttime"`
	EndTime    *int64          `json:"endtime"`
	MoreLog    bool            `json:"more_log,omitempty"`
	Log        []pveLogLine    `json:"log"`
}
