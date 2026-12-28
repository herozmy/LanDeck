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
		return fmt.Sprintf("Docker %s (%s)", d.name, d.target.id[:12])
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

// A nil summary requests only the inventory needed for resolving a control command.
func (a *app) telegramInventory(ctx context.Context, rec record, summary *strings.Builder) ([]telegramDevice, error) {
	if rec.Adapter == "fnos" {
		return a.telegramNAS(ctx, rec, summary)
	}
	return a.telegramPVE(ctx, rec, summary)
}

func (a *app) telegramNAS(ctx context.Context, rec record, summary *strings.Builder) ([]telegramDevice, error) {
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
		fmt.Fprintf(summary, "\n飞牛 %s · %s", d.Host.Hostname, d.Host.Version)
		if d.Host.CPUUsage != nil {
			fmt.Fprintf(summary, "\nCPU %.1f%%", *d.Host.CPUUsage*100)
		}
		if d.Host.CPUTemp != nil {
			fmt.Fprintf(summary, " · %.1f°C", *d.Host.CPUTemp)
		}
		fmt.Fprintf(summary, "\n内存 %s", telegramUsage(d.Host.Memory.Used, d.Host.Memory.Total))
		for _, pool := range d.Pools {
			fmt.Fprintf(summary, "\n存储池 %s %s %s · %s", pool.Name, pool.RAID, pool.Status, telegramUsage(pool.Used, pool.Total))
		}
		if len(d.Warnings) > 0 {
			summary.WriteString("\n部分资源信息不可用")
		}
	}
	for _, c := range d.Containers {
		devices = append(devices, telegramDevice{powerTarget{kind: "docker", id: c.ID}, c.Name, c.State})
	}
	return devices, nil
}

func (a *app) telegramPVE(ctx context.Context, rec record, summary *strings.Builder) ([]telegramDevice, error) {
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
			fmt.Fprintf(summary, "\n节点 %s · %s", node.Name, node.Status)
		}
		if node.Status == "offline" {
			continue
		}
		if summary != nil {
			var host hostStatus
			if err := client.call(ctx, http.MethodGet, "/nodes/"+node.Name+"/status", &host); err == nil {
				fmt.Fprintf(summary, "\nCPU %.1f%% · 内存 %s · 存储 %s", host.CPU*100, telegramUsage(host.Memory.Used, host.Memory.Total), telegramUsage(host.Storage.Used, host.Storage.Total))
			} else {
				summary.WriteString(" · 资源查询失败")
			}
		}
		guests, err := client.guests(ctx, node.Name)
		if err != nil {
			if summary == nil {
				return nil, err
			}
			summary.WriteString("\n实例查询失败")
			continue
		}
		for _, g := range guests {
			devices = append(devices, telegramDevice{powerTarget{node.Name, g.Kind, strconv.Itoa(g.ID)}, g.Name, g.Status})
		}
	}
	return devices, nil
}

func (a *app) telegramROS(ctx context.Context, rec record, out *strings.Builder) error {
	client, err := a.rosClient(rec)
	if err != nil {
		return err
	}
	system, err := client.system(ctx)
	if err != nil {
		return err
	}
	r := system.Resource
	fmt.Fprintf(out, "\nRouterOS %s · %s %s · CPU %s%% · 运行 %s", r["version"], system.Identity, system.Model, r["cpu-load"], r["uptime"])
	traffic, err := a.collectROSTraffic(ctx, rec, client)
	if err != nil {
		return err
	}
	for _, port := range traffic.Interfaces {
		if port["type"] == "loopback" || port["name"] == "lo" {
			continue
		}
		status := "断开"
		if port["disabled"] == "true" {
			status = "已禁用"
		} else if port["running"] == "true" {
			status = "运行中"
		}
		fmt.Fprintf(out, "\n%s · %s", port["name"], status)
		if rx, tx := port[rosRateFields[0]], port[rosRateFields[1]]; rx != "" && tx != "" {
			fmt.Fprintf(out, " · ↓%s ↑%s bit/s", rx, tx)
		} else if port["rx-byte"] != "" && port["tx-byte"] != "" {
			fmt.Fprintf(out, " · 累计 ↓%s ↑%s B", port["rx-byte"], port["tx-byte"])
		}
	}
	return nil
}

func (a *app) telegramSummary(ctx context.Context, command string) string {
	adapter := map[string]string{"/pve": "pve", "/nas": "fnos", "/ros": "ros"}[command]
	var out strings.Builder
	for _, rec := range a.store.list() {
		if rec.Adapter != adapter {
			continue
		}
		var section strings.Builder
		section.WriteString(rec.Name)
		var err error
		if adapter == "ros" {
			err = a.telegramROS(ctx, rec, &section)
		} else {
			var devices []telegramDevice
			devices, err = a.telegramInventory(ctx, rec, &section)
			for _, device := range devices {
				fmt.Fprintf(&section, "\n%s · %s", device.label(), device.status)
				if a.store.locked(device.target.lockKey(rec)) {
					section.WriteString(" 🔒")
				}
			}
		}
		if err != nil {
			section.WriteString("\n查询失败，请检查服务连接与权限")
		}
		out.WriteString(a.telegramDeviceText(rec, section.String()) + "\n\n")
	}
	if out.Len() == 0 {
		return "尚未配置对应服务"
	}
	return strings.TrimSpace(out.String())
}

// Never relay raw upstream errors or credentials echoed in device-provided names.
func (a *app) telegramDeviceText(rec record, text string) string {
	if c, err := a.store.decrypt(rec); err == nil {
		for _, secret := range []string{c.Identity, c.Secret, c.OTP} {
			if secret != "" {
				text = strings.ReplaceAll(text, secret, "[已隐藏]")
			}
		}
	}
	return text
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
				label: a.telegramDeviceText(rec, rec.Name+" · "+d.label())}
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
