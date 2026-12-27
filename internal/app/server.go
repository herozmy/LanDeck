package app

import (
	"context"
	"errors"
	"fmt"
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

// normalizeHost removes the port and IPv6 brackets, normalizes case, and
// ignores a trailing dot so host allow-list comparisons are stable.
func normalizeHost(host string) string {
	host = strings.TrimSpace(host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else {
		host = strings.Trim(host, "[]")
	}
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
}

// allowedHosts parses LANDECK_ALLOWED_HOSTS (and the legacy variable).
func allowedHosts() map[string]bool {
	allowed := map[string]bool{}
	for _, entry := range strings.Split(env("LANDECK_ALLOWED_HOSTS", "HOMELABLE_ALLOWED_HOSTS", ""), ",") {
		if host := normalizeHost(entry); host != "" {
			allowed[host] = true
		}
	}
	return allowed
}

// protectLocalAddress validates Host on every listener to mitigate DNS rebinding.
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

// Run starts the HTTP server using the embedded frontend supplied by the root
// executable package.
func Run(assets fs.FS) error {
	if _, err := fs.Stat(assets, "index.html"); err != nil {
		return fmt.Errorf("前端尚未构建，请先在 web 目录运行 npm run build: %w", err)
	}
	st, err := openStore(env("LANDECK_DATA_DIR", "HOMELABLE_DATA_DIR", "./data"))
	if err != nil {
		return err
	}
	defer st.close()

	addr := listenAddress()
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	a := newApp(st)
	a.ctx = ctx
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		a.watch(ctx)
	}()

	server := &http.Server{
		Addr:              addr,
		Handler:           protectLocalAddress(addr, a.routes(http.FileServerFS(assets))),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	result := make(chan error, 1)
	go func() {
		log.Printf("LanDeck http://%s", listener.Addr())
		result <- server.Serve(listener)
	}()

	var serveErr error
	listenFailed := false
	select {
	case serveErr = <-result:
		if !errors.Is(serveErr, http.ErrServerClosed) {
			listenFailed = true
			stop()
			<-watchDone
			// The shared shutdown path waits for background tasks before closing the store.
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
	go func() { a.tasks.Wait(); close(tasksDone) }()
	select {
	case <-tasksDone:
	case <-time.After(5 * time.Second):
		log.Print("后台飞牛任务仍在退出，继续关闭")
	}
	if listenFailed {
		return serveErr
	}
	return nil
}
