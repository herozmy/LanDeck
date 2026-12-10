package main

import (
	"context"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var bootSeconds = regexp.MustCompile(`sec\s*=\s*([0-9]+)`)
var cpuIdle = regexp.MustCompile(`([0-9]+(?:\.[0-9]+)?)% idle`)

func collectPlatformSystem(ctx context.Context, info *systemInfo) {
	ctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	cpu := make(chan *float64, 1)
	go func() {
		// The second top report uses an interval sample.
		text := systemCommand(ctx, "/usr/bin/top", "-l", "2", "-s", "0", "-n", "0")
		matches := cpuIdle.FindAllStringSubmatch(text, -1)
		var usage *float64
		if len(matches) >= 2 {
			value, err := strconv.ParseFloat(matches[len(matches)-1][1], 64)
			if err == nil && value >= 0 && value <= 100 {
				ratio := 1 - value/100
				usage = &ratio
			}
		}
		cpu <- usage
	}()

	if match := bootSeconds.FindStringSubmatch(systemCommand(ctx, "/usr/sbin/sysctl", "-n", "kern.boottime")); len(match) > 0 {
		if boot, err := strconv.ParseInt(match[1], 10, 64); err == nil && boot > 0 && boot <= time.Now().Unix() {
			seconds := uint64(time.Now().Unix() - boot)
			info.UptimeSeconds = &seconds
		}
	}
	info.Loadavg = parseLoad(strings.Fields(strings.Trim(systemCommand(ctx, "/usr/sbin/sysctl", "-n", "vm.loadavg"), "{} ")))
	total, _ := strconv.ParseUint(systemCommand(ctx, "/usr/sbin/sysctl", "-n", "hw.memsize"), 10, 64)
	if total > 0 {
		info.Memory = darwinMemory(systemCommand(ctx, "/usr/bin/vm_stat"), total)
	}
	select {
	case info.CPUUsage = <-cpu:
	case <-ctx.Done():
	}
}

func systemCommand(ctx context.Context, path string, args ...string) string {
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = append(cmd.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func darwinMemory(text string, total uint64) systemUsage {
	header, lines, _ := strings.Cut(text, "\n")
	_, size, _ := strings.Cut(header, "page size of ")
	pageSize, _ := strconv.ParseUint(strings.TrimSuffix(size, " bytes)"), 10, 64)
	if pageSize == 0 {
		return systemUsage{}
	}
	var available uint64
	for _, line := range strings.Split(lines, "\n") {
		label, value, _ := strings.Cut(line, ":")
		switch label {
		case "Pages free", "Pages inactive", "Pages speculative":
			pages, _ := strconv.ParseUint(strings.Trim(strings.TrimSpace(value), "."), 10, 64)
			available += pages * pageSize
		}
	}
	return systemUsage{Used: total - min(available, total), Total: total}
}
