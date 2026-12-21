package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"golang.org/x/crypto/ssh"
)

// Compose manager over SSH: the fnOS service may carry optional SSH
// credentials (typically root). LanDeck connects to the NAS and runs
// docker compose there; no Docker socket mount is needed. Only compose
// files under the configured root (default /vol1/1000/appdata) or one
// level below it can be touched, and every remote command is built from
// validated, single-quoted paths — never from free-form user input.

var composeFileNames = []string{"docker-compose.yaml", "docker-compose.yml", "compose.yaml", "compose.yml"}

const (
	composeMaxFileSize = 1 << 20
	composeMaxOutput   = 256 << 10
	defaultComposeRoot = "/vol1/1000/appdata"
)

var (
	sshHostPattern = regexp.MustCompile(`^[A-Za-z0-9._:\[\]-]+$`)
	sshUserPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9._-]*$`)
	composeNameOK  = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)
)

// prepareSSH validates and stores the optional SSH config of a fnOS service.
// The password is encrypted with the store key; leaving it empty keeps the
// saved one only when the SSH target is unchanged.
func (a *app) prepareSSH(in serviceInput, out, old record) (record, error) {
	host := strings.TrimSpace(out.SSHHost)
	if host == "" {
		if u, err := url.Parse(out.URL); err == nil {
			host = u.Hostname()
		}
	}
	port := out.SSHPort
	if port == 0 {
		port = 22
	}
	user := strings.TrimSpace(out.SSHUser)
	if user == "" {
		user = "root"
	}
	root := strings.TrimSpace(out.SSHComposeRoot)
	if root == "" {
		root = defaultComposeRoot
	}
	root = path.Clean(root)
	if !sshHostPattern.MatchString(host) || strings.ContainsFunc(host, unicode.IsSpace) {
		return record{}, errors.New("请填写有效的 SSH 主机")
	}
	if port < 1 || port > 65535 {
		return record{}, errors.New("SSH 端口需在 1–65535 之间")
	}
	if !sshUserPattern.MatchString(user) {
		return record{}, errors.New("请填写有效的 SSH 用户名")
	}
	if !validComposeRoot(root) {
		return record{}, errors.New("Compose 根目录需为绝对路径，且不能包含特殊字符")
	}
	out.SSHHost, out.SSHPort, out.SSHUser, out.SSHComposeRoot = host, port, user, root
	sameTarget := old.Adapter == "fnos" && old.SSHHost == host && old.SSHPort == port && old.SSHUser == user
	if sameTarget && !in.SSHClearHostKey {
		out.SSHHostKeySHA256 = old.SSHHostKeySHA256
	} else if sameTarget && in.SSHClearHostKey {
		// Explicit reset (e.g. NAS reinstalled): forget the pinned key so
		// the next connection TOFU-records the new one. Password is kept.
		out.SSHHostKeySHA256 = ""
	} else {
		// New target: forget the pinned host key (TOFU again) and never
		// silently reuse the saved password for a different host/user.
		out.SSHHostKeySHA256 = ""
	}
	switch {
	case in.SSHClear:
		out.SSHPassword, out.HasSSHPassword = nil, false
	case in.SSHPassword != "":
		if len(in.SSHPassword) > 4096 {
			return record{}, errors.New("SSH 密码不能超过 4096 字节")
		}
		ciphertext, err := a.store.encryptSSHPassword(out, in.SSHPassword)
		if err != nil {
			return record{}, err
		}
		out.SSHPassword, out.HasSSHPassword = ciphertext, true
	case old.HasSSHPassword && sameTarget:
		out.SSHPassword, out.HasSSHPassword = old.SSHPassword, true
	case old.HasSSHPassword && !sameTarget:
		return record{}, errors.New("SSH 主机/端口/用户名已变更，为防止已保存的 root 密码被发送到其他主机，请重新填写 SSH 密码")
	default:
		out.SSHPassword, out.HasSSHPassword = nil, false
	}
	return out, nil
}

func validComposeRoot(root string) bool {
	return strings.HasPrefix(root, "/") && root != "/" &&
		!strings.ContainsAny(root, "'\"$`;&|<>(){}\n\r\t\\*?~#") &&
		!strings.Contains(root, "..")
}

// validRemoteComposePath enforces the whitelist on a NAS-side path.
func validRemoteComposePath(root, p string) bool {
	if p != path.Clean(p) || !slices.Contains(composeFileNames, path.Base(p)) {
		return false
	}
	if strings.ContainsAny(p, "'\"$`;&|<>(){}\n\r\t\\*?~# ") {
		return false
	}
	dir := path.Dir(p)
	return dir == root || path.Dir(dir) == root
}

// shellQuote single-quotes one argument for POSIX sh.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

type cappedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	limit := c.limit
	if limit <= 0 {
		limit = composeMaxOutput
	}
	if room := limit - c.buf.Len(); room > 0 {
		if len(p) > room {
			c.buf.Write(p[:room])
			c.truncated = true
		} else {
			c.buf.Write(p)
		}
	} else if len(p) > 0 {
		c.truncated = true
	}
	return len(p), nil
}

// sshRunFunc runs one command on the NAS; replaceable in tests. maxOutput
// caps captured output (0 = composeMaxOutput); exceeding it is an error,
// never a silent truncation.
type sshRunFunc func(ctx context.Context, rec record, password, command string, stdin []byte, maxOutput int) (string, error)

// verifyHostKey implements TOFU pinning against the stored fingerprint.
func verifyHostKey(stored string, key ssh.PublicKey) (fingerprint string, err error) {
	fingerprint = ssh.FingerprintSHA256(key)
	if stored != "" && stored != fingerprint {
		return fingerprint, fmt.Errorf("SSH 主机密钥指纹已变化（已记录 %s，本次 %s），已拒绝连接；如确认是飞牛重装/换机，请确认不是中间人攻击后，在服务配置中勾选「清除已记录的主机指纹」保存，再重试", stored, fingerprint)
	}
	return fingerprint, nil
}

func (a *app) runSSH(ctx context.Context, rec record, password, command string, stdin []byte, maxOutput int) (string, error) {
	var seenFingerprint string
	config := &ssh.ClientConfig{
		User: rec.SSHUser,
		Auth: []ssh.AuthMethod{
			ssh.Password(password),
			ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = password
				}
				return answers, nil
			}),
		},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			fingerprint, err := verifyHostKey(rec.SSHHostKeySHA256, key)
			seenFingerprint = fingerprint
			return err
		},
		Timeout: 15 * time.Second,
	}
	addr := net.JoinHostPort(rec.SSHHost, strconv.Itoa(rec.SSHPort))
	dialer := net.Dialer{Timeout: 15 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return "", fmt.Errorf("SSH 连接 %s 失败：%w", addr, err)
	}
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	clientConn, chans, reqs, err := ssh.NewClientConn(conn, addr, config)
	_ = conn.SetDeadline(time.Time{})
	if err != nil {
		conn.Close()
		return "", fmt.Errorf("SSH 登录失败：%w", err)
	}
	client := ssh.NewClient(clientConn, chans, reqs)
	defer client.Close()
	if rec.SSHHostKeySHA256 == "" && seenFingerprint != "" {
		// TOFU: pin the first-seen host key.
		_ = a.store.update(func(st *state) error {
			if current, ok := st.Services[rec.ID]; ok && current.SSHHostKeySHA256 == "" &&
				current.SSHHost == rec.SSHHost && current.SSHPort == rec.SSHPort {
				current.SSHHostKeySHA256 = seenFingerprint
				st.Services[rec.ID] = current
			}
			return nil
		})
	}
	session, err := client.NewSession()
	if err != nil {
		return "", err
	}
	defer session.Close()
	if stdin != nil {
		session.Stdin = bytes.NewReader(stdin)
	}
	out := &cappedBuffer{limit: maxOutput}
	session.Stdout = out
	session.Stderr = out
	done := make(chan error, 1)
	go func() { done <- session.Run(command) }()
	select {
	case err := <-done:
		if err != nil {
			return out.buf.String(), fmt.Errorf("远程命令失败：%w", err)
		}
		if out.truncated {
			if maxOutput > composeMaxOutput {
				return "", errors.New("远程输出超过上限，已拒绝（不做截断处理）")
			}
			return out.buf.String() + "\n…输出已截断…\n", nil
		}
		return out.buf.String(), nil
	case <-ctx.Done():
		_ = session.Close()
		_ = client.Close()
		return out.buf.String(), errors.New("命令超时")
	}
}

type composeProject struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Path     string   `json:"path"`
	Dir      string   `json:"dir"`
	Services []string `json:"services"`
	Locked   []string `json:"locked_containers,omitempty"`
}

func composeID(p string) string { return base64.RawURLEncoding.EncodeToString([]byte(p)) }

var (
	composeNameLine    = regexp.MustCompile(`(?m)^name:\s*["']?([A-Za-z0-9._-]+)["']?\s*$`)
	composeServiceLine = regexp.MustCompile(`(?m)^ {2}([A-Za-z0-9._-]+):\s*$`)
)

func parseComposeMeta(content []byte, dir string) (string, []string) {
	name := strings.ToLower(path.Base(dir))
	if m := composeNameLine.FindSubmatch(content); m != nil {
		name = strings.ToLower(string(m[1]))
	}
	services := []string{}
	inServices := false
	for _, line := range strings.Split(string(content), "\n") {
		if strings.HasPrefix(line, "services:") {
			inServices = true
			continue
		}
		if inServices {
			if line != "" && !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
				break
			}
			if m := composeServiceLine.FindStringSubmatch(line); m != nil {
				services = append(services, m[1])
			}
		}
	}
	return name, services
}

// composeService resolves the fnOS service and its SSH password, or fails
// with a clear "configure SSH first" message.
func (a *app) composeService(w http.ResponseWriter, r *http.Request) (record, string, bool) {
	rec, ok := a.store.get(r.PathValue("id"))
	if !ok || rec.Adapter != "fnos" {
		fail(w, 404, "飞牛服务不存在")
		return record{}, "", false
	}
	if !rec.HasSSHPassword {
		fail(w, http.StatusForbidden, "尚未配置 SSH：请先在该飞牛服务的配置中填写 SSH 账号和密码（通常为 root），LanDeck 将通过 SSH 管理 Docker Compose")
		return record{}, "", false
	}
	password, err := a.store.decryptSSHPassword(rec)
	if err != nil {
		fail(w, 500, "无法读取已保存的 SSH 密码，请在服务配置中重新填写")
		return record{}, "", false
	}
	if rec.SSHComposeRoot == "" {
		rec.SSHComposeRoot = defaultComposeRoot
	}
	return rec, password, true
}

func (a *app) composeProjectFromID(w http.ResponseWriter, rec record, id string) (composeProject, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(id)
	if err != nil || !validRemoteComposePath(rec.SSHComposeRoot, string(raw)) {
		fail(w, 400, "项目路径不在允许的 Compose 根目录内，或不是 compose 文件")
		return composeProject{}, false
	}
	p := string(raw)
	return composeProject{ID: id, Name: strings.ToLower(path.Base(path.Dir(p))), Path: p, Dir: path.Dir(p)}, true
}

func (a *app) discoverCompose(ctx context.Context, rec record, password string) ([]composeProject, error) {
	names := make([]string, len(composeFileNames))
	for i, name := range composeFileNames {
		names[i] = "-name " + shellQuote(name)
	}
	cmd := "find " + shellQuote(rec.SSHComposeRoot) + " -maxdepth 2 -type f \\( " +
		strings.Join(names, " -o ") + " \\) -print 2>/dev/null | sort"
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	out, err := a.sshRun(ctx, rec, password, cmd, nil, 0)
	if err != nil {
		return nil, err
	}
	byDir := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		p := strings.TrimSpace(line)
		if p == "" || !validRemoteComposePath(rec.SSHComposeRoot, p) {
			continue
		}
		dir := path.Dir(p)
		// Prefer docker-compose.yaml over compose.yml within a directory.
		if existing, ok := byDir[dir]; !ok ||
			slices.Index(composeFileNames, path.Base(p)) < slices.Index(composeFileNames, path.Base(existing)) {
			byDir[dir] = p
		}
	}
	projects := []composeProject{}
	for dir, p := range byDir {
		projects = append(projects, composeProject{
			ID: composeID(p), Name: strings.ToLower(path.Base(dir)), Path: p, Dir: dir, Services: []string{},
		})
	}
	sort.Slice(projects, func(i, j int) bool { return projects[i].Path < projects[j].Path })
	// Fill name/services from file contents (best effort).
	for i := range projects {
		if content, err := a.readRemoteCompose(ctx, rec, password, projects[i].Path); err == nil {
			projects[i].Name, projects[i].Services = parseComposeMeta(content, projects[i].Dir)
		}
	}
	return projects, nil
}

func (a *app) readRemoteCompose(ctx context.Context, rec record, password, p string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	out, err := a.sshRun(ctx, rec, password, "cat -- "+shellQuote(p), nil, composeMaxFileSize)
	if err != nil {
		return nil, err
	}
	if len(out) > composeMaxFileSize {
		return nil, errors.New("compose 文件超过 1MB 上限，已拒绝编辑（不做截断）")
	}
	return []byte(out), nil
}

func (a *app) lockedContainers(ctx context.Context, rec record, password string, proj composeProject) ([]string, bool) {
	lockIDs := a.store.fnosLockedContainerIDs()
	if len(lockIDs) == 0 {
		return nil, true
	}
	if !composeNameOK.MatchString(proj.Name) {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := "docker ps -a --filter " + shellQuote("label=com.docker.compose.project="+proj.Name) +
		" --format " + shellQuote("{{.ID}} {{.Names}}")
	out, err := a.sshRun(ctx, rec, password, cmd, nil, 0)
	if err != nil {
		return nil, false
	}
	locked := []string{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		id, name, found := strings.Cut(strings.TrimSpace(line), " ")
		if !found {
			continue
		}
		for _, lockID := range lockIDs {
			if strings.HasPrefix(lockID, id) || strings.HasPrefix(id, lockID) {
				locked = append(locked, name)
			}
		}
	}
	return locked, true
}

func (s *store) fnosLockedContainerIDs() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ids := []string{}
	for key, locked := range s.state.Locks {
		if locked && strings.HasPrefix(key, "v2/fnos/") {
			if _, rest, found := strings.Cut(key, "/docker/"); found {
				ids = append(ids, rest)
			}
		}
	}
	return ids
}

var composeBusyMu sync.Mutex
var composeBusy = map[string]bool{}

func composeAcquire(key string) bool {
	composeBusyMu.Lock()
	defer composeBusyMu.Unlock()
	if composeBusy[key] {
		return false
	}
	composeBusy[key] = true
	return true
}

func composeRelease(key string) {
	composeBusyMu.Lock()
	delete(composeBusy, key)
	composeBusyMu.Unlock()
}

func (a *app) listComposeProjects(w http.ResponseWriter, r *http.Request) {
	rec, password, ok := a.composeService(w, r)
	if !ok {
		return
	}
	projects, err := a.discoverCompose(r.Context(), rec, password)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	for i := range projects {
		if locked, known := a.lockedContainers(r.Context(), rec, password, projects[i]); known {
			projects[i].Locked = locked
		}
	}
	send(w, 200, map[string]any{"enabled": true, "root": rec.SSHComposeRoot, "projects": projects})
}

func (a *app) readComposeFile(w http.ResponseWriter, r *http.Request) {
	rec, password, ok := a.composeService(w, r)
	if !ok {
		return
	}
	proj, ok := a.composeProjectFromID(w, rec, r.URL.Query().Get("project"))
	if !ok {
		return
	}
	content, err := a.readRemoteCompose(r.Context(), rec, password, proj.Path)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	proj.Name, proj.Services = parseComposeMeta(content, proj.Dir)
	send(w, 200, map[string]any{"project": proj, "content": string(content)})
}

func decodeCompose(w http.ResponseWriter, r *http.Request, value any) bool {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || kind != "application/json" {
		fail(w, 415, "请提交 JSON 数据")
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, composeMaxFileSize+64<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(w, 400, "请求数据格式无效")
		return false
	}
	return true
}

type composeSaveInput struct {
	Project string `json:"project"`
	Content string `json:"content"`
}

func (a *app) saveComposeFile(w http.ResponseWriter, r *http.Request) {
	rec, password, ok := a.composeService(w, r)
	if !ok {
		return
	}
	var in composeSaveInput
	if !decodeCompose(w, r, &in) {
		return
	}
	if len(in.Content) > composeMaxFileSize {
		fail(w, 413, "compose 文件过大")
		return
	}
	proj, ok := a.composeProjectFromID(w, rec, in.Project)
	if !ok {
		return
	}
	key := rec.ID + "\x00" + proj.Path
	if !composeAcquire(key) {
		fail(w, 409, "该项目有操作正在进行")
		return
	}
	defer composeRelease(key)
	if content, err := a.readRemoteCompose(r.Context(), rec, password, proj.Path); err == nil {
		proj.Name, _ = parseComposeMeta(content, proj.Dir)
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Action: "compose-save", Target: "compose/" + proj.Name, Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	finish := func(result string, status int, payload any) {
		if err := a.store.completeAudit(entry.ID, result); err != nil {
			fail(w, 500, "请求已处理，但审计结果保存失败，请先刷新确认状态")
			return
		}
		send(w, status, payload)
	}
	tmp := proj.Dir + "/.landeck-compose-check.yaml"
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	// Write candidate to a temp file in the project dir, validate it there
	// (relative paths/.env resolve as for the real file), and only then
	// back up + replace. Any failure leaves the original untouched.
	if _, err := a.sshRun(ctx, rec, password, "umask 077; cat > "+shellQuote(tmp), []byte(in.Content), 0); err != nil {
		finish("写入校验临时文件失败", 502, map[string]string{"error": err.Error()})
		return
	}
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = a.sshRun(cleanupCtx, rec, password, "rm -f -- "+shellQuote(tmp), nil, 0)
	}()
	validate := "docker compose --project-directory " + shellQuote(proj.Dir) +
		" -f " + shellQuote(tmp) + " config -q"
	out, err := a.sshRun(ctx, rec, password, validate, nil, 0)
	if err != nil {
		finish("校验失败，未保存", 422, map[string]any{
			"error": "compose 校验失败，未保存", "output": strings.TrimSpace(out)})
		return
	}
	replace := "cp -p -- " + shellQuote(proj.Path) + " " + shellQuote(proj.Path+".bak") +
		" && cp -p -- " + shellQuote(proj.Path) + " " + shellQuote(proj.Path+".landeck-new") +
		" && cat " + shellQuote(tmp) + " > " + shellQuote(proj.Path+".landeck-new") +
		" && mv -- " + shellQuote(proj.Path+".landeck-new") + " " + shellQuote(proj.Path)
	out, err = a.sshRun(ctx, rec, password, replace, nil, 0)
	if err != nil {
		finish("保存失败", 502, map[string]any{"error": err.Error(), "output": strings.TrimSpace(out)})
		return
	}
	finish("已保存（校验通过，旧版备份为 .bak）", 200, map[string]any{"saved": true, "output": strings.TrimSpace(out)})
}

type composeRunInput struct {
	Project   string `json:"project"`
	Confirmed bool   `json:"confirmed"`
}

func composeCommand(proj composeProject, args ...string) string {
	parts := []string{"docker", "compose", "--project-directory", shellQuote(proj.Dir), "-f", shellQuote(proj.Path)}
	return strings.Join(append(parts, args...), " ")
}

func (a *app) runCompose(action string, timeout time.Duration, args ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		rec, password, ok := a.composeService(w, r)
		if !ok {
			return
		}
		var in composeRunInput
		if !decodeCompose(w, r, &in) {
			return
		}
		proj, ok := a.composeProjectFromID(w, rec, in.Project)
		if !ok {
			return
		}
		if content, err := a.readRemoteCompose(r.Context(), rec, password, proj.Path); err == nil {
			proj.Name, _ = parseComposeMeta(content, proj.Dir)
		}
		locked, known := a.lockedContainers(r.Context(), rec, password, proj)
		if !in.Confirmed && (len(locked) > 0 || !known && len(a.store.fnosLockedContainerIDs()) > 0) {
			msg := "该项目包含核心锁定容器，部署可能重启它们，请二次确认"
			if len(locked) > 0 {
				msg = "该项目包含核心锁定容器（" + strings.Join(locked, "、") + "），部署可能重启它们，请二次确认"
			} else if !known {
				msg = "无法确认该项目是否包含核心锁定容器，部署可能重启锁定容器，请二次确认"
			}
			send(w, 409, map[string]any{"error": msg, "locked_containers": locked, "needs_confirmation": true})
			return
		}
		key := rec.ID + "\x00" + proj.Path
		if !composeAcquire(key) {
			fail(w, 409, "该项目有操作正在进行")
			return
		}
		defer composeRelease(key)
		entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
			Action: "compose-" + action, Target: "compose/" + proj.Name, Result: "发起"}
		if err := a.store.addAudit(entry); err != nil {
			internal(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		out, err := a.sshRun(ctx, rec, password, composeCommand(proj, args...), nil, 0)
		result, status := "成功", 200
		if err != nil {
			result, status = action+" 失败："+err.Error(), 502
		}
		if auditErr := a.store.completeAudit(entry.ID, result); auditErr != nil {
			fail(w, 500, "请求已处理，但审计结果保存失败，请先刷新确认状态")
			return
		}
		send(w, status, map[string]any{"ok": err == nil, "output": out,
			"error": map[bool]string{true: "", false: result}[err == nil]})
	}
}

func (a *app) composePS(w http.ResponseWriter, r *http.Request) {
	rec, password, ok := a.composeService(w, r)
	if !ok {
		return
	}
	proj, ok := a.composeProjectFromID(w, rec, r.URL.Query().Get("project"))
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	out, err := a.sshRun(ctx, rec, password, composeCommand(proj, "ps"), nil, 0)
	if err != nil {
		send(w, 502, map[string]any{"ok": false, "output": out, "error": err.Error()})
		return
	}
	send(w, 200, map[string]any{"ok": true, "output": out})
}
