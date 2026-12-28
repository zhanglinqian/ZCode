import { readdir, readFile, stat, mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    ).toMatchObject({ executable: "/explicit", installDirectory: dirname(resolve("/explicit")) });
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
      expect(selected.installDirectory).toBe(root);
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

describe("Codex version snapshot", () => {
  it("reuses the version for the same executable identity and re-probes after replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-version-cache-"));
    try {
      const script = join(root, "codex.cjs");
      const executable = process.platform === "win32" ? join(root, "codex.cmd") : script;
      const count = join(root, "spawns");
      const writeFixture = async (version: string, revision: number) => {
        await writeFile(
          script,
          `#!${process.execPath}\nconst fs = require("node:fs");\nfs.appendFileSync(${JSON.stringify(count)}, "x");\nprocess.stdout.write(${JSON.stringify(`codex-cli ${version}\n`)});\n`,
        );
        if (process.platform === "win32") {
          await writeFile(
            executable,
            `@echo off\r\nrem ${"x".repeat(revision)}\r\n"${process.execPath}" "${script}" %*\r\n`,
          );
        }
        await chmod(script, 0o755);
      };
      await writeFixture("1.2.3", 1);
      vi.stubEnv("ZCODE_CODEX_BIN", executable);
      vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
      vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
      const { readCodexVersion } = await import("../src/codex-engine/runtime-info.js");
      const [first, parallel] = await Promise.all([
        readCodexVersion(false),
        readCodexVersion(false),
      ]);
      expect(first).toMatchObject({ kind: "version", version: "1.2.3", source: "override" });
      expect(parallel).toEqual(first);
      expect(await readFile(count, "utf8")).toBe("x");
      await writeFixture("1.2.4", 2);
      expect(await readCodexVersion(false)).toMatchObject({ kind: "version", version: "1.2.4" });
      expect(await readFile(count, "utf8")).toBe("xx");
    } finally {
      vi.unstubAllEnvs();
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

  it("validates each range and assembles it in order", async () => {
    const { archiveBody } = await import("../src/codex-engine/runtime-archive.js");
    const read = async () => {
      const chunks = [];
      for await (const chunk of archiveBody(
        metadata.dist.tarball,
        new AbortController().signal,
        () => {},
        2,
      ))
        chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    };
    const segment = (data: string, range: string) =>
      new Response(data, { status: 206, headers: { "Content-Range": "bytes " + range } });
    const request = vi
      .fn()
      .mockResolvedValueOnce(segment("ab", "0-1/5"))
      .mockResolvedValueOnce(segment("cd", "2-3/5"))
      .mockResolvedValueOnce(segment("e", "4-4/5"));
    vi.stubGlobal("fetch", request);
    try {
      expect(await read()).toBe("abcde");
      expect(request.mock.calls[2]![1].headers.Range).toBe("bytes=4-4");
      for (const bad of [segment("cd", "1-2/4"), segment("c", "2-3/4"), new Response("abcd")]) {
        request.mockResolvedValueOnce(segment("ab", "0-1/4")).mockResolvedValueOnce(bad);
        await expect(read()).rejects.toThrow(/range/i);
      }
    } finally {
      vi.unstubAllGlobals();
    }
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
        downloadCodexArchive("0.179.0", root, {
          platform: "darwin",
          arch: "arm64",
          source: { mode: "official" },
        }),
      ).rejects.toThrow(mode === "broken" ? /integrity/ : /interrupted/);
      expect(request).toHaveBeenLastCalledWith(
        metadata.dist.tarball,
        expect.objectContaining({ redirect: "manual" }),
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
    31 * 60_000,
  );
});

describe("managed Codex runtime", () => {
  it("rejects links, traversal, duplicate paths and oversized archives", async () => {
    const { validateArchiveList } = await import("../src/codex-engine/runtime-install.js");
    const row = "-rwxr-xr-x  0 0 0 123 Oct 26 1985 package/vendor/triple/bin/codex";
    expect(() => validateArchiveList(row)).not.toThrow();
    for (const input of [
      row.replace(/^-/u, "l"),
      row.replace("bin", ".."),
      row + "\n" + row,
      row.replace("123", "9999999999"),
    ])
      expect(() => validateArchiveList(input)).toThrow();
  });

  it("admits only one publisher for a generation", async () => {
    const { publishSelection, readSelection } =
      await import("../src/codex-engine/runtime-selection.js");
    const root = await mkdtemp(join(tmpdir(), "codex-state-"));
    try {
      const before = await readSelection(root);
      const results = await Promise.allSettled(
        ["codex-Abc123", "codex-Def456"].map((id) => publishSelection(root, before, id)),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const after = await readSelection(root);
      expect(after.generation).toBe(1);
      expect(after.previous).toBeNull();
      await publishSelection(root, after, null);
      expect(await readSelection(root)).toMatchObject({
        generation: 2,
        current: null,
        previous: after.current,
      });
    } finally {
      await rm(root, { recursive: true });
    }
  });

  it.runIf(process.env.FENJUE_TEST_CODEX_INSTALL === "1")(
    "activates and rolls back a signed release in isolation",
    async () => {
      const { installCodexRuntime, rollbackCodexRuntime } =
        await import("../src/codex-engine/runtime-install.js");
      const { readCodexVersion } = await import("../src/codex-engine/runtime-info.js");
      const base = await mkdtemp(join(tmpdir(), "codex-install-"));
      vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
      vi.stubEnv("CODEX_HOME", join(base, "home"));
      vi.stubEnv("ZCODE_CODEX_BIN", "");
      try {
        await mkdir(join(base, "home"));
        const bundled = await resolveCodexRuntime();
        expect(bundled.additionalPath).toBeTruthy();
        const fixture = process.env.FENJUE_TEST_CODEX_ARCHIVE;
        if (fixture) {
          // 仅重放归档字节，仍从 npm 获取签名并由下载器校验完整性。
          const { openAsBlob } = await import("node:fs");
          const request = globalThis.fetch;
          vi.stubGlobal("fetch", async (url: string, options: RequestInit) =>
            url.endsWith(".tgz") ? new Response(await openAsBlob(fixture)) : request(url, options),
          );
        }
        const { changeCodexRuntime } = await import("../src/codex-engine/runtime-management.js");
        expect(await changeCodexRuntime({ action: "rollback", generation: 7 })).toEqual({
          kind: "error",
          reason: "changed",
        });
        await installCodexRuntime("0.179.0", undefined, 0);
        const installed = await resolveCodexRuntime();
        expect(installed.executable.startsWith(base)).toBe(true);
        expect(await readCodexVersion(false)).toMatchObject({
          version: "0.179.0",
          source: "managed",
        });
        const { AppServer } = await import("../src/codex-engine/app-server.js");
        const active = new AppServer(base, installed);
        try {
          await active.request("initialize", {
            clientInfo: { name: "rollback_test", version: "1" },
          });
          active.send({ method: "initialized" });
          expect(await changeCodexRuntime({ action: "rollback", generation: 1 })).toMatchObject({
            kind: "version",
            source: "bundle",
            generation: 2,
          });
          expect(await resolveCodexRuntime()).toEqual({ ...bundled, generation: 2 });
          expect((await active.request("model/list", {})).data.length).toBeGreaterThan(0);
          expect((await stat(installed.executable)).isFile()).toBe(true);
        } finally {
          await active.close();
        }
        await rollbackCodexRuntime();
        expect(await resolveCodexRuntime()).toEqual({ ...installed, generation: 3 });
        await rollbackCodexRuntime();
        await writeFile(
          join(installed.additionalPath!, process.platform === "win32" ? "rg.exe" : "rg"),
          "damaged",
        );
        await expect(rollbackCodexRuntime()).rejects.toThrow(/integrity/);
        expect(await resolveCodexRuntime()).toEqual({ ...bundled, generation: 4 });
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await rm(base, { recursive: true });
      }
    },
    35 * 60_000,
  );
});

it("keeps a progressing download alive beyond three minutes but stops a stalled one", async () => {
  const { downloadDeadline } = await import("../src/codex-engine/runtime-archive.js");
  vi.useFakeTimers();
  const deadline = downloadDeadline();
  try {
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(30000);
      deadline.progress();
    }
    expect(deadline.signal.aborted).toBe(false);
    vi.advanceTimersByTime(60001);
    expect(deadline.signal.aborted).toBe(true);
  } finally {
    deadline.dispose();
    vi.useRealTimers();
  }
});

describe("独立托管 Codex", () => {
  it("焚诀未安装时禁止 PATH 和外部覆盖", async () => {
    const base = await mkdtemp(join(tmpdir(), "codex-empty-"));
    const env = {
      ZCODE_DATA_BASE_DIR: base,
      ZCODE_CODEX_LICENSE_PATH: "license",
      PATH: process.env.PATH,
    };
    await expect(resolveCodexRuntime({ env })).rejects.toThrow("not installed");
    await expect(resolveCodexRuntime({ env: { ...env, ZCODE_CODEX_BIN: "external" } })).rejects.toThrow("not installed");
  });
  it.runIf(process.env.FENJUE_TEST_CODEX_INSTALL === "1")(
    "无内置包首装、升级、回滚",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "codex-managed-"));
      const { changeCodexRuntime } = await import("../src/codex-engine/runtime-management.js");
      const { installCodexRuntime, rollbackCodexRuntime } =
        await import("../src/codex-engine/runtime-install.js");
      try {
        vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
        vi.stubEnv("CODEX_HOME", join(base, "home"));
        vi.stubEnv("ZCODE_CODEX_BIN", "");
        vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
        vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", join(base, "license"));
        await mkdir(join(base, "home"));
        vi.stubEnv("PATH", "");
        await expect(installCodexRuntime("0.178.0", undefined, 0)).rejects.toThrow();
        await writeFile(join(base, "license"), "invalid");
        await expect(installCodexRuntime("0.178.0", undefined, 0)).rejects.toThrow(/license/i);
        vi.stubEnv(
          "ZCODE_CODEX_LICENSE_PATH",
          join(process.cwd(), "../../../../scripts/licenses/codex-LICENSE"),
        );
        const request = globalThis.fetch;
        vi.stubGlobal("fetch", (url: string, options: RequestInit) =>
          url.endsWith("/latest")
            ? Response.json({ name: "@openai/codex", version: "0.178.0" })
            : request(url, options),
        );
        expect(
          await changeCodexRuntime({ action: "install", version: "0.178.0", generation: 0 }),
        ).toMatchObject({ version: "0.178.0", generation: 1 });
        vi.stubGlobal("fetch", (url: string, options: RequestInit) =>
          url.endsWith("/latest")
            ? Response.json({ name: "@openai/codex", version: "0.179.0" })
            : request(url, options),
        );
        const first = await resolveCodexRuntime();
        expect(first.managed).toBe(true);
        await expect(rollbackCodexRuntime(1)).rejects.toThrow(/previous/);
        expect(
          await changeCodexRuntime({ action: "install", version: "0.179.0", generation: 1 }),
        ).toMatchObject({ version: "0.179.0", generation: 2 });
        await rollbackCodexRuntime(2);
        expect(await resolveCodexRuntime()).toEqual({ ...first, generation: 3 });
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await rm(base, { recursive: true, force: true });
      }
    },
    600000,
  );
});

it.runIf(process.env.FENJUE_TEST_CODEX_INSTALL === "1")(
  "仅允许旧内置预发布版同版迁移",
  async () => {
    const { codexManagementParamsSchema } = await import("@zcode/shared/zcode-protocol-v4");
    const { changeCodexRuntime } = await import("../src/codex-engine/runtime-management.js");
    const base = await mkdtemp(join(tmpdir(), "codex-migrate-"));
    const params = { action: "install", generation: 0, version: "0.171.0-alpha.13.2" } as const;
    try {
      expect(codexManagementParamsSchema.safeParse(params).success).toBe(true);
      expect(
        codexManagementParamsSchema.safeParse({ ...params, version: "0.171.0-alpha.13.3" }).success,
      ).toBe(false);
      vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
      vi.stubEnv("CODEX_HOME", base);
      vi.stubEnv("ZCODE_CODEX_BIN", "");
      vi.stubEnv(
        "ZCODE_CODEX_LICENSE_PATH",
        join(process.cwd(), "../../../../scripts/licenses/codex-LICENSE"),
      );
      expect(await changeCodexRuntime(params)).toMatchObject({
        kind: "version",
        source: "managed",
        version: params.version,
      });
      vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
      expect((await resolveCodexRuntime()).managed).toBe(true);
      expect(await changeCodexRuntime({ ...params, generation: 1 })).toEqual({
        kind: "error",
        reason: "changed",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(base, { recursive: true, force: true });
    }
  },
  300000,
);
