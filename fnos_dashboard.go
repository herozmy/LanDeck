package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type fnosHost struct {
	Hostname      string      `json:"hostname"`
	Version       string      `json:"version"`
	CPUModel      string      `json:"cpu_model,omitempty"`
	CPUCores      int         `json:"cpu_cores"`
	CPUUsage      *float64    `json:"cpu_usage"`
	CPUTemp       *float64    `json:"cpu_temp"`
	Loadavg       []float64   `json:"loadavg"`
	UptimeSeconds *uint64     `json:"uptime_seconds"`
	Memory        systemUsage `json:"memory"`
}

type fnosPool struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Filesystem string `json:"filesystem,omitempty"`
	RAID       string `json:"raid,omitempty"`
	Status     string `json:"status,omitempty"`
	systemUsage
}

type fnosDisk struct {
	Name       string   `json:"name"`
	Model      string   `json:"model,omitempty"`
	Type       string   `json:"type,omitempty"`
	Pool       string   `json:"pool,omitempty"`
	Size       uint64   `json:"size"`
	Temp       *float64 `json:"temp"`
	SMART      string   `json:"smart"`
	PowerHours *uint64  `json:"power_hours,omitempty"`
}

type fnosContainer struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Image   string `json:"image"`
	ImageID string `json:"image_id,omitempty"`
	State   string `json:"state"`
	Status  string `json:"status"`
	Project string `json:"project,omitempty"`
	Locked  bool   `json:"locked"`
}

type fnosDashboard struct {
	Host        fnosHost          `json:"host"`
	Pools       []fnosPool        `json:"pools"`
	Disks       []fnosDisk        `json:"disks"`
	Containers  []fnosContainer   `json:"containers"`
	Warnings    map[string]string `json:"warnings,omitempty"`
	CollectedAt time.Time         `json:"collected_at"`
}

// The fnOS wire format allows numbers to arrive either quoted or unquoted.
type fnosNumber string

func (n *fnosNumber) UnmarshalJSON(b []byte) error {
	*n = fnosNumber(strings.Trim(string(b), "\""))
	return nil
}

func (n fnosNumber) floating() *float64 {
	v, err := strconv.ParseFloat(string(n), 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return &v
}

func (n fnosNumber) unsigned() uint64 {
	v, _ := strconv.ParseUint(string(n), 10, 64)
	return v
}

func (n fnosNumber) temperature() *float64 {
	v := n.floating()
	if v == nil || *v <= 0 || *v >= 150 {
		return nil
	}
	return v
}

func (r *fnosRPC) hostInfo(ctx context.Context) (fnosHost, error) {
	var res struct {
		Data struct{ HostName, TrimVersion string }
	}
	err := r.call(ctx, fnosHostMethod, nil, &res)
	if err == nil && res.Data.HostName == "" && res.Data.TrimVersion == "" {
		err = fmt.Errorf("飞牛未返回主机信息")
	}
	return fnosHost{Hostname: res.Data.HostName, Version: res.Data.TrimVersion}, err
}

func (d *fnosDashboard) warn(section string, err error) {
	if d.Warnings[section] == "" {
		d.Warnings[section] = err.Error()
	}
}

func (d *fnosDashboard) read(ctx context.Context, r *fnosRPC, section, method string, args map[string]any, out any) bool {
	if err := r.call(ctx, method, args, out); err != nil {
		d.warn(section, err)
		return false
	}
	return true
}

func (r *fnosRPC) dashboard(ctx context.Context) (fnosDashboard, error) {
	d := fnosDashboard{Pools: []fnosPool{}, Disks: []fnosDisk{}, Containers: []fnosContainer{}, Warnings: map[string]string{}}
	host, err := r.hostInfo(ctx)
	if err != nil {
		return d, err
	}
	d.Host = host
	d.readHost(ctx, r)
	d.readContainers(ctx, r)
	members := d.readPools(ctx, r)
	d.readDisks(ctx, r, members)
	d.CollectedAt = time.Now().UTC()
	return d, nil
}

func (d *fnosDashboard) readHost(ctx context.Context, r *fnosRPC) {
	var cpu struct {
		Data struct {
			CPU *struct {
				Name    string
				Core    fnosNumber
				Thread  fnosNumber
				Temp    []fnosNumber
				Busy    struct{ All fnosNumber }
				Loadavg struct{ Avg1min, Avg5min, Avg15min fnosNumber }
			}
		}
	}
	if d.read(ctx, r, "cpu", "appcgi.resmon.cpu", nil, &cpu) && cpu.Data.CPU != nil {
		c := cpu.Data.CPU
		d.Host.CPUModel = c.Name
		cores := c.Core.unsigned()
		if cores == 0 {
			cores = c.Thread.unsigned()
		}
		if cores <= math.MaxInt32 {
			d.Host.CPUCores = int(cores)
		}
		if usage := c.Busy.All.floating(); usage != nil {
			value := min(1, max(0, *usage/100))
			d.Host.CPUUsage = &value
		}
		for _, n := range c.Temp {
			if t := n.temperature(); t != nil && (d.Host.CPUTemp == nil || *t > *d.Host.CPUTemp) {
				d.Host.CPUTemp = t
			}
		}
		a, b, e := c.Loadavg.Avg1min.floating(), c.Loadavg.Avg5min.floating(), c.Loadavg.Avg15min.floating()
		if a != nil && b != nil && e != nil {
			d.Host.Loadavg = []float64{*a, *b, *e}
		}
	}
	var mem struct {
		Data struct {
			Mem struct{ Total, Available, Used fnosNumber }
		}
	}
	if d.read(ctx, r, "memory", "appcgi.resmon.mem", nil, &mem) {
		m := mem.Data.Mem
		total := m.Total.unsigned()
		if total > 0 && (m.Used.floating() != nil || m.Available.floating() != nil) {
			used := min(total, m.Used.unsigned())
			if m.Used.floating() == nil {
				used = total - min(total, m.Available.unsigned())
			}
			d.Host.Memory = systemUsage{Used: used, Total: total}
		}
	}
	var up struct{ Data struct{ Uptime fnosNumber } }
	if d.read(ctx, r, "uptime", "appcgi.sysinfo.getUptime", nil, &up) && up.Data.Uptime.floating() != nil {
		seconds := up.Data.Uptime.unsigned()
		d.Host.UptimeSeconds = &seconds
	}
}

func (d *fnosDashboard) readContainers(ctx context.Context, r *fnosRPC) {
	var res struct {
		Rsp []struct {
			ID, Image, ImageID, State, Status, Project string
			Names                                      []string
		}
	}
	if !d.read(ctx, r, "docker", "appcgi.dockermgr.containerList", map[string]any{"all": true}, &res) {
		return
	}
	for _, c := range res.Rsp {
		if !fnosContainerID.MatchString(c.ID) {
			d.warn("docker", errors.New("飞牛返回无效的容器完整 ID，无法安全读取全部关联容器"))
			continue
		}
		name := c.ID
		if len(c.Names) > 0 && strings.Trim(c.Names[0], "/") != "" {
			name = strings.TrimLeft(c.Names[0], "/")
		}
		d.Containers = append(d.Containers, fnosContainer{ID: c.ID, Name: name, Image: c.Image, ImageID: c.ImageID,
			State: strings.ToLower(c.State), Status: c.Status, Project: c.Project})
	}
}

var fnosPartition = regexp.MustCompile(`^(nvme[0-9]+n[0-9]+|mmcblk[0-9]+)p[0-9]+$|^((?:sd|vd|hd|xvd)[a-z]+)[0-9]+$`)

func fnosDiskName(name string) string {
	name = strings.TrimPrefix(name, "/dev/")
	return fnosPartition.ReplaceAllString(name, "${1}${2}")
}

type fnosMember struct{ Name, ArrState string }

type fnosArray struct {
	Level, ArrayState, SyncAction string
	Degraded, RaidDisks           fnosNumber
	Disk                          []fnosMember
}

func (d *fnosDashboard) readPools(ctx context.Context, r *fnosRPC) map[string]string {
	var res struct {
		Array []struct {
			Name, UUID, Mountpoint, Fstype, Level string
			FsSize, FrSize                        fnosNumber
		}
	}
	disks := map[string]string{}
	if !d.read(ctx, r, "storage", "stor.general", nil, &res) {
		return disks
	}
	if res.Array == nil {
		d.warn("storage", fmt.Errorf("飞牛未返回存储池列表"))
	}
	if len(res.Array) == 0 {
		return disks
	}
	names, uuids := []string{}, []string{}
	for _, s := range res.Array {
		names, uuids = append(names, s.Name), append(uuids, s.UUID)
	}
	var states struct {
		State []struct {
			Name, UUID string
			fnosArray
			MD []fnosArray
		}
	}
	d.read(ctx, r, "pool_state", "stor.state", map[string]any{"name": names, "uuid": uuids}, &states)
	for _, s := range res.Array {
		id, name := s.UUID, s.Mountpoint
		if id == "" {
			id = s.Name
		}
		if name == "" {
			name = s.Name
		}
		total := s.FsSize.unsigned()
		p := fnosPool{ID: id, Name: name, Filesystem: s.Fstype, RAID: s.Level,
			systemUsage: systemUsage{Total: total, Used: total - min(total, s.FrSize.unsigned())}}
		for _, state := range states.State {
			if (s.UUID != "" && state.UUID != s.UUID) || (s.UUID == "" && state.Name != s.Name) {
				continue
			}
			rank := 0
			for _, array := range append(state.MD, state.fnosArray) {
				status, severity := array.ArrayState, 1
				var online uint64
				for _, disk := range array.Disk {
					if disk.Name != "" {
						disks[fnosDiskName(disk.Name)] = p.Name
					}
					switch strings.ToLower(disk.ArrState) {
					case "faulty", "degraded", "faulted", "offline", "unavail", "removed":
						status, severity = "degraded", 3
					case "online", "in_sync":
						online++
						if status == "" {
							status = "online"
						}
					}
				}
				switch {
				case array.ArrayState == "broken" || array.ArrayState == "inactive":
					status, severity = array.ArrayState, 4
				case array.SyncAction == "recover":
					status, severity = "rebuilding", 3
				case array.Degraded.unsigned() > 0 || (len(array.Disk) > 0 && online < array.RaidDisks.unsigned()):
					status, severity = "degraded", 3
				case severity < 3 && (array.SyncAction == "resync" || array.SyncAction == "reshape"):
					status, severity = array.SyncAction, 2
				}
				if status != "" && severity > rank {
					p.Status, rank = status, severity
				}
				if p.RAID == "" {
					p.RAID = array.Level
				}
			}
			break
		}
		d.Pools = append(d.Pools, p)
	}
	return disks
}

func (d *fnosDashboard) readDisks(ctx context.Context, r *fnosRPC, members map[string]string) {
	var disks struct {
		Disk []struct {
			Name, ModelName, Type, Protocol string
			Size                            fnosNumber
		}
	}
	if !d.read(ctx, r, "disks", "stor.listDisk", map[string]any{"noHotSpare": false}, &disks) {
		return
	}
	if disks.Disk == nil {
		d.warn("disks", fmt.Errorf("飞牛未返回物理磁盘列表"))
		return
	}
	type smartInfo struct {
		ModelName   string `json:"model_name"`
		SmartStatus struct {
			Passed *bool
		} `json:"smart_status"`
		Temperature json.RawMessage
		Power       struct{ Hours fnosNumber } `json:"power_on_time"`
	}
	for _, disk := range disks.Disk {
		if disk.Name == "" {
			continue
		}
		item := fnosDisk{Name: disk.Name, Model: disk.ModelName, Type: disk.Type, Size: disk.Size.unsigned(),
			Pool: members[fnosDiskName(disk.Name)], SMART: "unknown"}
		if strings.EqualFold(disk.Protocol, "NVMe") || strings.HasPrefix(disk.Name, "nvme") {
			item.Type = "NVMe"
		}
		var smart struct {
			smartInfo
			DiskStandby fnosNumber
			Smart       *smartInfo
			Data        *smartInfo
		}
		if ctx.Err() == nil && d.read(ctx, r, "smart", "stor.diskSmart", map[string]any{"disk": disk.Name}, &smart) {
			info := smart.Smart
			if info == nil {
				info = smart.Data
			}
			if info == nil {
				info = &smart.smartInfo
			}
			if item.Model == "" {
				item.Model = info.ModelName
			}
			if smart.DiskStandby.unsigned() == 1 {
				item.SMART = "standby"
			}
			if p := info.SmartStatus.Passed; p != nil {
				item.SMART = "failed"
				if *p {
					item.SMART = "passed"
				}
			}
			var temp struct{ Current fnosNumber }
			if json.Unmarshal(info.Temperature, &temp) != nil {
				_ = json.Unmarshal(info.Temperature, &temp.Current)
			}
			item.Temp = temp.Current.temperature()
			if hours, err := strconv.ParseUint(string(info.Power.Hours), 10, 64); err == nil {
				item.PowerHours = &hours
			}
		}
		d.Disks = append(d.Disks, item)
	}
}
