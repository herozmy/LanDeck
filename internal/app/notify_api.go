package app

import (
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type telegramSettings struct {
	Enabled          bool   `json:"enabled"`
	CommandsEnabled  bool   `json:"commands_enabled"`
	AllowControl     bool   `json:"allow_control"`
	ChatID           string `json:"chat_id"`
	APIBase          string `json:"api_base"`
	FailureThreshold int    `json:"failure_threshold"`
	NotifyRecovery   bool   `json:"notify_recovery"`
}

type telegramNotifyResponse struct {
	telegramSettings
	HasToken bool `json:"has_token"`
}

type telegramNotifyInput struct {
	Enabled          *bool   `json:"enabled"`
	CommandsEnabled  *bool   `json:"commands_enabled"`
	AllowControl     *bool   `json:"allow_control"`
	ChatID           *string `json:"chat_id"`
	APIBase          *string `json:"api_base"`
	FailureThreshold *int    `json:"failure_threshold"`
	NotifyRecovery   *bool   `json:"notify_recovery"`
	BotToken         *string `json:"bot_token"`
}

func publicTelegramConfig(config telegramConfig) telegramNotifyResponse {
	return telegramNotifyResponse{telegramSettings: config.settings(), HasToken: len(config.BotToken) > 0}
}

func (config telegramConfig) settings() telegramSettings {
	config = normalizeTelegramConfig(config)
	return telegramSettings{
		Enabled:          config.Enabled,
		CommandsEnabled:  config.CommandsEnabled,
		AllowControl:     config.AllowControl,
		ChatID:           config.ChatID,
		APIBase:          config.APIBase,
		FailureThreshold: config.FailureThreshold,
		NotifyRecovery:   config.NotifyRecovery,
	}
}

func (a *app) getTelegramNotify(w http.ResponseWriter, _ *http.Request) {
	a.store.mu.RLock()
	config := normalizeTelegramConfig(a.store.state.Telegram)
	a.store.mu.RUnlock()
	send(w, http.StatusOK, publicTelegramConfig(config))
}

func (a *app) currentTelegramConfig() (telegramConfig, string, error) {
	config, token, err := a.telegramSnapshot()
	return config, token, err
}

var telegramTokenPattern = regexp.MustCompile(`^[1-9][0-9]*:[a-zA-Z0-9_-]+$`)
var telegramChannelPattern = regexp.MustCompile(`^@[a-zA-Z0-9_]+$`)

func validateTelegramDestination(config telegramConfig, token string) error {
	if !telegramTokenPattern.MatchString(token) {
		return errors.New("请填写有效的 Bot Token")
	}
	// Notification-only channels may use @username. Updates always carry a numeric chat ID.
	if !config.CommandsEnabled && telegramChannelPattern.MatchString(config.ChatID) {
		return nil
	}
	id, err := strconv.ParseInt(config.ChatID, 10, 64)
	if err != nil || id == 0 || strconv.FormatInt(id, 10) != config.ChatID {
		return errors.New("请填写有效的数字 Chat ID（群组可为负数）")
	}
	return nil
}

func mergeTelegramInput(current telegramConfig, token string, in telegramNotifyInput, requireEnabled bool) (telegramConfig, string, error) {
	current = normalizeTelegramConfig(current)
	previousAPIBase := current.APIBase
	if in.Enabled != nil {
		current.Enabled = *in.Enabled
	}
	if in.CommandsEnabled != nil {
		current.CommandsEnabled = *in.CommandsEnabled
	}
	if in.AllowControl != nil {
		current.AllowControl = *in.AllowControl
	}
	current.AllowControl = current.CommandsEnabled && current.AllowControl
	if in.ChatID != nil {
		current.ChatID = strings.TrimSpace(*in.ChatID)
	}
	if in.APIBase != nil {
		current.APIBase = strings.TrimSpace(*in.APIBase)
	}
	if in.FailureThreshold != nil {
		current.FailureThreshold = *in.FailureThreshold
	}
	if in.NotifyRecovery != nil {
		current.NotifyRecovery = *in.NotifyRecovery
	}
	if in.FailureThreshold != nil && (current.FailureThreshold < 1 || current.FailureThreshold > 10) {
		return telegramConfig{}, "", errors.New("连续失败次数阈值必须在 1 到 10 之间")
	}
	if current.APIBase != "" && !validURL(current.APIBase, false) {
		return telegramConfig{}, "", errors.New("API 反代地址必须是有效的 http 或 https 地址")
	}
	tokenProvided := in.BotToken != nil && strings.TrimSpace(*in.BotToken) != ""
	if len(current.BotToken) > 0 && normalizedTelegramAPIBase(previousAPIBase) != normalizedTelegramAPIBase(current.APIBase) && !tokenProvided {
		return telegramConfig{}, "", errors.New("更改 Telegram API 地址前请重新填写 Bot Token")
	}
	if tokenProvided {
		token = strings.TrimSpace(*in.BotToken)
	}
	if requireEnabled && (current.Enabled || current.CommandsEnabled) {
		if err := validateTelegramDestination(current, token); err != nil {
			return telegramConfig{}, "", err
		}
	}
	if !requireEnabled && (token == "" || current.ChatID == "") {
		return telegramConfig{}, "", errors.New("发送测试前请填写 Bot Token 与 Chat ID")
	}
	return current, token, nil
}

func (a *app) saveTelegramNotify(w http.ResponseWriter, r *http.Request) {
	var in telegramNotifyInput
	if !decode(w, r, &in) {
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	current, token, decryptErr := a.currentTelegramConfig()
	if decryptErr != nil && (in.BotToken == nil || strings.TrimSpace(*in.BotToken) == "") {
		fail(w, http.StatusBadRequest, "已保存的 Bot Token 无法读取，请重新填写")
		return
	}
	config, token, err := mergeTelegramInput(current, token, in, true)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	config.BotToken = current.BotToken
	if in.BotToken != nil && strings.TrimSpace(*in.BotToken) != "" {
		config.BotToken = a.store.encryptTelegramToken(token, config.APIBase)
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceName: "Telegram", Action: "notify_config", Target: "telegram", Result: "已保存"}
	if err := a.store.update(func(st *state) error {
		st.Telegram = config
		st.appendAudit(entry)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	close(a.botReload)
	a.botReload = make(chan struct{})
	send(w, http.StatusOK, publicTelegramConfig(config))
}

func (a *app) testTelegramNotify(w http.ResponseWriter, r *http.Request) {
	var in telegramNotifyInput
	if !decode(w, r, &in) {
		return
	}
	current, token, _ := a.currentTelegramConfig()
	config, token, err := mergeTelegramInput(current, token, in, false)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := a.sendTelegramTest(r.Context(), config, token); err != nil {
		err = errors.New(safeTelegramError(err, token))
		_ = a.store.addAudit(Audit{ID: randomID(), Time: time.Now().UTC(), ServiceName: "Telegram", Action: "notify_test", Target: "telegram", Result: "发送失败: " + err.Error()})
		fail(w, http.StatusBadGateway, err.Error())
		return
	}
	if err := a.store.addAudit(Audit{ID: randomID(), Time: time.Now().UTC(), ServiceName: "Telegram", Action: "notify_test", Target: "telegram", Result: "发送成功"}); err != nil {
		internal(w, err)
		return
	}
	send(w, http.StatusOK, map[string]any{"ok": true, "message": "测试消息已发送"})
}
