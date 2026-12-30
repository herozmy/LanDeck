package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

type telegramDevice struct {
	target       powerTarget
	name, status string
}

func (d telegramDevice) label() string {
	if d.target.kind == "docker" {
		id := d.target.id
		if len(id) > 12 {
			id = id[:12]
		}
		return fmt.Sprintf("Docker %s (%s)", d.name, id)
	}
	kind := "VM"
	if d.target.kind == "lxc" {
		kind = "LXC"
	}
	return fmt.Sprintf("%s · %s %s %s", d.target.node, kind, d.target.id, d.name)
}

func (d telegramDevice) matches(selector string) bool {
	if d.target.kind == "docker" {
		return d.name == selector || strings.HasPrefix(d.target.id, selector)
	}
	return d.target.id == selector
}

func telegramUsage(used, total uint64) string {
	if total == 0 {
		return "暂无数据"
	}
	return fmt.Sprintf("%.1f/%.1f GiB (%.0f%%)", float64(used)/(1<<30), float64(total)/(1<<30), 100*float64(used)/float64(total))
}

func telegramStatusLabel(status string) string {
	status = strings.TrimSpace(status)
	switch strings.ToLower(status) {
	case "online":
		return "在线"
	case "offline":
		return "离线"
	case "running":
		return "运行中"
	case "stopped":
		return "已停止"
	case "paused":
		return "已暂停"
	case "exited":
		return "已退出"
	case "created":
		return "已创建"
	case "restarting":
		return "重启中"
	case "dead":
		return "异常终止"
	case "error":
		return "错误"
	case "clean", "active", "healthy":
		return "正常"
	case "degraded":
		return "降级"
	case "recovering", "resyncing", "reshaping":
		return "同步/重建中"
	case "up":
		return "已启用"
	case "down":
		return "已断开"
	case "disabled":
		return "已禁用"
	case "":
		return "未知"
	default:
		return status
	}
}

func telegramStateIcon(status string) string {
	switch status {
	case "running", "online":
		return "🟢"
	case "stopped", "exited", "dead", "offline":
		return "🔴"
	default:
		return "⚪"
	}
}

// Redact raw values, not markup: a credential may contain '&' or match a tag name.
type telegramSection struct {
	strings.Builder
	redact *strings.Replacer
}

func (s *telegramSection) esc(text string) string { return tgEsc(s.redact.Replace(text)) }

func (s *telegramSection) code(format string, args ...any) string {
	return tgCode(s.redact.Replace(fmt.Sprintf(format, args...)))
}

// A nil summary requests only the inventory needed for resolving a control command.
func (a *app) telegramInventory(ctx context.Context, rec record, summary *telegramSection) ([]telegramDevice, error) {
	if rec.Adapter == "fnos" {
		return a.telegramNAS(ctx, rec, summary)
	}
	return a.telegramPVE(ctx, rec, summary)
}

func (a *app) telegramNAS(ctx context.Context, rec record, summary *telegramSection) ([]telegramDevice, error) {
	var devices []telegramDevice
	d := fnosDashboard{Warnings: map[string]string{}}
	_, err := a.runFNOS(ctx, rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		if summary == nil {
			d.readContainers(ctx, rpc)
			if d.Warnings["docker"] != "" {
				return errors.New("容器列表不完整")
			}
			return nil
		}
		var err error
		d, err = rpc.dashboard(ctx)
		return err
	})
	if err != nil {
		return nil, err
	}
	if summary != nil {
		summary.WriteString("\n" + summary.code("%s · %s", d.Host.Hostname, d.Host.Version))
		var cpu []string
		if d.Host.CPUUsage != nil {
			cpu = append(cpu, fmt.Sprintf("CPU %.1f%%", *d.Host.CPUUsage*100))
		}
		if d.Host.CPUTemp != nil {
			cpu = append(cpu, fmt.Sprintf("%.1f°C", *d.Host.CPUTemp))
		}
		if len(cpu) != 0 {
			summary.WriteString("\n" + tgCode(strings.Join(cpu, " · ")))
		}
		summary.WriteString("\n" + tgCode("内存 "+telegramUsage(d.Host.Memory.Used, d.Host.Memory.Total)))
		for _, pool := range d.Pools {
			summary.WriteString("\n" + summary.code("存储池 %s · %s · %s · %s", pool.Name, pool.RAID, telegramStatusLabel(pool.Status), telegramUsage(pool.Used, pool.Total)))
		}
		if len(d.Warnings) > 0 {
			summary.WriteString("\n⚠️ <i>部分资源信息不可用</i>")
		}
	}
	for _, c := range d.Containers {
		devices = append(devices, telegramDevice{powerTarget{kind: "docker", id: c.ID}, c.Name, c.State})
	}
	return devices, nil
}

func (a *app) telegramPVE(ctx context.Context, rec record, summary *telegramSection) ([]telegramDevice, error) {
	var devices []telegramDevice
	client, err := a.pveClient(rec)
	if err != nil {
		return nil, err
	}
	nodes, err := client.nodes(ctx)
	if err != nil {
		return nil, err
	}
	for _, node := range nodes {
		if summary != nil {
			fmt.Fprintf(summary, "\n%s 节点 %s", telegramStateIcon(node.Status), summary.code("%s · %s", node.Name, telegramStatusLabel(node.Status)))
		}
		if node.Status == "offline" {
			continue
		}
		if summary != nil {
			var host hostStatus
			if err := client.call(ctx, http.MethodGet, "/nodes/"+node.Name+"/status", &host); err == nil {
				summary.WriteString("\n" + tgCode(fmt.Sprintf("CPU %.1f%% · 内存 %s", host.CPU*100, telegramUsage(host.Memory.Used, host.Memory.Total))))
				summary.WriteString("\n" + tgCode("存储 "+telegramUsage(host.Storage.Used, host.Storage.Total)))
			} else {
				summary.WriteString(" · ⚠️ <i>资源查询失败</i>")
			}
		}
		guests, err := client.guests(ctx, node.Name)
		if err != nil {
			if summary == nil {
				return nil, err
			}
			summary.WriteString("\n⚠️ <i>实例查询失败</i>")
			continue
		}
		for _, g := range guests {
			devices = append(devices, telegramDevice{powerTarget{node.Name, g.Kind, strconv.Itoa(g.ID)}, g.Name, g.Status})
		}
	}
	return devices, nil
}

func (a *app) telegramROS(ctx context.Context, rec record, out *telegramSection) error {
	client, err := a.rosClient(rec)
	if err != nil {
		return err
	}
	system, err := client.system(ctx)
	if err != nil {
		return err
	}
	r := system.Resource
	out.WriteString("\n" + out.code("%s · %s · %s", system.Identity, system.Model, r["version"]))
	metrics := []string{"CPU " + r["cpu-load"] + "%"}
	if temp := telegramROSTemperature(system.Health); temp != "" {
		metrics = append(metrics, temp)
	}
	metrics = append(metrics, "运行 "+r["uptime"])
	out.WriteString("\n" + out.code("%s", strings.Join(metrics, " · ")))
	total, totalErr := strconv.ParseUint(r["total-memory"], 10, 64)
	free, freeErr := strconv.ParseUint(r["free-memory"], 10, 64)
	if totalErr == nil && freeErr == nil && total > 0 && free <= total {
		out.WriteString("\n" + tgCode("内存 "+telegramUsage(total-free, total)))
	}
	traffic, err := a.collectROSTraffic(ctx, rec, client)
	if err != nil {
		return err
	}
	for _, port := range traffic.Interfaces {
		if port["type"] == "loopback" || port["name"] == "lo" {
			continue
		}
		icon, status := "⚪", "未知"
		switch {
		case port["disabled"] == "true":
			status = "已禁用"
		case port["running"] == "true":
			icon, status = "🟢", "运行中"
		case port["running"] == "false":
			icon, status = "🔴", "断开"
		}
		fmt.Fprintf(out, "\n%s %s · %s", icon, out.esc(port["name"]), tgEsc(status))
		if port["locked"] == "true" {
			out.WriteString(" 🔒")
		}
		if rx, tx := port[rosRateFields[0]], port[rosRateFields[1]]; rx != "" && tx != "" {
			out.WriteString(" · " + out.code("↓%s ↑%s bit/s", rx, tx))
		} else if port["rx-byte"] != "" && port["tx-byte"] != "" {
			out.WriteString(" · " + out.code("累计 ↓%s ↑%s B", port["rx-byte"], port["tx-byte"]))
		}
	}
	return nil
}

func telegramROSTemperature(health []rosRow) string {
	for _, field := range []string{"cpu-temperature", "temperature", "board-temperature"} {
		for _, row := range health {
			value := row[field]
			if row["name"] == field {
				value = row["value"]
			}
			if _, err := strconv.ParseFloat(value, 64); err == nil {
				return value + "°C"
			}
		}
	}
	return ""
}

func (a *app) telegramSummary(ctx context.Context, command string) string {
	adapter := map[string]string{"/pve": "pve", "/nas": "fnos", "/ros": "ros"}[command]
	title := map[string]string{"pve": "🖥 PVE", "fnos": "💾 飞牛 NAS", "ros": "🌐 RouterOS"}[adapter]
	var out strings.Builder
	for _, rec := range a.store.list() {
		if rec.Adapter != adapter {
			continue
		}
		section := telegramSection{redact: a.telegramDeviceRedactor(rec)}
		fmt.Fprintf(&section, "%s · <b>%s</b>", tgEsc(title), section.esc(rec.Name))
		var err error
		if adapter == "ros" {
			err = a.telegramROS(ctx, rec, &section)
		} else {
			var devices []telegramDevice
			devices, err = a.telegramInventory(ctx, rec, &section)
			for _, device := range devices {
				fmt.Fprintf(&section, "\n%s %s · %s", telegramStateIcon(device.status), section.esc(device.label()), section.esc(telegramStatusLabel(device.status)))
				if a.store.locked(device.target.lockKey(rec)) {
					section.WriteString(" 🔒")
				}
			}
		}
		if err != nil {
			section.WriteString("\n❌ <i>查询失败，请检查服务连接与权限</i>")
		}
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString(section.String())
	}
	if out.Len() == 0 {
		return tgEsc(title) + " · <i>尚未配置对应服务</i>"
	}
	return out.String()
}

func (a *app) telegramDeviceRedactor(rec record) *strings.Replacer {
	var pairs []string
	if c, err := a.store.decrypt(rec); err == nil {
		for _, secret := range []string{c.Identity, c.Secret, c.OTP, c.Passphrase} {
			if secret != "" {
				pairs = append(pairs, secret, "[已隐藏]")
			}
		}
	}
	return strings.NewReplacer(pairs...)
}

func (a *app) telegramResolve(ctx context.Context, adapter, selector string) (telegramAction, string) {
	var match telegramAction
	var key string
	for _, rec := range a.store.list() {
		if rec.Adapter != adapter {
			continue
		}
		devices, err := a.telegramInventory(ctx, rec, nil)
		if err != nil {
			return telegramAction{}, "无法核实全部设备，未执行"
		}
		for _, d := range devices {
			if !d.matches(selector) {
				continue
			}
			candidate := d.target.lockKey(rec)
			if key != "" && (candidate != key || match.target.node != d.target.node) {
				return telegramAction{}, "匹配多个对象，目标有歧义，未执行"
			}
			key = candidate
			match = telegramAction{serviceID: rec.ID, revision: rec.Revision, target: d.target,
				label: a.telegramDeviceRedactor(rec).Replace(rec.Name + " · " + d.label())}
		}
	}
	if key == "" {
		return telegramAction{}, "未找到对应对象，未执行"
	}
	if a.store.locked(key) {
		return telegramAction{}, "对象已锁定，核心锁定已拦截"
	}
	return match, ""
}
