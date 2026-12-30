package app

import (
	"cmp"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

var cloneName = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]{0,61}[A-Za-z0-9])?$`)
var lxcHostname = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
var bridgeName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,32}$`)

type pveTemplate struct {
	Storage string `json:"storage"`
	VolID   string `json:"volid"`
	Name    string `json:"name"`
	Size    uint64 `json:"size"`
}

type pveProvisionOptions struct {
	NextID       int           `json:"next_id"`
	RootStorages []pveStorage  `json:"root_storages"`
	Templates    []pveTemplate `json:"templates"`
	ISOs         []pveTemplate `json:"isos"`
	Bridges      []pveBridge   `json:"bridges"`
	Warnings     []string      `json:"warnings,omitempty"`
}

func validCTTemplate(volID string) bool {
	storage, name, found := strings.Cut(volID, ":vztmpl/")
	return found && storageName.MatchString(storage) && strings.TrimSpace(name) != "" &&
		!strings.Contains(volID, "..") && strings.IndexFunc(volID, unicode.IsControl) == -1
}

func validISOImage(volID string) bool {
	storage, name, found := strings.Cut(volID, ":iso/")
	return found && storageName.MatchString(storage) && strings.TrimSpace(name) != "" &&
		!strings.ContainsAny(name, "/\\,") && !strings.Contains(volID, "..") && strings.IndexFunc(volID, unicode.IsControl) == -1
}

func (a *app) provisionOptions(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	content, media, label, valid := "rootdir", "vztmpl", "CT 模板", validCTTemplate
	switch r.URL.Query().Get("kind") {
	case "qemu":
		content, media, label, valid = "images", "iso", "ISO 镜像", validISOImage
	case "", "lxc":
	default:
		fail(w, 400, "实例类型无效")
		return
	}
	client, _ := a.savedPVE(w, r)
	if client == nil {
		return
	}
	ctx := r.Context()
	id, err := client.nextID(ctx)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	storages, err := client.storagesByContent(ctx, path, "")
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	out := pveProvisionOptions{NextID: id, RootStorages: []pveStorage{}, Templates: []pveTemplate{}, ISOs: []pveTemplate{}, Bridges: []pveBridge{}}
	images := &out.Templates
	if media == "iso" {
		images = &out.ISOs
	}
	for _, s := range storages {
		if s.supports(content) {
			out.RootStorages = append(out.RootStorages, s)
		}
		if !s.supports(media) {
			continue
		}
		items, err := client.storageContent(ctx, path, s.ID, media)
		if err != nil {
			out.Warnings = append(out.Warnings, "无法读取 "+s.ID+" 的 "+label+" · "+err.Error())
			continue
		}
		for _, item := range items {
			name, ok := strings.CutPrefix(item.VolID, s.ID+":"+media+"/")
			if ok && valid(item.VolID) {
				*images = append(*images, pveTemplate{Storage: s.ID, VolID: item.VolID, Name: name, Size: item.Size})
			}
		}
	}
	// Cloning does not require network permissions.
	if bridges, err := client.bridges(ctx, path); err == nil {
		out.Bridges = bridges
	} else {
		out.Warnings = append(out.Warnings, "无法读取网桥 · "+err.Error())
	}
	send(w, 200, out)
}

func (a *app) cloneGuest(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		NewID       int    `json:"newid"`
		Name        string `json:"name"`
		Full        bool   `json:"full"`
		Storage     string `json:"storage"`
		Target      string `json:"target"`
		Description string `json:"description"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.NewID < 100 || in.NewID > 999999999 || (in.Name != "" && !cloneName.MatchString(in.Name)) ||
		(in.Storage != "" && !storageName.MatchString(in.Storage)) || (in.Target != "" && !nodeName.MatchString(in.Target)) {
		fail(w, 400, "新实例 ID、名称、存储或目标节点无效")
		return
	}
	newID := strconv.Itoa(in.NewID)
	form := url.Values{"newid": {newID}, "full": {boolParam(in.Full)}}
	if in.Name != "" {
		if kind == "lxc" {
			form.Set("hostname", in.Name)
		} else {
			form.Set("name", in.Name)
		}
	}
	if in.Full && in.Storage != "" {
		form.Set("storage", in.Storage)
	}
	if in.Target != "" {
		form.Set("target", in.Target)
	}
	if in.Description != "" {
		form.Set("description", in.Description)
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		source := pveGuestTarget(node, kind, vmid)
		// The source is read-only, only the destination is mutated.
		a.pveMutation(w, r, client, rec, "clone", source+" -> "+newID, "/nodes/"+source+"/clone", form, a.store.locked(pveLockKey(rec, kind, newID)))
	}
}

func (a *app) deleteGuest(w http.ResponseWriter, r *http.Request) {
	node, kind, vmid, ok := guestPath(w, r)
	if !ok {
		return
	}
	var in struct {
		Confirmed    bool   `json:"confirmed"`
		ConfirmText  string `json:"confirm_text"`
		Purge        bool   `json:"purge"`
		DestroyDisks bool   `json:"destroy_unreferenced_disks"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !in.Confirmed {
		fail(w, 400, "删除实例需要二次确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	client, rec := a.savedPVE(w, r)
	if client == nil {
		return
	}
	target := pveGuestTarget(node, kind, vmid)
	path := "/nodes/" + target
	if a.store.locked(pveLockKey(rec, kind, vmid)) {
		a.pveMutation(w, r, client, rec, "delete", target, path, nil, true)
		return
	}
	var current struct {
		Status string `json:"status"`
		Name   string `json:"name"`
	}
	if err := client.call(r.Context(), http.MethodGet, path+"/status/current", &current); err != nil {
		fail(w, 502, err.Error())
		return
	}
	if current.Status != "stopped" {
		fail(w, 409, "请先停止实例后再删除")
		return
	}
	text := strings.TrimSpace(in.ConfirmText)
	if text == "" || (text != vmid && text != strings.TrimSpace(current.Name)) {
		fail(w, 400, "请输入当前实例的 VMID 或完整名称")
		return
	}
	query := url.Values{}
	if in.Purge {
		query.Set("purge", "1")
	}
	if in.DestroyDisks {
		query.Set("destroy-unreferenced-disks", "1")
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	a.pveMutation(w, r, client, rec, "delete", target, path, nil, false)
}

type lxcInput struct {
	VMID         int    `json:"vmid"`
	Hostname     string `json:"hostname"`
	OSTemplate   string `json:"ostemplate"`
	Storage      string `json:"storage"`
	RootfsGB     int    `json:"rootfs_gb"`
	Cores        int    `json:"cores"`
	MemoryMB     int    `json:"memory_mb"`
	SwapMB       int    `json:"swap_mb"`
	Bridge       string `json:"bridge"`
	IPMode       string `json:"ip_mode"`
	IPCIDR       string `json:"ip_cidr"`
	Gateway      string `json:"gateway"`
	Password     string `json:"password"`
	SSHKeys      string `json:"ssh_public_keys"`
	Unprivileged bool   `json:"unprivileged"`
	Start        bool   `json:"start"`
}

func (in lxcInput) form() (url.Values, error) {
	switch {
	case in.VMID < 100 || in.VMID > 999999999:
		return nil, errors.New("VMID 应在 100 到 999999999 之间")
	case !lxcHostname.MatchString(in.Hostname):
		return nil, errors.New("主机名应为 1 至 63 位字母、数字或连字符，首尾须为字母或数字")
	case !validCTTemplate(in.OSTemplate):
		return nil, errors.New("CT 模板无效")
	case !storageName.MatchString(in.Storage) || in.RootfsGB < 1 || in.RootfsGB > 65536:
		return nil, errors.New("Rootfs 存储或磁盘容量无效")
	case in.Cores < 1 || in.Cores > 128 || in.MemoryMB < 64 || in.MemoryMB > 1048576 || in.SwapMB < 0 || in.SwapMB > 1048576:
		return nil, errors.New("CPU 核数、内存或 Swap 超出范围")
	case !bridgeName.MatchString(in.Bridge):
		return nil, errors.New("网桥名称无效")
	case strings.TrimSpace(in.Password) == "" && strings.TrimSpace(in.SSHKeys) == "":
		return nil, errors.New("请填写 Root 密码或 SSH 公钥")
	case in.Password != "" && utf8.RuneCountInString(in.Password) < 5:
		return nil, errors.New("Root 密码至少需要 5 个字符")
	}
	net0 := "name=eth0,bridge=" + in.Bridge
	switch in.IPMode {
	case "dhcp":
		net0 += ",ip=dhcp"
	case "static":
		prefix, err := netip.ParsePrefix(in.IPCIDR)
		if err != nil {
			return nil, errors.New("请输入有效的 IP/CIDR")
		}
		suffix := ""
		if prefix.Addr().Is6() {
			suffix = "6"
		}
		net0 += ",ip" + suffix + "=" + prefix.String()
		if in.Gateway != "" {
			gw, err := netip.ParseAddr(in.Gateway)
			if err != nil || gw.Zone() != "" || gw.Is6() != prefix.Addr().Is6() {
				return nil, errors.New("请输入与静态 IP 同一地址族的有效网关")
			}
			net0 += ",gw" + suffix + "=" + gw.String()
		}
	default:
		return nil, errors.New("请选择 DHCP 或静态 IP")
	}
	form := url.Values{
		"vmid": {strconv.Itoa(in.VMID)}, "hostname": {in.Hostname}, "ostemplate": {in.OSTemplate},
		"rootfs": {in.Storage + ":" + strconv.Itoa(in.RootfsGB)}, "cores": {strconv.Itoa(in.Cores)},
		"memory": {strconv.Itoa(in.MemoryMB)}, "swap": {strconv.Itoa(in.SwapMB)},
		"unprivileged": {boolParam(in.Unprivileged)}, "start": {boolParam(in.Start)}, "net0": {net0},
	}
	if in.Password != "" {
		form.Set("password", in.Password)
	}
	if strings.TrimSpace(in.SSHKeys) != "" {
		form.Set("ssh-public-keys", in.SSHKeys)
	}
	return form, nil
}

func (a *app) createLXC(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	var in lxcInput
	if !decode(w, r, &in) {
		return
	}
	form, err := in.form()
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		vmid := strconv.Itoa(in.VMID)
		target := pveGuestTarget(r.PathValue("node"), "lxc", vmid) + " (" + in.Hostname + ")"
		a.pveMutation(w, r, client, rec, "create_lxc", target, path+"/lxc", form, a.store.locked(pveLockKey(rec, "lxc", vmid)))
	}
}

type vmInput struct {
	VMID     int    `json:"vmid"`
	Name     string `json:"name"`
	Storage  string `json:"storage"`
	DiskGB   int    `json:"disk_gb"`
	Cores    int    `json:"cores"`
	MemoryMB int    `json:"memory_mb"`
	Bridge   string `json:"bridge"`
	ISO      string `json:"iso"`
	OSType   string `json:"ostype"`
	BIOS     string `json:"bios"`
	Machine  string `json:"machine"`
	CPU      string `json:"cpu"`
	NICModel string `json:"nic_model"`
	Agent    bool   `json:"agent"`
	Start    bool   `json:"start"`
}

func (in vmInput) form() (url.Values, error) {
	in.OSType = cmp.Or(in.OSType, "l26")
	in.BIOS = cmp.Or(in.BIOS, "seabios")
	in.Machine = cmp.Or(in.Machine, "q35")
	in.CPU = cmp.Or(in.CPU, "host")
	in.NICModel = cmp.Or(in.NICModel, "virtio")
	switch {
	case in.VMID < 100 || in.VMID > 999999999:
		return nil, errors.New("VMID 应在 100 到 999999999 之间")
	case !cloneName.MatchString(in.Name):
		return nil, errors.New("虚拟机名称应为 1 至 63 位字母、数字、点或连字符，首尾须为字母或数字")
	case !storageName.MatchString(in.Storage) || in.DiskGB < 1 || in.DiskGB > 65536:
		return nil, errors.New("磁盘存储或容量无效")
	case in.Cores < 1 || in.Cores > 128 || in.MemoryMB < 256 || in.MemoryMB > 1048576:
		return nil, errors.New("CPU 核数或内存超出范围")
	case !bridgeName.MatchString(in.Bridge):
		return nil, errors.New("网桥名称无效")
	case in.ISO != "" && !validISOImage(in.ISO):
		return nil, errors.New("ISO 镜像无效")
	case in.OSType != "l26" && in.OSType != "win11" && in.OSType != "win10" && in.OSType != "other":
		return nil, errors.New("操作系统类型无效")
	case in.BIOS != "seabios" && in.BIOS != "ovmf":
		return nil, errors.New("固件 BIOS 无效")
	case in.Machine != "q35" && in.Machine != "pc":
		return nil, errors.New("机型无效")
	case in.CPU != "host" && in.CPU != "x86-64-v2-AES":
		return nil, errors.New("CPU 类型无效")
	case in.NICModel != "virtio" && in.NICModel != "e1000":
		return nil, errors.New("网卡模型无效")
	}
	form := url.Values{
		"vmid": {strconv.Itoa(in.VMID)}, "name": {in.Name}, "ostype": {in.OSType},
		"cores": {strconv.Itoa(in.Cores)}, "sockets": {"1"}, "memory": {strconv.Itoa(in.MemoryMB)},
		"cpu": {in.CPU}, "machine": {in.Machine}, "bios": {in.BIOS},
		"scsihw": {"virtio-scsi-single"}, "scsi0": {in.Storage + ":" + strconv.Itoa(in.DiskGB)},
		"net0": {in.NICModel + ",bridge=" + in.Bridge}, "agent": {boolParam(in.Agent)}, "start": {boolParam(in.Start)},
		"boot": {"order=scsi0"},
	}
	if in.ISO != "" {
		form.Set("ide2", in.ISO+",media=cdrom")
		form.Set("boot", "order=ide2;scsi0")
	}
	if in.BIOS == "ovmf" {
		form.Set("efidisk0", in.Storage+":1,efitype=4m,pre-enrolled-keys=1")
	}
	return form, nil
}

func (a *app) createVM(w http.ResponseWriter, r *http.Request) {
	path := pveNodeRequest(w, r)
	if path == "" {
		return
	}
	var in vmInput
	if !decode(w, r, &in) {
		return
	}
	form, err := in.form()
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	if client, rec := a.savedPVE(w, r); client != nil {
		vmid := strconv.Itoa(in.VMID)
		target := pveGuestTarget(r.PathValue("node"), "qemu", vmid) + " (" + in.Name + ")"
		a.pveMutation(w, r, client, rec, "create_vm", target, path+"/qemu", form, a.store.locked(pveLockKey(rec, "qemu", vmid)))
	}
}
