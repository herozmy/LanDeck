package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	defaultTelegramAPIBase = "https://api.telegram.org"
	telegramHTTPTimeout    = 10 * time.Second
	telegramResponseLimit  = 1 << 20
)

type telegramClient struct {
	token   string
	apiBase string
	http    *http.Client
}

type telegramResponse struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
}

type telegramUser struct {
	ID    int64 `json:"id"`
	IsBot bool  `json:"is_bot"`
}

type telegramMessage struct {
	Date int64        `json:"date"`
	Text string       `json:"text"`
	From telegramUser `json:"from"`
	Chat struct {
		ID int64 `json:"id"`
	} `json:"chat"`
}

type telegramCallback struct {
	ID      string           `json:"id"`
	From    telegramUser     `json:"from"`
	Data    string           `json:"data"`
	Message *telegramMessage `json:"message"`
}

type telegramUpdate struct {
	ID       int64             `json:"update_id"`
	Message  *telegramMessage  `json:"message"`
	Callback *telegramCallback `json:"callback_query"`
}

type telegramButton struct {
	Text string `json:"text"`
	Data string `json:"callback_data"`
}

type telegramCommand struct {
	Command     string `json:"command"`
	Description string `json:"description"`
}

func newTelegramClient(token, apiBase string) *telegramClient {
	return &telegramClient{
		token:   strings.TrimSpace(token),
		apiBase: normalizedTelegramAPIBase(apiBase),
		http:    &http.Client{Timeout: telegramHTTPTimeout, CheckRedirect: rejectTelegramRedirect},
	}
}

func rejectTelegramRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

// Never propagate transport errors: the request URL contains the Bot token.
func (c *telegramClient) call(ctx context.Context, method string, payload any, out any) error {
	if c == nil || c.token == "" || strings.TrimSpace(method) == "" {
		return errors.New("Telegram 请求配置无效")
	}
	endpoint, err := c.endpoint(method)
	if err != nil {
		return errors.New("Telegram 请求地址无效")
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return errors.New("Telegram 请求数据无效")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return errors.New("Telegram 请求创建失败")
	}
	req.Header.Set("Content-Type", "application/json")
	httpClient := http.Client{Timeout: telegramHTTPTimeout}
	if c.http != nil {
		httpClient = *c.http
	}
	httpClient.CheckRedirect = rejectTelegramRedirect
	if poll, ok := payload.(telegramPollRequest); ok {
		httpClient.Timeout = time.Duration(poll.Timeout)*time.Second + telegramHTTPTimeout
	}
	res, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return errors.New("Telegram 请求超时")
		}
		return errors.New("Telegram 网络请求失败")
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, telegramResponseLimit))
	if err != nil {
		return errors.New("Telegram 响应读取失败")
	}
	var response telegramResponse
	if err := json.Unmarshal(data, &response); err != nil {
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			return fmt.Errorf("Telegram HTTP %d", res.StatusCode)
		}
		return errors.New("Telegram 响应格式无效")
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("Telegram HTTP %d", res.StatusCode)
	}
	if !response.OK {
		if response.Description == "" {
			return errors.New("Telegram 请求失败")
		}
		return errors.New("Telegram: " + redactTelegramText(response.Description, c.token))
	}
	if out != nil && len(response.Result) > 0 && string(response.Result) != "null" {
		if err := json.Unmarshal(response.Result, out); err != nil {
			return errors.New("Telegram 响应数据无效")
		}
	}
	return nil
}

func (c *telegramClient) endpoint(method string) (string, error) {
	base, err := url.Parse(c.apiBase)
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") {
		return "", errors.New("invalid base")
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/bot" + c.token + "/" + strings.TrimLeft(method, "/")
	base.RawQuery = ""
	base.Fragment = ""
	return base.String(), nil
}

// Only templates supply markup and line breaks, never device-provided fields.
func tgEsc(s string) string {
	return html.EscapeString(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, s))
}

func tgCode(s string) string { return "<code>" + tgEsc(s) + "</code>" }

var errTelegramPromptTooLong = errors.New("确认信息过长，无法完整显示操作目标，未执行")

func (c *telegramClient) sendHTML(ctx context.Context, chatID, text string) error {
	return c.sendHTMLWithButtons(ctx, chatID, text, nil)
}

func (c *telegramClient) sendHTMLWithButtons(ctx context.Context, chatID, text string, buttons [][]telegramButton) error {
	if strings.TrimSpace(chatID) == "" || strings.TrimSpace(text) == "" {
		return errors.New("Telegram 消息参数无效")
	}
	if c != nil && c.token != "" {
		text = strings.ReplaceAll(text, c.token, "[已隐藏]")
	}
	message, isHTML := telegramMessageText(text, true)
	// Never offer a confirmation button without the complete target and action.
	if len(buttons) > 0 && message != text {
		return errTelegramPromptTooLong
	}
	body := map[string]any{
		"chat_id": chatID, "text": message,
		"link_preview_options": map[string]bool{"is_disabled": true},
	}
	if isHTML {
		body["parse_mode"] = "HTML"
	}
	if len(buttons) > 0 {
		body["reply_markup"] = map[string]any{"inline_keyboard": buttons}
	}
	return c.call(ctx, "sendMessage", body, nil)
}

var telegramTags = strings.NewReplacer("<b>", "", "</b>", "", "<code>", "", "</code>", "", "<i>", "", "</i>", "")

// Count UTF-16 units conservatively, including markup. Only cut HTML between
// complete lines outside tags; a single oversized block is sent without parsing.
func telegramMessageText(text string, isHTML bool) (string, bool) {
	const limit = 4096
	const notice = "…（内容过长，已截断）"
	if len(text) <= limit {
		return text, isHTML
	}
	suffix := "\n" + notice
	if isHTML {
		suffix = "\n<i>" + notice + "</i>"
	}
	budget := limit - utf8.RuneCountInString(suffix)
	units, cut, depth := 0, 0, 0
	for i, r := range text {
		if isHTML && r == '<' {
			if strings.HasPrefix(text[i:], "</") {
				depth--
			} else {
				depth++
			}
		}
		if units <= budget && (!isHTML || r == '\n' && depth == 0) {
			cut = i
		}
		units += utf16.RuneLen(r)
		if units > limit {
			if isHTML && cut == 0 {
				// Strip template tags before decoding literal user text, exactly once.
				return telegramMessageText(html.UnescapeString(telegramTags.Replace(text)), false)
			}
			return text[:cut] + suffix, isHTML
		}
	}
	return text, isHTML
}

type telegramPollRequest struct {
	Offset  int64    `json:"offset"`
	Timeout int      `json:"timeout"`
	Allowed []string `json:"allowed_updates"`
}

func (c *telegramClient) getUpdates(ctx context.Context, offset int64, timeoutSec int) ([]telegramUpdate, error) {
	var updates []telegramUpdate
	err := c.call(ctx, "getUpdates", telegramPollRequest{offset, timeoutSec, []string{"message", "callback_query"}}, &updates)
	if err == nil && updates == nil {
		err = errors.New("Telegram 更新列表无效")
	}
	return updates, err
}

func (c *telegramClient) answerCallbackQuery(ctx context.Context, callbackID, text string) error {
	return c.call(ctx, "answerCallbackQuery", map[string]string{"callback_query_id": callbackID, "text": text}, nil)
}

func (c *telegramClient) setMyCommands(ctx context.Context, commands []telegramCommand) error {
	return c.call(ctx, "setMyCommands", map[string]any{"commands": commands}, nil)
}

func redactTelegramText(text, token string) string {
	text = strings.TrimSpace(strings.ReplaceAll(text, "\x00", ""))
	if token != "" {
		text = strings.ReplaceAll(text, token, "[已隐藏]")
	}
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > 240 {
		text = text[:240] + "…"
	}
	if text == "" {
		return "未知错误"
	}
	return text
}
