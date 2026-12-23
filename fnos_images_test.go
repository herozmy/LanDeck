package main

import (
	"crypto/rand"
	"crypto/rsa"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const imageA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const imageB = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const otherDockerID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

type imageFixture struct {
	mu               sync.Mutex
	containers       []map[string]any
	images           []map[string]any
	downloads        []map[string]any
	mutations        []string
	failStop         bool
	failUpgrade      bool
	addAfterStop     bool
	changeBeforeTask bool
	reads            int
}

func (f *imageFixture) rpc(method string, args map[string]any) []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	succ := func(fields map[string]any) []map[string]any {
		fields["result"] = "succ"
		return []map[string]any{fields}
	}
	switch method {
	case "appcgi.dockermgr.imageList":
		f.reads++
		if f.changeBeforeTask && f.reads == 3 {
			f.containers = append(f.containers, map[string]any{"Id": strings.Repeat("c", 64), "Names": []string{"/late"}, "ImageID": imageA, "State": "running", "Project": "late"})
		}
		pages := []map[string]any{{"result": "doing", "rsp": []any{}}}
		for _, image := range f.images {
			pages = append(pages, map[string]any{"rsp": []any{image}})
		}
		return append(pages, map[string]any{"result": "succ", "rsp": []any{}})
	case "appcgi.dockermgr.imageDownloadList":
		return succ(map[string]any{"rsp": f.downloads})
	case "appcgi.dockermgr.containerList":
		pages := []map[string]any{{"result": "doing", "rsp": []any{}}}
		for _, container := range f.containers {
			pages = append(pages, map[string]any{"rsp": []any{container}})
		}
		return append(pages, map[string]any{"result": "succ", "rsp": []any{}})
	case "appcgi.dockermgr.containerStop":
		id := fmt.Sprint(args["containerId"])
		f.mutations = append(f.mutations, "stop:"+id)
		if f.failStop {
			return []map[string]any{{"result": "fail", "errno": 52428800}}
		}
		for _, c := range f.containers {
			if c["Id"] == id {
				c["State"] = "exited"
			}
		}
		if f.addAfterStop {
			f.addAfterStop = false
			f.containers = append(f.containers, map[string]any{"Id": strings.Repeat("c", 64), "Names": []string{"/late"}, "ImageID": imageA, "State": "running"})
		}
		return succ(map[string]any{})
	case "appcgi.dockermgr.imageUpgrade":
		if args["retry"] != false {
			panic("expected retry=false")
		}
		f.mutations = append(f.mutations, "upgrade:"+fmt.Sprint(args["imageId"]))
		if f.failUpgrade {
			return []map[string]any{{"result": "fail", "errno": 52428800}}
		}
		return succ(map[string]any{})
	case "appcgi.dockermgr.imagePull":
		if args["retry"] != false {
			panic("expected retry=false")
		}
		f.mutations = append(f.mutations, "pull:"+fmt.Sprint(args["fromImage"])+":"+fmt.Sprint(args["tag"]))
		return succ(map[string]any{})
	case "appcgi.dockermgr.imageRemove":
		if args["force"] != true {
			panic("expected force=true")
		}
		f.mutations = append(f.mutations, "remove:"+fmt.Sprint(args["imageId"]))
		return succ(map[string]any{})
	case "appcgi.dockermgr.imagePrune":
		f.mutations = append(f.mutations, "prune")
		return succ(map[string]any{})
	}
	return nil
}
func newImageFixture(t *testing.T) (*app, http.Handler, string, *imageFixture) {
	t.Helper()
	a, _ := testApp(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &imageFixture{images: []map[string]any{
		{"Id": imageA, "RepoTags": []string{"nginx:alpine", "alias:v1"}, "Size": "2048", "Upgradable": true, "Containers": 2},
		{"Id": imageB, "RepoTags": []string{"unused:v1"}, "Size": 1024, "Containers": 0},
	}, containers: []map[string]any{
		{"Id": mockDockerID, "Names": []string{"/web"}, "Image": "nginx:alpine", "ImageID": imageA, "State": "running", "Project": "test"},
		{"Id": otherDockerID, "Names": []string{"/shared"}, "Image": "alias:v1", "ImageID": imageA, "State": "running", "Project": "another"},
	}}
	mock := &mockFNOS{key: key, rpc: f.rpc}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	a.secure = &http.Client{Transport: &composeHTTP{t: t, content: "services:\n  web:\n    image: nginx:alpine\n  cache:\n    image: redis:7\n"}}
	h := a.routes(nil)
	in := fnosSample(address)
	in.OTP = "012345"
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	return a, h, "/api/services/" + service.ID + "/fnos", f
}
func waitImageTask(t *testing.T, h http.Handler, base string) fnosComposeTask {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		task := readJSON[fnosComposeTask](t, request(t, h, "GET", base+"/compose-task", nil, 200))
		if task.Done {
			return task
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("image task did not complete")
	return fnosComposeTask{}
}
func TestFNOSImagePreflightAndSharedComposeUpgrade(t *testing.T) {
	_, h, base, f := newImageFixture(t)
	images := readJSON[[]fnosImage](t, request(t, h, "GET", base+"/images", nil, 200))
	if len(images) != 2 || len(images[0].Containers) != 2 || !images[0].Upgradable || images[0].Size != 2048 {
		t.Fatalf("stream aggregation: %+v", images)
	}
	source := "services:\n  web:\n    image: nginx:alpine\n  cache:\n    image: redis:7\n"
	rev := composeRevision(source)
	pre := base + "/compose/test/pull-preflight?revision=" + rev
	request(t, h, "GET", base+"/compose/test/pull-preflight?revision=stale", nil, 409)
	plan := readJSON[fnosImagePlan](t, request(t, h, "GET", pre, nil, 200))
	if len(plan.Images) != 2 || plan.Images[0].Action != "imageUpgrade" || plan.Images[1].Action != "imagePull" || len(plan.Images[0].Containers) != 2 || !plan.RequiresStop {
		t.Fatalf("plan %+v", plan)
	}
	service := strings.Split(base, "/")[3]
	lock := fnosPeer(t, h, base) + "/containers/" + otherDockerID + "/lock"
	request(t, h, "PUT", lock, map[string]bool{"locked": true}, 200)
	locked := readJSON[fnosImagePlan](t, request(t, h, "GET", pre, nil, 200))
	if !locked.Blocked || !locked.Images[0].Containers[1].Locked {
		t.Fatalf("lock missing %+v", locked)
	}
	body := map[string]any{"confirmed": true, "revision": rev, "token": plan.Token, "stop_confirmed": true}
	request(t, h, "POST", base+"/compose/test/pull", body, 409)
	request(t, h, "PUT", lock, map[string]bool{"locked": false, "confirmed": true}, 200)
	body["stop_confirmed"] = false
	request(t, h, "POST", base+"/compose/test/pull", body, 409)
	body["stop_confirmed"] = true
	request(t, h, "POST", base+"/compose/test/pull", body, 202)
	task := waitImageTask(t, h, base)
	if task.Error != "" {
		t.Fatal(task.Error)
	}
	f.mu.Lock()
	mutations := append([]string(nil), f.mutations...)
	f.mu.Unlock()
	want := []string{"stop:" + mockDockerID, "stop:" + otherDockerID, "upgrade:" + imageA, "pull:redis:7"}
	if !reflect.DeepEqual(mutations, want) {
		t.Fatalf("mutations %v", mutations)
	}
	if !strings.Contains(strings.Join(task.Logs, "|"), "shared · another") {
		t.Fatal(task.Logs)
	}
	audits := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit?service_id="+service, nil, 200))
	if len(audits) == 0 || audits[0].Action != "compose_pull" {
		t.Fatal(audits)
	}
}
func TestFNOSImageMutationsAndProtection(t *testing.T) {
	_, h, base, f := newImageFixture(t)
	id := url.PathEscape(imageA)
	endpoint := base + "/images/" + id
	request(t, h, "POST", endpoint+"/remove", map[string]bool{"confirmed": true}, 409)
	request(t, h, "POST", endpoint+"/upgrade", map[string]any{"confirmed": true, "token": "stale", "stop_confirmed": true}, 409)
	request(t, h, "POST", base+"/images/prune", map[string]bool{"confirmed": false}, 400)
	f.mu.Lock()
	for _, c := range f.containers {
		c["State"] = "exited"
	}
	f.mu.Unlock()
	lock := fnosPeer(t, h, base) + "/containers/" + otherDockerID + "/lock"
	request(t, h, "PUT", lock, map[string]bool{"locked": true}, 200)
	images := readJSON[[]fnosImage](t, request(t, h, "GET", base+"/images", nil, 200))
	if len(images) != 2 || len(images[0].Containers) != 2 || images[0].Containers[0].Locked || !images[0].Containers[1].Locked {
		t.Fatalf("expected only the shared container to be locked: %+v", images)
	}
	plan := readJSON[fnosImagePlan](t, request(t, h, "GET", endpoint+"/preflight", nil, 200))
	if !plan.Blocked || plan.RequiresStop || !plan.Images[0].Containers[1].Locked {
		t.Fatalf("expected peer lock to block a stopped container: %+v", plan)
	}
	request(t, h, "POST", endpoint+"/remove", map[string]bool{"confirmed": true}, 409)
	request(t, h, "POST", endpoint+"/upgrade", map[string]any{"confirmed": true, "token": plan.Token, "stop_confirmed": true}, 409)
	request(t, h, "PUT", lock, map[string]bool{"locked": false, "confirmed": true}, 200)
	plan = readJSON[fnosImagePlan](t, request(t, h, "GET", endpoint+"/preflight", nil, 200))
	request(t, h, "POST", endpoint+"/upgrade", map[string]any{"confirmed": true, "token": plan.Token}, 202)
	if task := waitImageTask(t, h, base); task.Error != "" {
		t.Fatal(task)
	}
	request(t, h, "POST", endpoint+"/remove", map[string]bool{"confirmed": true}, 200)
	request(t, h, "POST", base+"/images/prune", map[string]bool{"confirmed": true}, 200)
	f.mu.Lock()
	defer f.mu.Unlock()
	if !reflect.DeepEqual(f.mutations, []string{"upgrade:" + imageA, "remove:" + imageA, "prune"}) {
		t.Fatal(f.mutations)
	}
}
func TestFNOSImageExecutionStopsOnFailureOrNewAssociation(t *testing.T) {
	for _, mode := range []string{"stop failure", "late association", "upgrade failure", "changed before task"} {
		t.Run(mode, func(t *testing.T) {
			_, h, base, f := newImageFixture(t)
			endpoint := base + "/images/" + url.PathEscape(imageA)
			plan := readJSON[fnosImagePlan](t, request(t, h, "GET", endpoint+"/preflight", nil, 200))
			f.mu.Lock()
			f.failStop = mode == "stop failure"
			f.addAfterStop = mode == "late association"
			f.failUpgrade = mode == "upgrade failure"
			f.changeBeforeTask = mode == "changed before task"
			f.mu.Unlock()
			request(t, h, "POST", endpoint+"/upgrade", map[string]any{"confirmed": true, "token": plan.Token, "stop_confirmed": true}, 202)
			task := waitImageTask(t, h, base)
			if task.Error == "" {
				t.Fatal("failure not surfaced", task)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			for _, m := range f.mutations {
				if strings.HasPrefix(m, "upgrade:") && mode != "upgrade failure" {
					t.Fatal("unsafe upgrade", f.mutations)
				}
			}
			if mode == "changed before task" && len(f.mutations) != 0 {
				t.Fatal(f.mutations)
			}
		})
	}
}
func TestFNOSImageBusyDownloadAndUnknownReferences(t *testing.T) {
	_, h, base, f := newImageFixture(t)
	f.mu.Lock()
	f.downloads = []map[string]any{{"id": imageA, "status": 0, "action": 1}}
	f.mu.Unlock()
	images := readJSON[[]fnosImage](t, request(t, h, "GET", base+"/images", nil, 200))
	if !images[0].Busy || images[0].Status != "升级中" {
		t.Fatal(images)
	}
	plan := readJSON[fnosImagePlan](t, request(t, h, "GET", base+"/images/"+url.PathEscape(imageA)+"/preflight", nil, 200))
	if !plan.Blocked {
		t.Fatal(plan)
	}
	request(t, h, "POST", base+"/images/prune", map[string]bool{"confirmed": true}, 409)
	request(t, h, "GET", base+"/images/short/preflight", nil, 400)
	request(t, h, "GET", base+"/images/"+strings.Repeat("c", 64)+"/preflight", nil, 409)
	if imageReference("docker.io/library/nginx") != "nginx:latest" {
		t.Fatal("docker hub alias")
	}
}
