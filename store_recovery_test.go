package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadRecoversStaleAuditsAndPersists(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	if err := os.WriteFile(filepath.Join(dir, "master.key"), make([]byte, 32), 0600); err != nil {
		t.Fatal(err)
	}
	st := state{Services: map[string]record{}, Groups: []string{}, Locks: map[string]bool{}, Audit: []Audit{
		{ID: "deploy", Result: "部署中"}, {ID: "power", Result: "操作中"}, {ID: "image", Result: "正在更新镜像"}, {ID: "done", Result: "已完成"},
	}}
	data, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	for _, entry := range s.state.Audit {
		want := "已完成"
		if entry.ID != "done" {
			want = "上次进程异常退出，请刷新飞牛状态确认结果"
		}
		if entry.Result != want {
			t.Errorf("audit %s = %q, want %q", entry.ID, entry.Result, want)
		}
	}
	persisted, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var saved state
	if err := json.Unmarshal(persisted, &saved); err != nil {
		t.Fatal(err)
	}
	for _, entry := range saved.Audit {
		if entry.ID != "done" && entry.Result != "上次进程异常退出，请刷新飞牛状态确认结果" {
			t.Errorf("stale audit %s not persisted", entry.ID)
		}
	}
}

func TestLoadDoesNotRewriteCleanAudits(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	if err := os.WriteFile(filepath.Join(dir, "master.key"), make([]byte, 32), 0600); err != nil {
		t.Fatal(err)
	}
	data := []byte(`{"services":{},"groups":[],"locks":{},"audit":[{"id":"done","result":"已完成"}]}`)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(data) {
		t.Fatalf("clean state was rewritten: %s", got)
	}
}
