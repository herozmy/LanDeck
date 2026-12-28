package main

import (
	"encoding/json"
	"image/png"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestEmbeddedVersion(t *testing.T) {
	raw, err := os.ReadFile("VERSION")
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.TrimSpace(string(raw)); version == "" || version != want {
		t.Fatalf("embedded version = %q, want non-empty VERSION %q", version, want)
	}
}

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
	for _, path := range []string{"/manifest.webmanifest", "/icon.svg", "/icon-192.png"} {
		if !strings.Contains(html.Body.String(), `href="`+path+`"`) {
			t.Fatalf("homepage does not link to %s", path)
		}
	}
	for _, want := range []string{
		`name="apple-mobile-web-app-capable" content="yes"`,
		`name="apple-mobile-web-app-title" content="LanDeck"`,
		`name="theme-color" media="(prefers-color-scheme: light)" content="#f3f5f8"`,
		`name="theme-color" media="(prefers-color-scheme: dark)" content="#08090c"`,
	} {
		if !strings.Contains(html.Body.String(), want) {
			t.Fatalf("homepage is missing %s", want)
		}
	}
	if !strings.Contains(get("/icon.svg").Header().Get("Content-Type"), "image/svg+xml") {
		t.Fatal("SVG icon content type is incorrect")
	}
	manifestResponse := get("/manifest.webmanifest")
	if !strings.Contains(manifestResponse.Header().Get("Content-Type"), "application/manifest+json") {
		t.Fatalf("manifest content type = %q", manifestResponse.Header().Get("Content-Type"))
	}
	manifest := manifestResponse.Body
	if !json.Valid(manifest.Bytes()) {
		t.Fatal("invalid web app manifest")
	}
	for name, size := range map[string]int{"icon-192.png": 192, "icon-512.png": 512} {
		if !strings.Contains(manifest.String(), name) {
			t.Fatalf("manifest does not include %s", name)
		}
		cfg, err := png.DecodeConfig(get("/" + name).Body)
		if err != nil || cfg.Width != size || cfg.Height != size {
			t.Fatalf("%s: %dx%d, %v", name, cfg.Width, cfg.Height, err)
		}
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
