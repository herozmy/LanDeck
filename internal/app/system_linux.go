package app

import (
	"context"
	"os"
	"strconv"
	"strings"
	"time"
)

func collectPlatformSystem(ctx context.Context, info *systemInfo) {
	total, idle := linuxCPUTicks()
	uptime, _ := os.ReadFile("/proc/uptime")
	if fields := strings.Fields(string(uptime)); len(fields) > 0 {
		if seconds, err := strconv.ParseFloat(fields[0], 64); err == nil && seconds >= 0 && seconds < 1e12 {
			value := uint64(seconds)
			info.UptimeSeconds = &value
		}
	}
	load, _ := os.ReadFile("/proc/loadavg")
	info.Loadavg = parseLoad(strings.Fields(string(load)))

	data, _ := os.ReadFile("/proc/meminfo")
	info.Memory, _ = linuxMemory(strings.Split(string(data), "\n"))

	if total == 0 {
		return
	}
	timer := time.NewTimer(100 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
	}
	nextTotal, nextIdle := linuxCPUTicks()
	if nextTotal > total && nextIdle >= idle && nextIdle-idle <= nextTotal-total {
		ratio := 1 - float64(nextIdle-idle)/float64(nextTotal-total)
		info.CPUUsage = &ratio
	}
}

func linuxCPUTicks() (total, idle uint64) {
	data, _ := os.ReadFile("/proc/stat")
	line, _, _ := strings.Cut(string(data), "\n")
	return parseLinuxTicks(line)
}
