# 焚诀执行引擎登录与 API Key 管理方案

> 2026-12-25 · 首期已随 macOS 预览 `4.2.7-a.25` 发布，待真实 CLI / 设置页验收 · 基线 `feat/20261224-unified-engine-management` `753071f0`。是[焚诀第三方执行引擎管理扩展方案](./焚诀第三方执行引擎管理扩展方案.md)的账号/凭据深度扩展，不改变现有四引擎统一管理合同、各 CLI 安装机制或运行时选择边界。相关：[焚诀 Codex CLI 管理方案](./焚诀Codex管理方案.md)、[WorkBuddy 与 MiniMax Code 执行引擎接入方案](./焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md)。

## 1. 结论

四个外置 CLI 都支持“浏览器/OAuth 登录或 API Key 使用”，但不是全部支持用户名+密码，也不是四个都能从焚诀安全代填 API Key。

| 引擎 | 官方浏览器账号登录 | 官方 API Key / Token 方式 | 是否支持用户名+密码 | 焚诀当前能力 |
| --- | --- | --- | --- | --- |
| **Codex** | `codex login`，ChatGPT OAuth（浏览器 PKCE、device code） | `codex login --with-api-key`，API Key 经 stdin；也支持 `OPENAI_API_KEY` 等环境方式 | **不作为官方主认证方式**；OAuth 在浏览器完成，未发现账号密码由 CLI 收集的正式流程 | 账号卡已支持 ChatGPT OAuth 登录/取消/退出；API Key 尚未提供 UI |
| **DSH** | `dsh web` 的账号服务支持 browser sign-in，凭据落 `$DSH_HOME/.credentials.yaml` 的 credential seam | `DEEPSEEK_API_KEY`；也可在 Models 页写入凭据，或走 `llm-deepseek-api-key` 路由 | **不需要也不应收集**用户名+密码；账号登录由系统浏览器授权 | 只显示 `DEEPSEEK_API_KEY` 是否配置；尚无设置/更换/清除和账号登录桥 |
| **MiniMax Code** | `mcode login`（`--region cn|global`）；OAuth 2.0 Device Authorization Grant + PKCE，浏览器完成 | `mcode provider add --api-key-env <ENV>` 配置 BYOK；支持 `openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai` | **不提供账号密码表单**；账号授权在浏览器完成 | 已有 `mcode login/logout`；尚无 BYOK API Key 配置 UI |
| **WorkBuddy CLI（CodeBuddy Code）** | WorkBuddy App 管理账号；CLI 本身官方文档确认支持 `CODEBUDDY_AUTH_TOKEN`（OAuth bearer）和 `CODEBUDDY_API_KEY` | `CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_API_KEY`、`apiKeyHelper`；第三方模型还需 `CODEBUDDY_API_KEY` + `CODEBUDDY_BASE_URL` | **不收集用户名+密码**；应用内登录或外部 token/key | 只有“由 WorkBuddy App 管理”说明，尚无 token/key 设置入口 |

注意：`codebuddy --serve` 的 `--auth password` 是 HTTP 服务访问密码，不是模型账号登录，不能放进“账号登录”实现。

## 2. 已核实事实与官方来源

### 2.1 Codex

- 官方认证页说明本地工作支持 **Sign in with ChatGPT** 与 **API key** 两种方式；没有以用户名+密码为主流程的 CLI 表单。
- 上游 `codex-rs/cli/src/login.rs` 实现：
  - `codex login`：ChatGPT browser OAuth（PKCE）；
  - `codex login --device-auth`：device code；
  - `codex login --with-api-key`：API Key 通过 stdin 读入并保存；
  - `codex login status` / `codex logout`。
- 当前焚诀 `codex-engine/account.ts` 只调用 app-server 的 `account/login/start {type:"chatgpt"}`，因此只覆盖 ChatGPT 登录，不代表 Codex 没有 API Key 登录。

### 2.2 DSH

- `packages/account/deepseek-account` 用系统浏览器 sign-in，凭据存 `$DSH_HOME/.credentials.yaml` 的 credential seam；登录状态经 account Remote 查询，请求头不暴露给消费者。
- `packages/llm/llm-deepseek-api-key/README.md`：`apiKeyEnv` 默认 `DEEPSEEK_API_KEY`，按请求解析；有 key 时走 `deepseek-official` API-key 路由，没有账号登录也可以使用。
- `packages/llm/llm-deepseek-account/README.md`：`deepseek-account` 路由只认 account sign-in，不回退到 API key；账号路由支持独立模型列表。
- 当前焚诀 DSH ACP 适配器是手写 stdio ACP，并用进程 `DEEPSEEK_API_KEY` 环境变量；尚未挂接 DSH account 服务或凭证 store 写入口。

### 2.3 MiniMax Code

- `mcode login`（及 TUI `/login`）是 OAuth 2.0 Device Authorization Grant + PKCE，浏览器完成；`mcode logout` 退出。
- BYOK 官方文档：`mcode provider add ... --api-key-env <ENV> --use`；支持 OpenAI、Anthropic、MiniMax-compatible 和 Google Gemini 协议。
- 上游 `docs/examples.md` 明确：`--api-key-env` 读取当前环境变量值后**把值存进 active profile 的 `config.yaml`**，不保存变量引用；文件中会有明文 key（POSIX 写 0600，Windows 依赖目录权限）。安全边界必须纳入方案。
- 当前焚诀已经有 `minimaxLogin / logout`，但登录卡与 BYOK 配置是两条路，不应混为一谈。

### 2.4 WorkBuddy / CodeBuddy Code

- WorkBuddy App 启动 CLI 时通过 `gatewaySecretEnv()` 注入网关凭据；外部直接启动 CLI 拿不到 App 注入的凭据。
- 官方文档清楚列出 CodeBuddy 凭据优先级：
  1. `CODEBUDDY_AUTH_TOKEN`：已有 OAuth bearer token（CI/CD 或已有 token）；
  2. `~/.codebuddy/settings.json` 的 `apiKeyHelper`：脚本输出 token；
  3. `CODEBUDDY_API_KEY`：静态 key；
  4. 第三方模型：`CODEBUDDY_API_KEY` + `CODEBUDDY_BASE_URL` 配合 `--model`。
- 官方 CLI reference 没有 `codebuddy login` / `logout` 子命令；因此焚诀 UI 不能伪造“WorkBuddy CLI 账号密码登录”。CLI 的外部化路径应是 **token/key 配置 + ACP 凭据验证**，而不是代 App 做 OAuth。

## 3. 产品规则

### 3.1 统一但不等价

- 统一的是 **操作结果**：查看已配置/已登录、启动授权、取消等待、退出/清除、保存/替换 key、展示能力限制。
- 不同引擎的能力由 capability 描述，不能让 UI 假设四者都有同一种登录：
  - `oauthLogin`：浏览器或设备码授权（Codex ChatGPT、DSH account、MiniMax mcode）；
  - `apiKey`：可配置 provider/API key（Codex、DSH、MiniMax BYOK、WorkBuddy/CodeBuddy token/key）；
  - `appManaged`：由外部 App 管理（WorkBuddy App）；
  - `usernamePassword`：**当前均为不支持**，不做一个看似通用却实际无法工作的账号密码框。
- 不把 API Key 显示为“账号”，不把 App 登录态推断成 CLI 登录态，也不伪造 WorkBuddy CLI 登录命令。

### 3.2 密钥不回到焚诀长期存储

- 目标架构是 **外部 CLI 作为各自凭据的唯一所有者**：
  - Codex：优先沿用官方 `codex login --with-api-key` / app-server 官方登录入口，凭据留在 `CODEX_HOME`；
  - DSH：优先沿用 DSH credential seam / `DEEPSEEK_API_KEY`，由 DSH 自身读取；焚诀只传本次启动所需配置或让用户写入 DSH 的 Models 页；
  - MiniMax：账号走 `mcode login`；BYOK 走官方 `mcode provider add`，但必须明确告知 `config.yaml` 明文风险；
  - WorkBuddy/CodeBuddy：走官方环境变量或 `apiKeyHelper`，凭据由 CLI 自己解析；焚诀不把 token 拼进日志/工作区广播。
- 焚诀不新增平行密钥 vault，不把密钥放进 localStorage、管理结果或 `workspace-config` 快照。UI 只在用户提交时通过一次本机 `manageCodex` 请求把输入交给 Host；应用不把该值写入自己的持久化状态，外部 CLI / credential seam 是对应凭据的持久化所有者。提交后 UI 立即清空输入，Host 不把明文放进返回结果。
- 现有 Provider 模型密钥与执行引擎 CLI 密钥是两套所有权：不能把 ZCode Provider 的 key 自动复制给外置 CLI，也不能把输入的 CLI key 自动写回 Provider 配置。

### 3.3 本地边界

- 登录、key 保存、退出全部限定本机桌面/本机 Host；配对设备白名单继续不含这些动作。
- 浏览器授权 URL 只接受官方 origin；不把 URL 或等待态同步给配对设备。
- 不提前在焚诀 UI 存入 key；key 表单只在用户主动提交时进入单次本机管理调用。
- 日志、错误和信息展示不包含凭据；只展示 provider 名、状态、掩码（若 CLI 自己提供）和官方失败原因。

## 4. 建议的焚诀实现

### 4.1 复用的现有入口

继续复用：

- 本机 `manageCodex` RPC 与 `CodexManagementResult`；
- `packages/ui/src/settings/codex-cli/` 的四引擎设置面板；
- 现有 `EngineManagementAdapter<TInput>` 运行时状态 adapter；
- 现有 `packages/ui/src/hooks/useCodexManagement.ts` 和 `CodexCliSettingsSection.tsx` 的账号/动作状态。

不新建第二套登录 RPC，不让 UI 直接启动子进程，不让每个引擎各自造缓存。账号/凭据状态与动作结果都通过统一管理结果返回；密钥不进入返回对象。

### 4.2 新增动作面（建议）

以下是拟新增的协议能力，名称可在实施时定稿；不暴露明文 key 给 UI 状态回读。

| 动作 | 说明 | 适用引擎 |
| --- | --- | --- |
| `dshAccount` | 读取 DSH account 服务签名状态（只读） | DSH |
| `dshLogin` / `dshLoginStatus` / `dshCancelLogin` / `dshLogout` | 通过 DSH 官方 account 服务启动/取消/退出浏览器授权 | DSH（需要先在隔离 profile 中验证官方入口） |
| `dshApiKeySet` / `dshApiKeyClear` | 通过 DSH credential seam 或官方配置入口保存/清除 DeepSeek API key；UI 只传一次 | DSH |
| `minimaxProviderSet` | 通过官方 `mcode provider add` 添加 BYOK provider，输入 provider/name/base URL/API format/model/key | MiniMax |
| `codexApiKeySet` | 通过官方 `codex login --with-api-key` 或 app-server 等价的官方 API-key 登录入口保存/替换 API key | Codex |
| `codebuddyAuthTokenSet` / `codebuddyApiKeySet` / `codebuddyAuthClear` | 通过官方 CodeBuddy 凭据入口保存/清除 OAuth bearer 或静态 API key | WorkBuddy |

每个动作都要有对应的 capability 标记和失败原因；没有官方可用入口时返回 `unsupported`，不能退化为“写配置文件”。

### 4.3 引擎适配

- **Codex**：现有 `createCodexAccount` 的账号查询/登录/退出已经复用官方 app-server；补 API Key 时优先确认 app-server 是否暴露 `account/login/start {type:"apiKey"}`，否则使用 `codex login --with-api-key` 的官方 CLI 入口。不要直接改 `~/.codex/auth.json`。
- **DSH**：当前实现不接管 browser account sign-in。API Key 只操作 DSH credential seam 中 `refs.DEEPSEEK_API_KEY`，保留 `version`、`records`、其他 refs 与注释，并用私有权限原子写入；读取只产出 `configured / missing` 和「是否存在可清除的本地保存值」，不读取或复制 account token。清除只移除文件中的保存值；若启动环境仍有 `DEEPSEEK_API_KEY`，状态仍为 `configured`，界面不显示文件清除按钮。
- **MiniMax**：OAuth 登录保持现有 `mcode login/logout`；BYOK 用 `mcode provider add` 子进程完成，省略 `--use`，因此不测试连接、不切换默认模型；UI 提示官方会把 API Key 明文保存到 profile `config.yaml`。发现层只返回状态与裸 provider ID，不返回 key；remove 使用 config map 的裸 ID，模型 ID 中的 `custom_provider:` 前缀不用于 provider 删除。
- **WorkBuddy/CodeBuddy**：使用官方环境变量/`apiKeyHelper` 入口。焚诀只写 `CODEBUDDY_API_KEY` 或 `CODEBUDDY_AUTH_TOKEN` 到 WorkBuddy `settings.json` 的 `env`，保留其他设置；清除只移除这两个 env 项，不改 `apiKeyHelper`。若 helper 或启动环境变量仍提供凭据，状态仍为 `configured`。由于 `codebuddy` 没有 login 子命令，账号卡文案改为“WorkBuddy 应用账号” + “CLI 凭据/三方模型配置”两个独立能力，不显示虚假的登录按钮。ACP `authenticate` 只在实际测出可用的 OAuth host 流程后接入。

### 4.4 存储和生命周期

```text
UI 输入一次 key
  → 本机 manageCodex 管理动作（内存中）
  → 官方 CLI / DSH 官方凭据入口
  → CLI 回读状态（只读、不返回 key）
  → UI 显示 configured / missing / signed-in
```

- 配置状态只显示 `configured / missing / signed-in / unsupported`；不在状态里返回 key 或完整 token。
- 退出或清除动作只调用官方 logout / credential clear，不改无关 Provider、模型和 runtime selection。
- 失败不写状态文件；需要重试时用户重新提交，不在缓存中保留 key。
- 密钥一旦进入 MiniMax 的 `config.yaml` 或 DSH `.credentials.yaml`，就明确告知用户它由该 CLI 持有，不能把它宣传成“仅内存”。

## 5. 分阶段实施

### 阶段 1：把已有 OAuth 做完整（最小、可验收）

1. Codex 保持现有 ChatGPT OAuth，并核对 API Key 官方登录入口后提供 `codexApiKeySet`。
2. MiniMax 保持现有 `mcode login/logout`，补完整错误、取消、真实浏览器授权验收。
3. 统一账号卡展示 `signed-in / waiting / signed-out / configured / unsupported`，但不新增 userName/password 字段。

验收：取消、退出、重新登录、key 替换、无网络、浏览器未完成、登录态重启恢复；不泄露 key。

### 阶段 2：API Key / BYOK 配置入口

1. DSH 增加 `DEEPSEEK_API_KEY` 配置/清除入口；若官方 DSH 暴露独立 account sign-in，再接 `dshLogin`。
2. MiniMax 增加 BYOK provider 表单与官方 `mcode provider add` 调用，明确 `config.yaml` 明文和测试行为。
3. Codex 增加 API Key 表单，使用官方 `codex login --with-api-key` / app-server 入口。
4. WorkBuddy 增加 token/API key 配置入口，明确 WorkBuddy App 与 CLI 是两套控制面。

### 阶段 3：统一账号/密钥体验

1. 设置页统一能力标签：`账号登录`、`API Key`、`由 WorkBuddy App 管理`。
2. 前进缓存、错误、审计和配对隔离统一走本机 Host。
3. 等 DSH / CodeBuddy 官方提供稳定 CLI 登录入口后，再接浏览器 OAuth；不以猜测协议实现。

## 6. 验收矩阵（建议）

| 场景 | Codex | DSH | MiniMax | WorkBuddy |
| --- | --- | --- | --- | --- |
| 浏览器 OAuth 登录 | ChatGPT OAuth + 取消/超时 | 确认官方入口后再接 | 现有 `mcode login` | 由 App 管理，不伪造 |
| 静态 API Key | `codex login --with-api-key` | `DEEPSEEK_API_KEY` / DSH 官方凭据 | BYOK `provider add` | `CODEBUDDY_API_KEY` / token |
| 退出/清除 | 官方 logout | 官方 credential clear | `mcode logout` / provider remove | 官方入口或作用域清除 |
| 用户名+密码 | 不支持 | 不支持 | 不支持（OAuth 浏览器） | 不支持 |
| key 不出 Host | 验证日志、RPC、状态无 key | 验证日志、RPC、状态无 key | 验证写 `config.yaml` 前不落盘 | 验证环境变量/helper 不泄露 |
| 配对设备 | 不可操作 | 不可操作 | 不可操作 | 不可操作 |

## 7. 风险与不做

- **不把账号密码做成通用表单**：四个 CLI 都没有可靠的用户名+密码 CLI 登录 API；强行做会产生伪造登录、脚本注入或 token 保存错误。
- **不绕过官方 CLI 写凭据文件**：尤其 Codex / DSH / MiniMax 都有官方凭据入口，直接写文件会绕过迁移、tenant、原子写和权限。
- **不把 API Key 当 OAuth 账号**：UI 上明确区分“账号已登录”和“API Key 已配置”。
- **不读取/回传真实 key**：只回传状态；日志和错误只使用官方错误文本的脱敏版本。
- **MiniMax 明文文件限制**：`mcode provider add` 会把 key 写入 profile `config.yaml`，这是官方行为；产品必须显式告知用户，而不是宣称焚诀安全 vault。
- **WorkBuddy 的 App/CLI 双控制面**：App 注入网关凭据，外部 CLI 只有自备 OAuth token/API key；不能把二者混成一个登录状态。

## 8. 实施记录

- 2026-12-25：首期本机管理动作已完成代码实现，复用 `manageCodex`，为 Codex / DSH / MiniMax / WorkBuddy 增加 API Key 或 BYOK 写入、清除/删除与只读状态；凭据只进入本机 Host 的单次请求和官方 CLI / 凭据配置入口，管理结果不返回明文。DSH 与 WorkBuddy 状态另带 `credentialClearable`，区分可清除的焚诀写入值与环境变量、`apiKeyHelper` 等外部凭据来源。配对设备白名单保持原样。改动尚未提交或发布。
- 验证：bootstrap 凭据回归 7/7；bootstrap `tsc --noEmit` 与根 `pnpm typecheck` 通过；根 `pnpm lint` 0 errors（1451 warnings）；`architecture:check --changed` 0；协议和 UI 定向 lint 0 warnings/errors；桌面 E2E 类型检查通过。pending 的 Codex 设置页用例补了 API Key 输入框断言（password / autocomplete off / 空值禁用），真实 Electron 运行未执行。bootstrap 全量 `pnpm lint` 仍被两处未改文件的 max-lines 错误阻断；本次 CLI 定向 lint 只有既有 `v4-bridge.ts` 超长 warning。
- 待真实验收：当前 shell 的 PATH 找不到 `mcode`，无法确认实际安装版本是否支持 `provider add/remove`；真实 CLI 写入与设置页交互未验。MiniMax 官方当前源码的 provider add/remove ID 语义已核实；remove 使用配置 map 裸 ID。
- 2026-12-25：随 macOS arm64 预览版 `4.2.7-a.25` 发布（实现 `15cd8d38`，版号 `26362c26`）；promote 前清单 SHA `6a1d4765…b061`，切换后 `067ed8f4…9d5`，远端 `[gate] ok`、ZIP / `.sig` Range 206；stable 仍 `4.2.4`，未 git push。
- 2026-12-25：随 Windows x64 预览版 `4.2.7-a.26` 发布（提交 `ff7a8188` / `32f33c8a` / `3f752801`，升版 `435a11b4`）。Windows 兼容：`.cmd` shim 经 `cmd.exe /d /s /c` 启动并逐个加引号（整条命令再包一层外层引号，因 `cmd /s /c` 会剥掉首尾引号），拒绝引号、换行、NUL、`%`；`findMcode` 按文件存在判可执行；`resolveAcpNode` 按平台取 mise 目录（Windows `%LOCALAPPDATA%\mise`）。ROG-9 真实回归 4/4（`.cmd` 启动带空格参数、MiniMax provider add/remove、DSH / WorkBuddy 凭据文件）；promote 以 a.3 摘要 `c54f35f3…0c1` 做 CAS，切换后 `400cc8e0…705`，远端 `[gate] ok`、安装包与 `.sig` Range 206。Windows a.25 已封存未上线（封存后发现 Node 发现缺陷，顺延 a.26）。未验：真实 Windows 设置页与真实 CLI 凭据写入。
