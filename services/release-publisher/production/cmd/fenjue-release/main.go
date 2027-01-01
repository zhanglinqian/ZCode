// fenjue-release 是构建机与操作员使用的发布客户端：生成并签署候选清单、断点续传、
// 冻结交接候选、完成 Windows 签名往返、封存与切换入口。更新签名本身沿用
// packages/desktop/scripts/sign-fenjue-update.mjs，本程序不持有更新签名私钥。
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const partSize = 4 << 20

type artifact struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type manifest struct {
	Platform string     `json:"platform"`
	Version  string     `json:"version"`
	Files    []artifact `json:"files"`
	Channel  string     `json:"channel,omitempty"`
	Handoff  bool       `json:"handoff,omitempty"`
	// Product 标记清单属于哪个产品。omitempty：焚诀不传时清单字节与改造前完全一致。
	Product string `json:"product,omitempty"`
}

type signed struct {
	Raw []byte
	Sig []byte
}

type progressFile struct {
	Index  int    `json:"index"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Offset int64  `json:"offset"`
}

type progressSnapshot struct {
	Ready      bool           `json:"ready"`
	Platform   string         `json:"platform"`
	Version    string         `json:"version"`
	Phase      string         `json:"phase"`
	BytesDone  int64          `json:"bytesDone"`
	BytesTotal int64          `json:"bytesTotal"`
	FilesDone  int            `json:"filesDone"`
	FilesTotal int            `json:"filesTotal"`
	Files      []progressFile `json:"files"`
}

type config struct {
	endpoint *url.URL
	// client 是控制面以及 /status、/artifact、/sidecar 使用的直连 transport。
	client *http.Client
	// uploadClient 只用于 /upload PUT；无 descriptor 时与 control 一样直连。
	uploadClient *http.Client
	// ctx 传播到每个 HTTP 请求，signal 或共享 deadlineAt 取消时立即中止在途请求。
	ctx             context.Context
	releaseKey      ed25519.PrivateKey
	state           string
	out             io.Writer
	proxyDescriptor string
	// product 标记本次发布的产品；空串或焚诀表示不上产品前缀（兼容旧行为）。
	product string
	// requireP2P 为严格模式：upload 必须有有效 descriptor，禁止任何直接上传。
	requireP2P bool
}

func main() {
	// SIGINT/SIGTERM 协作取消在途请求并以非零退出，不触发 status/fallback。
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := runContext(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "fenjue-release:", err)
		os.Exit(exitCode(err))
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	return runContext(context.Background(), args, stdout, stderr)
}

func runContext(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(args) > 0 && args[0] == "bridge" {
		return runBridge(ctx, args[1:], stdout, stderr)
	}
	f := flag.NewFlagSet("fenjue-release", flag.ContinueOnError)
	f.SetOutput(stderr)
	endpoint := f.String("endpoint", os.Getenv("FENJUE_RELEASE_ENDPOINT"), "发布服务地址（或 FENJUE_RELEASE_ENDPOINT）")
	ca := f.String("ca", os.Getenv("FENJUE_RELEASE_CA"), "校验服务端的 CA 证书")
	cert := f.String("cert", os.Getenv("FENJUE_RELEASE_CERT"), "客户端证书")
	key := f.String("key", os.Getenv("FENJUE_RELEASE_KEY_FILE"), "客户端私钥")
	releaseKey := f.String("release-key", os.Getenv("FENJUE_RELEASE_SIGNING_KEY"), "发布清单签名私钥（PKCS8 PEM 或 32/64 字节原始密钥）")
	state := f.String("state", os.Getenv("FENJUE_RELEASE_STATE"), "保存候选清单与签名的本地目录")
	product := f.String("product", os.Getenv("FENJUE_RELEASE_PRODUCT"), "发布的产品：fenjue（默认）或 yiyuan 等；非焚诀产品在键最前面加产品段")
	deadlineAt := f.String("deadline-at", os.Getenv("FENJUE_RELEASE_DEADLINE_AT"), "可选的共享绝对截止时间（RFC3339），同一发布流程的所有调用共用")
	f.StringVar(deadlineAt, "deadlineAt", os.Getenv("FENJUE_RELEASE_DEADLINE_AT"), "deadline-at 的别名")
	proxyDescriptor := f.String("proxy-descriptor", "", "受管 Host 提供的私有 descriptor 文件（仅 upload）")
	if err := f.Parse(args); err != nil {
		return err
	}
	var descriptorFlagSet bool
	f.Visit(func(option *flag.Flag) { descriptorFlagSet = descriptorFlagSet || option.Name == "proxy-descriptor" })
	if descriptorFlagSet && (f.Arg(0) != "upload" || *proxyDescriptor == "") {
		return errors.New("-proxy-descriptor requires a file and the upload command")
	}
	if !descriptorFlagSet && f.Arg(0) == "upload" {
		*proxyDescriptor = os.Getenv("FENJUE_RELEASE_UPLOAD_DESCRIPTOR_PATH")
	}
	ctx, cancelDeadline, err := applyDeadline(ctx, *deadlineAt)
	if err != nil {
		return err
	}
	defer cancelDeadline()
	if *endpoint == "" || *ca == "" || *cert == "" || *key == "" {
		return errors.New("endpoint, ca, cert and key are required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	c, err := newConfig(*endpoint, *ca, *cert, *key, *releaseKey, *state, *product)
	if err != nil {
		return err
	}
	c.ctx = ctx
	c.out = stdout
	c.proxyDescriptor = *proxyDescriptor
	c.requireP2P = os.Getenv("FENJUE_RELEASE_REQUIRE_P2P") == "1"
	return c.dispatch(f.Arg(0), f.Args()[1:])
}

const exitUploadConnectivity = 75

func exitCode(err error) int {
	if errors.Is(err, errUploadConnectivity) {
		return exitUploadConnectivity
	}
	return 1
}

func applyDeadline(ctx context.Context, value string) (context.Context, context.CancelFunc, error) {
	if strings.TrimSpace(value) == "" {
		return ctx, func() {}, nil
	}
	deadline, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(value))
	if err != nil {
		return nil, nil, fmt.Errorf("invalid deadline-at %q: %w", value, err)
	}
	deadlineCtx, cancel := context.WithDeadline(ctx, deadline)
	return deadlineCtx, cancel, nil
}

func newConfig(endpoint, ca, cert, key, releaseKey, state, product string) (*config, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, errors.New("endpoint must be an https URL")
	}
	pool := x509.NewCertPool()
	pemBytes, err := os.ReadFile(ca)
	if err != nil {
		return nil, err
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("ca file contains no certificate")
	}
	pair, err := tls.LoadX509KeyPair(cert, key)
	if err != nil {
		return nil, err
	}
	c := &config{
		endpoint:     u,
		state:        state,
		product:      product,
		client:       newHTTPClient(pool, pair),
		uploadClient: newHTTPClient(pool, pair),
	}
	if releaseKey != "" {
		if c.releaseKey, err = loadReleaseKey(releaseKey); err != nil {
			return nil, err
		}
	}
	if c.state == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return nil, err
		}
		c.state = filepath.Join(dir, "fenjue-release")
	}
	return c, nil
}

// newHTTPClient 为 control 与 upload 各建一份独立 transport；Proxy 固定为 nil，
// 不允许受 HTTP(S)_PROXY 环境变量影响。upload 的 CONNECT proxy 后续由 descriptor 单独注入。
func newHTTPClient(pool *x509.CertPool, pair tls.Certificate) *http.Client {
	return &http.Client{
		Timeout: 0,
		Transport: &http.Transport{
			Proxy:                 nil,
			ResponseHeaderTimeout: 60 * time.Second,
			TLSClientConfig: &tls.Config{
				RootCAs:      pool,
				Certificates: []tls.Certificate{pair},
				MinVersion:   tls.VersionTLS12,
			},
		},
	}
}

func loadReleaseKey(path string) (ed25519.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if block, _ := pem.Decode(data); block != nil {
		if parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
			if k, ok := parsed.(ed25519.PrivateKey); ok {
				return k, nil
			}
			return nil, errors.New("release key is not Ed25519")
		}
	}
	if len(data) == ed25519.SeedSize {
		return ed25519.NewKeyFromSeed(data), nil
	}
	if len(data) == ed25519.PrivateKeySize {
		return ed25519.PrivateKey(data), nil
	}
	return nil, errors.New("unsupported release key format")
}

func (c *config) dispatch(command string, args []string) error {
	if err := c.requestContext().Err(); err != nil {
		return err
	}
	switch command {
	case "stage":
		return c.stage(args)
	case "progress":
		m, err := c.load(args, false)
		if err != nil {
			return err
		}
		return c.progress(m)
	case "upload", "freeze", "seal":
		// 同一版本的交接候选与完整候选各有一份清单；优先用完整候选，没有时回退到交接候选。
		m, err := c.load(args, false)
		if os.IsNotExist(err) {
			m, err = c.load(args, true)
		}
		if err != nil {
			return err
		}
		switch command {
		case "upload":
			dir := ""
			if len(args) > 2 {
				dir = args[2]
			}
			if command == "upload" && dir == "" {
				return errors.New("usage: upload <platform> <version> <dir>")
			}
			if c.proxyDescriptor != "" {
				return c.uploadWithDescriptor(m, dir, c.proxyDescriptor)
			}
			if c.requireP2P {
				return errors.New("P2P strict mode requires an upload descriptor")
			}
			return c.upload(m, dir)
		case "freeze":
			_, err = c.do("POST", "/freeze", nil, m)
			return err
		default:
			_, err = c.do("POST", "/seal", nil, m)
			return err
		}
	case "manifest":
		// 操作员从本机留档目录重新生成同一份清单：清单内容是确定的，无需由构建机再传一次。
		if len(args) != 3 {
			return errors.New("usage: manifest <platform> <version> <dir>")
		}
		m, err := buildManifest(args[0], args[1], args[2], "stable", false, nil, c.product)
		if err != nil {
			return err
		}
		s, err := signManifest(c.releaseKey, m)
		if err != nil {
			return err
		}
		if err = c.save(args[0], args[1], false, s); err != nil {
			return err
		}
		fmt.Fprintln(c.out, hashOf(s.Raw))
		return nil
	case "pending":
		return c.pending()
	case "artifact":
		return c.artifact(args)
	case "sidecar":
		return c.sidecar(args)
	case "promote", "rollback":
		return c.switchEntry(command, args)
	}
	return errors.New("unknown command; use stage, upload, progress, freeze, manifest, pending, artifact, sidecar, seal, promote or rollback")
}

// buildManifest 从留档目录生成清单：只收录普通文件，按路径稳定排序，遇到符号链接即拒绝。
func buildManifest(platform, version string, dir string, channel string, handoff bool, includes []string, product string) (manifest, error) {
	m := manifest{Platform: platform, Version: version, Channel: channel, Handoff: handoff, Files: []artifact{}, Product: product}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || path == dir {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("not a regular file: %s", path)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		// 交接候选只收录顶层文件：Windows 的 filepath.Match 会跨 "/" 匹配，
		// 宽泛模式会把 win-unpacked 等构建中间目录里的内部 exe 一并带入。
		if handoff && (strings.Contains(rel, "/") || !matchesAny(filepath.Base(rel), includes) || isSignedArtifact(platform, rel)) {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		h := sha256.New()
		n, err := io.Copy(h, f)
		f.Close()
		if err != nil {
			return err
		}
		m.Files = append(m.Files, artifact{Path: rel, Size: n, SHA256: hex.EncodeToString(h.Sum(nil))})
		return nil
	})
	return m, err
}

// entryFiles 与服务端的平台入口清单一致；入口清单在签名之后才生成。
var entryFiles = map[string]string{"macos-arm64": "latest-mac.yml", "android-arm64": "latest.json", "windows-x64": "latest.yml", "linux-x64": "latest-linux.yml"}

// isSignedArtifact 判断文件是否只能在签名之后存在。交接候选一律排除这类文件，
// 否则宽泛的匹配模式（如 *.exe*）会把 .exe.sig 一并带入，服务端会整体拒绝。
func isSignedArtifact(platform, path string) bool {
	return strings.HasSuffix(path, ".sig") || path == entryFiles[platform]
}

func matchesAny(path string, patterns []string) bool {
	for _, p := range patterns {
		if ok, _ := filepath.Match(p, path); ok {
			return true
		}
	}
	return false
}

func signManifest(key ed25519.PrivateKey, m manifest) (signed, error) {
	if len(key) != ed25519.PrivateKeySize {
		return signed{}, errors.New("release signing key is required; pass -release-key")
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return signed{}, err
	}
	return signed{Raw: raw, Sig: ed25519.Sign(key, raw)}, nil
}

func (c *config) stage(args []string) error {
	f := flag.NewFlagSet("stage", flag.ContinueOnError)
	handoff := f.Bool("handoff", false, "创建待签交接候选")
	channel := f.String("channel", "stable", "发布通道：stable（默认，落 current/）或 preview（落 current-preview/，验证版）")
	var includes includesFlag
	f.Var(&includes, "include", "交接候选只收录匹配该模式的文件，可重复")
	if err := f.Parse(args); err != nil {
		return err
	}
	if *channel != "stable" && *channel != "preview" {
		return errors.New("invalid channel: use stable or preview")
	}
	if f.NArg() != 3 {
		return errors.New("usage: stage [-channel stable|preview] [-handoff -include PATTERN...] <platform> <version> <dir>")
	}
	if *handoff && len(includes) == 0 {
		return errors.New("handoff candidates require -include patterns")
	}
	platform, version, dir := f.Arg(0), f.Arg(1), f.Arg(2)
	if _, err := os.Stat(dir); err != nil {
		return err
	}
	m, err := buildManifest(platform, version, dir, *channel, *handoff, includes, c.product)
	if err != nil {
		return err
	}
	s, err := signManifest(c.releaseKey, m)
	if err != nil {
		return err
	}
	if err = c.save(platform, version, *handoff, s); err != nil {
		return err
	}
	body, err := c.do("POST", "/stage", nil, s)
	if err != nil {
		return err
	}
	var reply struct{ ID string }
	if err = json.Unmarshal([]byte(body), &reply); err != nil || reply.ID != hashOf(s.Raw) {
		return fmt.Errorf("unexpected stage reply %q", body)
	}
	fmt.Fprintln(c.out, reply.ID)
	return nil
}

type includesFlag []string

func (i *includesFlag) String() string { return strings.Join(*i, ",") }
func (i *includesFlag) Set(v string) error {
	*i = append(*i, v)
	return nil
}

func (c *config) name(platform, version string, handoff bool) string {
	suffix := ""
	if handoff {
		suffix = ".handoff"
	}
	// 焚诀保持原文件名不变；其他产品加前缀，避免同一 state 目录里互相覆盖。
	prefix := ""
	if c.product != "" && c.product != "fenjue" {
		prefix = c.product + "-"
	}
	return filepath.Join(c.state, prefix+platform+"-"+version+suffix)
}

func (c *config) save(platform, version string, handoff bool, s signed) error {
	if err := os.MkdirAll(c.state, 0700); err != nil {
		return err
	}
	for suffix, data := range map[string][]byte{".json": s.Raw, ".sig": s.Sig} {
		if err := os.WriteFile(c.name(platform, version, handoff)+suffix, data, 0600); err != nil {
			return err
		}
	}
	return nil
}

func (c *config) load(args []string, handoff bool) (signed, error) {
	var s signed
	if len(args) < 2 {
		return s, errors.New("platform and version are required")
	}
	base := c.name(args[0], args[1], handoff)
	var err error
	if s.Raw, err = os.ReadFile(base + ".json"); err != nil {
		return s, err
	}
	s.Sig, err = os.ReadFile(base + ".sig")
	return s, err
}

// upload 逐文件从服务端已持久化的偏移续传；进度只在分片落盘后才向前推进。
func (c *config) upload(s signed, dir string) error {
	return c.uploadFiles(s, dir, nil)
}

func (c *config) uploadFiles(s signed, dir string, lease *uploadLease) error {
	if c.requireP2P && lease == nil {
		// 严格模式禁止绕过 descriptor 直连上传。
		return errors.New("P2P strict mode forbids direct upload")
	}
	var m manifest
	if err := json.Unmarshal(s.Raw, &m); err != nil {
		return err
	}
	for i, a := range m.Files {
		if err := c.uploadFile(s, dir, i, a, lease); err != nil {
			return err
		}
	}
	return nil
}

func (c *config) uploadFile(s signed, dir string, index int, a artifact, lease *uploadLease) error {
	if lease != nil {
		if _, err := lease.refresh(); err != nil {
			return err
		}
	}
	offset, err := c.uploadOffset(s, index, a)
	if err != nil {
		return err
	}
	// 服务端已持有完整文件（复用冻结待签件或此前上传），本地无需再读。
	if offset == a.Size {
		fmt.Fprintf(c.out, "%s already complete (%d bytes)\n", a.Path, a.Size)
		return nil
	}
	f, err := os.Open(filepath.Join(dir, filepath.FromSlash(a.Path)))
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return err
	}
	for offset < a.Size {
		if err := c.requestContext().Err(); err != nil {
			return err
		}
		part := make([]byte, min(partSize, a.Size-offset))
		if _, err := io.ReadFull(f, part); err != nil {
			return err
		}
		path := fmt.Sprintf("/upload?file=%d&offset=%d", index, offset)
		fallback, err := c.uploadPart(path, part, s, lease)
		if err != nil {
			return err
		}
		if fallback {
			// PUT 的响应丢失时，只有服务端持久 offset 能确认写入进度。
			resumeOffset, err := c.uploadOffset(s, index, a)
			if err != nil {
				return err
			}
			if resumeOffset < offset {
				return fmt.Errorf("%s: persisted upload offset moved backwards", a.Path)
			}
			offset = resumeOffset
			if _, err := f.Seek(offset, io.SeekStart); err != nil {
				return err
			}
			continue
		}
		offset += int64(len(part))
	}
	fmt.Fprintf(c.out, "%s %d\n", a.Path, offset)
	return nil
}

func (c *config) uploadOffset(s signed, index int, a artifact) (int64, error) {
	body, err := c.do(http.MethodGet, fmt.Sprintf("/status?file=%d", index), nil, s)
	if err != nil {
		return 0, err
	}
	var status struct{ Offset *int64 }
	if err := json.Unmarshal([]byte(body), &status); err != nil {
		return 0, err
	}
	if status.Offset == nil || *status.Offset < 0 || *status.Offset > a.Size {
		return 0, fmt.Errorf("%s: invalid persisted upload offset", a.Path)
	}
	return *status.Offset, nil
}

// hashOf 与服务端的候选编号一致：已签清单原始字节的 SHA256。
func hashOf(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// progress 只读取服务端已落盘 offset，不改动候选或上传状态。
func (c *config) progress(s signed) error {
	var m manifest
	if err := json.Unmarshal(s.Raw, &m); err != nil {
		return err
	}
	p := progressSnapshot{
		Platform:   m.Platform,
		Version:    m.Version,
		Phase:      "staging",
		FilesTotal: len(m.Files),
		Files:      make([]progressFile, 0, len(m.Files)),
	}
	for i, file := range m.Files {
		if file.Size < 0 || p.BytesTotal > int64(^uint64(0)>>1)-file.Size {
			return errors.New("manifest file size is invalid")
		}
		p.BytesTotal += file.Size
		p.Files = append(p.Files, progressFile{Index: i, Path: file.Path, Size: file.Size})
	}
	for i, file := range m.Files {
		body, err := c.do("GET", fmt.Sprintf("/status?file=%d", i), nil, s)
		if err != nil {
			// stage 已在本机留档、服务端尚未建好候选时，返回可轮询状态，不视为上传错误。
			if strings.Contains(err.Error(), "409 inactive candidate") {
				p.Ready = false
				p.Phase = "staging"
				return json.NewEncoder(c.out).Encode(p)
			}
			return err
		}
		var status struct {
			Offset *int64 `json:"offset"`
		}
		if err := json.Unmarshal([]byte(body), &status); err != nil {
			return err
		}
		if status.Offset == nil {
			return errors.New("server status response is missing offset")
		}
		if *status.Offset < 0 || *status.Offset > file.Size {
			return fmt.Errorf("%s: server offset is outside manifest size", file.Path)
		}
		p.Files[i].Offset = *status.Offset
		p.BytesDone += *status.Offset
		if *status.Offset == file.Size {
			p.FilesDone++
		}
	}
	p.Ready = true
	p.Phase = "uploading"
	if p.BytesDone == p.BytesTotal {
		p.Phase = "complete"
	}
	return json.NewEncoder(c.out).Encode(p)
}

func (c *config) pending() error {
	body, err := c.do("GET", "/pending", nil, c.bearer())
	if err != nil {
		return err
	}
	var list struct {
		Tasks []struct {
			Manifest  string `json:"manifest"`
			Signature string `json:"signature"`
		} `json:"tasks"`
		IDs []string `json:"ids"`
	}
	if err = json.Unmarshal([]byte(body), &list); err != nil {
		return err
	}
	for i, task := range list.Tasks {
		raw, _ := base64.StdEncoding.DecodeString(task.Manifest)
		var m manifest
		if err = json.Unmarshal(raw, &m); err != nil {
			return err
		}
		fmt.Fprintf(c.out, "%s %s %s\n", list.IDs[i], m.Platform, m.Version)
		for j, a := range m.Files {
			fmt.Fprintf(c.out, "  %d %s %d %s\n", j, a.Path, a.Size, a.SHA256)
		}
	}
	return nil
}

// bearer 为待签任务查询提供已签的产品标识。服务端再按签名身份筛选可签平台。
func (c *config) bearer() signed {
	sum := sha256.Sum256(nil)
	raw, _ := json.Marshal(manifest{
		Product: c.product, Platform: "pending", Version: "0",
		Files: []artifact{{Path: "pending", SHA256: hex.EncodeToString(sum[:])}},
	})
	return signed{Raw: raw, Sig: ed25519.Sign(c.releaseKey, raw)}
}

// task 返回编号对应的清单与签名，后续交接请求都以它作为请求头。
// 上传身份是任务的创建者，本地状态目录里就有交接候选清单；签名身份则通过 pending 取得。
func (c *config) task(id string) (signed, error) {
	if s, err := c.localTask(id); err == nil {
		return s, nil
	} else if !os.IsNotExist(err) {
		return s, err
	}
	var s signed
	body, err := c.do("GET", "/pending", nil, c.bearer())
	if err != nil {
		return s, err
	}
	var list struct {
		Tasks []struct{ Manifest, Signature string } `json:"tasks"`
		IDs   []string                               `json:"ids"`
	}
	if err = json.Unmarshal([]byte(body), &list); err != nil {
		return s, err
	}
	for i, task := range list.Tasks {
		if list.IDs[i] != id {
			continue
		}
		if s.Raw, err = base64.StdEncoding.DecodeString(task.Manifest); err != nil {
			return s, err
		}
		s.Sig, err = base64.StdEncoding.DecodeString(task.Signature)
		return s, err
	}
	return s, errors.New("pending task not found: " + id)
}

func (c *config) localTask(id string) (signed, error) {
	var s signed
	paths, err := filepath.Glob(filepath.Join(c.state, "*.handoff.json"))
	if err != nil {
		return s, err
	}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			return s, err
		}
		if hashOf(raw) != id {
			continue
		}
		s.Raw = raw
		s.Sig, err = os.ReadFile(strings.TrimSuffix(path, ".json") + ".sig")
		return s, err
	}
	return s, fs.ErrNotExist
}

func (c *config) artifact(args []string) error {
	f := flag.NewFlagSet("artifact", flag.ContinueOnError)
	out := f.String("out", "", "保存下载内容的文件路径")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 2 || *out == "" {
		return errors.New("usage: artifact -out FILE <task-id> <file-index>")
	}
	s, err := c.task(f.Arg(0))
	if err != nil {
		return err
	}
	return c.receive("GET", "/artifact?file="+f.Arg(1), s, *out)
}

func (c *config) sidecar(args []string) error {
	if len(args) < 3 {
		return errors.New("usage: sidecar put|get <task-id> <name> <file>")
	}
	s, err := c.task(args[1])
	if err != nil {
		return err
	}
	switch args[0] {
	case "put":
		data, err := os.ReadFile(args[3])
		if err != nil {
			return err
		}
		_, err = c.do("PUT", "/sidecar?name="+url.QueryEscape(args[2]), data, s)
		return err
	case "get":
		return c.receive("GET", "/sidecar?name="+url.QueryEscape(args[2]), s, args[3])
	}
	return errors.New("sidecar requires put or get")
}

func (c *config) switchEntry(command string, args []string) error {
	f := flag.NewFlagSet(command, flag.ContinueOnError)
	expected := f.String("expected", "", "预期旧入口摘要，首次上线填 none")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 2 || *expected == "" {
		return errors.New("usage: " + command + " -expected DIGEST|none <platform> <version>")
	}
	s, err := c.load(f.Args(), false)
	if err != nil {
		return err
	}
	if _, err = c.do("POST", "/"+command+"?expected="+url.QueryEscape(*expected), nil, s); err != nil {
		return err
	}
	var m manifest
	if err = json.Unmarshal(s.Raw, &m); err != nil {
		return err
	}
	entry := entryFiles[m.Platform]
	for _, a := range m.Files {
		if a.Path == entry {
			fmt.Fprintln(c.out, a.SHA256)
			return nil
		}
	}
	return errors.New("manifest has no entry file")
}

func (c *config) requestContext() context.Context {
	if c.ctx != nil {
		return c.ctx
	}
	return context.Background()
}

// clientFor 只有 /upload PUT 走 uploadClient；控制面与 /status 等查询始终走直连 control client。
// uploadClient 为空时回退到 control client，保持现有无 descriptor 调用和手工构造配置的行为。
func (c *config) clientFor(method, path string) *http.Client {
	if method == http.MethodPut && (path == "/upload" || strings.HasPrefix(path, "/upload?")) && c.uploadClient != nil {
		return c.uploadClient
	}
	return c.client
}

// do 发送带已签清单的请求并返回响应正文；非 200 一律报错并带上服务端的原因。
func (c *config) do(method, path string, data []byte, s signed) (string, error) {
	return c.doContext(c.requestContext(), method, path, data, s)
}

func (c *config) doContext(ctx context.Context, method, path string, data []byte, s signed) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	var body io.Reader
	if data != nil {
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.endpoint.String()+path, body)
	if err != nil {
		return "", err
	}
	if s.Raw != nil {
		req.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(s.Raw))
		req.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(s.Sig))
	}
	if data != nil {
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	client := c.clientFor(method, path)
	if client == nil {
		return "", errors.New("http client is not configured")
	}
	if c.requireP2P && method == http.MethodPut && (path == "/upload" || strings.HasPrefix(path, "/upload?")) && client == c.client {
		// 严格模式的上传 PUT 只能经 descriptor 建立的 P2P 代理。
		return "", errors.New("P2P strict mode forbids direct upload")
	}
	if c.proxyDescriptor != "" && client != c.client {
		// 代理只接受一次 CONNECT。断流后先由 Host 确认，再用持久 offset 续传。
		req.GetBody = nil
	}
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	out, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != http.StatusOK {
		// 已收到的拒绝状态优先于读取错误正文时发生的断流。
		return "", &uploadHTTPError{status: res.StatusCode,
			message: fmt.Sprintf("%s %s: %d %s", method, path, res.StatusCode, strings.TrimSpace(string(out)))}
	}
	return string(out), err
}

func (c *config) receive(method, path string, s signed, out string) error {
	req, err := http.NewRequestWithContext(c.requestContext(), method, c.endpoint.String()+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(s.Raw))
	req.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(s.Sig))
	if c.client == nil {
		return errors.New("control http client is not configured")
	}
	res, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 4<<10))
		return fmt.Errorf("%s %s: %d %s", method, path, res.StatusCode, strings.TrimSpace(string(msg)))
	}
	f, err := os.CreateTemp(filepath.Dir(out), ".fenjue-release-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = io.Copy(f, res.Body); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Chmod(f.Name(), 0644); err != nil {
		return err
	}
	return os.Rename(f.Name(), out)
}
