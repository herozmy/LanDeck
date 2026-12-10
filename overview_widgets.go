package main

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

type OverviewWidget struct {
	ID        string       `json:"id"`
	Kind      string       `json:"kind"`
	Title     string       `json:"title"`
	Span      string       `json:"span"`
	ServiceID string       `json:"service_id,omitempty"`
	Node      string       `json:"node,omitempty"`
	Links     []widgetLink `json:"links,omitempty"`
	Notes     []widgetNote `json:"notes,omitempty"`
}

type widgetLink struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

type widgetNote struct {
	Label string `json:"label"`
	Text  string `json:"text"`
}

type overviewWidgets struct {
	Trigger    string           `json:"trigger"`
	Customized bool             `json:"customized"`
	Widgets    []OverviewWidget `json:"widgets"`
}

func (a *app) listWidgets(w http.ResponseWriter, _ *http.Request) {
	a.store.mu.RLock()
	layout := a.store.state.OverviewWidgets
	a.store.mu.RUnlock()
	if layout.Trigger == "" {
		layout.Trigger = "sparse"
	}
	if layout.Widgets == nil {
		layout.Widgets = []OverviewWidget{}
	}
	send(w, 200, layout)
}

func (a *app) saveWidgets(w http.ResponseWriter, r *http.Request) {
	var in overviewWidgets
	if !decode(w, r, &in) {
		return
	}
	if in.Trigger != "sparse" && in.Trigger != "always" {
		fail(w, 400, "补位触发条件必须为 sparse 或 always")
		return
	}
	if in.Widgets == nil {
		fail(w, 400, "请提交补位模块列表")
		return
	}
	seen := make(map[string]bool, len(in.Widgets))
	for i := range in.Widgets {
		widget := &in.Widgets[i]
		if err := widget.validate(); err != nil {
			fail(w, 400, fmt.Sprintf("第 %d 个补位模块：%s", i+1, err))
			return
		}
		if seen[widget.ID] {
			fail(w, 400, "补位模块 ID 不可重复")
			return
		}
		seen[widget.ID] = true
	}
	in.Customized = true
	if err := a.store.update(func(st *state) error {
		st.OverviewWidgets = in
		return nil
	}); err != nil {
		internal(w, err)
		return
	}
	send(w, 200, in)
}

func widgetLabel(s string, limit int) bool {
	return s != "" && utf8.RuneCountInString(s) <= limit && strings.IndexFunc(s, unicode.IsControl) == -1
}

func (w *OverviewWidget) validate() error {
	pve := slices.Contains([]string{"pve_node", "pve_guests", "pve_audit"}, w.Kind)
	if !pve && !slices.Contains([]string{"host_summary", "recent_audit", "custom_links", "custom_notes"}, w.Kind) {
		return fmt.Errorf("补位模块类型无效")
	}
	if w.Span != "1" && w.Span != "full" {
		return fmt.Errorf("补位模块宽度必须为 1 或 full")
	}
	w.Title = strings.TrimSpace(w.Title)
	if !widgetLabel(w.ID, 128) || strings.TrimSpace(w.ID) != w.ID || !widgetLabel(w.Title, 80) {
		return fmt.Errorf("请填写有效的模块 ID 和标题（标题最多 80 字）")
	}
	if w.ServiceID != "" && ((!pve && w.Kind != "recent_audit") || !widgetLabel(w.ServiceID, 128) || strings.TrimSpace(w.ServiceID) != w.ServiceID) {
		return fmt.Errorf("模块关联服务无效")
	}
	if w.Node != "" && (!pve || !nodeName.MatchString(w.Node)) {
		return fmt.Errorf("PVE 节点名无效")
	}
	if (w.Kind != "custom_links" && len(w.Links) > 0) || (w.Kind != "custom_notes" && len(w.Notes) > 0) {
		return fmt.Errorf("模块类型与内容不匹配")
	}
	for i := range w.Links {
		link := &w.Links[i]
		link.Label, link.URL = strings.TrimSpace(link.Label), strings.TrimSpace(link.URL)
		if !widgetLabel(link.Label, 80) || !validURL(link.URL, false) || strings.IndexFunc(link.URL, unicode.IsControl) != -1 {
			return fmt.Errorf("快捷入口需要有效名称和 http:// 或 https:// URL")
		}
	}
	for i := range w.Notes {
		note := &w.Notes[i]
		note.Label, note.Text = strings.TrimSpace(note.Label), strings.TrimSpace(note.Text)
		if !widgetLabel(note.Label, 80) || note.Text == "" || utf8.RuneCountInString(note.Text) > 2000 ||
			strings.IndexFunc(note.Text, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) != -1 {
			return fmt.Errorf("备忘需要有效标签和正文（正文最多 2000 字）")
		}
	}
	return nil
}
