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
    const { createDshManager } = await import("../src/codex-engine/dsh-manager.js");
    const { mkdtemp } = await import("node:fs/promises");
    const root = await mkdtemp(process.env.ZCODE_DATA_BASE_DIR! + "/managed-");
    const manager = createDshManager(root, process.env.FENJUE_DSH_NODE!, async (release) =>
      release(),
    );
    const result = await manager.change("dsh", 0, "install:0.3.0-rc.4");
    expect(result.active?.version).toBe("0.3.0-rc.4");
    expect(await manager.change("dsh", 0, "install:0.3.0-rc.4")).toEqual(result);
    expect((await manager.change("dsh", 1, "uninstall")).active).toBeNull();
  },
  1800000,
);

it("DSH 与 Codex 选择隔离，首装无回滚，未知占用拒绝卸载", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readSelection, publishSelection } =
    await import("../src/codex-engine/runtime-selection.js");
  const { createDshManager } = await import("../src/codex-engine/dsh-manager.js");
  const root = await mkdtemp(join(tmpdir(), "dsh-selection-"));
  const empty = await readSelection(root);
  await expect(publishSelection(root, empty, "dsh-abcdef")).rejects.toThrow();
  await publishSelection(root, empty, "dsh-abcdef", "install", "dsh");
  await expect(readSelection(root)).rejects.toThrow();
  const manager = createDshManager(root, process.execPath);
  await expect(manager.change("dsh", 1, "rollback")).rejects.toThrow("No rollback");
  await expect(manager.change("dsh", 1, "uninstall")).rejects.toThrow("Exclusive");
  await expect(manager.change("dsh", 0, "rollback")).rejects.toThrow("Stale");
  expect((await readSelection(root, "dsh")).generation).toBe(1);
});
