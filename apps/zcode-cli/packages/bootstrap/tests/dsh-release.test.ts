import { it, expect } from "vitest";
import { releaseFiles, verifyRelease, compatibleNode } from "../src/codex-engine/dsh-release.js";
it("只接受审核过的目标和 Node 范围", () => {
  expect(["darwin-arm64", "win32-x64", "linux-x64"].map((x) => releaseFiles(x).length)).toEqual([
    665, 663, 665,
  ]);
  expect(() => releaseFiles("linux-arm64")).toThrow();
  expect(["24.14.0", "24.22.3", "25.0.0", "26.13.0", "26.15.1"].map(compatibleNode)).toEqual([
    false,
    true,
    false,
    false,
    true,
  ]);
});
it("拒绝篡改和历史日期缺失或过期", () => {
  const file = releaseFiles("darwin-arm64").find((x) => x.published)!;
  for (const patch of [
    { published: "" },
    { published: "2025-01-29T00:00:00.000Z" },
    { signature: "" },
    { version: "1.2.3" },
    { integrity: "sha512-invalid" },
  ])
    expect(() => verifyRelease({ ...file, ...patch })).toThrow();
});

it.runIf(process.env.FENJUE_DSH_NODE)(
  "隔离安装并探测官方 DSH",
  async () => {
    const { stageDsh } = await import("../src/codex-engine/dsh-install.js");
    const result = await stageDsh(process.env.FENJUE_DSH_NODE!, process.env.ZCODE_DATA_BASE_DIR!);
    expect(result.version).toBe("0.3.0-rc.4");
  },
  1800000,
);
