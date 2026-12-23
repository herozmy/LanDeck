package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
)

// A full ID prevents Docker's name and short-ID aliases from bypassing a lock.
var fnosContainerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

var fnosPowerMethods = map[string]string{
	"start": "appcgi.dockermgr.containerStart", "stop": "appcgi.dockermgr.containerStop",
	"restart": "appcgi.dockermgr.containerRestart",
}

func (a *app) prepareFNOS(in serviceInput, out, old record) (record, error) {
	out.AuthMode = "password"
	c := credential{Identity: strings.TrimSpace(in.Username), Secret: in.Password, OTP: strings.TrimSpace(in.OTP)}
	if old.Adapter == "fnos" && old.HasCredential && c.Identity == "" && credentialSecurityChanged(old, out) {
		return record{}, credentialReentryError("飞牛")
	}
	if old.Adapter == "fnos" && old.URL == out.URL && old.HasCredential && c.Identity == "" {
		if c.Secret == "" && c.OTP == "" {
			out.Credential, out.HasCredential = old.Credential, true
			return out, nil
		}
		saved, err := a.store.decrypt(old)
		if err != nil {
			return record{}, errors.New("无法读取已保存的飞牛凭证，请重新填写")
		}
		c.Identity = saved.Identity
		if c.Secret == "" {
			c.Secret = saved.Secret
		}
	}
	if c.Identity == "" || len(c.Identity) > 256 || strings.ContainsFunc(c.Identity, unicode.IsSpace) {
		return record{}, errors.New("请填写有效的飞牛管理员账号")
	}
	if c.Secret == "" || len(c.Secret) > 4096 {
		return record{}, errors.New("请填写飞牛登录密码（最多 4096 字节）")
	}
	if c.OTP != "" && !fnosOTP.MatchString(c.OTP) {
		return record{}, errors.New("二次验证码必须是 6 位数字")
	}
	var err error
	out.Credential, err = a.store.encrypt(out, c)
	out.HasCredential = err == nil
	return out, err
}

type cachedFNOS struct {
	record record
	client *fnosClient
}

func (a *app) forgetFNOS(id string) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	delete(a.fnos, id)
}

func (a *app) fnosClient(rec record, saved bool) (*fnosClient, error) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	if cached := a.fnos[rec.ID]; cached.client != nil && sameCredential(cached.record, rec) {
		return cached.client, nil
	}
	c, err := a.store.decrypt(rec)
	if err != nil {
		return nil, errors.New("无法读取已保存的飞牛凭证，请重新填写")
	}
	client := a.testedFNOS
	if client == nil || time.Now().After(a.testedFNOSUntil) || client.url != rec.URL ||
		client.insecure != rec.Insecure || client.creds != c {
		client = newFNOSClient(rec, c, a.dialTCP)
	}
	if saved {
		a.fnos[rec.ID] = cachedFNOS{record: rec, client: client}
		if a.testedFNOS == client {
			a.testedFNOS = nil
		}
	}
	return client, nil
}

func (a *app) savedFNOS(w http.ResponseWriter, r *http.Request) (record, bool) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok || rec.Adapter != "fnos" {
		fail(w, 404, "飞牛 NAS 服务不存在")
		return record{}, false
	}
	return rec, true
}

func (a *app) runFNOS(ctx context.Context, rec record, saved bool, run func(context.Context, *fnosRPC) error) (*fnosClient, error) {
	client, err := a.fnosClient(rec, saved)
	if err != nil {
		return nil, err
	}
	return client, client.run(ctx, run)
}

func (a *app) testFNOS(w http.ResponseWriter, r *http.Request) {
	var in serviceInput
	if !decode(w, r, &in) {
		return
	}
	if in.Adapter != "fnos" {
		fail(w, 400, "请选择飞牛 NAS 适配器")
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
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: old.ID, ServiceName: rec.Name, Action: "test", Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	var host fnosHost
	client, err := a.runFNOS(r.Context(), rec, false, func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		host, err = rpc.hostInfo(ctx)
		return err
	})
	if !a.finishAudit(w, entry.ID, "连接成功", err) {
		return
	}
	// The first saved read can reuse a successful test without consuming the OTP again.
	a.cacheMu.Lock()
	a.testedFNOS, a.testedFNOSUntil = client, time.Now().Add(2*time.Minute)
	a.cacheMu.Unlock()
	send(w, 200, host)
}

func (a *app) dashboardFNOS(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	var dashboard fnosDashboard
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		dashboard, err = rpc.dashboard(ctx)
		return err
	})
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	a.store.mu.RLock()
	for i := range dashboard.Containers {
		c := &dashboard.Containers[i]
		c.Locked = a.store.state.Locks[fnosLockKey(rec, c.ID)]
	}
	a.store.mu.RUnlock()
	send(w, 200, dashboard)
}

func (a *app) powerFNOS(w http.ResponseWriter, r *http.Request) {
	container := r.PathValue("container")
	if !fnosContainerID.MatchString(container) {
		fail(w, 400, "请使用完整的 Docker 容器 ID")
		return
	}
	var in struct {
		Action    string `json:"action"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	method, ok := fnosPowerMethods[in.Action]
	if !ok {
		fail(w, 400, "容器电源操作无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Action: in.Action, Target: "docker/" + container, Result: "发起"}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "Compose 正在部署，请等待任务结束后操作容器")
		return
	}
	status := 0
	if a.store.locked(fnosLockKey(rec, container)) {
		status, entry.Result = 409, "核心锁定已拦截"
	} else if in.Action != "start" && !in.Confirmed {
		status, entry.Result = 400, "需要二次确认"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if status != 0 {
		fail(w, status, entry.Result)
		return
	}
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		return rpc.call(ctx, method, map[string]any{"containerId": container}, nil)
	})
	// fnOS may close its management socket while restarting a container. The
	// command can have taken effect even though its acknowledgement was lost.
	// Report that ambiguity explicitly instead of inviting an unsafe retry.
	if in.Action == "restart" && errors.Is(err, net.ErrClosed) {
		const result = "重启请求已发送，但飞牛在返回确认前关闭连接；请刷新容器状态核实，勿立即重复重启"
		if saveErr := a.store.completeAudit(entry.ID, result); saveErr != nil {
			log.Print(saveErr)
			fail(w, 500, "请求已发送，但审计结果保存失败，请刷新确认容器状态")
			return
		}
		send(w, 202, map[string]string{"status": "uncertain", "message": result})
		return
	}
	if a.finishAudit(w, entry.ID, "飞牛已受理", err) {
		send(w, 202, map[string]string{"status": "accepted"})
	}
}

func (a *app) lockFNOS(w http.ResponseWriter, r *http.Request) {
	container := r.PathValue("container")
	if !fnosContainerID.MatchString(container) {
		fail(w, 400, "请使用完整的 Docker 容器 ID")
		return
	}
	var in struct {
		Locked    *bool `json:"locked"`
		Confirmed bool  `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Locked == nil {
		fail(w, 400, "请指定锁定状态")
		return
	}
	if !*in.Locked && !in.Confirmed {
		fail(w, 400, "解除核心锁定需要二次确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	key := fnosLockKey(rec, container)
	if a.composeBusy(rec.ID) {
		fail(w, 409, "Compose 正在部署，请等待任务结束后修改锁定")
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Target: "docker/" + container, Action: "unlock", Result: "已解除核心锁定"}
	if err := a.store.update(func(st *state) error {
		if *in.Locked {
			st.Locks[key] = true
			entry.Action, entry.Result = "lock", "已开启核心锁定"
		} else {
			delete(st.Locks, key)
		}
		st.Audit = append(st.Audit, entry)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	send(w, 200, map[string]bool{"locked": *in.Locked})
}
