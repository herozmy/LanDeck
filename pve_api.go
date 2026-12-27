package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

var nodeName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
var identity = regexp.MustCompile(`^[^\s@!=]+@[^\s@!=]+$`)

type cachedPVE struct {
	record record
	client *pveClient
}

func normalizePVEURL(raw string) string {
	u, err := url.Parse(raw)
	if err == nil && u.Scheme == "http" && u.Port() == "8006" {
		return "https" + raw[strings.IndexByte(raw, ':'):]
	}
	return raw
}

func (a *app) client(rec record) (*pveClient, error) {
	c, err := a.store.decrypt(rec)
	if err != nil {
		return nil, errors.New("无法读取 PVE 凭证")
	}
	u, err := url.Parse(rec.URL)
	if err != nil {
		return nil, errors.New("PVE 地址无效")
	}
	return &pveClient{base: u.Scheme + "://" + u.Host, mode: rec.AuthMode, auth: c, http: a.upstream(rec.Insecure), now: time.Now}, nil
}

func (a *app) forgetPVE(id string) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	delete(a.pve, id)
}

func (a *app) savedPVE(w http.ResponseWriter, r *http.Request) (*pveClient, record) {
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	id := r.PathValue("id")
	rec, ok := a.store.get(id)
	if !ok || rec.Adapter != "pve" {
		fail(w, 404, "PVE 服务不存在")
		return nil, rec
	}
	if cached, ok := a.pve[id]; ok && sameCredential(rec, cached.record) {
		return cached.client, rec
	}
	client, err := a.client(rec)
	if err != nil {
		internal(w, err)
		return nil, rec
	}
	a.pve[id] = cachedPVE{rec, client}
	return client, rec
}

func (a *app) testPVE(w http.ResponseWriter, r *http.Request) {
	var in serviceInput
	if !decode(w, r, &in) {
		return
	}
	id := in.ID
	var old record
	if id == "" {
		id = randomID()
	} else {
		var ok bool
		old, ok = a.store.get(id)
		if !ok {
			fail(w, 404, "服务不存在")
			return
		}
	}
	rec, err := a.prepare(in, id, old)
	if err != nil || rec.Adapter != "pve" {
		if err != nil {
			fail(w, 400, err.Error())
		} else {
			fail(w, 400, "请选择 PVE 适配器")
		}
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: old.ID, ServiceName: rec.Name, Action: "test", Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	client, err := a.client(rec)
	nodes := []pveNode{}
	count, skipped := 0, 0
	if err == nil {
		nodes, err = client.nodes(r.Context())
	}
	if err == nil {
		for _, n := range nodes {
			if n.Status == "offline" {
				skipped++
				continue
			}
			var guests []guest
			guests, err = client.guests(r.Context(), n.Name)
			if err != nil {
				break
			}
			count += len(guests)
		}
	}
	if !a.finishAudit(w, entry.ID, "连接成功", err) {
		return
	}
	send(w, 200, map[string]any{"nodes": nodes, "instance_count": count, "offline_nodes": skipped})
}

func (a *app) listNodes(w http.ResponseWriter, r *http.Request) {
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	nodes, err := client.nodes(r.Context())
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, nodes)
}

func (a *app) dashboard(w http.ResponseWriter, r *http.Request) {
	node := r.PathValue("node")
	if !nodeName.MatchString(node) {
		fail(w, 400, "节点名无效")
		return
	}
	client, rec := a.savedPVE(w, r)
	if client == nil {
		return
	}
	var host hostStatus
	if err := client.call(r.Context(), http.MethodGet, "/nodes/"+node+"/status", &host); err != nil {
		fail(w, 502, err.Error())
		return
	}
	guests, err := client.guests(r.Context(), node)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	for i := range guests {
		guests[i].Locked = a.store.locked(pveLockKey(rec, guests[i].Kind, strconv.Itoa(guests[i].ID)))
	}
	send(w, 200, map[string]any{"host": host, "guests": guests})
}

func guestPath(w http.ResponseWriter, r *http.Request) (node, kind, vmid string, ok bool) {
	node, kind, vmid = r.PathValue("node"), r.PathValue("kind"), r.PathValue("vmid")
	id, err := strconv.Atoi(vmid)
	if err != nil || id < 100 || id > 999999999 || !nodeName.MatchString(node) || (kind != "qemu" && kind != "lxc") {
		fail(w, 400, "实例参数无效")
		return "", "", "", false
	}
	return node, kind, strconv.Itoa(id), true
}

func (a *app) lockGuest(w http.ResponseWriter, r *http.Request) {
	_, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Locked    *bool `json:"locked"`
		Confirmed bool  `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Locked == nil {
		fail(w, 400, "请指定锁定状态")
		return
	}
	if !*in.Locked && !in.Confirmed {
		fail(w, 400, "解除核心锁定需要二次确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, exists := a.store.get(r.PathValue("id"))
	if !exists || rec.Adapter != "pve" {
		fail(w, 404, "PVE 服务不存在")
		return
	}
	key := pveLockKey(rec, kind, vmid)
	entry := Audit{
		ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Target: kind + "/" + vmid, Action: "unlock", Result: "已解除核心锁定",
	}
	if err := a.store.update(func(st *state) error {
		if *in.Locked {
			st.Locks[key] = true
			entry.Action, entry.Result = "lock", "已开启核心锁定"
		} else {
			delete(st.Locks, key)
		}
		st.appendAudit(entry)
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	send(w, 200, map[string]bool{"locked": *in.Locked})
}

func (a *app) power(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Action    string `json:"action"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !slices.Contains([]string{"start", "shutdown", "reboot", "stop"}, in.Action) {
		fail(w, 400, "电源操作无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	client, rec := a.savedPVE(w, r)
	if client == nil {
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: in.Action, Target: node + "/" + kind + "/" + vmid, Result: "发起"}
	status := 0
	if a.store.locked(pveLockKey(rec, kind, vmid)) {
		status, entry.Result = 409, "核心锁定已拦截"
	} else if in.Action != "start" && !in.Confirmed {
		status, entry.Result = 400, "需要二次确认"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if status != 0 {
		fail(w, status, entry.Result)
		return
	}
	err := client.call(r.Context(), http.MethodPost, "/nodes/"+entry.Target+"/status/"+in.Action, nil)
	if !a.finishAudit(w, entry.ID, "PVE 已受理", err) {
		return
	}
	send(w, 202, map[string]string{"status": "accepted"})
}

var snapshotName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,39}$`)
var storageName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func validSnapshot(name string) bool {
	return snapshotName.MatchString(name) && !strings.EqualFold(name, "current")
}

func validUPID(upid string) bool {
	return strings.HasPrefix(upid, "UPID:") && len(upid) > len("UPID:") &&
		!strings.ContainsAny(upid, "/?") && strings.IndexFunc(upid, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}) == -1
}

func validBackupVolume(storage, volume string) bool {
	prefix := storage + ":backup/"
	return storageName.MatchString(storage) && strings.HasPrefix(volume, prefix) && len(volume) > len(prefix) &&
		!strings.Contains(volume, "..") && strings.IndexFunc(volume, unicode.IsControl) == -1
}

func pveNodePath(node string) string {
	return "/nodes/" + url.PathEscape(node)
}

func pveGuestTarget(node, kind, vmid string) string {
	return url.PathEscape(node) + "/" + url.PathEscape(kind) + "/" + url.PathEscape(vmid)
}

func pveNodeRequest(w http.ResponseWriter, r *http.Request) string {
	node := r.PathValue("node")
	if !nodeName.MatchString(node) {
		fail(w, 400, "节点名无效")
		return ""
	}
	return pveNodePath(node)
}

func boolParam(value bool) string {
	if value {
		return "1"
	}
	return "0"
}

func (a *app) pveMutation(w http.ResponseWriter, r *http.Request, client *pveClient, rec record, action, target, path string, form url.Values, blocked bool) {
	entry := Audit{
		ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Action: action, Target: target, Result: "发起",
	}
	if blocked {
		entry.Result = "核心锁定已拦截"
	}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	if blocked {
		fail(w, 409, entry.Result)
		return
	}
	var upid *string
	err := client.callForm(r.Context(), r.Method, path, form, &upid)
	if upid != nil && *upid == "" {
		upid = nil
	}
	if err == nil && upid != nil && !validUPID(*upid) {
		err = errors.New("PVE 返回了无效的任务 ID")
	}
	result, status := "操作完成", http.StatusOK
	if upid != nil {
		result, status = "PVE 已受理", http.StatusAccepted
	}
	if a.finishAudit(w, entry.ID, result, err) {
		send(w, status, struct {
			UPID *string `json:"upid"`
		}{upid})
	}
}

func (a *app) listSnapshots(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	var items []json.RawMessage
	path := "/nodes/" + pveGuestTarget(node, kind, vmid) + "/snapshot"
	if err := client.call(r.Context(), http.MethodGet, path, &items); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if items == nil {
		items = []json.RawMessage{}
	}
	send(w, 200, items)
}

func (a *app) createSnapshot(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Name        string `json:"snapname"`
		Description string `json:"description"`
		VMState     *bool  `json:"vmstate"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !validSnapshot(in.Name) || (in.VMState != nil && kind != "qemu") {
		fail(w, 400, "快照名称或内存选项无效")
		return
	}
	form := url.Values{"snapname": {in.Name}}
	if in.Description != "" {
		form.Set("description", in.Description)
	}
	if in.VMState != nil {
		form.Set("vmstate", boolParam(*in.VMState))
	}
	if client, rec := a.savedPVE(w, r); client != nil {
		target := pveGuestTarget(node, kind, vmid)
		a.pveMutation(w, r, client, rec, "snapshot_create", target+"/"+in.Name, "/nodes/"+target+"/snapshot", form, false)
	}
}

func (a *app) changeSnapshot(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	name := r.PathValue("snap")
	if !validSnapshot(name) {
		fail(w, 400, "快照名称无效")
		return
	}
	rollback := r.Method == http.MethodPost
	var in struct {
		Confirmed bool `json:"confirmed"`
	}
	if rollback || r.ContentLength != 0 {
		if !decode(w, r, &in) {
			return
		}
	} else {
		in.Confirmed = r.URL.Query().Get("confirmed") == "true"
	}
	target := pveGuestTarget(node, kind, vmid)
	path := "/nodes/" + target + "/snapshot/" + url.PathEscape(name)
	action := "snapshot_delete"
	if rollback {
		action, path = "snapshot_rollback", path+"/rollback"
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		blocked := a.store.locked(pveLockKey(rec, kind, vmid))
		if !blocked && !in.Confirmed {
			fail(w, 400, "需要二次确认")
			return
		}
		a.pveMutation(w, r, client, rec, action, target+"/"+name, path, nil, blocked)
	}
}

func (a *app) listBackupStorages(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	if client, _ := a.savedPVE(w, r); client != nil {
		items, err := client.backupStorages(r.Context(), path)
		if err != nil {
			fail(w, 502, err.Error())
			return
		}
		send(w, 200, items)
	}
}

func (a *app) listBackups(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	query := r.URL.Query()
	storage := query.Get("storage")
	if query.Has("storage") && !storageName.MatchString(storage) {
		fail(w, 400, "存储名称无效")
		return
	}
	vmid := 0
	if query.Has("vmid") {
		var err error
		vmid, err = strconv.Atoi(query.Get("vmid"))
		if err != nil || vmid < 100 || vmid > 999999999 {
			fail(w, 400, "实例 ID 无效")
			return
		}
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	storages, err := client.backupStorages(r.Context(), path)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	backups := []pveBackup{}
	for _, item := range storages {
		if storage != "" && storage != item.ID {
			continue
		}
		var entries []pveBackup
		content := path + "/storage/" + url.PathEscape(item.ID) + "/content?content=backup"
		if err := client.call(r.Context(), http.MethodGet, content, &entries); err != nil {
			fail(w, 502, err.Error())
			return
		}
		for _, entry := range entries {
			if (vmid == 0 || vmid == entry.VMID) && validBackupVolume(item.ID, entry.VolID) {
				entry.Storage = item.ID
				backups = append(backups, entry)
			}
		}
	}
	slices.SortStableFunc(backups, func(a, b pveBackup) int { return cmp.Compare(b.Created, a.Created) })
	send(w, 200, backups)
}

func (a *app) createBackup(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Storage   string `json:"storage"`
		Mode      string `json:"mode"`
		Compress  string `json:"compress"`
		Notes     string `json:"notes"`
		Protected *bool  `json:"protected"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !storageName.MatchString(in.Storage) || !slices.Contains([]string{"snapshot", "suspend", "stop"}, in.Mode) ||
		!slices.Contains([]string{"zstd", "lzo", "gzip", "0"}, in.Compress) {
		fail(w, 400, "存储名称、备份模式或压缩格式无效")
		return
	}
	form := url.Values{"vmid": {vmid}, "storage": {in.Storage}, "mode": {in.Mode}, "compress": {in.Compress}, "remove": {"0"}}
	if in.Notes != "" {
		form.Set("notes-template", in.Notes)
	}
	if in.Protected != nil {
		form.Set("protected", boolParam(*in.Protected))
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		// Snapshot-mode backup is protective and stays available while
		// locked; suspend/stop modes change the guest state.
		blocked := in.Mode != "snapshot" && a.store.locked(pveLockKey(rec, kind, vmid))
		a.pveMutation(w, r, client, rec, "backup_create", pveGuestTarget(node, kind, vmid)+"/"+in.Storage, pveNodePath(node)+"/vzdump", form, blocked)
	}
}

type backupVolumeInput struct {
	Storage string `json:"storage"`
	VolID   string `json:"volid"`
}

var backupGuestPattern = regexp.MustCompile(`(?:^|/)(?:vzdump-(qemu|lxc)-([0-9]+)(?:[-.]|$)|(vm|ct)/([0-9]+)(?:/|$))`)

// backupGuestLocked reports whether the guest owning a backup volume is
// core-locked. Volume IDs that do not reveal their guest fail closed: any
// lock on the physical target blocks the mutation.
func (a *app) backupGuestLocked(rec record, volID string) bool {
	match := backupGuestPattern.FindStringSubmatch(volID)
	if match == nil {
		return a.store.anyPhysicalLock(rec)
	}
	kind, vmid := match[1], match[2]
	if kind == "" {
		kind, vmid = match[3], match[4]
		if kind == "vm" {
			kind = "qemu"
		} else {
			kind = "lxc"
		}
	}
	return a.store.locked(pveLockKey(rec, kind, vmid))
}

func (a *app) changeBackup(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	var volume backupVolumeInput
	var form url.Values
	action := "backup_delete"
	if r.Method == http.MethodPut {
		in := struct {
			backupVolumeInput
			Protected *bool `json:"protected"`
		}{}
		if !decode(w, r, &in) {
			return
		}
		if in.Protected == nil {
			fail(w, 400, "请指定备份保护状态")
			return
		}
		volume = in.backupVolumeInput
		form = url.Values{"protected": {boolParam(*in.Protected)}}
		action = "backup_protect"
	} else {
		in := struct {
			backupVolumeInput
			Confirmed bool `json:"confirmed"`
		}{}
		if r.ContentLength != 0 {
			if !decode(w, r, &in) {
				return
			}
		} else {
			query := r.URL.Query()
			in.backupVolumeInput = backupVolumeInput{Storage: query.Get("storage"), VolID: query.Get("volid")}
			in.Confirmed = query.Get("confirmed") == "true"
		}
		if !in.Confirmed {
			fail(w, 400, "需要二次确认")
			return
		}
		volume = in.backupVolumeInput
	}
	if !validBackupVolume(volume.Storage, volume.VolID) {
		fail(w, 400, "备份卷或存储名称无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		content := path + "/storage/" + url.PathEscape(volume.Storage) + "/content/" + url.PathEscape(volume.VolID)
		a.pveMutation(w, r, client, rec, action, r.PathValue("node")+"/"+volume.VolID, content, form, a.backupGuestLocked(rec, volume.VolID))
	}
}

func (a *app) readTask(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	upid := r.PathValue("upid")
	if !validUPID(upid) {
		fail(w, 400, "任务 ID 无效")
		return
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	start := 0
	if raw := r.URL.Query().Get("start"); raw != "" {
		offset, err := strconv.Atoi(raw)
		if err != nil || offset < 0 {
			fail(w, 400, "日志偏移量无效")
			return
		}
		start = offset
	}
	path += "/tasks/" + url.PathEscape(upid)
	var task pveTask
	if err := client.call(r.Context(), http.MethodGet, path+"/status", &task); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if err := client.call(r.Context(), http.MethodGet, path+"/log?start="+strconv.Itoa(start)+"&limit=80", &task.Log); err != nil {
		fail(w, 502, err.Error())
		return
	}
	task.MoreLog = len(task.Log) == 80
	task.UPID = upid
	if task.Log == nil {
		task.Log = []pveLogLine{}
	}
	send(w, 200, task)
}
