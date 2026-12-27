package main

import (
	"context"
	"testing"
	"time"
)

func TestTrackedFNOSTaskCancellationCompletesAudit(t *testing.T) {
	a, _ := testApp(t)
	ctx, cancel := context.WithCancel(context.Background())
	a.ctx = ctx
	entry := Audit{ID: "shutdown-task", Result: "部署中"}
	if err := a.store.addAudit(entry); err != nil {
		t.Fatal(err)
	}
	finished := make(chan struct{})
	a.trackTask(func() {
		defer close(finished)
		<-a.ctx.Done()
		result := "部署连接结束"
		if a.taskInterrupted(a.ctx.Err()) {
			result = "进程退出已中断，请刷新飞牛状态确认结果"
		}
		if err := a.store.completeAudit(entry.ID, result); err != nil {
			t.Errorf("complete audit: %v", err)
		}
	})
	cancel()
	waited := make(chan struct{})
	go func() { a.tasks.Wait(); close(waited) }()
	select {
	case <-waited:
	case <-time.After(time.Second):
		t.Fatal("tracked fnOS task did not exit")
	}
	select {
	case <-finished:
	default:
		t.Fatal("task was not finished")
	}
	for _, got := range a.store.state.Audit {
		if got.ID == entry.ID {
			if got.Result != "进程退出已中断，请刷新飞牛状态确认结果" {
				t.Fatalf("audit result = %q", got.Result)
			}
			return
		}
	}
	t.Fatal("audit record missing")
}
