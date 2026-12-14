import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootPackageJson = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8"),
) as { version: string; zcodeCompatibility?: { minCompatibleVersion?: string } };
const minCompatibleVersion =
  rootPackageJson.zcodeCompatibility?.minCompatibleVersion ?? rootPackageJson.version;

// tsup 配置自身会被打包，构建工具需保留原始文件位置，不能被内联后重定位。
const { loadBuiltinProviderConfig } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/builtin-provider-config.mjs")).href
);

const { content: zcodeBuiltinProviderConfigJson } = await loadBuiltinProviderConfig();

/**
 * 产品身份必须在服务端构建期注入：未注入时 `@zcode/shared` 回落 preview（仍属官方产品），
 * 焚诀构建若漏注入，独立启动的 Server CLI 会落到官方数据根与官方启动器名。
 * 与桌面 `ZCODE_FENJUE_IDENTITY` 同一开关；非法值直接失败，不静默降级。
 */
function resolveServerProductFlavor(value: string | undefined): "production" | "preview" | "fenjue" {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "0" || normalized === "false") return "production";
  if (normalized === "1" || normalized === "true") return "fenjue";
  throw new Error(`invalid ZCODE_FENJUE_IDENTITY=${value}; expected 1 or 0`);
}

const serverProductFlavor = resolveServerProductFlavor(process.env.ZCODE_FENJUE_IDENTITY);

export const SERVER_CLI_DEFINES = {
  __ZCODE_VERSION__: JSON.stringify(rootPackageJson.version),
  __ZCODE_MIN_COMPATIBLE_VERSION__: JSON.stringify(minCompatibleVersion),
  __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__: JSON.stringify(zcodeBuiltinProviderConfigJson),
  __ZCODE_PRODUCT_FLAVOR__: JSON.stringify(serverProductFlavor),
};

export default defineConfig({
  entry: {
    "server-cli": "src/main.ts",
    "server-core": "src/server-core/entry.ts",
  },
  outDir: "dist",
  format: ["esm"],
  platform: "node",
  // node:sqlite 只有带前缀的内置入口；tsup 去掉 node: 会错误加载第三方 sqlite 包。
  removeNodeProtocol: false,
  target: "node22",
  sourcemap: true,
  splitting: false,
  banner: {
    js: 'import { fileURLToPath as __zcodeFileURLToPath } from "node:url"; import { dirname as __zcodeDirname } from "node:path"; const __filename = __zcodeFileURLToPath(import.meta.url); const __dirname = __zcodeDirname(__filename);',
  },
  noExternal: ["@zcode/shared", "@zcode/rpc", "@zcode/services"],
  define: SERVER_CLI_DEFINES,
  external: [
    "node-pty",
    "@napi-rs/keyring",
    "ssh2",
    "yaml",
    // Bug 原因：services 的日志归档仍间接使用 yazl；内嵌到 ESM 后 require("fs") 会在启动时崩溃。
    // 保留外置依赖，由 staging 收集生产依赖闭包，再交给 Node 按 CJS 加载。
    "yazl",
    // Bug 原因：飞书 SDK 内联进 ESM 后，其 CJS 依赖（qs → object-inspect 等）require Node 内置模块，
    // 首次长连接即抛 Dynamic require；esbuild 懒初始化只执行一次，之后重试拿到半初始化模块，
    // 远端机器人显示 "Lark.EventDispatcher is not a constructor"。与 Desktop Host 一样保持外置，
    // 由 Node 加载 CJS 实现，staging 按产物裸导入从 workspace 收集同源 SDK。
    "@larksuiteoapi/node-sdk",
    "node-forge",
    "undici",
    "axios",
    "form-data",
    "combined-stream",
    "proxy-from-env",
    "follow-redirects",
    "@lydell/node-pty-darwin-arm64",
    "@lydell/node-pty-darwin-x64",
    "@lydell/node-pty-linux-arm64",
    "@lydell/node-pty-linux-x64",
  ],
});
