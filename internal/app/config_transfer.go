package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const configImportLimit = 512 << 10

// Explicit allowlist in both directions: never serialize a record or accept
// serviceInput here, even if those types acquire more fields in the future.
type configService struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Group           string `json:"group"`
	URL             string `json:"url"`
	ExternalURL     string `json:"external_url"`
	ProbeType       string `json:"probe_type"`
	Insecure        bool   `json:"insecure_skip_verify"`
	Adapter         string `json:"adapter_type"`
	Description     string `json:"description"`
	SortOrder       int    `json:"sort_order"`
	AuthMode        string `json:"auth_mode"`
	HostFingerprint string `json:"ssh_host_fingerprint,omitempty"`
}

type configBackup struct {
	SchemaVersion   int               `json:"schema_version"`
	ExportedAt      time.Time         `json:"exported_at"`
	Services        []configService   `json:"services"`
	Groups          []string          `json:"groups"`
	PinnedIDs       []string          `json:"pinned_ids"`
	OverviewWidgets overviewWidgets   `json:"overview_widgets"`
	Locks           []string          `json:"locks"`
	Telegram        *telegramSettings `json:"telegram"`
}

type configImportRequest struct {
	Mode      string       `json:"mode"`
	Confirmed bool         `json:"confirmed"`
	Config    configBackup `json:"config"`
}

// Version 1 backups predate resource alerts. Decode over defaults so omitted
// thresholds and explicit zeros are distinct, including in partial backups.
func (tg *telegramSettings) UnmarshalJSON(data []byte) error {
	defaults := defaultTelegramConfig().settings()
	defaults.FailureThreshold = 0 // Still required in the original format.
	defaults.NotifyRecovery = false
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode((*telegramResponseSettings)(&defaults)); err != nil {
		return err
	}
	*tg = defaults
	return nil
}

type configImportSummary struct {
	Added           int `json:"added_services"`
	Skipped         int `json:"skipped_services"`
	Replaced        int `json:"replaced_services"`
	NeedCredentials int `json:"need_credentials_count"`
	Groups          int `json:"groups_count"`
	Locks           int `json:"locks_count"`
}

func (s *store) configBackup() configBackup {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st := &s.state
	telegram := st.Telegram.settings()
	out := configBackup{
		SchemaVersion: 1, ExportedAt: time.Now(), Services: make([]configService, 0, len(st.Services)),
		Groups: append([]string{}, st.Groups...), PinnedIDs: append([]string{}, st.PinnedIDs...),
		OverviewWidgets: st.OverviewWidgets.withDefaults(), Locks: []string{}, Telegram: &telegram,
	}
	for _, rec := range sortedRecords(st.Services) {
		out.Services = append(out.Services, configService{
			ID: rec.ID, Name: rec.Name, Group: rec.Group, URL: rec.URL, ExternalURL: rec.ExternalURL,
			ProbeType: rec.ProbeType, Insecure: rec.Insecure, Adapter: rec.Adapter, Description: rec.Description,
			SortOrder: rec.SortOrder, AuthMode: rec.AuthMode, HostFingerprint: rec.HostFingerprint,
		})
	}
	for key, locked := range st.Locks {
		if locked && validPhysicalLockKey(key) {
			out.Locks = append(out.Locks, key)
		}
	}
	slices.Sort(out.Locks)
	return out
}

func (a *app) exportConfig(w http.ResponseWriter, _ *http.Request) {
	out := a.store.configBackup()
	w.Header().Set("Content-Disposition", `attachment; filename="landeck-config-`+out.ExportedAt.Format("20060102")+`.json"`)
	w.Header().Set("Cache-Control", "no-store")
	send(w, http.StatusOK, out)
}

func validPhysicalLockKey(key string) bool {
	rest, ok := strings.CutPrefix(key, "v2/")
	if !ok {
		return false
	}
	adapter, rest, _ := strings.Cut(rest, "/")
	target, object, _ := strings.Cut(rest, "/")
	raw, err := url.PathUnescape(target)
	if err != nil || (adapter != "linux" && !validURL(raw, false)) || strings.ContainsFunc(raw, unicode.IsControl) {
		return false
	}
	rec := record{Service: Service{Adapter: adapter, URL: raw}}
	if physicalLockKey(rec, object) != key {
		return false
	}
	kind, id, _ := strings.Cut(object, "/")
	switch adapter {
	case "linux":
		_, valid := sshAddress(raw)
		return valid && validLinuxObject(kind, id) && (kind != "host" || object == "host")
	case "pve":
		n, err := strconv.Atoi(id)
		return (kind == "qemu" || kind == "lxc") && err == nil && n >= 100 && n <= 999999999 && strconv.Itoa(n) == id
	case "fnos":
		return kind == "docker" && fnosContainerID.MatchString(id)
	case "ros":
		resource, target, _ := strings.Cut(id, "/")
		return kind == "ros" && slices.Contains([]string{"interface", "lease", "filter", "nat", "mangle"}, resource) &&
			len(target) <= 256 && rosID.MatchString(target) && target == strings.ToUpper(target)
	}
	return false
}

var configServiceID = regexp.MustCompile(`^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$`)

func (in *configImportRequest) validate() ([]record, error) {
	if in.Mode == "" {
		in.Mode = "merge"
	}
	if in.Mode != "merge" && in.Mode != "replace" {
		return nil, errors.New("导入模式无效")
	}
	if in.Mode == "replace" && !in.Confirmed {
		return nil, errors.New("覆盖导入需要二次确认")
	}
	c := &in.Config
	if c.SchemaVersion != 1 {
		return nil, errors.New("不支持的配置版本")
	}
	if c.Services == nil || c.ExportedAt.IsZero() || (in.Mode == "replace" &&
		(c.Groups == nil || c.PinnedIDs == nil || c.Locks == nil || c.OverviewWidgets.Widgets == nil || c.Telegram == nil)) {
		return nil, errors.New("备份配置不完整，请重新导出")
	}
	records := make([]record, 0, len(c.Services))
	seen := make(map[string]bool, len(c.Services))
	for i, item := range c.Services {
		if !configServiceID.MatchString(item.ID) || item.ID == "order" || seen[item.ID] {
			return nil, errors.New("服务 ID 无效或重复")
		}
		seen[item.ID] = true
		rec, err := prepareServiceConfig(Service{
			Name: item.Name, Group: item.Group, URL: item.URL, ExternalURL: item.ExternalURL,
			ProbeType: item.ProbeType, Insecure: item.Insecure, Adapter: item.Adapter,
			Description: item.Description, SortOrder: item.SortOrder, AuthMode: item.AuthMode, HostFingerprint: item.HostFingerprint,
		}, item.ID, record{})
		if err != nil {
			return nil, fmt.Errorf("第 %d 项服务：%w", i+1, err)
		}
		records = append(records, rec)
	}
	for i, name := range c.Groups {
		name = strings.TrimSpace(name)
		if name == "" || !validGroup(name) {
			return nil, errors.New("分组名称无效")
		}
		c.Groups[i] = name
	}
	for _, key := range c.Locks {
		if !validPhysicalLockKey(key) {
			return nil, errors.New("核心锁键无效")
		}
	}
	if err := c.OverviewWidgets.validate(); err != nil {
		return nil, err
	}
	if tg := c.Telegram; tg != nil {
		tg.APIBase, tg.ChatID = strings.TrimSpace(tg.APIBase), strings.TrimSpace(tg.ChatID)
		if tg.APIBase != "" && !validURL(tg.APIBase, false) {
			return nil, errors.New("Telegram API 地址无效")
		}
		if tg.FailureThreshold < 1 || tg.FailureThreshold > 10 {
			return nil, errors.New("连续失败次数阈值必须在 1 到 10 之间")
		}
		if err := tg.importConfig().validateResourceAlerts(); err != nil {
			return nil, err
		}
	}
	return records, nil
}

func (c configBackup) applyLayout(st *state, replace bool) error {
	layout := c.OverviewWidgets
	for _, list := range [][]OverviewWidget{layout.Widgets, layout.MobileWidgets} {
		if _, err := validateWidgetBindings(list, nil, st.Services); err != nil {
			return err
		}
		for _, w := range list {
			if w.ServiceID == "" {
				continue
			}
			rec, ok := st.Services[w.ServiceID]
			if !ok || (strings.HasPrefix(w.Kind, "pve_") && rec.Adapter != "pve") {
				return errors.New("首页模块关联的服务不存在或类型不匹配")
			}
		}
	}
	seen := map[string]bool{}
	for _, id := range c.PinnedIDs {
		if _, ok := st.Services[id]; !ok || seen[id] {
			return errors.New("置顶服务 ID 无效或重复")
		}
		seen[id] = true
	}
	if !replace {
		current := st.OverviewWidgets
		if current.Customized || len(layout.Widgets)+len(layout.MobileWidgets) == 0 {
			return nil
		}
		if current.MobileCustomized {
			layout.MobileWidgets, layout.MobileColumns, layout.MobileCustomized = current.MobileWidgets, current.MobileColumns, true
		}
	}
	st.OverviewWidgets, st.PinnedIDs = layout, c.PinnedIDs
	return nil
}

func (tg telegramSettings) importConfig() telegramConfig {
	return telegramConfig{
		ChatID: tg.ChatID, APIBase: tg.APIBase, FailureThreshold: tg.FailureThreshold, NotifyRecovery: tg.NotifyRecovery,
		ResourceAlertEnabled: tg.ResourceAlertEnabled, CPUThreshold: tg.CPUThreshold,
		MemoryThreshold: tg.MemoryThreshold, StorageThreshold: tg.StorageThreshold,
		ResourceConsecutive: tg.ResourceConsecutive, ResourceCooldownMin: tg.ResourceCooldownMin,
	}
}

func (s *store) importTelegram(st *state, tg *telegramSettings, replace bool) (bool, error) {
	old := st.Telegram
	if tg == nil || (!replace && (len(old.BotToken) != 0 || old.settings() != defaultTelegramConfig().settings())) {
		return false, nil
	}
	next := tg.importConfig()
	if replace && normalizedTelegramAPIBase(old.APIBase) == normalizedTelegramAPIBase(next.APIBase) {
		token, err := s.decryptTelegramToken(old.BotToken, old.APIBase)
		if err == nil && telegramTokenPattern.MatchString(token) {
			next.BotToken = old.BotToken
			next.Enabled, next.CommandsEnabled, next.AllowControl = tg.Enabled, tg.CommandsEnabled, tg.CommandsEnabled && tg.AllowControl
			if next.Enabled || next.CommandsEnabled {
				if err := validateTelegramDestination(next, token); err != nil {
					return false, err
				}
			}
		}
	}
	st.Telegram = next
	return old.settings() != next.settings() || !bytes.Equal(old.BotToken, next.BotToken), nil
}

func (a *app) importConfig(w http.ResponseWriter, r *http.Request) {
	var in configImportRequest
	if !decodeLimited(w, r, &in, configImportLimit) {
		return
	}
	records, err := in.validate()
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	replace := in.Mode == "replace"
	c := in.Config
	var result configImportSummary
	var validationErr error
	var reload bool
	err = a.store.update(func(st *state) error {
		previous := st.Services
		if replace {
			st.Services = make(map[string]record, len(records))
			st.Groups, st.Locks = []string{}, map[string]bool{}
		}
		for _, name := range c.Groups {
			st.rememberGroup(name)
		}
		for i, rec := range records {
			old, exists := previous[rec.ID]
			if exists && !replace {
				result.Skipped++
				continue
			}
			if exists {
				result.Replaced++
				// Normalization (notably http :8006) must not mask an edit.
				if rec.needsCredential() && c.Services[i].URL == old.URL && c.Services[i].AuthMode == old.AuthMode {
					a.store.retainCredential(old, &rec)
				}
			} else {
				result.Added++
			}
			if rec.needsCredential() && !rec.HasCredential {
				result.NeedCredentials++
			}
			st.Services[rec.ID] = rec
			st.rememberGroup(rec.Group)
		}
		for _, key := range c.Locks {
			if _, exists := st.Locks[key]; !exists {
				st.Locks[key] = true
			}
		}
		if validationErr = c.applyLayout(st, replace); validationErr != nil {
			return validationErr
		}
		reload, validationErr = a.store.importTelegram(st, c.Telegram, replace)
		if validationErr != nil {
			return validationErr
		}
		result.Groups = len(st.Groups)
		for key, locked := range st.Locks {
			if locked && strings.HasPrefix(key, "v2/") {
				result.Locks++
			}
		}
		st.appendAudit(Audit{ID: randomID(), Time: time.Now().UTC(), ServiceName: "LanDeck", Action: "config_import", Target: in.Mode,
			Result: fmt.Sprintf("新增 %d 项服务，更新 %d 项服务", result.Added, result.Replaced)})
		return nil
	})
	if validationErr != nil {
		fail(w, 400, validationErr.Error())
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	if replace {
		a.cacheMu.Lock()
		clear(a.pve)
		clear(a.fnos)
		a.testedFNOS = nil
		a.cacheMu.Unlock()
		a.linuxMu.Lock()
		clear(a.linuxSamples)
		a.linuxMu.Unlock()
		a.rosMu.Lock()
		clear(a.rosCounters)
		a.rosMu.Unlock()
		a.store.probeMu.Lock()
		clear(a.store.probes)
		clear(a.store.probeHistory)
		a.store.probeMu.Unlock()
	}
	if replace || reload {
		a.notifyMu.Lock()
		clear(a.notifyStates)
		clear(a.resourceAlertStates)
		a.notifyMu.Unlock()
	}
	if reload {
		close(a.botReload)
		a.botReload = make(chan struct{})
	}
	send(w, 200, result)
}
