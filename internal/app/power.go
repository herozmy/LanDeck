package app

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"slices"
	"time"
)

// Only canonical VMIDs and full Docker IDs reach the lock and mutation paths.
type powerTarget struct {
	node, kind, id string
}

func (t powerTarget) lockKey(rec record) string {
	if t.kind == "docker" {
		return fnosLockKey(rec, t.id)
	}
	return pveLockKey(rec, t.kind, t.id)
}

func (t powerTarget) path() string {
	if t.kind == "docker" {
		return "docker/" + t.id
	}
	return pveGuestTarget(t.node, t.kind, t.id)
}

func validPVEPower(action string) bool {
	return slices.Contains([]string{"start", "shutdown", "reboot", "stop"}, action)
}

func (a *app) webPower(w http.ResponseWriter, r *http.Request, target powerTarget) {
	var in struct {
		Action    string `json:"action"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if target.kind == "docker" {
		if fnosPowerMethods[in.Action] == "" {
			fail(w, 400, "容器电源操作无效")
			return
		}
	} else if !validPVEPower(in.Action) {
		fail(w, 400, "电源操作无效")
		return
	}
	a.changeMu.Lock()
	defer a.changeMu.Unlock()
	rec, ok := a.store.get(r.PathValue("id"))
	if target.kind == "docker" {
		if !ok || rec.Adapter != "fnos" {
			fail(w, 404, "飞牛 NAS 服务不存在")
			return
		}
	} else if !ok || rec.Adapter != "pve" {
		fail(w, 404, "PVE 服务不存在")
		return
	}
	status, result := a.executePower(r.Context(), rec, target, in.Action, in.Confirmed, "")
	if status != http.StatusAccepted {
		fail(w, status, result)
	} else if result == fnosRestartUncertain {
		send(w, status, map[string]string{"status": "uncertain", "message": result})
	} else {
		send(w, status, map[string]string{"status": "accepted"})
	}
}

const fnosRestartUncertain = "重启请求已发送，但飞牛在返回确认前关闭连接；请刷新容器状态核实，勿立即重复重启"

// Both callers hold changeMu from re-reading the service through upstream acceptance.
func (a *app) executePower(ctx context.Context, rec record, target powerTarget, action string, confirmed bool, source string) (int, string) {
	entry := Audit{ID: randomID(), Time: time.Now().UTC(), ServiceID: rec.ID, ServiceName: rec.Name,
		Action: action, Target: target.path(), Source: source, Result: "发起"}
	status := http.StatusAccepted
	if a.store.locked(target.lockKey(rec)) {
		status, entry.Result = 409, "核心锁定已拦截"
	} else if target.kind == "docker" && a.composeBusy(rec.ID) {
		return 409, "Compose 正在部署，请等待任务结束后操作容器"
	} else if action != "start" && !confirmed {
		status, entry.Result = 400, "需要二次确认"
	}
	if err := a.store.addAudit(entry); err != nil {
		log.Print(err)
		return 500, "本地数据操作失败"
	}
	if status != http.StatusAccepted {
		return status, entry.Result
	}
	result := "PVE 已受理"
	var err error
	if target.kind == "docker" {
		result = "飞牛已受理"
		_, err = a.runFNOS(ctx, rec, true, func(ctx context.Context, rpc *fnosRPC) error {
			return rpc.call(ctx, fnosPowerMethods[action], map[string]any{"containerId": target.id}, nil)
		})
		// Restarting a container may close the socket before acknowledgement.
		if action == "restart" && errors.Is(err, net.ErrClosed) {
			result, err = fnosRestartUncertain, nil
		}
	} else {
		var client *pveClient
		client, err = a.pveClient(rec)
		if err == nil {
			err = client.call(ctx, http.MethodPost, "/nodes/"+entry.Target+"/status/"+action, nil)
		}
	}
	if err != nil {
		status, result = 502, err.Error()
		if source == "telegram" {
			result = "操作失败，请核实设备状态"
		}
	}
	if err := a.store.completeAudit(entry.ID, result); err != nil {
		log.Print(err)
		return 500, "请求已处理，但审计结果保存失败，请先刷新确认状态"
	}
	return status, result
}
