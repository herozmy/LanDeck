package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"
)

type telegramNotificationState struct {
	consecutiveFailures int
	alerting            bool
	downSince           time.Time
}

type telegramNotification struct {
	serviceID   string
	serviceName string
	chatID      string
	apiBase     string
	token       string
	kind        string
	failures    int
	downSince   time.Time
	latencyMS   int64
	recoveredAt time.Time
	resource    *resourceMetric
}

func (a *app) telegramSnapshot() (telegramConfig, string, error) {
	a.store.mu.RLock()
	config := normalizeTelegramConfig(a.store.state.Telegram)
	token, err := a.store.decryptTelegramToken(config.BotToken, config.APIBase)
	a.store.mu.RUnlock()
	return config, token, err
}

func telegramNotificationReady(config telegramConfig, token string) bool {
	return config.Enabled && strings.TrimSpace(config.ChatID) != "" && strings.TrimSpace(token) != ""
}

func (a *app) resetNotifyState(serviceID string) {
	if serviceID == "" {
		return
	}
	a.notifyMu.Lock()
	delete(a.notifyStates, serviceID)
	a.notifyMu.Unlock()
}

// observeProbe advances the in-memory alert state machine. It deliberately
// never persists probe or alert state; only completed notifications add audit
// entries through the asynchronous task below.
func (a *app) observeProbe(service Service, result *ProbeResult) {
	config, token, snapshotErr := a.telegramSnapshot()
	notification := a.updateNotifyState(service, result, config, token, snapshotErr)
	if notification != nil {
		a.trackTask(func() { a.deliverTelegramNotification(notification) })
	}
}

// Only the current revision's latest result can advance the alert state.
// Lock order: store.mu, store.probeMu, notifyMu.
func (a *app) observeProbeIfCurrent(service Service, revision string, result *ProbeResult) {
	a.store.mu.RLock()
	a.store.probeMu.RLock()
	current, ok := a.store.state.Services[service.ID]
	if !ok || current.Revision != revision || a.store.probes[service.ID] != result {
		a.store.probeMu.RUnlock()
		a.store.mu.RUnlock()
		return
	}
	config := normalizeTelegramConfig(a.store.state.Telegram)
	token, snapshotErr := a.store.decryptTelegramToken(config.BotToken, config.APIBase)
	notification := a.updateNotifyState(service, result, config, token, snapshotErr)
	a.store.probeMu.RUnlock()
	a.store.mu.RUnlock()
	if notification != nil {
		a.trackTask(func() { a.deliverTelegramNotification(notification) })
	}
}

func (a *app) updateNotifyState(service Service, result *ProbeResult, config telegramConfig, token string, snapshotErr error) *telegramNotification {
	if service.ProbeType == "none" || result == nil {
		a.notifyMu.Lock()
		delete(a.notifyStates, service.ID)
		a.notifyMu.Unlock()
		return nil
	}
	ready := snapshotErr == nil && telegramNotificationReady(config, token)
	now := result.CheckedAt
	if now.IsZero() {
		now = time.Now().UTC()
	}

	var notification *telegramNotification
	a.notifyMu.Lock()
	state := a.notifyStates[service.ID]
	if result.Status == "offline" {
		state.consecutiveFailures++
		if state.downSince.IsZero() {
			state.downSince = now
		}
		if ready && !state.alerting && state.consecutiveFailures >= config.FailureThreshold {
			state.alerting = true
			notification = &telegramNotification{
				serviceID:   service.ID,
				serviceName: service.Name,
				chatID:      config.ChatID,
				apiBase:     config.APIBase,
				token:       token,
				kind:        "offline",
				failures:    state.consecutiveFailures,
				downSince:   state.downSince,
				recoveredAt: now,
			}
		}
		a.notifyStates[service.ID] = state
	} else {
		if state.alerting && ready && config.NotifyRecovery {
			downtime := now.Sub(state.downSince)
			if downtime < 0 {
				downtime = 0
			}
			notification = &telegramNotification{
				serviceID:   service.ID,
				serviceName: service.Name,
				chatID:      config.ChatID,
				apiBase:     config.APIBase,
				token:       token,
				kind:        "recovery",
				downSince:   state.downSince,
				recoveredAt: now,
				latencyMS:   result.LatencyMS,
			}
		}
		delete(a.notifyStates, service.ID)
	}
	a.notifyMu.Unlock()

	return notification
}

func (a *app) deliverTelegramNotification(notification *telegramNotification) {
	if notification == nil {
		return
	}
	client := a.telegramClient(notification.token, notification.apiBase)
	var message, label string
	switch notification.kind {
	case "offline":
		label, message = "服务离线", offlineTelegramMessage(notification)
	case "recovery":
		label, message = "服务恢复", recoveryTelegramMessage(notification)
	case "resource_alert", "resource_recovery":
		label, message = resourceTelegramMessage(notification)
	}
	var err error
	if message == "" {
		err = errors.New("Telegram 通知类型无效")
	} else {
		err = client.sendHTML(a.ctx, notification.chatID, message)
	}
	result := label + "通知发送成功"
	if err != nil {
		result = label + "通知发送失败: " + safeTelegramError(err, notification.token)
	}
	if auditErr := a.store.addAudit(Audit{
		ID:          randomID(),
		Time:        time.Now().UTC(),
		ServiceID:   notification.serviceID,
		ServiceName: notification.serviceName,
		Action:      "notify",
		Target:      "telegram",
		Result:      result,
	}); auditErr != nil {
		log.Printf("Telegram 通知审计写入失败: %v", auditErr)
	}
}

func offlineTelegramMessage(n *telegramNotification) string {
	return fmt.Sprintf("🚨 <b>LanDeck · 服务离线</b>\n\n• 服务：<b>%s</b>\n• 连续失败：%s\n• 时间：%s",
		tgEsc(n.serviceName), tgCode(fmt.Sprintf("%d 次", n.failures)), tgCode(n.recoveredAt.Local().Format(time.DateTime)))
}

func recoveryTelegramMessage(n *telegramNotification) string {
	return fmt.Sprintf("✅ <b>LanDeck · 服务恢复</b>\n\n• 服务：<b>%s</b>\n• 中断时长：%s\n• 当前延迟：%s\n• 时间：%s",
		tgEsc(n.serviceName), tgCode(humanDuration(n.recoveredAt.Sub(n.downSince))),
		tgCode(fmt.Sprintf("%d ms", n.latencyMS)), tgCode(n.recoveredAt.Local().Format(time.DateTime)))
}

func humanDuration(duration time.Duration) string {
	if duration < 0 {
		duration = 0
	}
	seconds := int64(duration / time.Second)
	if seconds < 60 {
		return fmt.Sprintf("%d 秒", seconds)
	}
	minutes := seconds / 60
	seconds %= 60
	if minutes < 60 {
		return fmt.Sprintf("%d 分 %d 秒", minutes, seconds)
	}
	hours := minutes / 60
	minutes %= 60
	return fmt.Sprintf("%d 小时 %d 分", hours, minutes)
}

func safeTelegramError(err error, token string) string {
	if err == nil {
		return ""
	}
	return redactTelegramText(err.Error(), token)
}

func (a *app) sendTelegramTest(ctx context.Context, config telegramConfig, token string) error {
	text := "🔔 <b>LanDeck · Telegram 测试</b>\n\n通知通道连接正常\n• 发送时间：" + tgCode(time.Now().Local().Format(time.DateTime))
	return a.telegramClient(token, config.APIBase).sendHTML(ctx, config.ChatID, text)
}

func (a *app) telegramClient(token, apiBase string) *telegramClient {
	client := newTelegramClient(token, apiBase)
	if a.telegramHTTP != nil {
		httpClient := *a.telegramHTTP
		httpClient.CheckRedirect = rejectTelegramRedirect
		client.http = &httpClient
	}
	return client
}
