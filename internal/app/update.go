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
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const maxUpdateBinary = 128 << 20

type updateMeta struct {
	Version   string    `json:"version"`
	Tag       string    `json:"tag"`
	SHA256    string    `json:"sha256"`
	OS        string    `json:"os"`
	Arch      string    `json:"arch"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RestartRequest is executed by main only after Run has released its resources.
type RestartRequest struct {
	Path string
	Env  []string
}

func (r *RestartRequest) Exec() error {
	return execUpdatedBinary(r.Path, os.Args, r.Env)
}

func versionParts(version string) ([3]uint64, bool) {
	var parts [3]uint64
	fields := strings.Split(strings.TrimPrefix(strings.TrimSpace(version), "v"), ".")
	if len(fields) != len(parts) {
		return parts, false
	}
	for i, field := range fields {
		if field == "" || strings.IndexFunc(field, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return parts, false
		}
		n, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return parts, false
		}
		parts[i] = n
	}
	return parts, true
}

func compareVersions(a, b string) int {
	x, validA := versionParts(a)
	y, validB := versionParts(b)
	if !validA || !validB {
		return 0
	}
	for i := range x {
		if x[i] < y[i] {
			return -1
		}
		if x[i] > y[i] {
			return 1
		}
	}
	return 0
}

func restartEnvironment(base []string, imageVersion, imageBin string) []string {
	out := make([]string, 0, len(base)+3)
	for _, entry := range base {
		key, _, _ := strings.Cut(entry, "=")
		if key != "LANDECK_HOT_UPDATED" && key != "LANDECK_IMAGE_VERSION" && key != "LANDECK_IMAGE_BIN" {
			out = append(out, entry)
		}
	}
	if imageBin != "" {
		out = append(out, "LANDECK_HOT_UPDATED=1", "LANDECK_IMAGE_VERSION="+imageVersion, "LANDECK_IMAGE_BIN="+imageBin)
	}
	return out
}

func imageIdentity(currentVersion string) (string, string, error) {
	version, path := currentVersion, os.Getenv("LANDECK_IMAGE_BIN")
	if os.Getenv("LANDECK_HOT_UPDATED") == "1" {
		version = os.Getenv("LANDECK_IMAGE_VERSION")
	} else {
		var err error
		path, err = os.Executable()
		if err != nil {
			return "", "", errors.New("无法定位原始程序")
		}
		path, err = filepath.EvalSymlinks(path)
		if err != nil {
			return "", "", errors.New("无法定位原始程序")
		}
	}
	info, err := os.Stat(path)
	if err != nil || !filepath.IsAbs(path) || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		return "", "", errors.New("原始镜像程序不可用，请重新部署镜像")
	}
	return version, path, nil
}

func cleanInstalledUpdate(dir string) error {
	var errs []error
	for _, name := range []string{"landeck", "meta.json"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func hashUpdateFile(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxUpdateBinary {
		return "", errors.New("热更新文件类型或大小无效")
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, io.LimitReader(file, maxUpdateBinary+1)); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func updatedBinaryRequest(builtInVersion, dataDir string) (*RestartRequest, error) {
	dir := filepath.Join(dataDir, "updates")
	file, err := os.Open(filepath.Join(dir, "meta.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, (64<<10)+1))
	var meta updateMeta
	if err != nil || len(data) > 64<<10 || json.Unmarshal(data, &meta) != nil {
		return nil, errors.New("热更新元数据无效")
	}
	if _, ok := versionParts(meta.Version); !ok {
		return nil, errors.New("热更新版本号无效")
	}
	if _, ok := versionParts(builtInVersion); !ok {
		return nil, errors.New("内置版本号无效")
	}
	if compareVersions(meta.Version, builtInVersion) <= 0 {
		if err := cleanInstalledUpdate(dir); err != nil {
			log.Printf("警告：旧热更新文件清理失败：%v", err)
		}
		return nil, nil
	}
	if !hotUpdateSupported || meta.OS != runtime.GOOS || meta.Arch != runtime.GOARCH {
		return nil, errors.New("热更新平台不匹配")
	}
	path, err := filepath.Abs(filepath.Join(dir, "landeck"))
	if err != nil {
		return nil, err
	}
	sum, err := hashUpdateFile(path)
	if err != nil || !strings.EqualFold(sum, meta.SHA256) {
		return nil, errors.New("热更新 SHA-256 校验失败")
	}
	_, imageBin, err := imageIdentity(builtInVersion)
	if err != nil {
		return nil, err
	}
	return &RestartRequest{Path: path, Env: restartEnvironment(os.Environ(), builtInVersion, imageBin)}, nil
}

// MaybeExecUpdatedBinary never makes an unusable persisted update a boot failure.
func MaybeExecUpdatedBinary(builtInVersion string) {
	maybeExecUpdatedBinary(builtInVersion, (*RestartRequest).Exec)
}

func maybeExecUpdatedBinary(builtInVersion string, execute func(*RestartRequest) error) {
	if os.Getenv("LANDECK_HOT_UPDATED") == "1" {
		return
	}
	restart, err := updatedBinaryRequest(builtInVersion, dataDirectory())
	if err == nil && restart != nil {
		err = execute(restart)
	}
	if err != nil {
		log.Printf("警告：跳过热更新，继续运行内置版本：%v", err)
	}
}

type healthInfo struct {
	Status       string `json:"status"`
	Version      string `json:"version"`
	ImageVersion string `json:"image_version,omitempty"`
	HotUpdated   bool   `json:"hot_updated,omitempty"`
}

func (a *app) health() healthInfo {
	health := healthInfo{Status: "ok", Version: a.version}
	if os.Getenv("LANDECK_HOT_UPDATED") == "1" {
		health.HotUpdated, health.ImageVersion = true, os.Getenv("LANDECK_IMAGE_VERSION")
	}
	return health
}

type releaseAsset struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	URL  string `json:"browser_download_url"`
}

type githubRelease struct {
	Tag         string         `json:"tag_name"`
	URL         string         `json:"html_url"`
	Notes       string         `json:"body"`
	PublishedAt string         `json:"published_at"`
	Draft       bool           `json:"draft"`
	Prerelease  bool           `json:"prerelease"`
	Assets      []releaseAsset `json:"assets"`
}

type updateInfo struct {
	CurrentVersion    string `json:"current_version"`
	ImageVersion      string `json:"image_version"`
	HotUpdated        bool   `json:"hot_updated"`
	LatestVersion     string `json:"latest_version"`
	LatestTag         string `json:"latest_tag"`
	HasUpdate         bool   `json:"has_update"`
	ReleaseURL        string `json:"release_url"`
	Notes             string `json:"notes"`
	PublishedAt       string `json:"published_at"`
	AssetName         string `json:"asset_name"`
	AssetSize         int64  `json:"asset_size"`
	Supported         bool   `json:"supported"`
	UnsupportedReason string `json:"unsupported_reason"`
}

type updater struct {
	client       *http.Client
	apiBase      string
	repo         string
	allowedHosts map[string]bool
}

func newUpdater() *updater {
	repo := os.Getenv("LANDECK_UPDATE_REPO")
	if repo == "" {
		repo = "herozmy/LanDeck"
	}
	return &updater{client: &http.Client{}, apiBase: "https://api.github.com", repo: repo,
		allowedHosts: map[string]bool{
			"api.github.com": true, "github.com": true, "objects.githubusercontent.com": true,
			"release-assets.githubusercontent.com": true, "codeload.github.com": true,
		}}
}

func (u *updater) validateURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Opaque != "" || parsed.Fragment != "" ||
		!u.allowedHosts[strings.ToLower(parsed.Host)] {
		return errors.New("更新地址必须使用 HTTPS 和受信任的 GitHub 域名")
	}
	return nil
}

func (u *updater) get(ctx context.Context, raw string, dest io.Writer, limit int64) error {
	if err := u.validateURL(raw); err != nil {
		return err
	}
	client := *u.client
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("更新下载重定向次数过多")
		}
		return u.validateURL(req.URL.String())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return errors.New("更新地址无效")
	}
	req.Header.Set("User-Agent", "LanDeck-Updater")
	req.Header.Set("Accept", "application/octet-stream")
	if strings.Contains(req.URL.Path, "/releases/latest") {
		req.Header.Set("Accept", "application/vnd.github+json")
	}
	res, err := client.Do(req)
	if err != nil {
		// Client errors can contain signed redirect URLs; never expose them.
		return errors.New("访问更新服务失败，请检查网络、HTTPS 或下载重定向地址")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("更新服务返回 HTTP %d", res.StatusCode)
	}
	if res.ContentLength > limit {
		return errors.New("更新文件超过大小限制")
	}
	n, err := io.Copy(dest, io.LimitReader(res.Body, limit+1))
	if err != nil {
		return errors.New("更新文件下载失败")
	}
	if n > limit {
		return errors.New("更新文件超过大小限制")
	}
	return nil
}

func (u *updater) latest(ctx context.Context) (githubRelease, error) {
	var release githubRelease
	parts := strings.Split(u.repo, "/")
	if len(parts) != 2 {
		return release, errors.New("LANDECK_UPDATE_REPO 必须为 owner/repo")
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.IndexFunc(part, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
		}) >= 0 {
			return release, errors.New("LANDECK_UPDATE_REPO 必须为 owner/repo")
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var body bytes.Buffer
	if err := u.get(ctx, u.apiBase+"/repos/"+u.repo+"/releases/latest", &body, 2<<20); err != nil {
		return release, err
	}
	if err := json.Unmarshal(body.Bytes(), &release); err != nil {
		return release, errors.New("更新服务响应格式无效")
	}
	if _, ok := versionParts(release.Tag); !ok || release.Draft || release.Prerelease {
		return release, errors.New("未找到有效的稳定版本")
	}
	return release, nil
}

func (a *app) releaseInfo(release githubRelease) (updateInfo, releaseAsset, releaseAsset) {
	health := a.health()
	info := updateInfo{CurrentVersion: a.version, ImageVersion: a.version, HotUpdated: health.HotUpdated,
		LatestVersion: strings.TrimPrefix(release.Tag, "v"), LatestTag: release.Tag,
		HasUpdate: compareVersions(release.Tag, a.version) > 0, PublishedAt: release.PublishedAt}
	if health.HotUpdated {
		info.ImageVersion = health.ImageVersion
	}
	notes := []rune(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' && r != '\t' {
			return -1
		}
		return r
	}, release.Notes))
	if len(notes) > 4096 {
		notes = append(notes[:4096], '…')
	}
	info.Notes = string(notes)
	if a.updater.validateURL(release.URL) == nil {
		info.ReleaseURL = release.URL
	}
	name := fmt.Sprintf("landeck-%s-%s-%s", release.Tag, runtime.GOOS, runtime.GOARCH)
	var binary, sums releaseAsset
	for _, asset := range release.Assets {
		if asset.Name == name {
			binary = asset
		}
		if asset.Name == "SHA256SUMS.txt" {
			sums = asset
		}
	}
	info.AssetName, info.AssetSize = binary.Name, binary.Size
	switch {
	case !hotUpdateSupported:
		info.UnsupportedReason = "当前平台不支持热更新，请手动更新"
	case binary.Name == "" || sums.Name == "":
		info.UnsupportedReason = "此版本缺少当前平台的二进制或 SHA256SUMS.txt"
	case binary.Size <= 0 || binary.Size > maxUpdateBinary:
		info.UnsupportedReason = "更新二进制大小无效或超过 128 MiB"
	case a.updater.validateURL(binary.URL) != nil || a.updater.validateURL(sums.URL) != nil:
		info.UnsupportedReason = "更新下载地址不是受信任的 HTTPS GitHub 地址"
	default:
		if _, valid := versionParts(a.version); !valid {
			info.UnsupportedReason = "当前版本号无效，请手动更新"
		} else {
			info.Supported = true
		}
	}
	return info, binary, sums
}

func (a *app) checkUpdate(w http.ResponseWriter, r *http.Request) {
	release, err := a.updater.latest(r.Context())
	if err != nil {
		fail(w, http.StatusBadGateway, err.Error())
		return
	}
	info, _, _ := a.releaseInfo(release)
	send(w, http.StatusOK, info)
}

func confirmUpdate(w http.ResponseWriter, r *http.Request) bool {
	var in struct {
		Confirmed bool `json:"confirmed"`
	}
	if r.ContentLength == 0 {
		fail(w, http.StatusBadRequest, "请明确确认更新或恢复操作")
		return false
	}
	if !decode(w, r, &in) {
		return false
	}
	if !in.Confirmed {
		fail(w, http.StatusBadRequest, "请明确确认更新或恢复操作")
		return false
	}
	return true
}

func expectedChecksum(data []byte, name string) (string, error) {
	result := ""
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || strings.TrimPrefix(fields[1], "*") != name {
			continue
		}
		sum, err := hex.DecodeString(fields[0])
		if err != nil || len(sum) != sha256.Size || result != "" {
			return "", errors.New("SHA256SUMS.txt 中的校验值无效或重复")
		}
		result = strings.ToLower(fields[0])
	}
	if result == "" {
		return "", errors.New("SHA256SUMS.txt 缺少目标二进制的校验值")
	}
	return result, nil
}

type versionOutput struct{ buffer bytes.Buffer }

func (out *versionOutput) Write(data []byte) (int, error) {
	if out.buffer.Len()+len(data) > 256 {
		return 0, errors.New("版本输出过长")
	}
	return out.buffer.Write(data)
}

func checkBinaryVersion(ctx context.Context, path, expected string) error {
	if _, ok := versionParts(expected); !ok {
		return errors.New("目标版本号无效")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "-version")
	var out versionOutput
	cmd.Stdout, cmd.Stderr, cmd.WaitDelay = &out, io.Discard, time.Second
	if err := cmd.Run(); err != nil {
		return errors.New("二进制自检失败，请检查数据目录是否为 noexec 挂载、平台架构及执行权限")
	}
	actual := strings.TrimSpace(out.buffer.String())
	if _, ok := versionParts(actual); !ok || compareVersions(actual, expected) != 0 {
		return errors.New("二进制自检版本号与目标版本不一致")
	}
	return nil
}

func (u *updater) install(ctx context.Context, dir string, info updateInfo, binary, sums releaseAsset) (string, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	checksumFile, err := os.CreateTemp(dir, ".checksums-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(checksumFile.Name())
	defer checksumFile.Close()
	if err := u.get(ctx, sums.URL, checksumFile, 1<<20); err != nil {
		return "", err
	}
	if _, err := checksumFile.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	checksums, err := io.ReadAll(checksumFile)
	if err != nil {
		return "", err
	}
	expected, err := expectedChecksum(checksums, binary.Name)
	if err != nil {
		return "", err
	}
	file, err := os.CreateTemp(dir, ".binary-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	hash := sha256.New()
	if err := u.get(ctx, binary.URL, io.MultiWriter(file, hash), maxUpdateBinary); err != nil {
		return "", err
	}
	if hex.EncodeToString(hash.Sum(nil)) != expected {
		return "", errors.New("SHA-256 校验失败，已拒绝安装并删除下载文件")
	}
	if err := file.Chmod(0755); err != nil {
		return "", err
	}
	if err := file.Sync(); err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if err := checkBinaryVersion(ctx, file.Name(), info.LatestVersion); err != nil {
		return "", err
	}
	meta, err := json.Marshal(updateMeta{Version: info.LatestVersion, Tag: info.LatestTag, SHA256: expected,
		OS: runtime.GOOS, Arch: runtime.GOARCH, UpdatedAt: time.Now().UTC()})
	if err != nil {
		return "", err
	}
	path, err := filepath.Abs(filepath.Join(dir, "landeck"))
	if err != nil {
		return "", err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return "", err
	}
	if err := writeAtomic(filepath.Join(dir, "meta.json"), meta); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return path, nil
}

func (a *app) updateAudit(action, version, result string) error {
	return a.store.update(func(st *state) error {
		st.appendAudit(Audit{ID: randomID(), Time: time.Now().UTC(), ServiceName: "LanDeck",
			Action: action, Target: "v" + strings.TrimPrefix(version, "v"), Result: result})
		return nil
	})
}

func (a *app) sendRestart(w http.ResponseWriter, version string, restart *RestartRequest) {
	send(w, http.StatusOK, map[string]any{"ok": true, "version": version, "restarting": true})
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	go func() { a.restart <- restart }()
}

func (a *app) applyUpdate(w http.ResponseWriter, r *http.Request) {
	if !confirmUpdate(w, r) {
		return
	}
	if !a.updateMu.TryLock() {
		fail(w, http.StatusConflict, "更新或恢复正在进行，请稍候")
		return
	}
	restarting := false
	defer func() {
		if !restarting {
			a.updateMu.Unlock()
		}
	}()
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	release, err := a.updater.latest(ctx)
	if err != nil {
		fail(w, http.StatusBadGateway, err.Error())
		return
	}
	info, binary, sums := a.releaseInfo(release)
	if !info.Supported {
		fail(w, http.StatusBadRequest, info.UnsupportedReason)
		return
	}
	if !info.HasUpdate {
		fail(w, http.StatusConflict, "当前已是最新版本，无需更新")
		return
	}
	imageVersion, imageBin, err := imageIdentity(a.version)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	dir := filepath.Join(filepath.Dir(a.store.path), "updates")
	path, err := a.updater.install(ctx, dir, info, binary, sums)
	if err != nil {
		fail(w, http.StatusBadGateway, "热更新失败："+err.Error())
		return
	}
	if err := a.updateAudit("update_apply", info.LatestVersion, "校验通过，已请求重启"); err != nil {
		_ = cleanInstalledUpdate(dir)
		internal(w, err)
		return
	}
	restarting = true
	a.sendRestart(w, info.LatestVersion, &RestartRequest{Path: path, Env: restartEnvironment(os.Environ(), imageVersion, imageBin)})
}

func (a *app) rollbackUpdate(w http.ResponseWriter, r *http.Request) {
	if !confirmUpdate(w, r) {
		return
	}
	if !a.updateMu.TryLock() {
		fail(w, http.StatusConflict, "更新或恢复正在进行，请稍候")
		return
	}
	restarting := false
	defer func() {
		if !restarting {
			a.updateMu.Unlock()
		}
	}()
	if !hotUpdateSupported || !a.health().HotUpdated {
		fail(w, http.StatusConflict, "当前未运行热更新版本")
		return
	}
	version, path, err := imageIdentity(a.version)
	dir := filepath.Join(filepath.Dir(a.store.path), "updates")
	if err == nil && filepath.Clean(path) == filepath.Clean(filepath.Join(dir, "landeck")) {
		err = errors.New("原始镜像路径不能指向热更新程序")
	}
	if err == nil {
		err = checkBinaryVersion(r.Context(), path, version)
	}
	if err != nil {
		fail(w, http.StatusBadRequest, "无法恢复镜像版本："+err.Error())
		return
	}
	if err := cleanInstalledUpdate(dir); err != nil {
		internal(w, err)
		return
	}
	if err := a.updateAudit("update_rollback", version, "已清理热更新，已请求恢复镜像版本"); err != nil {
		internal(w, err)
		return
	}
	restarting = true
	a.sendRestart(w, version, &RestartRequest{Path: path, Env: restartEnvironment(os.Environ(), "", "")})
}
