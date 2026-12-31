# Compact 媒体能力投影

## 问题

普通模型请求会在 provider 调用前按执行模型的输入能力投影历史消息；当
`properties.input_format.support_image === false` 或 `support_pdf === false` 时，对应媒体块会替换为明确的
文本占位符。Compact summary 请求虽然复用了 MCS / system-reminder 等 provider-message
投影，但此前没有执行媒体能力投影，因此 text-only 模型会在收到历史媒体块时以
`invalid_model_request` 失败。

## 语义

```text
RuntimeMessageEntry 历史
        |
        v
prepareRuntimeProviderRequest（传入 compact prompt）
  - attachment / reminder 排序
  - MCS 或 <system-reminder> 投影
  - compact prompt 与 cache control
        |
        v
compact 专属媒体摘要投影
  - image / PDF / video / 二进制附件 -> 稳定附件描述，不发送原始 payload
  - 大文本附件                     -> preview + truncated 标记
  - artifact/ref                   -> 不进入摘要请求，canonical FilePart/artifact 保持恢复事实
  - 已有 missing fallback          -> 保留 missing/omitted 说明，不伪装已读取
        |
        v
按 compact 执行模型投影能力与请求体预算
        |
        v
现有 media_too_large 降级（仅失败后重试，作为剩余 payload 防线）
        |
        v
Compact ModelRequest 事件与 provider 请求
```

- 手动、自动和 Reactive Compact 必须通过同一个投影边界。
- 能力必须取本次 `compactModel.properties`，不得回退到会话默认模型或父 turn 的旧快照。
- `ModelRequest` 事件必须记录投影后的 provider-visible 消息。
- 能力投影发生在首次请求之前；不得依赖 `invalid_model_request` 失败后重试。
- Compact 与普通 turn 的媒体策略不同：普通 turn 可以按模型能力和 40 MiB 请求预算保留可发送媒体；摘要只需要可读上下文，不应把历史原始媒体 payload 再次发给 summary model。此规则适用于 user 与 tool-result 历史媒体，且不得改写 canonical message 或 artifact。
- PDF 页数引用不用于 compact summary。即使普通 turn 会为超页 PDF 生成 Read 路径说明，compact 仍输出附件描述；summary 不承诺重新读取历史附件。
- 附件描述沿用持久化 MIME、文件名、大小与 preview 元数据。可恢复 artifact ref 仅供既有 boundary/fork 生命周期使用，不作为 Codex file input；缺失原件输出稳定 missing/omitted 描述。
- 现有 `media_too_large` 重试语义保持不变，继续作为投影后残留媒体的防线；不得把 retry 占位符写回 canonical history。
- Compact 继续使用独立的 stream fallback gate、summary output cap、tool surface、cache-control 和 prompt-too-long 重选逻辑，不整体改走普通 turn 的模型请求函数。stream-only 引擎不调用非流式 fallback。

## 验收

- text-only 模型面对含历史图片的自动 Compact 时，请求中不存在 `image` block 或原始 data URL，且包含 compact 专用附件描述，Compact 能正常完成。
- 不论 summary model 是否支持 image/PDF/video，compact summary 请求都不包含历史附件原始媒体 payload；请求描述保留 MIME、名称、大小/preview 和工具结果语境。
- artifact-only 图片、PDF 与 video 不触发路径物化或 Codex 原件检查；缺失 artifact 产生明确 missing/omitted 描述，Canonical SessionStore 消息与 artifact refs 不变。
- 能力投影和媒体预算仍按 compact 实际执行模型执行；现有 `media_too_large` 两阶段请求测试继续通过，普通 turn 媒体策略不变。
- PDF 页数、路径后缀与 Read 分页策略不再改变 compact 摘要描述；对应 Read 能力仅适用于普通 turn。
