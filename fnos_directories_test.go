package main

import (
	"crypto/rand"
	"crypto/rsa"
	"fmt"
	"net/url"
	"strings"
	"testing"
)

func TestFNOSDirectoryBrowsingAndMkdir(t *testing.T) {
	a, h, base, f := newImageFixture(t)
	// Keep the same encrypted WebSocket transport; override only directory RPCs.
	original := f.rpc
	rec, _ := a.store.get(strings.Split(base, "/")[3])
	c, err := a.fnosClient(rec, true)
	if err != nil {
		t.Fatal(err)
	}
	// The mock owns RPC dispatch; use a dedicated mock with the existing credentials.
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keyMock := &mockFNOS{key: key, rpc: func(method string, args map[string]any) []map[string]any {
		succ := func(fields map[string]any) []map[string]any {
			fields["result"] = "succ"
			return []map[string]any{fields}
		}
		switch method {
		case "appcgi.dockermgr.composeExistingFile":
			folder := fmt.Sprint(args["folder"])
			if folder == "vol1/1000/orphan" {
				return succ(map[string]any{"rsp": map[string]any{"configFiles": "docker-compose.yml"}})
			}
			if folder == "vol1/1000/native-parent/child" {
				return []map[string]any{{"result": "fail", "errno": 52429063}}
			}
			return []map[string]any{{"result": "fail", "errno": 52429058}}
		case "file.ls":
			// fnOS 1.2.0800 returns files/uver without result or errno.
			listing := func(files []any) []map[string]any {
				return []map[string]any{{"files": files, "uver": 117741847445509}}
			}
			switch args["path"] {
			case "vol1":
				return listing([]any{map[string]any{"name": "1000", "dir": 1}})
			case "vol1/1000":
				return listing([]any{
					map[string]any{"name": "test", "dir": 1}, map[string]any{"name": "free", "dir": 1}, map[string]any{"name": "orphan", "dir": 1},
					map[string]any{"name": "native-parent", "dir": 1, "link": 0},
					map[string]any{"name": "file.txt", "dir": 0}, map[string]any{"name": "../etc", "dir": 1}, map[string]any{"name": "linked", "dir": 1, "link": true},
				})
			default:
				return listing([]any{})
			}
		case "file.mkdir":
			f.mu.Lock()
			f.mutations = append(f.mutations, "mkdir:"+fmt.Sprint(args["path"]))
			f.mu.Unlock()
			return succ(map[string]any{})
		}
		return original(method, args)
	}}
	// Cached session avoids a fresh credential handshake in this second fake server.
	address, dial := mockFNOSDial(t, keyMock)
	c.url = address
	c.dial = dial
	c.session = fnosSession{token: "new-token", longToken: "long-token", key: []byte("signing key from fake fnOS")}
	roots := readJSON[fnosDirectoryList](t, request(t, h, "GET", base+"/directories", nil, 200))
	if len(roots.Directories) != 1 || roots.Directories[0].Path != "/vol1" || roots.Directories[0].Selectable {
		t.Fatal(roots)
	}
	listing := readJSON[fnosDirectoryList](t, request(t, h, "GET", base+"/directories?path="+url.QueryEscape("/vol1/1000"), nil, 200))
	if len(listing.Directories) != 4 || listing.Current.Selectable {
		t.Fatal(listing)
	}
	if !listing.Directories[0].Selectable || !listing.Directories[1].Selectable || listing.Directories[2].Selectable || listing.Directories[3].Selectable {
		t.Fatal(listing.Directories)
	}
	request(t, h, "GET", base+"/directories?path="+url.QueryEscape("/vol1/1000/linked"), nil, 502)
	request(t, h, "POST", base+"/directories", map[string]string{"path": "/vol1/1000/linked", "name": "unsafe"}, 502)
	free := readJSON[fnosDirectoryList](t, request(t, h, "GET", base+"/directories?path="+url.QueryEscape("/vol1/1000/free"), nil, 200))
	if !free.Current.Selectable {
		t.Fatal(free)
	}
	request(t, h, "POST", base+"/directories", map[string]string{"path": "/vol1/1000/test", "name": "nested"}, 409)
	request(t, h, "POST", base+"/directories", map[string]string{"path": "/vol1/1000/native-parent", "name": "child"}, 409)
	created := readJSON[map[string]string](t, request(t, h, "POST", base+"/directories", map[string]string{"path": "/vol1/1000", "name": "新项目"}, 201))
	if created["path"] != "/vol1/1000/新项目" {
		t.Fatal(created)
	}
	audits := readJSON[[]Audit](t, request(t, h, "GET", "/api/audit?service_id="+rec.ID, nil, 200))
	if audits[0].Action != "compose_mkdir" || audits[0].Result != "NAS 子目录已创建" {
		t.Fatal(audits)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.mutations) != 1 || f.mutations[0] != "mkdir:vol1/1000/新项目" {
		t.Fatal(f.mutations)
	}
}
func TestFNOSDirectoryValidation(t *testing.T) {
	_, h, base, _ := newImageFixture(t)
	for _, folder := range []string{"/etc", "/volcano/x", "/vol0/x", "/vol1/../etc", "/vol1//x", "/vol1/x/", "/vol1/x\x00y", "/vol1/a\\b", "/vol1/a:b", "/vol1/a?b"} {
		if validFNOSDirectory(folder) {
			t.Errorf("accepted %q", folder)
		}
		request(t, h, "GET", base+"/directories?path="+url.QueryEscape(folder), nil, 400)
	}
	for _, name := range []string{"", ".", "..", "../x", "a/b", "a\\b", "a:b", "a\x00b", " x"} {
		request(t, h, "POST", base+"/directories", map[string]string{"path": "/vol1/1000", "name": name}, 400)
	}
	if !validFNOSDirectory("/vol12/1000/新建目录") || !validFNOSChild("新建目录") {
		t.Fatal("valid unicode directory rejected")
	}
	request(t, h, "GET", base+"/directories?path="+url.QueryEscape("/vol99/x"), nil, 502)
}
