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

// normalizeHost 去掉主机名或 Host 头中的端口与 IPv6 方括号，
// 并统一大小写、忽略尾随点，便于与允许列表比较。
func normalizeHost(host string) string {
	host = strings.TrimSpace(host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else {
		host = strings.Trim(host, "[]")
	}
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
}

// allowedHosts 解析 LANDECK_ALLOWED_HOSTS（兼容旧变量），
// 条目以逗号分隔，可带端口，大小写不敏感、忽略尾随点。
func allowedHosts() map[string]bool {
	allowed := map[string]bool{}
	for _, entry := range strings.Split(env("LANDECK_ALLOWED_HOSTS", "HOMELABLE_ALLOWED_HOSTS", ""), ",") {
		if host := normalizeHost(entry); host != "" {
			allowed[host] = true
		}
	}
	return allowed
}

// protectLocalAddress 在所有监听模式下校验请求 Host，防止 DNS rebinding
// 让公网域名与面板同源后绕过跨站请求防护。
// 仅监听 loopback 时只允许 loopback Host；其余情况（包括监听地址解析失败）
// 只允许 localhost、IP 字面量、监听地址本身的主机名与显式配置的主机名。
func protectLocalAddress(addr string, next http.Handler) http.Handler {
	listenHost, _, err := net.SplitHostPort(addr)
	if err != nil {
		listenHost = ""
	}
	listenHost = normalizeHost(listenHost)
	loopbackOnly := err == nil && loopback(listenHost)
	allowed := allowedHosts()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := normalizeHost(r.Host)
		if loopbackOnly {
			if host == "" || !loopback(host) {
				fail(w, http.StatusForbidden, "请通过本机地址访问")
				return
			}
		} else if host == "" || (host != "localhost" && net.ParseIP(strings.Split(host, "%")[0]) == nil &&
			(listenHost == "" || host != listenHost) && !allowed[host]) {
			fail(w, http.StatusForbidden, "请通过局域网 IP、本机地址或已配置主机名访问")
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
	listenFailed := false
	defer func() {
		if !listenFailed {
			store.close()
		}
	}()
	addr := listenAddress()
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		store.close()
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	app := newApp(store)
	app.ctx = ctx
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
			listenFailed = true
			log.Print(err)
			stop()
			<-watchDone
			// The shared shutdown path below waits for background tasks before closing the store.
		}
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
		}
		<-watchDone
	}
	tasksDone := make(chan struct{})
	go func() { app.tasks.Wait(); close(tasksDone) }()
	select {
	case <-tasksDone:
	case <-time.After(5 * time.Second):
		log.Print("后台飞牛任务仍在退出，继续关闭")
	}
	if listenFailed {
		store.close()
		os.Exit(1)
	}
}
