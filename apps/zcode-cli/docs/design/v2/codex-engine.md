# Codex 执行引擎与结构化上下文

本功能在同一 SessionStore/CommandInbox 内切换 executionEngine，不增加独立业务队列。完整产品规则、所有者/事件顺序、V4 合同和当前验收见根目录 `documents/方案设计/Codex会话内双向切换方案.md`。

## 配置与执行边界

`ZCODE_CODEX_BIN` 是可选的目标端 Codex CLI 可执行文件路径，优先于 PATH 中的 `codex`。只在 bootstrap 的 codex-engine adapter 读取，不接受 shell 命令片段；不包含凭据。空值使用 Desktop 内置运行时（仅独立 CLI 无 bundle 注入时回到 PATH）；路径不存在或不可执行时，将 spawn 错误沿当前回合传播，不自动安装或切回别的引擎。Windows exe 直接启动；npm cmd/bat 仅对入口路径加引号后经 shell。测试覆盖 POSIX shebang、Windows cmd、含空格的真实 Windows exe 与初始化取消。

executionEngine 会话配置只选择引擎和 Codex 模型 ID，普通 API ModelSelection 保留以便切回。运行中、排队或后台任务存在时拒绝切换，独占 lease 防止输入交错。恢复从 runtime/execution_engine entry 读取同一选择。原始文本和已结算工具通过正式 DTO 原子追加；不支持内容明确拒绝。

## 外部工具与审批

Codex 在其进程内执行工具，providerExecuted 事件仅进入焚诀的既有持久化/投影，不经本机 native 工具执行器二次执行。真实审批先登记 broker，再通过 runtime appendEvent 发布 PermissionRequested，按当前 trace/turn 和原 tool ID 关联，随后发布 PermissionResolved。每次请求 ID 唯一，禁止跨轮复用 RPC ID。未知交互或缺少生命周期发布端口时拒绝升级。

取消优先 turn/interrupt；初始化取消直接结束副本。结束后等待进程退出，Windows 收口本轮进程树，不在未知执行状态下自动重试。Codex 运行 mode 对应沙箱与用户审批；不改变 native 工具 schema、执行权限或 hooks。

## 验证

CLI bootstrap 两份定向 Vitest 文件覆盖 6 项；桌面候选 CX01/CX02/CX04 验证真实审批、同会话切换、冷重启与续聊；Android CX03 在独立真机包物理断网后恢复同 session/引擎并真实续聊。源码入口与命令见根目录 scripts/codex-context/README.md。未支持的附件、自动安装发现和长上下文覆盖 UI 不宣称可用。

## 桌面内置运行时（2026-12-03）

Desktop 构建锁定官方 npm 的 Codex 0.171.0-alpha.13.2；平台归档的 URL/SHA-512 与官方许可来源/SHA-256 位于 scripts/codex-runtime-lock.json；许可原文保存在 scripts/licenses/codex-LICENSE，不复制 ChatGPT.app 的私有安装资源，不使用 latest。准备流程先验归档摘要，保留整个平台 vendor 树（含 Windows 沙箱辅助程序）、LICENSE/NOTICE，写 codex-runtime.json，再替换 staging 目录。缓存及临时包允许放外置盘。失败不能破坏上一份完整产物；包缺失或验真失败阻断构建。

Desktop Main 为 Host/CLI 注入 ZCODE_CODEX_BUNDLE_ROOT：打包态 resources/tools/codex，开发态 packages/desktop/bundled-tools/<platform-arch>/codex；该变量由目标端 Main 唯一决定，不从手机传入或按 workspace 查找。CLI 优先级为显式 ZCODE_CODEX_BIN（开发/验收覆盖）→ 注入的内置 bundle → 仅独立 CLI 无 bundle 注入时的 PATH。存在 bundle 注入却资源缺失/清单不匹配时明确失败，禁止悄悄使用系统版本。内置程序的 codex-path/ 辅助工具目录进入该子进程 PATH，不要求用户安装 npm、Node 或 Codex CLI。

资源清单记录源文件摘要供准备缓存验真；正式包签名可能修改可执行文件，因此运行时不把签名前摘要误用为签后文件摘要。运行时核对 schema、平台、版本字段、固定入口与辅助目录；最终包完整性沿用应用签名机制。第三方许可与版本随资源分发。升级随焚诀版本替换，不自行下载或执行未锁定版本。

验收：工程夹具覆盖平台映射、下载校验、缓存、缺许可/缺程序拒绝、失败保留旧产物；CLI 覆盖无系统 PATH 时选择内置入口及坏资源拒绝；实际 Mac/Windows 官方归档 staging 后启动 App Server 并真实续聊。登录身份仍归 Codex 自身账号授权，不把用户凭据打入包。

附件原因：当前 ModelRequest 图片为跨 provider 的 image/dataUrl 或 artifact path，Codex App Server 接收 image/localImage 与历史 input_image。上一版在 capability 投影前显式拒绝所有非文本，是尚未完成格式转换、持久引用/远端可达性及恢复验收，不能概括为 Codex 不支持图片。当前附件增量已提供按能力转换：图片原生输入，PDF/音视频及其他附件保留原件引用；缺失原件、不等价角色和非法格式仍明确拒绝。

### 本次验收结果

2026-12-03：Mac arm64 / Windows x64 均从锁定官方归档准备并验真（分别 42 / 46 个资源文件），原生入口输出 0.171.0-alpha.13.2；未设置 ZCODE_CODEX_BIN 的桌面 E2E 均通过真实批准、拒绝、文件副作用和完整 Electron 冷重启续聊。Mac 证据：packages/desktop/.e2e-artifacts/desktop-e2e-20261203054040170-p69769-740ccfd953642a89/summary.json；Windows 验证 checkout 证据：packages/desktop/.e2e-artifacts/desktop-e2e-20261203054158427-p112852-ef4cf02bb02de5c3/summary.json。

资源工程回归 3 项、CLI 协议/运行时回归 6 项、打包与签名工程回归 23 项通过，Windows 单独复验运行时选择 2 项通过。根 pnpm typecheck / pnpm lint、bootstrap 类型检查、适配器专项 Lint 与 architecture:check --changed 通过。CLI 全量 typecheck 仍在未改动的 packages/cli/src/protocol-lifecycle.ts 三处 TS2349 失败；CLI 独立 lint 入口仍因没有选中文件后的输出解析失败。affected engineering 自动选择全部工程套件而跳过，本次显式运行上述 23 项，不视为全量通过。未在本次生成、签署或发布新的正式安装包。

## 模型目录（2026-12-03）

codex-engine 模块新增只读目录查询，产品规则见根目录 `documents/方案设计/Codex会话内双向切换方案.md`「Codex 模型下拉框」。

- `resolveCodexRuntime` 复用同一入口解析与 PATH 注入，不在别处读取 `ZCODE_CODEX_BIN` / bundle。
- 实时：`codex app-server` → `initialize` → `model/list`，只保留未隐藏条目；6 秒超时。进程结束沿用 AppServer 的清理方式（Windows 结束进程树）。
- 兜底：`codex debug models` 的标准输出是 JSON（`models` 数组，`slug`/`display_name`/`visibility`），同样过滤 `hide`。该子命令不联网、不要求登录。
- 实时为空、超时、非零退出、输出不可解析一律视为未取得；两者都未取得返回 `null`。
- 缓存归 CLI 目录实例所有。读取时核对执行入口、`CODEX_HOME`、配置和登录文件元数据。实时目录有效期 10 分钟，进行中的请求合并。返回值带 `source: "live" | "local"` 与 `fetchedAt`，供界面与验收区分。
- 目录经 workspace-config topic 的可选字段 `codexModels` 下发：订阅种子先用缓存，取到后由 gateway 以 `{...state, codexModels}` 重新发布。gateway 是重新发布的唯一调用方，目录模块不持有订阅状态。
- stderr 可能含本机配置与路径，不进入日志。

验证：`tests/codex-model-catalog.test.ts` 用假入口覆盖实时、兜底、双失败、缓存与并发。

## 附件跨引擎迁移（2026-12-03）

范围是现有会话全部附件的迁移、原件可达与恢复，不承诺所有模型具有相同的多模态理解能力。图片通过 Codex image/input_image 输入；PDF、视频、音频和其他文件保留原件及类型，协议没有原生入口或目标模型能力未验收时使用显式文件引用和已有提取文本，由 Codex 工具读取，不能标为已解析、不能静默删除。资源链接保留原始 URI，工具引用保留名称；assistant 推理签名不跨供应商伪造。

单一事实仍是 SessionStore 中的消息/附件与 artifact URI。请求投影不回写历史。Host 收到手机附件后继续使用既有上传、admission、持久化链路；Codex 只能读取目标 Host 已持久化的原件/派生路径，不能使用手机文件系统路径。图片当前轮与历史分别映射 UserInput.image 和 ResponseItem.input_image；工具结果图片保留为 function_call_output 的图片内容，不改变其角色。未知块/缺失原件在新 Codex turn 前报错。

Model.requestCapabilities 新增可选 attachmentReferences：表示适配器接受附件原件引用，不表示 PDF/视频/音频原生推理能力。未声明的模型沿用原 capability 规则。媒体路径投影为不支持原生的媒体生成明确引用（含类型、路径和未自动解析说明），保留源 URI；图片原生输入保留，预算淘汰历史图片时仍保留原件引用。非媒体文件的 data URL 不得作为普通文本送给模型。二进制附件需写入现有 artifact owner，派生文件缓存可删除后重建，文件扩展名受控，不使用附件显示名构造落盘路径。

```mermaid
sequenceDiagram
 participant Client as 桌面 continuous / 手机 replayable
 participant Owner as Host + CommandInbox
 participant Store as SessionStore + ArtifactStore
 participant Adapter as 引擎请求投影
 participant Codex as 内置 Codex
 Client->>Owner: 附件上传 + 会话输入(identity/session/idempotency key)
 Owner->>Store: 原件持久化后追加消息
 Store-->>Adapter: 同一消息 + durable URI
 Adapter->>Store: 校验/重建目标 Host 派生路径
 Adapter->>Codex: 原角色历史 + 图片输入/显式文件引用
 Codex-->>Owner: 文本/工具/审批事件
 Owner->>Store: 现有顺序持久化
 Store-->>Client: 连续事件或 snapshot + gap repair
 Note over Store,Adapter: 切换/冷恢复重新投影，不创建第二份历史或队列
```

验收：CLI 覆盖当前/历史/工具结果图片、混合文件类型、缺原件、取消、无角色提升、原消息不变；artifact store 覆盖音频/通用文件重建及跨平台路径；真实模型识别图片内容、读取 PDF/视频/音频原件并在切回与冷恢复后继续；桌面与手机复用既有 runtime，分别验证 continuous 与 replayable 恢复。能力受限须报告真实结果，不能把保存文件视为已经理解其内容。

结构化导入同步扩展为 version 2：message/tool 可携带 attachments（mediaType、name、dataUrl），version 1 保持原文本/工具字段与摘要算法不变，拒绝 v1 附件。v2 原件先经已有 ArtifactStore 持久化再进入单次 MessageCommitBundle；同 batch 重试复用既有 message/tool 的 file part URI，摘要冲突不得重写原件。所有附件留在原 message/tool 下，工具返回不能变成用户消息。App 注入当前会话 artifact owner，入口仍持有同一 idle lease；写失败不提交消息，CAS 冲突不生成半批消息。

v2 附件输入只接受与 mediaType 一致的 base64 dataUrl，不接受外部路径或其他会话的 artifact URI；原件由本会话 ArtifactStore 创建。单件沿用 20MiB，单批 base64 媒体沿用 40MiB 聚合上限，单条最多 32 个附件。确定性 file part ID 与 batch SHA 记录在该批 metadata；同批重试先核对 SHA 并读取旧原件，缺失/冲突直接失败，不重复落盘。v1 不增加默认附件字段，确保旧批次 canonical SHA 不改变。

v2 沿用现有消息角色能力：用户附件挂 user file part；模型产生的附件挂所属 completed tool 的 attachments 与 modelContentLayout。assistant 顶层附件与 error tool 附件当前没有等价运行时语义，入口明确拒绝，调用方必须提供原始 completed 工具归属，不能伪造用户消息或悄悄接受后丢失。旧缺失原件不能恢复成成功的标签历史：有 durable URI 的原件恢复失败必须报错。

CX01 附件/审批/两次冷启动真实验收继续采用用例原声明的 480000ms；WDIO 外层按同一精确 spec 登记预算，默认用例仍为 120000ms。该调整只修正测试框架提前取消，不修改产品超时、重试或同步状态。

派生文件不是事实源：ensure 必须核对 durable 原件，缓存被工具或外部进程改写后从原件原子重建；即使缓存还在，durable 原件缺失也报错。不得只按路径存在就认定引用与原始附件一致。

## 活动引擎与原生模型门禁

手机验收确认：已有会话的 executionEngine=codex 时，原生 Provider 失效不应阻断 Codex。UI 提交冻结读取同一 snapshot 的 executionEngine 与 inactive native selection，Codex 不使用原生 Registry 可用性、套餐推荐或 Highspeed 门禁。发送仍经过原 session 的 config barrier / admission，不制造第二份引擎状态。Core 不把 Codex 输入携带的 inactive native selection 写回或发布成一次原生模型切换；切回焚诀后仍按原规则校验原生模型。已有原生选择只是保留数据，不伪造可用 Provider。首次任务/无原生种子的新建流程本次不扩展。

Host/旧协议 preflight 读取 runtime 当前引擎，只对 Codex 忽略 ZCODE_RUNTIME_MODEL_UNAVAILABLE 类型的 inactive 原生恢复告警与原生目录门禁；损坏历史等其他 restoreWarning 继续拒绝。切回 Native 立即恢复原生校验，不能通过 Codex 绕过其他权限、owner/lease、队列和恢复约束。

回归：CLI 同时验证 Codex 在空原生目录中接纳、corrupt 告警拒绝、切回 Native 拒绝失效模型、不写回 inactive Native Selection；桌面/手机真实交互在原生选择已失效时发送 Codex 图片，并验证重连/冷恢复。

V4 Host 转发不得以全局原生 Provider readiness 代替会话执行引擎准入：conversation command 经现有只读启动通道取得同一 CLI 后，由 CLI/Core 验证活动引擎；附件 begin/chunk/commit/abort 同样不依赖模型目录。原生模型不可用仍由 CLI preflight 在 ACK 前拒绝，旧原生启动 API 保持原 readiness 合同。连接 trusted carrier、workspace identity、session/lease 和附件校验不变，不新增引擎缓存或第二套 owner。

定向验收：CX01 支持显式 `FENJUE_E2E_CODEX_MEDIA_ONLY=1`，保留原完整审批路径，单独回放「原生首条图片 → Codex → 删除原生 Provider → 全进程冷恢复 → 真实图片续聊」。该模式只减少无关上游请求，不改变产品重试或测试断言。

Windows 原件探针仅可批准固定四份合成附件的 Get-FileHash 命令：命令字节、PowerShell argv、展示命令及 commandActions 必须一致；不接受额外参数、第二条命令、文件变更或持久化策略授权。该审批器仅属于独立验收脚本，产品仍走真实权限卡。

## 上下文预算（2026-12-04）

SessionStore 仍是历史事实源，Codex thread 是可丢弃的续接执行缓存。大工具文本超过 30,000 UTF-8 bytes 时，经已有 ToolArtifactStorePort 保存完整原文，模型只收到最多 2,000 字符的头尾预览和目标 Host 文件路径。历史工具输入同样受此预算约束；图片仍保留原角色，不转成 Base64 文本。原文落盘失败或没有可读取路径时保留全文，不能只截断而丢失原件。已有持久化历史不重写。新工具调用不再把 aggregatedOutput 重复放进 input，完整结果归 result/artifact 所有。

Codex 的 thread/tokenUsage/updated.modelContextWindow 是当前执行模型容量的来源，仅接受正的安全整数；未收到有效容量前使用 128,000 tokens 的保守值。Runtime 在同一模型及 mode 内复用适配模型实例，使已观测容量参与下一轮 preflight；换模型、换 mode 或冷恢复重新观测，不能继承其它模型的容量。usage 的 last 与 total 不混用，也不以累计消耗推算窗口。

```text
Codex 工具完成 → adapter 保存完整 artifact → 有界结果事件 → 既有持久化/双端投影
下一轮 → 同一 Runtime 模型容量 → preflight/压缩 → 配置与历史水位校验
         → 续接已有 Codex thread（thread/resume）或新建 thread（thread/start + inject_items）
```

验收：超大 lint/Base64 文本的完整 artifact 可读取、预览有界、历史原文不变；重复问答保持调用/结果配对；未知/非法容量保守回退，合法容量在下一轮生效；取消和审批顺序沿用原合同。Desktop continuous 与手机 replayable 使用相同的既有事件和快照，不新增链路状态。

## 连续对话线程续接

压缩摘要请求独立使用临时 Codex thread，不读取或写入主会话绑定。Compact 先剥离摘要范围内的历史媒体 payload，并将附件变为明确描述；不得把无本地路径的 `zcode-artifact://` file/video block 交给 Codex，也不得在错误恢复中重读工作区文件。compact adapter 声明 stream-only；stream 失败保留原始错误，不尝试必然不可用的 generateText fallback。Codex 明确报告 remote compact/context-window overflow 时映射为共享 `ModelContextExceeded`，由 Core compact 重选旧轮次；其他失败不做超窗重试。主会话成功提交 clean 水位时记录最近的 compact boundary ID；下一轮若历史前缀仍匹配，优先按水位仅补入新增消息；只有新的明确压缩边界且旧水位不匹配时，才补入摘要及保留段一次。相同边界下的任意历史改写仍须保护性重建；旧格式无边界 ID 且无法匹配前缀时安全回退 fresh，不伪造已同步状态。

主用户回合每轮仍使用独立 App Server 进程，线程连续性由会话级 `runtime/engine_thread_binding` entry 与 Codex `thread/resume` 承载，不再每轮无条件 `thread/start`。Runtime 是该 entry 的唯一所有者；Codex 适配器只通过私有 port 读取候选并上报本轮 thread，不直接访问 SessionStore。

绑定包含 clean/dirty 状态、Codex threadId、配置指纹（工作区、mode、Codex 运行入口/CODEX_HOME、历史投影版本）与已覆盖历史水位。只有 clean、配置一致且当前历史前缀匹配时才尝试 `thread/resume({ threadId, model, excludeTurns: true })`；恢复后先写 dirty，再补入水位之后、当前输入之前的新增历史。在 `turn/start` 前，只有 Codex 明确报告该 thread 的 rollout 不存在，或恢复响应的一致性检查失败，才沿用 `thread/start + inject_items`。若线程被其他客户端占用，保留 clean 绑定和水位，通过既有回合失败事件提示释放后重试。其他恢复异常也保留绑定及水位，并报告本轮失败；`turn/start` 接受后的任何失败或取消不自动重试。只有回合成功且 canonical 消息/终态落盘后才写 clean；dirty 绑定冷恢复后丢弃。goal completion verification 的 ephemeral thread、DSH、fork/duplicate 子会话不复用该绑定。

验收：连续两轮同一 threadId 且第二轮不重复 `inject_items`；冷重启恢复 clean 绑定可 `thread/resume`；compact 使用显式 `compactBoundary` 将摘要和保留段投影为增量补入原 thread，普通历史改写、导入/rewind、mode/运行入口变化、已确认 rollout 缺失仍回退 fresh；验证另一个进程持有写入权时无新线程，释放后重试命中原 threadId；`turn/start` 后失败不重复执行；切换离开 Codex 后回到 Codex 按历史变化决定 fresh/续接。

## 回合提前结束与工具完成事件丢失（2026-12-08）

现象：Codex 引擎下模型只写一句「我准备做 X」就结束，任务没有推进；另有正常跑完的命令在会话里显示为「工具执行被中断」。

原因一：显式思考强度为 low 时，gpt-6-luna 常只输出计划、不调用工具，Codex 随即按正常完成结束回合（近两天 low 档 179 轮中 98 轮无工具调用；同一历史重放 low 0/8、medium 3/3 调用工具）。当时的适配器把 low 提升为 medium 传入 `turn/start.effort`，其余档位原样传递，缺省仍不传。

原因二：Codex 可能把工具条目的 `item/completed` 排在 `turn/completed` 之后（实测晚约 50 ms），适配器收到终态即结束并关闭副本，结果丢失。现在终态后对已开始未结算的条目最多再等一秒。

排除项：不是上下文压缩截断（压缩发生在切换到 Codex 之前）；历史注入改成文本说明没有收益（gpt-6-luna low 仍 0/3，gpt-6.2-sol 3/3 → 2/3），故不改历史投影。

```text
Codex turn/completed(completed) → 收齐已开始条目的完成事件（≤1s）→ text_end → finish(stop)
```

验收：`packages/bootstrap/tests/codex-engine.test.ts` 覆盖档位映射、终态后到达的完成事件、永不完成的条目仍能结束。旧版显示 low、提交 medium 的行为已由下文「思考强度与模型目录」替代。

### 切回原生模型

目标会话以当前 Registry 验证原生完整选型。选型失效时，当前 Codex 配置可继续执行；切回必须先补选。原生选型、引擎配置和切换命令事实在同一事务提交。Runtime 在持有 idle-only lease 时校验及应用选型，客户端从权威投影读取已提交配置。原生选型失效不会阻止 Codex 模型和档位调整。

冷恢复后原生绑定为空时，通过 V4 `switchExecutionEngine` 更新 Codex 模型和档位。下一次发送前，权威快照和 SQLite 引擎条目应已记录新配置，原生选型条目应保留。工作区或权限配置变化使旧线程绑定失效时，下一轮应新建 thread 并使用新模型；未变化且历史匹配的绑定按上文「连续对话线程续接」恢复，`turn/start` 使用新档位。

验收时以真实 V4 请求提交补选，在服务端提交后丢弃首次 ACK。关闭旧 Server、Runtime 和 SQLite 连接，重建 Server 后原样重试同一 `commandId`，应返回原提交的引擎、Provider、模型和档位。冷订阅应恢复同一配置，重试不得再次写入配置或命令回执。

## 直接切回原生引擎（2026-12-12）

普通切回不显示恢复弹窗。Session Facade 在 Runtime lease 内依次验证当前绑定、持久记录、目标 Host 默认选择；均无效时按目标 Registry 顺序取第一个可见普通供应商的第一个可用模型，并按既有规则补齐默认档位。显式提交的选择仍严格校验。空目录返回 `engine.nativeSelectionRequired`，保留 Codex。准备前后校验、最终忙碌守卫、配置事务和幂等回执保持原合同。此规则替代前述要求用户手工补选的交互。

## 本机 Codex CLI 管理（第一阶段）

[管理方案](../../../../../documents/方案设计/焚诀Codex管理方案.md) 第一阶段。仅桌面本机提供设置入口。版本检查与目录刷新独立，均不改写安装、登录或会话选择。版本按实际入口查询，手动比较 npm latest 稳定版，预发布不提示降级。

```text
设置 → 本机 Host → 已有本机 CLI（无项目用管理进程）→ 版本查询 / 目录服务
目录服务 → Gateway → 各工作区配置 → 桌面 continuous / 手机 replayable
```

主动刷新合并同一实例在途读取，关联的本地 CLI 各自刷新。成功发布本次结果，保留其它配置。身份变化或不明时禁止沿用历史账号目录，旧请求不得回写。live 仅表示 model/list 成功。验收覆盖 A → B 连续发布、旧协议解析、离线、无项目、外部换号、跨窗口、远端隔离。设置候选用例 settings/general/manual-review/pending/codex-cli.test.ts，macOS 开发态验收范围见管理方案 §3.1。

## 独立运行时归档（第二阶段）

downloadCodexArchive 仅准备本机稳定版候选。只允许官方 npm 固定地址，拒绝重定向，使用固定 npm 公钥校验包名、平台版本和完整性摘要的签名。密钥轮换须先核实并更新信任配置。限定下载大小和时长，失败不得返回候选或切换运行时。验收见管理方案 §4.1。

## 本机运行时选择

桌面注入 bundle 时，开发覆盖优先，其后读取产品数据根中本平台最新已发布记录，无记录或回滚到内置时沿用随包版本。CLI 安装器独占选择记录写入，版本目录不可变。只接受已验签的官方平台归档，解包前检查路径、类型和大小，激活前验证版本及实时 model/list。管理查询以 managed 标明独立版本。详见管理方案 §4.2。

0.179.0 的 model/list 和 debug models 在可选档位中返回 persistent。当前执行协议尚未支持该档位，目录适配层只投影双方支持的交集。其他未知值和不支持的默认值仍拒绝，不修改执行策略。

## 桌面运行时操作

仅本机桌面 local attachment 允许通过 Task / Agent RPC 写入。设置检查到更高稳定版时可安装或升级，独立版可回滚到上一版本。开发覆盖和 PATH 均不提供写入。请求携带版本选择代次，安装另带已展示的目标版本。CLI 重查 latest、比较当前版本并拒绝过时代次。失败保留当前版本，成功重读版本和目录，跨窗口只发失效通知。

设置 → 本机 Host 单个管理 CLI → 验证代次和版本 → 独立安装器原子发布 → 设置重读 → 本机各工作区及其他窗口刷新目录

下载在连续 60 秒无数据或总计 30 分钟时中止，CLI 写请求预算 35 分钟。验收覆盖慢速持续传输、停滞、过期请求、本机升级回滚、远端拒绝。

官方归档优先使用 Range，单段 2 MiB，最多四段并发。首段返回 200 时只走原整包流，206 时逐段核对 Content-Range、总大小和字节数，按序计算整包摘要。拒绝错段、截断及中途回退 200。只在验签、整包校验及运行时探测都通过后切换。

### 桌面本机模型偏好

本机设置通过 useCodexModelPreferences 持有独立于 CLI 目录的自定义 ID、隐藏集合与可选默认 ID。同一桌面用户配置共享，不随 Codex 账号切换。SessionPane 只在本机桌面合并候选，远端和 Web 沿用原选择规则。官方同名项优先，自定义 ID 不声明能力或可用性。显式会话和草稿选择始终优先且保留原档位信息。无选择时使用可见默认项，再取可见的 gpt-6.1-sol、首个可见项。禁止手动隐藏最后一项，目录变化后全隐藏时阻止新切入，仍允许切回原生。恢复默认只清除默认覆盖。验收见管理方案 §4.4。

### 本机 Codex 账号

仅沿用本机桌面 manageCodex 权限。Host 将账号命令固定路由到本窗口管理 CLI，避免项目切换丢失授权。Codex 独占凭据，account.ts 持有一次短期 app-server 登录流程。只展示认证方式、ChatGPT 邮箱与 planType，未知套餐不推断。仅在未登录时允许浏览器登录，切换账号先退出再登录。退出影响共享该 Codex 配置的客户端，界面须确认。无订阅交易或密钥录入。

```mermaid
sequenceDiagram
  participant UI as 本机设置
  participant CLI as 管理 CLI
  participant A as Codex app-server
  UI->>CLI: account / login
  CLI->>A: account/read / account/login/start
  CLI-->>UI: 账号摘要或官方授权链接及操作 ID
  UI->>UI: 系统浏览器授权
  UI->>CLI: loginStatus 或 cancelLogin（匹配操作 ID）
  A-->>CLI: account/login/completed
  UI->>CLI: 重新查询账号，刷新本机模型
  UI-->>UI: 其他窗口仅接收失效信号
```

关闭页面取消未完成登录，最长等待五分钟，失败不重放写入。退出使用 account/logout，重新查询确认。登录及退出后丢弃旧身份目录再请求。验收覆盖未登录、取消、错 ID、异常链接、登录成功、套餐变化、退出和旧运行时失败。禁止把凭据、授权链接或账号信息写入日志或广播。

桌面 Main 的外链失败日志对官方认证域仅记录固定错误，不保留查询串或可能回显链接的系统错误。用包含模拟 state 的链接与异常验证。

### 思考强度与模型目录（替代上文 low 提升规则）

普通会话和目标验证共用适配器。会话选择是显式档位的唯一来源。未选时省略 effort，保留 Codex 配置优先级，目录默认仅用于展示。显式选择按原值提交，包含 low。新鲜实时目录确认该模型不支持时在启动回合前报错，不改写持久选择。目录未知、过期或仅有本地回退时交由 Codex 校验，不推断自定义模型能力。仍不开放 persistent。

Bridge 持有原目录，server-types 和 workspace-model-runtime 经 App 选项向执行器注入只读接口。缓存模型每次读取 optionSpecs 都使用当前可见目录。无已知档位时用内部 default 表示继承，不作为可提交值或界面候选。验收对照多档、无选择、目录变更、旧档位、未知模型和已有工具历史的实际 turn/start 请求。

### 配对桌面管理

设置默认选本机。仅列出已有配对桌面工作区连接，按设备 ID 选择，连接移除后保留离线目标，同设备重新注册只重读。控制端与目标端 Host 分别核对逻辑会话的配对目标和握手确认的 localDeviceId。仅 desktop-continuous 的 Task 专用方法 managePairedCodex(deviceId, params) 可转发版本、检查、目录、同步、安装和回滚。目标端复用 manageCodex 严格参数、版本代次和稳定版校验。账号、偏好、Agent 旁路、手机和普通远端均不开放。断线或撤销后不重放，不保证取消已受理的安装。旧端缺少方法时提示不支持，绝不改走本机。

验收覆盖不同版本、错设备、非法参数、重复提交、断开、重新绑定、撤销、旧端和本机回归。切换目标后旧结果不得覆盖新视图。

```mermaid
sequenceDiagram
  participant UI as 设置
  participant H as 控制端 Host
  participant T as 目标 Host
  participant C as 目标 CLI
  UI->>H: 指定设备与已绑定工作区服务
  H->>T: 校验连接目标后转发专用 Task 请求
  T->>C: 核对本机身份和操作范围后调用既有管理入口
  C-->>T: 返回目标端版本或目录
  T-->>H: 原路返回
  H-->>UI: 仅当前连接视图消费
```
