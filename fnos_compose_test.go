package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type composeHTTP struct {
	t       *testing.T
	mu      sync.Mutex
	content string
	uploads int
}

func fnosPeer(t *testing.T, h http.Handler, base string) string {
	t.Helper()
	first := readJSON[Service](t, request(t, h, "GET", strings.TrimSuffix(base, "/fnos"), nil, 200))
	in := fnosSample(first.URL + "/")
	in.Name = "同一台飞牛的第二条记录"
	peer := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	if peer.ID == first.ID {
		t.Fatal("expected separate service IDs")
	}
	return "/api/services/" + peer.ID + "/fnos"
}

func (h *composeHTTP) RoundTrip(r *http.Request) (*http.Response, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r.URL.Path == "/upload" {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			h.t.Fatal(err)
		}
		f, _, err := r.FormFile("trim-upload-file")
		if err != nil {
			h.t.Fatal(err)
		}
		defer f.Close()
		b, _ := io.ReadAll(f)
		mac := hmac.New(sha256.New, []byte("signing key from fake fnOS"))
		mac.Write([]byte(r.Header.Get("Trim-Path")))
		if r.Header.Get("Trim-Sign") != base64.StdEncoding.EncodeToString(mac.Sum(nil)) || r.Header.Get("Trim-Token") == "" {
			h.t.Error("missing signed upload authentication")
		}
		h.content = string(b)
		h.uploads++
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("")), Header: make(http.Header)}, nil
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(h.content)), Header: make(http.Header)}, nil
}

func TestFNOSComposeEditingAndDeploy(t *testing.T) {
	a, _ := testApp(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockFNOS{key: key}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	source := "services:\n  web:\n    image: nginx:alpine\n"
	transport := &composeHTTP{t: t, content: source}
	a.secure = &http.Client{Transport: transport}
	h := a.routes(nil)
	in := fnosSample(address)
	in.OTP = "012345"
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + service.ID + "/fnos"
	projects := readJSON[[]fnosComposeProject](t, request(t, h, "GET", base+"/compose", nil, 200))
	if len(projects) != 1 || projects[0].Name != "test" {
		t.Fatal(projects)
	}
	config := readJSON[map[string]string](t, request(t, h, "GET", base+"/compose/test", nil, 200))
	if config["content"] != source {
		t.Fatal(config)
	}
	request(t, h, "PUT", base+"/compose/test", map[string]any{"content": "services: [", "revision": config["revision"]}, 400)
	request(t, h, "PUT", base+"/compose/test", map[string]any{"content": source, "revision": "stale"}, 409)
	lock := fnosPeer(t, h, base) + "/containers/" + mockDockerID + "/lock"
	request(t, h, "PUT", lock, map[string]bool{"locked": true}, 200)
	request(t, h, "PUT", base+"/compose/test", map[string]any{"content": source, "revision": config["revision"]}, 409)
	request(t, h, "POST", base+"/compose/test/deploy", map[string]any{"confirmed": true, "revision": config["revision"]}, 409)
	request(t, h, "PUT", lock, map[string]bool{"locked": false, "confirmed": true}, 200)
	updated := source + "# edited\n"
	result := readJSON[map[string]string](t, request(t, h, "PUT", base+"/compose/test", map[string]any{"content": updated, "revision": config["revision"]}, 200))
	transport.mu.Lock()
	uploads := transport.uploads
	transport.mu.Unlock()
	if uploads != 1 {
		t.Fatalf("uploads %d", uploads)
	}
	request(t, h, "POST", base+"/compose/test/deploy", map[string]any{"confirmed": false, "revision": result["revision"]}, 400)
	request(t, h, "POST", base+"/compose/test/deploy", map[string]any{"confirmed": true, "revision": result["revision"]}, 202)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		task := readJSON[fnosComposeTask](t, request(t, h, "GET", base+"/compose-task", nil, 200))
		if task.Done {
			if task.Error != "" || strings.Join(task.Logs, "|") != "pulling image|container started" {
				t.Fatalf("task %+v", task)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("deployment did not complete")
}

func TestFNOSComposeBusyAndValidation(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", fnosSample("http://nas.invalid:5666"), 201))
	base := "/api/services/" + service.ID + "/fnos"
	peer := fnosPeer(t, h, base)
	task := a.startComposeTask(record{Service: service}, "test", "deploy")
	request(t, h, "PUT", base+"/compose/test", map[string]any{"content": "services:\n  web:\n    image: nginx"}, 409)
	request(t, h, "PUT", base+"/containers/"+mockDockerID+"/lock", map[string]bool{"locked": true}, 409)
	request(t, h, "POST", base+"/containers/"+mockDockerID+"/power", map[string]any{"action": "start"}, 409)
	request(t, h, "POST", base+"/compose/test/deploy", map[string]any{"confirmed": true, "revision": "x"}, 409)
	request(t, h, "PUT", peer+"/containers/"+mockDockerID+"/lock", map[string]bool{"locked": true}, 409)
	request(t, h, "POST", peer+"/containers/"+mockDockerID+"/power", map[string]any{"action": "start"}, 409)
	request(t, h, "POST", peer+"/images/"+imageA+"/remove", map[string]bool{"confirmed": true}, 409)
	other := readJSON[Service](t, request(t, h, "POST", "/api/services", fnosSample("http://other-nas.invalid:5666"), 201))
	otherLock := "/api/services/" + other.ID + "/fnos/containers/" + mockDockerID + "/lock"
	request(t, h, "PUT", otherLock, map[string]bool{"locked": true}, 200)
	if a.store.locked(fnosLockKey(record{Service: service}, mockDockerID)) {
		t.Fatal("a different device with the same container ID must have independent locks")
	}
	task.Done = true
	request(t, h, "PUT", peer+"/containers/"+mockDockerID+"/lock", map[string]bool{"locked": true}, 200)
	request(t, h, "PUT", base+"/compose/test", map[string]any{"content": "services:\n  web:\n    image: nginx", "create": true, "folder": "/vol1/../etc"}, 400)
	for _, content := range []string{"foo: bar", "services: []", "services:\n  web: nginx", "services: {web: {image: nginx}}\n---\nx: y", "services: {web: {image: nginx, image: alpine}}"} {
		if validateCompose(content) == nil {
			t.Errorf("accepted %q", content)
		}
	}
	if _, err := composeFile(fnosComposeProject{ConfigFiles: "/vol1/../etc/a.yml"}); err == nil {
		t.Error("accepted traversal")
	}
}

func TestFNOSComposeImages(t *testing.T) {
	images, err := fnosComposeImages("services:\n  web:\n    image: nginx:alpine\n  api:\n    image: localhost:5000/acme/api:v2\n  worker:\n    image: busybox\n  build-only:\n    build: .\n  duplicate:\n    image: nginx:alpine\n  default-tag-alias:\n    image: busybox:latest\n")
	if err != nil {
		t.Fatal(err)
	}
	want := []fnosComposeImage{
		{Reference: "busybox:latest", Name: "busybox", Tag: "latest"},
		{Reference: "localhost:5000/acme/api:v2", Name: "localhost:5000/acme/api", Tag: "v2"},
		{Reference: "nginx:alpine", Name: "nginx", Tag: "alpine"},
	}
	if !reflect.DeepEqual(images, want) {
		t.Fatalf("images = %#v, want %#v", images, want)
	}
	variableImage := "services:\n  web:\n    image: $" + "{IMAGE:-nginx}\n"
	for _, source := range []string{
		variableImage,
		"services:\n  web:\n    image: nginx@sha256:deadbeef\n",
		"services:\n  web:\n    build: .\n",
	} {
		if _, err := fnosComposeImages(source); err == nil {
			t.Errorf("accepted unsupported or image-free Compose config %q", source)
		}
	}
}

func TestFNOSComposePullSubmitsUniqueImagesAndChecksRevision(t *testing.T) {
	a, _ := testApp(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockFNOS{key: key}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	source := "services:\n  web:\n    image: nginx:alpine\n  api:\n    image: localhost:5000/acme/api:v2\n  duplicate:\n    image: nginx:alpine\n"
	a.secure = &http.Client{Transport: &composeHTTP{t: t, content: source}}
	h := a.routes(nil)
	in := fnosSample(address)
	in.OTP = "012345"
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + service.ID + "/fnos/compose/test/pull"
	revision := composeRevision(source)
	request(t, h, "POST", base, map[string]any{"confirmed": false, "revision": revision}, 400)
	request(t, h, "POST", base, map[string]any{"confirmed": true, "revision": "stale", "token": "stale"}, 409)
	plan := readJSON[fnosImagePlan](t, request(t, h, "GET", base+"-preflight?revision="+revision, nil, 200))
	request(t, h, "POST", base, map[string]any{"confirmed": true, "revision": revision, "token": plan.Token}, 202)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		task := readJSON[fnosComposeTask](t, request(t, h, "GET", "/api/services/"+service.ID+"/fnos/compose-task", nil, 200))
		if task.Done {
			wantLogs := []string{"已提交首次拉取：localhost:5000/acme/api:v2", "已提交首次拉取：nginx:alpine", "镜像更新请求已提交；请刷新 Docker 镜像页查看飞牛后台进度"}
			if task.Action != "pull" || task.Error != "" || !reflect.DeepEqual(task.Logs, wantLogs) {
				t.Fatalf("unexpected pull task: %+v", task)
			}
			mock.mu.Lock()
			pulls := append([]string(nil), mock.pulls...)
			mock.mu.Unlock()
			if !reflect.DeepEqual(pulls, []string{"localhost:5000/acme/api:v2", "nginx:alpine"}) {
				t.Fatalf("imagePull requests = %v", pulls)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("image pull requests did not finish submitting")
}

func TestFNOSComposeProjectPowerProtectsLockedContainers(t *testing.T) {
	a, _ := testApp(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mock := &mockFNOS{key: key}
	address, dial := mockFNOSDial(t, mock)
	a.dialTCP = dial
	h := a.routes(nil)
	in := fnosSample(address)
	in.OTP = "012345"
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", in, 201))
	base := "/api/services/" + service.ID + "/fnos"
	peer := fnosPeer(t, h, base)
	request(t, h, "PUT", peer+"/containers/"+mockDockerID+"/lock", map[string]bool{"locked": true}, 200)
	request(t, h, "POST", base+"/compose/test/power", map[string]any{"action": "stop", "confirmed": false}, 400)
	lock := base + "/containers/" + mockDockerID + "/lock"
	request(t, h, "PUT", lock, map[string]bool{"locked": false}, 400)
	for _, action := range []string{"start", "stop", "restart"} {
		body := map[string]any{"action": action, "confirmed": true}
		request(t, h, "POST", base+"/containers/"+mockDockerID+"/power", body, 409)
		request(t, h, "POST", base+"/compose/test/power", body, 409)
	}
	result := readJSON[map[string]bool](t, request(t, h, "PUT", lock, map[string]bool{"locked": false, "confirmed": true}, 200))
	if !reflect.DeepEqual(result, map[string]bool{"locked": false}) {
		t.Fatalf("unexpected unlock response: %v", result)
	}
	request(t, h, "POST", base+"/compose/test/power", map[string]any{"action": "stop", "confirmed": true}, 202)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		task := readJSON[fnosComposeTask](t, request(t, h, "GET", base+"/compose-task", nil, 200))
		if task.Done {
			if task.Action != "stop" || task.Error != "" || len(task.Logs) != 2 {
				t.Fatalf("unexpected project operation task: %+v", task)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("project operation did not complete")
}
