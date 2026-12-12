# 可配置数据存储目录

## 概述

应用数据默认存储在 `~/.zcode/v2/`（`~` 即 `os.homedir()`）。用户可在「设置 → 通用 → 数据存储路径」中更改 `~` 对应的根目录，`.zcode/v2` 后缀不可更改。

迁移由用户主动更改该路径触发。迁移把已有任务库、会话记录、配置和默认对话工作区带到新根；如果只切换启动指针，App 会打开一个空数据目录，原任务历史会像消失一样无法继续。仓库规格没有把磁盘空间、备份位置等写成已确认的业务动机。

## 目录结构

```
<dataBaseDir>/.zcode/v2/          ← 可配置的数据目录
  ├── logs/
  ├── perf/
  ├── sessions/
  ├── tasks-index.sqlite
  ├── telemetry-state.json
  └── ...

<dataBaseDir>/.zcode/workspace/default/  ← 非项目对话共享的真实工作目录

~/.zcode/v2/setting.json          ← Bootstrap 指针（永远在默认 homedir 下）
```

## Bootstrap 机制

`setting.json` 始终且只存在于默认 `homedir()/.zcode/v2/setting.json`，不跟随自定义目录迁移。它是整个路径切换的引导入口：

1. 主进程启动 → 从 `homedir()/.zcode/v2/setting.json` 读取 `dataBaseDir`
2. 如果有值 → 调用 `setDataBaseDir(dir)` 切换后续所有数据路径
3. 启动 host process 时通过环境变量 `ZCODE_DATA_BASE_DIR` 传递给子进程

路径解析优先级（`getDataBaseDir()`）：
1. `setDataBaseDir()` 设置的值（主进程 bootstrap）
2. `process.env.ZCODE_DATA_BASE_DIR`（host process 通过环境变量接收）
3. `os.homedir()`（兜底默认值）

## 复制行为

当用户更改数据目录时，会将旧目录的数据复制到新目录：

| 规则 | 说明 |
|------|------|
| **setting.json 及其瞬时文件不复制** | `setting.json` 是 bootstrap 指针，`setting.json.lock` 与 `setting.json.*.tmp` 是原子写入中间态，均只存在于默认 homedir 下；复制它们会导致迁移竞态或新旧目录冲突 |
| **已有文件不覆盖** | `force: false` — 如果目标目录已存在同名文件，保留目标版本。防止还原回旧目录时，新产生的数据被旧副本覆盖 |
| **新文件正常复制** | 源目录有、目标没有的文件会被复制过去 |
| **conversation workspace 暂未迁移** | 当前 `copyDataDirectory()` 只复制 `.zcode/v2`；`.zcode/workspace` 的非覆盖复制属于目标语义，待 CDD02/后续实现后再纳入数据目录迁移 |

### 场景示例

**正向迁移**（`/Users/a` → `/Users/a/test`）：
- `/Users/a/.zcode/v2/` 下的所有文件（除 setting.json）复制到 `/Users/a/test/.zcode/v2/`
- 目标目录如果不存在会自动创建

**还原**（`/Users/a/test` → `/Users/a`）：
- `/Users/a/test/.zcode/v2/` 下的文件复制到 `/Users/a/.zcode/v2/`
- 但 `/Users/a/.zcode/v2/` 里这段时间新产生的文件不会被覆盖
- `setting.json` 始终不受影响

## Windows 安装目录保护

Windows 上禁止把数据根目录设置到 ZCode 的安装目录或其子目录。原因是安装目录会被安装器和自动更新流程管理，若把 `<dataBaseDir>/.zcode/v2/` 放进去，后续更新可能覆盖或清理用户数据。

拦截规则：

| 来源 | 示例 |
|------|------|
| 当前桌面应用安装目录 | `process.resourcesPath` 的上级目录，例如 `C:\Users\{UserName}\AppData\Local\Programs\ZCode` |
| Program Files 安装目录 | `%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`、`%ProgramW6432%\ZCode` |
| 用户 LocalAppData 安装目录 | `%LOCALAPPDATA%\Programs\ZCode` |

`packages/desktop/src/main/desktopRuntimeEnv.ts` 会在 Windows 打包态把当前安装目录通过 `ZCODE_WINDOWS_APP_INSTALL_DIR` 传给 host process。`packages/services/src/paths.ts` 在服务层按 Windows 路径规则做大小写不敏感的“等于或位于其下”判断，`packages/services/src/setting/settingService.ts` 在复制数据前执行该校验。UI 只展示错误提示，不作为唯一安全边界。

### 安装器阻断保护

Windows 安装包不会禁止用户选择任意安装目录。为覆盖历史版本已把数据放进安装目录的用户，NSIS assisted installer 会在用户选完安装目录、真正写入文件前检查最终安装目录及其子目录是否存在 `.zcode`：

1. 按 electron-builder assisted installer 的目录补齐规则计算最终安装目录
2. 若用户选择的是父目录，electron-builder 会安装到 `$INSTDIR\ZCode`，因此检查 `$INSTDIR\ZCode` 及其子目录
3. 命中后展示阻断页，提示安装目录或其子目录包含 `.zcode` 数据，继续安装或更新会让安装器清理历史会话和配置
4. 阻断页禁用“下一步”，并把“上一步”按钮加宽、文案改为“重选目录”
5. 用户点击“重选目录”后回到目录选择页，必须选择其他安装目录才能继续安装
6. 用户仍可取消安装器退出；不提供“忽略并继续”入口
7. 静默安装命中 `.zcode` 时直接退出失败，避免自动化安装绕过数据保护

该阻断保护只面向安装包流程，不替代设置页的数据迁移校验。

## UI 交互流程

1. 只读路径框默认显示当前生效路径（已配置的路径或 homedir）
2. 点击「选择文件夹」，通过系统目录弹窗选择新的根目录
3. 确认无误后点击「保存」
4. 按钮显示加载动画，选择按钮禁用，提示"正在复制数据，请勿关闭应用…"
5. 复制完成 → 提示"数据已保存，重启应用后生效。"
6. 复制失败 → 提示"数据复制失败，路径未更改。"（红色），可重新选择后重试
7. Windows 上若选择了 ZCode 安装目录或其子目录 → 提示"不能选择 ZCode 安装目录作为数据存储路径"，路径不写入配置
8. 用户重启应用后新路径生效

## 迁移中断与正常退出（本次交付契约）

正常迁移仍保留源目录和目标已有的同名文件。按实际缺失项补齐数据，不覆盖、不合并旧库。

```text
设置保存 → Desktop Main 登记迁移 → Host 写入迁移标记 → 独占复制缺失文件并校验
  → 完成凭据和系统密钥登记 → 原子写入下次启动路径 → 清理标记
```

- 关闭迁移所在 Host 或退出应用前，复用已有退出确认，增加迁移原因；默认不退出。只隐藏到托盘不打断迁移。
- 启动路径是唯一的切换提交点。迁移记录按目标保存，含迁移 ID、源/目标、既有文件和本次产物的完成证据。未提交继续用源；提交后核对实际目标和完成证据，不能因为旧标记残留就回滚。
- 仅目标缺任务库时，用 SQLite 在线快照生成唯一一份目标库；不额外备份，不单独复制活动 WAL/SHM。普通文件复制、凭据登记、快照和完整性检查不持源写锁；目标已有健康库时也不持源写锁、不合并。只有新快照的最后一次原子路径提交才短暂且无等待地拿源写锁，并在原连接验证版本和主库身份；源库在快照期间发生提交、竞争写锁或替换时保留原路径，未生效快照可重做。启动路径与提交身份一起保存，不能用当前路径碰巧相同推断旧快照未生效。成功提交后进入待重启状态；Desktop Main 是跨窗口唯一状态所有者，必须先让所有现存 Host 进入写入屏障并确认，再向 Renderer 返回成功；Main 在屏障期间拒绝创建新 Host。Host 屏障冻结旧根上的 App 数据写入，但允许迁移控制消息。迁移失败则释放屏障；成功后保持到完整冷启动，不允许再次写旧根。
- 如果新旧路径解析到同一物理目录，不复制文件也不加任务库写锁，仍须按用户选择的目标路径登记凭据密钥；登记通过后才提交路径。
- 不同物理目录之间复制前，检查源 `.zcode/v2` 中属于迁移范围的条目。遇到文件符号链接、目录链接（含 Windows junction）或悬空链接时，提示处理源目录里的链接再重试；不解析链接目标、不写目标数据、不提交启动路径。复制遍历也拒绝这类链接，不把其当作跳过文件。启动设置、运行时临时文件等约定不迁移项不受此规则影响；同一物理目录换路径别名不复制，仍走凭据登记。
- 内置模型配置的写入锁与原子写临时文件不属于迁移数据；正式缓存文件仍按同名不覆盖规则迁移。
- 中断不等于损坏。已有库要用匹配的主库和 WAL 进行检查；锁、权限、打开失败或 I/O 异常表示暂不能核验。产物归属不明或数据不可核验时保留两侧，不自动删、覆盖或重建，也不把可疑文件当作普通的已有目标文件跳过。
- 重试时，只有确知从未生效且归属本次迁移的半成品才自动清理；清理后同一次保存继续。指针又指回源不能证明某个已完成目标从未被用过，旧记录无法证明时不自动删。
- 只有目标原有的任务库确认损坏才弹窗「移开坏库并继续 / 取消」（默认取消）。锁、权限和 I/O 异常不是损坏。确认期间不持数据库及设置锁；继续时重新核对归属及同一组主库和配套文件。变化导致旧确认失效。
- 继续前确认源库完整可用，并先记录移动意图。把目标坏库与对应的 `-wal`、`-shm`、`-journal` 移到同盘恢复目录，只移动，不另做整库备份；重试先对账再续做。其他目标文件不动。一次保存继续迁入正常库，校验后再切路径；不自动合并坏库独有状态。失败或取消后的首次重选目录应立即保留。
- 运行中断后先由 SQLite 恢复 WAL。残留非空 WAL、已核验归属的选中迁移记录或 SQLite 启动损坏错误才触发完整性检查。仅发现已知二级索引不一致时，启动 Worker 在同一事务内修复且复查，不改变业务表记录；成功直接进入工作区，不弹窗。确认表或文件损坏、无法核验或修复失败时保留原件，不建空库，走已有启动诊断。断电、系统崩溃和磁盘故障不在本次范围。

### 双窗停写与恢复验收（CDD03）

停写接入点已按当前源码核对，以下为待实现的控制顺序：

1. **Main 协调。** `updateDataBaseDirForWindow` 同步登记请求并冻结新 Host。以 `windowHostProcessMap` 记录现存窗口 Host，覆盖派发前已开始初始化的 Host，以及仍可能写盘的退出中 Host。全部参与者确认后才向发起 Host 发送 `UpdateDataBaseDir`。确认与恢复按请求 ID 及发送进程匹配。
2. **Host 调用。** `exposeServicesOnMessagePort` 是桌面、手机 Web 和配对设备附件的共用 RPC 装配点。新调用在进入业务服务前拦截，已受理调用跟踪到实际完成。`ChannelServer.activeRequests` 保存取消句柄，遇客户端取消就会删除条目，不能用条目数证明业务操作已结束。Host 父端口的调度派发、手动运行和运行结束回写也须纳入，运行态计数只用于判定忙态。
3. **后台调度。** `desktopCronScheduler.ts` 将独立 Scheduler 的 cron 和闲时派发转交 Host，结果再返回 Scheduler；Scheduler 的 `requestTick` 会开始任务库认领，结果处理还会写回状态。先停止本轮新的 tick 和认领，保留已派发任务的结果回传，等结算写入收尾后才确认停写。现有 `scheduler-dispose` 会尝试释放认领并退出进程，是关闭路径。
4. **设置与日志。** Main 的 `mainSettingService` 与 Host 共用启动设置文件，但各有独立的进程内写队列。关闭普通设置写入并等待已受理写入结束后，只给迁移本身保留启动指针提交权限。个性化指令有独立写队列，也须排空。Main 普通与专用文件日志有同步入口，TTFT 和手机日志另有队列；须先关旧根文件写入入口，再等 `flushLocalTtftLogs` 和手机日志 sink 的 `flush` 完成。
5. **失败恢复。** 保持新 Host 冻结，直到参与者确认本轮已解除暂停；再结束请求并允许重试。成功时保持暂停直至完整退出。Host 的资源释放、RPC 取消和设置保存超时均不能替代停写确认。

#### Host RPC 暂停确认

Main 冻结新 Host 后记录现存窗口 Host 与退出中的 Host。等 Scheduler 确认停写后，向仍存活的参与者发出暂停命令。初始化中的 Host 无法确认时中止迁移。复制必须等所有参与者确认，回执按 UtilityProcess、请求 ID 和动作匹配。失败时向已发送暂停的 Host 发恢复命令，等全部恢复或退出后再恢复 Scheduler；恢复失败则要求冷启动。迁移提交成功后，各 Host 保持暂停直到退出。

Main 使用同一个迁移请求 ID 发送暂停与恢复，Host 回报对应操作及结果。每个 Host 的所有附件共用一个入口门禁。通用 RPC 方法没有统一的只读标记，暂停期间拒绝新方法调用，已有事件订阅继续接收事件。取消请求或断开附件后，Host 仍等待已接纳方法返回的 Promise 结束。繁忙或未就绪的 Host 拒绝确认，重复暂停复用在途结果，过期恢复不得解除当前暂停。后台写入和 Main 的本地写入仍由各自控制点收尾。
#### Host 后台任务写入

Host 收到暂停后拒绝新的 cron 和闲时派发。当前已受理的派发、启动重连、运行台账、终态回写、未读状态和手动认领续租必须完成后才能确认。已受理操作可以继续登记后续写入，Host 会反复排空直至无剩余操作。仍持有运行订阅时拒绝迁移，避免终态回写在确认后发生。闲时服务的自动同步也要停止重排，并等待当前同步周期结束。匹配请求的恢复会重新开放派发并启动闲时同步。

#### Scheduler 暂停确认

- Main 登记迁移后，先向当前 Scheduler 发送暂停请求，再等同一请求的成功确认。Scheduler 不可用、拒绝暂停，或发起窗口在等待期间失效时，本次请求不进入复制。失败恢复使用同一个 Scheduler 实例和请求 ID，收到恢复确认后才解除 Main 的迁移门禁。恢复通信失败时，保留重启门禁，由冷启动恢复调度。复制成功后保持 Scheduler 暂停，直至完整退出。

- Scheduler 收到暂停请求后，停止开启新的 tick。已经进入 `claimDue`、`claimManualRuns` 或闲时认领的批次须收尾。已认领但尚未派发的定时和闲时任务沿原仓库接口释放认领。手动批次的认领已增加尝试次数，只释放自动化锁会让手动任务仍等到超时才能重领，因此让已认领批次走原派发和结算流程。跳过错过的执行窗口、重新排程及退避释放也属于在途写入。启动时的 `recoverInterrupted` 同样须收尾，启动回调不得绕过暂停状态开启轮询。
- 已发给 Main 的派发要等对应结果返回，期间保留 Main 和 Host 的结果通道。cron 按 `runId`，闲时按 `offPeakTaskId` 匹配。Main 应区分确定未送达和 Host 退出时受理状态不明。后者须中止本次迁移并走既有认领恢复，不能直接当作未受理重派。
- 收到结果后，还要等 Scheduler 的结算 Promise 结束。cron 会写运行台账、下轮时间或派发失败，并可能释放手动认领。闲时会写运行或终态、释放认领和更新进程内退避。当前两条路径都在异步结算前删除在途记录，集合为空仍可能在写库。只有启动恢复、当前 tick、派发回执及结算全部收尾后才能确认停写，结算失败则中止本次迁移。
- 派发成功仅说明 Host 已接收运行。已接收任务的实际执行及终态写回由 Host 跟踪，仍在执行时按忙态拒绝迁移。失败恢复时，由 Main 在 Host 恢复接收后才解除同一请求的 Scheduler 暂停，合并暂停期间的 wake 并立即触发一轮，复用现有轮询。过期恢复消息不得解除后续请求的暂停。

```mermaid
sequenceDiagram
    participant A as 发起窗口
    participant M as Desktop Main
    participant S as Scheduler
    participant H as 全部现存 Local Host
    A->>M: 保存目标目录
    M->>M: 登记请求，冻结新 Host 和 Main 旧根写入
    M->>S: 按请求 ID 请求停写
    S-->>M: 确认派发与结算结束
    M->>H: 按同一请求 ID 请求停写
    H-->>M: 忙态拒绝，或在途及后台写入收尾后确认
    alt 全部确认
        M->>H: 仅发起 Host 执行复制和启动指针提交
        H-->>M: 返回迁移结果
    end
    alt 成功提交
        M-->>A: 保存成功，全部保持停写直到完整退出
    else 忙态或迁移失败
        M->>H: 解除本次暂停
        H-->>M: 确认恢复
        M->>S: 解除本次暂停
        S-->>M: 确认恢复
        M-->>A: 返回失败，旧根继续可写
    end
```

- 两个窗口都已启动独立 Host。让第二窗任务运行，再从空闲的第一窗保存，检查迁移被拒绝、启动指针保持源路径、目标未生成迁移数据，以及第二窗原任务继续完成。
- 两窗空闲后，从第一窗发起一次失败的迁移。检查旧根继续生效，两窗都能完成会话写入。再次保存成功后，从两个已存在的窗口尝试提交会话输入，确认旧根的任务索引与会话记录没有增加。第二窗再次保存须提示重启，第二目标须保持原样。
- 完整退出并从目标根冷启动，打开迁移前的任务续聊，确认新写入出现在目标根。这些操作以 M8 候选安装包的实机结果作为交付证据。

## 已确认的迁移边界

用户于 2026-08-10 确认以下目标语义：

1. App `.zcode/v2` 与非项目对话 `.zcode/workspace` 一并迁移。
2. 只允许在当前 conversation 已空闲时发起迁移。
3. 保存成功后进入待重启状态；目标产品态应阻止继续向旧 App 数据目录写入。
4. 目标目录已有 ZCode 数据时拒绝迁移，不做逐文件或 SQLite 合并。
5. 完整冷重启后，迁移前任务历史仍可见，并且可以在同一任务中继续对话。
6. `dataBaseDir` 只改变 App 数据目录。CLI 用户资源继续使用实例启动根下的 `.zcode/cli`，项目内
   `.zcode/*` 保持原路径。

### 保存成功后的写入屏障验收

- 启动指针已提交后，Main 在本次进程生命周期内拒绝再次迁移；其他窗口提交新目标时显示已有的重启提示，目标目录不产生迁移数据。迁移期间及提交后，Main 禁止启动新 Host。

用户选择新数据目录时，应用会把旧目录中的任务库、会话记录和配置复制到新目录，并在启动设置中记录新位置。这样重启后仍能看到旧任务并继续使用。只改位置不复制数据会让新目录看起来像空白安装。

- 在两个窗口 Host 都已启动、当前没有运行任务时，从其中一个窗口完成迁移；Main 在返回保存成功前收到所有现存 Host 的屏障确认。
- 保存成功后，在任一旧窗口尝试新建任务/发送消息和修改一项 App 级设置，操作应明确提示“需要重启”，不能落入旧数据根；Main 不得在 pending 状态创建新 Host。
- 对旧根的 `tasks-index.sqlite`、原任务记录和 `logs/` 记录做前后检查，确认保存成功后没有旧根写入；目标新根保留迁移前历史。然后完整冷启动，确认指针指向目标根、原任务可见且能继续。
- 制造一个 Host 无法进入屏障的场景时，迁移不能报告成功或提交启动指针；已进入屏障的 Host 应恢复正常服务。

事件顺序：`Main idle → Main migrating（冻结新 Host 创建）→ 各 Host quiesced/readonly ack → 唯一迁移 Host 复制并原子提交启动指针 → Main restart-pending（保持 Host 屏障）→ Renderer 得到保存成功 → 完整冷启动解除屏障`。迁移失败从 Main 按原 Host 集合释放屏障后返回错误。

### T04 冷启动路径规则与验收

以下规则适用于 Desktop 本地实例。默认库续聊、自定义库路径和双实例隔离分别验收。

| 路径 | 所有者与解析规则 |
| --- | --- |
| 实例启动根 | Desktop Main 在读取启动设置和应用选中根前解析并固定。启动时显式提供的 `ZCODE_DATA_BASE_DIR` 优先，否则使用产品既有默认根。该根确定启动设置指针的位置，以及本地 CLI 用户资源的根。 |
| App 设置选中根 | Main 从固定位置的启动设置读取 `dataBaseDir`。有选择时本次冷启动使用选中根，缺省时使用实例启动根。Main 将生效的 App 根下发给本地 Host，用于 App 数据和任务索引。 |
| CLI 用户配置与默认会话库 | Main 通过内部环境变量 `ZCODE_DESKTOP_INSTANCE_DATA_BASE_DIR` 将实例启动根经本地 Host 传给 Agent。`ZCODE_DATA_BASE_DIR` 继续传递生效的 App 根。CLI 从启动根读取 `.zcode/cli/config.json`。有效库路径缺省或为历史默认字面量 `~/.zcode/cli/db/db.sqlite` 时，使用该根的 `.zcode/cli/db/db.sqlite`。独立 CLI 和远端执行端沿用各自的启动环境。 |
| 显式会话库 | 保留现有配置优先级。Desktop 协议启动的库路径由用户配置和现有环境变量覆盖决定，通用 CLI 仍按入口合并适用的项目配置和 CLI 覆盖。绝对路径原样使用，`~/` 按用户家目录展开，相对路径按现有工作目录规则解析。Main 通过启动根传递默认路径的解析依据，显式库路径仍由 CLI 配置系统决定。 |
| Host 只读探测 | `resolveAgentSessionDbPath()` 用于本地使用证据。按现有环境变量别名优先级检查显式库路径，再读取实例启动根的用户配置。配置文件缺失、字段缺省或有效值等于历史默认字面量时，均探测实例启动根的默认库。确定的绝对路径和 `~/` 路径按 CLI 规则解析。依赖工作区上下文、无法可靠确定时返回未知。缺库按无证据处理，权限和解析错误按现有错误路径处理。探测结果只用于引导判断，Agent 仍负责实际开库。 |

```mermaid
flowchart TD
    Launch["Desktop Main 解析实例启动根"] --> Pointer["从固定位置读取启动设置"]
    Pointer --> App["Main / Host 使用生效的 App 根"]
    Launch --> Host["本地 Host 接收实例启动根"]
    Host --> Probe["Host 只读探测按同一启动根求值"]
    Host --> Agent["Agent 读取启动根的 config.json"]
    Agent --> DB["CLI 应用现有优先级并打开会话库"]
```

| 验收场景 | 操作与通过标准 |
| --- | --- |
| 默认库续聊（CDD01） | 在本地 `desktop-continuous` 项目中完成一轮会话。选空目录保存，立即完整冷重启 Electron、Host 和 Agent。从侧栏打开同一任务，原历史恢复，发送后续消息并完成。对照重启前后的 SQLite `databaseId`，确认 CLI 会话库一致。App 任务索引只在新根推进，选中根未创建 `.zcode/cli`，项目内文件位置保持原样。 |
| 提交后凭据清理失败（CDD01 EACCES） | 在隔离实例中只对路径提交后的迁移凭据删除注入一次 `EACCES`。设置显示保存成功，启动指针仍指向新 App 根，真实完成凭据的迁移 ID 匹配已提交指针。凭据在旧 Electron、Host 和 Agent 退出后仍存在。冷启动核验目标库并清除凭据，原任务恢复历史且能续聊。 |
| 提交前 Host 中断（CDD06 PRECOMMIT） | 在隔离 WDIO 实例启用 `ZCODE_E2E_CDD06_PRECOMMIT=1` 并选用 `cdd06-precommit-` 开头的测试目标。实际迁移 Host 将完成凭据同步并关闭后、提交启动指针前，向目标根写出包含自身 PID 的 `.e2e-cdd06-precommit` 标记并暂停。测试核对目标快照、完成凭据、未切换的指针及唯一窗口 Host PID，终止该 Host 并完整冷重启。原路径仍选中，同一项目和任务可打开原历史，续聊只推进原任务索引。屏障超时以迁移失败退出。 |
| 迁移前副本恢复（CDD06 RESTORE） | 在隔离 HOME 中完成一轮项目任务。等待旧 Electron、Host 和 Agent 完整退出后复制原数据目录，校验 SQLite 快照及原任务项目归属。通过设置页迁移到空目标并核对启动指针，随后在下一次冷启动的进程退出回调中保留迁移后目录，装回迁移前副本。冷启动仍选原根，原设置和项目归属可核对，同一任务恢复历史并可续聊，迁移目标索引不随续聊推进。 |
| 忙态任务迁移拒绝（CDD03） | 在隔离 HOME 中从项目侧栏创建任务，用受控模型流把本轮停在 streaming，再通过设置页保存到空目标。保存必须失败；启动指针保持原根，源库和任务仍可用，目标目录不得出现迁移数据。释放受控流并确认任务回到 idle 后，可重试并完成迁移。不得以保存后立即重启的操作约定代替运行中拒绝。 |
| 自定义库路径 | 在启动根的用户 `config.json` 中指向隔离的自定义库，创建已有会话后执行同样的 App 换根和冷重启。核对配置仍从原路径读取，库路径摘要一致，原任务可续聊。另核对显式环境覆盖仍优先，`~/` 和相对值按各入口既有规则解析。Host 对确定路径只读探测，对无法确定的相对值返回未知。 |
| 双实例隔离 | 在同一 HOME 下用两个不同的显式启动根运行本地实例，分别写入独有会话。只为其中一个实例切换 App 根并冷重启。核对两边的 CLI 配置位置和默认库始终分别属于各自启动根。覆盖缺少 `config.json` 与配置写为历史默认字面量时，Host 均探测各自实例的库。两实例均能续聊自己的任务，另一实例的会话在本实例中不可见。 |

首个自动化 case `CDD01` 验证其中的默认库续聊路径。执行条件为 Desktop
本地 `desktop-continuous`、任务已空闲、目标目录为空、保存后不再执行任何业务操作并立即完整
重启 Electron、Host 与 Agent。

双产品验收使用同一隔离 HOME，分别启动按 `production` 和 `fenjue` 身份构建的桌面端，
启动时不设置 `ZCODE_DATA_BASE_DIR`。分别在界面创建一条任务，核对 ZCode 使用
`$HOME/.zcode`、焚诀使用 `$HOME/.fen-jue-home/.zcode`。两边各自的任务列表、
App 任务索引和 CLI 会话库只包含本产品创建的测试任务。

在 Windows 隔离 WDIO 环境复跑清理失败场景时，从仓库根目录执行：

```powershell
$env:ZCODE_E2E_HOME_DIR = Join-Path ([IO.Directory]::CreateTempSubdirectory('zcode-cdd01-').FullName) 'home'
$env:ZCODE_WINDOWS_VS_GENERATOR = 'Visual Studio 18 2026'
$env:ZCODE_E2E_MOCHA_GREP = 'CDD01 EACCES'
$env:ZCODE_E2E_CDD01_RECEIPT_CLEANUP_FAULT = '1'
$env:ZCODE_E2E_FS_FAULTS = '[{"id":"cdd01-committed-receipt-cleanup","code":"EACCES","operations":["rm"],"pathEndsWith":"/cdd01-custom-data-root/.zcode/v2/.data-directory-migration.jsonl","maxMatches":1}]'
pnpm --filter '@zcode/desktop' exec wdio run wdio.conf.ts --spec './test/e2e/conversation-session/runtime/conversation-session-configurable-data-directory.test.ts'
```

复跑提交前中断场景时，在新的 PowerShell 会话中执行以下命令。

```powershell
$env:ZCODE_E2E_HOME_DIR = Join-Path ([IO.Directory]::CreateTempSubdirectory('zcode-cdd06-').FullName) 'home'
$env:ZCODE_WINDOWS_VS_GENERATOR = 'Visual Studio 18 2026'
$env:E2E_PROVIDER_HTTP_MODE = 'replay'
$env:ZCODE_E2E_MOCHA_GREP = 'CDD06 PRECOMMIT'
$env:ZCODE_E2E_CDD06_PRECOMMIT = '1'
pnpm --filter '@zcode/desktop' exec wdio run wdio.conf.ts --spec './test/e2e/conversation-session/runtime/conversation-session-configurable-data-directory.test.ts'
```

复跑忙态迁移拒绝场景时，在新的 PowerShell 会话中执行以下命令。修复前的 `CDD03a` 仅记录 streaming 时迁移被受理的旧行为；现行 `CDD03` 断言忙态拒绝无副作用，并在同一任务转为 idle 后重试成功。

```powershell
$env:ZCODE_E2E_HOME_DIR = Join-Path ([IO.Directory]::CreateTempSubdirectory('zcode-cdd03a-').FullName) 'home'
$env:ZCODE_WINDOWS_VS_GENERATOR = 'Visual Studio 18 2026'
$env:E2E_PROVIDER_HTTP_MODE = 'replay'
$env:E2E_PROVIDER_REPLAY_FIXTURE_PATH = 'packages/desktop/test/e2e/fixtures/upstream/common.json,packages/desktop/test/e2e/fixtures/upstream/conversation-session/conversation-session-configurable-data-directory.json'
$env:ZCODE_E2E_MOCHA_GREP = 'CDD03'
$env:ZCODE_E2E_CDD03A_BUSY = '1'
pnpm --filter '@zcode/desktop' exec wdio run wdio.conf.ts --spec './test/e2e/conversation-session/runtime/conversation-session-configurable-data-directory.test.ts'
```

```text
old App root + idle task
          |
          | choose empty target + save
          v
restart-required UI
          |
          | no more writes in the old process
          | immediate full cold restart
          v
new App root
          +--> old task history is visible
          +--> same task accepts a follow-up
          +--> App task-index writes stay under the new root
          +--> CLI config and default DB stay under the instance launch root
```

`CDD01` 的 idle 与立即重启是测试前置/时序约束，不代表当前产品已经机械阻止 busy 迁移或保存后的
继续写入；非空目标拒绝也不由该 case 证明。当前 `copyDataDirectory()` 只复制 `.zcode/v2`，尚未
实现本 spec 要求的 `.zcode/workspace` 迁移，因此 workspace 断言单独记录为 bug candidate，不能
把 `CDD01` 的通过解释为完整满足第 1 条。

## 相关代码

| 文件 | 职责 |
|------|------|
| `packages/services/src/paths.ts` | `setDataBaseDir` / `getDataBaseDir` / `getAppConfigDir` / `copyDataDirectory` / Windows 安装目录校验 |
| `packages/services/src/setting/settingService.ts` | `updateDataBaseDir()` — 校验 + 复制 + 持久化 |
| `packages/services/src/setting/setting.ts` | `ISettingService` 接口定义 |
| `packages/shared/src/protocol.ts` | `AppSettings.dataBaseDir` 类型 |
| `packages/shared/src/validation.ts` | zod schema |
| `packages/desktop/build/installer.nsh` | Windows 安装器在写入文件前阻断安装目录内已有 `.zcode` 的安装 |
| `packages/desktop/src/main/index.ts` | 主进程 bootstrap 读取 |
| `packages/desktop/src/main/desktopRuntimeEnv.ts` | `buildHostProcessEnv` 传递环境变量 |
| `packages/ui/src/settingsPageHelpers.tsx` | UI 输入框 + 保存状态管理 |
| `packages/ui/src/SettingsPage.tsx` | 页面级状态 + 服务调用 |
