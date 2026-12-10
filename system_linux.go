package main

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
	values := make(map[string]uint64)
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 3 && fields[2] == "kB" {
			if value, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
				values[strings.TrimSuffix(fields[0], ":")] = value
			}
		}
	}
	available, ok := values["MemAvailable"]
	if !ok {
		available = values["MemFree"] + values["Buffers"] + values["Cached"]
	}
	info.Memory.Total = values["MemTotal"] * 1024
	info.Memory.Used = info.Memory.Total - min(available*1024, info.Memory.Total)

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
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0
	}
	// Guest counters are already included in user and nice.
	for i, field := range fields[1:min(len(fields), 9)] {
		value, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return 0, 0
		}
		total += value
		if i == 3 || i == 4 {
			idle += value
		}
	}
	return total, idle
}
