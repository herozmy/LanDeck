package app

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type resourceAlertState struct {
	consecutive int
	alerting    bool
	alertedAt   time.Time
	lastSentAt  time.Time
}

type resourceMetric struct {
	key, label  string
	value       float64
	threshold   int
	used, total uint64
	health      string
}

func (a *app) resetResourceState(id string) {
	a.notifyMu.Lock()
	defer a.notifyMu.Unlock()
	for key := range a.resourceAlertStates {
		if strings.HasPrefix(key, id+":") {
			delete(a.resourceAlertStates, key)
		}
	}
}

func (a *app) resetResourceConfig(old, next telegramConfig) {
	a.notifyMu.Lock()
	defer a.notifyMu.Unlock()
	if !next.Enabled || !next.ResourceAlertEnabled {
		clear(a.resourceAlertStates)
		return
	}
	for key, state := range a.resourceAlertStates {
		var before, after int
		switch key[strings.LastIndexByte(key, ':')+1:] {
		case "cpu":
			before, after = old.CPUThreshold, next.CPUThreshold
		case "memory":
			before, after = old.MemoryThreshold, next.MemoryThreshold
		case "storage":
			before, after = old.StorageThreshold, next.StorageThreshold
		default:
			continue
		}
		if after == 0 {
			delete(a.resourceAlertStates, key)
		} else if before != after && !state.alerting {
			// Previous samples cannot count towards a new threshold. Keep the cooldown.
			state.consecutive = 0
			a.resourceAlertStates[key] = state
		}
	}
}

// Missing samples never reach this transition. A recovery retains the last
// alert time so a rebound must still wait out the original cooldown.
func (s *resourceAlertState) observe(m resourceMetric, config telegramConfig, now time.Time) string {
	if m.health == "" && m.threshold == 0 {
		*s = resourceAlertState{}
		return ""
	}
	high := m.value >= float64(m.threshold)
	normal := m.value <= float64(m.threshold-5)
	if m.health != "" {
		high = m.health == "degraded" || m.health == "error"
		normal = m.health == "clean" || m.health == "active" || m.health == "healthy"
	}
	switch {
	case high:
		s.consecutive++
		cooldown := time.Duration(config.ResourceCooldownMin) * time.Minute
		if !s.alerting && s.consecutive >= config.ResourceConsecutive && (s.lastSentAt.IsZero() || now.Sub(s.lastSentAt) >= cooldown) {
			s.alerting, s.alertedAt, s.lastSentAt = true, now, now
			return "resource_alert"
		}
	case normal:
		recovering := s.alerting && config.NotifyRecovery
		s.alerting, s.consecutive = false, 0
		if recovering {
			return "resource_recovery"
		}
	case !s.alerting:
		s.consecutive = 0
	}
	return ""
}

func (a *app) watchResources(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		a.checkResourcesOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (a *app) checkResourcesOnce(ctx context.Context) {
	config, token, err := a.telegramSnapshot()
	if err != nil || !config.ResourceAlertEnabled || !telegramNotificationReady(config, token) {
		return
	}
	var targets []record
	a.store.mu.RLock()
	for _, rec := range a.store.state.Services {
		switch rec.Adapter {
		case "pve", "fnos", "ros", "linux":
			targets = append(targets, rec)
		}
	}
	a.store.mu.RUnlock()
	jobs := make(chan record)
	var workers sync.WaitGroup
	for range min(4, len(targets)) {
		workers.Go(func() {
			for rec := range jobs {
				a.checkResourceTarget(ctx, rec, config, token)
			}
		})
	}
	for _, rec := range targets {
		if ctx.Err() != nil {
			break
		}
		jobs <- rec
	}
	close(jobs)
	workers.Wait()
}

// Caller holds store.mu for reading. A queued or in-flight sample belongs only
// to the service revision and Telegram destination it was collected for.
func (a *app) resourceTargetCurrent(rec record, config telegramConfig) bool {
	current, ok := a.store.state.Services[rec.ID]
	tg := a.store.state.Telegram
	return ok && current.Revision == rec.Revision && tg.settings() == config.settings() && bytes.Equal(tg.BotToken, config.BotToken)
}

func (a *app) checkResourceTarget(ctx context.Context, rec record, config telegramConfig, token string) {
	a.store.mu.RLock()
	current := a.resourceTargetCurrent(rec, config)
	a.store.mu.RUnlock()
	if !current || ctx.Err() != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	metrics := a.collectResourceMetrics(ctx, rec, config)
	if len(metrics) == 0 || ctx.Err() != nil {
		return
	}
	notifications := a.updateResourceStates(rec, config, metrics, time.Now().UTC())
	if len(notifications) == 0 {
		return
	}
	redact := a.telegramDeviceRedactor(rec)
	name := redactTelegramText(redact.Replace(rec.Name), token)
	for _, n := range notifications {
		n.serviceID, n.serviceName = rec.ID, name
		n.chatID, n.apiBase, n.token = config.ChatID, config.APIBase, token
		n.resource.label = redactTelegramText(redact.Replace(n.resource.label), token)
		a.trackTask(func() { a.deliverTelegramNotification(n) })
	}
}

func (a *app) updateResourceStates(rec record, config telegramConfig, metrics []resourceMetric, now time.Time) []*telegramNotification {
	a.store.mu.RLock()
	defer a.store.mu.RUnlock()
	if !a.resourceTargetCurrent(rec, config) {
		return nil
	}
	a.notifyMu.Lock()
	defer a.notifyMu.Unlock()
	var notifications []*telegramNotification
	for _, metric := range metrics {
		key := rec.ID + ":" + metric.key
		state := a.resourceAlertStates[key]
		kind := state.observe(metric, config, now)
		if state.consecutive == 0 && state.lastSentAt.IsZero() {
			delete(a.resourceAlertStates, key)
		} else {
			a.resourceAlertStates[key] = state
		}
		if kind != "" {
			notifications = append(notifications, &telegramNotification{
				kind: kind, resource: &metric, downSince: state.alertedAt, recoveredAt: now,
			})
		}
	}
	return notifications
}

func (a *app) collectResourceMetrics(ctx context.Context, rec record, config telegramConfig) []resourceMetric {
	var metrics []resourceMetric
	cpu := func(key, label string, percent float64) {
		if percent >= 0 && percent <= 100 {
			metrics = append(metrics, resourceMetric{key: key + ":cpu", label: label + "CPU 使用率", value: percent, threshold: config.CPUThreshold})
		}
	}
	capacity := func(key, label string, used, total uint64, threshold int) {
		if total > 0 && used <= total {
			metrics = append(metrics, resourceMetric{key: key, label: label, threshold: threshold,
				value: 100 * float64(used) / float64(total), used: used, total: total})
		}
	}
	switch rec.Adapter {
	case "linux":
		d, err := a.collectLinux(ctx, rec, false)
		if err != nil {
			return nil
		}
		if d.Host.CPUPercent != nil {
			cpu("host", "", *d.Host.CPUPercent)
		}
		capacity("host:memory", "内存使用率", d.Host.Memory.Used, d.Host.Memory.Total, config.MemoryThreshold)
		for _, disk := range d.Disks {
			capacity("mount/"+disk.Mount+":storage", "挂载点 "+disk.Mount+" · 存储使用率", disk.Used, disk.Total, config.StorageThreshold)
		}
	case "pve":
		client, err := a.pveClient(rec)
		if err != nil {
			return nil
		}
		nodes, err := client.nodes(ctx)
		if err != nil {
			return nil
		}
		for _, node := range nodes {
			if node.Status != "online" {
				continue
			}
			host := hostStatus{CPU: -1}
			if err := client.call(ctx, http.MethodGet, "/nodes/"+node.Name+"/status", &host); err != nil {
				continue
			}
			key, label := "node/"+node.Name, "节点 "+node.Name+" · "
			cpu(key, label, host.CPU*100)
			capacity(key+":memory", label+"内存使用率", host.Memory.Used, host.Memory.Total, config.MemoryThreshold)
			capacity(key+":storage", label+"根分区存储使用率", host.Storage.Used, host.Storage.Total, config.StorageThreshold)
		}
	case "fnos":
		_, err := a.runFNOS(ctx, rec, true, func(ctx context.Context, rpc *fnosRPC) error {
			d, err := rpc.dashboard(ctx)
			if err != nil {
				return err
			}
			if d.Host.CPUUsage != nil {
				cpu("host", "", *d.Host.CPUUsage*100)
			}
			capacity("host:memory", "内存使用率", d.Host.Memory.Used, d.Host.Memory.Total, config.MemoryThreshold)
			for _, pool := range d.Pools {
				key, label := "pool/"+pool.ID, "存储池 "+rpc.safeReplyText(pool.Name)+" · "
				capacity(key+":storage", label+"存储使用率", pool.Used, pool.Total, config.StorageThreshold)
				if health := strings.ToLower(strings.TrimSpace(pool.Status)); health != "" {
					metrics = append(metrics, resourceMetric{key: key + ":health", label: label + "健康状态", health: health})
				}
			}
			return nil
		})
		if err != nil {
			return nil
		}
	case "ros":
		client, err := a.rosClient(rec)
		if err != nil {
			return nil
		}
		system, err := client.system(ctx)
		if err != nil {
			return nil
		}
		r := system.Resource
		if load, err := strconv.ParseFloat(r["cpu-load"], 64); err == nil {
			cpu("host", "", load)
		}
		total, totalErr := strconv.ParseUint(r["total-memory"], 10, 64)
		free, freeErr := strconv.ParseUint(r["free-memory"], 10, 64)
		if totalErr == nil && freeErr == nil && free <= total {
			capacity("host:memory", "内存使用率", total-free, total, config.MemoryThreshold)
		}
	}
	return metrics
}

func resourceTelegramMessage(n *telegramNotification) (string, string) {
	m := n.resource
	value, threshold := fmt.Sprintf("%.1f%%", m.value), fmt.Sprintf("%d%%", m.threshold)
	if m.health != "" {
		value, threshold = telegramStatusLabel(m.health), "降级或错误"
	} else if m.total > 0 {
		divisor := float64(1)
		for _, unit := range []string{"B", "KiB", "MiB", "GiB", "TiB", "PiB"} {
			if float64(m.total) < divisor*1024 || unit == "PiB" {
				value += fmt.Sprintf("（%.1f/%.1f %s）", float64(m.used)/divisor, float64(m.total)/divisor, unit)
				break
			}
			divisor *= 1024
		}
	}
	title, detail := "⚠️ <b>LanDeck · 资源告警</b>", "触发阈值："+tgCode(threshold)
	label := "资源告警"
	if n.kind == "resource_recovery" {
		title, detail = "✅ <b>LanDeck · 资源恢复</b>", "持续时长："+tgCode(humanDuration(n.recoveredAt.Sub(n.downSince)))
		label = "资源恢复"
	}
	return label + "（" + m.label + "）", fmt.Sprintf("%s\n\n• 设备：<b>%s</b>\n• 指标：%s\n• 当前值：%s\n• %s\n• 时间：%s",
		title, tgEsc(n.serviceName), tgCode(m.label), tgCode(value), detail, tgCode(n.recoveredAt.Local().Format(time.DateTime)))
}
