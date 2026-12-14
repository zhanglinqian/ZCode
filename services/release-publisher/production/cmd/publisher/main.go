package main

import (
	"encoding/json"
	publisher "fenjue/releasepublisher"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

func main() {
	if len(os.Args) != 3 {
		log.Fatal("usage: publisher CONFIG SOCKET")
	}
	b, e := os.ReadFile(os.Args[1])
	if e != nil {
		log.Fatal(e)
	}
	var s publisher.Service
	if e = json.Unmarshal(b, &s); e != nil {
		log.Fatal(e)
	}
	if e = s.ConfigureStore(); e != nil {
		log.Fatal(e)
	}
	if e = s.Recover(); e != nil {
		log.Fatal(e)
	}
	var l net.Listener
	if os.Args[2] == "systemd" {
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
		l, e = net.Listen("unix", os.Args[2])
		if e != nil {
			log.Fatal(e)
		}
		if e = os.Chmod(os.Args[2], 0600); e != nil {
			log.Fatal(e)
		}
	}
	srv := http.Server{Handler: &s, ReadTimeout: time.Minute, WriteTimeout: 2 * time.Minute}
	log.Fatal(srv.Serve(l))
}
