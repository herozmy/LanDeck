package main

import (
	"embed"
	"io/fs"
	"log"

	"landeck/internal/app"
)

//go:embed all:web/dist
var frontend embed.FS

func main() {
	assets, err := fs.Sub(frontend, "web/dist")
	if err != nil {
		log.Fatal(err)
	}
	if err := app.Run(assets); err != nil {
		log.Fatal(err)
	}
}
