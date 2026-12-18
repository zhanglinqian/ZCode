import { describe, expect, it, vi } from "vitest";
import {
  compareCompatibilityVersions,
  compatibilityManifestSchema,
  createCompatibilityManifest,
  evaluateSourceServerCompatibility,
  isServerProductAccepted,
  isSourceServerProductId,
  productIdOf,
  resolveDefaultRemoteServerLayout,
  resolveRemoteServerLayout,
  serverInstallOwnershipProduct,
  serverServiceUnitPrefix,
  SOURCE_SERVER_PRODUCT_MISMATCH_ERROR_CODE,
  type CompatibilityManifest,
} from "@zcode/shared";

/**
 * 产品门禁与远端布局契约（焚诀独立并存方案 §4.1 / §4.4）。
 *
 * 版本门禁解决「代际」，产品门禁解决「归属」。焚诀合入官方 4.2.0 源码后版本号与官方同代，
 * 只比版本会把官方远端判为兼容，两套桌面端因此共用同一个 `~/.zcode/server`。
 */
function manifest(
  productVersion: string,
  minCompatibleVersion: string,
  productId?: "zcode" | "fenjue",
): CompatibilityManifest {
  return compatibilityManifestSchema.parse({
    schemaVersion: 1,
    productVersion,
    minCompatibleVersion,
    ...(productId ? { productId } : {}),
  });
}

describe("productId 派生", () => {
  it("production / preview 归 zcode，fenjue 归 fenjue", () => {
    expect(productIdOf("production")).toBe("zcode");
    expect(productIdOf("preview")).toBe("zcode");
    expect(productIdOf("fenjue")).toBe("fenjue");
  });

  it("isSourceServerProductId 只认已知值", () => {
    expect(isSourceServerProductId("zcode")).toBe(true);
    expect(isSourceServerProductId("fenjue")).toBe(true);
    expect(isSourceServerProductId("ZCode")).toBe(false);
    expect(isSourceServerProductId(undefined)).toBe(false);
  });
});

describe("兼容清单 schema", () => {
  it("新端清单带 productId", () => {
    const m = createCompatibilityManifest("4.2.1", "4.2.0", "fenjue");
    expect(m.productId).toBe("fenjue");
    expect(compatibilityManifestSchema.parse(m)).toEqual(m);
  });

  it("旧端清单缺 productId 仍可解析（按官方处理）", () => {
    const m = compatibilityManifestSchema.parse({
      schemaVersion: 1,
      productVersion: "4.2.0",
      minCompatibleVersion: "4.2.0",
    });
    expect(m.productId).toBeUndefined();
  });

  it("未知 productId 被拒绝", () => {
    expect(() =>
      compatibilityManifestSchema.parse({
        schemaVersion: 1,
        productVersion: "4.2.0",
        minCompatibleVersion: "4.2.0",
        productId: "codex",
      }),
    ).toThrow();
  });
});

describe("isServerProductAccepted（对端缺 productId 的规则）", () => {
  it("官方端接受缺字段的旧端", () => {
    expect(isServerProductAccepted("zcode", undefined)).toBe(true);
  });

  it("焚诀端对缺字段 fail-closed", () => {
    expect(isServerProductAccepted("fenjue", undefined)).toBe(false);
  });

  it("同产品接受，异产品拒绝", () => {
    expect(isServerProductAccepted("fenjue", "fenjue")).toBe(true);
    expect(isServerProductAccepted("zcode", "zcode")).toBe(true);
    expect(isServerProductAccepted("fenjue", "zcode")).toBe(false);
    expect(isServerProductAccepted("zcode", "fenjue")).toBe(false);
  });
});

describe("evaluateSourceServerCompatibility 的产品门禁", () => {
  it("版本兼容但产品不同 → 不兼容、不进升级引导、带 productMismatch", () => {
    const result = evaluateSourceServerCompatibility(
      manifest("4.2.1", "4.2.0", "fenjue"),
      manifest("4.2.0", "4.2.0", "zcode"),
    );
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBeUndefined();
    expect(result.productMismatch).toEqual({
      controller: "fenjue",
      server: "zcode",
      serverProductMissing: false,
    });
  });

  it("焚诀端遇到缺 productId 的旧端（已发布官方 4.2.0）→ fail-closed 且标记 serverProductMissing", () => {
    const result = evaluateSourceServerCompatibility(
      manifest("4.2.1", "4.2.0", "fenjue"),
      manifest("4.2.0", "4.2.0"),
    );
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBeUndefined();
    expect(result.productMismatch?.serverProductMissing).toBe(true);
  });

  it("官方端遇到缺 productId 的旧端 → 按同产品走版本判定", () => {
    const result = evaluateSourceServerCompatibility(
      manifest("4.2.1", "4.2.0", "zcode"),
      manifest("4.2.0", "4.2.0"),
    );
    expect(result.compatible).toBe(true);
    expect(result.productMismatch).toBeUndefined();
  });

  it("同产品时版本判定不受影响（旧于 min → 需升级 server）", () => {
    const result = evaluateSourceServerCompatibility(
      manifest("4.2.1", "4.2.0", "fenjue"),
      manifest("4.1.2", "4.1.2", "fenjue"),
    );
    expect(result.compatible).toBe(false);
    expect(result.upgradeTarget).toBe("server");
    expect(result.productMismatch).toBeUndefined();
  });

  it("同产品且版本兼容 → 兼容", () => {
    const result = evaluateSourceServerCompatibility(
      manifest("4.2.1", "4.2.0", "fenjue"),
      manifest("4.2.0", "4.2.0", "fenjue"),
    );
    expect(result.compatible).toBe(true);
    expect(result.updateAvailable).toBe(true);
  });

  it("版本比较本身保持 semver 语义（回归保护）", () => {
    expect(compareCompatibilityVersions("4.0.42-a.8", "4.0.42")).toBeLessThan(0);
    expect(compareCompatibilityVersions("4.2.1", "4.2.0")).toBeGreaterThan(0);
  });

  it("产品不匹配使用独立错误码，不复用升级引导", () => {
    expect(SOURCE_SERVER_PRODUCT_MISMATCH_ERROR_CODE).toBe("source-server-product-mismatch");
  });
});

describe("远端布局解析器", () => {
  it("官方布局保持 $HOME/.zcode/server 与 bin/zcode", () => {
    const layout = resolveRemoteServerLayout("zcode");
    expect(layout.dataBaseDir).toBe('"$HOME"');
    expect(layout.serverRoot).toBe('"$HOME"/.zcode/server');
    expect(layout.bin).toBe('"$HOME"/.zcode/server/bin/zcode');
  });

  it("焚诀布局落在 $HOME/.fen-jue-home/.zcode/server，启动器为 bin/fenjue", () => {
    const layout = resolveRemoteServerLayout("fenjue");
    expect(layout.dataBaseDir).toBe('"$HOME/.fen-jue-home"');
    expect(layout.serverRoot).toBe('"$HOME/.fen-jue-home"/.zcode/server');
    expect(layout.bin).toBe('"$HOME/.fen-jue-home"/.zcode/server/bin/fenjue');
  });

  it("目录结构保持 <base>/.zcode/server，保证 Server CLI 的 inferDataBaseDir 能回推数据根", () => {
    for (const id of ["zcode", "fenjue"] as const) {
      const layout = resolveRemoteServerLayout(id);
      expect(layout.serverRoot.startsWith(layout.dataBaseDir)).toBe(true);
      expect(layout.serverRoot.endsWith("/.zcode/server")).toBe(true);
    }
  });

  it("install.json.product 与服务单元前缀按产品区分", () => {
    expect(serverInstallOwnershipProduct("zcode")).toBe("zcode-server");
    expect(serverInstallOwnershipProduct("fenjue")).toBe("fenjue-server");
    expect(serverServiceUnitPrefix("zcode")).toBe("com.zhipu.zcode.server");
    expect(serverServiceUnitPrefix("fenjue")).toBe("dev.fenjue.server");
  });

  it("默认布局按编译期身份解析，与显式传入一致", () => {
    const expected = resolveRemoteServerLayout(
      // 测试进程未注入 __ZCODE_PRODUCT_FLAVOR__，回落为 preview → zcode。
      "zcode",
    );
    expect(resolveDefaultRemoteServerLayout()).toEqual(expected);
    expect(resolveDefaultRemoteServerLayout("fenjue").productId).toBe("fenjue");
  });
  it("非打包执行（无 __ZCODE_PRODUCT_FLAVOR__ define）按 ZCODE_FENJUE_IDENTITY 回落为 fenjue", async () => {
    // Bug 原因：pnpm prepare:remote-assets 用 tsx 跑 stageCli，define 缺失；不回落到构建开关时
    // 焚诀归档会打出 bin/zcode 与 productId zcode，桌面按 fenjue 布局执行 bin/fenjue 失败。
    const previous = process.env.ZCODE_FENJUE_IDENTITY;
    process.env.ZCODE_FENJUE_IDENTITY = "1";
    try {
      vi.resetModules();
      const fresh = await import("@zcode/shared");
      const layout = fresh.resolveDefaultRemoteServerLayout();
      expect(layout.productId).toBe("fenjue");
      expect(layout.bin.endsWith("/bin/fenjue")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.ZCODE_FENJUE_IDENTITY;
      else process.env.ZCODE_FENJUE_IDENTITY = previous;
      vi.resetModules();
    }
  });
});