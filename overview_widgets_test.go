package main

import (
	"net/http"
	"reflect"
	"slices"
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
	if got := get(h); !reflect.DeepEqual(got, defaultLayout.withDefaults()) {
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
	card := OverviewWidget{ID: "service", Kind: "service_card", Title: "控制入口", Span: "full", ServiceID: service.ID}
	input.Widgets = slices.Insert(input.Widgets, 2, card)
	want := input
	want.Customized = true
	want.Widgets = append([]OverviewWidget{}, input.Widgets...)
	want.Widgets[1].Title = "快捷入口"
	want.Widgets[1].Links = []widgetLink{{"管理台", "https://pve.example:8006/#node"}, {"Wiki", "http://[::1]:3000"}}
	if saved := readJSON[overviewWidgets](t, request(t, h, "PUT", widgetsAPI, input, 200)); !reflect.DeepEqual(saved, want.withDefaults()) {
		t.Fatalf("PUT: %#v", saved)
	}
	request(t, h, "PUT", "/api/overview/pins", pins, 200)
	if got := get(h); !reflect.DeepEqual(got, want.withDefaults()) {
		t.Fatalf("GET: %#v", got)
	}
	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	restarted := newApp(reopened).routes(nil)
	if got := get(restarted); !reflect.DeepEqual(got, want.withDefaults()) {
		t.Fatalf("restart: %#v", got)
	}
	if got := readJSON[overviewPins](t, request(t, restarted, "GET", "/api/overview/pins", nil, 200)); !reflect.DeepEqual(got, pins) {
		t.Fatalf("pins: %#v", got)
	}
	request(t, restarted, "DELETE", "/api/services/"+service.ID, nil, 204)
	want.Widgets = append(want.Widgets[:2:2], want.Widgets[3:]...)
	if got := get(restarted); !reflect.DeepEqual(got, want.withDefaults()) {
		t.Fatalf("only service cards should be removed on service deletion: %#v", got)
	}
	request(t, restarted, "PUT", widgetsAPI, defaultLayout, 200)
	defaultLayout.Customized = true
	if got := get(restarted); !reflect.DeepEqual(got, defaultLayout.withDefaults()) {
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
		{"service card without binding", func(w *OverviewWidget) { w.Kind = "service_card" }},
		{"service card with unknown binding", func(w *OverviewWidget) { w.Kind, w.ServiceID = "service_card", "unknown" }},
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

func TestFNOSWidgetsRequireNASAndPersist(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	nas := readJSON[Service](t, request(t, h, "POST", "/api/services", fnosSample("http://nas.invalid:5666"), 201))
	pve := readJSON[Service](t, request(t, h, "POST", "/api/services", pveSample("token"), 201))
	layout := overviewWidgets{Trigger: "always", Customized: true}
	for _, kind := range []string{"fnos_host", "fnos_storage", "fnos_docker", "fnos_audit"} {
		layout.Widgets = append(layout.Widgets, OverviewWidget{ID: kind, Kind: kind, Title: kind, Span: "1", ServiceID: nas.ID})
	}
	for _, id := range []string{"", pve.ID, "missing"} {
		invalid := layout.Widgets[0]
		invalid.ServiceID = id
		request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "always", Widgets: []OverviewWidget{invalid}}, 400)
	}
	invalid := layout.Widgets[0]
	invalid.Node = "not-a-fnos-field"
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "always", Widgets: []OverviewWidget{invalid}}, 400)
	request(t, h, "PUT", widgetsAPI, layout, 200)
	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	h = newApp(reopened).routes(nil)
	if got := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200)); !reflect.DeepEqual(got, layout.withDefaults()) {
		t.Fatalf("widgets after reopen: %+v", got)
	}
	request(t, h, "DELETE", "/api/services/"+nas.ID, nil, 204)
	layout.Widgets[0].Span = "full"
	request(t, h, "PUT", widgetsAPI, layout, 200)
	layout.Widgets[0].ID = "new-invalid-binding"
	request(t, h, "PUT", widgetsAPI, layout, 400)
}

func TestServiceCardsSyncLegacyPins(t *testing.T) {
	a, _ := testApp(t)
	h := a.routes(nil)
	first := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("Wiki", "http://wiki.invalid"), 201))
	second := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("NAS", "http://nas.invalid"), 201))
	card := OverviewWidget{ID: "card", Kind: "service_card", Title: "自定义标题", Span: "full", ServiceID: first.ID}
	other := OverviewWidget{ID: "other", Kind: "service_card", Title: "另一张", Span: "1", ServiceID: second.ID}
	note := OverviewWidget{ID: "note", Kind: "custom_notes", Title: "备忘", Span: "1"}
	layout := overviewWidgets{Widgets: []OverviewWidget{card, note, other}}
	request(t, h, "PUT", widgetsAPI, layout, 200)
	checkPins := func(want []string) {
		t.Helper()
		if got := readJSON[overviewPins](t, request(t, h, "GET", "/api/overview/pins", nil, 200)); !reflect.DeepEqual(got.PinnedIDs, want) {
			t.Fatalf("pins = %v, want %v", got.PinnedIDs, want)
		}
	}
	checkPins([]string{first.ID, second.ID})
	layout.Widgets[2].ServiceID = first.ID
	request(t, h, "PUT", widgetsAPI, layout, 400)
	checkPins([]string{first.ID, second.ID})
	request(t, h, "PUT", "/api/overview/pins", overviewPins{PinnedIDs: []string{second.ID, first.ID}}, 200)
	if got := readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200)); !reflect.DeepEqual(got.Widgets, []OverviewWidget{other, note, card}) {
		t.Fatalf("legacy order lost mixed order or card settings: %+v", got)
	}
	card.ServiceID = second.ID
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Trigger: "sparse", Widgets: []OverviewWidget{note, card}}, 200)
	checkPins([]string{second.ID})
	request(t, h, "PUT", widgetsAPI, overviewWidgets{Widgets: []OverviewWidget{}}, 200)
	checkPins([]string{})
}

func TestLegacyDefaultPVEWidgets(t *testing.T) {
	st := state{
		Services: map[string]record{
			"pve": {Service: Service{ID: "pve", Name: "PVE", Adapter: "pve"}},
			"nas": {Service: Service{ID: "nas", Name: "NAS", Adapter: "fnos"}},
		},
		PinnedIDs: []string{"nas", "pve"},
	}
	if err := st.migrateOverviewPins(); err != nil {
		t.Fatal(err)
	}
	want := []string{"service_card", "service_card", "pve_node", "pve_guests", "pve_audit"}
	var kinds []string
	for _, widget := range st.OverviewWidgets.Widgets {
		kinds = append(kinds, widget.Kind)
		if widget.Kind != "service_card" && widget.ServiceID != "pve" {
			t.Fatalf("legacy PVE module has incorrect binding: %+v", widget)
		}
	}
	if !slices.Equal(kinds, want) {
		t.Fatalf("migrated modules = %v, want %v", kinds, want)
	}
}

func TestOverviewLayoutsAreIndependent(t *testing.T) {
	a, dir := testApp(t)
	h := a.routes(nil)
	wiki := readJSON[Service](t, request(t, h, "POST", "/api/services", sample("Wiki", "http://wiki.invalid"), 201))
	nas := readJSON[Service](t, request(t, h, "POST", "/api/services", fnosSample("http://nas.invalid:5666"), 201))
	card := OverviewWidget{ID: "wiki", Kind: "service_card", Title: "PC Wiki", Span: "1", ServiceID: wiki.ID}
	mobileCard := card
	mobileCard.Title, mobileCard.Span = "手机 Wiki", "full"
	storage := OverviewWidget{ID: "storage", Kind: "fnos_storage", Title: "NAS 存储", Span: "1", ServiceID: nas.ID}
	mobile := []OverviewWidget{storage, mobileCard}

	request(t, h, "PUT", widgetsAPI, map[string]any{"mobile_widgets": mobile, "mobile_columns": "2"}, 200)
	desktop := []OverviewWidget{card, storage}
	request(t, h, "PUT", widgetsAPI, map[string]any{"trigger": "always", "widgets": desktop, "desktop_columns": "3"}, 200)
	desktop[1], desktop[0] = desktop[0], desktop[1]
	request(t, h, "PUT", widgetsAPI, map[string]any{"trigger": "sparse", "widgets": desktop}, 200)
	request(t, h, "PUT", widgetsAPI, map[string]string{"mobile_columns": "1"}, 200)
	for _, body := range []any{
		map[string]any{"mobile_widgets": []OverviewWidget{storage, storage}},
		map[string]any{"mobile_widgets": []OverviewWidget{{ID: "bad", Kind: "bad", Title: "无效", Span: "1"}}},
		map[string]any{"mobile_widgets": []OverviewWidget{{
			ID: "missing", Kind: "service_card", Title: "无效", Span: "1", ServiceID: "missing",
		}}},
		map[string]any{"mobile_widgets": []OverviewWidget{{
			ID: "bad-nas", Kind: "fnos_storage", Title: "无效", Span: "1", ServiceID: wiki.ID,
		}}},
		map[string]any{"widgets": []OverviewWidget{}, "mobile_widgets": []OverviewWidget{storage, storage}},
		map[string]any{"widgets": []OverviewWidget{}, "mobile_widgets": nil},
		map[string]string{"mobile_columns": "3"},
	} {
		request(t, h, "PUT", widgetsAPI, body, 400)
	}

	a.store.close()
	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	h = newApp(reopened).routes(nil)
	get := func() overviewWidgets {
		t.Helper()
		return readJSON[overviewWidgets](t, request(t, h, "GET", widgetsAPI, nil, 200))
	}
	want := overviewWidgets{Trigger: "sparse", Customized: true, Widgets: desktop, DesktopColumns: "3",
		MobileWidgets: mobile, MobileCustomized: true, MobileColumns: "1"}
	if got := get(); !reflect.DeepEqual(got, want) {
		t.Fatalf("reopened layout: %+v", got)
	}
	checkPins := func(want []string) {
		t.Helper()
		if got := readJSON[overviewPins](t, request(t, h, "GET", "/api/overview/pins", nil, 200)); !reflect.DeepEqual(got.PinnedIDs, want) {
			t.Fatalf("pins = %v, want %v", got.PinnedIDs, want)
		}
	}
	mobile[1], mobile[0] = mobile[0], mobile[1]
	request(t, h, "PUT", widgetsAPI, map[string]any{"mobile_widgets": mobile}, 200)
	checkPins([]string{wiki.ID})
	if got := get(); !reflect.DeepEqual(got.Widgets, desktop) {
		t.Fatalf("mobile reorder changed the desktop widgets: %+v", got)
	}

	request(t, h, "PUT", "/api/overview/pins", overviewPins{PinnedIDs: []string{}}, 200)
	if got := get(); !reflect.DeepEqual(got.MobileWidgets, mobile) {
		t.Fatalf("desktop unpin changed the mobile widgets: %+v", got)
	}
	request(t, h, "PUT", "/api/overview/pins", overviewPins{PinnedIDs: []string{wiki.ID}}, 200)
	request(t, h, "DELETE", "/api/services/"+wiki.ID, nil, 204)
	if got := get(); !reflect.DeepEqual(got.Widgets, []OverviewWidget{storage}) || !reflect.DeepEqual(got.MobileWidgets, got.Widgets) {
		t.Fatalf("delete did not clean both layouts: %+v", got)
	}
	request(t, h, "PUT", widgetsAPI, map[string]any{"mobile_widgets": []OverviewWidget{}}, 200)
	if got := get(); len(got.MobileWidgets) != 0 || !got.MobileCustomized || !reflect.DeepEqual(got.Widgets, []OverviewWidget{storage}) {
		t.Fatalf("mobile clear changed desktop or lost customization: %+v", got)
	}
}
