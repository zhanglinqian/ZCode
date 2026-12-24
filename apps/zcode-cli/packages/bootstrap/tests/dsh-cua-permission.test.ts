import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// helper 代理：假脚本模拟官方 dsh-cua-native 的 stdio JSONL getCapabilities 往返。
async function fakeHelper(parent: string, body: string) {
  const path = join(parent, "fake-dsh-cua-native.sh");
  await writeFile(path, body, { mode: 0o755 });
  return path;
}

const reply = (permissions: unknown) =>
  `#!/bin/sh\nread -r line\nprintf '%s\\n' '{"id":"fenjue-dsh-cua-permission","result":{"platform":"darwin","permissions":${JSON.stringify(
    permissions,
  )},"methods":[]}}'\n`;

it("queryDshCuaHelper 解析 getCapabilities 的权限位并跳过非回复帧", async () => {
  const base = await mkdtemp(join(tmpdir(), "dsh-cua-perm-"));
  try {
    const { queryDshCuaHelper } = await import("../src/codex-engine/dsh-cua-permission.js");
    const helper = await fakeHelper(
      base,
      `#!/bin/sh\nread -r line\nprintf '%s\\n' '{"type":"diagnostic","message":"noise"}'\nprintf '%s\\n' '{"id":"fenjue-dsh-cua-permission","result":{"permissions":{"accessibility":true,"screenRecording":false}}}'\n`,
    );
    expect(await queryDshCuaHelper(helper)).toEqual({
      accessibility: "granted",
      screenRecording: "denied",
    });

    const both = await fakeHelper(base, reply({ accessibility: false, screenRecording: false }));
    expect(await queryDshCuaHelper(both)).toEqual({
      accessibility: "denied",
      screenRecording: "denied",
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("queryDshCuaHelper 对错误回复、畸形回复与超时返回 undefined", async () => {
  const base = await mkdtemp(join(tmpdir(), "dsh-cua-perm-bad-"));
  try {
    const { queryDshCuaHelper } = await import("../src/codex-engine/dsh-cua-permission.js");
    const denied = await fakeHelper(
      base,
      `#!/bin/sh\nread -r line\nprintf '%s\\n' '{"id":"fenjue-dsh-cua-permission","error":{"code":"PERMISSION_DENIED","message":"x"}}'\n`,
    );
    expect(await queryDshCuaHelper(denied)).toBeUndefined();

    const malformed = await fakeHelper(base, `#!/bin/sh\nread -r line\necho not-json\n`);
    expect(await queryDshCuaHelper(malformed)).toBeUndefined();

    const hang = await fakeHelper(base, `#!/bin/sh\nread -r line\nsleep 5\n`);
    expect(await queryDshCuaHelper(hang, 200)).toBeUndefined();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("resolveDshCuaHelper 从受管 dsh 入口定位 dsh-cua-macos 的 helper", async () => {
  const base = await mkdtemp(join(tmpdir(), "dsh-cua-helper-"));
  try {
    const { resolveDshCuaHelper } = await import("../src/codex-engine/dsh-cua-permission.js");
    const entry = join(base, "node_modules/@deepseek-ai/dsh/lib/bin.js");
    await mkdir(join(base, "node_modules/@deepseek-ai/dsh/lib"), { recursive: true });
    const nativeBase = join(
      base,
      `node_modules/@deepseek-ai/dsh-cua-macos/native/bin/darwin-${process.arch}`,
    );
    await mkdir(nativeBase, { recursive: true });
    const hash = "a".repeat(64);
    await writeFile(join(nativeBase, "current.json"), JSON.stringify({ bundle: hash }));
    expect(await resolveDshCuaHelper(entry)).toBe(
      join(nativeBase, hash, "DSH Computer Use.app/Contents/MacOS/dsh-cua-native"),
    );

    await writeFile(join(nativeBase, "current.json"), JSON.stringify({ bundle: "../escape" }));
    expect(await resolveDshCuaHelper(entry)).toBeUndefined();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("readDshCuaPermission 非焚诀身份返回 available:false", async () => {
  const { readDshCuaPermission } = await import("../src/codex-engine/dsh-cua-permission.js");
  expect(await readDshCuaPermission()).toMatchObject({
    kind: "dshCuaPermission",
    available: false,
  });
});

it.runIf(process.platform === "darwin")("readDshCuaPermission 焚诀但未装受管 DSH 返回 available:false", async () => {
  const base = await mkdtemp(join(tmpdir(), "dsh-cua-perm-gate-"));
  vi.stubEnv("ZCODE_FENJUE_IDENTITY", "1");
  vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
  vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", "");
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", join(base, "license"));
  vi.resetModules();
  try {
    const { readDshCuaPermission } = await import("../src/codex-engine/dsh-cua-permission.js");
    expect(await readDshCuaPermission()).toMatchObject({
      kind: "dshCuaPermission",
      available: false,
    });
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(base, { recursive: true, force: true });
  }
});
