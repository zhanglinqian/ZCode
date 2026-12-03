# Codex 上下文与引擎验收

仅使用合成上下文与独立 SQLite，不读取用户聊天或复制凭据。真实模型探针会使用当前 CLI 登录和模型配置创建测试回合。图片按原角色传入；其余附件保留原件引用，缺失原件或不等价的角色结构明确拒绝。

## 本机上下文与往返

从仓库根执行：

```sh
python3 scripts/codex-context/verify-live.py
pnpm exec tsx scripts/codex-context/verify-reverse.ts
python3 scripts/codex-context/verify-native.py
python3 scripts/codex-context/verify-roundtrip.py
```

证据默认在 `/tmp/fenjue-codex-research`。按顺序执行。live 的 `--model` 选择可用 Codex 模型；`FENJUE_PROBE_NODE` 指定 Node。native 要求已构建的焚诀 CLI 和可用模型配置，数据库已存在时拒绝初始化；重复测试应先将合成库及 WAL/SHM 移到另处保留，禁止指定真实用户库。

- live：注入 user/assistant/function_call/function_call_output，真实模型回答合成事实；终止 App Server，再由新进程恢复 thread 并续聊。
- reverse：真实 Codex 回答经正式结构化接口写入 SQLite，检查幂等批次与 provider request 的工具配对，不执行历史工具。
- native：新焚诀 CLI 冷恢复已导入的合成会话，真实模型回答三个事实。
- roundtrip：同一 session 经 V4 CAS 执行焚诀→Codex→焚诀→Codex；真实 Codex 新生成事实并执行只读命令，焚诀须回答其事实与工具结果。结束保留 Codex 选择，供新焚诀进程验证恢复。

## 桌面真实审批与冷恢复

候选：`packages/desktop/test/e2e/conversation-session/models/manual-review/pending/conversation-session-codex-engine-switch.test.ts`。
默认只验证配置投影；设置 `FENJUE_E2E_CODEX_REAL=1` 则执行真实 Codex 批准/拒绝、文件副作用检查和完整 Electron 冷重启后真实续聊。Desktop 使用内置 Codex CLI（开发 checkout 先运行 `pnpm --filter @zcode/desktop prepare:codex`），仍需目标端已有 Codex 登录；`ZCODE_CODEX_BIN` 可指向本机入口，`CODEX_HOME` 可指定已登录目录。凭据不提交，未知交互不批准。

```sh
FENJUE_E2E_CODEX_REAL=1 ZCODE_E2E_MANUAL_REVIEW=1 pnpm --filter @zcode/desktop test:e2e -- --spec './test/e2e/conversation-session/models/manual-review/pending/conversation-session-codex-engine-switch.test.ts'
```

Windows 原生 exe 直接启动；npm cmd 入口经 shell，关闭时结束该子进程树。CLI 工程回归使用各包 Vitest 入口，`engine-context-import.test.ts` 2 项、`codex-engine.test.ts` 4 项；后者覆盖长历史 ID、工具结果、初始化取消和审批登记/发布/结算顺序与跨轮 ID。

## Android 真机物理断线

使用独立、已开启 WebView 调试的 `.codexvalidation` 包，配对临时目标并建立合成会话，切到 Codex。不得清除正式应用的数据。将验收 WebView 的调试端口通过 ADB 转发到本机。

设置 `FENJUE_ANDROID_DEVICE`、`FENJUE_PHONE_PACKAGE`（必须以 `.codexvalidation` 结尾）、`FENJUE_ALLOW_PHONE_NETWORK_TEST=1`，可选 `FENJUE_PHONE_CDP_PORT`（默认 9245）和 `FENJUE_PHONE_RESULT`，执行：

```sh
node scripts/codex-context/verify-phone-recovery.mjs
```

探针要求应用前台、无弹窗，确认实际输入已接纳后关闭 Wi-Fi/移动数据，观察断线，再恢复原状态。检查同 session/引擎/已完成回合、输入唯一和新回复中的历史事实及工具输出。finally 恢复本轮改变的网络状态；操作者还须恢复为验收临时调整的输入法和常亮设置并移除临时配对。

2026-12-03：本机真实上下文双向往返、macOS/Windows 真实审批、OnePlus 物理 Wi-Fi 断线恢复通过。具体运行与未实现边界见 `documents/方案设计/Codex会话内双向切换方案.md`；候选未自动转正，也未发布安装包。

### 附件验收

`verify-media.ts <合成夹具目录> <内置Codex目录>` 检查当前图片、历史工具图片及 PDF/视频/音频/压缩包原件读取。`import-media-native.ts` 与 `verify-media-roundtrip.py` 使用隔离 SQLite 验证结构化 v2 导入、真实双向续聊；目录通过 `ZCODE_CODEX_MEDIA_FIXTURE_ROOT` 和 `ZCODE_CODEX_MEDIA_PROBE_ROOT` 指定。原生模型是否直接理解图片取决于其 input capability，不能把原件引用当作原生视觉。

`verify-phone-media.mjs <合成PNG>` 仅接受显式指定的 `.codexvalidation` 包、USB 设备、`FENJUE_PHONE_DEVICE_NAME` 原生设备目录名称和网络测试开关，验证图片上传、物理断网、同一输入对账与 App 冷恢复；finally 恢复原网络设置。不要针对日常 App 执行。

定向桌面回放：设置 `FENJUE_E2E_CODEX_REAL=1`、`FENJUE_E2E_CODEX_MEDIA_ONLY=1`、当前用户 `CODEX_HOME` 与手工候选开关，运行 CX01 spec，验证原生 Provider 下架后的完整冷恢复图片续聊。省略 MEDIA_ONLY 执行原完整审批与往返路径。

资源与探针审批回归：`node --test scripts/test/codex-runtime-assets.test.mjs scripts/test/codex-fixture-permissions.test.mjs`。Windows 探针受限沙箱启动失败时，只批准由夹具路径生成的精确 Get-FileHash 命令；展示命令、argv 与 action 必须一致，不授权写入或持久策略。
