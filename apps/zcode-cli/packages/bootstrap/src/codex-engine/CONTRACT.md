# Codex engine adapter

Public createCodexEngineModel maps a settled ModelRequest with native images and explicit original-file references to a fresh Codex app-server thread and maps streamed output and provider-executed command/file items back to ModelEvent. It inherits the local Codex login; credentials never travel in the request. Unknown blocks, inaccessible file originals and unsettled tools are rejected before generation. Images keep their user/tool roles. PDF, video, audio and other file references are explicitly marked as unparsed originals, not advertised as native multimodal understanding. Approvals use the existing per-session broker and never auto-approve unknown interactions. This adapter does not own task admission, runtime history or the engine-switch transaction.

Permission requests require both lifecycle publishers. The broker is registered before publishing the durable request; the matching resolution uses the current model-invocation trace. Each approval has a fresh ID across threads and preserves the original tool ID. Missing publishers decline escalation. This avoids invisible approvals and cross-turn ID reuse.

Desktop supplies ZCODE_CODEX_BUNDLE_ROOT for its pinned, licensed runtime. Missing or incompatible resources fail closed; PATH lookup is reserved for standalone CLI use. ZCODE_CODEX_BIN remains an explicit developer override. Only the Codex child receives its bundled helper directory on PATH. Source archive hashes are checked during staging and before packaging, not after platform signing modifies binaries.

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
