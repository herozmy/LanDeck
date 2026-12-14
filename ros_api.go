package main

import (
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

var rosID = regexp.MustCompile(`^\*[0-9A-Fa-f]+$`)
var rosHostnameLabel = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

func (a *app) prepareROS(in serviceInput, out, old record) (record, error) {
	if in.AuthMode != "password" {
		return record{}, errors.New("RouterOS 需要账号密码认证")
	}
	u, _ := url.Parse(out.URL)
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return record{}, errors.New("RouterOS 地址不可包含查询参数或片段")
	}
	c := credential{Identity: strings.TrimSpace(in.Username), Secret: in.Password}
	if old.Adapter == "ros" && old.HasCredential && c.Identity == "" && credentialSecurityChanged(old, out) {
		return record{}, credentialReentryError("RouterOS ")
	}
	if old.Adapter == "ros" && old.URL == out.URL && old.HasCredential && c.Identity == "" {
		if c.Secret == "" {
			out.Credential, out.HasCredential = old.Credential, true
			return out, nil
		}
		saved, err := a.store.decrypt(old)
		if err != nil {
			return record{}, errors.New("无法读取已保存的 RouterOS 凭证，请重新填写")
		}
		c.Identity = saved.Identity
	}
	if c.Identity == "" || len(c.Identity) > 256 || strings.ContainsRune(c.Identity, ':') ||
		strings.ContainsFunc(c.Identity, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return record{}, errors.New("请填写有效的 RouterOS 用户名")
	}
	if c.Secret == "" || len(c.Secret) > 4096 {
		return record{}, errors.New("请填写 RouterOS 登录密码（最多 4096 字节）")
	}
	var err error
	out.Credential, err = a.store.encrypt(out, c)
	out.HasCredential = err == nil
	return out, err
}

func (a *app) rosClient(rec record) (rosClient, error) {
	creds, err := a.store.decrypt(rec)
	if err != nil {
		return rosClient{}, errors.New("无法读取已保存的 RouterOS 凭证，请重新填写")
	}
	base := strings.TrimRight(rec.URL, "/")
	if !strings.HasSuffix(base, "/rest") {
		base += "/rest"
	}
	return rosClient{base: base, creds: creds, http: a.upstream(rec.Insecure), redact: rosRedactor(creds)}, nil
}

func (a *app) savedROS(w http.ResponseWriter, r *http.Request) (record, rosClient, bool) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok || rec.Adapter != "ros" {
		fail(w, 404, "RouterOS 服务不存在")
		return record{}, rosClient{}, false
	}
	client, err := a.rosClient(rec)
	if err != nil {
		fail(w, 502, err.Error())
	}
	return rec, client, err == nil
}

func (a *app) testROS(w http.ResponseWriter, r *http.Request) {
	var in serviceInput
	if !decode(w, r, &in) {
		return
	}
	if in.Adapter != "ros" {
		fail(w, 400, "请选择 RouterOS 适配器")
		return
	}
	id := in.ID
	var old record
	if id == "" {
		id = randomID()
	} else {
		var ok bool
		old, ok = a.store.get(id)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	}
	rec, err := a.prepare(in, id, old)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	client, err := a.rosClient(rec)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: old.ID, ServiceName: client.redact(rec.Name), Action: "test", Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	system, err := client.system(r.Context())
	if !a.finishAudit(w, entry.ID, "连接成功", err) {
		return
	}

	access, warning := client.accountAccess(r.Context())
	warnings := []string{}
	if warning != "" {
		warnings = append(warnings, warning)
	}
	if access.Known {
		for _, policy := range []struct {
			name    string
			allowed bool
		}{{"api", access.API}, {"rest-api", access.RESTAPI}, {"test", access.Test}} {
			if !policy.allowed {
				warnings = append(warnings, "用户组缺少 "+policy.name+" 权限")
			}
		}
	}
	if len(system.Health) == 0 {
		warnings = append(warnings, "设备未提供可读取的硬件传感器")
	}
	u, _ := url.Parse(rec.URL)
	send(w, 200, struct {
		rosSystem
		Transport string        `json:"transport"`
		Access    AccountAccess `json:"access"`
		Warnings  []string      `json:"warnings"`
	}{system, u.Scheme, access, warnings})
}

func (a *app) dashboardROS(w http.ResponseWriter, r *http.Request) {
	rec, client, ok := a.savedROS(w, r)
	if !ok {
		return
	}
	out, err := a.rosDashboard(r.Context(), rec, client)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, out)
}

func (a *app) trafficROS(w http.ResponseWriter, r *http.Request) {
	rec, client, ok := a.savedROS(w, r)
	if !ok {
		return
	}
	out, err := a.collectROSTraffic(r.Context(), rec, client)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, out)
}

func (a *app) forgetROSCounters(id string) {
	a.rosMu.Lock()
	defer a.rosMu.Unlock()
	delete(a.rosCounters, id)
}

func (a *app) changeROS(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		kind, target := r.PathValue("kind"), r.PathValue("ruleID")
		var path string
		switch {
		case r.PathValue("name") != "":
			kind, target, path = "interface", r.PathValue("name"), "/interface"
		case r.PathValue("leaseID") != "":
			kind, target, path = "lease", r.PathValue("leaseID"), "/ip/dhcp-server/lease"
		case kind == "filter" || kind == "nat" || kind == "mangle":
			path = "/ip/firewall/" + kind
		default:
			fail(w, 400, "防火墙规则类型无效")
			return
		}
		if len(target) > 256 || (kind != "interface" && !rosID.MatchString(target)) ||
			strings.ContainsFunc(target, unicode.IsControl) {
			fail(w, 400, "RouterOS 对象无效")
			return
		}

		var input struct {
			Disabled  *bool   `json:"disabled"`
			Locked    *bool   `json:"locked"`
			Comment   *string `json:"comment"`
			Confirmed bool    `json:"confirmed"`
		}
		if action == "lock" || action == "comment" || action == "toggle" {
			if !decode(w, r, &input) {
				return
			}
			if action == "toggle" && input.Disabled == nil {
				fail(w, 400, "请指定接口或规则的目标启停状态")
				return
			}
			if (action == "lock" && input.Locked == nil) ||
				(action == "comment" && (input.Comment == nil || len(*input.Comment) > 1024)) {
				fail(w, 400, "请指定锁定状态或有效备注")
				return
			}
			if action == "lock" && !*input.Locked && !input.Confirmed {
				fail(w, 400, "解除核心锁定需要二次确认")
				return
			}
		}
		a.changeMu.Lock()
		defer a.changeMu.Unlock()
		rec, client, ok := a.savedROS(w, r)
		if !ok {
			return
		}

		ctx := r.Context()
		id := strings.ToUpper(target)
		var row rosRow
		var err error
		if kind == "interface" {
			var rows []rosRow
			rows, err = client.get(ctx, path, ".id,name,disabled")
			for _, candidate := range rows {
				if candidate["name"] == target && rosID.MatchString(candidate[".id"]) {
					row, id = candidate, candidate[".id"]
					break
				}
			}
		}

		key := rosLockKey(rec, kind, id)
		entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: client.redact(rec.Name),
			Action: action, Target: client.redact("ros/" + kind + "/" + target), Result: "发起"}
		if err == nil && kind == "interface" && row == nil {
			entry.Result = "接口不存在"
			if e := a.store.addAudit(entry); e != nil {
				internal(w, e)
				return
			}
			fail(w, 404, entry.Result)
			return
		}
		if err == nil && action == "lock" {
			if err := a.store.update(func(st *state) error {
				entry.Result = "已开启核心锁定"
				if *input.Locked {
					st.Locks[key] = true
				} else {
					delete(st.Locks, key)
					entry.Action, entry.Result = "unlock", "已解除核心锁定"
				}
				st.Audit = append(st.Audit, entry)
				return nil
			}); err != nil {
				internal(w, err)
				return
			}
			send(w, 200, map[string]bool{"locked": *input.Locked})
			return
		}
		blocked := err == nil && action != "lock" && a.store.locked(key)
		if blocked {
			entry.Result = "核心锁定已拦截"
		}
		if e := a.store.addAudit(entry); e != nil {
			internal(w, e)
			return
		}
		if blocked {
			fail(w, 409, entry.Result)
			return
		}

		// RouterOS expects the literal star in validated REST object IDs.
		itemPath := path + "/" + id
		if err == nil {
			switch action {
			case "toggle":
				if row == nil {
					var rows []rosRow
					rows, err = client.get(ctx, itemPath, "disabled,dynamic")
					row = firstROS(rows)
				}
				if err == nil {
					switch {
					case row["dynamic"] == "true":
						err = errors.New("动态规则不可修改")
					case row["disabled"] != "true" && row["disabled"] != "false":
						err = errors.New("无法确认启停状态")
					case row["disabled"] != strconv.FormatBool(*input.Disabled):
						_, err = client.request(ctx, "PATCH", itemPath, rosRow{"disabled": strconv.FormatBool(*input.Disabled)})
					}
				}
			case "static":
				_, err = client.request(ctx, "POST", path+"/make-static", rosRow{"numbers": id})
			case "comment":
				_, err = client.request(ctx, "PATCH", itemPath, rosRow{"comment": *input.Comment})
			}
		}
		if a.finishAudit(w, entry.ID, "操作成功", err) {
			send(w, 200, map[string]string{"status": "ok"})
		}
	}
}

func validROSTarget(target string) bool {
	if ip, err := netip.ParseAddr(target); err == nil {
		return ip.Zone() == ""
	}
	target = strings.TrimSuffix(target, ".")
	if len(target) == 0 || len(target) > 253 {
		return false
	}
	for _, label := range strings.Split(target, ".") {
		if !rosHostnameLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func (a *app) pingROS(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Target string `json:"target"`
		Count  int    `json:"count"`
	}
	if !decode(w, r, &in) {
		return
	}
	in.Target = strings.TrimSpace(in.Target)
	if in.Count < 1 || in.Count > 5 || !validROSTarget(in.Target) {
		fail(w, 400, "请输入有效的 IP 或主机名，次数须为 1–5")
		return
	}
	rec, client, ok := a.savedROS(w, r)
	if !ok {
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: client.redact(rec.Name),
		Action: "ping", Target: client.redact(in.Target), Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	body := rosRow{"address": in.Target, "count": strconv.Itoa(in.Count), "interval": "500ms"}
	rows, err := client.request(r.Context(), "POST", "/tool/ping", body)
	var upstream rosHTTPError
	if errors.As(err, &upstream) && upstream.status == http.StatusNotFound {
		rows, err = client.request(r.Context(), "POST", "/ping", body)
	}
	if a.finishAudit(w, entry.ID, "诊断完成", err) {
		send(w, 200, client.public(rows, "seq,host,size,ttl,time,status,sent,received,packet-loss,min-rtt,avg-rtt,max-rtt"))
	}
}
