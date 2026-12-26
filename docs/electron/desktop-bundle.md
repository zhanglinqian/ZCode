# Desktop 打包参数

`pnpm bundle:desktop` 现在支持通过参数指定目标操作系统和 CPU 架构，用来驱动不同平台的桌面端打包。

## 桌面 stdio Agent 字节码试验

`pnpm dev:desktop:bytecode` 复用普通 Dev 的完整构建，然后用当前安装的 Electron
Node 模式预编译 `apps/zcode-cli/packages/cli/dist/zcode.cjs`，生成同目录的
`zcode.bytecode.cjs` 加载器、`zcode.bytecode-<sha256>.jsc` 和
`zcode.bytecode-runtime-<sha256>.cjs`。普通 `pnpm dev:desktop` 继续运行 JS，
用于同一版本、同一工作负载下的 A/B 比较。仅重新生成字节码可执行
`pnpm build:desktop-agent:bytecode`（先确保普通 CLI bundle 已更新）。

构建/字节码格式由 desktop 构建脚本持有；入口选择仍由既有 Agent command resolver
持有。Dev 启动器通过 `ZCODE_DESKTOP_AGENT_BYTECODE=1` 向 Host 传递选项；它只影响
Electron 内的工作区 CLI bundle，不影响显式 Agent command、SSH/WSL 的原生 Agent
或正式打包流程。该变量不是 CLI 的产品功能参数，完整约定见
[Agent Server spec](../../apps/zcode-cli/docs/design/v2/zcode-protocol-agent-server.md)。

```text
Dev 构建 → 普通 zcode.cjs → 匹配的 Electron Node 编译 → 字节码 + 加载器
Host command resolver → Electron Node 加载器 → 原 app-server --stdio
                                         └→ 原 session/queue/stream owner
Host storage Worker → 普通 zcode.cjs --prepare-storage → 原存储启动门禁
```

加载器必须在执行 CLI 前校验 Electron/Node/V8、平台、架构、V8 缓存标识及字节码摘要；
不匹配、缺失或缓存拒绝必须报错，不能静默回退 JS。预编译禁止执行用户 CLI；加载器
不向 stdout 打印诊断，不改变 argv、cwd、模块相对路径或 stdio 生命周期。
存储准备 Worker 保留 JS 入口，避免不同 Electron 进程类型的 snapshot 不兼容；桌面
continuous、手机 replayable 的 owner/恢复边界保持原约定。

此试验使用等长 ASCII 空格占位，并关闭懒编译和字节码回收，尚未移除 V8 的源码引用。
不承诺堆占用下降，也不作为源码加密方案；普通 JS 仍留在开发目录用于对照与存储准备。
验收需覆盖 CommonJS/动态 import、argv/资源路径、动态生成函数的 toString、错误路径、
运行时不匹配/损坏、真实 stdio 握手和 EOF。对比记录运行时、bundle 摘要、启动耗时、
GC 后 heapUsed 和 RSS；用户截图的 Strings 分类不能直接等同于源码占用。

## 默认行为

不传参数时，保持现有默认值：`mac` + `arm64`。

```bash
pnpm bundle:desktop
```

## 阶段耗时与提速约束

`bundle.mjs` 的阶段顺序是：资源准备（`prepare:runtime-assets`）→ 产物编译
（`build:no-runtime-assets`）→ `electron-builder` 出包。资源准备**只执行一次**：
desktop 包的 `build` 脚本等于 `prepare:runtime-assets + build:no-runtime-assets`，
bundle 入口已经单独跑过 prepare，若再调 `build` 会把资产准备整体重跑一遍
（Windows 实测 agent bundle 全量重建 176-216s，重复即浪费 3-4 分钟）。
bundle 因此只调 `build:no-runtime-assets`；`--skip-prepare` 也因此真正生效
（此前它会被 `build` 内含的 prepare 抵消）。

2026-11-28 ROG-9（Windows x64）实测分段耗时：

| 阶段                      | 耗时     | 说明                                              |
| ------------------------- | -------- | ------------------------------------------------- |
| `prepare:runtime-assets`  | ~205s    | 其中 agent bundle 全量重建 176.5s 占绝对大头      |
| `build:no-runtime-assets` | ~90s     | tsup（main/host/preload 等）+ vite renderer       |
| `electron-builder`        | 215-439s | 含 asar 打包、依赖注入、afterPack 清理、NSIS 压缩 |

已知 Windows 专属慢点与后续提速方向（未实施）：

- afterPack 的 sourcemap 清理需要把整个 `app.asar`（约 385MB）解包再重打，
  Windows 实测解包单步 162s，是 `electron-builder` 阶段的主要开销；
- agent bundle 每次全量重建 CLI 18 个子包与 10 个插件包（`tsc`），
  `apps/zcode-cli/turbo.json` 已开 `cache: true`，切 turbo 构建可命中缓存；
- Windows 上大量小文件写入受 Defender 实时扫描影响，构建机排除构建目录与
  临时目录可显著降低解包/打包耗时。

## 打包提速改造（2026-11-28 实施）

### afterPack：asar 内存定向重写替代解包重打

`files` 配置的 `!**/*.map`（`electron-builder.config.js` `PACKAGING_PRUNE_PATTERNS`）已在
打包层排除全部 sourcemap 文件，`app.asar` 内不含 `.map`。afterPack 解包重打的唯一实际
工作是把少数第三方依赖 JS 里残留的 `sourceMappingURL` 注释剥掉（实测运行时闭包依赖里
仅个位数文件命中，如 undici 2 个文件）。为此把 385MB 归档解包成数万小文件再重打，
是本阶段最大开销（解包单步 162s）。

改造后 `cleanupPackagedSourcemaps` 的 asar 路径：

1. `getRawHeader` 读取文件树（毫秒级）。
2. 整个 asar 读入内存 Buffer，按 header 的文件节点直接读内容切片，逐个 JS/CSS 检查
   `sourceMappingURL` 注释；`.map` 按头部剔除。
3. 无任何需清理项时**不动原文件直接返回**（此前无条件解包）。
4. 需要清理时按原插入顺序（header JSON key 序 = 内容区顺序）用
   `createPackageFromStreams` 重建：未变文件零拷贝复用内存切片、命中文件提交剥离后的
   Buffer（offset/size/integrity 由 asar 官方插入接口重算），写临时文件后原子替换。

约束与不变量：

- 注释剥离的正则与命中判定逻辑不变（`stripSourceMappingUrlComments` 复用）。
- `app.asar.unpacked`、目录 `unpacked` 标记、symlink 节点、空文件全部按原样保留。
- `pruneStagingDirectory`（`ZCODE_PRUNE_PACKAGED_PLATFORM_DEPENDENCIES=1` 的可选平台裁剪）
  仍走原解包路径——该开关默认关闭，启用时不享受本次提速。
- 内存重写失败必须让打包失败可见，不静默回退解包路径。
- 工程回归测试（`packages/desktop/test/packagedSourcemapCleanup.test.ts`）用合成 asar
  固定覆盖：注释剥离、`.map` 剔除、unpacked/嵌套目录/空文件保留、无命中时原文件不被
  触碰，并与旧解包路径的产物做逐文件内容对比。

### agent bundle：turbo 模式与插件 runtime 源 hash 复用

- `build-desktop-agent-cli.mjs` 已有 turbo 构建模式（`ZCODE_DESKTOP_AGENT_BUILD_MODE=turbo`，
  走 `turbo build:desktop-agent`，`turbo.json` 缓存命中时几乎瞬时），默认普通路径逐包
  `tsc`。产物一致性验证通过后本地/CI 默认启用 turbo（见下文实验记录）。
- `prepare-agent-node-bundle.mjs` 的官方插件 runtime 此前每轮全量 `tsc`（历史上有过
  stale dist 被打进包的事故）。改为**源 hash 复用**：对插件源文件清单计算 sha256，
  与 `dist/.zcode-build-hash` 一致且产物断言齐全时跳过构建；任一输入变化即全量重建。
  hash 覆盖 `src/**`、`scripts/**`、`plugin.json`、`tsconfig*.json`，不含 `dist/**`。
  `bootstrap:with-remote` 直跑 tsc 路径维持既有「全部重建」行为不变。

### 本地迭代：安装包压缩开关

`electron-builder.config.js` 新增 `ZCODE_BUNDLE_COMPRESSION`（`store` / `normal` /
`maximum`，默认 `normal`）。本地反复打包验证功能时设 `store` 可跳过 NSIS 对数百 MB
载荷的单线程压缩；正式发布保持默认，不改变产物形态。

### 实验与实测记录（2026-11-28，ROG-9 / Windows x64）

- **turbo 模式实验**（`ZCODE_DESKTOP_AGENT_BUILD_MODE=turbo`）：
  - 耗时：normal 96s → turbo 冷启动 54s → turbo 缓存命中 12s（-88%）。
  - 一致性：turbo 自身确定性成立（两次 turbo 产物逐文件 sha256 一致）；
    但 **normal 与 turbo 的 `zcode.cjs` 存在结构性差异**——标识符归一化骨架对比显示
    turbo 版多出一个 ESM→CJS 互操作 helper（require shim），两侧大小差约 0.04%
    （15,815,195 vs 15,808,329 字节）。差异大概率来自两条路径下 workspace 依赖的
    解析/构建顺序不同。
  - **决策：turbo 保持 opt-in，不默认切换。** 本地要提速的开发者显式设置环境变量即可；
    切换默认需要先完成两条链路 bundle 的等价性专项验证（metafile 模块清单对比 +
    功能冒烟），由上游统一决策。
- **asar 内存重写**：工程回归测试 5/5 通过（`packagedSourcemapCleanup.test.ts`），
  其中「与旧解包路径产物逐文件 sha256 一致」的对比用例固定覆盖序列化正确性。
  electron-builder 阶段的 afterPack 清理从解包重打（162s+）降为内存改写（秒级），
  全阶段收益待下次完整打包实测回填。
- **插件源 hash 复用**：`prepare-agent-node-bundle.mjs` 已实现；复用生效时日志输出
  `runtime unchanged, reusing dist (hash match)`。任一源输入（排除 `dist*`/`node_modules`
  /`.turbo`/`.git`）变化即全量重建，`bootstrap:with-remote` 路径行为不变。
- **压缩开关**：`ZCODE_BUNDLE_COMPRESSION=store` 供本地迭代；非法值在 config 加载时抛错。

## 显式指定目标平台

命名参数：

```bash
pnpm bundle:desktop -- --os mac --arch x64
pnpm bundle:desktop -- --os win --arch x64
pnpm bundle:desktop -- --os linux --arch arm64
```

位置参数：

```bash
pnpm bundle:desktop -- win arm64
```

## 支持值

- `os`: `mac` / `win` / `linux`
- `arch`: `x64` / `arm64`
- Linux 可选 `--linux-target <AppImage|deb|rpm|pacman>`，只构建指定的 electron-builder target；未传时使用配置中的全部 Linux targets。

例如焚诀发布只构建 AppImage：

```bash
ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 \
  pnpm bundle:desktop -- linux x64 --linux-target AppImage
```

同时兼容常见别名：`macos`、`darwin`、`windows`、`amd64`、`aarch64`。

## CI / 脚本场景

如果不方便传 CLI 参数，也可以使用环境变量：

```bash
ZCODE_TARGET_OS=linux ZCODE_TARGET_ARCH=x64 pnpm bundle:desktop

正式发版打包不再注入可配置的 generic update feed。新版客户端运行时使用服务端 manifest provider；`electron-builder` 的 generic `publish.url` 只保留本地占位。打包应用通过既有 endpoint 解析更新检查接口，忽略 `ZCODE_UPDATE_FEED_URL` 和 `--zcode-update-feed-url`；只有未打包开发态可以通过这两个入口覆盖完整 manifest URL。
```

## 预检查

如果只想确认最终会执行哪个目标组合，可以先跑 dry run：

```bash
pnpm bundle:desktop -- --os linux --arch x64 --dry-run
```

## CI 拆阶段打包

GitLab CI 里会先单独执行资源准备和桌面端 build，再调用 bundle 真正出安装包。
这时可以用下面两个参数跳过重复步骤：

```bash
pnpm bundle:desktop -- --os mac --arch arm64 --skip-prepare --skip-build
```

等价环境变量：

```bash
ZCODE_SKIP_PREPARE=1 ZCODE_SKIP_BUILD=1 pnpm bundle:desktop
```

## 生产产物安全收口

- `packages/desktop/scripts/run-production-build.mjs` 必须为 `tsup` 和 `vite build` 显式注入
  `NODE_ENV=production`。
- 生产构建开始前必须清理 `out/main`、`out/host`、`out/preload`、`out/renderer` 和 dev ready
  markers，但保留 `out/metadata`。原因是 tsup 不会自动删除旧 chunk，历史未压缩产物会被
  `electron-builder` 的 `out/**/*` 重新带入安装包。
- `packages/desktop/tsup.config.ts` 在生产态必须对 `main`、`host`、`preload` 三组 Node 产物开启
  `minify`，关闭 `sourcemap`，并设置 `legalComments: "none"`，避免发布包保留源码注释或
  `sourceMappingURL=*.map` 入口。
- `packages/desktop/electron-builder.config.js` 的 `afterPack` 需要继续清理最终资源里的 `*.map` 和
  JS/CSS `sourceMappingURL` 注释。原因是 electron-builder 的 `files` 裁剪只能覆盖主包文件，
  afterPack 运行时依赖注入、`app.asar.unpacked` 和 `extraResources` 仍可能重新带入第三方
  sourcemap 尾注。
- `packages/desktop/scripts/bundle.mjs` 的 `requiredRuntimeModules`（产物机械校验）必须是
  `packages/desktop/electron-builder.config.js` 的 `REQUIRED_ASAR_RUNTIME_MODULES`（afterPack 注入）
  的子集。原因是校验只判断模块在不在 app.asar 里，真正把依赖闭包补进产物的是 afterPack 注入；
  只加校验不加注入时，没有任何环节负责补齐该模块的子依赖，只能等打包末尾失败。
  注入名单按 `package.json` 依赖闭包递归展开，已在产物里的模块会被跳过，重复登记不会改变产物。
- 开发态仍保留 tsup sourcemap，方便本地调试 main/host/preload；生产态不生成也不暴露 sourcemap。
