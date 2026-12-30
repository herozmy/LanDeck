package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func lifecycleAPI(t *testing.T, upstream http.HandlerFunc) (http.Handler, string) {
	t.Helper()
	a, _ := testApp(t)
	a.secure = mockHTTP(upstream)
	h := a.routes(nil)
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", pveSample("token"), 201))
	return h, "/api/services/" + s.ID + "/pve/nodes/pve"
}

func TestPVEProvisionOptions(t *testing.T) {
	next := `"105"`
	templateReads, storageReads := 0, 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Fatal("unexpected mutation")
		}
		var data string
		switch strings.TrimPrefix(r.URL.RequestURI(), "/api2/json") {
		case "/cluster/nextid":
			data = next
		case "/nodes/pve/storage":
			storageReads++
			data = `[{"storage":"local","active":1,"enabled":true,"content":"rootdir, vztmpl, iso"},
			{"storage":"disk","active":1,"enabled":1,"content":"images,vztmpl-copy"},
			{"storage":"broken","active":1,"enabled":1,"content":"vztmpl,iso"},
			{"storage":"down","active":0,"enabled":1,"content":"rootdir,vztmpl"},
			{"storage":"disabled","active":1,"enabled":0,"content":"images,vztmpl"}]`
		case "/nodes/pve/storage/local/content?content=vztmpl":
			templateReads++
			data = `[{"volid":"local:vztmpl/debian.tar.zst","size":123},{"volid":"local:iso/other"},{"volid":"local:vztmpl/../bad"}]`
		case "/nodes/pve/storage/broken/content?content=vztmpl":
			templateReads++
			w.WriteHeader(403)
			return
		case "/nodes/pve/storage/local/content?content=iso":
			data = `[{"volid":"local:iso/ubuntu.iso","size":456},{"volid":"other:iso/wrong.iso"},
				{"volid":"local:vztmpl/debian.tar.zst"},{"volid":"local:iso/../bad"},{"volid":"local:iso/a\nb"},{"volid":"local:iso/"}]`
		case "/nodes/pve/storage/broken/content?content=iso":
			w.WriteHeader(403)
			return
		case "/nodes/pve/network?type=any_bridge":
			data = `[{"iface":"vmbr0","active":"1","cidr":"192.0.2.1/24","comments":"LAN"},{"iface":"down","active":0}]`
		default:
			t.Fatalf("unexpected read %s", r.URL)
		}
		fmt.Fprintf(w, `{"data":%s}`, data)
	})
	path := base + "/provision-options"
	got := readJSON[pveProvisionOptions](t, request(t, h, "GET", path, nil, 200))
	if got.NextID != 105 || got.ISOs == nil || len(got.ISOs) != 0 || len(got.RootStorages) != 1 || got.RootStorages[0].ID != "local" ||
		len(got.Templates) != 1 || got.Templates[0] != (pveTemplate{"local", "local:vztmpl/debian.tar.zst", "debian.tar.zst", 123}) ||
		len(got.Warnings) != 1 || !strings.Contains(got.Warnings[0], "broken") ||
		len(got.Bridges) != 1 || got.Bridges[0].Iface != "vmbr0" || got.Bridges[0].Comments != "LAN" {
		t.Fatalf("LXC options: %+v", got)
	}
	next = "106"
	got = readJSON[pveProvisionOptions](t, request(t, h, "GET", path+"?kind=qemu", nil, 200))
	if got.NextID != 106 || len(got.RootStorages) != 1 || got.RootStorages[0].ID != "disk" ||
		got.Templates == nil || len(got.Templates) != 0 || templateReads != 2 || storageReads != 2 ||
		len(got.ISOs) != 1 || got.ISOs[0] != (pveTemplate{"local", "local:iso/ubuntu.iso", "ubuntu.iso", 456}) ||
		len(got.Warnings) != 1 || !strings.Contains(got.Warnings[0], "broken 的 ISO 镜像") {
		t.Fatalf("QEMU options: %+v", got)
	}
	request(t, h, "GET", path+"?kind=invalid", nil, 400)
}

func TestPVECloneGuest(t *testing.T) {
	calls := 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch calls {
		case 1:
			assertPVEExchange(t, r, pveExchange{method: "POST", path: "/nodes/pve/qemu/100/clone", form: url.Values{
				"newid": {"105"}, "name": {"vm-2.example"}, "full": {"1"}, "storage": {"local"}, "target": {"pve2"}, "description": {"a+b & c"}}})
		case 2:
			assertPVEExchange(t, r, pveExchange{method: "POST", path: "/nodes/pve/lxc/101/clone", form: url.Values{
				"newid": {"106"}, "hostname": {"ct-copy"}, "full": {"0"}}})
		default:
			t.Fatal("invalid request reached PVE")
		}
		fmt.Fprintf(w, `{"data":%q}`, controlUPID)
	})
	qemu := base + "/qemu/100"
	request(t, h, "PUT", qemu+"/lock", map[string]bool{"locked": true}, 200)
	res := request(t, h, "POST", qemu+"/clone", map[string]any{"newid": 105, "name": "vm-2.example", "full": true, "storage": "local", "target": "pve2", "description": "a+b & c"}, 202)
	if readJSON[map[string]string](t, res)["upid"] != controlUPID {
		t.Fatal("missing clone task")
	}
	request(t, h, "POST", base+"/lxc/101/clone", map[string]any{"newid": 106, "name": "ct-copy", "full": false, "storage": "local"}, 202)
	for _, body := range []map[string]any{{"newid": 99}, {"newid": 1000000000}, {"newid": 105, "name": "bad!"}, {"newid": 105, "name": strings.Repeat("x", 64)}, {"newid": 105, "target": "../node"}, {"newid": 105, "storage": "-disk"}, {"newid": 105, "extra": true}} {
		request(t, h, "POST", qemu+"/clone", body, 400)
	}
	audits := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))
	if calls != 2 || audits[0].Action != "clone" || audits[0].Target != "pve/lxc/101 -> 106" || audits[1].Target != "pve/qemu/100 -> 105" {
		t.Fatal("clone audit mismatch")
	}
}

func TestPVEDeleteGuest(t *testing.T) {
	status, name := "running", "Router"
	reads, deletes := 0, 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			reads++
			assertPVEExchange(t, r, pveExchange{method: "GET", path: "/nodes/pve/qemu/100/status/current"})
			fmt.Fprintf(w, `{"data":{"status":%q,"name":%q}}`, status, name)
			return
		}
		deletes++
		path := "/nodes/pve/qemu/100"
		if deletes == 1 {
			path += "?destroy-unreferenced-disks=1&purge=1"
		}
		assertPVEExchange(t, r, pveExchange{method: "DELETE", path: path})
		fmt.Fprintf(w, `{"data":%q}`, controlUPID)
	})
	path := base + "/qemu/100"
	body := map[string]any{"confirmed": true, "confirm_text": "100", "purge": true, "destroy_unreferenced_disks": true}
	request(t, h, "DELETE", path, map[string]any{"confirm_text": "100"}, 400)
	request(t, h, "PUT", path+"/lock", map[string]bool{"locked": true}, 200)
	alias := pveSample("token")
	alias.Name = "同一主机"
	s := readJSON[Service](t, request(t, h, "POST", "/api/services", alias, 201))
	request(t, h, "DELETE", "/api/services/"+s.ID+"/pve/nodes/pve/qemu/100", body, 409)
	audit := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))[0]
	if reads != 0 || audit.Action != "delete" || audit.Result != "核心锁定已拦截" {
		t.Fatal("physical lock must block before status lookup")
	}
	request(t, h, "PUT", path+"/lock", map[string]bool{"locked": false, "confirmed": true}, 200)
	if !strings.Contains(request(t, h, "DELETE", path, body, 409).Body.String(), "请先停止") {
		t.Fatal("missing stop hint")
	}
	status = "stopped"
	body["confirm_text"] = "router"
	request(t, h, "DELETE", path, body, 400)
	name = ""
	body["confirm_text"] = " "
	request(t, h, "DELETE", path, body, 400)
	name = "Router"
	body["confirm_text"] = " Router "
	request(t, h, "DELETE", path, body, 202)
	request(t, h, "DELETE", path, map[string]any{"confirmed": true, "confirm_text": "100"}, 202)
	audit = readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))[0]
	if reads != 5 || deletes != 2 || audit.Action != "delete" || audit.Target != "pve/qemu/100" || audit.Result != "PVE 已受理" {
		t.Fatal("unexpected deletion or audit")
	}
}

func TestPVECreateLXC(t *testing.T) {
	const password = "dummy+pass&123"
	const key = "ssh-ed25519 public+key== test"
	in := lxcInput{VMID: 105, Hostname: "test-ct", OSTemplate: "local:vztmpl/debian.tar.zst", Storage: "local-lvm", RootfsGB: 8, Cores: 2, MemoryMB: 1024, SwapMB: 512, Bridge: "vmbr0", IPMode: "dhcp", Password: password, SSHKeys: key, Unprivileged: true, Start: true}
	networks := []string{"ip=dhcp", "ip=192.0.2.9/24,gw=192.0.2.1", "ip6=2001:db8::2/64,gw6=2001:db8::1"}
	calls := 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls > 4 {
			t.Fatal("invalid request reached PVE")
		}
		if calls == 4 {
			w.WriteHeader(403)
			fmt.Fprint(w, password, key)
			return
		}
		assertPVEExchange(t, r, pveExchange{method: "POST", path: "/nodes/pve/lxc"})
		if err := r.ParseForm(); err != nil {
			t.Fatal("invalid form")
		}
		f := r.PostForm
		if f.Get("net0") != "name=eth0,bridge=vmbr0,"+networks[calls-1] || f.Get("rootfs") != "local-lvm:8" ||
			f.Get("hostname") != in.Hostname || f.Get("ostemplate") != in.OSTemplate || f.Get("vmid") != "105" ||
			f.Get("cores") != "2" || f.Get("memory") != "1024" || f.Get("swap") != "512" || f.Get("unprivileged") != "1" || f.Get("start") != "1" ||
			f.Get("password") != in.Password || f.Get("ssh-public-keys") != in.SSHKeys || f.Has("password") != (in.Password != "") || f.Has("ssh-public-keys") != (in.SSHKeys != "") {
			t.Fatal("incorrect LXC form")
		}
		fmt.Fprintf(w, `{"data":%q}`, controlUPID)
	})
	path := base + "/lxc"
	request(t, h, "POST", path, in, 202)
	in.IPMode, in.IPCIDR, in.Gateway, in.Password = "static", "192.0.2.9/24", "192.0.2.1", ""
	request(t, h, "POST", path, in, 202)
	in.IPCIDR, in.Gateway, in.Password, in.SSHKeys = "2001:db8::2/64", "2001:db8::1", password, ""
	request(t, h, "POST", path, in, 202)
	in.SSHKeys = key
	res := request(t, h, "POST", path, in, 502)
	if !strings.Contains(res.Body.String(), "PVE 权限不足（HTTP 403）") || !strings.Contains(res.Body.String(), "VM.Allocate") {
		t.Fatal("missing permission hint")
	}
	audits := request(t, h, "GET", "/api/audit", nil, 200)
	for _, value := range []string{res.Body.String(), audits.Body.String()} {
		if strings.Contains(value, password) || strings.Contains(value, key) {
			t.Fatal("credentials leaked")
		}
	}
	entries := readJSON[[]Audit](t, audits)
	if entries[0].Action != "create_lxc" || entries[0].Target != "pve/lxc/105 (test-ct)" || !strings.Contains(entries[0].Result, "403") || entries[1].Result != "PVE 已受理" {
		t.Fatal("create audit mismatch")
	}
	raw, _ := json.Marshal(in)
	for field, values := range map[string][]any{
		"vmid": {99, 1000000000}, "hostname": {"", "-x", "x.", "x-", strings.Repeat("x", 64)}, "ostemplate": {"", "bad", "local:vztmpl/", "local:vztmpl/../x", "local:vztmpl/x\n"},
		"storage": {"", "bad/name"}, "rootfs_gb": {0, 65537}, "cores": {0, 129}, "memory_mb": {63, 1048577}, "swap_mb": {-1, 1048577},
		"bridge": {"", "vmbr0,ip=dhcp", strings.Repeat("x", 33)}, "ip_mode": {"auto"}, "ip_cidr": {"", "192.0.2.2"}, "gateway": {"bad", "192.0.2.1", "fe80::1%eth0,foo"}, "password": {"1234", "短密码"},
	} {
		for _, v := range values {
			var body map[string]any
			if err := json.Unmarshal(raw, &body); err != nil {
				t.Fatal(err)
			}
			body[field] = v
			request(t, h, "POST", path, body, 400)
		}
	}
	in.Password, in.SSHKeys = "", "  "
	request(t, h, "POST", path, in, 400)
}

func TestPVELifecycleDestinationLockAndMissingTask(t *testing.T) {
	calls := 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		fmt.Fprint(w, `{"data":null}`)
	})
	target := base + "/lxc/105/lock"
	request(t, h, "PUT", target, map[string]bool{"locked": true}, 200)
	clone := map[string]any{"newid": 105, "full": true}
	request(t, h, "POST", base+"/lxc/101/clone", clone, 409)
	request(t, h, "POST", base+"/lxc", lxcInput{VMID: 105, Hostname: "test", OSTemplate: "local:vztmpl/test.tar.zst",
		Storage: "local", RootfsGB: 8, Cores: 2, MemoryMB: 1024, Bridge: "vmbr0", IPMode: "dhcp", Password: "dummy-pass"}, 409)
	if calls != 0 {
		t.Fatal("locked destination reached PVE")
	}
	request(t, h, "PUT", target, map[string]bool{"locked": false, "confirmed": true}, 200)
	res := request(t, h, "POST", base+"/lxc/101/clone", clone, 502)
	if calls != 1 || !strings.Contains(res.Body.String(), "未返回任务 ID") {
		t.Fatal("missing UPID was reported as success")
	}
}

func TestPVECreateVM(t *testing.T) {
	in := vmInput{VMID: 105, Name: "ubuntu-24.test", Storage: "local-lvm", DiskGB: 32, Cores: 2, MemoryMB: 2048, Bridge: "vmbr0"}
	want := url.Values{
		"vmid": {"105"}, "name": {"ubuntu-24.test"}, "ostype": {"l26"}, "cores": {"2"}, "sockets": {"1"},
		"memory": {"2048"}, "cpu": {"host"}, "machine": {"q35"}, "bios": {"seabios"}, "scsihw": {"virtio-scsi-single"},
		"scsi0": {"local-lvm:32"}, "net0": {"virtio,bridge=vmbr0"}, "agent": {"0"}, "start": {"0"}, "boot": {"order=scsi0"},
	}
	calls := 0
	h, base := lifecycleAPI(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		assertPVEExchange(t, r, pveExchange{method: "POST", path: "/nodes/pve/qemu", form: want})
		if calls == 3 {
			fmt.Fprint(w, `{"data":null}`)
			return
		}
		fmt.Fprintf(w, `{"data":%q}`, controlUPID)
	})
	path := base + "/qemu"
	raw, _ := json.Marshal(in)
	for field, values := range map[string][]any{
		"vmid": {99, 1000000000}, "name": {"", "-bad", "bad.", "a b", strings.Repeat("a", 64)},
		"storage": {"", "-disk"}, "disk_gb": {0, 65537}, "cores": {0, 129}, "memory_mb": {255, 1048577},
		"bridge": {"", "vmbr0,tag=7"}, "bios": {"efi"}, "machine": {"other"}, "cpu": {"native"},
		"ostype": {"linux"}, "nic_model": {"rtl8139"}, "agent": {"true"}, "start": {1}, "unknown": {true},
		"iso": {"invalid", "-bad:iso/os.iso", "local:vztmpl/os.iso", "local:iso/", "local:iso/../os.iso",
			"local:iso/os\n.iso", "local:iso/os.iso,cache=unsafe", "local:iso/sub/os.iso"},
	} {
		for _, value := range values {
			var body map[string]any
			if err := json.Unmarshal(raw, &body); err != nil {
				t.Fatal(err)
			}
			body[field] = value
			request(t, h, "POST", path, body, 400)
		}
	}
	lock := path + "/105/lock"
	request(t, h, "PUT", lock, map[string]bool{"locked": true}, 200)
	request(t, h, "POST", path, in, 409)
	audit := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))[0]
	if calls != 0 || audit.Action != "create_vm" || audit.Result != "核心锁定已拦截" {
		t.Fatal("invalid or locked VM creation reached PVE or was not audited")
	}
	request(t, h, "PUT", lock, map[string]bool{"locked": false, "confirmed": true}, 200)
	res := request(t, h, "POST", path, in, 202)
	if readJSON[map[string]string](t, res)["upid"] != controlUPID {
		t.Fatal("missing VM task")
	}

	in.ISO, in.BIOS, in.OSType = "local:iso/windows.iso", "ovmf", "win11"
	in.Machine, in.CPU, in.NICModel, in.Agent, in.Start = "pc", "x86-64-v2-AES", "e1000", true, true
	want.Set("bios", "ovmf")
	want.Set("ostype", "win11")
	want.Set("machine", "pc")
	want.Set("cpu", "x86-64-v2-AES")
	want.Set("net0", "e1000,bridge=vmbr0")
	want.Set("agent", "1")
	want.Set("start", "1")
	want.Set("ide2", "local:iso/windows.iso,media=cdrom")
	want.Set("boot", "order=ide2;scsi0")
	want.Set("efidisk0", "local-lvm:1,efitype=4m,pre-enrolled-keys=1")
	request(t, h, "POST", path, in, 202)
	audit = readJSON[[]Audit](t, request(t, h, "GET", "/api/audit", nil, 200))[0]
	if calls != 2 || audit.Action != "create_vm" || audit.Target != "pve/qemu/105 (ubuntu-24.test)" || audit.Result != "PVE 已受理" {
		t.Fatalf("unexpected VM audit: %+v", audit)
	}
	res = request(t, h, "POST", path, in, 502)
	if !strings.Contains(res.Body.String(), "未返回任务 ID") {
		t.Fatal("missing VM task not reported")
	}
}
