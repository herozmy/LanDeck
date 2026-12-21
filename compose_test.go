package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

const composeContent = "name: myapp\nservices:\n  web:\n    image: nginx:alpine\n"

func composeFixture(t *testing.T) (*app, record) {
	t.Helper()
	app, _ := testApp(t)
	rec := record{Service: Service{
		ID: "nas-1", Name: "飞牛", Adapter: "fnos", URL: "http://10.0.0.2:5666",
		AuthMode: "password", HasCredential: true,
		SSHHost: "10.0.0.2", SSHPort: 22, SSHUser: "root",
		SSHComposeRoot: "/vol1/1000/appdata", HasSSHPassword: true,
	}}
	ciphertext, err := app.store.encryptSSHPassword(rec, "root-secret")
	if err != nil {
		t.Fatal(err)
	}
	rec.SSHPassword = ciphertext
	if err := app.store.update(func(st *state) error {
		st.Services[rec.ID] = rec
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return app, rec
}

func TestComposeRequiresSSHConfig(t *testing.T) {
	app, rec := composeFixture(t)
	rec.HasSSHPassword = false
	rec.SSHPassword = nil
	_ = app.store.update(func(st *state) error { st.Services[rec.ID] = rec; return nil })
	res := request(t, app.routes(nil), "GET", "/api/services/nas-1/compose/projects", nil, 403)
	if !strings.Contains(res.Body.String(), "尚未配置 SSH") {
		t.Fatalf("expected SSH hint: %s", res.Body.String())
	}
}

func TestSSHPasswordEncryptedAndNotEchoed(t *testing.T) {
	app, dir := testApp(t)
	h := app.routes(nil)
	res := request(t, h, "POST", "/api/services", map[string]any{
		"name": "飞牛", "url": "http://10.0.0.2:5666", "probe_type": "http",
		"adapter_type": "fnos", "auth_mode": "password",
		"username": "admin", "password": "nas-pass",
		"ssh_user": "root", "ssh_password": "root-secret",
	}, 201)
	body := res.Body.String()
	if strings.Contains(body, "root-secret") || !strings.Contains(body, `"has_ssh_password":true`) ||
		!strings.Contains(body, `"ssh_host":"10.0.0.2"`) || !strings.Contains(body, `"ssh_port":22`) ||
		!strings.Contains(body, `"ssh_compose_root":"/vol1/1000/appdata"`) {
		t.Fatalf("create response: %s", body)
	}
	state, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil || strings.Contains(string(state), "root-secret") {
		t.Fatalf("state leaks ssh password: %v", err)
	}
	// Edit with empty ssh_password keeps it; changing host without password is refused.
	created := readJSON[Service](t, res)
	edit := map[string]any{
		"name": "飞牛", "url": "http://10.0.0.2:5666", "probe_type": "http",
		"adapter_type": "fnos", "auth_mode": "password",
	}
	request(t, h, "PUT", "/api/services/"+created.ID, edit, 200)
	rec, _ := app.store.get(created.ID)
	if !rec.HasSSHPassword {
		t.Fatal("ssh password dropped on empty edit")
	}
	edit["ssh_host"] = "10.0.0.99"
	request(t, h, "PUT", "/api/services/"+created.ID, edit, 400)
}

func TestComposePathWhitelistAndQuoting(t *testing.T) {
	root := "/vol1/1000/appdata"
	for _, p := range []string{
		"/vol1/1000/appdata/myapp/docker-compose.yaml",
		"/vol1/1000/appdata/docker-compose.yml",
		"/vol1/1000/appdata/macvlan/compose.yaml",
	} {
		if !validRemoteComposePath(root, p) {
			t.Fatalf("should allow %s", p)
		}
	}
	for _, p := range []string{
		"/vol1/1000/appdata/../docker-compose.yaml",
		"/vol1/1000/appdata/myapp/secret.txt",
		"/vol1/1000/appdata/myapp/sub/docker-compose.yaml",
		"/etc/docker-compose.yaml",
		"/vol1/1000/appdata/my app/docker-compose.yaml",
		"/vol1/1000/appdata/$(reboot)/docker-compose.yaml",
		"/vol1/1000/appdata/myapp/docker-compose.yaml;reboot",
	} {
		if validRemoteComposePath(root, p) {
			t.Fatalf("should reject %s", p)
		}
	}
	if got := shellQuote("a'b"); got != `'a'\''b'` {
		t.Fatalf("shellQuote: %s", got)
	}
	proj := composeProject{Dir: "/vol1/1000/appdata/myapp", Path: "/vol1/1000/appdata/myapp/docker-compose.yaml"}
	cmd := composeCommand(proj, "up", "-d")
	if cmd != "docker compose --project-directory '/vol1/1000/appdata/myapp' -f '/vol1/1000/appdata/myapp/docker-compose.yaml' up -d" {
		t.Fatalf("command: %s", cmd)
	}
}

func TestHostKeyTOFU(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ssh.NewPublicKey(priv.Public())
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := verifyHostKey("", pub)
	if err != nil || !strings.HasPrefix(fingerprint, "SHA256:") {
		t.Fatalf("tofu: %s %v", fingerprint, err)
	}
	if _, err := verifyHostKey(fingerprint, pub); err != nil {
		t.Fatalf("same key rejected: %v", err)
	}
	if _, err := verifyHostKey("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", pub); err == nil ||
		!strings.Contains(err.Error(), "指纹已变化") {
		t.Fatalf("mismatch not rejected: %v", err)
	}
}

func TestComposeDiscoverReadSavePullUpOverSSH(t *testing.T) {
	app, _ := composeFixture(t)
	h := app.routes(nil)
	var commands []string
	var savedStdin string
	validateFails := false
	app.sshRun = func(_ context.Context, rec record, password, command string, stdin []byte, maxOutput int) (string, error) {
		if password != "root-secret" {
			t.Fatalf("wrong ssh password %q", password)
		}
		commands = append(commands, command)
		switch {
		case strings.HasPrefix(command, "find "):
			return "/vol1/1000/appdata/myapp/docker-compose.yaml\n/vol1/1000/appdata/evil/../../etc/docker-compose.yaml\n", nil
		case strings.HasPrefix(command, "cat -- "):
			return composeContent, nil
		case strings.Contains(command, "cat > "):
			savedStdin = string(stdin)
			return "", nil
		case strings.Contains(command, "config -q"):
			if validateFails {
				return "yaml error", errors.New("exit status 1")
			}
			return "", nil
		case strings.Contains(command, "docker ps"):
			return "abc123def456 web-1\n", nil
		default:
			return "done", nil
		}
	}
	res := request(t, h, "GET", "/api/services/nas-1/compose/projects", nil, 200)
	list := readJSON[struct {
		Projects []composeProject `json:"projects"`
	}](t, res)
	if len(list.Projects) != 1 || list.Projects[0].Name != "myapp" ||
		len(list.Projects[0].Services) != 1 {
		t.Fatalf("projects: %+v", list.Projects)
	}
	id := list.Projects[0].ID
	// Save with validation failure: no replace command issued.
	validateFails = true
	request(t, h, "PUT", "/api/services/nas-1/compose/file",
		map[string]any{"project": id, "content": "bad: ["}, 422)
	for _, cmd := range commands {
		if strings.Contains(cmd, ".bak") {
			t.Fatalf("replace ran despite validation failure: %s", cmd)
		}
	}
	// Save success: stdin carried content, backup+replace ran, audit recorded.
	validateFails = false
	request(t, h, "PUT", "/api/services/nas-1/compose/file",
		map[string]any{"project": id, "content": "services:\n  web:\n    image: nginx:1.27\n"}, 200)
	if !strings.Contains(savedStdin, "nginx:1.27") {
		t.Fatalf("stdin: %q", savedStdin)
	}
	joined := strings.Join(commands, "\n")
	if !strings.Contains(joined, "docker-compose.yaml.bak") {
		t.Fatalf("no backup command:\n%s", joined)
	}
	// Pull/up argument construction.
	request(t, h, "POST", "/api/services/nas-1/compose/pull", map[string]any{"project": id}, 200)
	request(t, h, "POST", "/api/services/nas-1/compose/up", map[string]any{"project": id}, 200)
	joined = strings.Join(commands, "\n")
	if !strings.Contains(joined, "docker-compose.yaml' pull") ||
		!strings.Contains(joined, "docker-compose.yaml' up -d") {
		t.Fatalf("pull/up commands:\n%s", joined)
	}
	// Core-locked container in project requires confirmation.
	rec, _ := app.store.get("nas-1")
	_ = app.store.update(func(st *state) error {
		st.Locks[fnosLockKey(rec, "abc123def456")] = true
		return nil
	})
	res = request(t, h, "POST", "/api/services/nas-1/compose/up", map[string]any{"project": id}, 409)
	if !strings.Contains(res.Body.String(), "核心锁定") {
		t.Fatalf("lock warning: %s", res.Body.String())
	}
	request(t, h, "POST", "/api/services/nas-1/compose/up",
		map[string]any{"project": id, "confirmed": true}, 200)
	audits := app.store.state.Audit
	found := map[string]bool{}
	for _, a := range audits {
		found[a.Action] = true
		if a.Target != "compose/myapp" {
			t.Fatalf("audit target: %+v", a)
		}
	}
	for _, action := range []string{"compose-save", "compose-pull", "compose-up"} {
		if !found[action] {
			t.Fatalf("missing audit %s: %+v", action, audits)
		}
	}
}

func TestSSHClearHostKeySameTarget(t *testing.T) {
	app, rec := composeFixture(t)
	rec.SSHHostKeySHA256 = "SHA256:oldfingerprint"
	_ = app.store.update(func(st *state) error { st.Services[rec.ID] = rec; return nil })
	h := app.routes(nil)
	edit := map[string]any{
		"name": "飞牛", "url": "http://10.0.0.2:5666", "probe_type": "http",
		"adapter_type": "fnos", "auth_mode": "password",
		"ssh_host": "10.0.0.2", "ssh_port": 22, "ssh_user": "root",
	}
	// Same target without explicit clear keeps the pinned fingerprint.
	request(t, h, "PUT", "/api/services/nas-1", edit, 200)
	got, _ := app.store.get("nas-1")
	if got.SSHHostKeySHA256 != "SHA256:oldfingerprint" || !got.HasSSHPassword {
		t.Fatalf("fingerprint/password not kept: %+v", got.Service)
	}
	// Explicit clear forgets the fingerprint, keeps the password, audits.
	edit["ssh_clear_host_key"] = true
	request(t, h, "PUT", "/api/services/nas-1", edit, 200)
	got, _ = app.store.get("nas-1")
	if got.SSHHostKeySHA256 != "" || !got.HasSSHPassword {
		t.Fatalf("fingerprint not cleared or password lost: %+v", got.Service)
	}
	found := false
	for _, entry := range app.store.state.Audit {
		if entry.Action == "ssh-clear-host-key" {
			found = true
		}
	}
	if !found {
		t.Fatal("clear host key not audited")
	}
}

func TestComposeFileSizeBoundaries(t *testing.T) {
	// cappedBuffer: exactly at limit is intact, one byte over is flagged.
	buf := &cappedBuffer{limit: composeMaxFileSize}
	chunk := make([]byte, 64<<10)
	for written := 0; written < composeMaxFileSize; written += len(chunk) {
		if _, err := buf.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if buf.truncated || buf.buf.Len() != composeMaxFileSize {
		t.Fatalf("exact limit: truncated=%v len=%d", buf.truncated, buf.buf.Len())
	}
	if _, err := buf.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	if !buf.truncated || buf.buf.Len() != composeMaxFileSize {
		t.Fatalf("over limit: truncated=%v len=%d", buf.truncated, buf.buf.Len())
	}
	// readRemoteCompose: >256KB up to 1MB returns complete content;
	// over 1MB is an explicit error, never truncated content.
	app, rec := composeFixture(t)
	big := strings.Repeat("#", 512<<10) + "\n"
	app.sshRun = func(_ context.Context, _ record, _, _ string, _ []byte, maxOutput int) (string, error) {
		if maxOutput != composeMaxFileSize {
			t.Fatalf("read limit = %d, want %d", maxOutput, composeMaxFileSize)
		}
		return big, nil
	}
	content, err := app.readRemoteCompose(context.Background(), rec, "root-secret",
		"/vol1/1000/appdata/myapp/docker-compose.yaml")
	if err != nil || string(content) != big {
		t.Fatalf("512KB read: err=%v len=%d", err, len(content))
	}
	app.sshRun = func(_ context.Context, _ record, _, _ string, _ []byte, _ int) (string, error) {
		return strings.Repeat("#", composeMaxFileSize+1), nil
	}
	if _, err := app.readRemoteCompose(context.Background(), rec, "root-secret",
		"/vol1/1000/appdata/myapp/docker-compose.yaml"); err == nil ||
		!strings.Contains(err.Error(), "拒绝") {
		t.Fatalf("over 1MB not refused: %v", err)
	}
}
