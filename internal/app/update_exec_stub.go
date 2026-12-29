//go:build !linux && !darwin

package app

import "errors"

const hotUpdateSupported = false

func execUpdatedBinary(path string, args, env []string) error {
	return errors.New("当前平台不支持热更新，请手动替换程序")
}
