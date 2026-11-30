# Unified Device Settings Implementation Plan

> **For agentic workers:** Execute inline with superpowers:executing-plans; preserve the previous connection fix commit.

**Goal:** 设置页统一管理配对电脑，生成和输入一份可自动选择承载的配对码。
**Architecture:** Main acceptor 持有唯一临时令牌；Renderer 只提供设置页投影与草稿。共享 ZP2 编解码封装现有 LAN/relay 路由，已发申请不跨承载重试。
**Tech Stack:** TypeScript、Electron、React、Zod，现有 RPC/平台接口。
**Spec:** docs/paired-devices/README.md §6.1。

## Global Constraints

- 保留 5 分钟、一次性与目标端批准；不恢复 App 业务单测或缺失内部依赖。
- 不改连接恢复、session、owner/lease；设备管理始终使用本机 base services。
- 保留旧码输入；新码需要双方新版客户端。

## Review Focus

- 两条路由消费同一令牌，不能重放拆出的 relay 码。
- 连接不可达才 fallback，拒绝/超时不得重复申请。
- Root 入站确认不能因工作区和设置页并存重复挂载。
- 配对电脑与 Source Server 生命周期保持隔离。
- 过期、刷新、窄窗口与中英文状态可理解。

### Task 1: 统一码与校验
- [x] 先维护只读 UI 验收入口，确认旧界面不满足设置页/单码断言。
- [x] 在 pairing-code.ts 增加 ZP2 严格编解码，保留 ZP1。
- [x] PairingRequest 增加可选 pairingToken；acceptor 暴露唯一 claim 接口并在刷新时清旧令牌。
- [x] Main 生成一个码；relay 传递令牌；消费端只在连接失败时换路由。
- [x] 隔离运行时验证编解码、刷新/重复、直连、relay 与拒绝终态。

### Task 2: 设置页与导航
- [x] 将管理面板嵌入远程设备设置，折叠高级连接选项，采用设备行样式。
- [x] 侧栏管理导航到设置；移除管理弹窗开关；入站裁决只在 Root 挂载。
- [x] 维护中英文与测试标识，保持本机服务所有权。

### Task 3: 验证
- [x] 执行 typecheck、lint、React Hooks 专项、格式与架构检查。
- [x] 构建预览并执行设置页导航、单码与主题/窄窗口验收。
- [x] 在双端执行设置页与既有连接回归；配对/拒绝使用隔离身份和真实 TCP/WebSocket，保留既有配对关系。

## 执行结果

- 上一个连接故障已独立提交为 `3122b903`；本次需求与后续局域网发现修复作为其后的独立提交交付。
- `pnpm typecheck` 通过；`pnpm lint` 为 0 errors / 1466 既有 warnings；架构检查 0 violations；改动文件格式与 `git diff --check` 通过。
- Hooks 专项：配对组件 0 诊断；Root 的既有 `appSettings` 依赖告警与本次挂载位置无关，未扩大修改范围。
- Mac、Windows 预览包构建并安装，EXE/asar 匹配；两端手动 E2E 入口通过导航、单面板/单码/单复制入口及重新生成。
- Mac 深浅主题、宽/窄视口无面板横向溢出；英文标签检查通过并恢复原语言与主题。
- 隔离真实 TCP 验证：严格编解码、旧输入、LAN、无重复审批、令牌跨承载消费、刷新、过期、拒绝、不可达 fallback、relay 返回身份检查，以及超过 15 秒批准仍成功。真实 WebSocket 验证令牌透传及落库先于成功响应。
- 已配对两台电脑 30 秒连接回归：两端真实目录 RPC 可用，0 metadata 请求、各 1 次项目通知、无重连提示。此项是功能改动后的短回归；旧故障提交前的两端各 600 秒观测见原稳定性记录。
- 未撤销现有真实设备配对来重做跨机首次配对/删除；这些变更流程通过隔离传输验证。运行时证据位于本地忽略目录 `packages/desktop/.e2e-artifacts/paired-device-settings-20261130/`。

- 并发入站裁决追加真实 Main 回归：旧包可复现 A 迟到回调清掉 B，新包按请求 ID 隔离后 B 可继续独立拒绝；两条请求均未产生配对记录。最终只读审查未发现新的阻断问题。
