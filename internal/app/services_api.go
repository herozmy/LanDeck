package app

import (
	"errors"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Backups contain connection settings, never the credentials required by prepare.
func prepareServiceConfig(s Service, id string, old record) (record, error) {
	s.ID, s.HasCredential = id, false
	s.Probe, s.ProbeHistory = nil, nil
	s.Name = strings.TrimSpace(s.Name)
	s.Group = strings.TrimSpace(s.Group)
	s.URL, s.ExternalURL = strings.TrimSpace(s.URL), strings.TrimSpace(s.ExternalURL)
	if s.Name == "" || len(s.Name) > 240 || len(s.Description) > 4000 || (s.Group != old.Group && !validGroup(s.Group)) {
		return record{}, errors.New("请检查服务名称、分组和描述")
	}
	if s.Adapter == "linux" {
		if err := prepareLinuxConfig(&s); err != nil {
			return record{}, err
		}
	} else if s.HostFingerprint != "" {
		return record{}, errors.New("仅 Linux 服务可配置 SSH 主机公钥指纹")
	}
	if s.Adapter == "localdns" && s.ProbeType == "" {
		s.ProbeType = "http"
	}
	if !slices.Contains([]string{"http", "tcp", "none"}, s.ProbeType) || !slices.Contains([]string{"none", "pve", "fnos", "ros", "linux", "localdns"}, s.Adapter) {
		return record{}, errors.New("请选择有效的探活方式和适配器")
	}
	if s.Adapter != "linux" && !validURL(s.URL, s.ProbeType == "tcp" && s.Adapter == "none") ||
		(s.ExternalURL != "" && !validURL(s.ExternalURL, false)) {
		return record{}, errors.New("请输入有效地址，TCP 探活也可使用 tcp://主机:端口")
	}
	switch s.Adapter {
	case "none":
		s.AuthMode = ""
	case "localdns":
		if s.ProbeType == "tcp" {
			return record{}, errors.New("LocalDNS 请使用 HTTP 探活或关闭探活")
		}
		if strings.ContainsAny(s.URL, "?#") {
			return record{}, errors.New("LocalDNS 基础地址不可包含查询参数或片段")
		}
		s.URL, s.AuthMode = strings.TrimRight(s.URL, "/"), ""
	case "pve":
		s.URL = normalizePVEURL(s.URL)
		if s.AuthMode != "token" && s.AuthMode != "ticket" {
			return record{}, errors.New("请选择 PVE 认证方式")
		}
	case "fnos":
		s.AuthMode = "password"
	case "ros":
		if s.AuthMode != "password" {
			return record{}, errors.New("RouterOS 需要账号密码认证")
		}
		u, _ := url.Parse(s.URL)
		if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return record{}, errors.New("RouterOS 地址不可包含查询参数或片段")
		}
	}
	return record{Service: s, Revision: randomID()}, nil
}

func (a *app) prepare(in serviceInput, id string, old record) (record, error) {
	out, err := prepareServiceConfig(in.Service, id, old)
	if err != nil {
		return record{}, err
	}
	s := out.Service
	if !s.needsCredential() {
		return out, nil
	}
	if s.Adapter == "linux" {
		return a.prepareLinux(in, out, old)
	}
	if s.Adapter == "fnos" {
		return a.prepareFNOS(in, out, old)
	}
	if s.Adapter == "ros" {
		return a.prepareROS(in, out, old)
	}
	var c credential
	switch s.AuthMode {
	case "token":
		c = credential{Identity: strings.TrimSpace(in.TokenID), Secret: in.TokenSecret}
	case "ticket":
		c = credential{Identity: in.Username, Secret: in.Password}
	}
	if c.Identity == "" && c.Secret == "" && old.Adapter == "pve" &&
		old.AuthMode == s.AuthMode && old.HasCredential && credentialSecurityChanged(old, out) {
		return record{}, credentialReentryError("PVE ")
	}
	if c.Identity == "" && c.Secret == "" && old.Adapter == "pve" &&
		old.AuthMode == s.AuthMode && normalizePVEURL(old.URL) == s.URL && old.HasCredential {
		if old.URL == s.URL {
			out.Credential, out.HasCredential = old.Credential, true
			return out, nil
		}
		// The stored ciphertext is bound to the original URL.
		var err error
		c, err = a.store.decrypt(old)
		if err != nil {
			return record{}, errors.New("无法读取已保存的 PVE 凭证，请重新填写")
		}
	}
	switch s.AuthMode {
	case "token":
		account, token, hasToken := strings.Cut(c.Identity, "!")
		if c.Identity == "" {
			return record{}, errors.New("请填写 Token ID")
		}
		if !identity.MatchString(account) || !hasToken || token == "" || strings.ContainsAny(token, "!@=") ||
			strings.ContainsFunc(c.Identity, unicode.IsSpace) || len(c.Identity) > 256 {
			return record{}, errors.New("Token ID 需为 user@realm!tokenname 格式，最多 256 字节")
		}
		if c.Secret == "" {
			return record{}, errors.New("请填写 Token Secret")
		}
		if len(c.Secret) > 4096 || strings.ContainsFunc(c.Secret, unicode.IsSpace) {
			return record{}, errors.New("Token Secret 不能包含空白字符，最多 4096 字节")
		}
	case "ticket":
		if c.Identity == "" {
			return record{}, errors.New("请填写 PVE 用户名")
		}
		if strings.ContainsRune(c.Identity, '!') || strings.ContainsFunc(c.Identity, unicode.IsSpace) {
			return record{}, errors.New("用户名不能包含 ! 或空白字符")
		}
		if !strings.ContainsRune(c.Identity, '@') {
			c.Identity += "@pam"
		}
		if !identity.MatchString(c.Identity) || len(c.Identity) > 256 {
			return record{}, errors.New("请填写有效的 PVE 用户名，例如 root 或 user@pve，最多 256 字节")
		}
		if c.Secret == "" {
			return record{}, errors.New("请填写 PVE 登录密码")
		}
		if len(c.Secret) > 4096 {
			return record{}, errors.New("PVE 登录密码不能超过 4096 字节")
		}
	}
	out.Credential, err = a.store.encrypt(out, c)
	out.HasCredential = err == nil
	return out, err
}

func (a *app) listServices(w http.ResponseWriter, r *http.Request) {
	out := []Service{}
	for _, record := range a.store.list() {
		out = append(out, record.Service)
	}
	send(w, 200, out)
}

func (a *app) getService(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok {
		fail(w, 404, "服务不存在")
		return
	}
	send(w, 200, rec.Service)
}

func validGroup(name string) bool {
	return utf8.RuneCountInString(name) <= 80 && !strings.ContainsFunc(name, unicode.IsControl)
}

func (a *app) listGroups(w http.ResponseWriter, _ *http.Request) {
	send(w, 200, a.store.groups())
}

func (a *app) saveGroup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || !validGroup(name) {
		fail(w, 400, "请输入有效的分组名称（最多 80 字）")
		return
	}
	if err := a.store.update(func(st *state) error {
		st.rememberGroup(name)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.listGroups(w, r)
}

func (a *app) deleteGroup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Name == "" {
		fail(w, 400, "请指定分组名称")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if err := a.store.update(func(st *state) error {
		st.Groups = slices.DeleteFunc(st.Groups, func(name string) bool { return name == in.Name })
		for id, rec := range st.Services {
			if rec.Group == in.Name {
				rec.Group = ""
				st.Services[id] = rec
			}
		}
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.listGroups(w, r)
}

type overviewPins struct {
	PinnedIDs []string `json:"pinned_ids"`
}

func (a *app) listPins(w http.ResponseWriter, _ *http.Request) {
	send(w, 200, overviewPins{PinnedIDs: a.store.pins()})
}

func (a *app) savePins(w http.ResponseWriter, r *http.Request) {
	var in overviewPins
	if !decode(w, r, &in) {
		return
	}
	if in.PinnedIDs == nil {
		fail(w, 400, "请提交首页服务 ID 列表")
		return
	}
	ids := make([]string, 0, len(in.PinnedIDs))
	seen := make(map[string]bool, len(in.PinnedIDs))
	unknown := errors.New("首页服务列表包含未知服务 ID")
	if err := a.store.update(func(st *state) error {
		for _, id := range in.PinnedIDs {
			if id == "" {
				return unknown
			}
			if _, ok := st.Services[id]; !ok {
				return unknown
			}
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
		st.setOverviewPins(ids)
		return nil
	}); errors.Is(err, unknown) {
		fail(w, 400, err.Error())
		return
	} else if err != nil {
		internal(w, err)
		return
	}
	send(w, 200, overviewPins{PinnedIDs: ids})
}

func (a *app) orderServices(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []string `json:"ids"`
	}
	if !decode(w, r, &in) {
		return
	}
	seen := make(map[string]bool, len(in.IDs))
	for _, id := range in.IDs {
		if id == "" || seen[id] {
			fail(w, 400, "服务排序包含空白或重复 ID")
			return
		}
		seen[id] = true
	}
	if in.IDs == nil {
		fail(w, 400, "请提交服务 ID 列表")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	outdated := errors.New("服务列表已变化，请刷新后重试")
	if err := a.store.update(func(st *state) error {
		if len(in.IDs) != len(st.Services) {
			return outdated
		}
		for i, id := range in.IDs {
			rec, ok := st.Services[id]
			if !ok {
				return outdated
			}
			rec.SortOrder = i
			st.Services[id] = rec
		}
		return nil
	}); errors.Is(err, outdated) {
		fail(w, 409, err.Error())
		return
	} else if err != nil {
		internal(w, err)
		return
	}
	a.listServices(w, r)
}

func (a *app) saveService(w http.ResponseWriter, r *http.Request) {
	var in struct {
		serviceInput
		SortOrder *int `json:"sort_order"`
	}
	if !decode(w, r, &in) {
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	id := r.PathValue("id")
	var old record
	status := 200
	if id == "" {
		id, status = randomID(), 201
	} else {
		var ok bool
		old, ok = a.store.get(id)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	}
	in.serviceInput.SortOrder = old.SortOrder
	if in.SortOrder != nil {
		in.serviceInput.SortOrder = *in.SortOrder
	}
	next, err := a.prepare(in.serviceInput, id, old)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if err := a.store.update(func(st *state) error {
		if status == 201 && in.SortOrder == nil {
			for _, rec := range st.Services {
				next.SortOrder = max(rec.SortOrder, next.SortOrder)
			}
			if next.SortOrder == math.MaxInt {
				for i, rec := range sortedRecords(st.Services) {
					rec.SortOrder = i
					st.Services[rec.ID] = rec
				}
				next.SortOrder = len(st.Services)
			} else if len(st.Services) > 0 {
				next.SortOrder++
			}
		}
		if old.ID != "" {
			// Locks follow the physical target across address edits and
			// are only dropped when the adapter itself changes and no
			// peer record still points at the old target.
			st.retargetLocks(old, next)
		}
		st.Services[id] = next
		st.rememberGroup(next.Group)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	if saved, ok := a.store.get(id); ok {
		next = saved
	}
	if old.Adapter != next.Adapter || !sameCredential(old, next) {
		a.forgetPVE(id)
		a.forgetFNOS(id)
		a.forgetROSCounters(id)
	}
	probeChanged := old.ID == "" || !old.sameProbeTarget(next.Service)
	if old.ID != "" && (probeChanged || next.ProbeType == "none") {
		a.resetNotifyState(id)
	}
	if old.ID != "" {
		a.forgetLinux(id)
		a.resetResourceState(id)
	}
	if probeChanged && next.ProbeType != "none" {
		a.probeAfterSave(next)
	}
	send(w, status, next.Service)
}

func (a *app) deleteService(w http.ResponseWriter, r *http.Request) {
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	id := r.PathValue("id")
	rec, ok := a.store.get(id)
	if !ok {
		fail(w, 404, "服务不存在")
		return
	}
	if err := a.store.update(func(st *state) error {
		delete(st.Services, id)
		st.PinnedIDs = slices.DeleteFunc(st.PinnedIDs, func(pinned string) bool { return pinned == id })
		deleted := func(serviceID string) bool { return serviceID == id }
		st.OverviewWidgets.Widgets = removeServiceCards(st.OverviewWidgets.Widgets, deleted)
		st.OverviewWidgets.MobileWidgets = removeServiceCards(st.OverviewWidgets.MobileWidgets, deleted)
		for key := range st.Locks {
			if strings.HasPrefix(key, id+"/") {
				delete(st.Locks, key)
			}
		}
		// Physical locks survive while a peer record still points at the
		// same device; deleting the last record clears them.
		if !st.hasAdapterPeer(rec) {
			st.clearPhysicalLocks(rec)
		}
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	a.forgetPVE(id)
	a.forgetFNOS(id)
	a.forgetROSCounters(id)
	a.resetNotifyState(id)
	a.forgetLinux(id)
	a.resetResourceState(id)
	w.WriteHeader(http.StatusNoContent)
}

func (a *app) runProbe(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IfPending bool `json:"if_pending"`
	}
	if r.ContentLength != 0 && !decode(w, r, &in) {
		return
	}
	id := r.PathValue("id")
	a.cacheMu.Lock()
	rec, ok := a.store.get(id)
	done := a.probing[rec.Revision]
	a.cacheMu.Unlock()
	if done != nil {
		select {
		case <-done:
			a.getService(w, r)
		case <-r.Context().Done():
		}
		return
	}
	if ok && in.IfPending && rec.Probe != nil {
		send(w, 200, rec.Service)
		return
	}
	service, ok := a.probeOne(r.Context(), id)
	if !ok {
		fail(w, 404, "服务不存在")
		return
	}
	send(w, 200, service)
}

func (a *app) runProbes(w http.ResponseWriter, r *http.Request) {
	if err := a.probeAll(r.Context()); err != nil {
		internal(w, err)
		return
	}
	a.listServices(w, r)
}
