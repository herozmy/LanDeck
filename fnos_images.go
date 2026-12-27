package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

var fnosImageID = regexp.MustCompile(`^(sha256:)?[0-9a-f]{64}$`)

type fnosImage struct {
	ID             string          `json:"id"`
	RepoTags       []string        `json:"repo_tags"`
	Size           uint64          `json:"size"`
	Upgradable     bool            `json:"upgradable"`
	Containers     []fnosContainer `json:"containers"`
	ContainerCount int             `json:"container_count"`
	Status         string          `json:"status,omitempty"`
	Busy           bool            `json:"busy"`
}
type fnosImageChange struct {
	Reference  string          `json:"reference"`
	Action     string          `json:"action"`
	ImageID    string          `json:"image_id,omitempty"`
	Containers []fnosContainer `json:"containers"`
	Busy       bool            `json:"busy"`
}
type fnosImagePlan struct {
	Images       []fnosImageChange `json:"images"`
	Revision     string            `json:"revision,omitempty"`
	Token        string            `json:"token"`
	Blocked      bool              `json:"blocked"`
	RequiresStop bool              `json:"requires_stop"`
}

func imageKey(id string) string { return strings.TrimPrefix(id, "sha256:") }
func imageReference(ref string) string {
	ref = strings.TrimPrefix(ref, "docker.io/")
	ref = strings.TrimPrefix(ref, "index.docker.io/")
	ref = strings.TrimPrefix(ref, "library/")
	if !strings.Contains(ref, "@") && strings.LastIndex(ref, ":") <= strings.LastIndex(ref, "/") {
		ref += ":latest"
	}
	return ref
}
func containerActive(c fnosContainer) bool {
	return c.State != "exited" && c.State != "dead" && c.State != "created" && c.State != "stopped"
}
func imageUses(c fnosContainer, image fnosImage) bool {
	if c.ImageID != "" {
		return imageKey(c.ImageID) == imageKey(image.ID)
	}
	if imageKey(c.Image) == imageKey(image.ID) {
		return true
	}
	for _, ref := range image.RepoTags {
		if imageReference(ref) == imageReference(c.Image) {
			return true
		}
	}
	return false
}

func (a *app) fnosImages(ctx context.Context, rpc *fnosRPC, rec record) ([]fnosImage, error) {
	var list struct {
		Rsp []struct {
			ID         string
			RepoTags   []string
			Size       fnosNumber
			Upgradable bool
			Containers int
		}
	}
	if err := rpc.call(ctx, "appcgi.dockermgr.imageList", nil, &list); err != nil {
		return nil, err
	}
	var downloads struct {
		Rsp []struct {
			ID, Name       string
			Status, Action fnosNumber
		}
	}
	if err := rpc.call(ctx, "appcgi.dockermgr.imageDownloadList", nil, &downloads); err != nil {
		return nil, err
	}
	d := fnosDashboard{Containers: []fnosContainer{}}
	d.readContainers(ctx, rpc)
	if err := d.Warnings["docker"]; err != "" {
		return nil, errors.New(err)
	}
	images := make([]fnosImage, 0, len(list.Rsp))
	seen := map[string]bool{}
	for _, raw := range list.Rsp {
		if !fnosImageID.MatchString(raw.ID) {
			return nil, errors.New("飞牛返回了无效的完整镜像 ID")
		}
		if seen[imageKey(raw.ID)] {
			continue
		}
		seen[imageKey(raw.ID)] = true
		image := fnosImage{ID: raw.ID, RepoTags: raw.RepoTags, Size: raw.Size.unsigned(), Upgradable: raw.Upgradable, Containers: []fnosContainer{}, ContainerCount: raw.Containers}
		for _, c := range d.Containers {
			if imageUses(c, image) {
				c.Locked = a.store.locked(fnosLockKey(rec, c.ID))
				image.Containers = append(image.Containers, c)
			}
		}
		if len(image.Containers) > image.ContainerCount {
			image.ContainerCount = len(image.Containers)
		}
		sort.Slice(image.Containers, func(i, j int) bool { return image.Containers[i].ID < image.Containers[j].ID })
		for _, download := range downloads.Rsp {
			matches := download.ID != "" && imageKey(download.ID) == imageKey(image.ID)
			for _, tag := range image.RepoTags {
				matches = matches || imageReference(tag) == imageReference(download.Name)
			}
			if !matches {
				continue
			}
			switch download.Status {
			case "0":
				image.Busy = true
				image.Status = "下载中"
				if download.Action == "1" {
					image.Status = "升级中"
				}
			case "-1", "-3":
				image.Status = "下载或升级失败"
			case "-2":
				image.Status = "暂无更新"
			}
		}
		images = append(images, image)
	}
	sort.Slice(images, func(i, j int) bool { return images[i].ID < images[j].ID })
	return images, nil
}

func (a *app) imagePlan(ctx context.Context, rec record, rpc *fnosRPC, project, revision, id string) (fnosImagePlan, error) {
	plan := fnosImagePlan{Images: []fnosImageChange{}, Revision: revision}
	var refs []fnosComposeImage
	if project != "" {
		p, err := rpc.composeProject(ctx, project)
		if err != nil {
			return plan, err
		}
		if p.Name == "" || p.Task != "" || p.Status == "doing" {
			return plan, errors.New("项目不存在或正在执行任务")
		}
		file, err := composeFile(p)
		if err != nil {
			return plan, err
		}
		content, err := a.composeContent(ctx, rec, rpc, file)
		if err != nil {
			return plan, err
		}
		if revision == "" || composeRevision(content) != revision {
			return plan, errors.New("配置已变更，请重新读取后预检")
		}
		refs, err = fnosComposeImages(content)
		if err != nil {
			return plan, err
		}
	}
	images, err := a.fnosImages(ctx, rpc, rec)
	if err != nil {
		return plan, err
	}
	if project == "" {
		for _, image := range images {
			if image.ID == id {
				reference := image.ID
				for _, tag := range image.RepoTags {
					if tag != "" && tag != "<none>:<none>" {
						reference = tag
						break
					}
				}
				refs = []fnosComposeImage{{Reference: reference}}
				break
			}
		}
		if len(refs) == 0 {
			return plan, errors.New("镜像不存在，请刷新列表")
		}
	}
	for _, ref := range refs {
		change := fnosImageChange{Reference: ref.Reference, Action: "imagePull", Containers: []fnosContainer{}}
		for _, image := range images {
			matches := project == "" && image.ID == id
			for _, tag := range image.RepoTags {
				matches = matches || imageReference(tag) == imageReference(ref.Reference)
			}
			if !matches {
				continue
			}
			change.Action, change.ImageID, change.Containers, change.Busy = "imageUpgrade", image.ID, image.Containers, image.Busy
			if image.ContainerCount > len(image.Containers) {
				return plan, errors.New("关联容器信息不完整，请刷新飞牛后重试")
			}
			break
		}
		plan.Blocked = plan.Blocked || change.Busy
		for _, c := range change.Containers {
			plan.Blocked = plan.Blocked || c.Locked
			plan.RequiresStop = plan.RequiresStop || containerActive(c)
		}
		plan.Images = append(plan.Images, change)
	}
	// Docker's human status includes changing uptime; only state affects consent.
	consent := plan
	consent.Images = append([]fnosImageChange(nil), plan.Images...)
	for i := range consent.Images {
		consent.Images[i].Containers = append([]fnosContainer(nil), plan.Images[i].Containers...)
		for j := range consent.Images[i].Containers {
			consent.Images[i].Containers[j].Status = ""
		}
	}
	wire, _ := json.Marshal(consent)
	plan.Token = composeRevision(string(wire))
	return plan, nil
}

func (a *app) listFNOSImages(w http.ResponseWriter, r *http.Request) {
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	var images []fnosImage
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		images, err = a.fnosImages(ctx, rpc, rec)
		return err
	})
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, images)
}
func (a *app) preflightFNOSCompose(w http.ResponseWriter, r *http.Request) {
	a.preflightFNOSImages(w, r, true)
}
func (a *app) preflightFNOSImage(w http.ResponseWriter, r *http.Request) {
	a.preflightFNOSImages(w, r, false)
}
func (a *app) preflightFNOSImages(w http.ResponseWriter, r *http.Request, compose bool) {
	project, id := "", r.PathValue("image")
	if compose {
		project = r.PathValue("project")
	}
	if compose && !fnosProjectName.MatchString(project) || !compose && !fnosImageID.MatchString(id) {
		fail(w, 400, "项目名或完整镜像 ID 无效")
		return
	}
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	var plan fnosImagePlan
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		plan, err = a.imagePlan(ctx, rec, rpc, project, r.URL.Query().Get("revision"), id)
		return err
	})
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	send(w, 200, plan)
}
func (a *app) upgradeFNOSImage(w http.ResponseWriter, r *http.Request) {
	a.updateFNOSImages(w, r, false)
}
func (a *app) updateFNOSImages(w http.ResponseWriter, r *http.Request, compose bool) {
	var in struct {
		Confirmed     bool   `json:"confirmed"`
		StopConfirmed bool   `json:"stop_confirmed"`
		Revision      string `json:"revision"`
		Token         string `json:"token"`
	}
	if !decode(w, r, &in) {
		return
	}
	project, id := "", r.PathValue("image")
	if compose {
		project = r.PathValue("project")
	}
	if !in.Confirmed || in.Token == "" || compose && (!fnosProjectName.MatchString(project) || in.Revision == "") || !compose && !fnosImageID.MatchString(id) {
		fail(w, 400, "请先完成镜像预检并确认更新")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "已有 Docker 操作正在执行")
		return
	}
	c, err := a.fnosClient(rec, true)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	var plan fnosImagePlan
	var taskClient *fnosClient
	err = c.run(r.Context(), func(ctx context.Context, rpc *fnosRPC) error {
		var err error
		plan, err = a.imagePlan(ctx, rec, rpc, project, in.Revision, id)
		if err != nil {
			return err
		}
		if plan.Blocked {
			return errors.New("核心锁定容器或镜像任务已拦截更新，请检查全部关联容器")
		}
		if in.Token != plan.Token {
			return errors.New("镜像或关联容器已变化，请重新预检")
		}
		if plan.RequiresStop && !in.StopConfirmed {
			return errors.New("请确认先停止运行中的关联容器，升级后由飞牛重建容器")
		}
		taskClient = newFNOSClient(rec, c.creds, c.dial)
		taskClient.session = c.session
		return nil
	})
	if err != nil {
		fail(w, 409, err.Error())
		return
	}
	target, action := "image/"+id, "image_upgrade"
	if compose {
		target, action = "compose/"+project, "compose_pull"
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Target: target, Action: action, Result: "正在更新镜像"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	task := a.startComposeTask(rec, cmp.Or(project, id), "pull")
	a.trackTask(func() {
		// composeBusy blocks local container and lock changes until this task completes.
		log := func(line string) {
			a.cacheMu.Lock()
			defer a.cacheMu.Unlock()
			task.Logs = append(task.Logs, line)
			if len(task.Logs) > 500 {
				task.Logs = task.Logs[len(task.Logs)-500:]
			}
		}
		err := taskClient.runTimeout(a.ctx, 10*time.Minute, func(ctx context.Context, rpc *fnosRPC) error {
			fresh, err := a.imagePlan(ctx, rec, rpc, project, in.Revision, id)
			if err != nil {
				return err
			}
			if fresh.Token != plan.Token || fresh.Blocked {
				return errors.New("执行前影响范围已变化，请重新预检；未提交镜像更新")
			}
			stopped, upgraded := map[string]bool{}, map[string]bool{}
			for _, image := range fresh.Images {
				if image.Action == "imagePull" {
					if err := rpc.call(ctx, "appcgi.dockermgr.imagePull", map[string]any{"fromImage": strings.TrimSuffix(image.Reference, ":"+refsTag(image.Reference)), "tag": refsTag(image.Reference), "retry": false}, nil); err != nil {
						return fmt.Errorf("首次拉取 %s：%w", image.Reference, err)
					}
					log("已提交首次拉取：" + image.Reference)
					continue
				}
				if upgraded[imageKey(image.ImageID)] {
					continue
				}
				for _, container := range image.Containers {
					if stopped[container.ID] || !containerActive(container) {
						continue
					}
					log("正在停止关联容器：" + container.Name + " · " + container.Project)
					if err := rpc.call(ctx, "appcgi.dockermgr.containerStop", map[string]any{"containerId": container.ID}, nil); err != nil {
						return fmt.Errorf("停止 %s 失败，未继续升级：%w", container.Name, err)
					}
					stopped[container.ID] = true
					log("已停止关联容器：" + container.Name)
				}
				// Re-read the image's complete association list after stopping, including external changes.
				inventory, err := a.fnosImages(ctx, rpc, rec)
				if err != nil {
					return err
				}
				found := false
				for _, current := range inventory {
					if current.ID != image.ImageID {
						continue
					}
					found = true
					if current.Busy || current.ContainerCount > len(current.Containers) {
						return errors.New("镜像任务或关联容器信息已变化，停止升级")
					}
					known := map[string]bool{}
					for _, c := range image.Containers {
						known[c.ID] = true
					}
					for _, c := range current.Containers {
						if !known[c.ID] || c.Locked || containerActive(c) {
							return errors.New("关联容器仍在运行、已锁定或新增，停止升级；已停止容器请手工检查")
						}
					}
				}
				if !found {
					return errors.New("待升级镜像已消失，请刷新")
				}
				log("正在升级镜像并由飞牛重建全部关联容器：" + image.Reference)
				if err := rpc.call(ctx, "appcgi.dockermgr.imageUpgrade", map[string]any{"imageId": image.ImageID, "retry": false}, nil); err != nil {
					return fmt.Errorf("升级 %s 失败；已停止容器请手工检查：%w", image.Reference, err)
				}
				upgraded[imageKey(image.ImageID)] = true
				log("已提交镜像升级：" + image.Reference)
			}
			return nil
		})
		result := "镜像更新请求已提交；请刷新 Docker 镜像页查看飞牛后台进度"
		if a.taskInterrupted(err) {
			result = "进程退出已中断，请刷新飞牛状态确认结果"
		} else if err != nil {
			result = err.Error()
		}
		log(result)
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
func refsTag(ref string) string { return ref[strings.LastIndex(ref, ":")+1:] }

func (a *app) removeFNOSImage(w http.ResponseWriter, r *http.Request) {
	a.deleteFNOSImages(w, r, false)
}
func (a *app) pruneFNOSImages(w http.ResponseWriter, r *http.Request) { a.deleteFNOSImages(w, r, true) }
func (a *app) deleteFNOSImages(w http.ResponseWriter, r *http.Request, prune bool) {
	var in struct {
		Confirmed bool `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	id := r.PathValue("image")
	if !in.Confirmed || !prune && !fnosImageID.MatchString(id) {
		fail(w, 400, "请确认镜像删除或清理")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	if a.composeBusy(rec.ID) {
		fail(w, 409, "已有 Docker 操作正在执行")
		return
	}
	action, target := "image_remove", "image/"+id
	if prune {
		action, target = "image_prune", "images/unused"
	}
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: action, Target: target, Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	status := 502
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		images, err := a.fnosImages(ctx, rpc, rec)
		if err != nil {
			return err
		}
		for _, image := range images {
			if image.Busy {
				status = 409
				return errors.New("镜像正在下载或升级，请完成后清理")
			}
			if prune || image.ID != id {
				continue
			}
			if image.ContainerCount > len(image.Containers) {
				status = 409
				return errors.New("关联容器信息不完整，禁止删除")
			}
			for _, c := range image.Containers {
				if c.Locked || containerActive(c) {
					status = 409
					return errors.New("关联运行中容器或核心锁定容器，禁止删除镜像")
				}
			}
			return rpc.call(ctx, "appcgi.dockermgr.imageRemove", map[string]any{"imageId": id, "force": true}, nil)
		}
		if prune {
			// Docker prune also handles dangling images; the list cannot safely pre-check its scope.
			return rpc.call(ctx, "appcgi.dockermgr.imagePrune", nil, nil)
		}
		status = 409
		return errors.New("镜像不存在，请刷新列表")
	})
	if err != nil {
		if auditErr := a.store.completeAudit(entry.ID, err.Error()); auditErr != nil {
			internal(w, auditErr)
			return
		}
		fail(w, status, err.Error())
		return
	}
	if a.finishAudit(w, entry.ID, "镜像清理完成", nil) {
		send(w, 200, map[string]string{"status": "ok"})
	}
}
