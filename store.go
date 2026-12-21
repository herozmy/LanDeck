package main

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
	ID            string       `json:"id"`
	Name          string       `json:"name"`
	Group         string       `json:"group"`
	URL           string       `json:"url"`
	ExternalURL   string       `json:"external_url"`
	ProbeType     string       `json:"probe_type"`
	Insecure      bool         `json:"insecure_skip_verify"`
	Adapter       string       `json:"adapter_type"`
	Description   string       `json:"description"`
	SortOrder     int          `json:"sort_order"`
	AuthMode      string       `json:"auth_mode,omitempty"`
	HasCredential bool         `json:"has_credential"`
	Probe         *ProbeResult `json:"probe,omitempty"`
	// Optional SSH access for fnOS Compose management. The password itself
	// is never exposed; only whether one is saved.
	SSHHost          string `json:"ssh_host,omitempty"`
	SSHPort          int    `json:"ssh_port,omitempty"`
	SSHUser          string `json:"ssh_user,omitempty"`
	SSHComposeRoot   string `json:"ssh_compose_root,omitempty"`
	HasSSHPassword   bool   `json:"has_ssh_password,omitempty"`
	SSHHostKeySHA256 string `json:"ssh_host_key_sha256,omitempty"`
}

type serviceInput struct {
	Service
	TokenID         string `json:"token_id"`
	TokenSecret     string `json:"token_secret"`
	Username        string `json:"username"`
	Password        string `json:"password"`
	OTP             string `json:"otp"`
	SSHPassword     string `json:"ssh_password"`
	SSHClear        bool   `json:"ssh_clear_password"`
	SSHClearHostKey bool   `json:"ssh_clear_host_key"`
}

type record struct {
	Service
	Credential  []byte `json:"credential,omitempty"`
	SSHPassword []byte `json:"ssh_password_ciphertext,omitempty"`
	Revision    string `json:"revision"`
}

type credential struct {
	Identity string `json:"identity"`
	Secret   string `json:"secret"`
	OTP      string `json:"otp,omitempty"`
}

type Audit struct {
	ID          string    `json:"id"`
	Time        time.Time `json:"time"`
	ServiceID   string    `json:"service_id,omitempty"`
	ServiceName string    `json:"service_name"`
	Action      string    `json:"action"`
	Target      string    `json:"target,omitempty"`
	Result      string    `json:"result"`
}

type state struct {
	Services        map[string]record `json:"services"`
	Groups          []string          `json:"groups"`
	Locks           map[string]bool   `json:"locks"`
	Audit           []Audit           `json:"audit"`
	PinnedIDs       []string          `json:"pinned_ids,omitempty"`
	OverviewWidgets overviewWidgets   `json:"overview_widgets,omitzero"`
}

type store struct {
	mu       sync.RWMutex
	path     string
	state    state
	aead     cipher.AEAD
	lockFile *os.File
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
	s := &store{path: filepath.Join(dir, "state.json"), lockFile: lock}
	if err := s.load(dir); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

func (s *store) close() { _ = s.lockFile.Close() }

func (s *store) load(dir string) error {
	s.state = state{Services: map[string]record{}, Groups: []string{}, Locks: map[string]bool{}}
	data, err := os.ReadFile(s.path)
	if err == nil {
		if err := json.Unmarshal(data, &s.state); err != nil {
			return err
		}
		if s.state.Services == nil || s.state.Locks == nil {
			return errors.New("数据文件结构无效")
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
	locksMigrated := s.state.migrateLocks()
	pins := len(s.state.PinnedIDs) > 0 && !slices.ContainsFunc(s.state.OverviewWidgets.Widgets, func(widget OverviewWidget) bool {
		return widget.Kind == "service_card"
	})
	if len(migrated) > 0 || pins || locksMigrated {
		return s.update(func(st *state) error {
			for id, sealed := range migrated {
				rec := st.Services[id]
				rec.Credential = sealed
				st.Services[id] = rec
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
	}
	if err := change(&next); err != nil {
		return err
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err := writeAtomic(s.path, data); err != nil {
		return err
	}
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
	return r, ok
}

func (s *store) list() []record {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return sortedRecords(s.state.Services)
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
	return []byte("v2\x00" + r.ID + "\x00" + r.Adapter + "\x00" + r.AuthMode + "\x00" + r.URL + "\x00" + insecure)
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

func (s *store) locked(key string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state.Locks[key]
}

func (s *store) addAudit(a Audit) error {
	return s.update(func(st *state) error {
		st.Audit = append(st.Audit, a)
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

// SSH password ciphertext is bound to the service and its SSH target, so
// editing state.json to point at another host/user makes it undecryptable
// instead of silently sending the saved root password elsewhere.
func sshCredentialContext(r record) []byte {
	return []byte("v1-ssh\x00" + r.ID + "\x00" + r.SSHHost + "\x00" +
		fmt.Sprint(r.SSHPort) + "\x00" + r.SSHUser)
}

func (s *store) encryptSSHPassword(r record, password string) ([]byte, error) {
	return s.aead.Seal(nil, nil, []byte(password), sshCredentialContext(r)), nil
}

func (s *store) decryptSSHPassword(r record) (string, error) {
	plain, err := s.aead.Open(nil, nil, r.SSHPassword, sshCredentialContext(r))
	return string(plain), err
}
