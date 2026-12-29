package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/fstest"
	"time"
)

func TestCompareVersions(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"1.2.3", "1.2.3", 0}, {"v1.2.3", "1.2.3", 0}, {"1.2.3", "v1.2.3", 0},
		{"0.0.14", "0.0.13", 1}, {"1.10.0", "1.9.99", 1}, {"2.0.0", "1.99.99", 1},
		{"1.2.3", "1.2.4", -1}, {"v0.9.9", "v1.0.0", -1}, {"0.0.0", "0.0.0", 0},
	} {
		if got := compareVersions(tc.a, tc.b); got != tc.want {
			t.Errorf("compareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
	for _, version := range []string{"", "1.2", "1.2.3.4", "1.-2.3", "1.2.3-rc1", "1.2.18446744073709551616", "1.+2.3"} {
		if _, ok := versionParts(version); ok {
			t.Errorf("accepted invalid version %q", version)
		}
	}
}

// Use real TLS when allowed, matching the existing sandbox-safe adapter tests.
func newUpdateTestServer(t *testing.T, a *app, handler http.HandlerFunc) string {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	var base string
	if err != nil {
		if !errors.Is(err, os.ErrPermission) {
			t.Fatal(err)
		}
		t.Logf("loopback unavailable, using in-process HTTP transport: %v", err)
		base, a.updater.client = "https://updates.invalid", mockHTTP(handler)
	} else {
		_ = listener.Close()
		server := httptest.NewTLSServer(handler)
		t.Cleanup(server.Close)
		base, a.updater.client = server.URL, server.Client()
	}
	parsed, _ := url.Parse(base)
	a.updater.apiBase, a.updater.repo = base, "owner/repo"
	a.updater.allowedHosts = map[string]bool{parsed.Host: true}
	return base
}

func updateTestBinary(version string) []byte {
	return []byte("#!/bin/sh\n[ \"$1\" = \"-version\" ] || exit 1\nprintf '" + version + "\\n'\n")
}

func serveUpdateFixture(t *testing.T, a *app, contents []byte, checksum string) *githubRelease {
	t.Helper()
	a.version = "1.2.3"
	name := fmt.Sprintf("landeck-v1.2.4-%s-%s", runtime.GOOS, runtime.GOARCH)
	if checksum == "" {
		sum := sha256.Sum256(contents)
		checksum = hex.EncodeToString(sum[:])
	}
	release := &githubRelease{Tag: "v1.2.4", Notes: "更新说明\n<script>不执行</script>", PublishedAt: "2026-12-29T12:00:00Z"}
	base := newUpdateTestServer(t, a, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/owner/repo/releases/latest":
			send(w, 200, release)
		case "/sums":
			fmt.Fprintf(w, "%s  %s\n", checksum, name)
		case "/binary":
			_, _ = w.Write(contents)
		default:
			http.NotFound(w, r)
		}
	})
	release.URL = base + "/release"
	release.Assets = []releaseAsset{{Name: name, Size: int64(len(contents)), URL: base + "/binary"},
		{Name: "SHA256SUMS.txt", Size: 200, URL: base + "/sums"}}
	return release
}

func waitUpdateRestart(t *testing.T, a *app) *RestartRequest {
	t.Helper()
	select {
	case restart := <-a.restart:
		return restart
	case <-time.After(time.Second):
		t.Fatal("no restart request")
		return nil
	}
}

func assertNoUpdateInstalled(t *testing.T, a *app, dir string) {
	t.Helper()
	files, err := os.ReadDir(filepath.Join(dir, "updates"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if len(files) != 0 || len(a.store.state.Audit) != 0 || len(a.restart) != 0 {
		t.Fatalf("failed operation left files=%v, audit=%v, restarts=%d", files, a.store.state.Audit, len(a.restart))
	}
}

func TestUpdateCheckAndInstall(t *testing.T) {
	t.Setenv("LANDECK_HOT_UPDATED", "")
	a, dir := testApp(t)
	contents := updateTestBinary("1.2.4")
	serveUpdateFixture(t, a, contents, "")
	h := a.routes(nil)
	info := readJSON[updateInfo](t, request(t, h, "GET", "/api/update/check", nil, 200))
	if !info.HasUpdate || !info.Supported || info.LatestVersion != "1.2.4" || info.CurrentVersion != "1.2.3" ||
		info.HotUpdated || info.ImageVersion != "1.2.3" || info.AssetSize != int64(len(contents)) || info.Notes == "" || info.ReleaseURL == "" {
		t.Fatalf("update check = %+v", info)
	}
	res := readJSON[map[string]any](t, request(t, h, "POST", "/api/update/apply", map[string]bool{"confirmed": true}, 200))
	if res["version"] != "1.2.4" || res["ok"] != true || res["restarting"] != true {
		t.Fatal(res)
	}
	restart := waitUpdateRestart(t, a)
	path := filepath.Join(dir, "updates", "landeck")
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, contents) || restart.Path != path {
		t.Fatalf("installed binary: path=%s, error=%v", restart.Path, err)
	}
	stat, _ := os.Stat(path)
	if stat.Mode().Perm() != 0755 {
		t.Fatalf("mode = %v", stat.Mode())
	}
	metaBytes, err := os.ReadFile(filepath.Join(dir, "updates", "meta.json"))
	var meta updateMeta
	if err != nil || json.Unmarshal(metaBytes, &meta) != nil || meta.Version != "1.2.4" || meta.Tag != "v1.2.4" ||
		meta.OS != runtime.GOOS || meta.Arch != runtime.GOARCH || meta.UpdatedAt.IsZero() {
		t.Fatalf("meta = %s, error=%v", metaBytes, err)
	}
	if sum, err := hashUpdateFile(path); err != nil || sum != meta.SHA256 {
		t.Fatalf("installed checksum = %s, %v", sum, err)
	}
	if !slices.Contains(restart.Env, "LANDECK_HOT_UPDATED=1") || !slices.Contains(restart.Env, "LANDECK_IMAGE_VERSION=1.2.3") ||
		!slices.ContainsFunc(restart.Env, func(v string) bool { return strings.HasPrefix(v, "LANDECK_IMAGE_BIN=/") }) {
		t.Fatal("missing restart identity")
	}
	if len(a.store.state.Audit) != 1 || a.store.state.Audit[0].Action != "update_apply" {
		t.Fatal(a.store.state.Audit)
	}
	files, _ := os.ReadDir(filepath.Join(dir, "updates"))
	if len(files) != 2 {
		t.Fatalf("temporary files not cleaned: %v", files)
	}
	request(t, h, "POST", "/api/update/apply", map[string]bool{"confirmed": true}, 409)
	request(t, h, "POST", "/api/update/rollback", map[string]bool{"confirmed": true}, 409)
}

func TestUpdateRejectsChecksumAndUnusableBinaries(t *testing.T) {
	for _, tc := range []struct {
		name, checksum, contains string
		binary                   []byte
	}{
		{"checksum mismatch", strings.Repeat("0", 64), "SHA-256", updateTestBinary("1.2.4")},
		{"wrong version", "", "版本号", updateTestBinary("1.2.5")},
		{"invalid executable", "", "自检失败", []byte("not an executable")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, dir := testApp(t)
			serveUpdateFixture(t, a, tc.binary, tc.checksum)
			res := request(t, a.routes(nil), "POST", "/api/update/apply", map[string]bool{"confirmed": true}, 502)
			if !strings.Contains(res.Body.String(), tc.contains) {
				t.Fatal(res.Body.String())
			}
			assertNoUpdateInstalled(t, a, dir)
			if !a.updateMu.TryLock() {
				t.Fatal("failed update did not release mutex")
			}
			a.updateMu.Unlock()
		})
	}
}

func TestUpdateConfirmationAndConcurrency(t *testing.T) {
	a, dir := testApp(t)
	serveUpdateFixture(t, a, updateTestBinary("1.2.4"), "")
	h := a.routes(nil)
	for _, path := range []string{"/api/update/apply", "/api/update/rollback"} {
		for _, body := range []any{nil, map[string]bool{}, map[string]bool{"confirmed": false}, map[string]any{"confirmed": true, "url": "https://evil.invalid"}} {
			request(t, h, "POST", path, body, 400)
		}
	}
	a.updateMu.Lock()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		req := httptest.NewRequest("POST", "/api/update/apply", strings.NewReader(`{"confirmed":true}`))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		done <- w
	}()
	select {
	case res := <-done:
		if res.Code != 409 {
			t.Fatal(res.Code, res.Body.String())
		}
	case <-time.After(time.Second):
		t.Fatal("concurrent update was not rejected immediately")
	}
	a.updateMu.Unlock()
	assertNoUpdateInstalled(t, a, dir)
}

func TestUpdateURLPolicyAndRedirects(t *testing.T) {
	a, _ := testApp(t)
	u := a.updater
	for _, raw := range []string{"http://github.com/a", "https://127.0.0.1/a", "https://github.com.evil.invalid/a",
		"https://evilgithub.com/a", "https://github.com:8080/a", "https://user:secret@github.com/a", "file:///etc/passwd",
		"https://github.com/a#fragment", "//github.com/a", "https://github.com./a"} {
		if err := u.validateURL(raw); err == nil {
			t.Errorf("accepted unsafe URL %q", raw)
		}
	}
	for host := range u.allowedHosts {
		if err := u.validateURL("https://" + host + "/asset"); err != nil {
			t.Error(err)
		}
	}
	var reached atomic.Int32
	base := newUpdateTestServer(t, a, func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, r.URL.Query().Get("to"), http.StatusFound)
			return
		}
		_, _ = io.WriteString(w, "ok")
	})
	for _, target := range []string{"http://github.com/asset", "https://127.0.0.1/private", "https://evil.invalid/leak?token=private"} {
		reached.Store(0)
		err := u.get(context.Background(), base+"/redirect?to="+url.QueryEscape(target), io.Discard, 100)
		if err == nil || reached.Load() != 1 || strings.Contains(err.Error(), "token=private") {
			t.Fatalf("redirect to %s: reached=%d, error=%v", target, reached.Load(), err)
		}
	}
	var out bytes.Buffer
	if err := u.get(context.Background(), base+"/redirect?to="+url.QueryEscape(base+"/ok"), &out, 100); err != nil || out.String() != "ok" {
		t.Fatalf("safe redirect: body=%q, error=%v", out.String(), err)
	}
}

func TestUpdateCheckUnsupportedAndNoUpdate(t *testing.T) {
	a, dir := testApp(t)
	release := serveUpdateFixture(t, a, updateTestBinary("1.2.4"), "")
	a.version = "1.2.4"
	info := readJSON[updateInfo](t, request(t, a.routes(nil), "GET", "/api/update/check", nil, 200))
	if info.HasUpdate || !info.Supported {
		t.Fatal(info)
	}
	request(t, a.routes(nil), "POST", "/api/update/apply", map[string]bool{"confirmed": true}, 409)
	a.version = "1.2.3"
	release.Assets[0].URL = "http://127.0.0.1/private"
	info = readJSON[updateInfo](t, request(t, a.routes(nil), "GET", "/api/update/check", nil, 200))
	if info.Supported || !info.HasUpdate || info.UnsupportedReason == "" {
		t.Fatal(info)
	}
	request(t, a.routes(nil), "POST", "/api/update/apply", map[string]bool{"confirmed": true}, 400)
	release.Assets = nil
	info = readJSON[updateInfo](t, request(t, a.routes(nil), "GET", "/api/update/check", nil, 200))
	if info.Supported || !strings.Contains(info.UnsupportedReason, "缺少") {
		t.Fatal(info)
	}
	assertNoUpdateInstalled(t, a, dir)
}

func TestUpdateDownloadLimitsAndCheckTimeout(t *testing.T) {
	a, _ := testApp(t)
	var reached atomic.Int32
	a.updater.client = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		reached.Add(1)
		deadline, ok := req.Context().Deadline()
		if !ok || time.Until(deadline) > 15*time.Second {
			t.Error("release check is missing its 15-second deadline")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("123456")), ContentLength: 6, Request: req}, nil
	})}
	if _, err := a.updater.latest(context.Background()); err == nil {
		t.Fatal("invalid release response accepted")
	}
	if reached.Load() != 1 {
		t.Fatal(reached.Load())
	}
	for _, knownLength := range []bool{true, false} {
		a.updater.client = mockHTTP(func(w http.ResponseWriter, r *http.Request) {
			if knownLength {
				w.Header().Set("Content-Length", "6")
			}
			_, _ = io.WriteString(w, "123456")
		})
		if err := a.updater.get(context.Background(), "https://github.com/asset", io.Discard, 5); err == nil {
			t.Fatal("oversized download accepted")
		}
	}
}

func writePersistedUpdate(t *testing.T, dir, version string) updateMeta {
	t.Helper()
	dir = filepath.Join(dir, "updates")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	contents := updateTestBinary(version)
	sum := sha256.Sum256(contents)
	meta := updateMeta{Version: version, Tag: "v" + version, SHA256: hex.EncodeToString(sum[:]), OS: runtime.GOOS, Arch: runtime.GOARCH, UpdatedAt: time.Now().UTC()}
	data, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(dir, "landeck"), contents, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	return meta
}

func TestUpdatedBinaryVersionDecisionAndFallback(t *testing.T) {
	t.Setenv("LANDECK_HOT_UPDATED", "")
	for _, version := range []string{"1.2.3", "1.2.4", "2.0.0"} {
		dir := t.TempDir()
		writePersistedUpdate(t, dir, "1.2.3")
		restart, err := updatedBinaryRequest(version, dir)
		if err != nil || restart != nil {
			t.Fatalf("built-in %s: restart=%v, error=%v", version, restart, err)
		}
		files, _ := os.ReadDir(filepath.Join(dir, "updates"))
		if len(files) != 0 {
			t.Fatal("old image update was not cleaned", files)
		}
	}
	dir := t.TempDir()
	writePersistedUpdate(t, dir, "1.2.4")
	restart, err := updatedBinaryRequest("1.2.3", dir)
	if err != nil || restart == nil {
		t.Fatalf("newer persisted update not selected: %v", err)
	}
	t.Setenv("LANDECK_DATA_DIR", dir)
	called := false
	maybeExecUpdatedBinary("1.2.3", func(r *RestartRequest) error { called = true; return syscall.EACCES })
	if !called || os.Getenv("LANDECK_HOT_UPDATED") != "" {
		t.Fatal("exec failure did not fall back cleanly")
	}
	t.Setenv("LANDECK_HOT_UPDATED", "1")
	maybeExecUpdatedBinary("1.2.3", func(r *RestartRequest) error { t.Error("recursive exec"); return nil })
	t.Setenv("LANDECK_HOT_UPDATED", "")
	if err := os.WriteFile(restart.Path, []byte("tampered"), 0755); err != nil {
		t.Fatal(err)
	}
	if restart, err := updatedBinaryRequest("1.2.3", dir); restart != nil || err == nil {
		t.Fatal("tampered binary selected")
	}
}

func TestUpdatedBinaryRejectsInvalidMetaAndPlatform(t *testing.T) {
	for _, kind := range []string{"missing", "json", "version", "os", "arch", "missing binary"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			if kind != "missing" {
				meta := writePersistedUpdate(t, dir, "1.2.4")
				switch kind {
				case "version":
					meta.Version = "bogus"
				case "os":
					meta.OS = "other"
				case "arch":
					meta.Arch = "other"
				case "missing binary":
					if err := os.Remove(filepath.Join(dir, "updates", "landeck")); err != nil {
						t.Fatal(err)
					}
				}
				data, _ := json.Marshal(meta)
				if kind == "json" {
					data = []byte("{")
				}
				if err := os.WriteFile(filepath.Join(dir, "updates", "meta.json"), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			restart, err := updatedBinaryRequest("1.2.3", dir)
			if restart != nil || (kind != "missing" && err == nil) {
				t.Fatalf("invalid update selected: %v, %v", restart, err)
			}
		})
	}
}

func TestUpdateRollbackAndHealth(t *testing.T) {
	a, dir := testApp(t)
	a.version = "1.2.4"
	writePersistedUpdate(t, dir, "1.2.4")
	image := filepath.Join(t.TempDir(), "image-landeck")
	if err := os.WriteFile(image, updateTestBinary("1.2.3"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LANDECK_HOT_UPDATED", "1")
	t.Setenv("LANDECK_IMAGE_VERSION", "1.2.3")
	t.Setenv("LANDECK_IMAGE_BIN", image)
	health := readJSON[healthInfo](t, request(t, a.routes(nil), "GET", "/api/health", nil, 200))
	if health.Version != "1.2.4" || !health.HotUpdated || health.ImageVersion != "1.2.3" {
		t.Fatal(health)
	}
	request(t, a.routes(nil), "POST", "/api/update/rollback", map[string]bool{"confirmed": true}, 200)
	restart := waitUpdateRestart(t, a)
	if restart.Path != image || slices.ContainsFunc(restart.Env, func(v string) bool {
		return strings.HasPrefix(v, "LANDECK_HOT_UPDATED=") || strings.HasPrefix(v, "LANDECK_IMAGE_VERSION=") || strings.HasPrefix(v, "LANDECK_IMAGE_BIN=")
	}) {
		t.Fatal("rollback did not restore exact image identity")
	}
	files, _ := os.ReadDir(filepath.Join(dir, "updates"))
	if len(files) != 0 || len(a.store.state.Audit) != 1 || a.store.state.Audit[0].Action != "update_rollback" {
		t.Fatalf("files=%v, audit=%v", files, a.store.state.Audit)
	}
}

func TestUpdateRollbackUnavailableAndDataDirectory(t *testing.T) {
	a, _ := testApp(t)
	t.Setenv("LANDECK_HOT_UPDATED", "")
	request(t, a.routes(nil), "POST", "/api/update/rollback", map[string]bool{"confirmed": true}, 409)
	t.Setenv("LANDECK_HOT_UPDATED", "1")
	t.Setenv("LANDECK_IMAGE_BIN", "/does-not-exist/landeck")
	request(t, a.routes(nil), "POST", "/api/update/rollback", map[string]bool{"confirmed": true}, 400)
	t.Setenv("LANDECK_DATA_DIR", "")
	t.Setenv("HOMELABLE_DATA_DIR", "")
	if got := dataDirectory(); got != "./data" {
		t.Fatal(got)
	}
	t.Setenv("HOMELABLE_DATA_DIR", "legacy-data")
	if got := dataDirectory(); got != "legacy-data" {
		t.Fatal(got)
	}
	t.Setenv("LANDECK_DATA_DIR", "current-data")
	if got := dataDirectory(); got != "current-data" {
		t.Fatal(got)
	}
}

func TestUpdateRestartReleasesResources(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("LANDECK_DATA_DIR", dir)
	assets := fstest.MapFS{"index.html": {Data: []byte("LanDeck")}}
	listener, listenErr := net.Listen("tcp4", "127.0.0.1:0")
	if listenErr != nil {
		if !errors.Is(listenErr, os.ErrPermission) {
			t.Fatal(listenErr)
		}
		t.Setenv("LANDECK_ADDR", "127.0.0.1:0")
		if _, err := Run(assets, "1.2.3"); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("unexpected startup failure: %v", err)
		}
		st, err := openStore(dir)
		if err != nil {
			t.Fatal("failed startup leaked data lock:", err)
		}
		st.close()
		t.Skipf("verified failed startup releases data lock; live restart blocked by sandbox: %v", listenErr)
	}
	addr := listener.Addr().String()
	_ = listener.Close()
	t.Setenv("LANDECK_ADDR", addr)
	want := &RestartRequest{Path: "/test/restart", Env: []string{"TEST=1"}}
	var running *app
	got, err := run(assets, "1.2.3", func(st *store) *app {
		running = newApp(st)
		running.restart <- want
		return running
	})
	if err != nil || got != want || running.ctx.Err() == nil {
		t.Fatalf("restart=%v, error=%v", got, err)
	}
	st, err := openStore(dir)
	if err != nil {
		t.Fatal("restart leaked data lock:", err)
	}
	st.close()
	listener, err = net.Listen("tcp4", addr)
	if err != nil {
		t.Fatal("restart leaked listening port:", err)
	}
	_ = listener.Close()
}
