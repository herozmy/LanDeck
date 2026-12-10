package main

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

//go:embed all:web/dist
var frontend embed.FS

func env(name, legacyName, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	if v := os.Getenv(legacyName); v != "" {
		return v
	}
	return fallback
}

func loopback(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func protectLocalAddress(addr string, next http.Handler) http.Handler {
	listenHost, _, err := net.SplitHostPort(addr)
	if err != nil || !loopback(listenHost) {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = strings.Trim(r.Host, "[]")
		}
		if !loopback(host) {
			fail(w, http.StatusForbidden, "请通过本机地址访问")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func listenAddress() string {
	return env("LANDECK_ADDR", "HOMELABLE_ADDR", "0.0.0.0:8080")
}

func main() {
	assets, err := fs.Sub(frontend, "web/dist")
	if err != nil {
		log.Fatal(err)
	}
	if _, err := fs.Stat(assets, "index.html"); err != nil {
		log.Fatal("前端尚未构建，请先在 web 目录运行 npm run build")
	}
	store, err := openStore(env("LANDECK_DATA_DIR", "HOMELABLE_DATA_DIR", "./data"))
	if err != nil {
		log.Fatal(err)
	}
	defer store.close()
	addr := listenAddress()
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		store.close()
		log.Fatal(err)
	}
	app := newApp(store)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		app.watch(ctx)
	}()
	server := &http.Server{
		Addr:              addr,
		Handler:           protectLocalAddress(addr, app.routes(http.FileServerFS(assets))),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	result := make(chan error, 1)
	go func() {
		log.Printf("LanDeck http://%s", listener.Addr())
		result <- server.Serve(listener)
	}()
	select {
	case err = <-result:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Print(err)
			stop()
			<-watchDone
			store.close()
			os.Exit(1)
		}
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
		}
		<-watchDone
	}
}
