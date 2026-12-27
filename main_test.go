package main

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEmbeddedFrontend(t *testing.T) {
	assets, err := fs.Sub(frontend, "web/dist")
	if err != nil {
		t.Fatal(err)
	}
	h := http.FileServerFS(assets)
	get := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != http.StatusOK || res.Body.Len() == 0 {
			t.Fatalf("embedded %s: status %d, %d bytes", path, res.Code, res.Body.Len())
		}
		return res
	}

	html := get("/")
	if !strings.Contains(html.Header().Get("Content-Type"), "text/html") || !strings.Contains(html.Body.String(), "<title>LanDeck · 家庭网络枢纽</title>") {
		t.Fatal("homepage is missing")
	}
	refs := strings.Split(html.Body.String(), `"`)
	for _, suffix := range []string{".css", ".js"} {
		found := false
		for _, ref := range refs {
			if strings.HasPrefix(ref, "/assets/") && strings.HasSuffix(ref, suffix) {
				get(ref)
				found = true
			}
		}
		if !found {
			t.Fatalf("missing %s asset", suffix)
		}
	}
}
