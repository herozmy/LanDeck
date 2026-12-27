package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

const fnosComposeLimit = 48 << 10

var fnosProjectName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,127}$`)

type fnosComposeProject struct {
	Name        string `json:"name"`
	Folder      string `json:"folder"`
	ConfigFiles string `json:"config_files"`
	Status      string `json:"status"`
	Task        string `json:"task"`
	Containers  struct {
		Running int `json:"running"`
		Total   int `json:"total"`
	} `json:"containers"`
}

func (r *fnosRPC) composeProjects(ctx context.Context) ([]fnosComposeProject, error) {
	var res struct {
		Rsp []struct {
			Name, Folder, ConfigFiles, Status, Task string
			Containers                              struct {
				Running int `json:"running"`
				Total   int `json:"total"`
			}
		}
	}
	if err := r.call(ctx, "appcgi.dockermgr.composeList", nil, &res); err != nil {
		return nil, err
	}
	projects := make([]fnosComposeProject, 0, len(res.Rsp))
	for _, p := range res.Rsp {
		projects = append(projects, fnosComposeProject{p.Name, p.Folder, p.ConfigFiles, p.Status, p.Task, p.Containers})
	}
	return projects, nil
}

func (r *fnosRPC) composeProject(ctx context.Context, name string) (fnosComposeProject, error) {
	projects, err := r.composeProjects(ctx)
	if err != nil {
		return fnosComposeProject{}, err
	}
	for _, p := range projects {
		if p.Name == name {
			return p, nil
		}
	}
	return fnosComposeProject{}, nil
}

func composeFile(p fnosComposeProject) (string, error) {
	file := "/" + strings.TrimLeft(p.ConfigFiles, "/")
	if p.ConfigFiles == "" || strings.ContainsAny(file, "\x00\r\n,") || path.Clean(file) != file || (path.Ext(file) != ".yml" && path.Ext(file) != ".yaml") {
		return "", errors.New("项目配置路径无效或包含多个文件，请在飞牛 Web UI 中编辑")
	}
	return file, nil
}

func composeRevision(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func (a *app) composeContent(ctx context.Context, rec record, rpc *fnosRPC, file string) (string, error) {
	var out struct {
		Download []struct {
			URI string `json:"uri"`
		} `json:"download"`
	}
	if err := rpc.call(ctx, "file.download", map[string]any{"files": []string{file}}, &out); err != nil {
		return "", err
	}
	if len(out.Download) != 1 {
		return "", errors.New("飞牛未返回配置文件下载地址")
	}
	base, _ := url.Parse(rec.URL)
	target, err := base.Parse(out.Download[0].URI)
	if err != nil || target.Scheme != base.Scheme || target.Host != base.Host || target.User != nil {
		return "", errors.New("飞牛配置文件下载地址无效")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", target.String(), nil)
	if err != nil {
		return "", errors.New("无法读取 Compose 配置")
	}
	res, err := a.upstream(rec.Insecure).Do(req)
	if err != nil {
		return "", errors.New("读取飞牛配置文件失败")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", fmt.Errorf("读取飞牛配置文件返回 HTTP %d", res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, fnosComposeLimit+1))
	if err != nil {
		return "", errors.New("读取飞牛配置文件失败")
	}
	if len(b) > fnosComposeLimit {
		return "", errors.New("Compose 配置超过 48 KiB，请在飞牛 Web UI 中编辑")
	}
	return string(b), nil
}

func (a *app) uploadCompose(ctx context.Context, rec record, c *fnosClient, rpc *fnosRPC, file, content string, overwrite bool) error {
	mode := 0
	if overwrite {
		mode = 1
	}
	var check struct {
		Skip, Completed bool
		From            int64
		UploadName      string
	}
	if err := rpc.call(ctx, "file.checkUpload", map[string]any{"size": len([]byte(content)), "path": file, "overwrite": mode}, &check); err != nil {
		return err
	}
	if check.Skip || check.Completed || check.From != 0 {
		return errors.New("飞牛未允许完整写入配置，请刷新后重试")
	}
	uploadPath := file
	if check.UploadName != "" {
		if path.Base(check.UploadName) != check.UploadName {
			return errors.New("飞牛上传文件名无效")
		}
		uploadPath = path.Join(path.Dir(file), check.UploadName)
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("trim-upload-file", path.Base(file))
	if err != nil {
		return err
	}
	if _, err = io.WriteString(part, content); err != nil {
		return err
	}
	if err = writer.Close(); err != nil {
		return err
	}
	encoded := (&url.URL{Path: uploadPath}).EscapedPath()
	mac := hmac.New(sha256.New, rpc.key)
	mac.Write([]byte(encoded))
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(rec.URL, "/")+"/upload", &body)
	if err != nil {
		return errors.New("无法创建配置上传请求")
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Trim-Path", encoded)
	req.Header.Set("Trim-From", "0")
	req.Header.Set("Trim-Overwrite", fmt.Sprint(mode))
	req.Header.Set("Trim-Mtim", fmt.Sprint(time.Now().Unix()))
	req.Header.Set("Trim-Token", c.session.token)
	req.Header.Set("Trim-Sign", base64.StdEncoding.EncodeToString(mac.Sum(nil)))
	res, err := a.upstream(rec.Insecure).Do(req)
	if err != nil {
		return errors.New("配置上传连接失败，请刷新确认保存状态")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("配置上传返回 HTTP %d", res.StatusCode)
	}
	return nil
}

func (a *app) listFNOSCompose(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	var projects []fnosComposeProject
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		projects, err = rpc.composeProjects(ctx)
		return err
	})
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, projects)
}

func (a *app) readFNOSCompose(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	var content string
	status := 502
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		p, err := rpc.composeProject(ctx, r.PathValue("project"))
		if err != nil {
			return err
		}
		if p.Name == "" {
			status = 404
			return errors.New("Compose 项目不存在")
		}
		file, err := composeFile(p)
		if err != nil {
			return err
		}
		content, err = a.composeContent(ctx, rec, rpc, file)
		return err
	})
	if err != nil {
		fail(w, status, err.Error())
		return
	}
	send(w, 200, map[string]string{"content": content, "revision": composeRevision(content)})
}

func (a *app) protectCompose(ctx context.Context, rpc *fnosRPC, rec record, project string) error {
	var res struct {
		Rsp []struct{ ID, Project string }
	}
	if err := rpc.call(ctx, "appcgi.dockermgr.containerList", map[string]any{"all": true}, &res); err != nil {
		return err
	}
	for _, container := range res.Rsp {
		if container.Project == project && a.store.locked(fnosLockKey(rec, container.ID)) {
			return errors.New("项目包含核心锁定容器，请先检查并解锁")
		}
	}
	return nil
}

func validateCompose(content string) error {
	var config struct{ Services map[string]map[string]any }
	decoder := yaml.NewDecoder(strings.NewReader(content))
	if decoder.Decode(&config) != nil || len(config.Services) == 0 || decoder.Decode(new(any)) != io.EOF {
		return errors.New("Compose YAML 格式无效，需要一个包含 services 的 YAML 文档")
	}
	return nil
}

type fnosComposeImage struct {
	Reference string
	Name      string
	Tag       string
}

func fnosComposeImages(content string) ([]fnosComposeImage, error) {
	if err := validateCompose(content); err != nil {
		return nil, err
	}
	var config struct {
		Services map[string]map[string]any
	}
	if err := yaml.Unmarshal([]byte(content), &config); err != nil {
		return nil, errors.New("无法读取 Compose 服务镜像")
	}
	images := make(map[string]fnosComposeImage)
	for service, definition := range config.Services {
		value, ok := definition["image"]
		if !ok {
			continue
		}
		ref, ok := value.(string)
		if !ok {
			return nil, fmt.Errorf("服务 %s 的 image 值无效", service)
		}
		ref = strings.TrimSpace(ref)
		if ref == "" || strings.ContainsAny(ref, " \t\r\n") {
			return nil, fmt.Errorf("服务 %s 的 image 值无效", service)
		}
		if strings.Contains(ref, "$") {
			return nil, fmt.Errorf("服务 %s 的 image 使用了变量；请先填写完整镜像名", service)
		}
		if strings.Contains(ref, "@") {
			return nil, fmt.Errorf("服务 %s 使用 digest 镜像引用，当前拉取入口只支持仓库名和 tag", service)
		}
		name, tag := ref, "latest"
		if colon := strings.LastIndex(ref, ":"); colon > strings.LastIndex(ref, "/") {
			name, tag = ref[:colon], ref[colon+1:]
		}
		if name == "" || tag == "" {
			return nil, fmt.Errorf("服务 %s 的 image 引用无效", service)
		}
		normalized := name + ":" + tag
		images[normalized] = fnosComposeImage{Reference: normalized, Name: name, Tag: tag}
	}
	if len(images) == 0 {
		return nil, errors.New("项目配置没有可拉取的 image；仅有 build 的服务无需拉取镜像")
	}
	out := make([]fnosComposeImage, 0, len(images))
	for _, image := range images {
		out = append(out, image)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Reference < out[j].Reference })
	return out, nil
}

func (a *app) pullFNOSCompose(w http.ResponseWriter, r *http.Request) {
	a.updateFNOSImages(w, r, true)
}

func (a *app) saveFNOSCompose(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Content  string `json:"content"`
		Revision string `json:"revision"`
		Folder   string `json:"folder"`
		Create   bool   `json:"create"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := r.PathValue("project")
	if !fnosProjectName.MatchString(name) || strings.TrimSpace(in.Content) == "" || len(in.Content) > fnosComposeLimit || strings.ContainsRune(in.Content, 0) {
		fail(w, 400, "请填写有效项目名和 Compose YAML（最多 48 KiB）")
		return
	}
	if err := validateCompose(in.Content); err != nil {
		fail(w, 400, err.Error())
		return
	}
	folder := in.Folder
	if in.Create && (!validFNOSDirectory(folder) || path.Dir(folder) == "/") {
		fail(w, 400, "请填写 NAS 上已有的绝对目录，例如 /vol1/1000/appdata/demo")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "Compose 正在部署，请等待任务结束")
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: "compose_save", Target: "compose/" + name, Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	status := 502
	c, err := a.fnosClient(rec, true)
	if err != nil {
		a.finishAudit(w, entry.ID, "", err)
		return
	}
	err = c.run(r.Context(), func(ctx context.Context, rpc *fnosRPC) error {
		if err := a.protectCompose(ctx, rpc, rec, name); err != nil {
			status = 409
			return err
		}
		p, err := rpc.composeProject(ctx, name)
		if err != nil {
			return err
		}
		var file string
		if in.Create {
			if p.Name != "" {
				status = 409
				return errors.New("项目已存在，请刷新后编辑")
			}
			if reason, err := rpc.composeDirectoryConflict(ctx, folder); err != nil {
				return err
			} else if reason != "" {
				status = 409
				return errors.New(reason)
			}
			if err := rpc.checkFNOSVolume(ctx, folder); err != nil {
				return err
			}
			file = path.Join(folder, "docker-compose.yml")
		} else {
			if p.Name == "" {
				status = 404
				return errors.New("Compose 项目不存在")
			}
			if p.Task != "" || p.Status == "doing" || p.Containers.Running > 0 {
				status = 409
				return errors.New("请在飞牛中停止项目并等待任务结束后编辑")
			}
			file, err = composeFile(p)
			if err != nil {
				return err
			}
			old, err := a.composeContent(ctx, rec, rpc, file)
			if err != nil {
				return err
			}
			if in.Revision == "" || composeRevision(old) != in.Revision {
				status = 409
				return errors.New("配置已被修改，请重新读取后编辑")
			}
		}
		if err := a.uploadCompose(ctx, rec, c, rpc, file, in.Content, !in.Create); err != nil {
			return err
		}
		saved, err := a.composeContent(ctx, rec, rpc, file)
		if err != nil {
			return err
		}
		if saved != in.Content {
			return errors.New("配置写入结果不一致，请刷新确认")
		}
		if in.Create {
			if err := rpc.call(ctx, "appcgi.dockermgr.composeCreate", map[string]any{"project_name": name, "folder": strings.TrimLeft(folder, "/"), "file": "docker-compose.yml", "auto_build": false}, nil); err != nil {
				return fmt.Errorf("YAML 已保存，项目创建失败，请到飞牛检查后重试或导入文件 %w", err)
			}
		}
		return nil
	})
	if err != nil && status != 502 {
		if e := a.store.completeAudit(entry.ID, err.Error()); e != nil {
			internal(w, e)
			return
		}
		fail(w, status, err.Error())
		return
	}
	if a.finishAudit(w, entry.ID, "Compose 已保存", err) {
		send(w, 200, map[string]string{"revision": composeRevision(in.Content)})
	}
}

type fnosComposeTask struct {
	target  string
	Project string   `json:"project"`
	Action  string   `json:"action"`
	Logs    []string `json:"logs"`
	Done    bool     `json:"done"`
	Error   string   `json:"error,omitempty"`
}

// Keep logs per service, but guard the device until the asynchronous task ends.
func (a *app) startComposeTask(rec record, project, action string) *fnosComposeTask {
	task := &fnosComposeTask{target: normalizedAdapterTarget(rec), Project: project, Action: action, Logs: []string{}}
	a.cacheMu.Lock()
	a.composeTasks[rec.ID] = task
	a.cacheMu.Unlock()
	return task
}

func (a *app) composeBusy(id string) bool {
	rec, _ := a.store.get(id)
	target := normalizedAdapterTarget(rec)
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	for owner, task := range a.composeTasks {
		if !task.Done && (owner == id || task.target == target) {
			return true
		}
	}
	return false
}
func (a *app) taskFNOSCompose(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	send(w, 200, a.composeTasks[rec.ID])
}
func (a *app) deployFNOSCompose(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Confirmed bool   `json:"confirmed"`
		Revision  string `json:"revision"`
	}
	if !decode(w, r, &in) {
		return
	}
	name := r.PathValue("project")
	if !in.Confirmed || !fnosProjectName.MatchString(name) || in.Revision == "" {
		fail(w, 400, "请先保存配置并确认部署")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "已有 Compose 部署正在执行")
		return
	}
	c, err := a.fnosClient(rec, true)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	var deployClient *fnosClient
	err = c.run(r.Context(), func(ctx context.Context, rpc *fnosRPC) error {
		if err := a.protectCompose(ctx, rpc, rec, name); err != nil {
			return err
		}
		p, err := rpc.composeProject(ctx, name)
		if err != nil {
			return err
		}
		if p.Name == "" {
			return errors.New("Compose 项目不存在")
		}
		if p.Task != "" || p.Status == "doing" {
			return errors.New("飞牛项目正在执行任务")
		}
		file, err := composeFile(p)
		if err != nil {
			return err
		}
		content, err := a.composeContent(ctx, rec, rpc, file)
		if err != nil {
			return err
		}
		if composeRevision(content) != in.Revision {
			return errors.New("配置已变更，请重新读取后部署")
		}
		if err := validateCompose(content); err != nil {
			return err
		}
		deployClient = newFNOSClient(rec, c.creds, c.dial)
		deployClient.session = c.session
		return nil
	})
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: "compose_deploy", Target: "compose/" + name, Result: "部署中"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	task := a.startComposeTask(rec, name, "deploy")
	a.trackTask(func() {
		var exitError error
		err := deployClient.runTimeout(a.ctx, 30*time.Minute, func(ctx context.Context, rpc *fnosRPC) error {
			id, body := fnosRequest("appcgi.dockermgr.composeBuild", map[string]any{"project_name": name})
			mac := hmac.New(sha256.New, rpc.key)
			mac.Write(body)
			wire := append([]byte(base64.StdEncoding.EncodeToString(mac.Sum(nil))), body...)
			return rpc.exchangeStream(ctx, "appcgi.dockermgr.composeBuild", id, wire, nil, func(lines []string) {
				a.cacheMu.Lock()
				defer a.cacheMu.Unlock()
				for _, line := range lines {
					if text := strings.TrimSpace(line); strings.HasPrefix(text, "Exited:") && text != "Exited:0" {
						exitError = fmt.Errorf("Compose %s", text)
					}
					if len(line) > 4096 {
						line = line[:4096] + "…"
					}
					task.Logs = append(task.Logs, line)
				}
				if len(task.Logs) > 500 {
					task.Logs = task.Logs[len(task.Logs)-500:]
				}
			})
		})
		if err == nil {
			err = exitError
		}
		result := "Compose 部署完成"
		if a.taskInterrupted(err) {
			result = "进程退出已中断，请刷新飞牛状态确认结果"
		} else if err != nil {
			result = "部署连接结束，请刷新飞牛状态确认结果 · " + err.Error()
		}
		auditErr := a.store.completeAudit(entry.ID, result)
		a.cacheMu.Lock()
		defer a.cacheMu.Unlock()
		task.Done = true
		if err != nil {
			task.Error = result
		}
		if auditErr != nil {
			task.Error += " · 审计结果保存失败"
		}
	})
	send(w, 202, map[string]string{"status": "accepted"})
}

func (a *app) powerFNOSCompose(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action    string `json:"action"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	methods := map[string]string{
		"start":   "appcgi.dockermgr.composeStart",
		"restart": "appcgi.dockermgr.composeRestart",
		"stop":    "appcgi.dockermgr.composeStop",
	}
	method, ok := methods[in.Action]
	name := r.PathValue("project")
	if !ok || !in.Confirmed || !fnosProjectName.MatchString(name) {
		fail(w, 400, "请选择有效的项目操作并确认")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "已有 Docker 项目操作正在执行")
		return
	}
	c, err := a.fnosClient(rec, true)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	var taskClient *fnosClient
	err = c.run(r.Context(), func(ctx context.Context, rpc *fnosRPC) error {
		p, err := rpc.composeProject(ctx, name)
		if err != nil {
			return err
		}
		if p.Name == "" {
			return errors.New("Compose 项目不存在")
		}
		if p.Task != "" || p.Status == "doing" {
			return errors.New("飞牛项目正在执行任务")
		}
		if err := a.protectCompose(ctx, rpc, rec, name); err != nil {
			return err
		}
		taskClient = newFNOSClient(rec, c.creds, c.dial)
		taskClient.session = c.session
		return nil
	})
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	actionName := map[string]string{"start": "compose_start", "restart": "compose_restart", "stop": "compose_stop"}[in.Action]
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: actionName, Target: "compose/" + name, Result: "操作中"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	task := a.startComposeTask(rec, name, in.Action)
	a.trackTask(func() {
		var exitError error
		err := taskClient.runTimeout(a.ctx, 30*time.Minute, func(ctx context.Context, rpc *fnosRPC) error {
			id, body := fnosRequest(method, map[string]any{"project_name": name})
			mac := hmac.New(sha256.New, rpc.key)
			_, _ = mac.Write(body)
			wire := append([]byte(base64.StdEncoding.EncodeToString(mac.Sum(nil))), body...)
			return rpc.exchangeStream(ctx, method, id, wire, nil, func(lines []string) {
				a.cacheMu.Lock()
				defer a.cacheMu.Unlock()
				for _, line := range lines {
					if text := strings.TrimSpace(line); strings.HasPrefix(text, "Exited:") && text != "Exited:0" {
						exitError = fmt.Errorf("Compose %s", text)
					}
					if len(line) > 4096 {
						line = line[:4096] + "…"
					}
					task.Logs = append(task.Logs, line)
				}
				if len(task.Logs) > 500 {
					task.Logs = task.Logs[len(task.Logs)-500:]
				}
			})
		})
		if err == nil {
			err = exitError
		}
		result := "Compose 项目" + map[string]string{"start": "已启动", "restart": "已重启", "stop": "已停止"}[in.Action]
		if a.taskInterrupted(err) {
			result = "进程退出已中断，请刷新飞牛状态确认结果"
		} else if err != nil {
			result = "项目操作结束，请刷新飞牛状态确认结果 · " + err.Error()
		}
		auditErr := a.store.completeAudit(entry.ID, result)
		a.cacheMu.Lock()
		defer a.cacheMu.Unlock()
		task.Done = true
		if err != nil {
			task.Error = result
		}
		if auditErr != nil {
			task.Error += " · 审计结果保存失败"
		}
	})
	send(w, 202, map[string]string{"status": "accepted"})
}
