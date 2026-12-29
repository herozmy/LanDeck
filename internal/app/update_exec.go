//go:build linux || darwin

package app

import "syscall"

const hotUpdateSupported = true

func execUpdatedBinary(path string, args, env []string) error {
	return syscall.Exec(path, args, env)
}
