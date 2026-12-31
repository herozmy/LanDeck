package app

import (
	"bytes"
	"encoding/json"
	"errors"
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
	Trigger          string           `json:"trigger"`
	Customized       bool             `json:"customized"`
	Widgets          []OverviewWidget `json:"widgets"`
	DesktopColumns   string           `json:"desktop_columns,omitempty"`
	MobileWidgets    []OverviewWidget `json:"mobile_widgets,omitzero"`
	MobileCustomized bool             `json:"mobile_customized,omitempty"`
	MobileColumns    string           `json:"mobile_columns,omitempty"`
}

func (st *state) migrateOverviewPins() error {
	legacyWidgets := st.OverviewWidgets.Widgets
	st.OverviewWidgets.Widgets = nil
	st.setOverviewPins(st.PinnedIDs)
	st.OverviewWidgets.Widgets = append(st.OverviewWidgets.Widgets, legacyWidgets...)
	if !st.OverviewWidgets.Customized && st.OverviewWidgets.Trigger != "always" && len(legacyWidgets) == 0 {
		for _, id := range st.PinnedIDs {
			if st.Services[id].Adapter != "pve" {
				continue
			}
			for _, widget := range []OverviewWidget{
				{Kind: "pve_node", Title: "PVE 节点资源"},
				{Kind: "pve_guests", Title: "PVE 实例速览"},
				{Kind: "pve_audit", Title: "PVE 操作动态"},
			} {
				widget.ID, widget.Span, widget.ServiceID = "auto-"+widget.Kind, "1", id
				st.OverviewWidgets.Widgets = append(st.OverviewWidgets.Widgets, widget)
			}
			break
		}
	}
	return nil
}

func (st *state) setOverviewPins(ids []string) {
	existing := map[string]OverviewWidget{}
	for _, widget := range st.OverviewWidgets.Widgets {
		if widget.Kind == "service_card" {
			existing[widget.ServiceID] = widget
		}
	}
	cards := make([]OverviewWidget, 0, len(ids))
	seen := map[string]bool{}
	st.PinnedIDs = make([]string, 0, len(ids))
	for _, id := range ids {
		service, ok := st.Services[id]
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		st.PinnedIDs = append(st.PinnedIDs, id)
		card, ok := existing[id]
		if !ok {
			title := strings.TrimSpace(strings.Map(func(r rune) rune {
				if unicode.IsControl(r) {
					return ' '
				}
				return r
			}, service.Name))
			if !widgetLabel(title, 240) {
				title = "服务卡片"
			}
			card = OverviewWidget{ID: randomID(), Kind: "service_card", Title: title, Span: "1", ServiceID: id}
		}
		cards = append(cards, card)
	}
	widgets := make([]OverviewWidget, 0, len(st.OverviewWidgets.Widgets)+len(cards))
	for _, widget := range st.OverviewWidgets.Widgets {
		if widget.Kind != "service_card" {
			widgets = append(widgets, widget)
		} else if len(cards) > 0 {
			widgets = append(widgets, cards[0])
			cards = cards[1:]
		}
	}
	st.OverviewWidgets.Widgets = append(widgets, cards...)
	st.OverviewWidgets.MobileWidgets = removeServiceCards(st.OverviewWidgets.MobileWidgets, func(id string) bool {
		_, exists := st.Services[id]
		return !exists
	})
}

func (a *app) listWidgets(w http.ResponseWriter, _ *http.Request) {
	a.store.mu.RLock()
	layout := a.store.state.OverviewWidgets
	a.store.mu.RUnlock()
	send(w, 200, layout.withDefaults())
}

func (layout overviewWidgets) withDefaults() overviewWidgets {
	if layout.Trigger == "" {
		layout.Trigger = "sparse"
	}
	if layout.Widgets == nil {
		layout.Widgets = []OverviewWidget{}
	}
	if layout.MobileWidgets == nil {
		layout.MobileWidgets = []OverviewWidget{}
	}
	if layout.MobileColumns == "" {
		layout.MobileColumns = "1"
	}
	return layout
}

type widgetList []OverviewWidget

func (widgets *widgetList) UnmarshalJSON(data []byte) error {
	if bytes.Equal(data, []byte("null")) {
		return errors.New("模块列表必须为数组")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode((*[]OverviewWidget)(widgets))
}

func (a *app) saveWidgets(w http.ResponseWriter, r *http.Request) {
	var in struct {
		overviewWidgets
		Widgets       widgetList `json:"widgets"`
		MobileWidgets widgetList `json:"mobile_widgets"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Widgets == nil && in.MobileWidgets == nil && in.DesktopColumns == "" && in.MobileColumns == "" {
		fail(w, 400, "请提交模块列表或列数")
		return
	}
	in.overviewWidgets.Widgets, in.overviewWidgets.MobileWidgets = in.Widgets, in.MobileWidgets
	if err := in.overviewWidgets.validate(); err != nil {
		fail(w, 400, err.Error())
		return
	}

	var saved overviewWidgets
	if err := a.store.update(func(st *state) error {
		layout := &st.OverviewWidgets
		if in.Widgets != nil {
			pins, err := validateWidgetBindings(in.Widgets, layout.Widgets, st.Services)
			if err != nil {
				return err
			}
			st.PinnedIDs = pins
			layout.Widgets, layout.Customized = in.Widgets, true
			layout.Trigger = in.Trigger
			if layout.Trigger == "" {
				layout.Trigger = "always"
			}
		}
		if in.MobileWidgets != nil {
			if _, err := validateWidgetBindings(in.MobileWidgets, layout.MobileWidgets, st.Services); err != nil {
				return err
			}
			layout.MobileWidgets, layout.MobileCustomized = in.MobileWidgets, true
		}
		if in.DesktopColumns != "" {
			layout.DesktopColumns = in.DesktopColumns
		}
		if in.MobileColumns != "" {
			layout.MobileColumns = in.MobileColumns
		}
		saved = *layout
		return nil
	}); err != nil {
		if errors.Is(err, errFNOSWidgetBinding) || errors.Is(err, errROSWidgetBinding) || errors.Is(err, errLinuxWidgetBinding) || errors.Is(err, errLocalDNSWidgetBinding) || errors.Is(err, errServiceCardBinding) {
			fail(w, 400, err.Error())
		} else {
			internal(w, err)
		}
		return
	}
	send(w, 200, saved.withDefaults())
}

func (layout overviewWidgets) validate() error {
	if layout.Trigger != "" && layout.Trigger != "sparse" && layout.Trigger != "always" {
		return errors.New("模块兼容字段 trigger 必须为 sparse 或 always")
	}
	if layout.DesktopColumns != "" && layout.DesktopColumns != "2" && layout.DesktopColumns != "3" && layout.DesktopColumns != "auto" {
		return errors.New("PC 端列数必须为 2、3 或 auto")
	}
	if layout.MobileColumns != "" && layout.MobileColumns != "1" && layout.MobileColumns != "2" {
		return errors.New("手机端列数必须为 1 或 2")
	}
	if err := validateWidgetList(layout.Widgets); err != nil {
		return fmt.Errorf("PC 端 · %w", err)
	}
	if err := validateWidgetList(layout.MobileWidgets); err != nil {
		return fmt.Errorf("手机端 · %w", err)
	}
	return nil
}

func validateWidgetList(widgets []OverviewWidget) error {
	seen := make(map[string]bool, len(widgets))
	for i := range widgets {
		widget := &widgets[i]
		if err := widget.validate(); err != nil {
			return fmt.Errorf("第 %d 个模块：%w", i+1, err)
		}
		if seen[widget.ID] {
			return errors.New("模块 ID 不可重复")
		}
		seen[widget.ID] = true
	}
	return nil
}

func validateWidgetBindings(widgets, previous []OverviewWidget, services map[string]record) ([]string, error) {
	pins := []string{}
	seenServices := map[string]bool{}
	for _, widget := range widgets {
		if widget.Kind == "service_card" {
			if _, ok := services[widget.ServiceID]; !ok || seenServices[widget.ServiceID] {
				return nil, errServiceCardBinding
			}
			seenServices[widget.ServiceID] = true
			pins = append(pins, widget.ServiceID)
		}
		var bindingErr error
		switch {
		case isFNOSWidget(widget.Kind) && services[widget.ServiceID].Adapter != "fnos":
			bindingErr = errFNOSWidgetBinding
		case widget.Kind == "localdns_overview" && services[widget.ServiceID].Adapter != "localdns":
			bindingErr = errLocalDNSWidgetBinding
		case isLinuxWidget(widget.Kind) && services[widget.ServiceID].Adapter != "linux":
			bindingErr = errLinuxWidgetBinding
		case isROSWidget(widget.Kind) && services[widget.ServiceID].Adapter != "ros":
			bindingErr = errROSWidgetBinding
		default:
			continue
		}
		// Keep saved bindings editable after their services are removed.
		if !slices.ContainsFunc(previous, func(existing OverviewWidget) bool {
			return existing.ID == widget.ID && existing.Kind == widget.Kind && existing.ServiceID == widget.ServiceID
		}) {
			return nil, bindingErr
		}
	}
	return pins, nil
}

func widgetLabel(s string, limit int) bool {
	return s != "" && utf8.RuneCountInString(s) <= limit && strings.IndexFunc(s, unicode.IsControl) == -1
}

var errFNOSWidgetBinding = errors.New("飞牛 NAS 模块必须关联飞牛 NAS 服务")

var errServiceCardBinding = errors.New("服务卡片必须关联现有服务，且每项服务仅能添加一次")

func isFNOSWidget(kind string) bool {
	return slices.Contains([]string{"fnos_host", "fnos_storage", "fnos_docker", "fnos_audit"}, kind)
}

var errLocalDNSWidgetBinding = errors.New("LocalDNS 模块必须关联 LocalDNS 服务")

var errLinuxWidgetBinding = errors.New("Linux 模块必须关联 Linux 服务")

func isLinuxWidget(kind string) bool { return kind == "linux_host" || kind == "linux_audit" }

var errROSWidgetBinding = errors.New("ROS 路由模块必须关联 RouterOS 服务")

func isROSWidget(kind string) bool {
	return slices.Contains([]string{"ros_host", "ros_ifaces", "ros_leases", "ros_audit"}, kind)
}

func (w *OverviewWidget) validate() error {
	pve := slices.Contains([]string{"pve_node", "pve_guests", "pve_audit"}, w.Kind)
	fnos := isFNOSWidget(w.Kind)
	ros := isROSWidget(w.Kind)
	linux := isLinuxWidget(w.Kind)
	localDNS := w.Kind == "localdns_overview"
	card := w.Kind == "service_card"
	if !pve && !fnos && !ros && !linux && !localDNS && !card && !slices.Contains([]string{"host_summary", "recent_audit", "custom_links", "custom_notes"}, w.Kind) {
		return fmt.Errorf("模块类型无效")
	}
	if w.Span != "1" && w.Span != "full" {
		return fmt.Errorf("模块宽度必须为 1 或 full")
	}
	w.Title = strings.TrimSpace(w.Title)
	titleLimit := 80
	if card {
		titleLimit = 240
		if w.ServiceID == "" {
			return errServiceCardBinding
		}
	}
	if !widgetLabel(w.ID, 128) || strings.TrimSpace(w.ID) != w.ID || !widgetLabel(w.Title, titleLimit) {
		return fmt.Errorf("请填写有效的模块 ID 和标题（标题最多 %d 字）", titleLimit)
	}
	if fnos && w.ServiceID == "" {
		return errFNOSWidgetBinding
	}
	if localDNS && w.ServiceID == "" {
		return errLocalDNSWidgetBinding
	}
	if linux && w.ServiceID == "" {
		return errLinuxWidgetBinding
	}
	if ros && w.ServiceID == "" {
		return errROSWidgetBinding
	}
	if w.ServiceID != "" && ((!pve && !fnos && !ros && !linux && !localDNS && !card && w.Kind != "recent_audit") || !widgetLabel(w.ServiceID, 128) || strings.TrimSpace(w.ServiceID) != w.ServiceID) {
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

// A missing section must remain distinguishable from a measured zero on both home cards.
type localDNSOverview struct {
	TotalQueries      *int64   `json:"total_queries"`
	AverageDurationMS *float64 `json:"average_duration_ms"`
	ClientCount       *int64   `json:"client_count"`
	CacheEntries      *int64   `json:"cache_entries"`
	CacheBytes        *int64   `json:"cache_bytes"`
	BudgetBytes       *int64   `json:"budget_bytes"`
	Healthy           *int     `json:"healthy_upstreams"`
	Unhealthy         *int     `json:"unhealthy_upstreams"`
	Capturing         *bool    `json:"capturing"`
}

func (d *localDNSDashboard) overview() localDNSOverview {
	var o localDNSOverview
	if s := d.Status; s != nil {
		o.TotalQueries, o.CacheEntries = &s.Stats.Total, &s.CacheEntries
		unhealthy := 0
		for _, u := range s.Upstreams {
			if u.Unhealthy {
				unhealthy++
			}
		}
		healthy := len(s.Upstreams) - unhealthy
		o.Healthy, o.Unhealthy = &healthy, &unhealthy
	}
	if q := d.QueryStats; q != nil {
		o.TotalQueries, o.AverageDurationMS, o.ClientCount, o.Capturing = &q.TotalQueries, &q.AverageDurationMS, &q.ClientCount, q.Capturing
	}
	if q := d.QueryStatus; q != nil && q.Capturing != nil {
		o.Capturing = q.Capturing
	}
	if c := d.Cache; c != nil {
		var entries, used, budget int64
		for _, pool := range c.Caches {
			entries += pool.Entries
			used += pool.Bytes
			budget += pool.BudgetBytes
		}
		o.CacheBytes, o.BudgetBytes = &used, &budget
		if o.CacheEntries == nil {
			o.CacheEntries = &entries
		}
	}
	return o
}
