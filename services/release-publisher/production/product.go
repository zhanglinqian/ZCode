package publisher

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
)

// 产品维度：发布服务原本只认焚诀一个产品，命名空间是 `<version>/<platform>/` 两级。
// 多产品后其他产品在键最前面加一段产品名，焚诀保持无前缀——已装的焚诀客户端读的路径一个字不能变。
//
// 兼容策略：现网 config.json 不改也能启动。焚诀继续用 Service 上的旧字段（Key / Identities /
// Signers / Operators），新产品走 Service.Products。旧的纯平台数组授权等价于「只授权焚诀」。

// defaultProduct 是清单里不带 product 字段时的产品，也是唯一没有键前缀的产品。
const defaultProduct = "fenjue"

var productName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// ProductConfig 是一个产品的发布配置。
type ProductConfig struct {
	// Key 是该产品必填的清单验签公钥（base64）。
	Key string `json:"Key"`
	// Identities / Signers / Operators 与 Service 上的同名表同义，但只对这个产品生效。
	Identities map[string][]string            `json:"Identities,omitempty"`
	Signers    map[string][]string            `json:"Signers,omitempty"`
	Operators  map[string]map[string][]string `json:"Operators,omitempty"`
}

// productOf 把清单里的产品名归一：空值兼容旧清单视为焚诀，未知值报错。
func productOf(name string) (string, error) {
	switch name {
	case "":
		return defaultProduct, nil
	case defaultProduct:
		return name, nil
	}
	if !productName.MatchString(name) {
		return "", errors.New("invalid product")
	}
	return name, nil
}

// productPrefix 返回产品在存储键里的第一段；焚诀为空串，joinStoreKey 会自动跳过。
// 必须先经 productOf 归一，这里不再校验。
func productPrefix(product string) string {
	if product == "" || product == defaultProduct {
		return ""
	}
	return product
}

// sidecarSignedPlatforms 列出 promote 时必须把 signatures/<清单摘要>.sig 一并复制到入口目录的平台。
// Android 客户端按清单内容的摘要寻址取签名（signatures/<sha256>.sig），签名不在就不能验签。
// 这原本是 switch.go 里 `platform == "android-arm64"` 的硬编码分支；多产品后同平台的规则对所有产品一致。
var sidecarSignedPlatforms = map[string]bool{"android-arm64": true}

func needsSidecarSignature(platform string) bool { return sidecarSignedPlatforms[platform] }

// keyResolver 按产品名取清单验签公钥。Service.keyFor 满足它；
// 封存与交接的函数只依赖这个能力，不依赖 Service 本身。
type keyResolver func(product string) (ed25519.PublicKey, error)

// ---- 授权范围 ----

// grant 是一个「产品 × 平台」的授权范围。
type grant struct{ Product, Platform string }

// grants 是一组授权范围。
type grants []grant

// allows 报告该范围是否包含指定的产品与平台。
func (g grants) allows(product, platform string) bool {
	for _, x := range g {
		if x.Product == product && x.Platform == platform {
			return true
		}
	}
	return false
}

// platformsOf 列出该范围内指定产品的平台。
func (g grants) platformsOf(product string) []string {
	out := []string{}
	for _, x := range g {
		if x.Product == product {
			out = append(out, x.Platform)
		}
	}
	return out
}

// legacyGrants 把旧的纯平台数组授权转成范围：每个平台只授权焚诀。
func legacyGrants(platforms []string) grants {
	out := make(grants, 0, len(platforms))
	for _, p := range platforms {
		out = append(out, grant{defaultProduct, p})
	}
	return out
}

// scopeFor 取某个身份在某张表里的授权范围：旧表只授权焚诀，Products 表里的产品各自授权。
// table 取 "identities" / "signers" / "promote" / "rollback"。
func (s *Service) scopeFor(table, actor string) grants {
	out := grants{}
	var legacy []string
	switch table {
	case "promote", "rollback":
		legacy = s.Operators[actor][table]
		for product, cfg := range s.Products {
			if cfg == nil {
				continue
			}
			for _, p := range cfg.Operators[actor][table] {
				out = append(out, grant{product, p})
			}
		}
	case "signers":
		legacy = s.Signers[actor]
		for product, cfg := range s.Products {
			if cfg == nil {
				continue
			}
			for _, p := range cfg.Signers[actor] {
				out = append(out, grant{product, p})
			}
		}
	default:
		legacy = s.Identities[actor]
		for product, cfg := range s.Products {
			if cfg == nil {
				continue
			}
			for _, p := range cfg.Identities[actor] {
				out = append(out, grant{product, p})
			}
		}
	}
	return append(out, legacyGrants(legacy)...)
}

// keyFor 取该产品的清单验签公钥。焚诀使用顶层 Key，其他产品各自配置。
func (s *Service) keyFor(product string) (ed25519.PublicKey, error) {
	if product == defaultProduct {
		if len(s.Key) == ed25519.PublicKeySize {
			return s.Key, nil
		}
	} else if cfg := s.Products[product]; cfg != nil && cfg.Key != "" {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(cfg.Key))
		if err != nil || len(raw) != ed25519.PublicKeySize {
			return nil, errors.New("invalid release manifest public key for product " + product)
		}
		return ed25519.PublicKey(raw), nil
	}
	return nil, errors.New("no release manifest public key for product " + product)
}

// productSignable 报告指定产品和平台是否分配了签名身份。
func (s *Service) productSignable(product, platform string) bool {
	if product == defaultProduct {
		return signable(s.Signers, platform)
	}
	cfg := s.Products[product]
	return cfg != nil && signable(cfg.Signers, platform)
}

// scopeTable 把请求映射到授权表。/sidecar 的 PUT 属签名身份，GET 属上传身份——
// 这条区分是原有行为，不能按路径一刀切。
func scopeTable(path, method string) string {
	switch path {
	case "/promote", "/rollback":
		return path[1:]
	case "/pending", "/artifact":
		return "signers"
	case "/sidecar":
		if method == "PUT" {
			return "signers"
		}
	}
	return "identities"
}

// normalizeProducts 校验 Products 段里的产品名与公钥，配置载入后调用一次。
func (s *Service) normalizeProducts() error {
	for name := range s.Products {
		normalized, err := productOf(name)
		if err != nil || normalized != name || name == defaultProduct || name == "current" || name == "current-preview" {
			return errors.New("invalid product name: " + name)
		}
		if _, err := s.keyFor(name); err != nil {
			return err
		}
	}
	return nil
}
