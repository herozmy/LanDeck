package app

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func (a *app) savedLinux(w http.ResponseWriter, r *http.Request) (record, bool) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok || rec.Adapter != "linux" {
		fail(w, 404, "Linux 服务不存在")
		return record{}, false
	}
	return rec, true
}

func linuxFailure(w http.ResponseWriter, err error) {
	var pin *linuxFingerprintError
	if errors.As(err, &pin) {
		send(w, 502, map[string]string{"error": pin.Error(), "ssh_host_fingerprint": pin.actual})
		return
	}
	fail(w, 502, err.Error())
}

func (a *app) testLinux(w http.ResponseWriter, r *http.Request) {
	var in serviceInput
	if !decode(w, r, &in) {
		return
	}
	if in.Adapter != "linux" {
		fail(w, 400, "请选择 Linux 适配器")
		return
	}
	var old record
	if in.ID != "" {
		var ok bool
		old, ok = a.store.get(in.ID)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	} else {
		in.ID = randomID()
	}
	rec, err := a.prepare(in, in.ID, old)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	c, err := a.connectLinux(r.Context(), rec)
	if err != nil {
		linuxFailure(w, err)
		return
	}
	defer c.close()
	output, err := c.run(linuxSummary, false)
	if err != nil {
		linuxFailure(w, err)
		return
	}
	sections := linuxSections(linuxRedact(c.creds, output))
	info := linuxHostInfo(sections)
	if info.Hostname == "" {
		fail(w, 502, "SSH 已连接，但无法读取 Linux 主机信息")
		return
	}
	send(w, 200, struct {
		linuxInfo
		Docker          bool   `json:"docker"`
		HostFingerprint string `json:"ssh_host_fingerprint"`
	}{info, len(sections["available"]) > 0 && sections["available"][0] == "yes", c.fingerprint})
}

func (a *app) dashboardLinux(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedLinux(w, r)
	if !ok {
		return
	}
	data, err := a.collectLinux(r.Context(), rec, true)
	if err != nil {
		linuxFailure(w, err)
		return
	}
	send(w, 200, data)
}

func (a *app) linuxAudit(rec record, action, object string) Audit {
	redact := a.telegramDeviceRedactor(rec)
	return Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: redact.Replace(rec.Name), Action: action, Target: "linux/" + redact.Replace(object), Result: "发起"}
}

func linuxObject(scope, target string) string {
	if scope == "host" {
		return scope
	}
	if scope == "systemd" && !strings.Contains(target, ".") {
		target += ".service"
	}
	return scope + "/" + target
}

func (a *app) lockLinux(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Scope     string `json:"scope"`
		Target    string `json:"target"`
		Locked    *bool  `json:"locked"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !validLinuxObject(in.Scope, in.Target) || in.Locked == nil {
		fail(w, 400, "请指定有效的核心锁对象与锁定状态")
		return
	}
	if !*in.Locked && !in.Confirmed {
		fail(w, 400, "解除核心锁定需要二次确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedLinux(w, r)
	if !ok {
		return
	}
	object := linuxObject(in.Scope, in.Target)
	key := physicalLockKey(rec, object)
	entry := a.linuxAudit(rec, "lock", object)
	if err := a.store.update(func(st *state) error {
		if *in.Locked {
			st.Locks[key] = true
			entry.Result = "已开启核心锁定"
		} else {
			delete(st.Locks, key)
			entry.Action, entry.Result = "unlock", "已解除核心锁定"
		}
		st.appendAudit(entry)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	send(w, 200, map[string]bool{"locked": *in.Locked})
}

func (a *app) changeLinux(w http.ResponseWriter, r *http.Request, action, object, cmd string) {
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedLinux(w, r)
	if !ok {
		return
	}
	entry := a.linuxAudit(rec, action, object)
	blocked := a.store.locked(physicalLockKey(rec, object))
	if blocked {
		entry.Result = "核心锁定已拦截"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if blocked {
		fail(w, 409, entry.Result)
		return
	}
	c, err := a.connectLinux(r.Context(), rec)
	if err == nil {
		defer c.close()
		_, err = c.run(cmd, true)
	}
	if a.finishAudit(w, entry.ID, "执行成功", err) {
		send(w, 200, map[string]bool{"ok": true})
	}
}

type linuxAction struct {
	Action    string `json:"action"`
	Confirmed bool   `json:"confirmed"`
}

func (a *app) powerLinux(w http.ResponseWriter, r *http.Request) {
	var in linuxAction
	if !decode(w, r, &in) {
		return
	}
	if (in.Action != "reboot" && in.Action != "poweroff") || !in.Confirmed {
		fail(w, 400, "重启或关机需要二次确认")
		return
	}
	a.changeLinux(w, r, in.Action, "host", "systemctl "+shellQuote(in.Action))
}
func (a *app) actionLinux(scope string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		target := r.PathValue("target")
		var in linuxAction
		if !decode(w, r, &in) {
			return
		}
		if !validLinuxObject(scope, target) || (in.Action != "start" && in.Action != "stop" && in.Action != "restart") {
			fail(w, 400, "无效的操作或目标")
			return
		}
		if in.Action != "start" && !in.Confirmed {
			fail(w, 400, "停止或重启需要二次确认")
			return
		}
		program := "systemctl"
		if scope == "docker" {
			program = "docker"
		}
		cmd := program + " " + shellQuote(in.Action) + " " + shellQuote(target)
		a.changeLinux(w, r, scope+"_"+in.Action, linuxObject(scope, target), cmd)
	}
}
func (a *app) signalLinux(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Signal    string `json:"signal"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	target := r.PathValue("pid")
	pid, err := strconv.ParseInt(target, 10, 32)
	if err != nil || pid <= 1 || strconv.FormatInt(pid, 10) != target || (in.Signal != "TERM" && in.Signal != "KILL") {
		fail(w, 400, "仅允许向 PID 大于 1 的进程发送 TERM 或 KILL")
		return
	}
	if !in.Confirmed {
		fail(w, 400, "发送进程信号需要二次确认")
		return
	}
	a.changeLinux(w, r, "process_signal", "process/"+target+" "+in.Signal, "kill -s "+shellQuote(in.Signal)+" "+shellQuote(target))
}
func (a *app) logsLinux(scope string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		target := r.PathValue("target")
		if !validLinuxObject(scope, target) {
			fail(w, 400, "无效的日志目标")
			return
		}
		lines, limit := 100, 500
		if scope == "docker" {
			lines, limit = 200, 1000
		}
		q, err := url.ParseQuery(r.URL.RawQuery)
		if q.Has("lines") && err == nil {
			lines, err = strconv.Atoi(q.Get("lines"))
		}
		if err != nil || len(q["lines"]) > 1 || lines < 10 || lines > limit {
			fail(w, 400, "日志行数应为 10 至 "+strconv.Itoa(limit)+" 之间的整数")
			return
		}
		rec, ok := a.savedLinux(w, r)
		if !ok {
			return
		}
		c, err := a.connectLinux(r.Context(), rec)
		if err != nil {
			linuxFailure(w, err)
			return
		}
		defer c.close()
		n := shellQuote(strconv.Itoa(lines))
		cmd := "journalctl -u " + shellQuote(target) + " -n " + n + " --no-pager"
		if scope == "docker" {
			cmd = "docker logs --tail " + n + " " + shellQuote(target) + " 2>&1"
		}
		output, err := c.run(cmd, false)
		if err != nil {
			linuxFailure(w, err)
			return
		}
		result := fnosContainerLogs{Tail: lines}
		result.clean(output, []string{c.creds.Secret, c.creds.Passphrase})
		send(w, 200, map[string]any{"logs": result.Logs, "lines": result.Lines, "truncated": result.Truncated})
	}
}
