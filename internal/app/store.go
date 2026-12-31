package app

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Service struct {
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
	AuthMode        string `json:"auth_mode,omitempty"`
	HostFingerprint string `json:"ssh_host_fingerprint,omitempty"`
	HasCredential   bool   `json:"has_credential"`

	Probe        *ProbeResult  `json:"probe,omitempty"`
	ProbeHistory []ProbeResult `json:"probe_history,omitempty"`
}

func (s Service) needsCredential() bool {
	return s.Adapter != "none" && s.Adapter != "localdns"
}

func (s Service) sameProbeTarget(other Service) bool {
	return s.URL == other.URL && s.ProbeType == other.ProbeType && s.Insecure == other.Insecure &&
		(s.Adapter == "localdns") == (other.Adapter == "localdns")
}

type serviceInput struct {
	Service
	TokenID     string `json:"token_id"`
	TokenSecret string `json:"token_secret"`
	Username    string `json:"username"`
	Password    string `json:"password"`
	OTP         string `json:"otp"`
	Passphrase  string `json:"passphrase,omitempty"`
}

type record struct {
	Service
	Credential []byte `json:"credential,omitempty"`
	Revision   string `json:"revision"`
}

type credential struct {
	Identity   string `json:"identity"`
	Secret     string `json:"secret"`
	OTP        string `json:"otp,omitempty"`
	Passphrase string `json:"passphrase,omitempty"`
}

type Audit struct {
	ID          string    `json:"id"`
	Time        time.Time `json:"time"`
	ServiceID   string    `json:"service_id,omitempty"`
	ServiceName string    `json:"service_name"`
	Action      string    `json:"action"`
	Source      string    `json:"source,omitempty"`
	Target      string    `json:"target,omitempty"`
	Result      string    `json:"result"`
}

type telegramConfig struct {
	Enabled              bool   `json:"enabled"`
	CommandsEnabled      bool   `json:"commands_enabled,omitempty"`
	AllowControl         bool   `json:"allow_control,omitempty"`
	ChatID               string `json:"chat_id"`
	APIBase              string `json:"api_base,omitempty"`
	FailureThreshold     int    `json:"failure_threshold"`
	NotifyRecovery       bool   `json:"notify_recovery"`
	ResourceAlertEnabled bool   `json:"resource_alert_enabled"`
	CPUThreshold         int    `json:"cpu_threshold"`
	MemoryThreshold      int    `json:"memory_threshold"`
	StorageThreshold     int    `json:"storage_threshold"`
	ResourceConsecutive  int    `json:"resource_consecutive"`
	ResourceCooldownMin  int    `json:"resource_cooldown_minutes"`
	BotToken             []byte `json:"bot_token,omitempty"`
}

type state struct {
	Services        map[string]record `json:"services"`
	Groups          []string          `json:"groups"`
	Locks           map[string]bool   `json:"locks"`
	Audit           []Audit           `json:"audit"`
	PinnedIDs       []string          `json:"pinned_ids,omitempty"`
	OverviewWidgets overviewWidgets   `json:"overview_widgets,omitzero"`
	Telegram        telegramConfig    `json:"telegram"`
}

const (
	maxAuditEntries = 500
	maxProbeHistory = 60
)

type store struct {
	mu       sync.RWMutex
	path     string
	state    state
	aead     cipher.AEAD
	lockFile *os.File

	// Transient probe data. Always acquire mu before probeMu.
	probeMu      sync.RWMutex
	probes       map[string]*ProbeResult
	probeHistory map[string][]ProbeResult
}

func openStore(dir string) (*store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("数据目录已在使用: %w", err)
	}
	s := &store{
		path: filepath.Join(dir, "state.json"), lockFile: lock,
		probes: map[string]*ProbeResult{}, probeHistory: map[string][]ProbeResult{},
	}
	if err := s.load(dir); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

func (s *store) close() { _ = s.lockFile.Close() }

func (s *store) load(dir string) error {
	s.state = state{Services: map[string]record{}, Groups: []string{}, Locks: map[string]bool{}, Telegram: defaultTelegramConfig()}
	data, err := os.ReadFile(s.path)
	if err == nil {
		var disk struct {
			Telegram *struct {
				FailureThreshold *int  `json:"failure_threshold"`
				NotifyRecovery   *bool `json:"notify_recovery"`
			} `json:"telegram"`
		}
		if err := json.Unmarshal(data, &disk); err != nil {
			return err
		}
		if err := json.Unmarshal(data, &s.state); err != nil {
			return err
		}
		if disk.Telegram == nil || disk.Telegram.FailureThreshold == nil || *disk.Telegram.FailureThreshold < 1 || *disk.Telegram.FailureThreshold > 10 {
			s.state.Telegram.FailureThreshold = defaultTelegramConfig().FailureThreshold
		}
		if disk.Telegram == nil || disk.Telegram.NotifyRecovery == nil {
			s.state.Telegram.NotifyRecovery = defaultTelegramConfig().NotifyRecovery
		}
		s.state.Telegram = normalizeTelegramConfig(s.state.Telegram)
		if s.state.Services == nil || s.state.Locks == nil {
			return errors.New("数据文件结构无效")
		}
		for id, rec := range s.state.Services {
			if rec.Probe != nil {
				s.probes[id] = rec.Probe
			}
			rec.Probe, rec.ProbeHistory = nil, nil
			s.state.Services[id] = rec
		}
		if s.state.Groups == nil {
			s.state.Groups = []string{}
		}
		for _, rec := range sortedRecords(s.state.Services) {
			s.state.rememberGroup(rec.Group)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	path := filepath.Join(dir, "master.key")
	key, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) && data == nil {
		key = make([]byte, 32)
		rand.Read(key)
		err = writeAtomic(path, key)
	}
	if err != nil {
		return err
	}
	if len(key) != 32 {
		return errors.New("主密钥必须为 32 字节")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	s.aead, err = cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return err
	}
	migrated := map[string][]byte{}
	for id, rec := range s.state.Services {
		if len(rec.Credential) == 0 {
			continue
		}
		if _, err := s.openCredential(rec, credentialContext(rec)); err == nil {
			continue
		}
		// Ciphertext saved before Adapter/Insecure were bound into the AAD:
		// re-encrypt it under the current context so later edits to
		// state.json (e.g. flipping insecure_skip_verify) fail decryption.
		c, err := s.openCredential(rec, legacyCredentialContext(rec))
		if err != nil {
			continue
		}
		sealed, err := s.encrypt(rec, c)
		if err != nil {
			return err
		}
		migrated[id] = sealed
	}
	var migratedTelegramToken []byte
	if len(s.state.Telegram.BotToken) > 0 {
		if _, err := s.decryptTelegramToken(s.state.Telegram.BotToken, s.state.Telegram.APIBase); err != nil {
			if plaintext, legacyErr := s.aead.Open(nil, nil, s.state.Telegram.BotToken, []byte(legacyTelegramTokenContext)); legacyErr == nil {
				migratedTelegramToken = s.encryptTelegramToken(string(plaintext), s.state.Telegram.APIBase)
			}
		}
	}
	staleAudits := false
	for i := range s.state.Audit {
		switch s.state.Audit[i].Result {
		case "部署中", "操作中", "正在更新镜像":
			s.state.Audit[i].Result = "上次进程异常退出，请刷新飞牛状态确认结果"
			staleAudits = true
		}
	}
	locksMigrated := s.state.migrateLocks()
	pins := len(s.state.PinnedIDs) > 0 && !slices.ContainsFunc(s.state.OverviewWidgets.Widgets, func(widget OverviewWidget) bool {
		return widget.Kind == "service_card"
	})
	if len(migrated) > 0 || len(migratedTelegramToken) > 0 || pins || locksMigrated || staleAudits {
		return s.update(func(st *state) error {
			for id, sealed := range migrated {
				rec := st.Services[id]
				rec.Credential = sealed
				st.Services[id] = rec
			}
			if len(migratedTelegramToken) > 0 {
				st.Telegram.BotToken = migratedTelegramToken
			}
			if pins {
				return st.migrateOverviewPins()
			}
			return nil
		})
	}
	return nil
}

func writeAtomic(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".landeck-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}

func (s *store) update(change func(*state) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := state{
		Services:        maps.Clone(s.state.Services),
		Groups:          slices.Clone(s.state.Groups),
		Locks:           maps.Clone(s.state.Locks),
		Audit:           slices.Clone(s.state.Audit),
		PinnedIDs:       slices.Clone(s.state.PinnedIDs),
		OverviewWidgets: s.state.OverviewWidgets,
		Telegram:        s.state.Telegram,
	}
	next.Telegram.BotToken = slices.Clone(s.state.Telegram.BotToken)
	if err := change(&next); err != nil {
		return err
	}
	for id, rec := range next.Services {
		rec.Probe, rec.ProbeHistory = nil, nil
		next.Services[id] = rec
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err := writeAtomic(s.path, data); err != nil {
		return err
	}
	s.probeMu.Lock()
	for id, previous := range s.state.Services {
		current, ok := next.Services[id]
		if !ok || !previous.sameProbeTarget(current.Service) {
			delete(s.probes, id)
			delete(s.probeHistory, id)
		}
	}
	s.probeMu.Unlock()
	s.state = next
	return nil
}

func removeServiceCards(widgets []OverviewWidget, remove func(string) bool) []OverviewWidget {
	return slices.DeleteFunc(slices.Clone(widgets), func(widget OverviewWidget) bool {
		return widget.Kind == "service_card" && remove(widget.ServiceID)
	})
}

func (s *store) pins() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]string{}, s.state.PinnedIDs...)
}

func (s *store) get(id string) (record, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.state.Services[id]
	if ok {
		s.probeMu.RLock()
		r.Probe = s.probes[id]
		r.ProbeHistory = slices.Clone(s.probeHistory[id])
		s.probeMu.RUnlock()
	}
	return r, ok
}

func (s *store) list() []record {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := sortedRecords(s.state.Services)
	s.probeMu.RLock()
	for i := range out {
		out[i].Probe = s.probes[out[i].ID]
		out[i].ProbeHistory = slices.Clone(s.probeHistory[out[i].ID])
	}
	s.probeMu.RUnlock()
	return out
}

func (s *store) groups() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.Clone(s.state.Groups)
}

func (st *state) rememberGroup(name string) {
	if name != "" && !slices.Contains(st.Groups, name) {
		st.Groups = append(st.Groups, name)
	}
}

func sortedRecords(services map[string]record) []record {
	out := slices.Collect(maps.Values(services))
	slices.SortFunc(out, func(a, b record) int {
		if a.SortOrder < b.SortOrder {
			return -1
		}
		if a.SortOrder > b.SortOrder {
			return 1
		}
		if cmp := strings.Compare(a.Name, b.Name); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out
}

func randomID() string {
	var data [16]byte
	rand.Read(data[:])
	return hex.EncodeToString(data[:])
}

// credentialContext is the AEAD additional data binding a saved credential
// to its service record. Adapter and Insecure are included so editing
// state.json to switch adapter or enable insecure_skip_verify makes the
// ciphertext undecryptable instead of silently downgrading its transport.
func credentialContext(r record) []byte {
	insecure := "0"
	if r.Insecure {
		insecure = "1"
	}
	if r.Adapter == "linux" {
		insecure += "\x00" + r.HostFingerprint
	}
	return []byte("v2\x00" + r.ID + "\x00" + r.Adapter + "\x00" + r.AuthMode + "\x00" + r.URL + "\x00" + insecure)
}

// Imports must match the entire current AAD; never fall back to legacy AAD
// or re-encrypt a credential to make it usable at a different target.
func (s *store) retainCredential(old record, next *record) {
	if !old.HasCredential || len(old.Credential) == 0 || !bytes.Equal(credentialContext(old), credentialContext(*next)) {
		return
	}
	if _, err := s.openCredential(old, credentialContext(old)); err == nil {
		next.Credential, next.HasCredential = old.Credential, true
	}
}

// legacyCredentialContext is the pre-v2 AAD, kept only so credentials saved
// by older versions still decrypt; load() re-encrypts them under
// credentialContext.
func legacyCredentialContext(r record) []byte {
	return []byte(r.ID + "\x00" + r.AuthMode + "\x00" + r.URL)
}

func (s *store) encrypt(r record, c credential) ([]byte, error) {
	data, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	return s.aead.Seal(nil, nil, data, credentialContext(r)), nil
}

func (s *store) openCredential(r record, context []byte) (credential, error) {
	var c credential
	data, err := s.aead.Open(nil, nil, r.Credential, context)
	if err == nil {
		err = json.Unmarshal(data, &c)
	}
	return c, err
}

func (s *store) decrypt(r record) (credential, error) {
	c, err := s.openCredential(r, credentialContext(r))
	if err != nil {
		// Fall back to the legacy AAD for ciphertext that has not been
		// migrated yet (load normally migrates it at startup).
		if legacy, legacyErr := s.openCredential(r, legacyCredentialContext(r)); legacyErr == nil {
			return legacy, nil
		}
	}
	return c, err
}

const legacyTelegramTokenContext = "v1\x00telegram\x00bot_token"

func normalizedTelegramAPIBase(raw string) string {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	if base == "" {
		return defaultTelegramAPIBase
	}
	return base
}

func telegramTokenContext(apiBase string) []byte {
	return []byte("v2\x00telegram\x00bot_token\x00" + normalizedTelegramAPIBase(apiBase))
}

func defaultTelegramConfig() telegramConfig {
	return telegramConfig{
		FailureThreshold: 2, NotifyRecovery: true,
		CPUThreshold: 90, MemoryThreshold: 90, StorageThreshold: 85,
		ResourceConsecutive: 2, ResourceCooldownMin: 60,
	}
}

func (s *store) encryptTelegramToken(token, apiBase string) []byte {
	if token == "" {
		return nil
	}
	return s.aead.Seal(nil, nil, []byte(token), telegramTokenContext(apiBase))
}

func (s *store) decryptTelegramToken(ciphertext []byte, apiBase string) (string, error) {
	if len(ciphertext) == 0 {
		return "", nil
	}
	data, err := s.aead.Open(nil, nil, ciphertext, telegramTokenContext(apiBase))
	if err != nil {
		return "", errors.New("Telegram Bot Token 解密失败")
	}
	return string(data), nil
}

func normalizeTelegramConfig(config telegramConfig) telegramConfig {
	defaults := defaultTelegramConfig()
	if !config.CommandsEnabled {
		config.AllowControl = false
	}
	if config.FailureThreshold < 1 || config.FailureThreshold > 10 {
		config.FailureThreshold = defaults.FailureThreshold
	}
	// load decodes over defaults, so a persisted zero explicitly disables a metric.
	legacy := config.ResourceConsecutive == 0 && config.ResourceCooldownMin == 0 &&
		config.CPUThreshold == 0 && config.MemoryThreshold == 0 && config.StorageThreshold == 0
	if legacy || !validResourceThreshold(config.CPUThreshold) {
		config.CPUThreshold = defaults.CPUThreshold
	}
	if legacy || !validResourceThreshold(config.MemoryThreshold) {
		config.MemoryThreshold = defaults.MemoryThreshold
	}
	if legacy || !validResourceThreshold(config.StorageThreshold) {
		config.StorageThreshold = defaults.StorageThreshold
	}
	if config.ResourceConsecutive < 1 || config.ResourceConsecutive > 10 {
		config.ResourceConsecutive = defaults.ResourceConsecutive
	}
	if config.ResourceCooldownMin < 5 || config.ResourceCooldownMin > 1440 {
		config.ResourceCooldownMin = defaults.ResourceCooldownMin
	}
	return config
}

func (s *store) locked(key string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state.Locks[key]
}

func (st *state) appendAudit(a Audit) {
	st.Audit = append(st.Audit, a)
	if len(st.Audit) > maxAuditEntries {
		st.Audit = slices.Clone(st.Audit[len(st.Audit)-maxAuditEntries:])
	}
}

func (s *store) saveProbeResults(previous []record, results []*ProbeResult) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	s.probeMu.Lock()
	defer s.probeMu.Unlock()
	for i, rec := range previous {
		current, ok := s.state.Services[rec.ID]
		if !ok || current.Revision != rec.Revision || results[i] == nil {
			continue
		}
		// A batch can finish after a newer single-service check.
		if latest := s.probes[rec.ID]; latest != nil && latest.CheckedAt.After(results[i].CheckedAt) {
			continue
		}
		s.probes[rec.ID] = results[i]
		history := append(s.probeHistory[rec.ID], *results[i])
		if len(history) > maxProbeHistory {
			history = slices.Clone(history[len(history)-maxProbeHistory:])
		}
		s.probeHistory[rec.ID] = history
	}
}

func (s *store) addAudit(a Audit) error {
	return s.update(func(st *state) error {
		st.appendAudit(a)
		return nil
	})
}

func (s *store) completeAudit(id, result string) error {
	return s.update(func(st *state) error {
		for i := len(st.Audit) - 1; i >= 0; i-- {
			if st.Audit[i].ID == id {
				st.Audit[i].Result = result
				return nil
			}
		}
		return errors.New("审计记录不存在")
	})
}

func sameCredential(a, b record) bool {
	return a.URL == b.URL && a.Insecure == b.Insecure &&
		a.AuthMode == b.AuthMode && bytes.Equal(a.Credential, b.Credential)
}
