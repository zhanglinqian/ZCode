package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	publisher "fenjue/releasepublisher"
)

// loadService 读取配置、建立 Store、执行启动门禁与恢复；requireStore 为 true 时拒绝没有 Store 的实例。
func loadService(ctx context.Context, configPath string, failIfPending, requireStore bool) (*publisher.Service, error) {
	s, err := loadConfiguredService(configPath)
	if err != nil {
		return nil, err
	}
	// -require-store 只做启动门禁：迁移/生产实例不能在没有 Store 的情况下接受写请求；默认 false 保持本地目录行为。
	if requireStore && !s.HasStore() {
		return nil, errors.New("store required: -require-store is set but Store.Endpoint is empty")
	}
	// 非秘密配置复核：只打印 endpoint/bucket/prefix/region，Summary 不含任何密钥。
	if s.HasStore() {
		log.Printf("store %s", s.Store.Summary())
	}
	if err = s.InitializeRecovery(ctx, failIfPending); err != nil {
		return nil, err
	}
	return s, nil
}

// loadConfiguredService 读取配置并建立 Store 客户端，不触碰 Root 里的 intent。
func loadConfiguredService(configPath string) (*publisher.Service, error) {
	b, err := os.ReadFile(configPath)
	if err != nil {
		return nil, err
	}
	var s publisher.Service
	if err = json.Unmarshal(b, &s); err != nil {
		return nil, err
	}
	if err = s.ConfigureStore(); err != nil {
		return nil, err
	}
	return &s, nil
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "reconcile" {
		kind, action, configPath, err := parseReconcile(os.Args[2:])
		if err != nil {
			log.Fatal(err)
		}
		if err = offlineReconcile(context.Background(), configPath, kind, action); err != nil {
			log.Fatal(err)
		}
		return
	}
	failIfPending := flag.Bool("fail-if-pending", false, "refuse to serve with pending release intents")
	requireStore := flag.Bool("require-store", false, "refuse to serve without a configured object store")
	flag.Parse()
	if flag.NArg() != 2 {
		log.Fatal("usage: publisher [-fail-if-pending] [-require-store] CONFIG SOCKET")
	}
	s, e := loadService(context.Background(), flag.Arg(0), *failIfPending, *requireStore)
	if e != nil {
		log.Fatal(e)
	}
	var l net.Listener
	if flag.Arg(1) == "systemd" {
		if os.Getenv("LISTEN_PID") != strconv.Itoa(os.Getpid()) || os.Getenv("LISTEN_FDS") != "1" {
			log.Fatal("expected one systemd listener")
		}
		fd := os.NewFile(3, "publisher.socket")
		l, e = net.FileListener(fd)
		fd.Close()
		if e != nil {
			log.Fatal(e)
		}
		if l.Addr().Network() != "unix" {
			log.Fatal("expected Unix socket")
		}
	} else {
		l, e = net.Listen("unix", flag.Arg(1))
		if e != nil {
			log.Fatal(e)
		}
		if e = os.Chmod(flag.Arg(1), 0600); e != nil {
			log.Fatal(e)
		}
	}
	// /upload body 在 handler 内用 ResponseController 施加 90s 绝对 deadline；
	// 全局 ReadTimeout 留 5min，WriteTimeout 覆盖 seal 的 35min 操作上限。
	srv := http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       5 * time.Minute,
		WriteTimeout:      40 * time.Minute,
	}
	log.Fatal(srv.Serve(l))
}

// parseReconcile 解析 `reconcile -kind switch|seal [-action resume|abort] CONFIG`，不做任何 I/O。
// Go flag 同时接受 -kind 与 --kind，因此与规格里 `reconcile --kind switch` 的写法一致。
func parseReconcile(args []string) (kind, action, configPath string, err error) {
	fs := flag.NewFlagSet("reconcile", flag.ContinueOnError)
	kindFlag := fs.String("kind", "", "intent kind: switch or seal")
	actionFlag := fs.String("action", "resume", "offline action: resume or abort")
	if err = fs.Parse(args); err != nil {
		return "", "", "", err
	}
	kind, action = *kindFlag, *actionFlag
	if fs.NArg() != 1 || (kind != "switch" && kind != "seal") || (action != "resume" && action != "abort") {
		return "", "", "", errors.New("usage: publisher reconcile -kind switch|seal [-action resume|abort] CONFIG")
	}
	return kind, action, fs.Arg(0), nil
}

// offlineReconcile 只在原 owner 已停止 listener 时使用，进程不创建 socket。
func offlineReconcile(ctx context.Context, configPath, kind, action string) error {
	s, err := loadConfiguredService(configPath)
	if err != nil {
		return err
	}
	return s.Reconcile(ctx, kind, action)
}
