import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveServerLayout } from "../src/runtime/paths.js";
import { defaultServerDataRoot, SERVER_OWNERSHIP_PRODUCT } from "../src/runtime/product.js";

/**
 * 数据根回推是远端隔离的承重墙（焚诀独立并存方案 §4.3）：
 * `resolveServerLayout` 由 `inferDataBaseDir` 从 `<base>/.zcode/server` 回推 `<base>`，
 * 且在 SSH + systemd 路径上它是唯一的数据根来源（unit 不继承 ZCODE_DATA_BASE_DIR）。
 * 目录名一旦偏离 `.zcode/server` 字面量，会静默落入 `dataBaseDir = serverRoot` 分支，
 * Agent 数据被写进 server root 并与 releases/、卸载 allowlist 混在一起。
 *
 * 远端布局由共享解析器产出 `<base>/.zcode/server` 形态（POSIX 字符串），但
 * `resolveServerLayout` 内部走宿主 `path.resolve`——用同一宿主语义构造输入与期望，
 * 只断言「回推关系」而不绑定分隔符。
 */
describe("ServerLayout 数据根回推（inferDataBaseDir）", () => {
  it("官方根 <base>/.zcode/server → 数据根 <base>", () => {
    const layout = resolveServerLayout(resolve("/home/tester", ".zcode", "server"));
    expect(layout.dataBaseDir).toBe(resolve("/home/tester"));
  });

  it("焚诀根 <base>/.zcode/server → 数据根 <base>", () => {
    const layout = resolveServerLayout(
      resolve("/home/tester", ".fen-jue-home", ".zcode", "server"),
    );
    expect(layout.dataBaseDir).toBe(resolve("/home/tester", ".fen-jue-home"));
  });

  it("非标准 server root 不向父目录扩散，保持隔离", () => {
    const layout = resolveServerLayout(resolve("/srv", "zcode-server-prod"));
    expect(layout.dataBaseDir).toBe(resolve("/srv", "zcode-server-prod"));
  });

  it("父目录不是 .zcode 时不回推", () => {
    const layout = resolveServerLayout(resolve("/srv", "data", "server"));
    expect(layout.dataBaseDir).toBe(resolve("/srv", "data", "server"));
  });

  it("子目录名不是 server 时不回推", () => {
    const layout = resolveServerLayout(resolve("/home/tester", ".zcode", "server2"));
    expect(layout.dataBaseDir).toBe(resolve("/home/tester", ".zcode", "server2"));
  });

  it("defaultServerDataRoot 未配置时按产品身份落在 <产品数据根>/.zcode/server", () => {
    // 测试进程未注入 __ZCODE_PRODUCT_FLAVOR__ → preview → zcode → 数据根 $HOME。
    expect(defaultServerDataRoot("/home/tester").endsWith(".zcode/server")).toBe(true);
    expect(defaultServerDataRoot("/home/tester").startsWith("/home/tester")).toBe(true);
  });

  it("ownership 产品名与产品身份一致", () => {
    expect(SERVER_OWNERSHIP_PRODUCT).toBe("zcode-server");
  });
});
