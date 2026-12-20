package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// 跨语言黄金样例的 Go 侧合同测试（焚诀四端互联架构重构方案 §8.3 第 1 步）。
//
// 样例与 TypeScript 合同测试共用：packages/shared/test/fixtures/paired-devices-contract-vectors.json。
// 这里断言中继的现行行为：配对申请的签名载荷拼法、验签结果、对手机申请的角色门禁。
// 样例的 checks 段记录现行行为；断言失败说明行为变了，需确认是有意的再改样例。
const contractVectorsPath = "../../packages/shared/test/fixtures/paired-devices-contract-vectors.json"

type contractVectorRequest struct {
	PairRequestID string          `json:"pairRequestId"`
	Requester     json.RawMessage `json:"requester"`
	Signature     string          `json:"signature"`
}

type contractVectors struct {
	Requests map[string]contractVectorRequest `json:"requests"`
	Checks   struct {
		SignatureValid map[string]struct {
			TypeScript bool `json:"typeScript"`
			GoRelay    bool `json:"goRelay"`
		} `json:"signatureValid"`
		SigningVersion                 map[string]string `json:"signingVersion"`
		Payload                        map[string]string `json:"payload"`
		RelayAcceptsAndroidWithoutRole bool              `json:"relayAcceptsAndroidWithoutRole"`
		ProductIDIsUnsigned            bool              `json:"productIdIsUnsigned"`
	} `json:"checks"`
}

func loadContractVectors(t *testing.T) contractVectors {
	t.Helper()
	raw, err := os.ReadFile(contractVectorsPath)
	if err != nil {
		t.Fatalf("read contract vectors: %v", err)
	}
	var v contractVectors
	// 中继只读它用得到的字段；样例里的说明性字段被忽略，不能让解析失败。
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse contract vectors: %v", err)
	}
	if len(v.Requests) != 4 {
		t.Fatalf("expected 4 requests in vectors, got %d", len(v.Requests))
	}
	return v
}

// 按中继 handlePairRequest 的方式解出 requester，保证测的是真实的解析路径。
func decodeSampleRequester(t *testing.T, raw json.RawMessage) requester {
	t.Helper()
	var req requester
	if err := json.Unmarshal(raw, &req); err != nil {
		t.Fatalf("decode requester: %v", err)
	}
	return req
}

func verifySample(req requester, signature string) (bool, bool) {
	payload, ok := pairingSigningPayload(req)
	if !ok {
		return false, false
	}
	pub, ok := parseEd25519(req.PublicKey)
	if !ok {
		return false, false
	}
	return verify(pub, payload, signature), true
}

func TestContractVectorsSigningPayloadMatchesTypeScript(t *testing.T) {
	vectors := loadContractVectors(t)
	for name, request := range vectors.Requests {
		t.Run(name, func(t *testing.T) {
			req := decodeSampleRequester(t, request.Requester)
			payload, ok := pairingSigningPayload(req)
			// Go 对「android 且无 clientRole」直接拒绝（ok=false），TypeScript 则返回 v1 载荷。
			// 样例按语言记录了这一点；这里断言的是 Go 自己的现行行为。
			if ok != vectors.Checks.SignatureValid[name].GoRelay {
				t.Fatalf("pairingSigningPayload ok = %v, want %v", ok, vectors.Checks.SignatureValid[name].GoRelay)
			}
			if !ok {
				return
			}
			if payload != vectors.Checks.Payload[name] {
				t.Errorf("signing payload differs from the shared vectors\n got: %q\nwant: %q", payload, vectors.Checks.Payload[name])
			}
			if !strings.HasPrefix(payload, vectors.Checks.SigningVersion[name]+"\n") {
				t.Errorf("signing version differs: want prefix %q", vectors.Checks.SigningVersion[name])
			}
			valid, parsed := verifySample(req, request.Signature)
			if !parsed {
				t.Fatal("sample public key is not a valid Ed25519 SPKI")
			}
			if !valid {
				t.Errorf("sample signature must verify on the relay side")
			}
		})
	}
}

func TestContractVectorsProductIdIsNotSigned(t *testing.T) {
	vectors := loadContractVectors(t)
	if !vectors.Checks.ProductIDIsUnsigned {
		t.Fatal("vectors say productId is signed; the relay has no field for it")
	}
	for name, request := range vectors.Requests {
		t.Run(name, func(t *testing.T) {
			before := decodeSampleRequester(t, request.Requester)
			validBefore, parsed := verifySample(before, request.Signature)
			if parsed != vectors.Checks.SignatureValid[name].GoRelay {
				t.Fatalf("relay acceptance = %v, want %v", parsed, vectors.Checks.SignatureValid[name].GoRelay)
			}
			if !parsed {
				// Go 在构造载荷之前就拒绝（android 无角色），productId 无从影响验签。
				return
			}
			if !validBefore {
				t.Fatal("sample signature must verify on the relay side")
			}
			// 把 requester JSON 里的 productId 改成另一个合法值再解码验签：中继的 requester
			// 结构体没有 productId 字段，签名载荷也不含它，结果必须完全不变。
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(request.Requester, &fields); err != nil {
				t.Fatalf("decode requester fields: %v", err)
			}
			fields["productId"] = json.RawMessage(`"fenjue"`)
			tampered, err := json.Marshal(fields)
			if err != nil {
				t.Fatalf("re-encode requester: %v", err)
			}
			after := decodeSampleRequester(t, tampered)
			validAfter, _ := verifySample(after, request.Signature)
			if !validAfter {
				t.Error("productId must not affect signature verification on the relay")
			}
			if after != before {
				t.Error("relay's decoded requester must not carry productId")
			}
		})
	}
}

func TestContractVectorsRelayRejectsAndroidWithoutSignedRole(t *testing.T) {
	vectors := loadContractVectors(t)
	if vectors.Checks.RelayAcceptsAndroidWithoutRole {
		t.Fatal("vectors say the relay accepts Android without a role; the relay must reject")
	}
	request, ok := vectors.Requests["androidV2NoRole"]
	if !ok {
		t.Fatal("androidV2NoRole sample missing")
	}
	req := decodeSampleRequester(t, request.Requester)
	if req.Platform != "android" || req.ClientRole != "" {
		t.Fatalf("sample is not an Android requester without a role: platform=%q role=%q", req.Platform, req.ClientRole)
	}
	if _, roleValid := pairingSigningPayload(req); roleValid {
		t.Error("relay must reject an Android requester without a signed controller role")
	}
	if vectors.Checks.SignatureValid["androidV2NoRole"].GoRelay {
		t.Error("vectors must record that the relay rejects this sample")
	}
	if !vectors.Checks.SignatureValid["androidV2NoRole"].TypeScript {
		t.Error("vectors must record that TypeScript still returns a payload for this sample")
	}
}
