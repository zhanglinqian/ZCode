import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawn, begin, collect } = vi.hoisted(() => ({
  spawn: vi.fn(),
  begin: vi.fn(),
  collect: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn }));

const releaseModulePath = fileURLToPath(
  new URL("../src/packaging/remoteAssetRelease.ts", import.meta.url),
);
const cliModulePath = fileURLToPath(
  new URL("../src/packaging/stageRemoteAssetsCli.ts", import.meta.url),
);
const allTargets = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  begin.mockResolvedValue(undefined);
  collect.mockResolvedValue([]);
  spawn.mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  });
  vi.doMock(releaseModulePath, () => ({
    SOURCE_SERVER_REMOTE_RELEASE_TARGETS: allTargets,
    beginSourceServerRemoteReleaseGeneration: begin,
    collectSourceServerRemoteReleaseArchives: collect,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock(releaseModulePath);
});

async function runCli(args: string[]) {
  vi.spyOn(process, "argv", "get").mockReturnValue([process.execPath, cliModulePath, ...args]);
  await import(cliModulePath);
}

describe("remote asset staging CLI", () => {
  it("wires the root Linux command to the existing staging entry", async () => {
    const rootPackage = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    );
    expect(rootPackage.scripts["prepare:remote-assets:linux"]).toBe(
      "pnpm --filter @zcode/server-cli stage:remote-assets --linux",
    );
  });

  it.each([
    [undefined, "production"],
    ["   ", "production"],
    [" TEST ", "test"],
    ["production", "production"],
  ])("stages only Linux targets with ZCODE_ENV=%s", async (input, expected) => {
    vi.stubEnv("ZCODE_ENV", input);
    await runCli(["--linux"]);
    expect(spawn.mock.calls.map((call) => call[1])).toEqual([
      ["--filter", "@zcode/server-cli", "build"],
      [expect.stringMatching(/build-desktop-agent-cli\.mjs$/u)],
      [
        "--filter",
        "@zcode/server-cli",
        "exec",
        "tsx",
        "src/packaging/stageCli.ts",
        "--target",
        "linux-x64",
        "--skip-component-archives",
        "--skip-agent-build",
      ],
      [
        "--filter",
        "@zcode/server-cli",
        "exec",
        "tsx",
        "src/packaging/stageCli.ts",
        "--target",
        "linux-arm64",
        "--skip-component-archives",
        "--skip-agent-build",
      ],
    ]);
    for (const call of spawn.mock.calls) {
      expect(call[2].env.ZCODE_ENV).toBe(expected);
    }
    expect(collect).toHaveBeenCalledWith(
      expect.objectContaining({ targets: ["linux-x64", "linux-arm64"] }),
    );
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0]!);
    expect(collect.mock.invocationCallOrder[0]).toBeGreaterThan(
      spawn.mock.invocationCallOrder.at(-1)!,
    );
  });

  it("preserves all four targets and environment for the default entry", async () => {
    vi.stubEnv("ZCODE_ENV", undefined);
    await runCli([]);
    expect(spawn).toHaveBeenCalledTimes(6);
    const stageCalls = spawn.mock.calls.slice(2).map((call) => call[1]);
    expect(stageCalls.map((args) => args[6])).toEqual(allTargets);
    for (const args of stageCalls) expect(args).toContain("--skip-agent-build");
    for (const call of spawn.mock.calls) {
      expect(call[1]).not.toContain("--skip-component-archives");
    }
    expect(spawn.mock.calls[0]![2].env?.ZCODE_ENV).toBeUndefined();
    expect(collect).toHaveBeenCalledWith(expect.objectContaining({ targets: allTargets }));
  });

  // E2E onPrepare 已在本轮构建 agent bundle；调用方声明后，第一个 target 也复用，不再构建第二轮。
  it("skips the agent build for every target when the caller already built it", async () => {
    vi.stubEnv("ZCODE_ENV", "test");
    await runCli(["--linux", "--skip-agent-build"]);
    const stageCalls = spawn.mock.calls.slice(1).map((call) => call[1]);
    expect(stageCalls).toHaveLength(2);
    for (const args of stageCalls) {
      expect(args.filter((arg: string) => arg === "--skip-agent-build")).toHaveLength(1);
    }
  });

  it("rejects invalid Linux environments before invalidating or building", async () => {
    vi.stubEnv("ZCODE_ENV", "invalid");
    await expect(runCli(["--linux"])).rejects.toThrow(/Invalid ZCODE_ENV/);
    expect(begin).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  });

  it.each([
    ["win32", true],
    ["darwin", false],
    ["linux", false],
  ])("spawns pnpm through a shell only on Windows (platform=%s)", async (platform, shell) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
    try {
      await runCli(["--linux"]);
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    expect(spawn.mock.calls.filter((call) => call[0] === "pnpm")).toHaveLength(3);
    for (const call of spawn.mock.calls.filter((item) => item[0] === "pnpm")) {
      expect(call[2].shell).toBe(shell);
    }
  });

  it("waits for all Linux target stages and does not collect when one fails", async () => {
    spawn.mockImplementation((_command, args: string[]) => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", args.includes("linux-arm64") ? 1 : 0));
      return child;
    });
    await expect(runCli(["--linux"])).rejects.toThrow(/linux-arm64.*exited with code 1/u);
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(spawn.mock.calls.some((call) => call[1].includes("linux-x64"))).toBe(true);
    expect(spawn.mock.calls.some((call) => call[1].includes("linux-arm64"))).toBe(true);
    expect(begin).toHaveBeenCalledOnce();
    expect(collect).not.toHaveBeenCalled();
  });
});
