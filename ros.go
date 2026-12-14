package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
)

type rosRow map[string]string

type rosClient struct {
	base   string
	creds  credential
	http   *http.Client
	redact func(string) string
}

func rosRedactor(creds credential) func(string) string {
	pair := creds.Identity + ":" + creds.Secret
	secrets := []string{base64.StdEncoding.EncodeToString([]byte(pair))}
	for _, secret := range []string{creds.Identity, creds.Secret} {
		if secret != "" {
			secrets = append(secrets, secret, url.QueryEscape(secret), url.PathEscape(secret))
		}
	}
	slices.SortFunc(secrets, func(a, b string) int { return len(b) - len(a) })
	args := make([]string, 0, len(secrets)*2)
	for _, secret := range secrets {
		args = append(args, secret, "[已隐藏]")
	}
	return strings.NewReplacer(args...).Replace
}

type rosHTTPError struct {
	status int
	detail string
}

func (e rosHTTPError) Error() string {
	if e.detail != "" {
		return fmt.Sprintf("RouterOS HTTP %d · %s", e.status, e.detail)
	}
	return fmt.Sprintf("RouterOS HTTP %d", e.status)
}

func rosConnectionError(err error) error {
	// Transport errors may include request URLs or certificate details. Only return fixed messages.
	detail := strings.ToLower(err.Error())
	var verify *tls.CertificateVerificationError
	var unknown x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var hostname x509.HostnameError
	var network net.Error
	var alert tls.AlertError
	switch {
	case errors.As(err, &verify), errors.As(err, &unknown), errors.As(err, &invalid),
		errors.As(err, &hostname), strings.Contains(detail, "x509:"):
		return errors.New("RouterOS TLS 证书校验失败，自签证书请勾选「跳过自签 TLS 证书校验」")
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, syscall.ETIMEDOUT),
		errors.As(err, &network) && network.Timeout():
		return errors.New("RouterOS 连接超时，请检查地址、端口与 /ip service address 白名单")
	case errors.As(err, &alert), strings.Contains(detail, "tls: handshake failure"), strings.Contains(detail, "remote error: tls:"):
		return errors.New("RouterOS TLS 握手失败，请确认路由器 www-ssl 已绑定有效证书")
	case errors.Is(err, syscall.ECONNREFUSED), strings.Contains(detail, "connection refused"):
		return errors.New("RouterOS 拒绝连接，请检查 www-ssl / www 服务及端口是否开启")
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH), strings.Contains(detail, "no route to host"):
		return errors.New("无法路由到 RouterOS 主机（若在 macOS 运行，请从系统终端启动并确认本地网络权限）")
	default:
		return errors.New("RouterOS 连接失败")
	}
}

func (c rosClient) request(ctx context.Context, method, path string, body rosRow) ([]rosRow, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, payload)
	if err != nil {
		return nil, errors.New("RouterOS 请求地址无效")
	}
	req.SetBasicAuth(c.creds.Identity, c.creds.Secret)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, rosConnectionError(err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		data, _ := io.ReadAll(io.LimitReader(res.Body, 8<<10))
		var detail struct {
			Message string
			Detail  string
		}
		// Only expose a complete JSON error. A truncated body may contain a partial credential.
		if len(data) < 8<<10 && json.Unmarshal(data, &detail) == nil {
			msg := strings.TrimSpace(strings.Map(func(r rune) rune {
				if unicode.IsControl(r) {
					return ' '
				}
				return r
			}, c.redact(detail.Message+" "+detail.Detail)))
			if len(msg) > 0 && len(msg) <= 512 {
				return nil, rosHTTPError{res.StatusCode, msg}
			}
		}
		return nil, rosHTTPError{status: res.StatusCode}
	}
	const maxResponse = 8 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse {
		return nil, errors.New("RouterOS 响应读取失败或超出大小限制")
	}
	data = bytes.TrimSpace(data)
	rows := []rosRow{}
	if len(data) == 0 {
		return rows, nil
	}
	if data[0] == '{' {
		var row rosRow
		err = json.Unmarshal(data, &row)
		rows = append(rows, row)
	} else {
		err = json.Unmarshal(data, &rows)
	}
	if err != nil {
		return nil, errors.New("RouterOS 响应格式无效")
	}
	return rows, nil
}

func (c rosClient) get(ctx context.Context, path, fields string) ([]rosRow, error) {
	return c.request(ctx, http.MethodGet, path+"?.proplist="+url.QueryEscape(fields), nil)
}

func firstROS(rows []rosRow) rosRow {
	if len(rows) == 0 {
		return nil
	}
	return rows[0]
}

func (c rosClient) public(rows []rosRow, fields string) []rosRow {
	out := make([]rosRow, 0, len(rows))
	keys := strings.Split(fields, ",")
	for _, row := range rows {
		item := rosRow{}
		for _, key := range keys {
			if value, ok := row[key]; ok {
				item[key] = c.redact(value)
			}
		}
		out = append(out, item)
	}
	return out
}

const rosResourceFields = "board-name,version,architecture-name,uptime,cpu,cpu-count,cpu-load,total-memory,free-memory,total-hdd-space,free-hdd-space"
const rosHealthFields = "name,value,type,temperature,cpu-temperature,board-temperature"
const rosInterfaceFields = ".id,name,type,running,disabled,comment,rx-byte,tx-byte"
const rosFirewallFields = ".id,chain,action,protocol,src-address,dst-address,in-interface,out-interface,disabled,dynamic,comment,bytes,packets"

type AccountAccess struct {
	Known    bool `json:"known"`
	Writable bool `json:"writable"`
	API      bool `json:"api"`
	RESTAPI  bool `json:"rest_api"`
	Test     bool `json:"test"`
}

func (c rosClient) accountAccess(ctx context.Context) (AccountAccess, string) {
	users, err := c.get(ctx, "/user", "name,group")
	if err != nil {
		return AccountAccess{}, "无法读取 /rest/user，无法确认权限级别"
	}
	groups, err := c.get(ctx, "/user/group", "name,policy")
	if err != nil {
		return AccountAccess{}, "无法读取 /rest/user/group，无法确认权限级别"
	}
	for _, user := range users {
		if user["name"] != c.creds.Identity || user["group"] == "" {
			continue
		}
		for _, group := range groups {
			if group["name"] != user["group"] {
				continue
			}
			flags := map[string]bool{}
			for _, flag := range strings.FieldsFunc(group["policy"], func(r rune) bool { return r == ',' || unicode.IsSpace(r) }) {
				if !strings.HasPrefix(flag, "!") {
					flags[strings.ToLower(flag)] = true
				}
			}
			return AccountAccess{Known: true, Writable: flags["write"], API: flags["api"], RESTAPI: flags["rest-api"], Test: flags["test"]}, ""
		}
	}
	return AccountAccess{}, "未找到当前账号的用户组，无法确认权限级别"
}

type rosSystem struct {
	Resource rosRow   `json:"resource"`
	Identity string   `json:"identity"`
	Model    string   `json:"model"`
	Health   []rosRow `json:"health"`
}

func (c rosClient) system(ctx context.Context) (rosSystem, error) {
	rows, err := c.get(ctx, "/system/resource", rosResourceFields)
	if err != nil {
		return rosSystem{}, err
	}
	if len(rows) == 0 {
		return rosSystem{}, errors.New("RouterOS 未返回系统资源")
	}
	out := rosSystem{Resource: firstROS(c.public(rows[:1], rosResourceFields))}
	out.Model = out.Resource["board-name"]
	var wg sync.WaitGroup
	wg.Go(func() {
		rows, _ := c.get(ctx, "/system/routerboard", "model")
		if model := firstROS(rows)["model"]; model != "" {
			out.Model = c.redact(model)
		}
	})
	wg.Go(func() {
		rows, _ := c.get(ctx, "/system/identity", "name")
		out.Identity = c.redact(firstROS(rows)["name"])
	})
	wg.Go(func() {
		rows, _ := c.get(ctx, "/system/health", rosHealthFields)
		out.Health = c.public(rows, rosHealthFields)
	})
	wg.Wait()
	return out, nil
}

type rosDashboard struct {
	System      rosSystem           `json:"system"`
	Interfaces  []rosRow            `json:"interfaces"`
	Addresses   []rosRow            `json:"addresses"`
	DHCPClients []rosRow            `json:"dhcp_clients"`
	Routes      []rosRow            `json:"routes"`
	Leases      []rosRow            `json:"leases"`
	Peers       []rosRow            `json:"peers"`
	Firewall    map[string][]rosRow `json:"firewall"`
	Logs        []rosRow            `json:"logs"`
	Warnings    []string            `json:"warnings"`
}

type rosTraffic struct {
	Interfaces []rosRow `json:"interfaces"`
	Warnings   []string `json:"warnings"`
}

type rosCounterSample struct {
	at    time.Time
	bytes [2]uint64
	valid [2]bool
	rate  rosRow
}

var rosByteFields = [2]string{"rx-byte", "tx-byte"}
var rosRateFields = [2]string{"rx-bits-per-second", "tx-bits-per-second"}

func (a *app) rosByteRates(rec record, rows []rosRow, at time.Time) map[string]rosRow {
	a.rosMu.Lock()
	defer a.rosMu.Unlock()
	rates := make(map[string]rosRow, len(rows))
	current, ok := a.store.get(rec.ID)
	if !ok || current.Adapter != "ros" || !sameCredential(rec, current) {
		return rates
	}
	previous := a.rosCounters[rec.ID]
	next := make(map[string]rosCounterSample, len(rows))
	for _, row := range rows {
		name := row["name"]
		if name == "" || row["running"] != "true" {
			continue
		}
		old := previous[name]
		if !at.After(old.at) {
			next[name], rates[name] = old, old.rate
			continue
		}
		elapsed := at.Sub(old.at)
		// Preserve the baseline when two readers sample almost simultaneously.
		if elapsed < 250*time.Millisecond {
			next[name], rates[name] = old, old.rate
			continue
		}
		sample := rosCounterSample{at: at}
		rate := rosRow{}
		for i, field := range rosByteFields {
			value, err := strconv.ParseUint(row[field], 10, 64)
			sample.bytes[i], sample.valid[i] = value, err == nil
			if sample.valid[i] && old.valid[i] && value >= old.bytes[i] && elapsed <= time.Minute {
				rate[rosRateFields[i]] = strconv.FormatFloat(float64(value-old.bytes[i])*8/elapsed.Seconds(), 'f', 0, 64)
			}
		}
		sample.rate = rate
		next[name], rates[name] = sample, rate
	}
	a.rosCounters[rec.ID] = next
	return rates
}

func (a *app) collectROSTraffic(ctx context.Context, rec record, c rosClient) (rosTraffic, error) {
	rows, err := c.get(ctx, "/interface", rosInterfaceFields)
	if err != nil {
		return rosTraffic{}, err
	}
	out := rosTraffic{Warnings: []string{}}
	at := time.Now()
	type monitorPort struct{ name, selector string }
	var ports []monitorPort
	var selectors []string
	needsCounters := false
	for _, row := range rows {
		name := row["name"]
		needsCounters = needsCounters || row["rx-byte"] == "" || row["tx-byte"] == ""
		if row["running"] != "true" || name == "" || row["type"] == "loopback" || name == "lo" {
			continue
		}
		selector := name
		if strings.Contains(name, ",") {
			selector = row[".id"]
			if !rosID.MatchString(selector) {
				continue
			}
		}
		ports = append(ports, monitorPort{name, selector})
		selectors = append(selectors, selector)
	}

	rates := map[string]rosRow{}
	var wg sync.WaitGroup
	if len(ports) > 0 {
		wg.Go(func() {
			limit, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			batch, stop := context.WithTimeout(limit, 2*time.Second)
			samples, _ := c.request(batch, "POST", "/interface/monitor-traffic", rosRow{"interface": strings.Join(selectors, ","), "once": ""})
			stop()
			for _, sample := range samples {
				rates[sample["name"]] = sample
			}
			var missing []monitorPort
			for _, port := range ports {
				rate := rates[port.name]
				if rate[rosRateFields[0]] == "" || rate[rosRateFields[1]] == "" {
					missing = append(missing, port)
				}
			}
			// The batch already was a per-interface request when only one port was selected.
			if len(ports) == 1 || len(missing) == 0 {
				return
			}
			singles := make([]rosRow, len(missing))
			var workers sync.WaitGroup
			count := min(len(missing), 4)
			for worker := range count {
				workers.Go(func() {
					for i := worker; i < len(missing) && limit.Err() == nil; i += count {
						port := missing[i]
						samples, _ := c.request(limit, "POST", "/interface/monitor-traffic", rosRow{"interface": port.selector, "once": ""})
						for _, sample := range samples {
							if sample["name"] == port.name {
								singles[i] = sample
								break
							}
						}
					}
				})
			}
			workers.Wait()
			for i, sample := range singles {
				if sample == nil {
					continue
				}
				name := missing[i].name
				if rates[name] == nil {
					rates[name] = rosRow{}
				}
				for _, field := range rosRateFields {
					if _, err := strconv.ParseUint(sample[field], 10, 64); err == nil {
						rates[name][field] = sample[field]
					}
				}
			}
		})
	}
	if needsCounters {
		wg.Go(func() {
			stats, _ := c.request(ctx, "POST", "/interface/print", rosRow{"stats": "", ".proplist": "name,rx-byte,tx-byte"})
			counters := map[string]rosRow{}
			for _, row := range stats {
				counters[row["name"]] = row
			}
			for _, row := range rows {
				for _, key := range rosByteFields {
					if row[key] == "" {
						if value, err := strconv.ParseUint(counters[row["name"]][key], 10, 64); err == nil {
							row[key] = strconv.FormatUint(value, 10)
						}
					}
				}
			}
		})
	}
	wg.Wait()

	fallback := a.rosByteRates(rec, rows, at)
	out.Interfaces = c.public(rows, rosInterfaceFields)
	for i, row := range rows {
		public := out.Interfaces[i]
		public["locked"] = strconv.FormatBool(a.store.locked(rosLockKey(rec, "interface", row[".id"])))
		for _, field := range rosRateFields {
			if rate, err := strconv.ParseUint(rates[row["name"]][field], 10, 64); err == nil {
				public[field] = strconv.FormatUint(rate, 10)
			} else if rate := fallback[row["name"]][field]; rate != "" {
				public[field] = rate
			}
		}
	}
	for _, row := range out.Interfaces {
		if row["running"] == "true" && row["type"] != "loopback" && row["name"] != "lo" &&
			(row[rosRateFields[0]] == "" || row[rosRateFields[1]] == "") {
			out.Warnings = append(out.Warnings, "部分接口实时流量暂不可用")
			break
		}
	}
	return out, nil
}

func (a *app) rosDashboard(ctx context.Context, rec record, c rosClient) (rosDashboard, error) {
	out := rosDashboard{Firewall: map[string][]rosRow{}, Warnings: []string{}}
	var systemErr, trafficErr error
	var traffic rosTraffic
	var wg sync.WaitGroup
	wg.Go(func() { out.System, systemErr = c.system(ctx) })
	wg.Go(func() { traffic, trafficErr = a.collectROSTraffic(ctx, rec, c) })
	type section struct {
		path, fields string
		dst          *[]rosRow
		err          error
	}
	var filter, nat, mangle []rosRow
	items := []section{
		{path: "/ip/address", fields: ".id,address,network,interface,disabled,dynamic", dst: &out.Addresses},
		{path: "/ip/dhcp-client", fields: ".id,interface,address,gateway,status,disabled", dst: &out.DHCPClients},
		{path: "/ip/route", fields: ".id,dst-address,gateway,immediate-gw,distance,active,routing-table,comment", dst: &out.Routes},
		{path: "/ip/dhcp-server/lease", fields: ".id,address,mac-address,host-name,server,status,dynamic,expires-after,comment", dst: &out.Leases},
		{path: "/interface/wireguard/peers", fields: ".id,interface,allowed-address,current-endpoint-address,last-handshake,rx,tx,disabled,comment", dst: &out.Peers},
		{path: "/ip/firewall/filter", fields: rosFirewallFields, dst: &filter},
		{path: "/ip/firewall/nat", fields: rosFirewallFields, dst: &nat},
		{path: "/ip/firewall/mangle", fields: rosFirewallFields, dst: &mangle},
		{path: "/log", fields: ".id,time,topics,message", dst: &out.Logs},
	}
	for i := range items {
		item := &items[i]
		wg.Go(func() {
			rows, err := c.get(ctx, item.path, item.fields)
			item.err = err
			if item.path == "/log" && len(rows) > 100 {
				rows = rows[len(rows)-100:]
			}
			public := c.public(rows, item.fields)
			switch item.path {
			case "/ip/dhcp-server/lease":
				for i, row := range rows {
					public[i]["locked"] = strconv.FormatBool(a.store.locked(rosLockKey(rec, "lease", row[".id"])))
				}
			case "/ip/firewall/filter", "/ip/firewall/nat", "/ip/firewall/mangle":
				for i, row := range rows {
					public[i]["locked"] = strconv.FormatBool(a.store.locked(rosLockKey(rec, strings.TrimPrefix(item.path, "/ip/firewall/"), row[".id"])))
				}
			}
			*item.dst = public
		})
	}
	wg.Wait()
	for _, item := range items {
		if item.err != nil && item.dst != &out.Peers {
			out.Warnings = append(out.Warnings, "无法读取 "+item.path)
		}
	}
	if systemErr != nil {
		return rosDashboard{}, systemErr
	}
	if trafficErr != nil {
		out.Interfaces = []rosRow{}
		out.Warnings = append(out.Warnings, "无法读取 /interface")
	} else {
		out.Interfaces = traffic.Interfaces
		out.Warnings = append(out.Warnings, traffic.Warnings...)
	}
	out.Firewall["filter"], out.Firewall["nat"], out.Firewall["mangle"] = filter, nat, mangle
	return out, nil
}
