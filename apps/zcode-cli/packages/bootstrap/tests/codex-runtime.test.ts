import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCodexRuntime, codexProcessEnv } from "../src/codex-engine/runtime.js";

describe("bundled Codex selection", () => {
  it("reserves PATH for standalone CLI and honors explicit developer overrides", async () => {
    expect(await resolveCodexRuntime({ env: {} })).toEqual({ executable: "codex" });
    expect(
      await resolveCodexRuntime({
        env: { ZCODE_CODEX_BIN: "/explicit", ZCODE_CODEX_BUNDLE_ROOT: "/missing" },
      }),
    ).toEqual({ executable: "/explicit" });
    await expect(
      resolveCodexRuntime({ env: { ZCODE_CODEX_BUNDLE_ROOT: "/missing-codex-bundle" } }),
    ).rejects.toThrow();
  });
  it("selects the bundled executable and helpers without consulting system installation", async () => {
    const root = await mkdtemp(join(tmpdir(), "bundled-codex-"));
    try {
      await mkdir(join(root, "bin"));
      await mkdir(join(root, "codex-path"));
      const executable = join(root, "bin", "codex");
      await writeFile(executable, "signed executable");
      await chmod(executable, 0o755);
      await writeFile(join(root, "LICENSE"), "Apache-2.0");
      await writeFile(join(root, "codex-path", "rg"), "helper");
      await writeFile(
        join(root, "codex-runtime.json"),
        JSON.stringify({
          schemaVersion: 1,
          version: "pinned",
          target: "darwin-arm64",
          entry: "bin/codex",
          files: [{ path: "LICENSE", sha256: "0".repeat(64) }],
        }),
      );
      const input = {
        env: { ZCODE_CODEX_BUNDLE_ROOT: root },
        platform: "darwin" as const,
        arch: "arm64",
      };
      const selected = await resolveCodexRuntime(input);
      expect(selected.executable).toBe(executable);
      expect(
        Object.entries(codexProcessEnv(selected)).find(
          ([key]) => key.toUpperCase() === "PATH",
        )?.[1],
      ).toContain(join(root, "codex-path"));
      // 平台签名会改变二进制；运行时不能拿签名前的摘要误判有效资源。
      await expect(resolveCodexRuntime({ ...input, arch: "x64" })).rejects.toThrow(/platform/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
