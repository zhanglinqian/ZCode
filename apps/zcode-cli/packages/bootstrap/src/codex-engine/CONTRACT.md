# Codex engine adapter

Public createCodexEngineModel maps a settled ModelRequest with native images and explicit original-file references to a fresh or resumed clean Codex app-server thread and maps streamed output and provider-executed command/file items back to ModelEvent. Thread continuation is a discardable execution cache owned by the Runtime and SessionStore, not by this adapter: the adapter only receives a Runtime-supplied candidate through a private port and may resume it before turn/start, falling back to a fresh thread on mismatch or confirmed missing rollout. A competing writer or an unclassified resume failure fails the turn before the port marks it dirty, preserving the clean binding for retry. Fresh threads receive full history. Resumed threads receive only the settled gap supplied by Runtime. Both resume and turn start specify the selected model. It inherits the local Codex login; credentials never travel in the request. Unknown blocks, inaccessible file originals and unsettled tools are rejected before generation. Images keep their user/tool roles. PDF, video, audio and other file references are explicitly marked as unparsed originals, not advertised as native multimodal understanding. Compact summary requests are stream-only and use an ephemeral thread; Runtime strips historical media payloads before the adapter, so artifact-only references are never passed as unreadable file input. Explicit Codex remote context-window overflow is mapped to the shared ModelContextExceeded contract, while other turn errors retain their original classification. Approvals use the existing per-session broker and never auto-approve unknown interactions. This adapter does not own task admission, runtime history or the engine-switch transaction.

Permission requests require both lifecycle publishers. The broker is registered before publishing the durable request; the matching resolution uses the current model-invocation trace. Each approval has a fresh ID across threads and preserves the original tool ID. Missing publishers decline escalation. This avoids invisible approvals and cross-turn ID reuse.

Desktop supplies ZCODE_CODEX_BUNDLE_ROOT for its pinned, licensed runtime. Missing or incompatible resources fail closed; PATH lookup is reserved for standalone CLI use. Fen Jue ignores ZCODE_CODEX_BIN and legacy external bindings. Other CLI contexts retain the developer override. DSH uses the managed entry with the local DSH_HOME data directory. Only the Codex child receives its bundled helper directory on PATH. Source archive hashes are checked during staging and before packaging, not after platform signing modifies binaries.

大工具结果/历史参数超过 30,000 bytes 时用已注入的 ToolArtifactStorePort 保存原件，发送 2,000 字符头尾预览及原件路径；没有路径或落盘失败保留全文。历史投影不改 canonical 数据；实时调用 input 不重复携带 aggregatedOutput。有效的 modelContextWindow 只更新该适配模型实例的容量，未知时保守使用 128,000；Runtime 按模型/mode 复用实例，冷恢复和切换清除观测值。

显式 reasoningEffort 由调用方 executionEngine 选择提供，适配器传入 turn/start.effort；缺省时省略参数，继承 Codex 默认配置。目录保留模型实际支持的档位和默认档位，不从模型名称推断。

实时 model/list 按随包协议读取 data，并沿 nextCursor 取完所有页；重复游标视为无效目录。

实时目录沿用正常 TTL，本地兜底最多缓存 30 秒，两路失败后退避 5 秒。期限自本轮查询完成起算，到期后由下一次 get 触发刷新。

实时目录回退时报告一次失败阶段、原因和耗时，不携带原始响应。

活动回合取消后最多等待一秒进入终态，超期回收该轮进程。

历史投影的大文本原件按会话、媒体类型和内容寻址。并发及冷恢复复用同一完整文件，缺失时原子重建。

同一回合内按消息 ID 核对流式正文，完成事件补发尚未输出的后缀。进度消息不消耗最终消息的输出机会。

显式 reasoningEffort 原样提交。新鲜实时目录明确不支持时拒绝执行，保留原选择。optionSpecs 动态读取同一目录，能力未知时仅以内部 default 表示继承。2026-12-08 实测：gpt-6-luna 在 low 档常只写一句计划、不调用工具就结束回合（近两天 179 轮中 98 轮；同一历史重放 low 0/8 调用工具，medium 3/3）。档位缺省仍不传，继承 Codex 默认配置。

Codex 可能把工具条目的完成事件排在 turn/completed 之后。收到终态后，已开始但未结算的条目最多再等一秒的完成事件；超时仍无结果的条目沿用"结果未到达"的既有语义。取消、失败和中断的回合不等待。

历史工具调用仍按 function_call/function_call_output 配对注入。2026-12-08 对照重放：改成文本说明后 gpt-6-luna（low）仍 0/3 调用工具，gpt-6.2-sol 由 3/3 变为 2/3，没有收益；且工具结果图片须保留在 function_call_output 里，不改。

本机管理读取与会话共用 resolveCodexRuntime。目录 reader 的 refresh 忽略 TTL 并合并并发请求。缓存由实例持有，按运行入口、Codex 主目录和登录材料文件元数据失效，不读取凭据。身份无法确认时双失败不沿用历史。管理结果独立于严格的工作区模型条目，Gateway 负责向所有关联订阅发布及清除旧目录。

独立版本只参与有桌面 bundle 注入的运行时解析。安装与回滚按读取的代次排他发布，冲突即失败。既有 app-server 保持原入口，后续启动重新解析。管理接口只读来源增加 managed，本步骤不向远端开放安装。

## P1 执行引擎管理内核

CLI 管理模块按引擎 ID 注册适配器，枚举和查询委托适配器。原生引擎只读，尚未接入的 DSH 不注册。现有 Codex 变更入口复用管理内核。旧协议没有操作 ID，以存储根、期望代次、动作和目标版本唯一标识一次变更。相同请求在进程内共享承诺，跨进程仅发布互斥，允许重复准备隔离候选。成功回执随选择目录原子提交，不改旧 state.json。重试只在对应代次仍为最新时返回当前状态，更晚代次或不同目标报告 changed。未发布的暂存目录不参与恢复，失败允许重试。

窗口 → 管理内核 → 适配器检查代次 → 隔离准备 → 原子发布选择和回执 → 重新读状态。冲突方复读回执，禁止重放回滚。

## P2 下载源

本机 CLI engine-source 独占产品数据根下的源配置。读取代次 → 校验 HTTPS 前缀 → 原子发布下一代，旧代写入失败。安装读取一次配置 → 自动模式官方核对 latest → 国内优先取精确版本 → 验签 → 校验归档摘要。网络不可用、限流、缺包可换官方源，指定源和自定义源固定。仅内置镜像允许一次指定 CDN 跳转。官方不可用时内部标记仅镜像，旧协议返回 registry，P4 再展示。探测分别报告网络、包、签名和归档。验收覆盖并发换源、镜像滞后、越界跳转、取消和损坏。

## P3 焚诀独立运行时

Main 通过 ZCODE_CODEX_LICENSE_PATH 标识焚诀托管环境，构建独立保留 scripts/licenses/codex-LICENSE。macOS 打包版把受管 store 放在应用同级 `Fen Jue Tools`，Windows 打包版放在安装目录 `resources\tools`（均经 `ZCODE_FENJUE_TOOLS_ROOT` 注入；Codex 独立安装用 `codex\<平台>-<架构>`，DSH 用 `deepseek-harness\<平台>-<架构>`），首次读取时把数据根旧受管选择原子迁移过去；开发态与其他平台仍用数据根 `codex-runtimes` / `dsh-runtimes`。过渡期仍可注入旧 bundle。无两项注入的独立 CLI 保持 PATH，显式 BIN 只读。CLI 区分无选择和已选版本损坏，只有前者可以首装。沿用 selection，不新增写入点。

管理入口 → 检查代次和正式版候选（旧 bundle 允许同版）→ 对照已核实版本及许可摘要 → P2 下载 → 版本与协议探测 → P1 发布。无旧托管版本且无 bundle 禁止回滚。验收覆盖系统 CLI 隔离、首次安装、重复操作、旧选择恢复、升级回滚、许可不符。P4 接入未安装状态展示，P5 移除打包资源。

过渡版旧包为 0.171.0-alpha.13.2。共享 install 参数仅额外接受该固定值，目标 CLI 必须核实当前来源是同版 bundle，禁止无安装、其他版本或 managed 进入该预发布版。许可摘要沿用 scripts/codex-runtime-lock.json。通过原下载器重新获取签名归档。

状态报告统一使用 `state / version / source / installDirectory`：bundle 与 active selection 目录都取已解析 runtime root；缺失时设置结果返回受管 store 根；PATH runtime 不推测目录。版本查询与会话启动共用 `resolveCodexRuntime`。

## P4 执行引擎设置

复用 codexCli 导航标识、manageCodex 及原有账号和模型区。本机设置 → Host 本机权限校验 → CLI 查询源与安装能力、探测草稿或按期望代次保存 → 重读配置。远端仍只允许原六项。未安装与损坏分开；Codex missing settings 自动读取当前下载源的 candidate，UI 可直接安装显示版本；candidate 网络失败不阻断 settings，仍保留显式检查入口。镜像单方结果展示提示后允许安装。DSH 由固定快照提供 candidate。验收覆盖切换后重开、非法地址、安装与回滚可见性。

### 执行引擎设置响应性

管理查询不占用工作区串行队列：`v4/codex/management` 由传输层并发分派，互斥与代次校验仍由 CLI 管理模块独占（长时安装不得阻塞设置读取或会话命令；账号管理请求在 CLI 内单队列串行，避免并发读取被误判为 accountFailed）。管理读取的派生快照由 CLI 管理模块缓存：Codex 版本按运行入口、可执行文件身份（路径、文件元数据）与选择代次缓存，缺失或失败不缓存；DSH 随包 Node 摘要校验按 Node 文件身份缓存，文件替换立即失效；其余查询保持实时读取并与并发同类请求合并。缓存不是持久化真值，代次或文件身份变化即失效。

UI 查询钩子在渲染进程保留上一次成功快照作为首屏投影（按目标身份隔离），重新进入设置页先显示该快照，同时后台发起新鲜读取并以宿主结果覆盖；账号、版本、目录、额度、设置变更动作完成后以新结果更新同一快照。加载态不得显示为“不支持”：无缓存且读取未完成时展示读取中，未启用（如无 Runtime 时的额度）不得停在加载态。

## P6 DSH 发行快照

CLI 持有随代码审核的固定依赖树。目标平台 → 校验快照与每个 npm 签名 → 锁定摘要下载 → 隔离解包 → 兼容 Node 探测。仅支持 0.3.0-rc.4 的三个已审目标，历史时间取自审核记录。拒绝依赖变动、未知签名、过期后签发、缺失时间和摘要不符。暂不开放未完成运行验证的安装入口。

### P6 隔离生命周期

CLI 管理器 → DSH 独立平台目录 → 已验候选写入精确 Node 与发行版本 → 原子发布 selection 和回执。复用 runtime-selection 的目录事务，分别严格校验两种目录名。重启核对 Node、包清单和入口。重复请求不重装，拒绝过时代次、同版本升级、首装回滚。卸载须由调用方确认并持有跨窗口独占使用权，缺失时拒绝；仅撤销选择，保留可能仍被引用的目录。未接通使用权与授权前不对用户开放。状态统一报告 `state / version / source / installDirectory`，`source=managed`；active 显示当前 selection 目录，missing / broken 显示受管 DSH 根。

## P7 协议准入

隔离 CLI 探针 → 官方 SDK 或 ACP 子进程 → 无凭据回合终态 → 关闭进程 → 同一临时数据根冷恢复。只接受本会话对应 turn/start 与 turn/end，忽略其他会话与入队回执。未验证审批与取消前不注册到可选执行引擎。探针不使用继承的账号或工作区。

## 本机凭据管理

- **Codex API Key**：沿用本机 `manageCodex`，调用官方 `codex login --with-api-key`，key 只写入子进程 stdin；提交前读取 app-server 账号态，拒绝覆盖 ChatGPT / Bedrock / GCP 登录，完成后重新读取并只确认 `auth=apiKey`。管理结果只回报状态，不回传 key；API Key 状态仍由 Codex 官方凭据存储所有。
- **DSH API Key**：quota 与状态统一按 credential seam `refs.DEEPSEEK_API_KEY` 优先、启动环境变量回退读取。焚诀只更新该 refs 项，保留版本、records、其他 refs 和注释，使用私有权限原子写入；清除只移除持久化 refs 项。`credentialClearable` 表示文件中存在该项；环境变量仍生效时清除后状态可继续为 `configured`。不读取 DSH account token，不经配对设备操作凭据。


## 第三方 npm CLI 受管安装底层（WorkBuddy / MiniMax）

`npm-package-install.ts` 提供共享的 Node 配套 npm 定位、registry candidate 查询和 `npm install -g --prefix` 安装；npm 全局前缀的模块目录 POSIX 是 `<prefix>/lib/node_modules`、Windows 是 `<prefix>/node_modules`，包内入口按该布局定位（2026-12-24 真实 npm 安装暴露并修正）。调用方传入 package/version/prefix/binPath 与引擎自己的 Node 约束；每个引擎模块独立持有状态与安装命令，UI 不直接操作文件系统或 npm。registry 复用 `engine-source.ts`：auto 先镜像、镜像整体失败时换官方源重试，official/custom 按配置执行。安装先写入同级 staging prefix，必须用同一 Node 验证 CLI `--version` 与目标版本一致后，才原子发布到受管 prefix；发布失败恢复旧目录，验证失败删除 staging。相同 package+prefix 的并发安装合并或串行；不同引擎使用不同前缀，不共享安装产物。Codex 与 DSH 继续使用已审归档、签名/摘要校验和 selection 管理，不经过 npm 安装器。
