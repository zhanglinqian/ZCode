import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  installManagedNpmPackage,
  managedNpmBinPath,
  resolveNpmCommand,
} from "../src/codex-engine/npm-package-install.js";
import { saveSource } from "../src/codex-engine/engine-source.js";

// 规格：codex-engine/CONTRACT.md「第三方 npm CLI 受管安装底层」。
// registry 顺序与 engine-source 一致：auto 先镜像再官方，官方/自定义固定；失败不发布 staging。

let tempRoot: string;
const savedEnv: Record<string, string | undefined> = {};
const envKeys = ["ZCODE_DATA_BASE_DIR", "ZCODE_FENJUE_TOOLS_ROOT"];

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "managed-npm-install-"));
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.ZCODE_DATA_BASE_DIR = join(tempRoot, "data");
  delete process.env.ZCODE_FENJUE_TOOLS_ROOT;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** 假 npm：记录每次调用时的 registry；指定 registry 返回失败时以非零退出，不写产物。 */
async function fakeNpm(root: string, options: { failRegistry?: string; printedVersion?: string }) {
  const bin = join(root, "fake-bin");
  await mkdir(bin, { recursive: true });
  const log = join(root, "npm-calls.log");
  const npm = join(bin, "npm");
  await writeFile(
    npm,
    `#!/usr/bin/env node
const fs = await import("node:fs/promises");
const path = await import("node:path");
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("10.0.0\\n");
  process.exit(0);
}
const registry = argv[argv.indexOf("--registry") + 1];
await fs.appendFile(${JSON.stringify(log)}, registry + String.fromCharCode(10));
if (registry === ${JSON.stringify(options.failRegistry ?? "")}) process.exit(1);
const prefix = argv[argv.indexOf("--prefix") + 1];
const spec = argv.find((item) => item.startsWith("fixture-pkg@"));
if (!prefix || !spec) process.exit(3);
const dir = path.join(prefix, process.platform === "win32" ? "node_modules" : path.join("lib", "node_modules"), "fixture-pkg");
await fs.mkdir(dir, { recursive: true });
const body = [
  "#!/usr/bin/env node",
  "process.stdout.write(" + JSON.stringify(${JSON.stringify(options.printedVersion ?? "1.2.3")}) + " + String.fromCharCode(10));",
  "",
].join("\\n");
await fs.writeFile(path.join(dir, "cli.js"), body);
await fs.chmod(path.join(dir, "cli.js"), 0o755);
`,
  );
  await chmod(npm, 0o755);
  return { npm, log };
}

async function readCalls(log: string): Promise<string[]> {
  return (await readFile(log, "utf8")).split("\n").filter(Boolean);
}

it("resolveNpmCommand 优先显式覆盖，再回落到 node 同目录与 mise 布局", () => {
  expect(
    resolveNpmCommand(process.execPath, process.env, "/nonexistent/npm-override"),
  ).toBeDefined();
  expect(resolveNpmCommand("relative/node", process.env)).toBeUndefined();
});

const modulesRoot = (prefix: string) =>
  process.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");

it("managedNpmBinPath 拼出包内入口并拒绝越界 binEntry", () => {
  const prefix = join(tempRoot, "prefix");
  expect(managedNpmBinPath(prefix, "@scope/pkg", "bin/cli.js")).toBe(
    join(modulesRoot(prefix), "@scope", "pkg", "bin", "cli.js"),
  );
  expect(() => managedNpmBinPath(prefix, "pkg", "../escape.js")).toThrow(/Invalid/u);
  expect(() => managedNpmBinPath("relative", "pkg", "cli.js")).toThrow(/Invalid/u);
});

it("auto 源先走镜像；镜像失败时按 engine-source 顺序换官方源重试", async () => {
  await saveSource({ mode: "auto" }, 0);
  const mirrorUrl = "https://registry.npmmirror.com/";
  const { npm, log } = await fakeNpm(tempRoot, { failRegistry: mirrorUrl });
  const prefix = join(tempRoot, "engine");
  await installManagedNpmPackage({
    packageName: "fixture-pkg",
    version: "1.2.3",
    prefix,
    binEntry: "cli.js",
    node: process.execPath,
    npmOverride: npm,
  });
  expect(await readCalls(log)).toEqual([mirrorUrl, "https://registry.npmjs.org/"]);
  expect(managedNpmBinPath(prefix, "fixture-pkg", "cli.js")).toContain("fixture-pkg");
});

it("official 源只试一次；全部失败时不发布 staging 目录", async () => {
  await saveSource({ mode: "official" }, 0);
  const officialUrl = "https://registry.npmjs.org/";
  const { npm, log } = await fakeNpm(tempRoot, { failRegistry: officialUrl });
  const prefix = join(tempRoot, "engine-official");
  await expect(
    installManagedNpmPackage({
      packageName: "fixture-pkg",
      version: "1.2.3",
      prefix,
      binEntry: "cli.js",
      node: process.execPath,
      npmOverride: npm,
    }),
  ).rejects.toThrow();
  expect(await readCalls(log)).toEqual([officialUrl]);
  const leftovers = (await readdir(tempRoot)).filter((name) =>
    name.startsWith(".managed-npm-install-"),
  );
  expect(leftovers).toEqual([]);
  expect((await readdir(tempRoot)).includes("engine-official")).toBe(false);
});

it("同版本并发点击复用同一次安装；非法版本与前缀被拒绝", async () => {
  await saveSource({ mode: "official" }, 0);
  const { npm, log } = await fakeNpm(tempRoot, {});
  const prefix = join(tempRoot, "engine-shared");
  const options = {
    packageName: "fixture-pkg",
    version: "1.2.3",
    prefix,
    binEntry: "cli.js",
    node: process.execPath,
    npmOverride: npm,
  };
  await Promise.all([installManagedNpmPackage(options), installManagedNpmPackage(options)]);
  expect(await readCalls(log)).toHaveLength(1);
  await expect(installManagedNpmPackage({ ...options, version: "not-a-version" })).rejects.toThrow(
    /Invalid npm package version/u,
  );
  await expect(installManagedNpmPackage({ ...options, prefix: "relative/prefix" })).rejects.toThrow(
    /must be absolute/u,
  );
});
