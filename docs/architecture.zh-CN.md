<!-- translation-source: docs/architecture.md; sha256: 9ff478f52b90a286a88b6c8b175f42811cb10d5395df8e423b305f98fc89e451 -->
<a id="architecture-overview"></a><!-- translation-anchor -->

# 架构概览

[English](architecture.md) | 简体中文

Openbuff 是 Codebuff 的一个独立分支，采用本地优先和自备密钥（Bring Your Own Key，BYOK）模式。它是一个 TypeScript 单体仓库（Bun 工作区），通过 CLI 和 SDK 提供 AI 编程助手。Openbuff 旨在完全运行于用户的本地计算机上，将所有 LLM 推理请求路由至用户配置的 OpenAI 兼容或 Anthropic 兼容提供商，无需托管后端、订阅或额度。

<a id="monorepo-package-structure"></a><!-- translation-anchor -->

## 单体仓库包结构

Openbuff 将单体仓库的重点放在本地 CLI/SDK 执行上。托管 Web、计费、BigQuery 和免费模式相关的产品功能已从活跃工作区中移除。

```
                          ┌──────────┐
                          │   cli/   │  TUI client (OpenTUI + React)
                          └────┬─────┘
                               │
              ┌────────────────┼────────────────┐
              │                │                │
        ┌─────▼─────┐    ┌─────▼─────┐    ┌─────▼─────┐
        │   sdk/    │    │  common/  │    │ indexer/  │
        │ @openbuff │    │  (leaf)   │    │           │
        │   /sdk    │    └───────────┘    └─────┬─────┘
        └───────────┘                           │
        (standalone;                      ┌─────▼─────┐
         no workspace deps)               │ code-map/ │
                                          └───────────┘

  Other private workspace packages (@codebuff/*):
    agent-runtime/ → code-map/      internal/ → common/
    evals/ → {code-map, common, internal, sdk}   agents/ (leaf)
    build-tools/   scripts/   .agents/
```

<a id="packages"></a><!-- translation-anchor -->

## 各个包

<a id="cli--tui-client"></a><!-- translation-anchor -->

### `cli/` — TUI 客户端

面向用户的终端 UI，通过 `openbuff` CLI 命令运行（在安装了兼容垫片的环境中，`codebuff` 命令前缀是在过渡期间保留的旧别名；优先使用 `openbuff`）。使用 [OpenTUI](https://github.com/nickhudkins/opentui)（面向终端的 React 渲染器）和 React hooks 构建。

- **入口：** `cli/src/index.tsx` → `cli/src/app.tsx` → `cli/src/chat.tsx`
- **主要职责：**
  - 渲染聊天界面、智能体输出、工具调用结果和状态指示器。
  - 管理用户输入、斜杠命令（`/help`、`/provider`、`/models`）和智能体模式选择（DEFAULT、PLAN）。
  - 处理本地会话持久化和聊天历史。
  - 调用 SDK 的 `client.run()` 并处理流式事件。
- **依赖：** `sdk`（发布为 `@openbuff/sdk`）、`common`（`@codebuff/common`）、`indexer`（`@codebuff/indexer`）

### `sdk/` — JavaScript/TypeScript SDK

CLI 使用的公共 SDK，外部用户也可通过 npm 上的 `@openbuff/sdk` 使用。

- **入口：** `sdk/src/client.ts`（`OpenbuffClient`，`CodebuffClient` 为兼容别名）→ `sdk/src/run.ts`（`run()`）
- **主要职责：**
  - 编排智能体运行：初始化本地会话状态、注册工具处理器、调用 `callMainPrompt()`。
  - 在用户计算机上**本地执行工具调用**（文件编辑、终端命令、代码搜索）。
  - 为默认 Node 文件系统创建以工作树为作用域的协作变更代理。参与协作的 Openbuff 进程通过持久化回执日志，串行执行以精确字节为条件的提交、删除、创建和不覆盖目标的移动；外部编辑器不受这一权限机制约束，其变更通过工作区修订版本/监视器失效机制检测。
  - 动态管理模型提供商路由：读取 `openbuff.json`，直接从客户端选择并调用用户配置的 OpenAI 兼容 API（OpenAI、OpenRouter、Ollama、GLM 等）、Anthropic 兼容 Claude API 或 ChatGPT OAuth。
  - 负责可选的持久化提供商请求准入：根智能体共享同一个严格/估算/无上限权限主体，在派发前为每次重试、故障转移和后代尝试预留额度，并在重启后保留未完成的预留；用量遥测保持独立，且不声称能够精确对应远端计费。
- **依赖：** 无（独立包——以 `@openbuff/sdk` 发布，不含工作区依赖）

<a id="packagesagent-runtime--agent-execution-engine"></a><!-- translation-anchor -->

### `packages/agent-runtime/` — 智能体执行引擎

驱动 LLM 推理、工具执行和多步推理的核心智能体循环。

- **入口：** `packages/agent-runtime/src/main-prompt.ts` → `packages/agent-runtime/src/run-agent-step.ts`（`loopAgentSteps()`）
- **主要职责：**
  - 运行智能体循环：本地 LLM 调用 → 处理响应 → 本地执行工具调用 → 重复。
  - 管理智能体模板、系统提示词和工具定义。
  - 处理子智能体派生和程序化智能体步骤（`handleSteps` 生成器）。
  - 处理 AI SDK 流（`streamText()`），并将工具调用路由至 SDK。
  - 管理本地上下文 token 计数、缓存调试和本地成本估算。
- **依赖：** `code-map`（`@codebuff/code-map`）

<a id="common--shared-library"></a><!-- translation-anchor -->

### `common/` — 共享库

供整个单体仓库使用的共享类型、工具函数、常量和工具定义。

- **主要区域：**
  - `src/types/` — TypeScript 类型：`SessionState`、`AgentOutput`、`Message`，以及依赖注入（DI）契约。
  - `src/tools/` — 工具参数模式（Zod）、工具名称和工具调用校验。
  - `src/constants/` — 模型配置、智能体 ID 和提供商路由设置。
  - `src/util/` — 错误处理（`ErrorOr<T>`）、消息工具函数、字符串辅助函数、XML 解析。
  - `src/templates/` — 智能体定义类型和初始 `.agents/` 目录模板。
- **依赖：** 无（叶子包）

<a id="agents--agent-definitions"></a><!-- translation-anchor -->

### `agents/` — 智能体定义

随 Openbuff 提供的基于提示词和程序化的智能体定义。

- **主要智能体：**
  - `base2/` — 默认智能体系列（base2、base2-plan）。
  - `editor/` — 代码编辑专家。
  - `file-explorer/` — 文件选择器、文件列举器、目录列举器、glob 匹配器。
  - `thinker/` — 深度推理智能体。
  - `reviewer/` — 代码审查智能体。
  - `researcher/` — 本地 Web 搜索和文档搜索智能体。
  - `basher.ts` — 终端命令执行智能体（id：'basher'，displayName：'Basher'）。
  - `context-pruner.ts` — 通过对话摘要管理上下文长度。
- **依赖：** 无（叶子包）

<a id="packagesinternal--internal-utilities"></a><!-- translation-anchor -->

### `packages/internal/` — 内部工具库

供 SDK 使用的提供商封装和支持工具，用于直接连接用户配置的端点。此包仅在支持本地/BYOK 提供商路由所需的范围内保留。

<a id="packagescode-map--code-parsing"></a><!-- translation-anchor -->

### `packages/code-map/` — 代码解析

基于 Tree-sitter 的源代码解析器，提取函数名/变量名以用于文件树显示。由 `read_subtree` 工具在本地使用。

- **支持：** TypeScript、JavaScript、Python、Go、Rust、Java、C、C++、C#、Ruby、PHP、Swift、Kotlin、GDScript

Tree-sitter WASM 语法通常由 `tree-sitter-wasms` 或
`@vscode/tree-sitter-wasm` 提供。对于这些包未发布的语法（包括
GDScript），使用 `packages/code-map/src/grammar-wasm-repair.ts`
中不可变的源 URL 和固定的 SHA-256。发布构建和已安装的旧版
二进制文件仅在校验和验证通过后，才接受下载的可执行 WASM。
如果某个语法在运行时仍无法加载，
`getLanguageConfig` 会返回 `undefined`（优雅地不执行操作）——该扩展名的文件会跳过
符号提取，但仍按路径和扩展名建立索引。

- **依赖：** 无（叶子包）

<a id="packagesindexer--codebase-graph-indexer"></a><!-- translation-anchor -->

### `packages/indexer/` — 代码库图索引器

构建和查询本地代码库图索引，为 `query_index` 工具提供支持，以检索为先收集上下文。

导入图针对受支持的生态系统采用具备语言感知能力的提取和保守解析，
而非将每个仓库都当作 JavaScript/TypeScript 处理。
存在歧义的模块后缀会保持未解析状态，而不会生成猜测性的引用边。

- **主要职责：** 将文件路径、扩展名、符号、导入、Markdown 标题、文档概念、包脚本和 CI 工作流命令编入图索引，支持排序搜索、邻居查询和最短路径查询。
- **依赖：** `code-map`（`@codebuff/code-map`）、`ignore`

<a id="packagesbuild-tools--build-tooling"></a><!-- translation-anchor -->

### `packages/build-tools/` — 构建工具

支持单体仓库构建流水线的内部构建工具及辅助程序。私有；不发布。

- **依赖：**（工作区内部工具）

<a id="agents--local-agent-templates"></a><!-- translation-anchor -->

### `.agents/` — 本地智能体模板

本仓库专用的智能体定义。智能体运行时会自动加载这些定义。

- CLI 智能体模板（claude-code-cli、codex-cli、gemini-cli、openbuff-local-cli）
- Notion 查询智能体
- 技能（cleanup、meta、review）

<a id="evals--evaluation-framework"></a><!-- translation-anchor -->

### `evals/` — 评估框架

BuffBench 评估套件，用于衡量智能体在真实编程任务上的表现。

- **工作流程：** 选择提交 → 生成评估任务 → 运行智能体 → 评判结果 → 提炼经验
- **运行器：** Openbuff、Claude Code、Codex
- **依赖：** `code-map`、`common`、`internal`、`sdk`（均使用 `@codebuff/*` 名称，`sdk` 除外，它以 `@openbuff/sdk` 发布）

---

<a id="key-architectural-principles"></a><!-- translation-anchor -->

## 关键架构原则

<a id="bring-your-own-key-byok--no-backend-fallback"></a><!-- translation-anchor -->

### 自备密钥（BYOK）且无后端回退

Openbuff 采用严格的 BYOK 架构。完全没有后端服务器回退、托管推理或额度计费。每一个请求都直接解析到已配置的 LLM 提供商（在 `openbuff.json` 中指定）：

- 所有 LLM 交互都直接从用户终端发起，连接至提供商的 API。
- 本地 API 密钥（例如 `OPENAI_API_KEY`、`OPENROUTER_API_KEY` 或自定义密钥）从环境变量或提供商配置加载。

<a id="local-tool-execution"></a><!-- translation-anchor -->

### 本地工具执行

所有工具执行（例如读写文件、搜索文件和运行终端命令）都在开发者的本地计算机上进行。SDK 接收来自智能体运行时的这些工具调用请求，验证权限后以原生方式执行。

二进制 3D 资产在项目发现和元数据索引中以
路径、格式、大小、哈希和派生概念表示，而非以 UTF-8 内容表示。
SDK 负责结构化检查、确定性的 Blender 预览渲染，以及
受哈希保护的声明式 `.blend` 变更。生成的证据以项目为作用域，
存放在 `.openbuff/artifacts/3d/` 下；预览回执将产物哈希
和尺寸绑定到渲染时使用的精确源哈希。

<a id="erroror-pattern"></a><!-- translation-anchor -->

### ErrorOr 模式

为保持执行稳健且确定，避免意外崩溃，代码库使用 `ErrorOr<T>` 模式（`success(value)` 或 `failure(error)`）代替传统异常。该模式定义于 `common/src/util/error.ts`。

<a id="deterministic-edits-reviewer-gates-and-plan-artifacts"></a><!-- translation-anchor -->

### 确定性编辑、审查门禁与计划产物

除了原始模型调用之外，还有三个贯穿系统的子系统决定了智能体运行时、SDK 和 CLI
如何交互。每个子系统都有独立页面详细说明；
高层连接关系如下：

- **分阶段先读后改。** 在严格模式流程下，编辑工具（`str_replace`、
  `edit_transaction`、补丁应用器）可以要求：在变更某个路径之前，
  必须具有近期的 `read_files` 授权（或经过认证的 `cap.v4`
  `basedOnRead` 能力，它绑定到当前项目、路径和运行，
  并具有经过认证的原始字节基准）。历史 v3 解析不授予新的原始字节编辑权限。
  整体写入要求完整基准；按行读取和结构化读取保留限定范围的
  权限。确认过精确修改后内容的回执会刷新原始字节权限，
  失效处理会清除过时锚点。参见
  [确定性编辑系统](deterministic-edit-system.zh-CN.md)。
- **审查/验证门禁。** 选择启用门禁的轮次使用工作树内容标记
  （`sha256:<hash>:<byteLength>`）跟踪待处理的门禁文件，
  运行验证钩子和审查门禁，对缺失/不可读的文件采用失败即拒绝策略，
  并通过结构化的 `<gate-state>` 块提供稳定的用户可见契约。
  参见[请求流程](request-flow.zh-CN.md#reviewer--validation-gate-semantics)。
  关于轮次中途脏变更（`selfMutatedPaths` /
  终端 `touchedPaths`）的并发实例隔离，参见
  [并发门禁隔离](agents-and-tools.zh-CN.md#concurrent-gate-isolation-selfmutatedpaths)。
- **PlanLink 与持久化计划产物。**
  `.agents/sessions/<plan>/` 下的计划产物通过 PlanLink
  斜杠命令（`/resume-plan`、`/update-plan`、`/plan-status`、
  `/lessons`）关联到 TUI 会话。`update_plan_status` 是进行
  增量 `STATUS.md` 编辑和仅追加经验编辑的首选工具；`create_plan`
  仍用于整个产物的创建或重写。参见
  [本地模式](local-mode.zh-CN.md)和
  [智能体与工具](agents-and-tools.zh-CN.md)。

<a id="context-budget-retrieval-caching-and-git-observation-gating"></a><!-- translation-anchor -->

### 上下文预算、检索缓存与 Git 观测门控

多个贯穿系统的子系统让长时间运行的轮次保持在模型的
上下文窗口内，同时保留智能体仍然需要的信息。
它们由代码默认启用（无配置字段）；高层连接关系如下：

- **上下文预算账本。** 每个轮次将各组件的 token 计数记录到
  账本中（`packages/agent-runtime/src/util/context-budget.ts`）。
  `/context` CLI 命令通过 `formatLedgerForCli`
  （`common/src/util/context-budget.ts`）渲染明细。账本是建议性遥测，
  并非硬性门禁；`/context` 为只读命令。
- **感知模型的语义压缩。** `getSemanticCompactionBudget`
  （`packages/agent-runtime/src/util/context-pruning.ts`）根据解析得到的模型上下文窗口
  推导触发预算和目标预算。语义压缩先于机械性的
  `maybePruneContext` 紧急制动执行；固定的
  `<knowledge_memory>` 和控制平面状态会跨压缩保留，
  而 `maybePruneContext` 仍作为确定性、对提供商安全的回退机制。
- **M2 主动检索缓存。** base2 缓存主动 `query_index`
  结果，键由规范化查询和 `workspaceState.revision` 组成。
  缓存命中时注入紧凑指针，而不重新运行工具。
  `indexMutationEpoch` 在 `query_index` 结果中报告（来自 IndexManager
  的 `markStale`/`markPathsChanged`）也会使缓存失效，
  用于处理未推进工作区修订版本的外部文件变更。
- **M3 git_status 门控。** `applyGitStatusGate`（`sdk/src/run.ts`）
  对每轮的 `git_status` 观测生成指纹。没有变化的重复观测会
  压缩为“未变化”注记，而不重新发送完整的
  状态/差异/分支载荷。
- **M4 提示词渐进披露。** `createBase2({
progressivePromptDisclosure })`（默认开启）将冗长的建议性
  提示词部分替换为通过 `read_files` 指向 `agents/guides/*.md` 的指针。
  它仅受选项控制——不涉及环境变量——因此显式设置
  `progressivePromptDisclosure: false` 是唯一的关闭方式。
- **M6 工具结果生命周期。**
  `packages/agent-runtime/src/util/tool-result-lifecycle.ts` 为冗长的
  工具结果标注生命周期和重要性。受保护的结果
  （`keepDuringTruncation`、高重要性或固定标签）在
  第一轮裁剪时绝不压缩，也不占用保留 N 项的预算。

关于相关轮次和编辑的连接关系，参见[请求流程](request-flow.zh-CN.md)和
[确定性编辑系统](deterministic-edit-system.zh-CN.md)。

<a id="compatibility-aliases--legacy-support"></a><!-- translation-anchor -->

### 兼容别名与旧版支持

在从上游 Codebuff 代码库过渡期间，保留了少量兼容别名，以免破坏现有工具和项目。大多数旧功能已在“BYOK 清理”中有意移除；仅保留以下别名：

- **CLI 命令：** CLI 二进制文件名为 `openbuff`。在安装了兼容垫片的环境中，`codebuff` 命令前缀是在过渡期间保留的旧别名；优先使用 `openbuff`。当前代码中，`codebuff --local` 形式未被记录为受支持的调用方式。
- **环境变量：** 以 `OPENBUFF_*` 变量为主。保留的兼容环境变量名被有意限制在较小范围内，并在[环境变量](environment-variables.zh-CN.md)中记录：例如，`CODEBUFF_API_KEY` 可用作 `OPENBUFF_API_KEY` 的回退，而已移除的路由/配置别名（如 `CODEBUFF_LOCAL_MODE` 和 `CODEBUFF_PROVIDER_CONFIG`）不会被读取。
- **配置文件：** Openbuff 仅读取 `openbuff.json`。不解析 `codebuff.json`。
- **SDK 包：** SDK 以 `@openbuff/sdk` 发布。`CodebuffClient` 仍作为 `OpenbuffClient` 的兼容别名。

<a id="internal-workspace-package-names"></a><!-- translation-anchor -->

### 内部工作区包名

所有内部工作区包保留 `@codebuff/*` 命名空间：`@codebuff/common`、`@codebuff/agents`、`@codebuff/internal`、`@codebuff/code-map`、`@codebuff/indexer`、`@codebuff/agent-runtime`、`@codebuff/build-tools`、`@codebuff/evals`、`@codebuff/scripts`、`@codebuff/local-agents`（`.agents/` 工作区），以及工作区 `@codebuff/cli`（以 `@openbuff/cli` 发布）。这些工作区包均为私有，不会发布到 npm。只有 `@openbuff/cli`（v0.1.0）和 `@openbuff/sdk`（v0.11.0）会发布。主页：openbuff.dev。仓库：github.com/AnzoBenjamin/openbuff。

<a id="durable-repository-intelligence"></a><!-- translation-anchor -->

## 持久化仓库智能

CLI 和 SDK 在执行前为特定参与者准备有界的仓库上下文。同一个回调会通过经过认证的监督桥接传递给隔离的后代。源事实、限定范围的规程和宿主证明的验证回执仍然属于证据，各有独立的有效性规则；现有的读取/编辑权限和执行权限另行检查。

CLI、SDK 和 MCP 为每个获准的源视图共享 `packages/indexer/src/source-index.ts` 提供的控制器。原生查询通过有界的 Rust v2 请求获取结果和关注文件。Rust 引擎为每个工作树维护日志、覆盖层和索引。TypeScript 负责授权、提供商选择、参与者上下文包和规范记忆。宿主可提供索引或虚拟项目。嵌入式安装保留 TypeScript 管理器和存储适配器。持久化记忆查询使用持续维护的投影，转录归档存储规范正文和不可变的快照成员关系。

关于契约、迁移/回滚、配置、新鲜度、回执限制和复现命令，参见 [repository-intelligence.md](repository-intelligence.zh-CN.md)。证据和实现状态记录于 `.agents/sessions/repository-intelligence-completion/PLAN.md`。
