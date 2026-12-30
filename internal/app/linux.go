package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"math"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/crypto/ssh"
)

func sshAddress(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "ssh" || u.User != nil || u.Hostname() == "" || u.Path != "" || strings.ContainsAny(raw, "?#") || strings.HasSuffix(u.Host, ":") {
		return "", false
	}
	host, port := u.Hostname(), u.Port()
	if net.ParseIP(host) == nil {
		if strings.HasPrefix(u.Host, "[") || len(host) > 254 {
			return "", false
		}
		for _, part := range strings.Split(strings.TrimSuffix(host, "."), ".") {
			if !rosHostnameLabel.MatchString(part) {
				return "", false
			}
		}
	} else if strings.Contains(host, ":") && !strings.HasPrefix(u.Host, "[") {
		return "", false
	}
	if port == "" {
		port = "22"
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		return "", false
	}
	return net.JoinHostPort(host, port), true
}

func prepareLinuxConfig(s *Service) error {
	if _, ok := sshAddress(s.URL); !ok {
		return errors.New("请输入 ssh://主机[:端口]，不可包含用户名、路径、查询或片段")
	}
	if s.ProbeType == "" {
		s.ProbeType = "tcp"
	}
	if s.ProbeType != "tcp" && s.ProbeType != "none" {
		return errors.New("Linux 服务仅支持 TCP 或关闭探活")
	}
	if s.AuthMode == "" {
		s.AuthMode = "ssh_key"
	}
	if s.AuthMode != "ssh_key" && s.AuthMode != "password" {
		return errors.New("请选择 SSH 私钥或密码认证")
	}
	s.HostFingerprint = strings.TrimSpace(s.HostFingerprint)
	if s.HostFingerprint != "" {
		value, ok := strings.CutPrefix(s.HostFingerprint, "SHA256:")
		digest, err := base64.RawStdEncoding.Strict().DecodeString(value)
		if !ok || err != nil || len(digest) != 32 || len(value) != 43 {
			return errors.New("主机公钥指纹格式无效，请填写 SHA256: 开头的 SSH 指纹")
		}
	}
	return nil
}

func linuxAuth(mode string, c credential) (ssh.AuthMethod, error) {
	if c.Identity == "" || len(c.Identity) > 256 || strings.ContainsFunc(c.Identity, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return nil, errors.New("请填写有效的 SSH 用户名")
	}
	if mode == "password" {
		if c.Secret == "" || len(c.Secret) > 4096 || c.Passphrase != "" {
			return nil, errors.New("请填写 SSH 登录密码（最多 4096 字节），密码认证无需私钥口令")
		}
		return ssh.Password(c.Secret), nil
	}
	if mode != "ssh_key" || c.Secret == "" || len(c.Passphrase) > 4096 {
		return nil, errors.New("请检查 SSH 私钥与口令")
	}
	var signer ssh.Signer
	var err error
	if c.Passphrase != "" {
		signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(c.Secret), []byte(c.Passphrase))
	} else {
		signer, err = ssh.ParsePrivateKey([]byte(c.Secret))
	}
	if err != nil {
		return nil, errors.New("无法解析 SSH 私钥，请检查私钥格式与口令")
	}
	return ssh.PublicKeys(signer), nil
}

func (a *app) prepareLinux(in serviceInput, out, old record) (record, error) {
	c := credential{Identity: strings.TrimSpace(in.Username), Secret: in.Password, Passphrase: in.Passphrase}
	if c == (credential{}) && old.Adapter == "linux" && old.HasCredential {
		if credentialSecurityChanged(old, out) {
			return record{}, errors.New("主机指纹或校验设置已变更，请重新填写 SSH 凭证")
		}
		a.store.retainCredential(old, &out)
		if out.HasCredential {
			return out, nil
		}
	}
	if _, err := linuxAuth(out.AuthMode, c); err != nil {
		return record{}, err
	}
	var err error
	out.Credential, err = a.store.encrypt(out, c)
	out.HasCredential = err == nil
	return out, err
}

var linuxUnitName = regexp.MustCompile(`^[A-Za-z0-9@._:-]{1,128}$`)
var linuxContainerID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

func validLinuxObject(scope, target string) bool {
	switch scope {
	case "host":
		return target == ""
	case "systemd":
		return linuxUnitName.MatchString(target) && !strings.HasPrefix(target, "-") && target != "." && target != ".."
	case "docker":
		return linuxContainerID.MatchString(target)
	}
	return false
}

func shellQuote(value string) string { return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'" }

type linuxFingerprintError struct {
	actual   string
	mismatch bool
}

func (e *linuxFingerprintError) Error() string {
	if e.mismatch {
		return "SSH 主机公钥指纹不匹配，已拒绝连接。请通过可信渠道核对服务器指纹 " + e.actual
	}
	return "尚未验证 SSH 主机。请通过可信渠道核对并保存公钥指纹 " + e.actual
}

type linuxClient struct {
	*ssh.Client
	fingerprint string
	creds       credential
	stop        func() bool
}

func (c *linuxClient) close() { c.stop(); _ = c.Close() }

func (a *app) connectLinux(ctx context.Context, rec record) (*linuxClient, error) {
	addr, ok := sshAddress(rec.URL)
	if !ok {
		return nil, errors.New("SSH 地址无效")
	}
	c, err := a.store.openCredential(rec, credentialContext(rec))
	if err != nil {
		return nil, errors.New("无法读取 SSH 凭证，请重新填写")
	}
	auth, err := linuxAuth(rec.AuthMode, c)
	if err != nil {
		return nil, err
	}
	raw, err := a.dialSSH(ctx, "tcp", addr)
	if err != nil {
		return nil, errors.New("SSH 连接失败，请检查主机地址、端口与网络")
	}
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	_ = raw.SetDeadline(time.Now().Add(8 * time.Second))
	var fingerprint string
	cfg := &ssh.ClientConfig{User: c.Identity, Auth: []ssh.AuthMethod{auth}, HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
		actual := ssh.FingerprintSHA256(key)
		if (rec.HostFingerprint != "" && rec.HostFingerprint != actual) || (rec.HostFingerprint == "" && !rec.Insecure) {
			return &linuxFingerprintError{actual, rec.HostFingerprint != ""}
		}
		if fingerprint == "" {
			fingerprint = actual
		}
		return nil
	}}
	conn, chans, requests, err := ssh.NewClientConn(raw, addr, cfg)
	if err != nil {
		stop()
		_ = raw.Close()
		var pinErr *linuxFingerprintError
		if errors.As(err, &pinErr) {
			return nil, pinErr
		}
		return nil, errors.New("SSH 握手或认证失败，请检查账号、凭证与服务器设置")
	}
	_ = raw.SetDeadline(time.Time{})
	return &linuxClient{ssh.NewClient(conn, chans, requests), fingerprint, c, stop}, nil
}

// Bound untrusted stdout even if a remote command ignores its requested limit.
type linuxOutput struct{ buf bytes.Buffer }

func (o *linuxOutput) Write(p []byte) (int, error) {
	if len(p) > (4<<20)-o.buf.Len() {
		return 0, errors.New("SSH 命令输出超出限制")
	}
	return o.buf.Write(p)
}
func (c *linuxClient) run(cmd string, write bool) (string, error) {
	timer := time.AfterFunc(15*time.Second, func() { _ = c.Close() })
	defer timer.Stop()
	session, err := c.NewSession()
	if err != nil {
		return "", errors.New("无法建立 SSH 会话")
	}
	defer session.Close()
	if write && c.creds.Identity != "root" {
		cmd = "sudo -n " + cmd
	}
	var out linuxOutput
	session.Stdout = &out
	if err := session.Run(cmd); err != nil {
		if write {
			return "", errors.New("操作失败或超时，请检查目标状态和 sudo 免密权限")
		}
		return "", errors.New("读取失败或超时，请检查命令与访问权限")
	}
	return out.buf.String(), nil
}

func linuxRedact(c credential, text string) string {
	for _, v := range []string{c.Secret, c.Passphrase} {
		if v != "" {
			text = strings.ReplaceAll(text, v, "[已隐藏]")
		}
	}
	return text
}

type linuxInfo struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Kernel   string `json:"kernel"`
	Arch     string `json:"arch"`
}
type linuxHost struct {
	linuxInfo
	Uptime     uint64      `json:"uptime"`
	Loadavg    []float64   `json:"loadavg"`
	CPUPercent *float64    `json:"cpu_percent"`
	CPUCores   int         `json:"cpu_cores"`
	Memory     systemUsage `json:"memory"`
	Swap       systemUsage `json:"swap"`
	Locked     bool        `json:"host_locked"`
}
type linuxDisk struct {
	Device string `json:"device"`
	Mount  string `json:"mount"`
	FSType string `json:"fstype"`
	systemUsage
}
type linuxInterface struct {
	Name   string  `json:"name"`
	RX     uint64  `json:"rx_bytes"`
	TX     uint64  `json:"tx_bytes"`
	RXRate float64 `json:"rx_rate"`
	TXRate float64 `json:"tx_rate"`
}
type linuxUnit struct {
	Unit        string `json:"unit"`
	Load        string `json:"load"`
	Active      string `json:"active"`
	Sub         string `json:"sub"`
	Description string `json:"description"`
	Locked      bool   `json:"locked"`
}
type linuxContainer struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Image  string `json:"image"`
	State  string `json:"state"`
	Status string `json:"status"`
	Locked bool   `json:"locked"`
}
type linuxProcess struct {
	PID     int     `json:"pid"`
	User    string  `json:"user"`
	CPU     float64 `json:"cpu"`
	Mem     float64 `json:"mem"`
	RSS     uint64  `json:"rss_bytes"`
	Command string  `json:"command"`
}
type linuxPort struct {
	Proto   string `json:"proto"`
	Local   string `json:"local"`
	PID     int    `json:"pid"`
	Process string `json:"process"`
}
type linuxDashboard struct {
	Host       linuxHost        `json:"host"`
	Disks      []linuxDisk      `json:"disks"`
	Interfaces []linuxInterface `json:"interfaces"`
	Systemd    []linuxUnit      `json:"systemd"`
	Docker     struct {
		Available  bool             `json:"available"`
		Containers []linuxContainer `json:"containers"`
	} `json:"docker"`
	Processes []linuxProcess `json:"processes"`
	Ports     []linuxPort    `json:"ports"`
	Warnings  []string       `json:"warnings"`
}

// One exec request per refresh. Separate diagnostics from the data and never
// forward stderr, command line arguments or environment variables to the UI.
const linuxSummary = `export LC_ALL=C
section() { printf '\n__LANDECK_%s__\n' "$1"; }
section info
hostname
uname -r
uname -m
sed -n 's/^PRETTY_NAME=//p' /etc/os-release
section available
if command -v docker >/dev/null 2>&1; then echo yes; else echo no; fi
`
const linuxResources = `section stat
cat /proc/stat || section no_stat
section memory
cat /proc/meminfo || section no_memory
section disks
df -PT -B1 || section no_disks
`
const linuxDetails = `section uptime
cat /proc/uptime || section no_uptime
section load
cat /proc/loadavg || section no_load
section network
cat /proc/net/dev || section no_network
section systemd
systemctl list-units --type=service --all --no-legend --no-pager --plain --full || section no_systemd
section docker
if command -v docker >/dev/null 2>&1; then
 docker ps -a --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}' || section no_docker
fi
section processes
ps -eo pid=,user=,pcpu=,pmem=,rss=,comm= --sort=-pcpu || section no_processes
section ports
ss -tulnpH || section no_ports
`

func linuxSections(output string) map[string][]string {
	sections := make(map[string][]string)
	var key string
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "__LANDECK_") && strings.HasSuffix(line, "__") {
			key = strings.TrimSuffix(strings.TrimPrefix(line, "__LANDECK_"), "__")
			sections[key] = nil
		} else if key != "" && line != "" {
			sections[key] = append(sections[key], line)
		}
	}
	return sections
}
func linuxHostInfo(sections map[string][]string) linuxInfo {
	lines := sections["info"]
	info := linuxInfo{OS: "Linux"}
	if len(lines) >= 3 {
		info.Hostname, info.Kernel, info.Arch = lines[0], lines[1], lines[2]
	}
	if len(lines) > 3 {
		info.OS = strings.Trim(lines[3], `"'`)
	}
	return info
}

type linuxSample struct {
	at, networkAt time.Time
	total, idle   uint64
	network       map[string]linuxInterface
}

func (a *app) forgetLinux(id string) {
	a.linuxMu.Lock()
	defer a.linuxMu.Unlock()
	delete(a.linuxSamples, id)
}
func (a *app) sampleLinux(rec record, d *linuxDashboard, next linuxSample) {
	a.store.mu.RLock()
	defer a.store.mu.RUnlock()
	if current, ok := a.store.state.Services[rec.ID]; !ok || current.Revision != rec.Revision {
		return
	}
	a.linuxMu.Lock()
	defer a.linuxMu.Unlock()
	prev := a.linuxSamples[rec.ID]
	if !next.at.After(prev.at) {
		return
	}
	if prev.total > 0 && next.total > prev.total && next.idle >= prev.idle && next.idle-prev.idle <= next.total-prev.total {
		percent := 100 * float64(next.total-prev.total-(next.idle-prev.idle)) / float64(next.total-prev.total)
		d.Host.CPUPercent = &percent
	}
	if next.network != nil {
		next.networkAt = next.at
		elapsed := next.at.Sub(prev.networkAt).Seconds()
		for i, row := range d.Interfaces {
			if old, ok := prev.network[row.Name]; ok && row.RX >= old.RX && row.TX >= old.TX {
				d.Interfaces[i].RXRate = float64(row.RX-old.RX) / elapsed
				d.Interfaces[i].TXRate = float64(row.TX-old.TX) / elapsed
			}
			next.network[row.Name] = row
		}
	} else {
		next.networkAt, next.network = prev.networkAt, prev.network
	}
	a.linuxSamples[rec.ID] = next
}

func linuxMemory(lines []string) (systemUsage, systemUsage) {
	values := map[string]uint64{}
	for _, line := range lines {
		f := strings.Fields(line)
		if len(f) < 3 || f[2] != "kB" {
			continue
		}
		n, err := strconv.ParseUint(f[1], 10, 54)
		if err == nil {
			values[strings.TrimSuffix(f[0], ":")] = n * 1024
		}
	}
	free, ok := values["MemAvailable"]
	if !ok {
		free = values["MemFree"] + values["Buffers"] + values["Cached"]
	}
	usage := func(total, available uint64) systemUsage {
		return systemUsage{Used: total - min(total, available), Total: total}
	}
	return usage(values["MemTotal"], free), usage(values["SwapTotal"], values["SwapFree"])
}

var linuxPortOwner = regexp.MustCompile(`\("([^"]+)",pid=([0-9]+)`)

func (a *app) collectLinux(ctx context.Context, rec record, full bool) (linuxDashboard, error) {
	d := linuxDashboard{Disks: []linuxDisk{}, Interfaces: []linuxInterface{}, Systemd: []linuxUnit{}, Processes: []linuxProcess{}, Ports: []linuxPort{}, Warnings: []string{}}
	d.Docker.Containers = []linuxContainer{}
	c, err := a.connectLinux(ctx, rec)
	if err != nil {
		return d, err
	}
	defer c.close()
	cmd := linuxSummary + linuxResources
	if full {
		cmd += linuxDetails
	}
	output, err := c.run(cmd, false)
	if err != nil {
		return d, err
	}
	sections := linuxSections(linuxRedact(c.creds, output))
	sample := linuxSample{at: time.Now()}
	d.Host.linuxInfo = linuxHostInfo(sections)
	for _, line := range sections["stat"] {
		if strings.HasPrefix(line, "cpu ") {
			sample.total, sample.idle = parseLinuxTicks(line)
		} else if strings.HasPrefix(line, "cpu") {
			d.Host.CPUCores++
		}
	}
	d.Host.Memory, d.Host.Swap = linuxMemory(sections["memory"])
	for _, line := range sections["disks"] {
		f := strings.Fields(line)
		if len(f) < 7 {
			continue
		}
		switch f[1] {
		case "tmpfs", "devtmpfs", "overlay", "squashfs", "proc", "sysfs", "ramfs", "cgroup", "cgroup2", "debugfs", "tracefs", "efivarfs", "nsfs":
			continue
		}
		total, e1 := strconv.ParseUint(f[2], 10, 64)
		used, e2 := strconv.ParseUint(f[3], 10, 64)
		if e1 != nil || e2 != nil || total == 0 || used > total {
			continue
		}
		d.Disks = append(d.Disks, linuxDisk{f[0], strings.Join(f[6:], " "), f[1], systemUsage{Used: used, Total: total}})
	}
	if full {
		sample.network = map[string]linuxInterface{}
		for _, line := range sections["network"] {
			name, stats, ok := strings.Cut(line, ":")
			name = strings.TrimSpace(name)
			f := strings.Fields(stats)
			if !ok || name == "lo" || len(f) < 9 {
				continue
			}
			rx, e1 := strconv.ParseUint(f[0], 10, 64)
			tx, e2 := strconv.ParseUint(f[8], 10, 64)
			if e1 == nil && e2 == nil {
				d.Interfaces = append(d.Interfaces, linuxInterface{Name: name, RX: rx, TX: tx})
			}
		}
		a.parseLinuxDetails(rec, &d, sections)
	}
	a.sampleLinux(rec, &d, sample)
	return d, nil
}

func (a *app) parseLinuxDetails(rec record, d *linuxDashboard, sections map[string][]string) {
	for _, item := range [][2]string{{"stat", "CPU"}, {"memory", "内存"}, {"disks", "磁盘"}, {"uptime", "运行时间"}, {"load", "系统负载"}, {"network", "网卡"}, {"systemd", "Systemd"}, {"docker", "Docker"}, {"processes", "进程"}, {"ports", "监听端口"}} {
		_, failed := sections["no_"+item[0]]
		_, present := sections[item[0]]
		if failed || !present {
			d.Warnings = append(d.Warnings, item[1]+"采集不完整，请检查命令和访问权限")
		}
	}
	if lines := sections["uptime"]; len(lines) > 0 {
		v, _, _ := strings.Cut(lines[0], ".")
		d.Host.Uptime, _ = strconv.ParseUint(v, 10, 64)
	}
	if lines := sections["load"]; len(lines) > 0 {
		d.Host.Loadavg = parseLoad(strings.Fields(lines[0]))
	}
	d.Host.Locked = a.store.locked(physicalLockKey(rec, "host"))
	for _, line := range sections["systemd"] {
		f := strings.Fields(line)
		if len(f) < 4 || !validLinuxObject("systemd", f[0]) {
			continue
		}
		d.Systemd = append(d.Systemd, linuxUnit{f[0], f[1], f[2], f[3], strings.Join(f[4:], " "), a.store.locked(physicalLockKey(rec, "systemd/"+f[0]))})
	}
	d.Docker.Available = len(sections["available"]) > 0 && sections["available"][0] == "yes"
	for _, line := range sections["docker"] {
		f := strings.SplitN(line, "\t", 5)
		if len(f) != 5 || !validLinuxObject("docker", f[0]) {
			continue
		}
		d.Docker.Containers = append(d.Docker.Containers, linuxContainer{f[0], f[1], f[2], f[3], f[4], a.store.locked(physicalLockKey(rec, "docker/"+f[0]))})
	}
	for _, line := range sections["processes"] {
		f := strings.Fields(line)
		if len(f) < 6 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		cpu, e2 := strconv.ParseFloat(f[2], 64)
		mem, e3 := strconv.ParseFloat(f[3], 64)
		rss, e4 := strconv.ParseUint(f[4], 10, 54)
		if e1 != nil || e2 != nil || e3 != nil || e4 != nil || pid < 1 || math.IsNaN(cpu+mem) || math.IsInf(cpu+mem, 0) {
			continue
		}
		d.Processes = append(d.Processes, linuxProcess{pid, f[1], cpu, mem, rss * 1024, strings.Join(f[5:], " ")})
		if len(d.Processes) == 30 {
			break
		}
	}
	for _, line := range sections["ports"] {
		f := strings.Fields(line)
		if len(f) < 6 || !(strings.HasPrefix(f[0], "tcp") || strings.HasPrefix(f[0], "udp")) {
			continue
		}
		p := linuxPort{Proto: f[0], Local: f[4]}
		if owner := linuxPortOwner.FindStringSubmatch(line); owner != nil {
			p.Process = owner[1]
			p.PID, _ = strconv.Atoi(owner[2])
		}
		d.Ports = append(d.Ports, p)
	}
}

func parseLinuxTicks(line string) (total, idle uint64) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0
	}
	// Guest counters are already included in user and nice.
	for i, field := range fields[1:min(len(fields), 9)] {
		value, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return 0, 0
		}
		total += value
		if i == 3 || i == 4 {
			idle += value
		}
	}
	return total, idle
}
