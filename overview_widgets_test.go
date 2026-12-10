package main

import (
	"net/http"
	"reflect"
	"strings"
	"testing"
)

const widgetsAPI = "/api/overview/widgets"

func TestOverviewWidgetsPersistence(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	get := func(h http.Handler) overviewWidgets {
		t.Helper()
		return readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200))
	}
	defaultLayout := overviewWidgets{Trigger: "sparse", Widgets: []OverviewWidget{}}
	if got := get(h); !reflect.DeepEqual(got, defaultLayout) {
		t.Fatalf("defaults: %#v", got)
	}
	service := readJSON[Service](t, request(t, h, "POST", "/api/services", pveSample("token"), 201))
	pins := overviewPins{PinnedIDs: []string{service.ID}}
	request(t, h, "PUT", "/api/overview/pins", pins, 200)
	input := overviewWidgets{Trigger: "always", Widgets: []OverviewWidget{
		{ID: "node", Kind: "pve_node", Title: "J4125", Span: "1", ServiceID: service.ID, Node: "pve-1"},
		{ID: "links", Kind: "custom_links", Title: " 快捷入口 ", Span: "1", Links: []widgetLink{{" 管理台 ", " https://pve.example:8006/#node "}, {"Wiki", "http://[::1]:3000"}}},
		{ID: "notes", Kind: "custom_notes", Title: "拓扑", Span: "full", Notes: []widgetNote{{"VLAN", "主机 1\n主机 2"}}},
		{ID: "audit", Kind: "recent_audit", Title: "日志", Span: "full", ServiceID: service.ID},
	}}
	want := input
	want.Customized = true
	want.Widgets = append([]OverviewWidget{}, input.Widgets...)
	want.Widgets[1].Title = "快捷入口"
	want.Widgets[1].Links = []widgetLink{{"管理台", "https://pve.example:8006/#node"}, {"Wiki", "http://[::1]:3000"}}
	if saved := readJSON[overviewWidgets](t, request(t, h, "PUT", widgetsAPI, input, 200)); !reflect.DeepEqual(saved, want) {
		t.Fatalf("PUT: %#v", saved)
	}
	request(t, h, "PUT", "/api/overview/pins", pins, 200)
	if got := get(h); !reflect.DeepEqual(got, want) {
		t.Fatalf("GET: %#v", got)
	}
	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	restarted := newApp(reopened).routes(nil)
	if got := get(restarted); !reflect.DeepEqual(got, want) {
		t.Fatalf("restart: %#v", got)
	}
	if got := readJSON[overviewPins](t, request(t, restarted, "GET", "/api/overview/pins", nil, 200)); !reflect.DeepEqual(got, pins) {
		t.Fatalf("pins: %#v", got)
	}
	request(t, restarted, "DELETE", "/api/services/"+service.ID, nil, 204)
	if got := get(restarted); !reflect.DeepEqual(got, want) {
		t.Fatalf("widget references should survive service removal: %#v", got)
	}
	request(t, restarted, "PUT", widgetsAPI, defaultLayout, 200)
	defaultLayout.Customized = true
	if got := get(restarted); !reflect.DeepEqual(got, defaultLayout) {
		t.Fatalf("cleared layout: %#v", got)
	}
}

func TestOverviewWidgetValidation(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	base := OverviewWidget{ID: "one", Kind: "pve_guests", Title: "速览", Span: "1"}
	cases := []struct {
		name   string
		change func(*OverviewWidget)
	}{
		{"kind", func(w *OverviewWidget) { w.Kind = "other" }},
		{"span", func(w *OverviewWidget) { w.Span = "2" }},
		{"blank title", func(w *OverviewWidget) { w.Title = " " }},
		{"invalid id", func(w *OverviewWidget) { w.ID = "\x00" }},
		{"invalid node", func(w *OverviewWidget) { w.Node = "../pve" }},
		{"irrelevant links", func(w *OverviewWidget) { w.Links = []widgetLink{{"A", "http://example.com"}} }},
		{"blank note", func(w *OverviewWidget) { w.Kind, w.Notes = "custom_notes", []widgetNote{{"A", " "}} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			widget := base
			tc.change(&widget)
			res := request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "always", Widgets: []OverviewWidget{widget}}, 400)
			if err := readJSON[map[string]string](t, res)["error"]; err == "" {
				t.Fatal("missing error")
			}
		})
	}
	for _, raw := range []string{"javascript:alert(1)", "data:text/html,hi", "//example.com", "ftp://example.com", "https:///foo", "http://a:99999", "http://user:pass@example.com", "https://bad host"} {
		t.Run(raw, func(t *testing.T) {
			widget := base
			widget.Kind, widget.Links = "custom_links", []widgetLink{{"入口", raw}}
			res := request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "always", Widgets: []OverviewWidget{widget}}, 400)
			if err := readJSON[map[string]string](t, res)["error"]; !strings.Contains(err, "http:// 或 https://") {
				t.Fatalf("unexpected error: %s", err)
			}
		})
	}
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "never", Widgets: []OverviewWidget{base}}, 400)
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "sparse", Widgets: []OverviewWidget{base, base}}, 400)
	request(t, h, "PUT", widgetsAPI, map[string]string{"trigger": "sparse"}, 400)
	request(t, h, "PUT", widgetsAPI, map[string]any{"trigger": "sparse", "widgets": []int{}, "unknown": true}, 400)
	got := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200))
	if got.Customized || got.Trigger != "sparse" || got.Widgets == nil || len(got.Widgets) != 0 {
		t.Fatalf("rejected writes changed layout: %#v", got)
	}
}
