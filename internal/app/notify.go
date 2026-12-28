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

// observeProbeIfCurrent keeps the revision check and alert-state transition
// atomic with respect to service edits. Lock order is store.mu then notifyMu.
func (a *app) observeProbeIfCurrent(service Service, revision string, result *ProbeResult) {
	a.store.mu.RLock()
	current, ok := a.store.state.Services[service.ID]
	if !ok || current.Revision != revision {
		a.store.mu.RUnlock()
		return
	}
	config := normalizeTelegramConfig(a.store.state.Telegram)
	token, snapshotErr := a.store.decryptTelegramToken(config.BotToken, config.APIBase)
	notification := a.updateNotifyState(service, result, config, token, snapshotErr)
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
	var err error
	switch notification.kind {
	case "offline":
		err = client.sendMessage(a.ctx, notification.chatID, offlineTelegramMessage(notification))
	case "recovery":
		err = client.sendMessage(a.ctx, notification.chatID, recoveryTelegramMessage(notification))
	default:
		err = errors.New("Telegram 通知类型无效")
	}
	label := "通知"
	if notification.kind == "offline" {
		label = "离线"
	} else if notification.kind == "recovery" {
		label = "恢复"
	}
	result := "服务" + label + "通知发送成功"
	if err != nil {
		result = "服务" + label + "通知发送失败: " + safeTelegramError(err, notification.token)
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

func offlineTelegramMessage(notification *telegramNotification) string {
	return fmt.Sprintf("🚨 服务离线\n服务：%s\n连续失败：%d 次\n时间：%s", notification.serviceName,
		notification.failures, notification.recoveredAt.Local().Format("2006-01-02 15:04:05"))
}

func recoveryTelegramMessage(notification *telegramNotification) string {
	return fmt.Sprintf("✅ 服务恢复\n服务：%s\n中断时长：%s\n当前延迟：%d ms\n时间：%s", notification.serviceName,
		humanDuration(notification.recoveredAt.Sub(notification.downSince)), notification.latencyMS,
		notification.recoveredAt.Local().Format("2006-01-02 15:04:05"))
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
	return a.telegramClient(token, config.APIBase).sendMessage(ctx, config.ChatID, "🔔 LanDeck Telegram 测试消息\n发送时间："+time.Now().Local().Format("2006-01-02 15:04:05"))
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
