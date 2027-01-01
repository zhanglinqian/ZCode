package publisher

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// storeError 标记一次失败的 Store 调用后远端状态是否确定。
// uncertain=true 表示请求可能已被远端提交（请求完整发出后响应丢失、5xx、408、超时、取消），
// 调用方不得据此删除对象；只有请求未发出或被 4xx 明确拒绝才视为确定未提交。
type storeError struct {
	uncertain bool
	err       error
}

func (e *storeError) Error() string { return e.err.Error() }
func (e *storeError) Unwrap() error { return e.err }

// s3Store 是不依赖第三方 SDK 的最小 S3 兼容客户端（AWS SigV4，路径风格寻址）。
// 发布服务只需要对象级 PUT/GET/HEAD/DELETE，不引入完整 SDK 可避免额外依赖与构建约束。
type s3Store struct {
	config StoreConfig
	client *http.Client
	now    func() time.Time
}

func newS3Store(config StoreConfig) (*s3Store, error) {
	if strings.TrimSpace(config.Endpoint) == "" {
		return nil, errors.New("store endpoint is required")
	}
	if strings.TrimSpace(config.Bucket) == "" {
		return nil, errors.New("store bucket is required")
	}
	if strings.TrimSpace(config.AccessKey) == "" || strings.TrimSpace(config.SecretKey) == "" {
		return nil, errors.New("store access key and secret key are required")
	}
	if config.Region == "" {
		config.Region = "us-east-1"
	}
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Scheme == "" || endpoint.Host == "" {
		return nil, fmt.Errorf("invalid store endpoint %q", config.Endpoint)
	}
	if endpoint.Scheme != "http" && endpoint.Scheme != "https" {
		return nil, fmt.Errorf("unsupported store endpoint scheme %q", endpoint.Scheme)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second
	return &s3Store{
		config: config,
		client: &http.Client{Transport: transport},
		now:    time.Now,
	}, nil
}

func (s *s3Store) objectURL(key string) (*url.URL, string) {
	base := strings.TrimRight(s.config.Endpoint, "/")
	prefix := s.config.normalizedPrefix()
	objectKey := joinStoreKey(prefix, key)
	rawPath := "/" + s.config.Bucket
	if objectKey != "" {
		rawPath += "/" + objectKey
	}
	u, _ := url.Parse(base + rawPath)
	return u, rawPath
}

func (s *s3Store) encodePath(rawPath string) string {
	segments := strings.Split(rawPath, "/")
	for i, segment := range segments {
		segments[i] = awsURIEncode(segment)
	}
	return strings.Join(segments, "/")
}

// awsURIEncode 按 AWS SigV4 要求编码：仅保留 A-Z a-z 0-9 - _ . ~，其余 %XX（大写）。
func awsURIEncode(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9',
			c == '-', c == '_', c == '.', c == '~':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func (s *s3Store) signRequest(req *http.Request, bodyHash, canonicalPath string) {
	t := s.now().UTC()
	amzDate := t.Format("20060102T150405Z")
	dateStamp := t.Format("20060102")
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", bodyHash)

	host := req.URL.Host
	headers := map[string]string{
		"host":                 host,
		"x-amz-content-sha256": bodyHash,
		"x-amz-date":           amzDate,
	}
	keys := make([]string, 0, len(headers))
	for k := range headers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var canonicalHeaders strings.Builder
	for _, k := range keys {
		canonicalHeaders.WriteString(k + ":" + strings.TrimSpace(headers[k]) + "\n")
	}
	signedHeaders := strings.Join(keys, ";")
	canonicalRequest := strings.Join([]string{
		req.Method,
		canonicalPath,
		"",
		canonicalHeaders.String(),
		signedHeaders,
		bodyHash,
	}, "\n")
	scope := dateStamp + "/" + s.config.Region + "/s3/aws4_request"
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		sha256Hex([]byte(canonicalRequest)),
	}, "\n")
	kDate := hmacSHA256([]byte("AWS4"+s.config.SecretKey), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(s.config.Region))
	kService := hmacSHA256(kRegion, []byte("s3"))
	kSigning := hmacSHA256(kService, []byte("aws4_request"))
	signature := hex.EncodeToString(hmacSHA256(kSigning, []byte(stringToSign)))
	req.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		s.config.AccessKey, scope, signedHeaders, signature,
	))
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *s3Store) do(ctx context.Context, method, key string, body io.Reader, size int64, bodyHash, contentType string) (*http.Response, error) {
	u, rawPath := s.objectURL(key)
	// 用 httptrace 判断请求（含 body）是否已完整写出：写出前的失败可以确定远端未提交，
	// 写出后的任何失败都无法区分"远端未收到"与"响应丢失"，一律按不确定处理，供调用方决定能否 Delete。
	var written atomic.Bool
	traceCtx := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			if info.Err == nil {
				written.Store(true)
			}
		},
	})
	req, err := http.NewRequestWithContext(traceCtx, method, u.String(), body)
	if err != nil {
		return nil, &storeError{err: err}
	}
	if body != nil {
		req.ContentLength = size
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	s.signRequest(req, bodyHash, s.encodePath(rawPath))
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, &storeError{uncertain: written.Load(), err: err}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp, nil
	}
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		// 404 是确定结果，直接返回哨兵供调用方 errors.Is 判断。
		return nil, errObjectNotFound
	}
	// 4xx（408 除外）是远端明确拒绝，可确定未提交；5xx 与 408 可能是上游已提交而中间代理丢失响应。
	uncertain := resp.StatusCode >= 500 || resp.StatusCode == http.StatusRequestTimeout
	return nil, &storeError{uncertain: uncertain, err: fmt.Errorf("store %s %s failed: HTTP %d: %s", method, key, resp.StatusCode, strings.TrimSpace(string(payload)))}
}

func (s *s3Store) PutBytes(ctx context.Context, key string, data []byte, contentType string) error {
	hash := sha256Hex(data)
	resp, err := s.do(ctx, http.MethodPut, key, bytes.NewReader(data), int64(len(data)), hash, contentType)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (s *s3Store) PutFile(ctx context.Context, key, localPath, contentType string) error {
	// 以下失败都发生在请求发出之前，远端确定未收到任何字节。
	file, err := os.Open(localPath)
	if err != nil {
		return &storeError{err: err}
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return &storeError{err: err}
	}
	hasher := sha256.New()
	if _, err = io.Copy(hasher, file); err != nil {
		return &storeError{err: err}
	}
	bodyHash := hex.EncodeToString(hasher.Sum(nil))
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return &storeError{err: err}
	}
	resp, err := s.do(ctx, http.MethodPut, key, file, info.Size(), bodyHash, contentType)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (s *s3Store) GetBytes(ctx context.Context, key string) ([]byte, error) {
	// GET 与 HEAD 都用空载荷哈希。
	resp, err := s.do(ctx, http.MethodGet, key, nil, 0, sha256Hex(nil), "")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(resp.Body)
}

func (s *s3Store) Exists(ctx context.Context, key string) (bool, error) {
	resp, err := s.do(ctx, http.MethodHead, key, nil, 0, sha256Hex(nil), "")
	if errors.Is(err, errObjectNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	resp.Body.Close()
	return true, nil
}

func (s *s3Store) Delete(ctx context.Context, key string) error {
	resp, err := s.do(ctx, http.MethodDelete, key, nil, 0, sha256Hex(nil), "")
	if errors.Is(err, errObjectNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// physicalKey 返回 journal 需要核对的实际桶内 key。
func (s *s3Store) physicalKey(key string) string {
	return joinStoreKey(s.config.normalizedPrefix(), key)
}

func (s *s3Store) Head(ctx context.Context, key string) (int64, error) {
	resp, err := s.do(ctx, http.MethodHead, key, nil, 0, sha256Hex(nil), "")
	if errors.Is(err, errObjectNotFound) {
		return 0, err
	}
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.ContentLength < 0 {
		return 0, errors.New("store object has no length")
	}
	return resp.ContentLength, nil
}

func (s *s3Store) GetTo(ctx context.Context, key string, out io.Writer) error {
	resp, err := s.do(ctx, http.MethodGet, key, nil, 0, sha256Hex(nil), "")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, err = io.Copy(out, resp.Body)
	return err
}
