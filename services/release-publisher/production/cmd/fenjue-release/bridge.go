package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var bridgePeerID = regexp.MustCompile(`^[a-f0-9]{32}$`)

func runBridge(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || (args[0] != "prepare" && args[0] != "renew" && args[0] != "stop") {
		return errors.New("bridge requires prepare, renew or stop")
	}
	command := args[0]
	flags := flag.NewFlagSet("bridge "+command, flag.ContinueOnError)
	flags.SetOutput(stderr)
	directory := os.Getenv("FENJUE_RELEASE_UPLOAD_CONTROL_DIR")
	runID := flags.String("run-id", "", "发布运行 ID")
	var peerID, expiry string
	if command == "prepare" {
		flags.StringVar(&peerID, "peer-device-id", "", "已配对的发布目标设备 ID")
		flags.StringVar(&expiry, "expires-at", "", "绝对到期时间（RFC3339）")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 || !filepath.IsAbs(directory) || !runIDPattern.MatchString(*runID) {
		return errors.New("invalid bridge run ID, control directory or arguments")
	}
	requestBody := map[string]any{"runId": *runID}
	if command == "prepare" {
		expiresAt, err := time.Parse(time.RFC3339, expiry)
		if err != nil || !expiresAt.After(time.Now()) || !bridgePeerID.MatchString(peerID) {
			return errors.New("invalid bridge peer or expiry")
		}
		requestBody["peerDeviceId"] = peerID
		requestBody["expiresAt"] = expiresAt.UnixMilli()
	}
	control, err := openUploadDescriptor(filepath.Join(directory, "control.json"))
	if err != nil {
		return errors.New("release upload control unavailable")
	}
	var target struct {
		Endpoint   string `json:"endpoint"`
		Capability string `json:"capability"`
	}
	contents, readErr := io.ReadAll(io.LimitReader(control, descriptorLimit+1))
	_ = control.Close()
	if readErr != nil || len(contents) > descriptorLimit || json.Unmarshal(contents, &target) != nil {
		return errors.New("invalid release upload control file")
	}
	portText, loopback := strings.CutPrefix(target.Endpoint, "http://127.0.0.1:")
	port, portErr := strconv.ParseUint(portText, 10, 16)
	token, tokenErr := hex.DecodeString(target.Capability)
	if !loopback || portErr != nil || port == 0 || strconv.FormatUint(port, 10) != portText || tokenErr != nil || len(token) != 32 {
		return errors.New("invalid release upload control file")
	}
	encoded, err := json.Marshal(requestBody)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target.Endpoint+"/"+command, bytes.NewReader(encoded))
	if err != nil {
		return errors.New("invalid release upload control request")
	}
	request.Header.Set("Authorization", "Bearer "+target.Capability)
	request.Header.Set("Content-Type", "application/json")
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return errors.New("release upload control request failed")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("release upload control returned HTTP %d", response.StatusCode)
	}
	if command != "prepare" {
		return nil
	}
	var prepared struct {
		DescriptorPath string `json:"descriptorPath"`
	}
	result, err := io.ReadAll(io.LimitReader(response.Body, descriptorLimit+1))
	if err != nil || len(result) > descriptorLimit || json.Unmarshal(result, &prepared) != nil ||
		!filepath.IsAbs(prepared.DescriptorPath) || strings.ContainsAny(prepared.DescriptorPath, "\r\n") ||
		filepath.Dir(prepared.DescriptorPath) != filepath.Clean(directory) {
		return errors.New("invalid release upload descriptor response")
	}
	_, err = fmt.Fprintln(stdout, prepared.DescriptorPath)
	return err
}
