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
	"regexp"
	"strings"
	"sync"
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

func dataDirectory() string {
	return env("LANDECK_DATA_DIR", "HOMELABLE_DATA_DIR", "./data")
}

func frontendHandler(assets fs.FS) http.Handler {
	files := http.FileServerFS(assets)
	// Vite's default eight-character hash can itself contain '-' and '_'.
	hashedAsset := regexp.MustCompile(`^/assets/.+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$`)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch path := r.URL.Path; {
		case path == "/" || path == "/index.html" || path == "/manifest.webmanifest":
			w.Header().Set("Cache-Control", "no-cache")
		case hashedAsset.MatchString(path):
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		files.ServeHTTP(w, r)
	})
}

// Run starts the HTTP server with the embedded frontend and version.
func Run(assets fs.FS, version string) (*RestartRequest, error) {
	return run(assets, version, newApp)
}

func run(assets fs.FS, version string, createApp func(*store) *app) (*RestartRequest, error) {
	if _, err := fs.Stat(assets, "index.html"); err != nil {
		return nil, fmt.Errorf("前端尚未构建，请先在 web 目录运行 npm run build: %w", err)
	}
	st, err := openStore(dataDirectory())
	if err != nil {
		return nil, err
	}
	defer st.close()

	addr := listenAddress()
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	a := createApp(st)
	a.version = version
	a.ctx = ctx
	var watchers sync.WaitGroup
	watchers.Go(func() { a.watch(ctx) })
	watchers.Go(func() { a.watchResources(ctx) })
	watchers.Go(func() { a.watchTelegram(ctx) })

	server := &http.Server{
		Addr:              addr,
		Handler:           protectLocalAddress(addr, a.routes(frontendHandler(assets))),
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
	var restart *RestartRequest
	listenFailed := false
	select {
	case serveErr = <-result:
		if !errors.Is(serveErr, http.ErrServerClosed) {
			listenFailed = true
		}
	case restart = <-a.restart:
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdown); err != nil {
		_ = server.Close()
	}
	stop()
	watchers.Wait()

	tasksDone := make(chan struct{})
	go func() { a.tasks.Wait(); close(tasksDone) }()
	select {
	case <-tasksDone:
	case <-time.After(5 * time.Second):
		if restart != nil {
			log.Print("等待后台飞牛任务退出后再更新重启")
			<-tasksDone
		} else {
			log.Print("后台飞牛任务仍在退出，继续关闭")
		}
	}
	if listenFailed {
		return nil, serveErr
	}
	return restart, nil
}
