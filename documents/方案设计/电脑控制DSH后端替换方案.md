# 电脑控制（CUA）后端替换为 DeepSeek Harness cua-mcp 方案

- 日期：2026-12-23
- 状态：已评审，Windows 接入代码已实现；集成与真机验收未完成
- 关联：`documents/方案设计/电脑控制自研实现方案.md`（自研路线，未实施）、`documents/方案设计/焚诀统一执行引擎管理施工方案.md`（DSH 受管安装 P6）、`docs/desktop/computer-use-producer-detection.md`（占位判定）

## 1. 背景与目标

焚诀原生电脑控制的真正实现在闭源 `@zcode/zcode-cua`（公开仓库为 `zcodeCuaPlaceholder: true` 占位包，`ComputerUseRuntime.execute` 恒 fail-closed），无法合法移植。用户选定方向：用官方 DeepSeek Harness（DSH，`@deepseek-ai/dsh` 0.3.0-rc.4，Developer ID 签名的 `DSH Computer Use.app`，Team NAN929V4UM）的 `cua-mcp` 作为电脑控制后端，遵守「按官方发行包与官方授权流程使用，不改第三方源码」的既有约束。

## 2. 关键事实（勘察结论）

- DSH cua-mcp 是 **stdio MCP 服务器**（`dsh --profile cua-mcp`），只暴露 3 个工具：
  - `cua_get_api_reference`（只读，返回 `cua` API 参考）；
  - `cua_run_code`（跑一段 TypeScript 程序，`cua` 对象按连接持久；参数 `code`/`description`/`timeoutMs` 默认 120000 上限 600000；sandbox 升级字段已被官方投影删除）；
  - `cua_reset`（取消运行中的程序并释放程序环境）。
- 授权只有 MCP elicitation（`DSH_CUA_CONSENT=elicit` 默认）或 `allow`（自动批「本会话」，无永久授权）两种；应用授权表单为 `Allow for this session` / `Deny`（持久存储可用时追加 `Always allow` / `Always deny`）。cua-mcp profile 下系统键盘鼠标直控（systemInput）被官方默认禁用（未挂 ui-cua 行）。
- cua-mcp **不是细粒度方法接口**：焚诀 CUA 插件的 14 方法（`list_apps`/`left_click`/…）无法一一映射 → 「producer 适配」路线不可行，也不官方。
- ZCode CLI MCP 客户端（`@modelcontextprotocol/client`）**已支持 elicitation**：`createMcpAdapterConnectionPool` 已注入端口并映射到协议提问通道（`zcode-protocol-entrypoint.ts`）；MCP 工具默认 `needsApproval:true` 走现有审批流水线。
- 接入缝：`dynamic-mcp-config.ts` 的 prepare 已有 `computerUse` 门（`runtimeFeatures.computerUse`，来源 = CUA 插件启用，`plugin-runtime-features.ts`）。
- 配置过滤 `isRetiredCuaMcpServer`（`mcp-config.ts`）会丢弃名为 `computer-use` / zcode-cua 形态的 stdio server → 新 server 命名与命令必须避开这些特征。
- 受管 DSH 安装复用 P6：`desktopDsh()`（`codex-engine/dsh-manager.ts`，含受管 Node sha256 校验）；`DSH_HOME` 沿用 `dshDataHome()`（默认 `~/.dsh`），使官方授权存储 `cua_permissions_*.json` 跨会话持久。
- cua-mcp 有 darwin 与 Windows x64 provider；Linux/WASL 工具返回 `NO_PROVIDER`。Windows 包通过审核快照 `@deepseek-ai/dsh-cua-windows` 提供官方 provider，注入仍限焚诀本机 darwin/win32。
- macOS Helper 需辅助功能 + 屏幕录制权限，按官方流程授予；焚诀不代授、不重签、不自动批准。Windows 没有 TCC 权限开关：provider 自身报告会话锁定与捕获能力，应用访问仍由 DSH elicitation 授权；焚诀不把这些状态映射成 macOS 权限行。
- DSH ACP 与 app-server MCP 是两条独立接入链。ACP 的 CUA relay 在 Windows 使用命名管道与 `%SystemRoot%\\System32` 受限 PATH；macOS 继续使用 Unix domain socket 与 `/usr/bin:/bin`。两条链都使用同一受管 DSH selection、逐次 elicitation 和会话隔离。

## 3. 设计决策（已拍板）

| 决策 | 结论 |
| --- | --- |
| 后端形态 | DSH cua-mcp 作为受管 stdio MCP 服务器直接挂给原生引擎；不做 14 方法 producer 适配 |
| 开关语义 | 复用设置页「电脑控制」开关（驱动 `runtimeFeatures.computerUse`），UI 不加新开关 |
| 插件技能 | 焚诀身份下 CUA 插件的 js-cell 技能文档不注入给模型（指向恒 fail-closed 的运行时）；插件 enabled 状态记录与 UI 开关语义不变 |
| 未装 DSH | 开关打开但受管 DSH 未装/Node 不兼容时不注入、不自动下载；设置页提示先安装（沿用「首启/历史会话不自动下载第三方引擎」产品规则） |
| 授权模式 | 固定 `DSH_CUA_CONSENT=elicit`，逐次审批；不使用 `allow` |
| 工具级审批 | 沿用 MCP 工具默认 `needsApproval`，双重确认（工具级 + 应用授权）是有意保留的安全冗余 |

## 4. 架构（所有者与事件顺序）

```
设置开关「电脑控制」(ComputerUseSection)
  └→ plugins.enabledPlugins[computer-use@zcode-plugins-official]（不变）
       └→ runtimeFeatures.computerUse（不变，plugin-runtime-features.ts）

app-server MCP 启动（create-app.ts）
  computerUse && (darwin || win32) && 焚诀身份
    → resolveDshCuaMcpServers()：desktopDsh().runtime() 就绪？
        ├─ 是 → { fenjue_dsh_cua: stdio config } → dynamic-mcp-config prepare 并入 builtInServers
        └─ 否（未装/损坏/Node 不兼容）→ {}，记 warn，不阻断其他 MCP

DSH ACP 回合（dsh-acp.ts）
  焚诀工具根 && (darwin || win32)
    → session/new 携带 cuaServer relay
        ├─ macOS：Unix domain socket
        └─ Windows：命名管道
  relay 按连接启动官方 cua-mcp；会话取消/退出时关闭连接、子进程与监听端

模型回合
  mcp__fenjue_dsh_cua__cua_get_api_reference（官方 instructions 引导先调）
  mcp__fenjue_dsh_cua__cua_run_code
    ├─ 工具级审批：现有 MCP permission 流
    └─ 应用授权：cua-mcp elicitation → pool elicitation 端口 → 协议提问通道 → 用户答复
  会话结束 → adapter 杀 stdio 进程树（现有生命周期）
```

状态所有者：DSH 安装事实归 P6 受管 selection（`dsh-manager.ts`）；开关归 `plugins.enabledPlugins`；cua 程序状态归 cua-mcp 连接（`isolation:"session"`，不跨会话共享）。焚诀 CUA 插件与占位包零改动。

## 5. 改动清单

| 文件 | 改动 |
| --- | --- |
| `apps/zcode-cli/packages/bootstrap/src/codex-engine/dsh-cua-server.ts` | `resolveDshCuaMcpServers()` 在 darwin/win32 + 焚诀 + 受管 DSH 就绪时返回 `fenjue_dsh_cua` stdio 配置；env 仅 `DSH_CUA_CONSENT=elicit`、`DSH_HOME`、平台受限 PATH；`isolation:"session"`；不传 DEEPSEEK_API_KEY |
| `apps/zcode-cli/packages/bootstrap/src/codex-engine/dsh-cua.ts` / `dsh-acp.ts` | ACP relay 在 darwin 使用 Unix domain socket、Windows 使用命名管道；平台受限 PATH；授权文案不再假定 Mac |
| `apps/zcode-cli/packages/bootstrap/src/codex-engine/index.ts` | 导出新函数 |
| `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts` | 装配：`computerUse` 时解析一次并传入；`pluginSkillRoots` 过滤 CUA 插件技能根（焚诀身份） |
| `apps/zcode-cli/packages/bootstrap/src/app/dynamic-mcp-config.ts` | 输入 `dshCuaServers`，prepare 内并入 builtInServers |
| `apps/zcode-cli/packages/bootstrap/src/app/dynamic-skill-catalog.ts` | `excludedPluginIds` 焚诀身份下追加 `OFFICIAL_CUA_PLUGIN_ID`（沿用 visualize 过滤先例） |
| `packages/ui/src/settings/ComputerUseSection.tsx` + i18n | 本机 darwin/win32 + 开关打开 + DSH 未装时显示「需先安装 DeepSeek Harness」提示；仅 macOS 查询 TCC 并跳转系统设置 |

上游文件接入原因：`dynamic-mcp-config.ts` / `create-app.ts` / `dynamic-skill-catalog.ts` 无可复用的扩展点，改动均为小条件分支；`ZCODE_PRODUCT_FLAVOR` 门控保证上游环境自动退回原行为。

## 6. 验收场景

1. 焚诀 mac（打包版）安装受管 DSH → 开「电脑控制」→ 新会话让模型截屏：工具级审批卡出现 → 应用授权 elicitation 卡（官方选项文案）→ 截图以 inline image 返回。
2. 焚诀 Windows x64（打包版）安装受管 Node 26.15.1 与 DSH → app-server MCP、DSH ACP 两种引擎均能启动官方 Windows provider；elicitation 授权卡中文展示、原始 decision 值正常回传。
3. macOS 与 Windows 的只读能力（应用/窗口枚举、窗口 AX、截图）分别通过；**写操作（点击/键盘）为独立验收项，首轮不验**。Windows 同时记录锁屏、捕获不可用等 provider 原生状态，不把它们显示成 TCC 权限状态。
4. 未装 DSH：开关打开不注入 server，设置页提示可见；其他 MCP 不受影响。
5. 关闭开关：`fenjue_dsh_cua` 不出现在 MCP 列表。
6. `isRetiredCuaMcpServer` 不过滤 `fenjue_dsh_cua`；`ZCODE_PRODUCT_FLAVOR !== "fenjue"`（上游 ZCode）行为与之前完全一致。

## 7. 风险与边界

- cua-mcp 无 `cuaInputPreference` 时授权表单无 30s 超时（官方行为）：ZCode 侧 elicitation 端口有自身超时/取消语义，超时/取消映射为 decline/cancel（`consent.ts`：decline → 拒绝本次请求）。
- 插件技能屏蔽只影响会话 skill 目录；设置页插件技能计数展示（skillsService 路径）不受影响。
- runtimeFeatures 与 DSH 探测均在 app 启动时解析：会话中途切换开关需重启会话生效（与现有 node_repl CUA broker 注入一致）。
- Windows x64：使用官方 Windows provider；provider 无法启动、会话锁定或 Windows Graphics Capture 不可用时由 DSH 自身报错/状态呈现，焚诀不伪造 TCC 授权状态。标准权限下不能操作更高完整性级别应用属于 Windows provider 边界。
- Linux：不注入；cua-mcp 无 provider，官方工具返回 `NO_PROVIDER`。

## 8. 系统权限状态检测（2026-12-24 补充）

背景：设置页「辅助功能 / 屏幕录制」两行原来查 `ICuaPermissionService` → 旧 `ZCode Computer Use` Helper（焚诀下占位包恒 fail-closed）→ 必显示「未知」。DSH cua 的权限归属于 `DSH Computer Use.app`，与 ZCode Helper 是两套 TCC 身份。

真值来源（官方源码核对）：`dsh-cua-macos/native/Sources/CuaNative/Permissions.swift` 的 `permissionStatus` 与 `AXWorker.swift` 的 `getCapabilities` 都由 Swift helper 实测 `AXIsProcessTrusted()` / `CGPreflightScreenCaptureAccess()`（只读预检、不弹系统授权框）。外部查询走 helper 无参数启动的 stdio JSONL 代理：发 `{"id":"<string>","method":"getCapabilities","params":{}}`（**帧协议要求 id 为字符串**，`Protocol.swift NativeRequest.id: String`），回复 `result.permissions.{accessibility,screenRecording}`。

接线：`manageCodex({action:"dshCuaPermission"})`（与 `dshQuota` 同构，仅本机桌面可调，配对端白名单不含该动作）→ CLI `codex-engine/dsh-cua-permission.ts` 的 `readDshCuaPermission()`：门 = darwin + 焚诀身份 + 受管 DSH 就绪；helper 路径由 `desktopDsh().runtime().entry` 上溯到 `node_modules`，读 `@deepseek-ai/dsh-cua-macos/native/bin/darwin-<arch>/current.json` 的 `bundle`；查询超时 5s，失败/畸形回复返回 `available:false`（UI 保持「未知」，不伪造）。UI 在焚诀 DSH 模式按布尔映射 `granted`/`denied`；「打开辅助功能设置 / 打开屏幕录制设置」按钮改为 `platform.openExternal` 直接开系统设置对应面板（原 onboarding 链会安装/校验/拖拽 ZCode Helper，不适用）。上游 ZCode（非焚诀身份）代码路径不变。

验收：本机受管 DSH 实测 helper 返回 `{accessibility:true, screenRecording:true}`（与 `dsh web` 引导授权一致）；单测 `bootstrap/tests/dsh-cua-permission.test.ts` 5 项通过（解析/错误/畸形/超时/门控）；打包版设置页两行显示真实状态与按钮跳转为未验项。

## 9. DSH CUA 授权卡中文化（2026-12-24 补充）

DSH 官方 cua-mcp 的 elicitation 请求文案固定为英文，应用授权实现还固定读取 `display.detail.en`；DSH 的界面语言不会传入 MCP elicitation。ZCode 在 `interaction-broker.ts` 收到 request 后，仅当 `serverName === "fenjue_dsh_cua"` 且 schema 是已知 DSH 授权表单时，将问题/说明/标题/选项展示名改成中文；四个英文 enum 值（`Allow for this session`、`Deny`、`Always allow`、`Always deny`）和 `Got it` 原值保留在 `enum` 中，中文仅写入 `enumNames`。因此 UI 展示中文，提交给 DSH 的 decision 仍是官方原值。普通 MCP 的 elicitation 原样通过；合成事件携带同一份中文化 payload，live 与 v4 投影一致。

验收：纯函数测试覆盖四项应用授权、首次说明、原始 decision 值回传与非目标 MCP 不变；真实审批卡需重新触发验证。

## 10. Windows 接入实现与 ROG-9 预检（2026-12-27）

**代码实现**：`dsh-cua-server.ts` 已允许焚诀本机 darwin/win32 注入官方 MCP，使用受管 DSH、`isolation: "session"`、`DSH_CUA_CONSENT=elicit` 与平台受限 PATH；`dsh-acp.ts` / `dsh-cua.ts` 已让 Windows ACP relay 使用命名管道，macOS 保持 Unix domain socket。`ComputerUseSection.tsx` 在 Windows 显示未安装 DSH 提示，但 TCC 查询和系统设置跳转仍限定 macOS。相关 bootstrap 回归覆盖 Windows MCP 配置、工具平台门控与 relay 地址；新增 Windows-only 设置 E2E 候选。

**ROG-9 预检**：在既有 mise Node 26.15.1 上按审核摘要校验后，通过 `desktopDsh().install()` 安装受管 DSH 0.3.0-rc.4，状态为 installed、generation 1。随后从 4.2.8-a.4 的受管入口直接启动 `--profile cua-mcp`：MCP 初始化与 `tools/list` 成功，返回 `cua_get_api_reference`、`cua_run_code`、`cua_reset`；只读 API reference 与 `cua.getCapabilities()` 调用成功，provider 报告 `platform: "windows"`、`sessionLocked: true`、`systemInput: false`、`keyboard: ["window"]`；`cua_run_code` 输出还提示 `File sandbox enforcement is partial on this host.`；未执行文件操作，沙箱边界没有独立验证。按官方 API reference 的锁屏规则停止操作，未调用 `listApps`、窗口/AX 或截图，也未触发应用授权。

**未验收**：ROG-9 当前安装的 4.2.8-a.4 不含本次工作区的 Windows 接入代码，因此以上 provider 预检不证明 app-server MCP 或 ACP relay 已由焚诀接通。仓库 E2E 测试构建固定为 Preview 身份，相关执行引擎设置不可见，不能代替焚诀集成验收。Windows named pipe 端到端、中文 elicitation 授权卡及其 decision 回传、应用/窗口枚举、AX 与截图均待在包含本次代码的 Windows 焚诀运行环境且桌面解锁后验收；当前不能据此宣称 Windows CUA 已可用。
