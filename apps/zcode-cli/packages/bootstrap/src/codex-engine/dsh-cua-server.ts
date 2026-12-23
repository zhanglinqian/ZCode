import { ZCODE_PRODUCT_FLAVOR } from "@zcode/shared";
import type { McpStdioServerConfig } from "@zcode/contracts";
import { dshDataHome } from "./dsh-acp.js";
import { desktopDsh } from "./dsh-manager.js";

/**
 * 焚诀电脑控制后端：官方 DSH cua-mcp 作为 stdio MCP 服务器挂给原生引擎
 * （spec：documents/方案设计/电脑控制DSH后端替换方案.md）。
 */

// server 名必须避开 isRetiredCuaMcpServer 的退役特征（computer-use / zcode-cua 形态），
// 否则会被 mcp-config.ts 当历史配置直接丢弃。
export const DSH_CUA_MCP_SERVER_NAME = "fenjue_dsh_cua";

/**
 * 条件全部满足时返回受管 DSH 的 cua-mcp stdio 配置，否则返回空对象：
 * - 焚诀构建身份 + darwin（cua-mcp 只有 darwin/win32 provider，焚诀只开放 mac）；
 * - 受管 DSH 就绪（desktopDsh 校验受管 Node sha256 与已安装 selection）。
 * 未装/损坏不抛错也不注入——「提示先安装」由设置页负责，这里只决定 MCP 面。
 */
export async function resolveDshCuaMcpServers(): Promise<
  Record<string, McpStdioServerConfig>
> {
  if (process.platform !== "darwin" || ZCODE_PRODUCT_FLAVOR !== "fenjue") return {};
  try {
    const { node, entry } = await desktopDsh().runtime();
    return {
      [DSH_CUA_MCP_SERVER_NAME]: {
        type: "stdio",
        command: node,
        args: [entry, "--profile", "cua-mcp"],
        // cua 程序状态（cua 对象）按连接持久；会话隔离避免连接池跨会话共享同一 Agent。
        isolation: "session",
        env: {
          // 逐次审批：应用授权走 MCP elicitation（官方表单），不用 allow 自动批准。
          DSH_CUA_CONSENT: "elicit",
          // 沿用 dshDataHome（默认 ~/.dsh），官方授权存储跨会话持久。
          DSH_HOME: dshDataHome(),
          PATH: "/usr/bin:/bin",
        },
      },
    };
  } catch {
    // 未安装、Node 不兼容或 selection 损坏都不注入，也不阻断其他 MCP。
    return {};
  }
}
