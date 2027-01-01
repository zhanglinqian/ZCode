package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	publisherAuthority = "10.9.0.6:8443"
	descriptorLimit    = 4096
	leasePollInterval  = 500 * time.Millisecond
	managedPutTimeout  = 5 * time.Minute
)

var (
	errInvalidUploadLease = errors.New("release upload descriptor or lease is invalid")
	// errUploadConnectivity 仅在 Host 确认纯连接故障后返回，交 supervisor 重建租约续传。
	errUploadConnectivity = errors.New("release upload connectivity failure; rebuild lease and resume")
	runIDPattern          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
)

type uploadDescriptor struct {
	RunID              string `json:"runId"`
	ProxyEndpoint      string `json:"proxyEndpoint"`
	PeerDeviceID       string `json:"peerDeviceId"`
	PublisherAuthority string `json:"publisherAuthority"`
	Capability         string `json:"capability"`
	ExpiresAt          int64  `json:"expiresAt"`
	LeaseEpoch         uint64 `json:"leaseEpoch"`
	LeaseDeadline      int64  `json:"leaseDeadline"`
}

func readUploadDescriptor(path string) (uploadDescriptor, error) {
	var d uploadDescriptor
	f, err := openUploadDescriptor(path)
	if err != nil {
		return d, errInvalidUploadLease
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, descriptorLimit+1))
	if err != nil || len(raw) > descriptorLimit || json.Unmarshal(raw, &d) != nil {
		return d, errInvalidUploadLease
	}
	// 令牌和文件内容只用于授权，不出现在错误消息里。
	token, err := hex.DecodeString(d.Capability)
	portText, loopback := strings.CutPrefix(d.ProxyEndpoint, "http://127.0.0.1:")
	port, portErr := strconv.ParseUint(portText, 10, 16)
	if err != nil || len(token) != 32 || !loopback || portErr != nil || port == 0 ||
		strconv.FormatUint(port, 10) != portText || d.PublisherAuthority != publisherAuthority ||
		!runIDPattern.MatchString(d.RunID) ||
		strings.TrimSpace(d.PeerDeviceID) == "" || d.LeaseEpoch == 0 ||
		d.LeaseDeadline <= time.Now().UnixMilli() || d.ExpiresAt < d.LeaseDeadline {
		return d, errInvalidUploadLease
	}
	return d, nil
}

func (d uploadDescriptor) identity() uploadDescriptor {
	d.LeaseEpoch = 0
	d.LeaseDeadline = 0
	return d
}

type uploadLease struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	done   chan struct{}
	path   string
	mu     sync.Mutex
	latest uploadDescriptor
}

func watchUploadLease(ctx context.Context, path string) (*uploadLease, error) {
	d, err := readUploadDescriptor(path)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	lease := &uploadLease{ctx: ctx, cancel: cancel, done: make(chan struct{}), path: path, latest: d}
	go lease.watch(d)
	return lease, nil
}

func (l *uploadLease) watch(d uploadDescriptor) {
	defer close(l.done)
	for {
		timer := time.NewTimer(min(leasePollInterval, time.Until(time.UnixMilli(d.LeaseDeadline))))
		select {
		case <-l.ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		var err error
		d, err = l.refresh()
		if err != nil {
			return
		}
	}
}

func (l *uploadLease) close() {
	l.cancel(nil)
	<-l.done
}

func (l *uploadLease) refresh() (uploadDescriptor, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := context.Cause(l.ctx); err != nil {
		return uploadDescriptor{}, err
	}
	d, err := readUploadDescriptor(l.path)
	if err != nil || l.latest.LeaseDeadline <= time.Now().UnixMilli() ||
		d.identity() != l.latest.identity() || d.LeaseEpoch < l.latest.LeaseEpoch ||
		(d.LeaseEpoch == l.latest.LeaseEpoch && d.LeaseDeadline != l.latest.LeaseDeadline) {
		l.cancel(errInvalidUploadLease)
		return uploadDescriptor{}, errInvalidUploadLease
	}
	l.latest = d
	return d, context.Cause(l.ctx)
}

func (l *uploadLease) confirmConnectivity(failedLease uploadDescriptor) error {
	if err := l.requireSameLease(failedLease); err != nil {
		return err
	}
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: noRedirect}
	statusURL := failedLease.ProxyEndpoint + "/release-upload/" + failedLease.RunID + "/status"
	req, err := http.NewRequestWithContext(l.ctx, http.MethodGet, statusURL, nil)
	if err != nil {
		return errors.New("could not construct release upload Host status request")
	}
	req.Header.Set("Proxy-Authorization", "Bearer "+failedLease.Capability)
	res, err := client.Do(req)
	if err != nil {
		return errors.New("could not contact release upload Host")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("release upload Host status: HTTP %d", res.StatusCode)
	}
	var status struct {
		Failure *string `json:"failure"`
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, descriptorLimit+1))
	if err != nil || len(raw) > descriptorLimit || json.Unmarshal(raw, &status) != nil || status.Failure == nil || *status.Failure != "connectivity" {
		return errors.New("release upload Host did not confirm a connectivity failure")
	}
	return l.requireSameLease(failedLease)
}

func (l *uploadLease) requireSameLease(previous uploadDescriptor) error {
	d, err := l.refresh()
	if err != nil {
		return err
	}
	// 续期只改 epoch 与 deadline；refresh 已确认身份不变、代次未回退且未过期。
	if d.identity() != previous.identity() || d.LeaseEpoch < previous.LeaseEpoch {
		return errors.New("release upload lease changed during connectivity confirmation")
	}
	return nil
}

func noRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func managedUploadClient(base *http.Client, d uploadDescriptor) (*http.Client, error) {
	transport, ok := base.Transport.(*http.Transport)
	if !ok {
		return nil, errors.New("managed upload requires an HTTP transport")
	}
	proxyURL, err := url.Parse(d.ProxyEndpoint)
	if err != nil {
		return nil, errInvalidUploadLease
	}
	proxyTransport := transport.Clone()
	proxyTransport.Proxy = http.ProxyURL(proxyURL)
	proxyTransport.TLSHandshakeTimeout = 15 * time.Second
	proxyTransport.GetProxyConnectHeader = func(_ context.Context, _ *url.URL, target string) (http.Header, error) {
		if target != publisherAuthority {
			return nil, errors.New("unexpected release upload CONNECT authority")
		}
		return http.Header{"Proxy-Authorization": {"Bearer " + d.Capability}}, nil
	}
	proxyTransport.OnProxyConnectResponse = func(_ context.Context, _ *url.URL, _ *http.Request, res *http.Response) error {
		if res.StatusCode == http.StatusOK {
			return nil
		}
		return &uploadHTTPError{status: res.StatusCode, message: fmt.Sprintf("release upload CONNECT: HTTP %d", res.StatusCode)}
	}
	return &http.Client{Transport: proxyTransport, Timeout: base.Timeout, CheckRedirect: noRedirect}, nil
}

type uploadHTTPError struct {
	status  int
	message string
}

func (e *uploadHTTPError) Error() string { return e.message }

func isUploadConnectivityError(err error) bool {
	var statusErr *uploadHTTPError
	if errors.As(err, &statusErr) {
		switch statusErr.status {
		case 408, 499, 502, 504:
			return true
		}
		return false
	}
	var networkErr net.Error
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE) ||
		isPlatformDisconnect(err) || (errors.As(err, &networkErr) && networkErr.Timeout())
}

func (c *config) uploadPart(path string, part []byte, s signed, lease *uploadLease) (bool, error) {
	if lease == nil {
		if c.requireP2P {
			return false, errors.New("P2P strict mode forbids direct upload")
		}
		_, err := c.do(http.MethodPut, path, part, s)
		return false, err
	}
	d, err := lease.refresh()
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithTimeout(lease.ctx, managedPutTimeout)
	_, err = c.doContext(ctx, http.MethodPut, path, part, s)
	cancel()
	if err == nil || context.Cause(lease.ctx) != nil || !isUploadConnectivityError(err) ||
		(!c.requireP2P && c.uploadClient == c.client) {
		return false, err
	}
	c.uploadClient.CloseIdleConnections()
	if err := lease.confirmConnectivity(d); err != nil {
		return false, err
	}
	if c.requireP2P {
		// 严格模式不回落直连：Host 已确认连接故障，交 supervisor 重建租约续传。
		return false, errUploadConnectivity
	}
	c.uploadClient = c.client
	return true, nil
}

func (c *config) uploadWithDescriptor(s signed, dir, path string) error {
	if c.endpoint.String() != "https://"+publisherAuthority {
		return errors.New("managed upload requires the fixed publisher HTTPS endpoint")
	}
	lease, err := watchUploadLease(c.requestContext(), path)
	if err != nil {
		return err
	}
	defer lease.close()
	d, err := lease.refresh()
	if err != nil {
		return err
	}
	client, err := managedUploadClient(c.uploadClient, d)
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	control := *c.client
	control.CheckRedirect = noRedirect
	managed := *c
	managed.ctx = lease.ctx
	managed.proxyDescriptor = path
	managed.client = &control
	managed.uploadClient = client
	err = managed.uploadFiles(s, dir, lease)
	if cause := context.Cause(lease.ctx); cause != nil {
		return cause
	}
	return err
}
