import { readdir, stat, mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  downloadCodexArchive,
  verifyCodexArchiveMetadata,
} from "../src/codex-engine/runtime-archive.js";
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

describe("Codex runtime archive", () => {
  // 官方 npm 0.179.0 的公开签名样本，不依赖本机架构。
  const version = "0.179.0-darwin-arm64";
  const metadata = {
    name: "@openai/codex",
    version,
    os: ["darwin"],
    cpu: ["arm64"],
    dist: {
      tarball: `https://registry.npmjs.org/@openai/codex/-/codex-${version}.tgz`,
      integrity:
        "sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==",
      signatures: [
        {
          keyid: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
          sig: "MEUCIEmuUdRsO64w4WIUJlzVeaFi+SL4DcL2Mz4cou6OMbkmAiEArWksUTdzflvrRGcuBwZJVSsX7LOWyY3ukGfta16zFuM=",
        },
      ],
    },
  };

  it("binds the signature to the exact package, target, URL and digest", () => {
    const verify = (value: unknown) =>
      verifyCodexArchiveMetadata(value, "0.179.0", "darwin", "arm64");
    expect(verify(metadata).integrity).toBe(metadata.dist.integrity);
    for (const change of [
      { cpu: ["x64"] },
      { version: "0.180.0-darwin-arm64" },
      { name: "other" },
      { dist: { ...metadata.dist, tarball: "https://example.org/file" } },
      { dist: { ...metadata.dist, integrity: metadata.dist.integrity.replace("JOz", "AOz") } },
      { dist: { ...metadata.dist, signatures: [] } },
    ])
      expect(() => verify({ ...metadata, ...change })).toThrow();
  });

  it.each(["broken", "interrupted"])("discards a %s download", async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "codex-download-"));
    const request = vi.fn().mockResolvedValueOnce(Response.json(metadata));
    if (mode === "broken") request.mockResolvedValueOnce(new Response("broken"));
    else {
      let sent = false;
      request.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            pull(controller) {
              if (sent) return controller.error(new Error("interrupted"));
              sent = true;
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
          }),
        ),
      );
    }
    vi.stubGlobal("fetch", request);
    try {
      await expect(
        downloadCodexArchive("0.179.0", root, { platform: "darwin", arch: "arm64" }),
      ).rejects.toThrow(mode === "broken" ? /integrity/ : /interrupted/);
      expect(request).toHaveBeenLastCalledWith(
        metadata.dist.tarball,
        expect.objectContaining({ redirect: "error" }),
      );
      expect(await readdir(root)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      await rm(root, { recursive: true });
    }
  });

  it.runIf(process.env.FENJUE_TEST_CODEX_DOWNLOAD === "1")(
    "downloads a signed platform archive",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "codex-live-"));
      try {
        const path = await downloadCodexArchive("0.179.0", root);
        expect((await stat(path)).size).toBeGreaterThan(0);
      } finally {
        await rm(root, { recursive: true });
      }
    },
    190000,
  );
});
