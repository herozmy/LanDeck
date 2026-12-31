package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	botTestToken  = "12345:secret-test-token"
	botConfigPath = "/api/notify/telegram"
)

func botSettings(control bool) map[string]any {
	return map[string]any{"commands_enabled": true, "allow_control": control, "chat_id": "-100123", "bot_token": botTestToken, "api_base": "https://bot.invalid"}
}

func TestTelegramBotConfig(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	get := func() telegramNotifyResponse {
		r := request(t, h, "GET", botConfigPath, nil, 200)
		if strings.Contains(r.Body.String(), "bot_token") || strings.Contains(r.Body.String(), botTestToken) || !strings.Contains(r.Body.String(), `"commands_enabled"`) || !strings.Contains(r.Body.String(), `"allow_control"`) {
			t.Fatal("invalid public config")
		}
		return readJSON[telegramNotifyResponse](t, r)
	}
	if cfg := get(); cfg.CommandsEnabled || cfg.AllowControl {
		t.Fatal("unsafe defaults")
	}
	for _, field := range []string{"enabled", "commands_enabled"} {
		for _, values := range [][2]string{{"", "123"}, {botTestToken, ""}, {"bad/token", "123"}, {botTestToken, "12x"}} {
			request(t, h, "PUT", botConfigPath, map[string]any{field: true, "bot_token": values[0], "chat_id": values[1]}, 400)
		}
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"commands_enabled": true, "bot_token": botTestToken, "chat_id": "@group"}, 400)
	request(t, h, "PUT", botConfigPath, map[string]any{"commands_enabled": true, "unknown": true}, 400)
	before := a.botReload
	res := request(t, h, "PUT", botConfigPath, botSettings(true), 200)
	cfg := get()
	if cfg.Enabled || !cfg.CommandsEnabled || !cfg.AllowControl || !cfg.HasToken || strings.Contains(res.Body.String(), botTestToken) || readJSON[telegramNotifyResponse](t, res) != cfg {
		t.Fatal("commands-only save failed")
	}
	select {
	case <-before:
	default:
		t.Fatal("watcher not notified")
	}
	before = a.botReload
	request(t, h, "PUT", botConfigPath, map[string]any{"api_base": "https://another.invalid"}, 400)
	if before != a.botReload {
		t.Fatal("rejected save reset the session")
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"failure_threshold": 4, "bot_token": ""}, 200)
	if !get().AllowControl {
		t.Fatal("partial update lost control setting")
	}
	a.store.close()
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	a = newApp(s)
	h = a.routes(nil)
	if !get().AllowControl || a.telegramSession().client == nil {
		t.Fatal("persisted commands unavailable")
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"commands_enabled": false, "allow_control": true}, 200)
	if cfg := get(); cfg.CommandsEnabled || cfg.AllowControl {
		t.Fatal("control survived disable")
	}
	data, err := os.ReadFile(s.path)
	if err != nil || bytes.Contains(data, []byte(botTestToken)) || bytes.Contains(data, []byte("commands_enabled")) || bytes.Contains(data, []byte("allow_control")) {
		t.Fatal("state must omit disabled flags and plaintext token")
	}
	request(t, h, "PUT", botConfigPath, map[string]any{"commands_enabled": true}, 200)
	if get().AllowControl {
		t.Fatal("old control grant restored")
	}
}

type botReply struct {
	ChatID     string `json:"chat_id"`
	CallbackID string `json:"callback_query_id"`
	Text       string `json:"text"`
	ParseMode  string `json:"parse_mode"`
	Preview    struct {
		Disabled bool `json:"is_disabled"`
	} `json:"link_preview_options"`
	Markup struct {
		Buttons [][]telegramButton `json:"inline_keyboard"`
	} `json:"reply_markup"`
}

// Check the complete request, not just a few expected substrings in the template.
func checkTelegramHTML(t *testing.T, reply botReply) {
	t.Helper()
	if reply.ParseMode != "HTML" || !reply.Preview.Disabled {
		t.Error("expected HTML with link previews disabled")
	}
	if !utf8.ValidString(reply.Text) || len(utf16.Encode([]rune(reply.Text))) > 4096 {
		t.Error("invalid Telegram message length or encoding")
	}
	dec := xml.NewDecoder(strings.NewReader(reply.Text))
	for {
		token, err := dec.Token()
		if err == io.EOF {
			return
		}
		if err != nil {
			t.Errorf("invalid Telegram HTML: %v", err)
			return
		}
		switch tag := token.(type) {
		case xml.StartElement:
			if tag.Name.Space != "" || len(tag.Attr) != 0 || !slices.Contains([]string{"b", "i", "code"}, tag.Name.Local) {
				t.Errorf("unexpected Telegram tag: %v", tag)
			}
		case xml.EndElement, xml.CharData:
		default:
			t.Error("unexpected markup in Telegram message")
		}
	}
}

type botFixture struct {
	t       *testing.T
	bot     *telegramBot
	replies []botReply
}

func newBotFixture(t *testing.T, control bool) *botFixture {
	t.Helper()
	a, _ := testApp(t)
	f := &botFixture{t: t}
	a.telegramHTTP = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		var reply botReply
		data, err := io.ReadAll(r.Body)
		if err != nil || json.Unmarshal(data, &reply) != nil || r.Method != "POST" {
			t.Fatal("invalid telegram request")
		}
		for _, secret := range []string{botTestToken, "test-token-secret", "Router-Secret", "nas-password", "012345", "short-token", "long-token"} {
			if bytes.Contains(data, []byte(secret)) {
				t.Fatal("secret exposed in reply")
			}
		}
		switch r.URL.Path {
		case "/bot" + botTestToken + "/sendMessage":
			checkTelegramHTML(t, reply)
			if reply.ChatID != "-100123" || reply.Text == "" {
				t.Fatal("incorrect message destination or text")
			}
		case "/bot" + botTestToken + "/answerCallbackQuery":
			if reply.CallbackID != "click" || reply.ParseMode != "" {
				t.Fatal("incorrect callback ID")
			}
		default:
			t.Fatal("unexpected Telegram method")
		}
		f.replies = append(f.replies, reply)
		fmt.Fprint(w, `{"ok":true,"result":true}`)
	})
	request(t, a.routes(nil), "PUT", botConfigPath, botSettings(control), 200)
	f.bot = a.telegramSession()
	return f
}

func botMessage(text string) *telegramMessage {
	msg := &telegramMessage{Date: time.Now().Unix(), Text: text, From: telegramUser{ID: 42}}
	msg.Chat.ID = -100123
	return msg
}

func botClick(data string) telegramUpdate {
	return telegramUpdate{Callback: &telegramCallback{ID: "click", Message: botMessage(""), Data: data, From: telegramUser{ID: 42}}}
}

func (f *botFixture) expect(update telegramUpdate, want ...string) botReply {
	f.t.Helper()
	count := len(f.replies)
	f.bot.handle(f.t.Context(), update)
	if len(want) == 0 {
		if len(f.replies) != count {
			f.t.Fatal("unexpected response to ignored update")
		}
		return botReply{}
	}
	if count == len(f.replies) {
		f.t.Fatalf("missing reply, wanted %v", want)
	}
	reply := f.replies[len(f.replies)-1]
	for _, part := range want {
		if !strings.Contains(reply.Text, part) {
			f.t.Fatalf("missing %q in %q", part, reply.Text)
		}
	}
	return reply
}

func (f *botFixture) command(text string, want ...string) botReply {
	f.t.Helper()
	return f.expect(telegramUpdate{Message: botMessage(text)}, want...)
}

func (f *botFixture) prompt(text string) string {
	f.t.Helper()
	buttons := f.command(text, "⚠️ <b>确认执行操作</b>", "• 目标：<b>", "• 动作：<code>"+strings.Fields(text)[1]+"</code>",
		"<i>60 秒内有效 · 仅发起人可操作</i>").Markup.Buttons
	if len(buttons) != 1 || len(buttons[0]) != 2 || buttons[0][0].Text != "✅ 确认执行" || buttons[0][1].Text != "❌ 取消" {
		f.t.Fatal("missing inline confirmation")
	}
	token, ok := strings.CutPrefix(buttons[0][0].Data, "confirm:")
	if !ok || len(token) < 16 || len(buttons[0][0].Data) > 64 || buttons[0][1].Data != "cancel:"+token {
		f.t.Fatal("invalid callback token")
	}
	return token
}

func (f *botFixture) add(in serviceInput) Service {
	f.t.Helper()
	return readJSON[Service](f.t, request(f.t, f.bot.a.routes(nil), "POST", "/api/services", in, 201))
}

func (f *botFixture) lastAudit() Audit {
	f.t.Helper()
	entries := readJSON[[]Audit](f.t, request(f.t, f.bot.a.routes(nil), "GET", "/api/audit", nil, 200))
	if len(entries) == 0 || entries[0].Source != "telegram" {
		f.t.Fatal("missing Telegram audit")
	}
	return entries[0]
}

func TestTelegramBotAuthorizationAndProbe(t *testing.T) {
	f := newBotFixture(t, false)
	a := f.bot.a
	disabled := sample("手动服务", "https://ignored.invalid")
	disabled.ProbeType = "none"
	seedUnprobedServices(t, a, sample("主页<&>\n</b>", "https://up.invalid").Service,
		sample("离线设备", "https://down.invalid").Service, disabled.Service)
	var probes atomic.Int32
	a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		if r.Host == "down.invalid" {
			w.WriteHeader(503)
		}
	})
	before, err := os.Stat(a.store.path)
	if err != nil {
		t.Fatal(err)
	}
	foreign := botMessage("/probe")
	foreign.Chat.ID = 100123
	f.expect(telegramUpdate{Message: foreign})
	old := botMessage("/probe")
	old.Date = f.bot.since - 1
	f.expect(telegramUpdate{Message: old})
	callback := botClick("confirm:invalid")
	callback.Callback.Message.Chat.ID = -100124
	f.expect(callback)
	callback.Callback.Message = nil
	f.expect(callback)
	f.command("ordinary chat")
	f.command("/start", "🤖 <b>LanDeck Bot 命令</b>", "<code>/status</code>", "<code>/help</code>", "远程控制：🔒 未启用")
	f.command("/help", "<code>/probe</code>", "/pve", "/nas", "/ros", "核心锁", "60 秒")
	f.command("/pve_power shutdown 100", "未启用远程控制")
	f.command("/nas_docker start web", "未启用远程控制")
	const home = "<b>主页&lt;&amp;&gt; &lt;/b&gt;</b>"
	f.command("/status", "📡 <b>服务状态</b>", "⚪ "+home, "尚未探活", "⚪ <b>手动服务</b>", "未启用探活")
	if probes.Load() != 0 {
		t.Fatal("unexpected upstream request")
	}
	f.command("/probe", "<code>在线 1 · 离线 1 · 共 3</code>", "🟢 "+home, "🔴 <b>离线设备</b>", " ms</code>")
	f.command("/status", "在线 1", "离线 1", " ms")
	after, err := os.Stat(a.store.path)
	if probes.Load() != 2 || err != nil || !os.SameFile(before, after) {
		t.Fatal("probe cache wasn't reused or state was rewritten")
	}
}

func TestTelegramBotLengthLimit(t *testing.T) {
	for _, text := range []string{strings.Repeat("兰", 4096), strings.Repeat("💡", 2048)} {
		if got, isHTML := telegramMessageText(text, true); got != text || !isHTML {
			t.Fatal("truncated valid text")
		}
		out, isHTML := telegramMessageText(text+"界", true)
		if isHTML || !utf8.ValidString(out) || len(utf16.Encode([]rune(out))) > 4096 || !strings.Contains(out, "已截断") {
			t.Fatal("invalid truncated message")
		}
	}
}

func TestTelegramHTMLTruncation(t *testing.T) {
	client := newTelegramClient(botTestToken, "https://bot.invalid")
	send := func(text string) botReply {
		t.Helper()
		var reply botReply
		client.http = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			if err := json.NewDecoder(r.Body).Decode(&reply); err != nil {
				t.Fatal(err)
			}
			fmt.Fprint(w, `{"ok":true}`)
		})
		if err := client.sendHTML(t.Context(), "42", text); err != nil {
			t.Fatal(err)
		}
		return reply
	}
	const suffix = "\n<i>…（内容过长，已截断）</i>"
	const line = "🟢 <b>服务 &amp; &lt;NAS&gt;</b> <code>42 ms</code>\n"
	reply := send(strings.Repeat(line, 150))
	checkTelegramHTML(t, reply)
	prefix, ok := strings.CutSuffix(reply.Text, suffix)
	if !ok || !strings.HasPrefix(prefix, line) || strings.ReplaceAll(prefix+"\n", line, "") != "" {
		t.Fatal("truncation did not preserve complete lines")
	}
	reply = send("<b>标题</b>\n<code>首行\n" + strings.Repeat("💡", 2040) + "</code>")
	checkTelegramHTML(t, reply)
	if reply.Text != "<b>标题</b>"+suffix {
		t.Fatal("truncation cut inside a multiline tag")
	}
	reply = send("<b>" + tgEsc("<i>&amp;"+botTestToken+strings.Repeat("💡", 2500)) + "</b>")
	if reply.ParseMode != "" || !reply.Preview.Disabled || !strings.HasPrefix(reply.Text, "<i>&amp;[已隐藏]💡") ||
		!strings.HasSuffix(reply.Text, "\n…（内容过长，已截断）") || !utf8.ValidString(reply.Text) || len(utf16.Encode([]rune(reply.Text))) > 4096 {
		t.Fatal("invalid plain-text fallback or double entity decoding")
	}
}

func TestTelegramStatusLabel(t *testing.T) {
	for status, want := range map[string]string{
		" Online ": "在线", "offline": "离线", "RUNNING": "运行中", "stopped": "已停止",
		"paused": "已暂停", "exited": "已退出", "created": "已创建", "restarting": "重启中",
		"dead": "异常终止", "error": "错误", "clean": "正常", "active": "正常", "healthy": "正常",
		"degraded": "降级", "recovering": "同步/重建中", "resyncing": "同步/重建中", "reshaping": "同步/重建中",
		"up": "已启用", "down": "已断开", "disabled": "已禁用",
		"": "未知", "  ": "未知", "  Rare<&>  ": "Rare<&>",
	} {
		if got := telegramStatusLabel(status); got != want {
			t.Errorf("telegramStatusLabel(%q) = %q, want %q", status, got, want)
		}
	}
}

func TestTelegramDockerShortID(t *testing.T) {
	for _, id := range []string{"", "abc", "123456789012", "123456789012abcd"} {
		d := telegramDevice{target: powerTarget{kind: "docker", id: id}, name: "web"}
		if d.label() != "Docker web ("+id[:min(12, len(id))]+")" {
			t.Errorf("incorrect Docker label for %q", id)
		}
	}
}

func (f *botFixture) pve() (Service, *[]string) {
	f.t.Helper()
	var posts []string
	f.bot.a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "unreachable.invalid" {
			w.WriteHeader(503)
			fmt.Fprint(w, botTestToken)
			return
		}
		if r.Method == "POST" {
			posts = append(posts, r.URL.Path)
			if strings.HasSuffix(r.URL.Path, "/stop") {
				w.WriteHeader(403)
				fmt.Fprint(w, "test-token-secret")
				return
			}
			fmt.Fprint(w, `{"data":"UPID:mock"}`)
			return
		}
		var data string
		switch r.URL.Path {
		case "/api2/json/nodes":
			data = `[{"node":"node1","status":"online"}]`
		case "/api2/json/nodes/node1/status":
			data = `{"cpu":0.25,"memory":{"used":1073741824,"total":2147483648},"rootfs":{"used":10,"total":20}}`
		case "/api2/json/nodes/node1/qemu":
			data = `[{"vmid":100,"name":"router <vm>& test-token-secret ` + botTestToken + `","status":"running"}]`
		case "/api2/json/nodes/node1/lxc":
			data = `[{"vmid":101,"name":"media","status":"stopped"}]`
		default:
			f.t.Errorf("unexpected path: %s", r.URL.Path)
		}
		fmt.Fprintf(w, `{"data":%s}`, data)
	})
	return f.add(pveSample("token")), &posts
}

func TestTelegramBotRejectsTruncatedConfirmation(t *testing.T) {
	f := newBotFixture(t, true)
	f.add(pveSample("token"))
	f.bot.a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Error("unexpected upstream mutation")
		}
		switch r.URL.Path {
		case "/api2/json/nodes":
			fmt.Fprint(w, `{"data":[{"node":"node1","status":"online"}]}`)
		case "/api2/json/nodes/node1/qemu":
			fmt.Fprintf(w, `{"data":[{"vmid":100,"name":"%s"}]}`, strings.Repeat("💡", 2048))
		case "/api2/json/nodes/node1/lxc":
			fmt.Fprint(w, `{"data":[]}`)
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
	})
	reply := f.command("/pve_power stop 100", "⛔ 确认信息过长", "未执行")
	if len(f.replies) != 1 || len(reply.Markup.Buttons) != 0 || len(f.bot.pending) != 0 {
		t.Fatal("issued confirmation with incomplete target or action")
	}
}

func TestTelegramBotPVEControl(t *testing.T) {
	f := newBotFixture(t, true)
	rec, posts := f.pve()
	h := f.bot.a.routes(nil)
	f.command("/help", "远程控制：✅ 已启用", "<code>/pve_power</code>", "<code>/nas_docker</code>", "&lt;VMID&gt;")
	f.command("/pve_power", "<code>/pve_power &lt;start|shutdown|reboot|stop&gt; &lt;VMID&gt;</code>")
	for _, bad := range []string{"/pve_power", "/pve_power delete 100", "/pve_power start ../100", "/pve_power stop 0100", "/pve_power reboot 100 extra", "/nas_docker kill web"} {
		f.command(bad, "用法")
	}
	f.command("/pve_power start 111", "未找到")
	lock := func(on bool) {
		request(t, h, "PUT", "/api/services/"+rec.ID+"/pve/nodes/node1/qemu/100/lock", map[string]bool{"locked": on, "confirmed": true}, 200)
	}
	lock(true)
	f.command("/pve", "🖥 PVE · <b>PVE</b>", "<code>node1 · 在线</code>", "<code>CPU 25.0%", "内存 1.0/2.0 GiB",
		"🟢 node1 · VM 100 router &lt;vm&gt;&amp; [已隐藏] [已隐藏] · 运行中 🔒", "🔴 node1 · LXC 101 media · 已停止")
	f.command("/pve_power stop 100", "已锁定")
	if len(f.bot.pending) != 0 {
		t.Fatal("issued confirmation for locked guest")
	}
	lock(false)
	token := f.prompt("/pve_power shutdown 100")
	foreign := botClick("confirm:" + token)
	foreign.Callback.Message.Chat.ID++
	f.expect(foreign)
	otherUser := botClick("confirm:" + token)
	otherUser.Callback.From.ID++
	f.expect(otherUser)
	if len(f.bot.pending) != 1 {
		t.Fatal("unauthorized callback consumed token")
	}
	lock(true)
	f.expect(botClick("confirm:"+token), "⛔ <b>核心锁定已拦截</b>")
	if f.lastAudit().Result != "核心锁定已拦截" {
		t.Fatal("lock not rechecked at confirmation")
	}
	lock(false)
	token = f.prompt("/pve_power reboot 100")
	f.expect(botClick("cancel:"+token), "已取消")
	f.expect(botClick("confirm:"+token), "已处理")
	token = f.prompt("/pve_power start 101")
	pending := f.bot.pending[token]
	if remaining := time.Until(pending.expires); remaining > time.Minute || remaining < 59*time.Second {
		t.Fatal("unexpected confirmation lifetime")
	}
	pending.expires = time.Now()
	f.bot.pending[token] = pending
	f.expect(botClick("confirm:"+token), "已过期")
	token = f.prompt("/pve_power start 101")
	if len(*posts) != 0 {
		t.Fatal("mutated before confirmation")
	}
	f.expect(botClick("confirm:"+token), "✅ <b>PVE 已受理</b>", "• 动作：<code>start</code>")
	f.expect(botClick("confirm:"+token), "已处理")
	if !slices.Equal(*posts, []string{"/api2/json/nodes/node1/lxc/101/status/start"}) {
		t.Fatalf("upstream mutations: %v", *posts)
	}
	if entry := f.lastAudit(); entry.Action != "start" || entry.Target != "node1/lxc/101" || entry.Result != "PVE 已受理" || entry.ServiceID != rec.ID {
		t.Fatalf("audit: %+v", entry)
	}
	token = f.prompt("/pve_power stop 100")
	f.expect(botClick("confirm:"+token), "❌ <b>操作失败", "router &lt;vm&gt;&amp;")
	if entry := f.lastAudit(); !strings.Contains(entry.Result, "失败") || strings.Contains(entry.Result, "secret") {
		t.Fatal("missing sanitized error audit")
	}
}

func TestTelegramBotPhysicalLockAcrossAliases(t *testing.T) {
	f := newBotFixture(t, true)
	rec, posts := f.pve()
	alias := pveSample("token")
	alias.Name, alias.URL = "别名", "https://PVE.invalid:8006/ui"
	f.add(alias)
	request(t, f.bot.a.routes(nil), "PUT", "/api/services/"+rec.ID+"/pve/nodes/node1/lxc/101/lock", map[string]bool{"locked": true}, 200)
	f.command("/pve_power start 101", "已锁定")
	if len(f.bot.pending) != 0 || len(*posts) != 0 {
		t.Fatal("service alias bypassed a physical lock")
	}
}

func TestTelegramBotPVEAmbiguityAndRevocation(t *testing.T) {
	f := newBotFixture(t, true)
	rec, posts := f.pve()
	h := f.bot.a.routes(nil)
	token := f.prompt("/pve_power shutdown 100")
	edit := pveSample("token")
	edit.URL = "https://other.invalid:8006"
	request(t, h, "PUT", "/api/services/"+rec.ID, edit, 200)
	f.expect(botClick("confirm:"+token), "配置已变更")
	token = f.prompt("/pve_power reboot 100")
	f.add(pveSample("token"))
	f.command("/pve_power shutdown 100", "歧义")
	edit.URL = "https://unreachable.invalid"
	request(t, h, "PUT", "/api/services/"+rec.ID, edit, 200)
	f.command("/pve_power start 101", "无法核实")
	request(t, h, "PUT", botConfigPath, map[string]bool{"allow_control": false}, 200)
	f.expect(botClick("confirm:" + token))
	f.bot = f.bot.a.telegramSession()
	f.expect(botClick("confirm:"+token), "未启用远程控制")
	request(t, h, "PUT", botConfigPath, map[string]bool{"allow_control": true}, 200)
	f.bot = f.bot.a.telegramSession()
	f.expect(botClick("confirm:"+token), "已过期")
	if len(*posts) != 0 {
		t.Fatal("stale or ambiguous operation executed")
	}
}

func TestTelegramBotNASControl(t *testing.T) {
	f := newBotFixture(t, true)
	a := f.bot.a
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	var alternateInventory atomic.Bool
	mock := &mockFNOS{key: key, rpc: func(method string, _ map[string]any) []map[string]any {
		if !alternateInventory.Load() {
			return nil
		}
		switch method {
		case "stor.state":
			return []map[string]any{{"result": "succ", "state": []map[string]any{{"uuid": "pool-1", "level": "raid1", "arrayState": "clean"}}}}
		case "appcgi.dockermgr.containerList":
			return []map[string]any{{"result": "succ", "rsp": []map[string]any{
				{"Id": mockDockerID, "Names": []string{"/web"}, "State": "stopped"},
				{"Id": mockDockerID[:63] + "b", "Names": []string{"/another</b>& nas-password +&= 012345"}, "State": " rare</b>& "},
			}}}
		}
		return nil
	}}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	in := fnosSample(address)
	in.OTP = "012345"
	rec := f.add(in)
	lock := func(on bool) {
		request(t, a.routes(nil), "PUT", "/api/services/"+rec.ID+"/fnos/containers/"+mockDockerID+"/lock", map[string]bool{"locked": on, "confirmed": true}, 200)
	}
	lock(true)
	f.command("/nas", "💾 飞牛 NAS · <b>飞牛 NAS</b>", "nas.local", "<code>CPU 12.5% · 55.0°C</code>",
		"<code>存储池 /vol1 · raid1 · 降级 · ", "🟢 Docker web (aaaaaaaaaaaa) · 运行中 🔒")
	f.command("/nas_docker stop web", "已锁定")
	f.command("/nas_docker start aaaaaa", "已锁定")
	lock(false)
	alternateInventory.Store(true)
	f.command("/nas", "<code>存储池 /vol1 · raid1 · 正常 · ", "🔴 Docker web (aaaaaaaaaaaa) · 已停止",
		"⚪ Docker another&lt;/b&gt;&amp; [已隐藏] [已隐藏] (aaaaaaaaaaaa) · rare&lt;/b&gt;&amp;")
	f.command("/nas_docker restart aaaaaa", "歧义")
	alternateInventory.Store(false)
	token := f.prompt("/nas_docker stop web")
	lock(true)
	f.expect(botClick("confirm:"+token), "⛔ <b>核心锁定已拦截</b>")
	lock(false)
	token = f.prompt("/nas_docker restart aaaaaa")
	f.expect(botClick("confirm:"+token), "飞牛已受理")
	f.expect(botClick("confirm:"+token), "已处理")
	if entry := f.lastAudit(); entry.Action != "restart" || entry.Target != "docker/"+mockDockerID || entry.Result != "飞牛已受理" {
		t.Fatalf("audit: %+v", entry)
	}
	mock.mu.Lock()
	defer mock.mu.Unlock()
	var changes []string
	for _, method := range mock.seen {
		if method == fnosPowerMethods["restart"] || method == fnosPowerMethods["start"] || method == fnosPowerMethods["stop"] {
			changes = append(changes, method)
		}
	}
	if !slices.Equal(changes, []string{fnosPowerMethods["restart"]}) {
		t.Fatalf("upstream mutations: %v", changes)
	}
}

func TestTelegramBotROS(t *testing.T) {
	f := newBotFixture(t, false)
	f.bot.a.secure = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rest/system/resource":
			fmt.Fprint(w, `{"version":"7.19<&>","uptime":"2d","cpu-load":"18","total-memory":"2147483648","free-memory":"1073741824"}`)
		case "/rest/system/routerboard":
			fmt.Fprint(w, `{"model":"RB5009"}`)
		case "/rest/system/identity":
			fmt.Fprint(w, `{"name":"Gateway Router-Secret /+PASS"}`)
		case "/rest/system/health":
			fmt.Fprint(w, `[{"name":"cpu-temperature","value":"48"}]`)
		case "/rest/interface":
			fmt.Fprint(w, `[{".id":"*1","name":"wan","running":"true","rx-byte":"50","tx-byte":"60"},{"name":"lan","running":"false","rx-byte":"5","tx-byte":"6"},{"name":"aux<&>","disabled":"true","rx-byte":"0","tx-byte":"0"}]`)
		case "/rest/interface/monitor-traffic":
			fmt.Fprint(w, `[{"name":"wan","rx-bits-per-second":"500","tx-bits-per-second":"600"}]`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	})
	in := rosSample("https://router.invalid")
	in.Username = "code" // Redaction must not change <code> tags.
	in.Name += " <code>"
	rec := f.add(in)
	if err := f.bot.a.store.update(func(st *state) error {
		st.Locks[rosLockKey(st.Services[rec.ID], "interface", "*1")] = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	f.command("/ros", "🌐 RouterOS · <b>Edge router &lt;[已隐藏]&gt;</b>", "7.19&lt;&amp;&gt;", "Gateway", "RB5009", "<code>CPU 18% · 48°C · 运行 2d</code>",
		"<code>内存 1.0/2.0 GiB", "🟢 wan · 运行中 🔒", "<code>↓500 ↑600 bit/s</code>", "🔴 lan · 断开", "累计 ↓5 ↑6 B", "⚪ aux&lt;&amp;&gt; · 已禁用")
}

func TestWatchTelegramReloadAndCancel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		h := a.routes(nil)
		var offsets []int64
		var messages []string
		var menus, interrupted atomic.Int32
		a.telegramHTTP = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/bot" + botTestToken + "/setMyCommands":
				var body struct {
					Commands []telegramCommand `json:"commands"`
				}
				if json.NewDecoder(r.Body).Decode(&body) != nil || !slices.ContainsFunc(body.Commands, func(c telegramCommand) bool { return c.Command == "status" }) {
					t.Error("missing command menu")
				}
				menus.Add(1)
				// A slow or failing menu call must never hold up getUpdates.
				<-r.Context().Done()
				w.WriteHeader(500)
			case "/bot" + botTestToken + "/getUpdates":
				var poll telegramPollRequest
				if json.NewDecoder(r.Body).Decode(&poll) != nil || poll.Timeout != 25 || !slices.Equal(poll.Allowed, []string{"message", "callback_query"}) {
					t.Error("bad poll request")
				}
				deadline, ok := r.Context().Deadline()
				if !ok || time.Until(deadline) != 35*time.Second {
					t.Error("incorrect long-poll deadline")
				}
				offsets = append(offsets, poll.Offset)
				if len(offsets) == 1 || len(offsets) == 3 {
					start := int64(10 * len(offsets))
					old := botMessage("/status")
					old.Date--
					other := botMessage("/help")
					other.Chat.ID = 123
					updates := []telegramUpdate{{ID: start, Message: old}, {ID: start + 1, Message: other}, {ID: start + 2, Message: botMessage("/status")}, {ID: start + 2, Message: botMessage("/status")}}
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": updates})
					return
				}
				<-r.Context().Done()
				interrupted.Add(1)
			case "/bot" + botTestToken + "/sendMessage":
				var body botReply
				if json.NewDecoder(r.Body).Decode(&body) != nil || body.ChatID != "-100123" {
					t.Error("bad reply")
				}
				messages = append(messages, body.Text)
				fmt.Fprint(w, `{"ok":true}`)
			default:
				t.Error("unexpected Telegram call")
			}
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan struct{})
		go func() { defer close(done); a.watchTelegram(ctx) }()
		synctest.Wait()
		if menus.Load() != 0 || len(offsets) != 0 {
			t.Fatal("disabled bot sent requests")
		}
		request(t, h, "PUT", botConfigPath, map[string]any{"enabled": true, "chat_id": "-100123", "bot_token": botTestToken, "api_base": "https://bot.invalid"}, 200)
		synctest.Wait()
		if menus.Load() != 0 || len(offsets) != 0 {
			t.Fatal("notifications alone enabled polling")
		}
		request(t, h, "PUT", botConfigPath, botSettings(false), 200)
		synctest.Wait()
		if !slices.Equal(offsets, []int64{0, 13}) || menus.Load() != 1 || len(messages) != 1 || !strings.Contains(messages[0], "在线") {
			t.Fatalf("unexpected startup: %v %v", offsets, messages)
		}
		request(t, h, "PUT", botConfigPath, map[string]bool{"commands_enabled": false}, 200)
		synctest.Wait()
		time.Sleep(time.Minute)
		if interrupted.Load() != 1 || len(offsets) != 2 {
			t.Fatal("disable did not interrupt active poll")
		}
		request(t, h, "PUT", botConfigPath, map[string]bool{"commands_enabled": true}, 200)
		synctest.Wait()
		if !slices.Equal(offsets, []int64{0, 13, 13, 33}) || len(messages) != 2 || menus.Load() != 2 {
			t.Fatalf("reload replayed a message: %v %v", offsets, messages)
		}
		cancel()
		synctest.Wait()
		select {
		case <-done:
		default:
			t.Fatal("watchTelegram did not return")
		}
		if interrupted.Load() != 2 {
			t.Fatal("active request survived cancellation")
		}
	})
}

func TestWatchTelegramBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, _ := testApp(t)
		request(t, a.routes(nil), "PUT", botConfigPath, botSettings(true), 200)
		var polls []time.Duration
		start := time.Now()
		a.telegramHTTP = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			status := http.StatusTooManyRequests
			if strings.HasSuffix(r.URL.Path, "/getUpdates") {
				polls = append(polls, time.Since(start))
				switch len(polls) {
				case 1:
					return nil, fmt.Errorf("network failure %s", botTestToken)
				case 2:
					status = http.StatusConflict
				}
			}
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(`{"ok":false}`)), Request: r}, nil
		})}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go a.watchTelegram(ctx)
		synctest.Wait()
		time.Sleep(83 * time.Second)
		cancel()
		synctest.Wait()
		if !slices.Equal(polls, []time.Duration{0, 2 * time.Second, 7 * time.Second, 22 * time.Second, 52 * time.Second, 82 * time.Second}) {
			t.Fatalf("poll times: %v", polls)
		}
	})
}
