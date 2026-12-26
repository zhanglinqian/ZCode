import { describe, expect, it, vi } from "vitest";

// 模拟未配置内网依赖源的构建环境（例如开源构建）：内网地址解析抛错。
vi.mock("../../../scripts/intranetDefaults.mjs", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveIntranetDepsBaseUrl: () => {
    throw new Error("Configure ZCODE_DEPS_BASE_URL or INTRANET_MACHINE_HOST");
  },
}));

const {
  assertFenJueLinuxRoot,
  resolveLinuxTarget,
  OFFICIAL_ELECTRON_BUILDER_BINARIES_MIRROR,
  resolveElectronBuilderBinariesMirror,
} = await import("../scripts/bundle.mjs");

describe("未配置内网依赖源时的 electron-builder binaries 镜像", () => {
  it("回退到官方 release 下载地址，打包不因内网地址缺失而失败", () => {
    expect(resolveElectronBuilderBinariesMirror({})).toBe(
      OFFICIAL_ELECTRON_BUILDER_BINARIES_MIRROR,
    );
  });

  it("显式配置的镜像仍然优先", () => {
    expect(
      resolveElectronBuilderBinariesMirror({
        ELECTRON_BUILDER_BINARIES_MIRROR: "https://example.test/electron-builder-binaries/",
      }),
    ).toBe("https://example.test/electron-builder-binaries/");
  });
});

describe("Linux 单目标打包", () => {
  it("规范化受支持的 electron-builder target", () => {
    expect(resolveLinuxTarget("appimage", "linux")).toBe("AppImage");
    expect(resolveLinuxTarget("deb", "linux")).toBe("deb");
    expect(resolveLinuxTarget(null, "linux")).toBeNull();
  });

  it("拒绝未知 target 和非 Linux 目标", () => {
    expect(() => resolveLinuxTarget("rpm-deb", "linux")).toThrow("不支持的 Linux target");
    expect(() => resolveLinuxTarget("AppImage", "mac")).toThrow("只能用于 Linux");
  });

  it("缺少 --linux-target 参数时显式报错而不是静默使用默认目标", () => {
    expect(() => resolveLinuxTarget("", "linux")).toThrow("不支持的 Linux target");
  });
});

describe("焚诀 Linux 打包目录", () => {
  it("允许指定的 Ubuntu 主仓库", () => {
    expect(() =>
      assertFenJueLinuxRoot("fenjue", "linux", "/home/zhang/project/github/ZCode"),
    ).not.toThrow();
  });

  it.each(["/mnt/e/GitHub/ZCode", "/home/zhang/project/github/ZCode-copy", "E:/GitHub/ZCode"])(
    "拒绝从 %s 出包并指出正确目录",
    (root) => {
      expect(() => assertFenJueLinuxRoot("fenjue", "linux", root)).toThrow(
        "/home/zhang/project/github/ZCode",
      );
    },
  );

  it.each([
    ["production", "linux"],
    ["preview", "linux"],
    ["fenjue", "mac"],
    ["fenjue", "win"],
  ])("不限制 %s 的 %s 打包目录", (flavor, os) => {
    expect(() => assertFenJueLinuxRoot(flavor, os, "/other")).not.toThrow();
  });
});
