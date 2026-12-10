package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

type systemUsage struct {
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
}

type systemDisk struct {
	Path string `json:"path"`
	systemUsage
}

type systemInfo struct {
	Hostname      string      `json:"hostname"`
	OS            string      `json:"os"`
	Arch          string      `json:"arch"`
	IP            string      `json:"ip"`
	UptimeSeconds *uint64     `json:"uptime_seconds"`
	CPUCores      int         `json:"cpu_cores"`
	CPUUsage      *float64    `json:"cpu_usage"`
	Loadavg       []float64   `json:"loadavg"`
	Memory        systemUsage `json:"memory"`
	Disk          systemDisk  `json:"disk"`
	CollectedAt   time.Time   `json:"collected_at"`
}

func collectSystem(ctx context.Context, dir string) systemInfo {
	hostname, _ := os.Hostname()
	path, err := filepath.Abs(dir)
	if err != nil {
		path = dir
	}
	info := systemInfo{
		Hostname: hostname,
		OS:       runtime.GOOS,
		Arch:     runtime.GOARCH,
		IP:       lanIPv4(),
		CPUCores: runtime.NumCPU(),
		Disk:     systemDisk{Path: path},
	}
	var fs syscall.Statfs_t
	if syscall.Statfs(dir, &fs) == nil && fs.Bsize > 0 && fs.Bfree <= fs.Blocks {
		info.Disk.Total = fs.Blocks * uint64(fs.Bsize)
		info.Disk.Used = (fs.Blocks - fs.Bfree) * uint64(fs.Bsize)
	}
	collectPlatformSystem(ctx, &info)
	info.CollectedAt = time.Now().UTC()
	return info
}

func lanIPv4() string {
	addrs, _ := net.InterfaceAddrs()
	var fallback string
	for _, addr := range addrs {
		netIP, ok := addr.(*net.IPNet)
		if !ok {
			continue
		}
		ip := netIP.IP.To4()
		if ip == nil || !ip.IsGlobalUnicast() {
			continue
		}
		if ip.IsPrivate() {
			return ip.String()
		}
		if fallback == "" {
			fallback = ip.String()
		}
	}
	return fallback
}

func parseLoad(fields []string) []float64 {
	if len(fields) < 3 {
		return nil
	}
	load := make([]float64, 3)
	for i := range load {
		n, err := strconv.ParseFloat(fields[i], 64)
		if err != nil || !(n >= 0 && n < 1e9) {
			return nil
		}
		load[i] = n
	}
	return load
}
