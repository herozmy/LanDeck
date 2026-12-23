package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
)

var fnosVolumePath = regexp.MustCompile(`^/vol[1-9][0-9]*(/|$)`)

func validFNOSDirectory(folder string) bool {
	return len(folder) <= 4096 && fnosVolumePath.MatchString(folder) && path.Clean(folder) == folder && !strings.ContainsAny(folder, `:*?"<>|`) && !strings.ContainsRune(folder, 92) && !strings.ContainsFunc(folder, unicode.IsControl)
}
func validFNOSChild(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 255 && strings.TrimSpace(name) == name && !strings.ContainsAny(name, `/:*?"<>|`) && !strings.ContainsRune(name, 92) && !strings.ContainsFunc(name, unicode.IsControl)
}

type fnosDirectory struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Selectable bool   `json:"selectable"`
	Reason     string `json:"reason,omitempty"`
}
type fnosDirectoryList struct {
	Path        string          `json:"path"`
	Current     *fnosDirectory  `json:"current,omitempty"`
	Directories []fnosDirectory `json:"directories"`
}

func (rpc *fnosRPC) fnosVolumes(ctx context.Context) ([]string, error) {
	var res struct{ Array []struct{ Mountpoint string } }
	if err := rpc.call(ctx, "stor.general", nil, &res); err != nil {
		return nil, err
	}
	roots := []string{}
	for _, pool := range res.Array {
		root := "/" + strings.TrimLeft(pool.Mountpoint, "/")
		if validFNOSDirectory(root) && path.Dir(root) == "/" {
			roots = append(roots, root)
		}
	}
	sort.Strings(roots)
	return roots, nil
}

type fnosDirectoryFile struct {
	Name         string
	Dir          fnosNumber
	Link, IsLink json.RawMessage
}

func (f fnosDirectoryFile) directory() bool {
	for _, flag := range []json.RawMessage{f.Link, f.IsLink} {
		value := strings.TrimSpace(string(flag))
		if value != "" && value != "false" && value != "0" && value != "null" && value != "\"\"" {
			return false
		}
	}
	return (f.Dir == "1" || f.Dir == "true") && validFNOSChild(f.Name)
}
func (rpc *fnosRPC) directoryFiles(ctx context.Context, folder string) ([]fnosDirectoryFile, error) {
	var listing struct{ Files []fnosDirectoryFile }
	if err := rpc.call(ctx, "file.ls", map[string]any{"path": strings.TrimLeft(folder, "/")}, &listing); err != nil {
		return nil, err
	}
	return listing.Files, nil
}

func (rpc *fnosRPC) checkFNOSVolume(ctx context.Context, folder string) error {
	if !validFNOSDirectory(folder) {
		return errors.New("仅允许 /vol 开头的规范卷目录，禁止路径穿越或非法字符")
	}
	roots, err := rpc.fnosVolumes(ctx)
	if err != nil {
		return err
	}
	for _, root := range roots {
		if folder == root || strings.HasPrefix(folder, root+"/") {
			// Validate every component so a manually entered symlink cannot escape a volume.
			current := root
			if folder == root {
				return nil
			}
			for _, name := range strings.Split(strings.TrimPrefix(folder, root+"/"), "/") {
				files, err := rpc.directoryFiles(ctx, current)
				if err != nil {
					return err
				}
				found := false
				for _, file := range files {
					if file.Name == name && file.directory() {
						found = true
						break
					}
				}
				if !found {
					return errors.New("目录不存在、不是目录或为符号链接，禁止访问")
				}
				current = path.Join(current, name)
			}
			return nil
		}
	}
	return errors.New("目录不在已挂载的 NAS 卷内")
}
func (rpc *fnosRPC) composeDirectoryConflict(ctx context.Context, folder string) (string, error) {
	projects, err := rpc.composeProjects(ctx)
	if err != nil {
		return "", err
	}
	for _, project := range projects {
		root := "/" + strings.TrimLeft(project.Folder, "/")
		if project.Folder == "" {
			if file, err := composeFile(project); err == nil {
				root = path.Dir(file)
			} else {
				return "", err
			}
		}
		if !validFNOSDirectory(root) {
			return "", errors.New("已有 Compose 项目目录无效，无法安全判断嵌套关系")
		}
		if folder == root || strings.HasPrefix(folder, root+"/") || strings.HasPrefix(root, folder+"/") {
			return "已有 Compose · " + project.Name + "（禁止目录重叠或嵌套）", nil
		}
	}
	var existing struct{ Rsp struct{ ConfigFiles string } }
	err = rpc.call(ctx, "appcgi.dockermgr.composeExistingFile", map[string]any{"folder": strings.TrimLeft(folder, "/")}, &existing)
	if err != nil {
		var remote *fnosRemoteError
		if errors.As(err, &remote) {
			switch remote.code {
			case 52429058, 52429062:
				return "", nil
			case 52429061, 52429063:
				return "已有 Compose（禁止目录重叠或嵌套）", nil
			}
		}
		return "", err
	}
	if existing.Rsp.ConfigFiles != "" {
		return "已有 Compose 文件，请选择独立目录", nil
	}
	return "", nil
}
func (rpc *fnosRPC) directoryEntry(ctx context.Context, folder string) (fnosDirectory, error) {
	item := fnosDirectory{Name: path.Base(folder), Path: folder}
	if path.Dir(folder) == "/" {
		item.Reason = "卷根目录不能作为项目目录"
		return item, nil
	}
	reason, err := rpc.composeDirectoryConflict(ctx, folder)
	if err != nil {
		return item, err
	}
	item.Reason, item.Selectable = reason, reason == ""
	return item, nil
}
func (a *app) browseFNOSDirectories(w http.ResponseWriter, r *http.Request) {
	folder := r.URL.Query().Get("path")
	if folder != "" && !validFNOSDirectory(folder) {
		fail(w, 400, "目录路径无效，禁止路径穿越或非法字符")
		return
	}
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	result := fnosDirectoryList{Path: folder, Directories: []fnosDirectory{}}
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		if folder == "" {
			roots, err := rpc.fnosVolumes(ctx)
			if err != nil {
				return err
			}
			for _, root := range roots {
				result.Directories = append(result.Directories, fnosDirectory{Name: path.Base(root), Path: root, Reason: "卷根目录不能作为项目目录"})
			}
			return nil
		}
		if err := rpc.checkFNOSVolume(ctx, folder); err != nil {
			return err
		}
		files, err := rpc.directoryFiles(ctx, folder)
		if err != nil {
			return err
		}
		current, err := rpc.directoryEntry(ctx, folder)
		if err != nil {
			return err
		}
		result.Current = &current
		names := map[string]bool{}
		for _, file := range files {
			if file.directory() {
				names[file.Name] = true
			}
		}
		for name := range names {
			item, err := rpc.directoryEntry(ctx, path.Join(folder, name))
			if err != nil {
				return err
			}
			result.Directories = append(result.Directories, item)
		}
		sort.Slice(result.Directories, func(i, j int) bool { return result.Directories[i].Name < result.Directories[j].Name })
		return nil
	})
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	send(w, 200, result)
}
func (a *app) mkdirFNOSDirectory(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !validFNOSDirectory(in.Path) || !validFNOSChild(in.Name) || !validFNOSDirectory(path.Join(in.Path, in.Name)) {
		fail(w, 400, "父目录或子目录名称无效，禁止路径穿越或非法字符")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.savedFNOS(w, r)
	if !ok {
		return
	}
	folder := path.Join(in.Path, in.Name)
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name, Action: "compose_mkdir", Target: folder, Result: "发起"}
	if err := a.store.addAudit(entry); err != nil {
		internal(w, err)
		return
	}
	status := 502
	_, err := a.runFNOS(r.Context(), rec, true, func(ctx context.Context, rpc *fnosRPC) error {
		if err := rpc.checkFNOSVolume(ctx, in.Path); err != nil {
			return err
		}
		if reason, err := rpc.composeDirectoryConflict(ctx, folder); err != nil {
			return err
		} else if reason != "" {
			status = 409
			return errors.New(reason)
		}
		return rpc.call(ctx, "file.mkdir", map[string]any{"path": strings.TrimLeft(folder, "/")}, nil)
	})
	if err != nil {
		if auditErr := a.store.completeAudit(entry.ID, err.Error()); auditErr != nil {
			internal(w, auditErr)
			return
		}
		fail(w, status, err.Error())
		return
	}
	if a.finishAudit(w, entry.ID, "NAS 子目录已创建", nil) {
		send(w, 201, map[string]string{"path": folder})
	}
}
