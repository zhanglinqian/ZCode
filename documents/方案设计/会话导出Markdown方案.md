# 会话导出 Markdown 方案

> 2026-12-12 起草，2026-12-13 实施。代码基准：分支 `macos-zcode-420-preview`（`b8a6d6b7`）；实施在分支 `feat/conversation-export-markdown`。仅桌面端；Web 与手机远控不显示入口。
>
> 本文是复审后的版本。首版方案有 10 处错误或遗漏，其中 5 处会让功能出错或不可用，已在 §9 逐条列出纠正依据。落盘方式在评审中改了三轮，最终为「分块直写下载目录、不弹窗、不设总量上限、文件名带会话 ID」，差异见 §9.1。文中行号对应上述基准。
>
> **实施状态（2026-12-13）**：第 1–4 步已实现并通过静态门禁与 E2E。E2E 暴露了首版方案的一处事实错误（§9 第 11 条）：Bash 大输出的完整内容**不进 artifact store**，走独立的运行时持久化文件，协议只把开头部分交给客户端。因此「工具大输出 = 真全量」对 Bash **不成立**，导出的是开头部分并明确标注——**这一条与 §1 的「全量不截断」决定不一致，是待用户裁决的未决项**，详见 §2.3 与 §10。
>
> **上线后缺陷（2026-12-13）**：mac 预览版 `4.0.42-a.4` 上，导出含大截图的会话报 `export_chunk_failed: chunk_too_large`。根因是落盘攒片的切片上限没有扣掉缓冲区里已有的字节（§9 第 12 条），已修复并补 E2E 回归，随 mac 预览版 `4.0.42-a.5` 于 2026-12-13 上线（stable 未动）。
>
> **上线后缺陷（2026-12-13，第二处）**：导出成功 toast 的「在文件管理器中显示」实际会用默认应用**打开导出文件**，而不是打开所在目录。根因是它调用的 `openInFileManager` 对文件路径的语义就是「默认程序打开」（§9 第 13 条）。已改为新增只做「显示」的平台方法 `showItemInFileManager`，三端走 `shell.showItemInFolder`。随 mac 预览版 `4.0.42-a.6` 于 2026-12-13 上线（stable 未动）。

## 1. 目标与已确认的产品决定

在会话右键菜单加「导出为 Markdown」，把会话内容落成 `.md` 文件。

| 决定项 | 结论 |
| --- | --- |
| 入口 | 会话右键菜单；仅桌面端 |
| 内容 | 用户消息、助手正文、思考过程、工具调用、附件与图片、子代理内容；全量不截断 |
| 工具大输出 | 读 artifact 原件（真全量） |
| 运行中任务 | 允许导出，取点击时刻的快照 |
| 落盘位置 | **一律写系统「下载」目录**，不论文件大小 |
| 是否弹窗 | **不弹**。没有「另存为」对话框，没有确认步骤 |
| 文件大小 | **不设总量上限**。超过 50 MiB 也必须成功 |
| 文件名 | `<会话标题>-<会话 ID>.md`。会话 ID 全局唯一，从根上消除重名 |
| 同一会话重复导出 | 覆盖同一个文件（内容是更新后的全量） |
| 附件呈现 | 图片内嵌为 data URL；非图片附件只列清单行 |

## 2. 现状与关键事实

仓库里没有「会话 → Markdown」功能。最接近的是分享链路，但它做的是公开投影，与「完整」方向相反。

| 事实 | 依据 | 对方案的约束 |
| --- | --- | --- |
| 渲染层默认只持有最后 60 行 | `PROTOCOL_V4_LIMITS.snapshotTailWindowRows`，[core.ts](../../packages/shared/src/zcode-protocol-v4/core.ts) | 右键的任务可能没打开，导出不能读 UI 窗口 |
| 有按 sessionId 直取全量行的只读查询 | `v4/conversation/rowsRange`，每页 ≤200 行，带 `hasMore` 游标与 `atLogEpoch`/`atRevision` 水位；不要求已订阅 | 导出取数走这条；分享的 `loadAllRows` 是先例（[conversationShareService.ts](../../packages/services/src/conversation-share/conversationShareService.ts)） |
| 分享投影刻意丢弃子代理、hook、大输出 | [conversationSharePublicProjection.ts](../../packages/services/src/conversation-share/conversationSharePublicProjection.ts) 的 `retainedRows` 过滤与 `assertTerminalAndSafe` | 不能复用分享投影 |
| 子代理内容不内嵌，是独立 child session | `subagentRow.childSessionId` | 需递归读取 |
| 工具输出在投影层被截成首尾各 32 KiB | `buildToolOutput`，[projection-rows.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/projection-rows.ts)；`truncated.ref` 是占位符，从未实现 | 导出投影内容会丢中间部分 |
| 工具输出在执行器层**更早**被截过一次 | `resultBudget`：Bash 模型可见上限 30 000 字节；原件只在 `strategy: "artifact"` 时写入 artifact store | 只解决投影层截断拿不到原件 |
| **Bash 大输出不走 artifact store**（实施时由 E2E 发现，§9 第 11 条） | 执行适配器先把原始 stdout 持久化到独立文件，再把 `<persisted-output>` 包装（约 2 KB：路径 + 预览）作为输出交给执行器；执行器看到的是**未超限**的包装（会话库实测 `serialization.truncated=false, originalBytes=2234`），artifact store 从未被写入。面向用户的开头部分与全量文件路径在 `display`（`kind:"bash_output"`，[bash-output-display.ts](../../packages/shared/src/bash-output-display.ts)） | Bash 的「真全量」只在 `display.outputPath` 指向的本机文件里；协议明示「Bash 原始文件不会进入协议」 |
| 现有落盘通道上限 50 MiB，**不能沿用** | `MAX_SAVE_FILE_BYTES`，[desktopSaveFile.ts](../../packages/desktop/src/main/desktopSaveFile.ts)：整块字节一次跨进程发送，两边都要持有完整副本 | 该上限是给「另存一张图、一份文档」设的保护线；导出专门产出大文件，沿用会让功能在最该发挥作用的大会话上失效。必须改为分块写入 |
| 仓库已有大字节分块传输的范式 | 附件上传事务 `begin / chunk / commit / abort`，[attachmentUploadTransaction.ts](../../packages/ui/src/v4/attachmentUploadTransaction.ts)（384 KiB 一片）与接收端 [attachment-upload-registry.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/attachment-upload-registry.ts)；协议明文「禁止 full-data RPC」 | 导出写入照此形状设计；但接收端是攒齐再落盘，导出须改为边收边写 |
| 会话 ID 全局唯一 | `sess_<UUID>`，[shared.ts](../../apps/zcode-cli/packages/contracts/src/interfaces/shared.ts) | 文件名带会话 ID 即可消除重名，不需要重名兜底 |
| 仓库内没有取系统下载目录的先例 | `app.getPath("downloads")` 全仓零命中；现有无对话框导出（`exportLogs`）落在数据根内 | 属于新落点，需自行处理 E2E 定位 |
| 定位路径必须由 main 自己算 | [resourceManagerStorage.ts](../../packages/desktop/src/main/resourceManagerStorage.ts) `isPathInsideStorageRoots` 的注释：防止 renderer 传任意路径让系统文件管理器打开 | 新方法只接受字节与文件名，目录由 main 决定 |
| Web 端同样有 `saveFile`，但 `canOpenLocalFiles` 为 `false` | [web/src/platform/index.ts](../../packages/web/src/platform/index.ts) | 「仅桌面端」不能用 `saveFile` 判定 |
| `ui`、`desktop`、`zcode-cli` 模块均 `managed: false` | [architecture-policy.yaml](../../architecture-policy.yaml) | 新文件触发 `unmanaged-new-file`，需登记例外 |

### 2.1 工具输出的两道截断闸

```text
工具执行
  │
  ▼ resultBudget（执行器层）                     原件去向
  ├─ 未超限 ──────────────────────────────────> 完整 content 进事件
  ├─ 超限 + strategy:"artifact" + 落盘成功 ───> 预览进事件；完整内容 → artifact store
  ├─ 超限 + strategy:"artifact" + 落盘失败 ───> 截断 content 进事件；原件丢弃
  └─ 超限 + strategy:"truncate" ──────────────> 截断 content 进事件；原件丢弃
  │
  ▼ 事件 ToolCallResult（带 truncated / originalBytes / budgetStrategy / artifactPath）
  │
  ▼ buildToolOutput（投影层）                   行上可见
  └─ content > 64 KiB 时再截成 head+tail，带占位 ref
```

**Bash 是这条链上的例外**（下图），不走「超限 → artifact store」那一行：

```text
Bash 输出 > 30 000 字节
  │
  ▼ 执行适配器：原始 stdout 持久化到 tmpdir()/zcode-bash-*/<sessionId>/<toolCallId>-stdout.log
  │
  ├─ output.text       = <persisted-output> 包装（约 2 KB，给模型看）→ 未超限 → 不进 artifact store
  └─ output.display    = { kind:"bash_output", output:<开头 30 000 字符>, truncated:true, outputPath }
                                                                     ↑ 给用户看的；协议只带这一部分
```

启用 artifact 策略的工具：Bash、grep、glob、webfetch、node-repl、MCP、Agent、task-output 等。使用 truncate 策略的工具（如 Read）原件不保留。其中 Bash 的完整输出按上面的例外走独立文件。

### 2.2 截断事实在持久化链路上的三个断点

这是本方案最容易想当然的地方，逐环核实如下。

**运行中的会话**：`emitToolCallResult`（[events.ts](../../apps/zcode-cli/packages/core/src/tool/executor/events.ts)）把 `truncated`、`originalBytes`、`returnedBytes`、`budgetStrategy`、`artifactPath` 写进 `ToolCallResult` 事件的 `result`。

**落库**：`completedToolPartMetadata`（[tool-part-metadata.ts](../../apps/zcode-cli/packages/core/src/runtime/methods/tool-part-metadata.ts)）把同一组字段写进工具 `part` 的 `metadata.serialization`。校验 schema 是 `toolResultSerializationMetadataSchema`（[tool-result-metadata.ts](../../apps/zcode-cli/packages/contracts/src/tools/tool-result-metadata.ts)），**`.strict()`**。

**冷恢复**：`synthesizeToolPart`（[transcript-hydration.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/transcript-hydration.ts)）读出了 `persistedMetadata`，但合成 `ToolCallResult` 时成功与失败两个分支都**只带回 `display`**，`serialization` 整体没有带回。

**投影**：`buildToolOutput` 只取 `content` 与 `display`。

| 环节 | 原件定位键 | 截断标志 |
| --- | --- | --- |
| 执行器 → 运行时事件 | ✗（`artifact.uri` 在 `serializeOutput` 内被折叠进 `artifactPath`） | ✓ |
| 写入 `part.metadata.serialization` | ✗（同上，只存了 `artifactPath`） | ✓ |
| 冷恢复合成事件 | ✗ | **✗ 丢失** |
| 投影行 | ✗ | 仅当 content > 64 KiB |

结论：原件定位键**从未被持久化**；截断标志虽落库，但**重启后读不回来**。不补这两个断点，「真全量」只对本次开机以来产生的工具调用有效。

### 2.3 「真全量」的如实边界

以下情况**拿不到原件**，只能导出已截断内容并明确标注：

1. 使用 `truncate` 策略的工具（Read 等）——原件在执行时即丢弃。
2. artifact 落盘失败的那次调用——执行器回退到截断路径（`tryWriteToolArtifact` 的 catch 分支）。
3. **本功能上线前产生的旧会话**——`part.metadata.serialization` 里没有原件定位键，无法补。
4. **Bash 的大输出**（实施时发现，见 §2.1 的例外图）——完整内容不在 artifact store，而在 `display.outputPath` 指向的本机临时文件里；协议只把开头 30 000 字符交给客户端。导出取 `display.output`（用户在界面看到的那一份），并在输出之前写明「以下只是开头部分」与全量文件路径。该文件位于系统临时目录，**重启后是否仍在取决于系统清理策略，无法保证**。

产物目录 `cli/artifacts/<sessionId>/` 属于会话数据，随会话删除一并清除（`SESSION_DIRECTORY_ROOTS`，[session-data-files/index.ts](../../apps/zcode-cli/packages/adapters/src/storage/session-data-files/index.ts)）。例外：删除时带 `retained` 列表（被其他会话分享引用）会保留对应产物文件。即：会话在，原件在。

## 3. 设计

### 3.1 状态与所有权

| 状态 | 唯一所有者 | 说明 |
| --- | --- | --- |
| 工具结果是否被截断、原始字节数、原件定位键 | 工具 `part` 的 `metadata.serialization` | 事实源；事件与投影行是它的派生 |
| 会话行 | CLI `ProductProjection` | 导出器只读，不下发任何命令 |
| artifact 字节 | CLI `NodeToolArtifactStore` | 只能经 CLI 授权后分块读 |
| 导出进度 | Renderer 内存中的一次性任务 | 不持久化 |
| 落盘文件 | Desktop Main | Renderer 只提供字节与建议文件名 |

导出全程**只读**：不订阅、不改会话、不建第二条写入路径。

### 3.2 取数时序

```text
用户点「导出为 Markdown」
  │
  ▼ Renderer
  acquireWorkspaceConnection(scope) ──────────── 与 pane 共用同一连接（引用计数）
  │
  ▼ exportFileBegin(fileName) ────────────────────────── 新增平台方法
  │     main 取 app.getPath("downloads")、建临时文件，返回写入句柄
  │
  ▼ rowsRange(sessionId) 游标翻页到顶
  │    每页校验 atLogEpoch / atRevision 与首页一致，不一致整批重试一次，再失败则报错
  │
  ▼ 按轮遍历行，边渲染边写 ────────────────────────────── 不在内存里攒整份结果
  │  ├─ 普通行：渲染成文本片段 → 攒进输出缓冲
  │  ├─ toolCall 且终态、截断、带原件定位键
  │  │     └─ toolOutputRead(…) 每取回一块就写一块（大原件不整体进内存）◄── 新增查询
  │  ├─ subagent 行
  │  │     └─ 按 parentToolCallId 配对 → rowsRange(childSessionId) 递归（同一连接）
  │  └─ userInput.attachments 中的图片
  │        └─ attachmentReadRange 分块读 → data URL
  │
  │  缓冲达到一片（384 KiB）就调 exportFileChunk ───────── 新增平台方法，串行等待上一片
  │
  ▼ exportFileCommit ─────────────────────────────────── 新增平台方法
  │     main 把临时文件 rename 为 <标题>-<会话 ID>.md
  │
  ▼ release 连接；toast 结果（带「在文件管理器中显示」）

任一步失败或用户关闭窗口 → exportFileAbort：main 删除临时文件，下载目录不留半份文件。
```

### 3.3 各类行的导出规则

逐 kind `switch`，**不带 `default`**：协议新增行类型时编译失败，强制显式决定（照 [conversationSharePublicProjection.ts](../../packages/services/src/conversation-share/conversationSharePublicProjection.ts) `projectRow` 的闸门写法）。

| 行类型 | 导出方式 |
| --- | --- |
| `userInput` | `## 用户` + 正文；附件列清单行；`origin` 非 `realUser` 时注明来源；`epilogueStart` 之后的引擎附加文本照常导出 |
| `assistantText` | `## 助手` + 正文原样（Markdown 不转义）；`state` 为 `interrupted`/`failed` 时标注 |
| `reasoning` | `<details><summary>思考过程</summary>` 折叠块 |
| `toolCall` | 见下 |
| `subagent` | 见下 |
| `turnHeader` | 不单独成节；耗时、token、文件变更统计写进所属轮的小字 |
| `timelineMarker` | `compact`、`modelChange`、`goalVerify`、`forkNotice`、`worktreeCreated` 写成一行引用；`goalSet`/`forkCreated`/`retryNotice`/`checkpointRestored` 写成简短说明 |
| `hookInvocation` | 折叠的简表（事件名、状态、耗时、各执行的 outcome） |
| `artifact` | 产物名、类型、大小、sha256 清单行 |
| `unreadable` | **不静默丢弃**，原位写「此行当前版本无法读取（类型：sourceKind）」 |

**`toolCall` 的导出规则：**

| 行状态 | 处理 |
| --- | --- |
| 终态，未截断 | 名称 + 入参 + 完整输出 |
| 终态，截断，带原件定位键 | 名称 + 入参 + **分块拉回的原件** |
| 终态，截断，无原件定位键 | 名称 + 入参 + 已有输出 + 「⚠ 工具输出已被截断，原始 N 字节，原件不可恢复」 |
| `running`/`pendingApproval`/`inputStreaming` | 标「进行中」+ 当时的输出预览；**不触发原件取回**（终态才落盘） |
| `error`/`cancelled` | 名称 + 入参 + 错误信息，标注状态 |

`file_diff` 类 display 额外输出为 diff 代码块；`cua`、`node_repl_images` 的内嵌截图按图片处理。

**`subagent` 的导出规则：**

必须**按 `parentToolCallId` 精确配对**到 Agent 工具行，不能按出现顺序拼。原因见 [conversationAssistantWorkItems.ts](../../packages/ui/src/v4/conversationAssistantWorkItems.ts) 的注释：并发 Agent 时按 FIFO 配对会把一个子代理的标题和另一个的 `childSessionId` 拼在一起（已发生过的真实缺陷）。缺少 `parentToolCallId` 的历史行才走「同轮唯一剩余一对」的兼容。

配对后在 Agent 工具行下方以更深一级标题嵌入 child session 的完整内容。递归深度上限 8、子会话总数上限 200，进入前记录已访问的 `childSessionId` 防环。超限时在对应位置写明「子代理内容已省略」及原因，不静默截断。

子会话与父会话同 workspace（沿用 `workspacePath`/`workspaceIdentity`/`remoteSessionId`），复用同一连接。

### 3.4 Markdown 结构

```markdown
# <会话标题>

> 导出时间：… · 工作区：… · 会话 ID：…

## 第 1 轮

### 用户
…

### 助手
…

<details><summary>思考过程（12s）</summary>
…
</details>

### 工具调用：Bash
**入参**
```json
{ "command": "…" }
```
**输出**
```text
…
```

### 子代理：explore
#### 用户
…
#### 助手
…
```

标题层级：会话 `#`，轮 `##`，角色 `###`，子代理内降一级（`####` 起），更深的递归继续降级；超过六级后改用加粗文本。

代码块围栏长度取「内容中最长连续反引线 + 1」，避免用户内容提前闭合代码块。

## 4. 实施步骤

分四步，每步可独立验证。前一步不通不做后一步。

### 第 1 步（CLI）：把「原件在哪」持久化，并提供分块读查询

**1a. 执行器带出 artifact uri。**

`ToolResultSerialization`（[types.ts](../../apps/zcode-cli/packages/core/src/tool/types.ts)）只有 `artifactPath`。而 `artifact.uri`（`zcode-artifact://<sessionId>/<artifactId>`）是 store 唯一稳定的寻址键，在 `serializeOutput` 内部被折叠掉了：`resolvedArtifactPath = artifact?.path ?? artifact?.uri ?? artifactPath`。

- `ToolResultSerialization` 增加可选 `artifactUri`，仅在 store 落盘成功时赋值。
- `emitToolCallResult` 把它写进 `result.artifactUri`；`ToolResultPayload` 增加对应可选字段。

不能用 `artifactPath` 当定位键，两个原因：它的第三回落值来自工具输出对象里的 `persistedOutputPath` 等键，与 artifact store 无关；前两回是磁盘绝对路径，在 SSH/WSL/Docker 工作区下指向远端机器，数据根迁移后也失效。

**1b. 元数据 schema 接受新字段。**

`toolResultSerializationMetadataSchema` 是 `.strict()`：不改 schema 就写入 `artifactUri`，整个 `serialization` 会被判无效——`parseCompletedToolPartMetadata` 返回 `undefined`，连 `display` 一起丢。该文件注释里记录过同类事故。

- schema 增加 `artifactUri: z.string().min(1).optional()`。
- `completedToolPartMetadata`（写入点）把它写进 `serialization`。
- 旧数据没有该键，可选字段放行，**无需迁移**。

**1c. 冷恢复带回 `serialization`。**

`synthesizeToolPart` 的成功与失败两个分支，把 `persistedMetadata.serialization` 合成回 `ToolCallResult.result` 的对应字段。不改这里，重启后的会话仍然拿不到截断标志和定位键。

**1d. 投影行携带截断事实。**

- [toolDisplay.ts](../../packages/shared/src/zcode-protocol-v4/toolDisplay.ts) 的 `toolOutputSchema.truncated` 增加可选 `originalBytes`、`artifactUri`。
- `buildToolOutput` 改为：只要事件 payload 的 `result.truncated === true` 就产出 `truncated` 节点（`totalBytes` 取 `result.originalBytes`）。原因：上游截断后 `content` 可能只有 30 KB，现有 64 KiB 判据根本不触发。
- 两个调用点分别处理：
  - [product-projection.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts) `onToolCallResult`：透传。
  - 同文件 `applyBackgroundTaskNotificationBlock`：只传 `{success, content}`，没有截断事实；该路径输出本身是有界摘要，**不产出 `truncated`**，加注释说明。

**1e. artifact store 支持分块读。**

现有 `readArtifactFile` 整文件读入内存，不能用于大输出。`NodeToolArtifactStore` 增加 `readToolResultArtifactRange({uri, offset, limit})`：仍走「`parseArtifactUri` → 会话目录 → 按 artifactId 匹配文件名」的既有寻址，改用 `open` + `read` 定位读取。port 接口加可选方法声明。

**1f. 新增只读查询 `v4/conversation/toolOutputRead`。**

逐层照 `conversationWorkflowRunArtifactRead` 接线（注释写明「逐字照 attachmentRead、≤512 KiB 一块」的同族模板）：

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 协议 | [transport.ts](../../packages/shared/src/zcode-protocol-v4/transport.ts) | `V4_METHODS` 加方法名；params `{workspace, sessionId, toolCallId, offset, limit ≤ attachmentChunkMaxBytes}`；result `{dataBase64, contentType, totalBytes, nextOffset}` |
| 分发 | [server.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts) | 加 `case` |
| 网关 | [v4-gateway.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts) | 新 handler |

**授权纪律：**

- renderer 只传 `toolCallId`，**不传任何路径或 uri**。定位键由 CLI 从该会话权威投影的工具行上读取。
- 查找工具行必须用 `publisher.getSnapshot().rows`（**全量行**），不能用 `getWireSnapshot()` 的窗口。现有附件授权 `resolveReadableMediaAttachment` 用的是 `.rows.window.find(...)`，那是尾部窗口；照抄只能命中最近 60 行。`getWireSnapshot` 的注释已写明：投影内部快照保持全量，截断只发生在打帧边界。
- `toolCallId` 不在本会话、行上无定位键、store 中找不到文件，统一返回结构化 not found，不区分原因。
- `offset` 越界返回空块 + `nextOffset: null`，与读到尾同形态。

**CLI 回归测试**：追加到既有 `bootstrap/tests/v4-gateway.test.ts` 与 `adapters/tests/tool-artifact-store.test.ts`，覆盖：冷恢复后行上仍带截断事实、`.strict()` schema 对新旧数据的接受情况、授权拒绝、越界 offset、分块拼接。

### 第 2 步（services + UI transport）：透传新查询

| 文件 | 改动 |
| --- | --- |
| [zcodeAgent.ts](../../packages/services/src/zcode-agent/zcodeAgent.ts) | 参数类型 + 接口方法 `conversationToolOutputReadV4` |
| [zcodeAgentService.ts](../../packages/services/src/zcode-agent/zcodeAgentService.ts) | `getReadOnlyClient` + `client.request`，照 `conversationWorkflowRunArtifactReadV4` |
| [zcodeAgentConnectionScope.ts](../../packages/services/src/zcode-agent/zcodeAgentConnectionScope.ts) | `withTrustedConnection` 包装 |
| [workspaceConnectionRegistry.ts](../../packages/ui/src/v4/workspaceConnectionRegistry.ts) | `WorkspaceConnectionAgentService` 的 Pick 列表加方法名 |
| [transport.ts](../../packages/ui/src/v4/transport.ts)（ui） | `ConversationTransport` 接口加方法 |
| [agentConversationTransport.ts](../../packages/ui/src/v4/agentConversationTransport.ts) | 实现，照 `rowsRange` |

### 第 3 步（UI）：导出器、菜单入口、落盘

**3a. 导出器**，新目录 `packages/ui/src/conversation-export/`：

| 文件 | 职责 |
| --- | --- |
| `collectConversationExport.ts` | 取数编排（非 React）。连接获取照 [pluginUiManagedPage.ts](../../packages/ui/src/plugin-ui/adapters/pluginUiManagedPage.ts)：`acquireWorkspaceConnection` → 用完 `release`。翻页一致性校验照 `loadAllRows` |
| `renderConversationMarkdown.ts` | 行 → Markdown，纯函数，规则见 §3.3、§3.4 |
| `exportFileName.ts` | 文件名清洗，照 [browserPageExport.ts](../../packages/ui/src/browser-use/browserPageExport.ts) 的 `browserExportFileName` 范式 |
| `saveConversationExport.ts` | 按字节数选择落盘通道；任务去重；toast 反馈 |

子代理配对逻辑从 `conversationAssistantWorkItems.ts` 的 `pairSubagentRows` 导出复用，不在导出器里另写（避免两处规则漂移）。

**3b. 菜单入口**（均为既有文件）：

| 文件 | 改动 |
| --- | --- |
| [TaskActionMenuContent.tsx](../../packages/ui/src/TaskActionMenuContent.tsx) | 新增可选 prop `onExportMarkdown?`，不传则不渲染。一处改动同时覆盖任务列表右键与标题栏下拉 |
| [TaskListItemContextMenu.tsx](../../packages/ui/src/TaskListItemContextMenu.tsx)、[TaskListItem.tsx](../../packages/ui/src/TaskListItem.tsx) | 接线 |
| [task-context-menu-content.tsx](../../packages/ui/src/project-sidebar/grouped/task-context-menu-content.tsx) | 分组侧栏是独立 JSX，单独加一项 |

**仅桌面端的判据**：`platform.canOpenLocalFiles`。桌面为 `true`，Web 与手机远控为 `false`，仓库内多处用它判定本机文件能力。

**3c. 落盘。**

- **不设总量上限，不弹窗**。走分块写入事务（见 3d），不调用 `saveFile`——它的 50 MiB 上限来自「整块一次跨进程发送」，不适用于导出。
- **边渲染边写**。渲染器按轮产出文本片段，攒到一片就发给 main，不在内存里攒整份 Markdown。单个工具原件很大时，每取回一块就写一块，不整体进内存。
- **文件名**：`<会话标题>-<会话 ID>.md`。会话 ID 形如 `sess_<UUID>`，全局唯一，所以不存在重名。同一会话重复导出会覆盖同一个文件，内容是当时的全量。〔副作用：用户若手动改过该文件，再导出会被覆盖〕
- **片大小 384 KiB**，与附件上传的 `ATTACHMENT_UPLOAD_CHUNK_BYTES` 同值。说明：协议的「每帧 ≤ 1 MiB」约束的是 CLI NDJSON、Channel/Socket 与手机中继三条链路，桌面「渲染进程 → 主进程」通信不在其列（`attachmentChunkMaxBytes` 在 `packages/desktop/src` 零命中）；取这个量级是设计选择，不是硬性规定。
- 每片的字节须是独立 `ArrayBuffer` 再过 IPC（`TextEncoder` 的结果可能是更大 buffer 的视图），写法照 [pluginUiDownloads.ts](../../packages/ui/src/plugin-ui/adapters/pluginUiDownloads.ts) 的 `toArrayBuffer`（该函数是模块私有，未导出）。
- 进度 toast：`variant: "info"` 配合 `progress`（`ToastProgress` 只在 notice 样式渲染）。
- 成功 toast：`variant: "success"`，带「在文件管理器中显示」动作。点击后打开**系统文件管理器**并定位到导出的文件（访达 / 资源管理器 / Linux 文件管理器），**不打开文件本身**。走新增的平台方法 `showItemInFileManager`（见 3e），不能复用 `openInFileManager`——后者对文件路径的语义是「默认程序打开」（§9 第 13 条）。
- 不能用 `default` variant：它只渲染文本，不渲染进度和按钮。
- **不自动弹出文件管理器**，只给 toast。`exportLogs` 写完会直接 `showItemInFolder`，但那是低频的诊断操作；会话导出可能连续做多次，每次都抢焦点会打扰。〔待确认：若希望写完即自动定位，改一行即可〕

**3d. 新增平台写入事务**（分块写入下载目录，形状照附件上传的 `begin / chunk / commit / abort`）。

四个方法：`exportFileBegin` / `exportFileChunk` / `exportFileCommit` / `exportFileAbort`。

**入参不接受路径**：下载目录由 main 用 `app.getPath("downloads")` 自取。依据 [resourceManagerStorage.ts](../../packages/desktop/src/main/resourceManagerStorage.ts) 的纪律——renderer 传来的路径不能成为系统操作的定位目标。

**3e. 新增平台方法「在文件管理器中显示文件」**（上线后缺陷修复，§9 第 13 条）。

`showItemInFileManager(path: string): Promise<{ success: boolean; error?: string }>`

| 项 | 规定 |
| --- | --- |
| 语义 | 打开系统文件管理器并**定位到该文件**，不用任何应用打开文件 |
| main 侧实现 | 路径非空 → `realpath`（失败则用规范化后的原路径）→ `stat` 确认存在且是普通文件 → `shell.showItemInFolder(path)` |
| 各平台效果（Electron 44.7.0 源码） | macOS：`NSWorkspace selectFile:inFileViewerRootedAtPath:`（`platform_util_mac.mm:90`），访达打开所在目录并选中；Windows：`SHOpenFolderAndSelectItems` 一族（`platform_util_win.cc:355`），资源管理器打开并选中；Linux（`platform_util_linux.cc:83`）：有 xdg-desktop-portal 走 `OpenDirectory`，否则有 `org.freedesktop.FileManager1` 走 `ShowItems`，两者都没有、文件打不开或 D-Bus 调用失败时**只打开父目录**。portal 规范对 `OpenDirectory` 的措辞是「possibly selecting it」——**Linux 上是否选中取决于文件管理器，不保证**，但任何分支都不会退化成「打开文件」 |
| 返回值的含义 | `success: true` 只表示**请求已发出**。`shell.showItemInFolder` 没有返回值，三端失败时都不向调用方报错（mac 只打 `LOG(WARNING)`，Windows COM 初始化失败直接 `return`，Linux 是异步 D-Bus），所以本方法**无法得知系统文件管理器是否真的打开**。`success: false` 只用于路径为空或文件不存在 |
| 为什么不复用 `openInFileManager` | 它对文件路径的语义是「默认程序打开」（`desktopMainIpcHelpers.ts` 的 `openPathInFileManager`：mac `open <文件>`，Win/Linux `shell.openPath`），且现有调用点里有两处传的就是文件并依赖这个语义（技能条目「打开文件」、未配置编辑器时的「前往配置」兜底）。改它的语义会破坏这两处 |
| 为什么不走 `openInEditor("finder" / "explorer", …)` | main 侧对这两个编辑器 id 的文件路径确实走 `shell.showItemInFolder`，但 `getSystemFileLocatorEditorId()` 在 Linux 上返回 `null`（[helpers.ts](../../packages/ui/src/workspace-file-tree/helpers.ts)），Linux 没有入口 |
| Web 端 | `success: false`，与 `openInFileManager` 的 Web 实现一致（导出入口本就仅桌面端） |
| 是否可选 | **可选**（`showItemInFileManager?(…)`），与它服务的 `exportFileBegin` 等四个导出事务方法一致：旧 preload 配新 renderer 时为 `undefined`。此时成功 toast **不渲染动作按钮**——不留一个点了没反应的按钮 |
| 登记点 | 8 个文件：`channels.ts`（渠道名 + 类型映射）、`platform.ts`、`globals.d.ts`、`preload/index.ts`、`desktopPlatform.ts`、`desktopMainIpcPlatform.ts`（handler）、`desktopMainIpcHelpers.ts`（辅助函数）、`packages/web/src/platform/index.ts` |

导出的取数、落盘与不自动弹出的规则不变。

main 侧实现要点：

| 环节 | 处理 |
| --- | --- |
| `begin` | 校验文件名并清洗（照 [workflowArtifactFile.ts](../../packages/desktop/src/main/workflowArtifactFile.ts) 的 `sanitizeFileName`：去路径分隔、非法字符、Windows 保留名）；取 `app.getPath("downloads")`，不存在则 `mkdir -p`；在下载目录建随机名临时文件并打开写入句柄；返回 `{ exportId }` |
| 事务登记 | `Map<exportId, { handle, tempPath, finalPath, receivedChunks, windowId }>`；绑定发起窗口，窗口销毁时自动中止 |
| `chunk` | 校验 `chunkIndex` 与 `receivedChunks`：相等则追加写入；小于则与已收片比较字节，相同即幂等成功，不同则报错；大于则拒绝（不允许乱序）。规则同 [attachment-upload-registry.ts](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/attachment-upload-registry.ts)。**边收边写文件**，不在内存里攒片 |
| 单片上限 | 校验解码后字节数 ≤ 片上限。这是**单片**上限，不是总量上限 |
| `commit` | 关闭句柄，把临时文件 `rename` 为最终文件名；返回 `{ path }` |
| `abort` | 关闭句柄并删除临时文件；对已结束的事务调用为 no-op |
| 失败清理 | 任一步出错或窗口关闭：删除临时文件，下载目录不留半份 `.md` |
| 超时兜底 | 事务超过 10 分钟没有新片则视为遗弃并清理，防止渲染进程崩溃后留下孤儿临时文件 |

与附件上传事务的**刻意差异**：接收端不攒片。附件上传攒齐是因为后续要整体交给 CLI；导出没有这个需要，攒片会让分块失去降低内存峰值的意义。

仓库内没有取下载目录的先例（`app.getPath("downloads")` 零命中），现有无对话框导出都落在数据根内。这是新的落点，E2E 定位需自行处理（见第 4 步）。

登记点共 7 处，**缺任何一处 UI 都静默失效或类型失配**。四个方法各占一条通道：

| 文件 | 改动 |
| --- | --- |
| [platform.ts](../../packages/shared/src/platform.ts) | 四个可选方法声明 |
| [channels.ts](../../packages/shared/src/channels.ts) | 四个通道名 + `request`/`response` 类型映射 |
| [globals.d.ts](../../packages/client/src/globals.d.ts) | `window.zcode` 类型 |
| [preload/index.ts](../../packages/desktop/src/preload/index.ts) | `ipcRenderer.invoke` |
| [desktopPlatform.ts](../../packages/desktop/src/renderer/src/desktopPlatform.ts) | 手工映射 |
| [desktopMainIpcPlatform.ts](../../packages/desktop/src/main/desktopMainIpcPlatform.ts) | handler 注册 |
| `packages/desktop/src/main/`（新文件） | 事务实现 |

**不加入**手机远控平台方法白名单（`webRemoteControlPlatformMethodSchema`），`createWebPlatform` 也不实现它。

**3e. i18n**：`zh-CN.ts`、`en-US.ts` 增加 `taskList.exportMarkdown*` 一组 key。其余 8 种语言经 `localeMessages.ts` 回退 en-US，无需改。

### 第 4 步：门禁、文档、验收

- **架构门禁**：在 `architecture-policy.yaml` 的 `exceptions` 追加**一条**条目，列出全部新文件（格式照 `browser-device-presets-export-unmanaged-new-files`）。不 adopt 整个目录。
- **E2E 先于实现**：`packages/desktop/test/e2e/conversation-session/task-management/conversation-session-export-markdown.test.ts` + case 夹具 + upstream 夹具。
  - 右键触发照 `openTrajectoryThroughTaskMenu`。
  - 落盘没有对话框可 mock。E2E 跑在隔离 HOME 下，Electron 的下载目录随之落在其中；照 [export-logs-jsonl-redaction.test.ts](../../packages/desktop/test/e2e/feedback/logs/export-logs-jsonl-redaction.test.ts) 用 `ZCODE_E2E_HOME_DIR` 定位，读出文件后断言内容。
  - 断言全流程没有出现对话框，且下载目录里新增了恰好一个 `.md`。
  - 同一会话导出两次：断言下载目录里仍只有一个文件（文件名带会话 ID），且内容为第二次的全量。
  - 中途失败（例如第 2 步取数报错）：断言下载目录没有残留的临时文件或半份 `.md`。
- **不新增 App 业务单测**（已退役）。

## 5. 关键文件清单

**修改（既有，30 个）**

CLI：`types.ts`（tool）、`events.ts`、`result-serialization.ts`、`session.events.ts`、`tool-result-metadata.ts`、`tool-part-metadata.ts`、`transcript-hydration.ts`、`tool-artifact-store.port.ts`、`storage/index.ts`、`projection-rows.ts`、`product-projection.ts`、`server.ts`、`v4-gateway.ts`

协议与 services：`toolDisplay.ts`、`transport.ts`(shared)、`zcodeAgent.ts`、`zcodeAgentService.ts`、`zcodeAgentConnectionScope.ts`

UI：`workspaceConnectionRegistry.ts`、`transport.ts`(ui)、`agentConversationTransport.ts`、`conversationAssistantWorkItems.ts`、`TaskActionMenuContent.tsx`、`TaskListItemContextMenu.tsx`、`TaskListItem.tsx`、`task-context-menu-content.tsx`、`zh-CN.ts`、`en-US.ts`

平台与桌面：`platform.ts`、`channels.ts`、`globals.d.ts`、`preload/index.ts`、`desktopPlatform.ts`、`desktopMainIpcPlatform.ts`

门禁：`architecture-policy.yaml`

**新增**

`packages/ui/src/conversation-export/` 下 4 个文件；`packages/desktop/src/main/exportFileTransaction.ts`（分块写入事务）；E2E spec + 2 个夹具。

**复用**

`rowsRange`、`attachmentReadRange`、`acquireWorkspaceConnection`、`loadAllRows` 的翻页校验逻辑、`pairSubagentRows`、`toast`/`updateToast`/`dismissToast`；`toArrayBuffer`、`browserExportFileName`、`exportLogs` 三者作为写法范式照抄（均为模块私有或不直接适用）。`shell.showItemInFolder` 的调用写法照 `exportLogs.ts` 与 `openInEditor.ts`。

**不复用** `openInFileManager`：首版方案把它列为成功 toast 的动作，但它对文件路径的语义是「默认程序打开」，不是「在文件管理器中显示」（§9 第 13 条）。

## 6. 验证

**每步门禁**

| 步骤 | 命令 |
| --- | --- |
| 1 | CLI 包类型检查；`v4-gateway.test.ts`、`tool-artifact-store.test.ts`；`pnpm typecheck`、`pnpm lint` |
| 2 | `pnpm typecheck`、`pnpm architecture:check --changed` |
| 3 | `pnpm lint`（Oxlint，重点看 `react/exhaustive-deps`、`react/rules-of-hooks`）、`pnpm typecheck`、`pnpm architecture:check --changed` |
| 4 | `pnpm --filter @zcode/desktop test:e2e -- --spec <新用例>` |

**端到端验收**（`pnpm dev:desktop`，逐条实际执行；未执行或环境受限如实说明）

| # | 场景 | 通过标准 |
| --- | --- | --- |
| 1 | 新会话，2 轮对话 + 一次带思考的回复 | 文件结构、标题层级、思考块折叠正确 |
| 2 | 让 Agent 跑一个输出 > 1 MB 的 Bash | Markdown 里是完整输出，首尾与原命令输出一致。**真全量的核心验收点** |
| 3 | 场景 2 之后**重启应用**，再导出同一会话 | 原件仍能取回。**验证冷恢复断点已补** |
| 4 | `Read` 一个超过上限的文件 | 标注「已被截断」，不假装完整 |
| 5 | 含子代理的任务，并发启动 2 个以上子代理 | 子代理内容嵌套、层级正确、标题与内容对应不错位 |
| 6 | 上传图片 + 一个非图片附件 | 图片可显示；非图片附件只有清单行 |
| 7 | **右键一个未打开的历史任务** | 导出成功（验证不依赖 UI 窗口） |
| 8 | 几百行的长会话，被截断的工具调用在 60 行之外 | 原件仍能取回（验证授权用全量行而非尾部窗口） |
| 9 | 任务运行中导出 | 成功；进行中的工具行有标注，不报错 |
| 10 | 普通大小导出，全程观察；导出成功后点 toast 的「在文件管理器中显示」 | **不出现任何对话框**；下载目录新增恰好一个 `<标题>-<会话 ID>.md`；点击动作后 `shell.showItemInFolder` **恰好调用一次**、参数是导出文件的完整路径，`shell.openPath` **零调用**（不用默认应用打开文件）；不自动弹出文件管理器 |
| 11 | 同一会话连续导出两次 | 下载目录仍只有一个该会话的文件；内容为第二次的全量；无临时文件残留 |
| 11b | **构造 > 50 MiB 导出**（多张大图内嵌 + 多个大工具原件） | **导出成功**，文件完整可打开；下载目录无残留；全程内存无明显失控。**取消总量上限后的核心验收点** |
| 11c | 导出进行到一半时让取数失败 | 报错；临时文件已清理；下载目录没有半份 `.md` |
| 11d | 导出进行中关闭窗口 | 下载目录没有遗留的临时文件 |
| 12 | Web 端、手机远控 | 右键菜单无导出项 |
| 13 | 分组侧栏视图右键 | 有导出项且可用 |
| 14 | 上线前产生的旧会话，含被截断工具调用 | 导出成功，标注截断与不可恢复，不报错 |
| 15 | SSH/WSL 远程工作区的会话 | 导出成功（验证定位键不是本机路径） |
| 16 | 含工具调用的会话冷恢复后，工具卡的 `display` 仍正常 | **回归点**：确认 `.strict()` schema 改动没有让既有 metadata 被判无效 |

**实测结果（2026-12-13）**

自动化 E2E：[conversation-session-export-markdown.test.ts](../../packages/desktop/test/e2e/conversation-session/task-management/conversation-session-export-markdown.test.ts)（真实 Electron + 回放的上游模型 + 真实 CLI）。**连续两次通过**（各约 5 秒）。到达通过之前共跑了八次，依次暴露并解决：Chromedriver 缓存空壳（环境）、Bash 大输出只导出 25 行（**产品缺陷**，§9 第 11 条）、断言范围误含入参（测试写错）、重复导出后未等完成（测试时序）、重命名输入框预填竞态（共享 helper 不清空预填内容，本用例改为先全选删除）。

| # | 状态 | 说明 |
| --- | --- | --- |
| 2 | **不通过** | 见 §9 第 11 条。E2E 里 Bash 输出 62 KB（800 行），导出的是开头 384 行 + 截断说明 + 全量路径；全量文件本身完整（E2E 同时读它并核对 800 行）。其余工具与 ≤ 30 KB 的 Bash 输出是完整的 |
| 10 | 通过（E2E） | 无对话框；下载目录恰好一个 `<清洗后标题>-<会话 ID>.md`；成功 toast 出现；标题里的 `:` `?` 与连续空白被清洗。**点击 toast 动作的断言是上线后补的**（§9 第 13 条）：原实现在 mac 上走子进程 `open <文件>`，`shell.showItemInFolder` 零次；改为 `showItemInFileManager` 后 `shell.showItemInFolder` 恰好一次且参数是导出文件、`shell.openPath` 零次（后者是 Win/Linux 分支的补充守卫——原实现在 mac 上不经过 `shell.openPath`，单看它守不住）。E2E 拦截了 `shell`，**访达是否真的弹出并选中没有验证** |
| 11 | 通过（E2E） | 第二次导出重写同一文件，目录里仍只有一个 `.md`，无 `.zcode-export.partial` 残留 |
| — | 通过（E2E，新增守卫） | 下载目录必须落在隔离 HOME 内（`ZCODE_DESKTOP_DOWNLOADS_DIR`），从主进程读 `app.getPath("downloads")` 断言；开发者真实 `~/Downloads` 的 mtime 在多次运行前后不变 |
| 6（图片内嵌部分） | 通过（E2E，上线后补） | 135 000 字节中文长正文之后粘贴 base64 后约 830 KB 的 PNG 再导出：导出成功、长正文逐字完整、图片 base64 与原件逐字一致、无临时文件残留。**同一用例在修复前的代码（= 线上 `4.0.42-a.4`）上失败**（导出失败、没有文件落盘），修复后通过——这是 §9 第 12 条的回归守卫。非图片附件清单、小图场景仍未执行 |
| 4、9、11c、11d、16 | 仅单元/行为级验证 | 导出器与写入事务的行为验证共 54 条（临时夹具，已删除）；**未在真实应用里执行** |
| 1、3、5、7、8、12、13、14、15 | **未执行** | 需要人工构造场景（子代理、远程工作区、Web/手机端等），本次未做 |
| 6（非图片附件清单、小图）、11b | **未执行** | 11b（> 50 MiB）未做；E2E 的大图用例只覆盖单张约 830 KB 的图，不等于验证了内存峰值 |

实施中还修了两个 E2E 之前没发现的缺陷：文件名按码元截断（纯中文超长标题 401 字节，Linux ext4 的 255 字节上限会 `ENAMETOOLONG`）→ 两侧改为按 UTF-8 字节 240 封顶；E2E 的下载目录未隔离（macOS 上 `downloads` 不跟随 `HOME`，实测 Electron 44.7.0）→ 新增 `ZCODE_DESKTOP_DOWNLOADS_DIR`。

## 7. 偏斜与发布

- 新查询是新增方法，**偏斜安全**：旧 CLI 返回 method-not-found。
- 导出器遇到 method-not-found 时**降级**为「导出已截断内容并标注」，不阻断导出。
- 新增均为可选字段，旧数据按缺失处理，无需迁移。
- 第 1b 是唯一的兼容性敏感点：`.strict()` schema 与写入必须**同批**改动。只改写入不改 schema，会让新写入的 `serialization` 整体失效。

## 8. 工作区注意事项

- 当前分支 `macos-zcode-420-preview` 有大量他人未提交改动，且与本方案重叠：`v4-gateway.ts`、`product-projection.ts`、`shared/.../command.ts`、`sqlite-session-store.ts`、`SessionPane.tsx`、两个 locale 文件。实施时**只追加、不重排、不格式化**这些文件的既有 hunk。
- `documents/` 不由 oxfmt 管辖，门禁基线本就是红的，勿批量格式化。
- 开工前建分支（不在当前分支直接改），先跑 `node scripts/check-workspace-freshness.mjs` 取基线。

## 9. 复审记录：首版方案的错误与纠正

首版未经逐条核实。以下 13 处在两轮复审、实施期的 E2E 与上线后的用户反馈中发现，保留此节是为了让实施者知道哪些地方容易想当然。

| # | 首版写法 | 问题 | 纠正 |
| --- | --- | --- | --- |
| 1 | 用行上的 `artifactPath` 定位原件 | 三回落值中第三回与 artifact store 无关；前两回是绝对路径，远程工作区下指向别的机器 | 新增 `artifactUri`，以 uri 为定位键（1a） |
| 2 | 「截断事实已随事件日志持久化，只是投影层丢弃」 | **错误**。会话库存的是 message/part 行；截断事实落在 `part.metadata.serialization`，冷恢复合成事件时整体没带回 | 补冷恢复两分支（1c），并新增验收场景 3 |
| 3 | 未提及元数据 schema | `toolResultSerializationMetadataSchema` 是 `.strict()`，不改 schema 直接写入会让整段 `serialization` 失效 | schema 与写入同批改（1b），新增回归场景 16 |
| 4 | 以 64 KiB 为是否产出 `truncated` 的判据 | 上游截断后 content 可能仅 30 KB，不触发 | 改以事件 payload 的 `result.truncated` 为准（1d） |
| 5 | 新查询「从权威投影找 toolCall 行」 | 未指明数据源；照现有附件授权抄会用尾部窗口，只能命中最近 60 行 | 明确用 `publisher.getSnapshot().rows`（1f） |
| 6 | 子代理「递归读 childSessionId」 | 未规定配对规则；按顺序拼会把标题和内容错位 | 复用 `pairSubagentRows`（§3.3） |
| 7 | 未提及运行中的工具行 | 运行中 `output.truncated` 不存在，原件尚未落盘 | 导出为「进行中」+ 预览，不触发取回（§3.3） |
| 8 | 以 `platform.saveFile` 是否存在判定桌面端 | Web 端也有 `saveFile` | 改用 `platform.canOpenLocalFiles`（3b） |
| 9 | 新平台方法「6 处登记点」 | 漏了 `channels.ts` 的类型映射 | 共 7 处（3d） |
| 10 | 「两处 `buildToolOutput` 调用点同步」 | 后台任务通知路径只传 `{success, content}` | 该路径不产出 `truncated`（1d） |
| 11 | §2.1 把 Bash 画成「超限 → 完整内容进 artifact store」，验收场景 2 把「Bash 输出 > 1 MB 导出完整」定为核心验收点 | **错误，且两轮复审都没发现**。Bash 的完整输出走独立的运行时持久化文件；执行器看到的是未超限的 `<persisted-output>` 包装，artifact store 从未被写入。实施时导出器只读 `output.text`，导出的是约 2 KB 的模型包装且没有任何截断说明——**看起来像完整输出**。只有 E2E 里「首尾标记 + 中间行数一条不少」的守卫抓到了它（实测 25 行，应为 800） | 导出器遵循协议：有 `display.kind==="bash_output"` 时取 `display.output`，`truncated` 时写明「开头部分」与全量路径（§2.3 第 4 条）。**验收场景 2 不通过**，Bash 的真全量需要新增读取 `outputPath` 的能力，待用户裁决（§10） |
| 12 | §9.1 第三轮的攒片设计：编排层让出的文本片「超过上限就按上限再切」，E2E 夹具里图片前只有几十字节 | **上线后才暴露**（预览版 `4.0.42-a.4`）：切片上限按**本片起点**算，没有扣掉缓冲区里已有的字节。缓冲里已攒 B 字节（B < 384 KiB，尚未 flush）时再来一个超过 384 KiB 的大片（图片 data URL），切出的第一片仍是满 384 KiB，合并后为 B + 384 KiB；**B > 128 KiB 即超过主进程 512 KiB 的单片上限**，整次导出失败（`export_chunk_failed: chunk_too_large`）。三段代码（编排层让出、渲染层再切、主进程校验）单独看都正确，错在衔接处的算术。用真实 `runConversationExport` 配合成输入复现（**不是**对线上那次失败会话的测量，线上会话只确认了两张截图 base64 后为 890 KB / 658 KB）：图前正文 100 000 字节 → `[493344, 393216, 124631]` 成功；131 000 字节 → `[524344]` 被拒；200 000 字节 → `[593344]`；300 000 字节 → `[693344]` | 切片上限改为 `EXPORT_FLUSH_BYTES - bufferedBytes`，合并块恒 ≤ 384 KiB。修复后同一组输入全部成功、最大块恒为 393216。E2E 补「135 000 字节中文长正文 + base64 后约 830 KB 的 PNG」场景（原代码在该输入上首块 528365 被拒）。**没守住的原因**：E2E 只有小图且图前内容很少，缓冲余量从未进入 128–384 KiB 区间；行为验证用的合成输入同样把图放在最前面。补用例时另踩一坑：夹具里的长正文不能是重复字符——CLI 的模型重复循环检测（`repetition-loop.ts`，4000 字符窗口 deflate 后压缩比 < 0.08 即判退化、丢弃并重发）会把 45000 个相同汉字（压缩比 0.0033）拦下，表现为助手行一直为空；带序号的行同样不行（0.0434）。改用伪随机汉字（最差窗口 0.5975），期望正文由用例运行时从 case 夹具读出、逐字比对 |
| 13 | §4 第 3 步把成功 toast 的动作写成 `openInFileManager`，文案是「在文件管理器中显示」；两轮复审、实施与首轮 E2E 都没发现 | **上线后才暴露**（用户在 `4.0.42-a.5` 上反馈）：点「在文件管理器中显示」会用默认应用**打开导出的 `.md`**。`openInFileManager` 只对**目录**是「打开文件管理器」；对文件路径，main 侧 `openPathInFileManager` 在 mac 上是 `open <文件>`、在 Win/Linux 上是 `shell.openPath`，都是「默认程序打开」。凭方法名认定了它的语义，没有读实现；首轮 E2E 只断言成功 toast 出现（验收场景 10 写的是「toast 可定位文件」却从未点过按钮），所以没守住。实施期勘察记录里写的「9 个调用点都传目录」也不对——`SkillsSection.tsx:974` 传技能条目路径、「前往配置」没配编辑器时的兜底传配置文件路径，这两处依赖的正是「打开文件」 | 不改 `openInFileManager` 的语义（会破坏上述两处）。新增只做「显示」的平台方法 `showItemInFileManager`（3e），main 侧走 `shell.showItemInFolder`；导出的成功 toast 改调它并传入导出文件的完整路径。E2E 补「点击动作 → `showItemInFolder` 恰好调用一次且参数是导出文件 → `shell.openPath` 零调用」的断言（验收场景 10）。E2E 拦截了 `shell` 接口，所以它证明的是「调用对了接口、传对了路径」，不是「访达真的弹出并选中」——后者需要真机点一次 |

另有三处遗漏并入正文：`unreadable` 行的处置（§3.3）、体积判定必须在渲染之后按实际字节做（3c，该条已被后续变更取代，见 §9.1）、产物随会话删除的 `retained` 例外（§2.3）。

### 9.1 评审中的需求变更：落盘方式

落盘设计在评审中改了三轮。记在这里是因为每一次都是被我当作「沿用既有惯例」带过去、又被需求方否掉的。

**第一轮：一律写下载目录，不弹窗。**

| | 首版 | 改后 |
| --- | --- | --- |
| ≤ 50 MiB | `saveFile`，弹「另存为」对话框 | 写系统下载目录，不弹窗 |
| > 50 MiB | 写 `<数据根>/exports/…`，不弹窗 | 报错不写；上限由 main 在 IPC 边界裁决 |
| E2E 取产物 | mock `showSaveDialog` 截获路径 | 无对话框可 mock；经隔离 HOME 定位下载目录读文件 |

不弹窗带来重名问题，当时取值：文件名带秒级时间戳，main 侧追加 `-2`/`-3` 且不覆盖。

**第二轮：文件名带会话 ID。**

时间戳换成会话 ID（`sess_<UUID>`，全局唯一）。重名从根上不可能发生，`-2`/`-3` 兜底整段删除。代价是同一会话重复导出会覆盖同一个文件。

**第三轮：取消 50 MiB 上限。**

| | 改前 | 改后 |
| --- | --- | --- |
| > 50 MiB | 报错不写 | 必须成功，不设总量上限 |
| 传输方式 | 渲染进程攒完整份，一整块发给 main | 分块事务 `begin / chunk / commit / abort`，边渲染边写 |
| 平台方法 | 1 个 | 4 个 |

**这一轮纠正的是我自己的判断错误。** 第二轮时我把现有通道的 50 MiB 上限原样搬进了新通道，并在上一轮答复里把「超限报错」当作可接受的默认行为交给需求方。实际上那个上限来自「整块字节一次跨进程发送」的传输方式，是给「另存一张图」设的保护线；导出专门产出大文件，照搬等于让功能在最该发挥作用的大会话上失效。仓库对大字节早有既定解法（附件上传的分块事务，协议明文「禁止 full-data RPC」），我勘察时读过它，却没有把两者联系起来。

**仍然待确认**（需求未覆盖，现行取值如下）：

- **是否自动打开文件管理器**：现行只给 toast、不自动弹出。`exportLogs` 写完会直接定位，但那是低频诊断操作；会话导出可能连续做多次，每次抢焦点会打扰。
- **重复导出覆盖**：用户若手动改过下载目录里的那个文件，再导出会被覆盖。如需保留，可改为「已存在则追加序号」。

## 10. 风险

1. **第 1 步是唯一有数据面风险的改动**（动元数据 schema、冷恢复与投影）。其中 1b 的 `.strict()` schema 必须与写入同批上线，否则新写入的工具结果元数据会整体失效，表现为冷恢复后工具卡退化。
2. **真全量有天花板**：Read 类工具、落盘失败的调用、上线前的旧会话拿不到原件（§2.3）。这是现有架构的事实。
3. **内存峰值（已降低，未消除）**：分块写入后，渲染进程不再同时持有「完整 Markdown + 全部原件」，单个大原件也是取一块写一块。但**全量行与原件定位信息仍在内存**——取消总量上限后，一个几万行的超长会话的行数据本身就可能很大。验收场景 11b 针对此；若实测失控，行数据也改为流式处理，但不在首版范围。
4. **写入事务是新增的有状态组件**（`exportId` 登记、窗口绑定、超时清理）。它的失败模式是「留下孤儿临时文件」，由 `abort`、窗口关闭钩子与 10 分钟超时三层兜底，验收场景 11c / 11d 覆盖前两层。
5. **工作量分布**：第 1 步约占一半（六个子项），第 3 步的子代理递归、大附件分块与写入事务次之。
6. **【未决，需用户裁决】Bash 大输出不是真全量**（§9 第 11 条）。与 §1「全量不截断」的决定不一致，实施时没有擅自扩大范围，当前行为是「导出开头 30 000 字符 + 明确标注 + 全量文件路径」。已核实的事实与可选方向：
   - 全量文件在 `display.outputPath`，**路径已经在协议行上**，不需要新增 CLI 侧查询，也不需要改协议。
   - 该文件在 CLI 所在机器的系统临时目录（`tmpdir()/zcode-bash-*/…`）。本地工作区下桌面进程可读；**远程工作区下文件在另一台机器**，必须由 CLI 侧读，不能在渲染层直接读路径。
   - 既有先例：界面「查看完整输出文件」把 `outputPath` 交给代码查看器（[BackgroundBashOutputSidePane.tsx](../../packages/ui/src/app-shell/BackgroundBashOutputSidePane.tsx) 的 `onOpenCodeViewer`），按工作区读取。
   - 文件**不随会话持久化**：系统清理临时目录后即消失，「重启后仍能取回」对 Bash 无法保证。
   - 要做真全量，需要新增一条「按 `toolCallId` 读运行时持久化输出」的能力，并决定路径校验与远程语义——属于新功能而非缺陷修复，范围需用户确认。
7. **图片读取失败时导出静默成功**（已核实，未改）。`collectImageDataUrls` 对每张图单独读，读不到（大小/类型中途变化、offset 错位、授权失败、空块）只让该图不内嵌，导出照常成功，文件里也没有任何标记。这是 §3.3 定的「读不到不阻断导出」，但「不阻断」不等于「不告知」——用户看到导出成功，却不知道少了一张图。**处置待用户裁决**：是保持现状、在文件里该图位置写一行说明、还是在成功 toast 上提示有图未内嵌。
