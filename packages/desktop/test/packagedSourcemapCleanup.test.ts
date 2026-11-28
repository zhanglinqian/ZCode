import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getRawHeader, listPackage } from "@electron/asar";
import { replaceAppAsarFromStaging } from "../scripts/app-asar-repack.mjs";
import {
  cleanupPackagedSourcemaps,
  removeSourceMapFilesInDirectory,
  stripSourceMappingUrlComments,
  stripSourceMappingUrlCommentsInDirectory,
} from "../scripts/packaged-sourcemap-cleanup.mjs";

const require = createRequire(import.meta.url);
const asarCliPath = resolve(
  dirname(require.resolve("@electron/asar/package.json")),
  "bin",
  "asar.js",
);

/** 递归收集目录下全部文件（posix 相对路径）。 */
function collectFiles(root: string, prefix = ""): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(resolve(root, prefix))) {
    const relative = prefix ? `${prefix}/${entry}` : entry;
    const target = resolve(root, relative);
    if (statSync(target).isDirectory()) {
      result.push(...collectFiles(root, relative));
    } else {
      result.push(relative);
    }
  }
  return result;
}

describe("packaged sourcemap cleanup", () => {
  it("应删除 JS/CSS 里的 sourceMappingURL 注释但保留普通内容", () => {
    expect(
      stripSourceMappingUrlComments(
        [
          "const answer = 42;",
          "//# sourceMappingURL=index.js.map",
          "body{color:red}",
          "/*# sourceMappingURL=index.css.map */",
        ].join("\n"),
      ),
    ).toBe(["const answer = 42;", "body{color:red}"].join("\n"));
  });

  it("应递归清理发布资源目录里的 sourcemap 文件和路径注释", () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-sourcemap-cleanup-test-"));
    try {
      const nestedDir = resolve(rootDir, "nested");
      mkdirSync(nestedDir, { recursive: true });
      const jsFile = resolve(nestedDir, "index.js");
      const cssFile = resolve(rootDir, "style.css");
      const mapFile = resolve(nestedDir, "index.js.map");
      const jsonFile = resolve(rootDir, "package.json");

      writeFileSync(jsFile, "console.log('ok');\n//# sourceMappingURL=index.js.map\n");
      writeFileSync(cssFile, ".x{color:red}\n/*# sourceMappingURL=style.css.map */");
      writeFileSync(mapFile, "{}");
      writeFileSync(jsonFile, '{"sourceMappingURL":"keep"}');

      expect(stripSourceMappingUrlCommentsInDirectory(rootDir)).toEqual({
        filesChanged: 2,
        referencesRemoved: 2,
      });
      expect(removeSourceMapFilesInDirectory(rootDir)).toEqual({ filesRemoved: 1 });

      expect(readFileSync(jsFile, "utf8")).toBe("console.log('ok');\n");
      expect(readFileSync(cssFile, "utf8")).toBe(".x{color:red}");
      expect(readFileSync(jsonFile, "utf8")).toBe('{"sourceMappingURL":"keep"}');
      expect(existsSync(mapFile)).toBe(false);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });
});

/** 跑 cleanupPackagedSourcemaps，计时/打包辅助用测试内等价实现替代。 */
function runCleanup(appAsarPath: string, options: { withPrune?: boolean } = {}) {
  const noopTiming = <T>(label: string, fn: () => T): T => {
    void label;
    return fn();
  };
  return cleanupPackagedSourcemaps({
    appAsarPath,
    resourcesDir: resolve(appAsarPath, "..", "does-not-exist"),
    runAsarCommand: (args: string[]) => {
      execFileSync(process.execPath, [asarCliPath, ...args]);
    },
    runTimedSync: noopTiming,
    runTimedAsync: async (label: string, fn: () => Promise<void>) => {
      void label;
      await fn();
    },
    replaceAppAsarFromStaging: async ({ sourceDir, appAsarPath: target }) => {
      // 对比用例走真实重打包实现（含 native unpack 语义），保证两条路径产物可语义对比。
      await replaceAppAsarFromStaging({
        sourceDir,
        appAsarPath: target,
        targetPlatformKey: "win32-x64",
        runAsarCommand: (args: string[]) => {
          execFileSync(process.execPath, [asarCliPath, ...args]);
        },
      });
    },
    pruneStagingDirectory: options.withPrune
      ? async () => ({ packagesRemoved: 0, removedNames: [] as string[] })
      : null,
  });
}

/** 构造与生产 asar 形态对齐的合成样本：注释命中、.map、空文件、unpacked、嵌套与 unicode 名。 */
function buildFixtureAsar(root: string): string {
  const sourceDir = resolve(root, "src");
  mkdirSync(resolve(sourceDir, "main"), { recursive: true });
  mkdirSync(resolve(sourceDir, "assets"), { recursive: true });
  mkdirSync(resolve(sourceDir, "vendor/uni-é"), { recursive: true });
  mkdirSync(resolve(sourceDir, "deep/nested"), { recursive: true });
  mkdirSync(resolve(sourceDir, "native"), { recursive: true });
  writeFileSync(
    resolve(sourceDir, "main/index.js"),
    "//# sourceMappingURL=index.js.map\nconsole.log('entry');\n",
  );
  writeFileSync(resolve(sourceDir, "main/app.js"), "console.log('plain');\n");
  writeFileSync(resolve(sourceDir, "main/empty.js"), "");
  writeFileSync(
    resolve(sourceDir, "assets/style.css"),
    "body{color:red}\n/*# sourceMappingURL=style.css.map */\n",
  );
  writeFileSync(
    resolve(sourceDir, "vendor/uni-é/app.js"),
    "//# sourceMappingURL=app.js.map\nexport const vendor = true;\n",
  );
  writeFileSync(resolve(sourceDir, "deep/nested/ok.js"), "export const deep = true;\n");
  writeFileSync(resolve(sourceDir, "bundle.js.map"), '{"version":3}');
  writeFileSync(resolve(sourceDir, "native/native.node"), "native-binary");
  const require = createRequire(import.meta.url);
  const asarCliPath = resolve(
    dirname(require.resolve("@electron/asar/package.json")),
    "bin",
    "asar.js",
  );
  const appAsarPath = resolve(root, "app.asar");
  execFileSync(process.execPath, [
    asarCliPath,
    "pack",
    "--unpack",
    "**/*.node",
    sourceDir,
    appAsarPath,
  ]);
  return appAsarPath;
}

function collectMapKeys(node: { files?: Record<string, unknown> }): string[] {
  const result: string[] = [];
  for (const [name, value] of Object.entries(node.files ?? {})) {
    const child = value as { files?: Record<string, unknown> };
    if (child.files) {
      result.push(...collectMapKeys(child));
    } else if (name.endsWith(".map")) {
      result.push(name);
    }
  }
  return result;
}

describe("packaged sourcemap asar in-memory rewrite", () => {
  it("应剥离注释、剔除 .map，并保留 unpacked/空文件/嵌套结构", async () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-asar-rewrite-"));
    try {
      const appAsarPath = buildFixtureAsar(rootDir);
      await runCleanup(appAsarPath);

      const header = getRawHeader(appAsarPath).header as { files: Record<string, unknown> };
      expect(collectMapKeys(header)).toEqual([]);
      expect(listPackage(appAsarPath).filter((file) => file.endsWith(".map"))).toEqual([]);

      // 整包不再含 sourcemap 注释入口；未命中文件内容逐字节保留。
      const rawArchive = readFileSync(appAsarPath);
      expect(rawArchive.includes("sourceMappingURL")).toBe(false);
      expect(rawArchive.includes("console.log('plain');")).toBe(true);

      const unpackedDir = `${appAsarPath}.unpacked`;
      expect(readFileSync(resolve(unpackedDir, "native/native.node"), "utf8")).toBe(
        "native-binary",
      );
      const nativeHeader = header.files as {
        native: { files: Record<string, { unpacked?: boolean }> };
      };
      expect(nativeHeader.native.files["native.node"].unpacked).toBe(true);

      // 空文件保留（size=0 节点）。
      const emptyNode = (header.files as {
        main: { files: Record<string, { size?: number }> };
      }).main.files["empty.js"];
      expect(emptyNode.size).toBe(0);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });

  it("内存重写与旧解包路径产物的文件集与内容语义一致", async () => {
    const newRoot = mkdtempSync(resolve(tmpdir(), "zcode-asar-cmp-new-"));
    const oldRoot = mkdtempSync(resolve(tmpdir(), "zcode-asar-cmp-old-"));
    try {
      const newRunAsar = buildFixtureAsar(newRoot);
      const oldRunAsar = buildFixtureAsar(oldRoot);
      await runCleanup(newRunAsar);
      // withPrune 走旧解包路径（prune 空操作），两条路径产物应语义一致。
      await runCleanup(oldRunAsar, { withPrune: true });

      // 各自解包后按磁盘文件逐个对比（listPackage 的条目混有目录，不适合直接 stat）。
      const newExtractDir = resolve(newRoot, "extracted");
      const oldExtractDir = resolve(oldRoot, "extracted");
      execFileSync(process.execPath, [asarCliPath, "extract", newRunAsar, newExtractDir]);
      execFileSync(process.execPath, [asarCliPath, "extract", oldRunAsar, oldExtractDir]);
      const newFiles = collectFiles(newExtractDir).sort();
      const oldFiles = collectFiles(oldExtractDir).sort();
      expect(newFiles).toEqual(oldFiles);
      for (const file of newFiles) {
        expect(
          createHash("sha256").update(readFileSync(resolve(newExtractDir, file))).digest("hex"),
        ).toBe(
          createHash("sha256").update(readFileSync(resolve(oldExtractDir, file))).digest("hex"),
        );
      }
    } finally {
      rmSync(newRoot, { force: true, recursive: true });
      rmSync(oldRoot, { force: true, recursive: true });
    }
  });

  it("无可清理项时不重写原文件（no-op）", async () => {
    const rootDir = mkdtempSync(resolve(tmpdir(), "zcode-asar-noop-"));
    try {
      const appAsarPath = buildFixtureAsar(rootDir);
      await runCleanup(appAsarPath);
      const statBefore = statSync(appAsarPath);
      const result = await runCleanup(appAsarPath);
      const statAfter = statSync(appAsarPath);
      expect(result).toMatchObject({ changed: false, referencesRemoved: 0, mapsRemoved: 0 });
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
      expect(existsSync(`${appAsarPath}.rewriting`)).toBe(false);
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });
});
