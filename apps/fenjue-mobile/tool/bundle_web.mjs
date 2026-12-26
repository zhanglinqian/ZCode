import { spawn } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const root = path.resolve(app, "../..");
const output = process.env.FENJUE_MOBILE_WEB_OUTPUT || "/Volumes/data/.fenjue-mobile-build/web";
// 修复原因（2026-12-20）：vite 对工程根之外的 outDir 默认不清空，哈希文件名每次构建都换新，
// 旧包在这个输出目录里越积越多，再被下面整目录拷进 APK（实测 4 份 index-*.js、4 份
// IntlProvider-*.js，只有 index.html 引用的那一份在用）。所以构建前先清空输出目录。
await rm(output, { recursive: true, force: true });
const child = spawn(
  "pnpm",
  ["--filter", "@zcode/web", "exec", "vite", "build", "--mode", "production", "--outDir", output],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VITE_FENJUE_NATIVE: "1" },
  },
);
const code = await new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("exit", resolve);
});
if (code !== 0) throw new Error(`Web build failed: ${code}`);
const destination = path.join(app, "assets/web");
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(output, destination, { recursive: true, filter: (source) => !source.endsWith(".map") });
const dirs = [];
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.some((entry) => entry.isFile()))
    dirs.push(path.relative(app, dir).split(path.sep).join("/") + "/");
  for (const entry of entries) if (entry.isDirectory()) await walk(path.join(dir, entry.name));
}
await walk(destination);
const manifest = path.join(app, "pubspec.yaml");
const yaml = await readFile(manifest, "utf8");
const generatedBlock = `  # BEGIN GENERATED WEB ASSETS\n  assets:\n${dirs
  .sort()
  .map((dir) => "    - " + dir)
  .join("\n")}\n  # END GENERATED WEB ASSETS\n`;
const currentBlock =
  /\n(  # BEGIN GENERATED WEB ASSETS\n[\s\S]*?  # END GENERATED WEB ASSETS\n?)/.exec(yaml);
if (currentBlock?.[1] !== generatedBlock) {
  const updated = currentBlock
    ? yaml.replace(currentBlock[0], `\n${generatedBlock}`)
    : `${yaml.replace(/\n+$/, "\n")}\n${generatedBlock}`;
  await writeFile(manifest, updated);
}
console.log("Bundled embedded Web assets:", dirs.length, "directories");
