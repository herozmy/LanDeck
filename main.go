package main

import (
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"strings"

	"landeck/internal/app"
)

//go:embed all:web/dist
var frontend embed.FS

//go:embed VERSION
var version string

func init() {
	version = strings.TrimSpace(version)
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

func main() {
	showVersion := flag.Bool("version", false, "输出版本号并退出")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	app.MaybeExecUpdatedBinary(version)

	assets, err := fs.Sub(frontend, "web/dist")
	if err != nil {
		log.Fatal(err)
	}
	for {
		restart, err := app.Run(assets, version)
		if err != nil {
			log.Fatal(err)
		}
		if restart == nil {
			return
		}
		if err := restart.Exec(); err != nil {
			log.Printf("警告：更新重启失败，继续运行当前版本：%v", err)
		}
	}
}
