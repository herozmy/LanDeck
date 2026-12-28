package app

import (
	"context"
	"fmt"
	"log"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	telegramPollSeconds = 25
	telegramConfirmTTL  = time.Minute
	telegramPowerUsage  = "/pve_power <start|shutdown|reboot|stop> <VMID>"
	telegramDockerUsage = "/nas_docker <start|stop|restart> <容器名或 ID 前缀>"
)

// The single poll loop owns the offset and pending actions. Replacing a session
// invalidates all of its buttons, even if a setting was changed and changed back.
type telegramBot struct {
	a             *app
	client        *telegramClient
	reload        <-chan struct{}
	chatID        string
	control       bool
	since, offset int64
	pending       map[string]telegramAction
}

type telegramAction struct {
	serviceID, revision string
	target              powerTarget
	action, label       string
	userID              int64
	expires             time.Time
}

func (a *app) telegramSession() *telegramBot {
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	config, token, err := a.telegramSnapshot()
	bot := &telegramBot{a: a, reload: a.botReload, since: time.Now().Unix()}
	if err != nil || !config.CommandsEnabled || validateTelegramDestination(config, token) != nil || !validURL(normalizedTelegramAPIBase(config.APIBase), false) {
		return bot
	}
	bot.client = a.telegramClient(token, config.APIBase)
	bot.chatID, bot.control = config.ChatID, config.AllowControl
	bot.pending = make(map[string]telegramAction)
	return bot
}

func (a *app) watchTelegram(ctx context.Context) {
	var lastToken string
	var offset int64
	for ctx.Err() == nil {
		bot := a.telegramSession()
		run, cancel := context.WithCancel(ctx)
		var workers sync.WaitGroup
		if bot.client != nil {
			if bot.client.token == lastToken {
				bot.offset = offset
			}
			workers.Go(func() { bot.poll(run) })
			workers.Go(func() {
				if err := bot.client.setMyCommands(run, bot.commands()); err != nil && run.Err() == nil {
					log.Print("Telegram 快捷菜单注册失败，继续轮询")
				}
			})
		}
		select {
		case <-ctx.Done():
		case <-bot.reload:
		}
		cancel()
		workers.Wait()
		if bot.client != nil {
			lastToken, offset = bot.client.token, bot.offset
		}
	}
}

func (b *telegramBot) poll(ctx context.Context) {
	delays := [...]time.Duration{2 * time.Second, 5 * time.Second, 15 * time.Second, 30 * time.Second}
	attempt := 0
	for ctx.Err() == nil {
		updates, err := b.client.getUpdates(ctx, b.offset, telegramPollSeconds)
		if err != nil {
			if attempt == 0 && ctx.Err() == nil {
				log.Print("Telegram 长轮询失败，将退避重试")
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(delays[attempt]):
			}
			attempt = min(attempt+1, len(delays)-1)
			continue
		}
		attempt = 0
		for _, update := range updates {
			if ctx.Err() != nil {
				return
			}
			if update.ID < b.offset {
				continue
			}
			b.offset = update.ID + 1
			b.handle(ctx, update)
		}
	}
}

func (b *telegramBot) commands() []telegramCommand {
	commands := []telegramCommand{
		{"start", "查看可用命令"}, {"help", "查看帮助与远程控制状态"},
		{"status", "查看服务状态和延迟"}, {"probe", "立即探活全部服务"},
		{"pve", "查看 PVE 节点和实例"}, {"nas", "查看飞牛主机、存储池和容器"}, {"ros", "查看 RouterOS 系统与接口流量"},
	}
	if b.control {
		commands = append(commands, telegramCommand{"pve_power", telegramPowerUsage}, telegramCommand{"nas_docker", telegramDockerUsage})
	}
	return commands
}

func (b *telegramBot) help() string {
	var out strings.Builder
	out.WriteString("LanDeck 命令\n")
	if b.control {
		out.WriteString("远程控制：已启用（需按钮确认，核心锁生效）")
	} else {
		out.WriteString("远程控制：未启用")
	}
	for _, cmd := range b.commands() {
		if strings.HasPrefix(cmd.Description, "/") {
			out.WriteString("\n" + cmd.Description)
		} else {
			fmt.Fprintf(&out, "\n/%s  %s", cmd.Command, cmd.Description)
		}
	}
	return out.String()
}

func (b *telegramBot) authorized(msg *telegramMessage, from telegramUser) bool {
	return msg != nil && !from.IsBot && strconv.FormatInt(msg.Chat.ID, 10) == b.chatID &&
		(msg.Chat.ID < 0 || from.ID == 0 || from.ID == msg.Chat.ID)
}

func (b *telegramBot) handle(ctx context.Context, update telegramUpdate) {
	if b.client == nil {
		return
	}
	select {
	case <-b.reload:
		return
	default:
	}
	if cb := update.Callback; cb != nil {
		if cb.ID != "" && b.authorized(cb.Message, cb.From) {
			b.callback(ctx, cb)
		}
		return
	}
	msg := update.Message
	if msg == nil || msg.Date < b.since || !b.authorized(msg, msg.From) {
		return
	}
	args := strings.Fields(msg.Text)
	if len(args) == 0 {
		return
	}
	var reply string
	switch args[0] {
	case "/start", "/help":
		reply = b.help()
	case "/status", "/probe":
		if args[0] == "/probe" && b.a.probeAll(ctx) != nil {
			return
		}
		reply = b.a.telegramStatus()
	case "/pve", "/nas", "/ros":
		reply = b.a.telegramSummary(ctx, args[0])
	case "/pve_power", "/nas_docker":
		reply = b.prepare(ctx, args, msg.From.ID)
	}
	if reply != "" {
		_ = b.client.sendMessage(ctx, b.chatID, reply)
	}
}

func (a *app) telegramStatus() string {
	services := a.store.list()
	var out strings.Builder
	online, offline := 0, 0
	for _, rec := range services {
		fmt.Fprintf(&out, "\n%s：", rec.Name)
		switch {
		case rec.ProbeType == "none":
			out.WriteString("未启用探活")
		case rec.Probe == nil:
			out.WriteString("尚未探活")
		case rec.Probe.Status == "online":
			online++
			fmt.Fprintf(&out, "在线 · %d ms", rec.Probe.LatencyMS)
		default:
			offline++
			fmt.Fprintf(&out, "离线 · %d ms", rec.Probe.LatencyMS)
		}
	}
	return fmt.Sprintf("共 %d 个服务 · 在线 %d · 离线 %d%s", len(services), online, offline, out.String())
}

func (b *telegramBot) prepare(ctx context.Context, args []string, userID int64) string {
	if !b.control {
		return "未启用远程控制"
	}
	adapter := "fnos"
	if args[0] == "/pve_power" {
		adapter = "pve"
		if len(args) != 3 || !validPVEPower(args[1]) {
			return "用法：" + telegramPowerUsage
		}
		vmid, err := strconv.Atoi(args[2])
		if err != nil || vmid < 100 || vmid > 999999999 || strconv.Itoa(vmid) != args[2] {
			return "用法：" + telegramPowerUsage
		}
	} else if len(args) != 3 || fnosPowerMethods[args[1]] == "" {
		return "用法：" + telegramDockerUsage
	}
	action, problem := b.a.telegramResolve(ctx, adapter, args[2])
	if problem != "" {
		return problem
	}
	now := time.Now()
	for token, pending := range b.pending {
		if !now.Before(pending.expires) {
			delete(b.pending, token)
		}
	}
	if len(b.pending) >= 64 {
		return "待确认操作过多，请稍后重试"
	}
	action.userID, action.action, action.expires = userID, args[1], now.Add(telegramConfirmTTL)
	token := randomID()
	b.pending[token] = action
	buttons := [][]telegramButton{{{"✅ 确认执行", "confirm:" + token}, {"❌ 取消", "cancel:" + token}}}
	text := fmt.Sprintf("请在 60 秒内确认执行 %s：\n%s", action.action, action.label)
	if err := b.client.sendMessageWithButtons(ctx, b.chatID, text, buttons); err != nil {
		delete(b.pending, token)
	}
	return ""
}

func (b *telegramBot) callback(ctx context.Context, cb *telegramCallback) {
	// The callback's Message.Date belongs to the prompt, not the click. Only
	// this session's unexpired, single-use tokens can authorize an operation.
	verb, token, ok := strings.Cut(cb.Data, ":")
	if !ok || (verb != "confirm" && verb != "cancel") {
		return
	}
	action, found := b.pending[token]
	if found && action.userID != cb.From.ID {
		return
	}
	delete(b.pending, token)
	answer := func(text string) { _ = b.client.answerCallbackQuery(ctx, cb.ID, text) }
	switch {
	case !b.control:
		answer("未启用远程控制")
	case !found || !time.Now().Before(action.expires):
		answer("操作已过期或已处理，请重新发起")
	case verb == "cancel":
		answer("操作已取消")
	default:
		answer("正在核实设备状态")
		result := b.confirm(ctx, action)
		_ = b.client.sendMessage(ctx, b.chatID, result+"\n"+action.label+" · "+action.action)
	}
}

func (b *telegramBot) confirm(ctx context.Context, action telegramAction) string {
	a := b.a
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if ctx.Err() != nil || b.reload != a.botReload || !b.control || !time.Now().Before(action.expires) {
		return "操作已过期，未执行"
	}
	rec, ok := a.store.get(action.serviceID)
	if !ok || rec.Revision != action.revision {
		return "服务配置已变更，未执行"
	}
	_, result := a.executePower(ctx, rec, action.target, action.action, true, "telegram")
	return result
}
