<!-- translation-source: docs/environment-variables.md; sha256: 83e979f0fdbeaa3794e4612e0d91706c7341ab7f96a56ae813640887601facaa -->
<a id="environment-variables"></a><!-- translation-anchor -->

# 环境变量

[English](environment-variables.md) | 简体中文

<a id="quick-rules"></a><!-- translation-anchor -->

## 速查规则

- 公共客户端环境变量：仅限 `NEXT_PUBLIC_*`，在 `common/src/env-schema.ts` 中验证（通过 `@codebuff/common/env` 使用）。
- LLM 提供商密钥：在 `packages/internal/src/env-schema.ts` 中验证（通过 `@codebuff/internal/env` 使用）。托管后端的数据库、身份验证和邮件服务器机密已从本仓库移除。
- 运行时/操作系统环境变量：传递带类型的快照，避免在整个代码库中到处读取 `process.env`。
- `OPENBUFF_ASCII=1` 或 `TERM=dumb` 会让工作区标题使用 ASCII 分隔符与截断标记，并在工作区扩展视图中使用 ASCII 截断标记。文件内容和其他视图仍可使用 Unicode。
- `OPENBUFF_WORKSPACE_HOST` 是仅为初始持久工作区窗格设置的内部身份标记，Openbuff 启动时会读取并移除它。
- `OPENBUFF_WORKSPACE_BENCHMARKS=1` 启用工作区延迟、清单与磁盘夹具测试。
- `OPENBUFF_REDUCED_MOTION=true`（或 `1`）使 CLI 光标和活动标签保持静止。运行状态和 Stop 仍然可用。
- `IPINFO_TOKEN` 仅与旧版/上游托管流程有关。Openbuff 本地/BYOK CLI 使用不需要它。
- `CODEBUFF_FULL_TELEMETRY=true` 或 `CODEBUFF_FULL_TELEMETRY_IDS=user-id,email@example.com`
  会禁用客户端分析采样，以便有针对性地调试。请谨慎使用，因为它可能发送完整的 CLI 日志载荷。

<a id="env-di-helpers"></a><!-- translation-anchor -->

## 环境变量依赖注入辅助工具

- 基础契约：`common/src/types/contracts/env.ts`（`BaseEnv`、`BaseCiEnv`、`ClientEnv`、`CiEnv`）
- 辅助工具：`common/src/env-process.ts`、`common/src/env-ci.ts`
- 测试辅助工具：`common/src/testing-env-process.ts`、`common/src/testing-env-ci.ts`
- CLI：`cli/src/utils/env.ts`（`getCliEnv`）
- CLI 测试辅助工具：`cli/src/testing/env.ts`（`createTestCliEnv`）
- SDK：`sdk/src/env.ts`（`getSdkEnv`）
- SDK 测试辅助工具：`sdk/src/testing/env.ts`（`createTestSdkEnv`）

<a id="loading-order"></a><!-- translation-anchor -->

## 加载顺序

Bun 按以下顺序加载（最后加载的优先级最高）：

- `.env.local`（由 Infisical 同步的机密，已被 gitignore 忽略）
- `.env.development.local`（端口等工作树覆盖配置，已被 gitignore 忽略）

<a id="openbuff-and-codebuff-environment-variables"></a><!-- translation-anchor -->

## Openbuff 和 Codebuff 环境变量

仅记录代码中已实现的环境变量。在分支过渡期间，部分 `CODEBUFF_*` 名称仅作为旧版兼容别名或现有内部名称继续受支持：

- `OPENBUFF_LOCAL_MODE` 控制本地/BYOK 模式。**不支持** `CODEBUFF_LOCAL_MODE`（已在 BYOK 清理中移除）。
- `OPENBUFF_PROVIDER_CONFIG` 指向提供商配置 JSON。**不支持** `CODEBUFF_PROVIDER_CONFIG`（已在 BYOK 清理中移除）。
- `OPENBUFF_INTELLIGENCE_BINARY` 在受支持的宿主上指定可信本地索引可执行文件的绝对路径。`OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE=1` 要求自动选择时原生后端可用。
- `OPENBUFF_SDK_NATIVE_MODE` 选择 SDK 构建打包方式：`host`（未提供资源目录时的默认值）保留同级边车程序；`production` 要求在 `dist/native/<target>/` 下提供全部五个目标。
- `OPENBUFF_SDK_NATIVE_ASSETS_DIR` 是 SDK 构建输入目录的绝对路径，恰好包含 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64` 和 `win32-x64`，各目录均有原生可执行文件和 `repository-intelligence-manifest.json`。设置它会将模式默认为 `production`；暂存前检查清单、哈希与可执行文件目标头。生产发布候选包要求完整的目标集合。
- `OPENBUFF_SDK_INTELLIGENCE_BINARY` 可在 SDK `host` 模式中选择边车程序的构建输入。生产模式拒绝这种单二进制覆盖。这些 SDK 构建变量不是消费者运行时查找路径。
- `OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256` 为仓库基准测试启用本地混合检索测量。请设置本地 Ollama 服务中已安装的 `qwen3-embedding:0.6b` 模型的小写摘要。基准测试会检查模型身份，并记录缺失或降级的测量结果。
- `OPENBUFF_REPOSITORY_AUTHORITY_SOCKET` 为具有原生守护进程存储绑定的工作树选择绝对 Unix 套接字路径或本地 Windows 命名管道（`\\.\pipe\openbuff-authority-<name>`）。SDK 从捕获的宿主环境中读取它。切换之前，SDK 运行及其分离工作会一直保持守护进程登记，直到清理完成，而 TS 变更代理会为各次写入单独登记。切换之后，SDK 文件变更、规范化索引发布和私有轮次快照都使用守护进程。托管工作树面板使用同一个套接字来承担工作器的管辖、保存验证回执，以及发布到专用本地 Git 引用。
- `OPENBUFF_WORKTREE_VALIDATION_COMMAND` 是宿主为托管 Worktrees 面板提供的 JSON argv 数组。第一个元素是可执行文件的绝对路径。确认发布时，Openbuff 会在每个选定的检出目录中以同一份捕获的契约运行该命令，并要求具有匹配的成功回执。
- `OPENBUFF_TELEMETRY=0`（也接受 `false` 或 `off`）禁用运行时分析。也支持以 `DO_NOT_TRACK=1` 作为标准兼容退出方式。交互式本地 CLI 目前不发送分析数据，但这些控制项也涵盖集成所使用的共享运行时代码。
- `CODEBUFF_API_KEY` 是用于 Codebuff API 身份验证以及仍测试该兼容路径的在线测试的旧版上游兼容名称。Openbuff 本地/BYOK 提供商模式不需要 Codebuff API 密钥。
- `OPENBUFF_GIT_BASH_PATH` 是 SDK 终端命令辅助工具用于覆盖 Windows bash 路径的主要变量。`CODEBUFF_GIT_BASH_PATH` 继续作为兼容回退。
- `OPENBUFF_EDIT_BLOCKS` 控制 `edit_transaction` 的 `edits` 载荷是否接受纯文本 SEARCH/REPLACE 编辑块。它**默认开启**（自 2026-10-18 起）：未设置该变量时，除 JSON 数组形式外也接受块载荷。将其设为 `0`、`false` 或 `off`（不区分大小写，或设为空）以禁用块格式；设为 `1`、`true`、`yes` 或 `on` 则保持启用。未知的非假值也视为启用——只有显式假值才会禁用。启用时，提供商模式会为块载荷增加一个字符串分支；禁用时，工具接口与引入此功能前的 JSON 数组接口完全相同。
- `OPENBUFF_PROCESS_SUPERVISION` 控制子代理是否在独立的受监督子进程中运行。只要能够启动受监督子进程，它就**默认开启**：即在 Linux 或 macOS 上通过 Bun 从源码运行（磁盘上存在子进程入口文件）时。在 Node 下、编译后的 CLI 二进制文件中以及 Windows 上无法启动该子进程，因此子代理在进程内运行；在这些环境中显式将该变量设为 `1`、`true`、`yes` 或 `on` 会记录警告，并仍在进程内运行。将其设为 `0`、`false`、`no` 或 `off`（不区分大小写）会始终在进程内运行子代理；其他任何值都保留默认行为。此前此标志为选择启用（未设置时关闭）。开启监督时，默认接入点会在派生沙箱内的 Unix 套接字上启动父→子 RPC 桥，受监督子进程运行**实际的**代理循环，其父进程回调依赖（LLM 提示、客户端回调、数据库/计费调用）通过该桥提供；传输层的子进程崩溃最多重试 3 次。只有没有桥接套接字的派生——例如不提供父进程处理函数表的自定义接入点——才会返回结构化的不支持依赖项回执，而不执行运行。
- `OPENBUFF_AGENT_BROWSER_PATH` 为渲染后的 `researcher-web` 读取选择宿主的原生 `agent-browser` 可执行文件。请使用经过验证的 `agent-browser` **0.41.2** Linux x64 GNU 二进制文件的绝对路径，而非 Node 启动器。未设置时，Openbuff 会在宿主 `PATH` 的绝对路径条目中查找同一固定版本的字节内容。`CHROME_PATH` 或 `CHROMIUM_PATH` 可用于选择 Chrome/Chromium 可执行文件。Openbuff 不会在运行期间安装浏览器或 `agent-browser`。
- `CONTEXT7_API_KEY` 是可选项，仅供 `read_docs` 工具（Context7）使用。未设置或为空白时，请求不带 `Authorization` 头。如果 Context7 随后返回 401/403，`read_docs` 会返回 `status: 'auth_required'` 并指出此变量；429 则返回 `rate_limited` 和 `retryAfterSeconds`。可在 https://context7.com/dashboard 获取密钥。
- `CODEBUFF_CHATGPT_OAUTH_TOKEN` 是旧版 ChatGPT OAuth 令牌名称。`OPENBUFF_CHATGPT_OAUTH_TOKEN` 已实现为别名；SDK 按 `CODEBUFF_CHATGPT_OAUTH_TOKEN ?? OPENBUFF_CHATGPT_OAUTH_TOKEN`（`sdk/src/env.ts`）解析，因此旧名称优先于别名（与 API 密钥的顺序相反）。
- `NEXT_PUBLIC_CODEBUFF_APP_URL` 仍是必需的公共应用 URL 字段。`NEXT_PUBLIC_OPENBUFF_APP_URL` 已在 `common/src/env-schema.ts` 中实现为可选的公共客户端环境字段，但当前访问器仍要求并读取 Codebuff 命名的 URL 作为主要应用 URL。

`CODEBUFF_API_KEY` 充当运行时回退（`sdk/src/env.ts` 中的 `OPENBUFF_API_KEY ?? CODEBUFF_API_KEY`，以 Openbuff 为主）。`CODEBUFF_CHATGPT_OAUTH_TOKEN` 也有一个 `OPENBUFF_*` 别名，但优先级相反（以旧名称为主）。`OPENBUFF_GIT_BASH_PATH` 优先于旧版 `CODEBUFF_GIT_BASH_PATH` 回退。

上下文预算和主动检索行为仍采用代码默认值（没有新增环境变量）。
渐进式提示披露完全没有环境变量：
`progressivePromptDisclosure` 和 `progressiveToolDisclosure` 是 `createBase2`
选项（不是 JSON 配置键）；两者均默认为 `true`，且没有环境变量。
`progressiveToolDisclosure: false` 恢复完整的静态工具接口。
`unlockedTiers` 用于预设一个静态层级子集，而渐进模式从
CORE 开始，通过 `tool_search`/`tool_load` 暴露当前模式允许的更多层级。
只有关卡修复预算具有可选的环境变量试用开关：

- `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS`——可选的正整数字符串，
  限制审查者→修复→重新审查循环的轮数（最大 `20`）。未设置或无效 →
  **无限制**（受进展关卡控制）。显式的
  `createBase2({ maxReviewerRepairRounds })` 始终优先于环境变量。
  在仅允许 LOOKS_GOOD 才能结束的规则下，NON_BLOCKING 发现仍会消耗轮次计数。
- `OPENBUFF_MAX_REPAIR_ROUNDS`——可选的正整数字符串，限制
  验证钩子的修复编辑器轮数（最大 `20`）。未设置或无效 →
  **无限制**（受进展关卡控制）。显式的 `createBase2({ maxRepairRounds })`
  始终优先于环境变量。
- `OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS`——可选的正整数字符串，
  限制专家→修复→重新审查循环的轮数（最大 `20`）。未设置或无效 →
  **无限制**（受进展关卡控制）。显式的
  `createBase2({ maxSpecialistRepairRounds })` 始终优先于环境变量。
- `OPENBUFF_MAX_MISSING_OUTPUT_RETRIES`——可选的正整数字符串，
  限制结构化输出代理在结束轮次却未调用 `set_output` 后
  被重新提示的次数。未设置或无效 → **无限制**
  （仅受已配置的步数上限约束）。`openbuff.json` 中有效的 `maxMissingOutputRetries`
  优先于环境变量。
- `OPENBUFF_MAX_REVIEWER_NO_VERDICT_RETRIES`——可选的正整数字符串，
  限制审查者未返回符合模式的有效裁决后可重试的次数，达到上限后才会
  提供需用户授权的 BYPASS REVIEWER 退出途径（最大 `10`）。未设置或无效 →
  次数**无限制**；对于未改变的快照，相同的拒绝仍可因不收敛而停止。显式的
  `createBase2({ maxReviewerNoVerdictRetries })` 始终优先于环境变量。
  不显示在 `/context` 的关卡修复预算展示中。
- `OPENBUFF_MAX_SPECIALIST_NO_VERDICT_RETRIES`——可选的正整数字符串，
  限制专家未返回符合模式的有效裁决后可重试的次数，达到上限后才会
  提供需用户授权的 BYPASS REVIEWER 退出途径（最大 `10`）。未设置或无效 →
  次数**无限制**；重复的等价失败仍受关卡的收敛检查约束。显式的
  `createBase2({ maxSpecialistNoVerdictRetries })` 始终优先于环境变量。
  不显示在 `/context` 的关卡修复预算展示中。

除非代码已经实现，否则不要记录 `OPENBUFF_*` 别名。

<a id="releases"></a><!-- translation-anchor -->

## 发布

发布脚本读取 `OPENBUFF_GITHUB_TOKEN`（主要变量）或 `CODEBUFF_GITHUB_TOKEN`（兼容回退）。
