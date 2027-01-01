package publisher

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
)

// errObjectNotFound 表示对象不存在；由具体存储实现返回。
var errObjectNotFound = errors.New("object not found")

// objectStore 是发布服务的对象存储抽象（焚诀独立并存方案 §4.6b）。
// 页面层只做 Put/Get/Exists/Delete：单个对象 PUT 在 S3 兼容实现里是原子的，
// 正好替代本地文件系统由 os.Rename 提供的「封存」与「切换入口」语义。
type objectStore interface {
	// PutFile 把本地文件上传为对象。实现必须校验 size 与 sha256（调用方已用清单校验过本地文件）。
	PutFile(ctx context.Context, key, localPath, contentType string) error
	PutBytes(ctx context.Context, key string, data []byte, contentType string) error
	// GetBytes 读取对象；不存在时返回 errObjectNotFound。
	GetBytes(ctx context.Context, key string) ([]byte, error)
	Exists(ctx context.Context, key string) (bool, error)
	Delete(ctx context.Context, key string) error
	// Head 返回 Content-Length；不存在时返回 errObjectNotFound。
	Head(ctx context.Context, key string) (int64, error)
	// GetTo 把对象流式写入 out；不存在时返回 errObjectNotFound。
	GetTo(ctx context.Context, key string, out io.Writer) error
}

// StoreConfig 对应发布服务配置里的 Store 段；为空时发布服务保持原有的本地文件系统行为。
type StoreConfig struct {
	Endpoint  string `json:"Endpoint"`
	Bucket    string `json:"Bucket"`
	Prefix    string `json:"Prefix,omitempty"`
	Region    string `json:"Region,omitempty"`
	AccessKey string `json:"AccessKey"`
	SecretKey string `json:"SecretKey"`
	// Insecure 允许 http 端点（内网 RustFS 未启用 TLS 时使用）。
	Insecure bool `json:"Insecure,omitempty"`
}

func (c *StoreConfig) normalizedPrefix() string {
	return strings.Trim(strings.TrimSpace(c.Prefix), "/")
}

// Summary 返回不含密钥的 Store 概况，供启动日志做非秘密配置复核。
// endpoint 只保留 scheme/host/path：URL 里即使误带了 userinfo 也不会被打印。
func (c *StoreConfig) Summary() string {
	endpoint := "<invalid endpoint>"
	if u, err := url.Parse(strings.TrimSpace(c.Endpoint)); err == nil && u.Scheme != "" && u.Host != "" {
		u.User = nil
		endpoint = u.String()
	}
	region := c.Region
	if region == "" {
		region = "us-east-1"
	}
	return fmt.Sprintf("endpoint=%s bucket=%s prefix=%s region=%s", endpoint, c.Bucket, c.normalizedPrefix(), region)
}

// storeUncertain 报告一次失败的 Store 调用是否可能已被远端提交。
// 只有明确未提交（404、请求未发出、4xx 拒绝）才返回 false；超时、取消与无法识别的错误类型
// 一律按不确定处理，调用方据此决定能否删除对象。
func storeUncertain(err error) bool {
	if err == nil || errors.Is(err, errObjectNotFound) {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
		return true
	}
	var se *storeError
	if errors.As(err, &se) {
		return se.uncertain
	}
	return true
}

// joinStoreKey 拼接对象键并规范化多余斜杠。
func joinStoreKey(parts ...string) string {
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.Trim(part, "/")
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return strings.Join(out, "/")
}

// sealMarkerName 是桶内的封存标记；存在即表示该版本目录已完整上传、不可再写入。
const sealMarkerName = ".sealed.json"

func contentTypeFor(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".json"):
		return "application/json"
	case strings.HasSuffix(lower, ".yml"), strings.HasSuffix(lower, ".yaml"):
		return "text/yaml; charset=utf-8"
	case strings.HasSuffix(lower, ".sig"), strings.HasSuffix(lower, "sha512sums"), strings.HasSuffix(lower, "sha256sums"):
		return "application/octet-stream"
	case strings.HasSuffix(lower, ".blockmap"):
		return "application/octet-stream"
	default:
		return "application/octet-stream"
	}
}
