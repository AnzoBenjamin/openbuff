<!-- translation-source: docs/development.md; sha256: 424d224f9ca40b2fb0373d1ed0aa1d881570e208a31b811724554a4185abc033 -->
<a id="development-guide"></a><!-- translation-anchor -->

# 开发指南

[English](development.md) | 简体中文

作为一个自带密钥（BYOK）、本地优先的分支，Openbuff 的开发流程十分精简。由于不强制依赖托管后端或远程额度系统，大多数开发任务都围绕在你自己的机器上、使用自行配置的 LLM 密钥运行的 CLI 和 SDK 展开。

<a id="getting-started-cli--sdk-development"></a><!-- translation-anchor -->

## 快速开始（CLI 与 SDK 开发）

初次接触 Openbuff？请参阅 [Getting Started](getting-started.zh-CN.md)，了解面向最终用户的 CLI 设置（安装与提供商配置）。本指南介绍贡献流程与开发环境设置。

请使用 Bun 1.4.4，该版本固定在 `.bun-version`、工作区清单和
CI 中。使用 `bun upgrade` 升级现有安装，并在安装依赖前确认
`bun --version`。CLI 使用 OpenTUI 0.9.9，
要求 Bun >= 1.3.14。

CI 中的 Node 命令和 npm 发布使用 Node 26.13.1，该版本固定在
`.node-version` 中。复现 Node 特有行为时，请使用此版本。
GitHub 单独管理 JavaScript action 的运行时：当前的重试和制品
相关 action 声明使用 Node 24，而仓库命令在 Node 26 上运行。

在本地开发 CLI 不需要运行 Web 服务器或数据库。只需配置本地提供商，直接运行 CLI 开发任务即可：

1. **安装依赖：**

   ```bash
   bun install
   ```

2. **配置 API 密钥：**
   在 shell 中设置你偏好的 OpenAI 兼容或 Anthropic 兼容提供商的密钥：

   ```bash
   export OPENAI_API_KEY="your-api-key"
   # Or for Anthropic/Claude and other providers:
   # export ANTHROPIC_API_KEY="your-key"
   # export OPENROUTER_API_KEY="your-key"
   ```

3. **以开发模式启动 CLI：**
   ```bash
   bun start-cli
   ```
   这会在当前终端会话中启动终端界面（TUI）客户端，并使用本地 monorepo 源码。

<a id="optional-local-integration-services"></a><!-- translation-anchor -->

## 可选的本地集成服务

Openbuff 的 CLI/SDK 开发不再需要托管 Web 应用、计费系统或 BigQuery 流水线。保留的服务辅助工具仅用于现有软件包在开发期间可能需要的本地集成依赖。

1. **启动服务：**

   ```bash
   bun up
   ```

2. **检查状态 / 停止服务：**

   ```bash
   bun ps    # Check running services
   bun down  # Stop local services
   ```

3. **日志：**
   日志输出写入 `debug/console/`。

<a id="package-management"></a><!-- translation-anchor -->

## 包管理

- 始终使用 `bun` 进行包管理：`bun install`、`bun add <pkg>`、`bun run ...`（避免在工作区内使用 `npm` 或 `yarn`，以保持锁文件一致）。

<a id="running-tests"></a><!-- translation-anchor -->

## 运行测试

运行本地测试套件：

```bash
cd cli
bun run test
```

有关全面的端到端终端测试（需要 `tmux`）：

- 详细的 E2E 测试运行说明见 [`cli/src/__tests__/README.md`](../cli/src/__tests__/README.md)。

<a id="ci-local--pre-push-checks"></a><!-- translation-anchor -->

## CI-local / 推送前检查

在创建 PR 或推送之前，请在本地运行 GitHub CI 的前置门禁：

```bash
bun run check:ci-local
```

这会重新生成工具定义（如果受版本控制的生成文件相对 git HEAD 存在偏移，就会失败——包括已暂存的更改），然后运行 `guard:memory-drift` 和 `guard:sync-agent-config`。当 schema 发生偏移时，重新生成可能会修改工作树——请检查这些文件，并在必要时提交。它还会运行完整的 `agents` 和 `common` 测试套件，以便在推送前发现仅在运行时出现的回归（例如类型检查遗漏的 TDZ 错误）。

<a id="dependency-provenance"></a><!-- translation-anchor -->

### 依赖来源溯源

每个声明的第三方依赖都会与已签入仓库的上游身份记录核对——范围既包括精确固定版本（版本号以数字开头），也包括插入符号、波浪号、`>=`、`*` 版本范围，后者的实际发布版本从 `bun.lock` 中读取：

```bash
bun --cwd=scripts run guard:dependency-provenance
```

对于每个核对的发布版本，该守卫会断言：该版本有对应记录条目；`bun.lock` 中有其条目；`bun.lock` 中记录的 `sha512` 与记录中的完整性校验值相等；记录指向规范的注册表 tarball；记录的 `source` 是这些 tarball URL 所依据的来源（`REGISTRY_ORIGIN`）；记录的上游许可证位于明确列出的 Apache-2.0 兼容 SPDX 允许列表（`LICENSE_ALLOWLIST`）中。`UNKNOWN`——注册表未发布许可证时刷新操作所记录的值——以及任何不在允许列表中的标识符（copyleft、源码可用许可证、复合表达式）都会导致门禁失败，因此添加此类依赖前请审查许可证。如果某个发布版本的上游 `license` 字段不是单一的 SPDX 标识符，则只有在 `LICENSE_EXEMPTIONS` 中显式添加以 `name@version` 为键、并内联说明理由的条目后才能通过。这样，决策在差异中可见，而且版本升级会重新触发审查，而不是继承批准。记录来源断言可防止在记录和锁文件都由镜像生成时，仍将二者当作来自公共注册表的数据进行核对：当 `npm_config_registry` 指向的来源不同于 `REGISTRY_ORIGIN` 时，`--refresh` 会拒绝运行。如果促使某个记录条目存在的依赖已被移除，或某个声明的版本范围完全没有对应的 `bun.lock` 解析结果，检查同样会失败。精确固定版本仍然采用默认拒绝策略；基于锁文件解析的部分则覆盖了风险最高的运行时依赖（`@modelcontextprotocol/sdk`、`ai`、`ws`、`micromatch`、`gray-matter`），以及同一软件包的不同解析版本（根目录的 `ignore@6.0.2` 与 sdk 精确固定的 `ignore@7.0.17` 并存），每个版本都会单独记录并核对。该检查只读取仓库内的文件——`package.json` 清单、`bun.lock` 和 `scripts/dependency-provenance.json`——因此不需要网络访问，且在 CI、`check:ci-local` 和 pre-push 钩子中行为一致。

**来源溯源审查。** 离线门禁证明记录与锁文件一致。上游真实性需要通过独立审查注册表元数据和 tarball 来确认。CI 的 `scripts/provenance-change-guard.ts` 会检查完整且不可变的 PR base/head 或推送 before/head 范围，包括中间提交以及通过合并引入的更改。现有发布版本条目和记录身份字段不可修改；新发布版本必须通过仅更改 `scripts/dependency-provenance.json` 的专用提交引入，并包含规范的注册表 URL、允许的许可证和匹配的锁文件完整性校验值。添加条目时，验证时间戳可以更新。对于 before SHA 为零的新分支，CI 会显式获取默认分支并使用其 merge-base；默认分支的首次推送则显式选择空历史。浅克隆检出或最终记录与基线相同，都无法掩盖中间发生过的改写。请先审查并提交来源溯源新增记录，再提交依赖/源码更改；范围守卫会强制要求这种分离，但无法证明人工审查已经完成，也无法证明上游真实性。

对于修改 `scripts/dependency-provenance.json` 的 PR，请在 GitHub 上选择 **Create a
merge commit**。Squash 合并可能在 PR 上通过，却在 `main` 上失败：它会
把记录和源码更改合并在一起，并丢弃验证被替代发布版本所需的历史锁文件。
CI 会在 PR 的工作流摘要中提示这一合并要求。

在该范围内被替代的发布版本仍保留在仅追加记录中。如果最终锁文件中仍包含该发布版本，
历史守卫会据此验证；否则，该版本的校验和必须与引入它时
不可变的锁文件匹配。

有两个固定的历史提交早于专用提交策略：[the initial registry record](https://github.com/AnzoBenjamin/openbuff/commit/3448c3d014c09f28923e16fa09d9d1b07e20d9f4) 和 [the tiktoken 1.0.22 addition](https://github.com/AnzoBenjamin/openbuff/commit/49e79403e8aaa91406db53498edade08cf7027f4)。守卫仅对这两个确切的 Git 对象身份豁免混合文件检查，并将每次应用的例外报告为 `legacyMixedCommit: true`。所有记录、发布版本和锁文件检查仍会运行；在新提交中重放这些更改不会获得豁免。Git 替换对象已被禁用，因此本地替换引用无法用其他内容替代固定身份所指的内容。

有意**不设门禁**的类别：`workspace:` 说明符（本地软件包）、`file:`/`link:`/`portal:` 路径、`patch:` 说明符，以及 git/URL 说明符。它们都不指向可由 `bun.lock` 解析的注册表发布版本，因此没有可供核对的上游身份。内部工作区软件包（`@codebuff/*`、`@openbuff/*`）也出于相同原因被排除：它们未发布。

添加依赖或升级依赖版本时，请从注册表刷新记录：

```bash
bun run scripts/dependency-provenance-guard.ts --refresh
```

`--refresh` 是唯一会访问网络的路径，它遍历的范围与离线门禁核对的范围完全一致（精确固定版本，加上每个版本范围在 `bun.lock` 中解析出的发布版本），因此刷新的记录绝不会比门禁要求的范围更窄。提交前请审查 `scripts/dependency-provenance.json` 的差异：这是审查者在无法访问注册表时核对依赖所使用的来源证据。上游弃用状态会导致门禁失败，除非该发布版本已列入 `DEPRECATION_EXCEPTIONS` 并内联说明理由。

彻底移除依赖需要另行制定退役策略：离线守卫拒绝没有对应声明依赖的条目，而仅追加的范围守卫禁止删除现有发布版本。当前的新增策略未提供退役例外。

<a id="type-declaration-co-declaration"></a><!-- translation-anchor -->

### 类型声明共同声明

每个工作区成员的每项运行时依赖，都必须在**同一份清单中**声明其类型——运行时软件包本身放在 `dependencies` 中，`@types/<name>` 放在 `devDependencies` 中：

```bash
bun --cwd=scripts run guard:types-declaration
```

该守卫只读取工作区的 `package.json` 文件，因此与来源溯源门禁一样，是离线且确定性的。它由清单驱动，并采用默认拒绝策略：如果运行时依赖未在自身清单中声明类型，就属于违规，而不只是提示，因此任何软件包都不能在丢失配套 `@types` 后仍显示通过。在 npm 的 `@types` 约定不适用的情况下（例如 `bun`，其模块由 `@types/bun`/`bun-types` 发布），该软件包会连同提供其声明的软件包一起记录在 `scripts/types-declaration-guard.ts` 的 `NO_TYPES_PACKAGE` 中；这些豁免会在每次运行时打印，以保持可审查性。进行此检查的原因是，`bun install` 无法发现丢失的配套 `@types`：只有在其他成员恰好引入这些类型时，软件包才能继续通过类型检查，而裁剪后或隔离的安装（或已发布的声明输出）则无法解析出这些类型。在拥有依赖的成员中声明类型，而不依赖工作区根目录的提升，才能持续保证这一点。

<a id="publishable-packages"></a><!-- translation-anchor -->

#### 可发布的软件包

带有 `"private": false` 的软件包（目前为 `@openbuff/sdk`）还有第二项契约：它的 `dependencies` 块就是使用者实际获得的安装依赖图。其交付代码导入的每个外部软件包都必须在其中声明——`sdk/scripts/build.ts` 会读取这份列表来标记打包产物的外部依赖，因此导入但未声明的软件包会导致交付的安装依赖图损坏。工作区内部的 `@codebuff/*` 导入被有意排除在声明之外：只有非 `@codebuff` 依赖才被标记为外部依赖，因此这些模块会打包进 `dist/`，从不从使用者的 `node_modules` 解析。`sdk/package.json` 在 `//dependencies` 注释中记录了这一点。已发布声明输出引用的类型（例如 `@types/lodash`）保留在同一份清单的 `devDependencies` 中，而不是依赖根目录提升——其中的 `//devDependencies` 注释记录了原因。

每个步骤都可通过 `OPENBUFF_CI_LOCAL_STEP_TIMEOUT_MS` 设置时限（单位为毫秒；未设置或设为 `0` 时禁用超时），从而避免挂起的测试套件永久阻塞 pre-push 钩子。正常按 Ctrl-C 会自动释放锁。发生崩溃后，遗留的 `.openbuff/ci-local.lock` 会记录持锁进程的 PID——先用 `ps -p <pid>` 确认没有进程仍在运行，再删除该文件。`.openbuff/` 自带 `.gitignore`，因此锁文件绝不会出现在 `git status` 中。

可选择安装本地 pre-push 钩子（不提交到仓库；位于 `.git/hooks/` 下）：

```bash
bun run install:pre-push
# overwrite a non-managed existing hook:
bun run install:pre-push -- --force
```

<a id="modelsdev-capability-catalog"></a><!-- translation-anchor -->

## Models.dev 能力目录

已发布的 SDK 捆绑了一个范围受限、按精确 ID 匹配的 models.dev 能力快照；
运行时请求从不获取该目录。刷新它是需要维护者显式执行的操作：

```bash
bun -e 'const r = await fetch("https://models.dev/api.json"); if (!r.ok) throw new Error(`${r.status} ${r.statusText}`); await Bun.write("/tmp/models-dev-api.json", await r.text())'
bun scripts/generate-model-capability-catalog.ts --source /tmp/models-dev-api.json --inspect
# After reviewing the payload, upstream revision/license, and semantic diff,
# update the pinned source/catalog hashes, revision, and generated timestamp.
bun scripts/generate-model-capability-catalog.ts --source /tmp/models-dev-api.json --source-revision <reviewed-commit> --generated-at <pinned-ISO-timestamp> --write
bun run check:model-catalog
```

`--inspect` 是只读操作，会打印观测到的源数据哈希和规范化目录哈希，
不会放宽固定值校验。写入路径会拒绝与已审查源数据哈希不匹配的字节；
随后，`--check` 会要求生成的制品、固定时间戳、单独观测的修订版本、
目录哈希和完整 MIT 版权许可声明全部一致。请审查生成的语义差异，
并牢记 API 载荷本身并不证明单独观测到的仓库修订版本。
在计费系统能够如实选择条件价格/分层价格之前，有意将其省略。
离线检查和 SDK 目录测试会验证记录排序、有限的单位数值、
精确路由隔离，以及生成的哈希。

<a id="tree-sitter-release-assets"></a><!-- translation-anchor -->

## Tree-sitter 发布资源

编译后的 CLI 和已发布的 SDK 会交付 `tree-sitter.wasm`、
`packages/code-map/src/wasm-files.ts` 声明的每种语言语法，
以及包含 SHA-256 哈希的 `tree-sitter-manifest.json`。发布包装器会在
启动时验证该清单，如果已安装的资源缺失或损坏，则重新下载当前发布版本。
编译后的二进制文件还提供固定校验和的旧版包装器修复路径，
用于修复旧 npm 包装器保留了解析器运行时、却丢弃了语言语法的安装。

添加语言时，请更新规范的 WASM 清单，提供兼容的标签查询；
如果两个依赖都未发布该语法，则添加固定校验和的修复来源；
并确保 `all-language-wasm.test.ts` 和
`grammar-wasm-repair.test.ts` 通过。如果宣称支持的语法无法打包或
无法通过校验和验证，构建就会失败；缺失的语法不得视为可选项。

<a id="cli-command-references"></a><!-- translation-anchor -->

## CLI 命令参考

新命令和帮助文本请使用 `openbuff` 命名空间。不要重新引入 `codebuff` 命令解析器。

<a id="diagnostics-scripts"></a><!-- translation-anchor -->

## 诊断脚本

`scripts/body-bootstrap.ts` 是 body 路线图中仅用于验证的工具链
引导程序。运行方式为 `bun scripts/body-bootstrap.ts --manifest <file>
--require <tools> --evidence-dir <dir>`（例如使用
`test/fixtures/body/toolchain-manifest.json`）。它会根据清单中的哈希，
检查所选的 Bun、Node、Cargo、rustc 和 bwrap 二进制文件，并写入
回执；不会下载工具，也不会启用原生强制执行。

`scripts/diag-count-side-table.ts` 是永久保留在仓库内的诊断工具（不属于
测试套件）：它会重新运行 `run_event_counts` 辅助表的不变量检查
（追加后及超出上限强制执行后的精确性、保留数量上限），这些检查支撑
运行日志保留策略的 maxEvents 维度
（`packages/agent-runtime/src/util/run-journal.ts`）——保留它是为了让
性能审查派生任务能够直接重新运行这些检查。

`scripts/measure-send-freeze.bench.ts` 是配套的、永久保留在仓库内的
基准测试（不属于测试套件）：它会测量 TUI 发送路径上每次发送的同步
开销——sdk 的 `validateAgents`、缓存的
`loadProviderConfigSync` 快速路径，以及日志打开+关闭和
生产环境中打开→追加（已有 runId）→关闭的操作模式；测量覆盖不同规模的
合成数据库、两种字节数超限的载荷形态，以及一次数量超限运行——并将
每次运行追加到 `scripts/measure-send-freeze-results.json`，使用稳定的
`stableKey`（预置 `beforeBaseline`），因此前后配对结果无需模糊标签
匹配即可通过机器比较差异。
