# 配对设备历史会话双机验收入口（pending）

> 状态：manual-review 验收入口，不是正式桌面 E2E 门禁，也不进入 `pnpm test`。
> 入口：`packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs`。
> 关联背景见 [配对设备 README](./README.md)；本文件只记录脚本本身的验收范围、参数与限制，不改写 README 中的方案结论。

## 目的

在已配对、已在线连接的两台桌面设备上，通过 CDP 只读检查：

1. 控制端有多台已配对设备时，可以按设备名或设备 ID 选中**任意一台（包括非首台）**；
2. 反复打开指定设备的已有历史会话，并在同一项目打开**新任务草稿**，再返回历史；
3. 校验打开内容确实属于目标设备与目标项目，而不是只检查「有行/输入框可用」；
4. 记录并校验会话投影代次（`data-session-generation`），可在真实发生连接/运行时换代后要求观察到代次增长；
5. 可选地连接手机远控 WebView 的 CDP，检查手机首页已渲染且能看到指定项目行。

脚本不会发送模型消息、不会创建/删除/改名/归档真实任务、不会修改或清空已有草稿正文；项目新草稿只打开现有项目的空草稿入口，不输入内容、不发送。

## 前置条件

- 两台桌面端已配对、连接状态在线，且运行同一轮待验收构建（或已记录两端版本/提交）。
- 两端已开启可供 `playwright-core` 连接的 CDP 调试端口；远端端口需要已做本地转发。
- 目标设备上已存在要检查的历史任务；任务 ID 通过命令行传入，不写入仓库。
- 项目侧栏处于「按项目」视图（脚本在找不到项目分组时会尝试切换到该视图，这会写入本机侧栏视图偏好）。
- 若要检查换代：另需在脚本 `--pause-ms` 暂停期间由具备授权的人触发一次真实连接切换/重连或目标端 CLI 运行时替换；脚本自身不会重连、重启或更改任何客户端状态。

## 用法

保留原有位置参数（可继续只传两端端口和任务 ID）：

```sh
node packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs \
  <Mac-CDP端口> <Windows-CDP端口> <Windows任务id> <Mac任务id> [Windows下WSL任务id]
```

扩展参数（可按需附加在位置参数后）：

| 参数                         | 说明                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `--mac-target <name          | id>`                                                                                                | Mac 控制端要选中的设备（显示名或 deviceId）。用于覆盖「目标设备不是首台」 |
| `--windows-target <name      | id>`                                                                                                | Windows 控制端要选中的设备（显示名或 deviceId）                           |
| `--content <text>`           | 所有历史任务需在时间线行文本中包含的期望内容（可选兜底）                                            |
| `--mac-content <text>`       | Mac→Windows 历史任务期望内容                                                                        |
| `--wsl-content <text>`       | Mac→Windows 下 WSL 历史任务期望内容                                                                 |
| `--windows-content <text>`   | Windows→Mac 历史任务期望内容                                                                        |
| `--rounds <n>`               | 每个方向重复「打开历史 → 打开项目新草稿」的轮数，默认 2，最后再打开一次历史确认                     |
| `--pause-ms <ms>`            | 每轮之间暂停时间，默认 0；配合人工触发真实重连/换承载观察代次增长                                   |
| `--expect-generation-change` | 要求每个历史任务在重复打开期间至少观察到一次 `data-session-generation` 增长；未触发真实换代时不要加 |
| `--mobile-port <port>`       | 可选：连接手机远控 WebView 的 CDP 端口，检查 `[data-mobile-page="home"]` 首页                       |
| `--mobile-project <name>`    | 可选：要求手机首页项目行中存在该项目名                                                              |

示例：在有多台已配对设备的控制端上验证目标设备不是首台，并要求历史内容匹配传入标记：

```sh
PAIRED_HISTORY_EVIDENCE=/tmp/paired-history-evidence.json \
node packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs \
  <Mac-CDP端口> <Windows-CDP端口> <Windows任务id> <Mac任务id> [WSL任务id] \
  --mac-target "目标Windows设备名或deviceId" \
  --windows-target "目标Mac设备名或deviceId" \
  --mac-content "历史中可辨认的内容标记" \
  --windows-content "历史中可辨认的内容标记" \
  --rounds 2
```

验证真实换代时，由操作者在暂停窗口内触发连接切换/重连，再要求下一次重新打开历史时看到代次增长：

```sh
node packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs \
  <Mac-CDP端口> <Windows-CDP端口> <Windows任务id> <Mac任务id> \
  --mac-target "非首台设备名或deviceId" \
  --windows-target "目标设备名或deviceId" \
  --rounds 3 --pause-ms 15000 --expect-generation-change
```

## 断言内容

- **目标设备选择**：从 `window.zcode.listPairedDevices()` 过滤出主机设备（排除 `controller` 角色与本机自身），按传入的显示名或 deviceId 精确匹配；多个同名时要求改传 deviceId。切换后断言 `paired-devices-open[data-selected-device-id]` 等于目标 deviceId，并记录目标在设备列表中的序号，直接覆盖非首台场景。
- **实际目标内容**：
  - 历史任务行必须位于目标设备视图内的项目分组中（`section[data-project-id]`），读取其 `data-project-host`、`data-project-workspace-identity`、`data-project-name`；普通配对设备项目要求 host 等于该设备的配对 host 身份，配对投影的 WSL 项目允许其独立 host，但仍必须是非本机远程身份；
  - 打开会话后，读取 `workspace-path[data-workspace-abs-path]` 与 `[data-workspace-device-name]`，校验路径与项目 workspace identity 中的路径一致（Windows 设备忽略大小写），常规配对设备要求设备名与目标显示名一致；WSL 投影只要求非空；
  - 时间线至少有一行非空文本；传入 `--content` / `--mac-content` / `--wsl-content` / `--windows-content` 时，行文本必须包含对应标记；
  - 仍保留原脚本的错误检测：归属拒绝（`Request workspace is not owned by this CLI`）、冷恢复错误（`fault.subscribe.` / `project.session-lineage-invalid`）、重连提示、侧栏离线提示；历史可读稳定状态需持续至少 3 秒。
- **项目新草稿**：点击**项目行内**的 `virtual-project-create-task`，等待当前 pane 的 `data-session-id="draft"`、输入框可用，并用同一套 `workspace-path` + 设备名校验草稿落在目标项目/设备；不输入文字、不发送、不改动已有草稿。
- **会话换代**：记录每次打开历史的 `data-session-lifecycle`、`data-session-generation`、`data-projection-seq`；要求生命周期快照存在且非 `faulted`/`stopping`，generation 为非负整数且同一任务重复打开时不回退；`--expect-generation-change` 时还要求至少一次严格增长。
- **可选手机首页**：传 `--mobile-port` 时连接手机 WebView 页面，断言 `[data-mobile-page="home"]` 可见、无 `[data-web-remote-control-reconnect-notice]`；传 `--mobile-project` 时断言首页项目行中包含该项目名。此项仅作首页渲染烟测，不替代手机恢复/草稿/真机验收。
- **证据**：设置 `PAIRED_HISTORY_EVIDENCE=<本地忽略路径>` 时才写出 JSON；只记录方向、轮次、类型、设备序号、行数、布尔断言与代次/生命周期等诊断字段，不写任务 ID、标题、正文或工作区绝对路径。

## 明确不覆盖

- 不触发、不模拟断网、切承载、重连或运行时重启；这些操作须由有授权的人手工执行。
- 不覆盖 README 中 WSL 断开后不能误开本机目录、重连恢复且不重复、移除配对残留等完整人工步骤；这些仍需按 README 手工验收。
- 不覆盖真实手机 OAuth、真机 WebView 调试端口不可用、手机后台恢复、手机新草稿和手机首页多设备切换。
- 不向模型发送消息、不创建真实任务、不修改用户历史与设置；验收结束后只保留本机忽略目录里的可选证据文件。

## 静态检查

脚本是手动 CDP 验收入口，不新增 App 业务单测；改动后至少执行：

```sh
node --check packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs
```

未获授权不连接现用客户端、不重启应用、不清理缓存、不重新配对。
