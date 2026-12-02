import { spawn } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const root = path.resolve(app, "../..");
const output = process.env.FENJUE_MOBILE_WEB_OUTPUT || "/Volumes/data/.fenjue-mobile-build/web";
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
let yaml = await readFile(manifest, "utf8");
yaml = yaml.replace(
  /\n  # BEGIN GENERATED WEB ASSETS[\s\S]*?  # END GENERATED WEB ASSETS\n/g,
  "\n",
);
yaml += `\n  # BEGIN GENERATED WEB ASSETS\n  assets:\n${dirs
  .sort()
  .map((dir) => "    - " + dir)
  .join("\n")}\n  # END GENERATED WEB ASSETS\n`;
await writeFile(manifest, yaml);
console.log("Bundled embedded Web assets:", dirs.length, "directories");
