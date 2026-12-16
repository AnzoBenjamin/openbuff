<!-- translation-source: docs/request-flow.md; sha256: c58b0a627464ab05bfcf0014a2db5d58de8837d8c69082158d59f9beb6513c80 -->
<a id="request-flow-cli--local-sdk--user-configured-provider"></a><!-- translation-anchor -->

# 请求流程：CLI → 本地 SDK → 用户配置的提供商

[English](request-flow.md) | 简体中文

本文档追踪用户提示词在 Openbuff 中经过的路径。Openbuff
采用本地优先和 BYOK 模式：主要流程中没有托管后端、额度账本，
也不经过服务器端代理转发。CLI/TUI 与 SDK 通信，SDK
驱动智能体运行时，智能体运行时直接调用用户配置的
提供商。工具执行发生在用户的本地计算机上。

提供商配置参见[本地模式](local-mode.zh-CN.md)，
包布局参见[架构](architecture.zh-CN.md)。

<a id="overview"></a><!-- translation-anchor -->

## 概览

```
┌─────────┐    ┌─────────┐    ┌────────────────┐    ┌──────────────────────────┐
│ CLI/TUI │───▶│   SDK   │───▶│ Agent Runtime  │───▶│ User-Configured Provider │
│         │◀───│ run.ts  │◀───│ loopAgentSteps │◀───│ (OpenAI / Anthropic /    │
│         │    │         │    │                │    │  OpenRouter / Ollama …)  │
└────┬────┘    └─────────┘    └────────────────┘    └──────────────────────────┘
     │                                  ▲
     │                                  │
     └── local tool execution ──────────┘
         (read_files, edit_transaction, run_terminal_command, …)
```

图中的所有组件都运行在用户的计算机上。提供商 HTTP 调用
从本地进程直接发往 `openbuff.json` 中配置的提供商 URL
（不读取 `codebuff.json` 作为回退）。在这一主要流程中，
没有请求会通过托管的 Openbuff/Codebuff 服务进行代理。

<a id="step-by-step-flow"></a><!-- translation-anchor -->

## 分步流程

<a id="1-clitui-user-input"></a><!-- translation-anchor -->

### 1. CLI/TUI：用户输入

**文件：** `cli/src/hooks/use-send-message.ts`、
`cli/src/hooks/helpers/send-message.ts`

1. 用户输入提示词并按 Enter。
2. `prepareUserMessage()` 收集待处理的 bash 上下文、附件，
   并在聊天 UI 中创建用户消息。
3. `setupStreamingContext()` 连接 `AbortController`（按 Escape 取消）、
   耗时计时器和批量 UI 更新器。
4. CLI 调用 SDK 的 `client.run()`。

<a id="2-sdk-local-orchestration"></a><!-- translation-anchor -->

### 2. SDK：本地编排

**文件：** `sdk/src/run.ts`

CLI 请求 `projectContextMode: 'paths'`：启动和后续轮次
会刷新项目路径和知识文件，而不会在联系模型前解析每个源文件
来计算符号分数。`query_index` 和
`read_subtree` 仍然按需检索符号。现在，对于传入的 Base2 根定义
（内联或位于 `agentDefinitions` 中，且启用了 `base2TurnContext`），
SDK 也默认采用仅路径启动。其他 SDK 智能体保留
符号启动；显式设置 `projectContextMode: 'symbols'` 可重新启用
预先解析。

在仓库根目录运行 `bun scripts/benchmark-turn-startup.ts`，
可比较两种模式下初始会话和后续会话的表现，且不会发出模型请求。
记录的本地准备耗时位于
[`scripts/benchmark-turn-startup-results.json`](../scripts/benchmark-turn-startup-results.json)。

1. 调用 `run()` → `runOnce()`，传入提示词、智能体 ID、成本模式和
   会话状态。
2. 当存在 `cwd` 且宿主使用默认文件系统时，SDK
   读取仓库所选定的权限主体。协作变更代理
   串行协调参与的 Openbuff 进程，在锁内检查精确字节哈希，
   并写入持久化回执。在绑定守护进程的仓库中，当
   TS 后端处于活跃状态时，SDK 运行及其分离的工作会持有 TS 登记，
   直至清理完成。在原生纪元中，SDK 文件操作使用
   操作票据和守护进程租约，多文件事务则根据
   为每个路径记录的精确字节和物理身份进行恢复。守护进程
   发布规范化索引、工作区检查点、运行事件和私有
   轮次快照。Worktrees 面板要求同一套已配置的验证
   契约在每个选定检出目录上均通过后，才允许发布。当权限主体
   不可用时，受保护写入会失败即拒绝。任意外部
   编辑器仍然可以写入并导致基准冲突。
3. **会话状态**重新初始化，或从 `previousRun` 恢复。
4. **提供商路由**根据 `openbuff.json`（`defaultModel`、
   `modes`、`agents` 和提供商条目）解析。不读取 `codebuff.json`
   作为回退。Openbuff 不查询托管模型注册表。
5. 注册**本地工具处理器**。这些处理器在用户的
   计算机上执行，绝不在服务器上执行：
   - `edit_transaction` → 根智能体/编辑器的规范文件变更接口；
     独立的 `write_file`、`str_replace`、`replace_range` 和
     `rewrite_symbol` 处理器仍保持注册，以兼容持久化历史和外部调用
   - `write_audit_findings` → 专门创建一个派生的
     `.agents/sessions/<session>/findings/<shard>.md` 产物，并返回
     紧凑回执
   - `run_terminal_command` → shell 命令
   - `code_search`、`find_files_matching_content`、`glob`、`list_directory`
     → 文件搜索
   - `read_files`、`read_outline`、`read_subtree` → 当前使用的文件读取工具
   - `create_plan`、`update_plan_status` → 计划产物编写
   - `inspect_workspace`、`get_task`、`get_change_review_bundle` → 绑定快照的工作区/任务/审查证据
   - `inspect_environment`、`get_affected_tests`、`get_build_targets` → 只读的工具链和验证目标智能
   - `inspect_codebase_structure`、`inspect_feature_completeness`、`evaluate_audit_coverage` → 绑定快照的广域审计清单和完整性门禁
   - `run_targeted_validation` → 经快照检查的限定范围验证（仅提供限定范围的证据；并非完整的钩子加审查门禁）
   - 自定义工具定义和 MCP 工具

   已移除的工具（`apply_patch`、`apply_smart_patch`、`read_slices`）不再
   注册，且无法调用。仍保留两项兼容性保证：
   - **持久化历史仍可解释。** CLI 聊天块和工具调用
     历史按原样存储 `toolName`，因此恢复的会话仍可
     包含已移除的名称。
     `getToolMetadata`（位于 `common/src/tools/metadata.ts`）是全定义查找：
     已移除名称会解析为带有 `reachability: 'removed'`、`deprecated: true`
     的记录（已移除的编辑工具带有变更类型），而非 `undefined`，因此渲染器、
     变更摘要和门禁文件遍历器仍可处理旧块。
   - **内部调用方已迁移。** `apply_patch` 的 `delete_file`
     操作现在使用 `edit_transaction`，参数为 `{ type: 'delete' }`。该
     接口强制执行严格的先读后改，因此调用方若要删除一个
     尚未读取的文件，必须先读取它——参见
     `agents/dependency-manager/dependency-manager.ts` 中的锁文件回滚：
     它会在删除已创建的锁文件前先读取这些文件。

6. **操作处理器**将提供商输出以流式方式传回 CLI：
   - `response-chunk` → 向 CLI 流式传输文本
   - `subagent-response-chunk` → 流式传输子智能体输出
   - `prompt-response` → 最终结果（兑现 promise）
   - `prompt-error` → 错误结果
7. 调用 `callMainPrompt()`（发出即不等待，附带 `.catch()`
   处理器）。

<a id="3-agent-runtime-main-prompt"></a><!-- translation-anchor -->

### 3. 智能体运行时：主提示词

**文件：** `packages/agent-runtime/src/main-prompt.ts`

1. 从项目的 `.agents/` 目录和随附的 `agents/` 包
   组装本地智能体模板。
2. 向 CLI 发送 `response-chunk` `start` 事件。
3. `mainPrompt()` 根据成本模式（`lite` → `base-free`、
   `normal` → `base`、`ask` → `ask`、`max` → `base2`、`experimental` →
   `base2`、默认 → `base2`）或显式自定义智能体 ID 选择智能体。
4. 使用智能体模板、提示词和会话
   状态调用 `loopAgentSteps()`。

<a id="prompt-cache-reuse-and-diagnostics"></a><!-- translation-anchor -->

### 提示词缓存复用与诊断

Anthropic 兼容请求和 OpenRouter Claude 请求会将移动缓存
断点放在仅适用于当前步骤/轮次的上下文之前，而非该上下文的末尾。如果
一次成功请求在同一对话、模型、路由和凭据下留下了匹配的检查点，
那么当较新的断点超出 Claude 的回溯范围时，SDK 可以
重新标记该检查点。这个窗口将起始断点计入其 20 个位置
中的一个；连续的原生工具调用/结果会被分组。
本地检查点是会过期、有数量边界的摘要，而非保存的提示词副本，
也不能证明提供商缓存已预热。

启动本地会话时设置 `OPENBUFF_CACHE_DIAGNOSTICS=1`，然后使用
`/usage` 比较请求。诊断在内存中比较有界的请求结构，
报告第一个发生变化的部分（路由、系统、工具或历史），
并在观测到明确的请求时裁剪时报告该情况。诊断不会输出提示词
文本或哈希，也不是对提供商缓存命中的预测。`/usage` 分别报告
最近一次请求、主智能体和子智能体的提供商观测计数；
缺失的计数不会被视为零。

<a id="4-agent-runtime-agent-loop"></a><!-- translation-anchor -->

### 4. 智能体运行时：智能体循环

**文件：** `packages/agent-runtime/src/run-agent-step.ts`

1. `loopAgentSteps()` 构建系统提示词、工具定义和
   初始消息。
2. 进入主循环：
   ```
   while (true) {
     // 1. Run programmatic step (if agent has handleSteps)
     // 2. Check if turn should end
     // 3. Call runAgentStep() for LLM inference
     // 4. Process tool calls and responses
   }
   ```
3. 每次 `runAgentStep()` 调用都会：
   - 在本地统计上下文 token。
   - 调用 `getAgentStreamFromTemplate()` → `promptAiSdkStream()`。
   - 由 `processStream()` 遍历 AI SDK 流，处理文本块
     和工具调用。
   - 通过 `requestToolCall` 将工具调用派发回 SDK，
     在本地执行，并将结果传入下一步。
4. 循环持续进行，直到智能体不再发出工具调用，或调用
   `end_turn` / `task_completed`。
5. 发送 `response-chunk` `finish` 事件，然后发送包含最终会话状态和输出的
   `prompt-response` 操作。

<a id="5-provider-call-byok-routing"></a><!-- translation-anchor -->

### 5. 提供商调用：BYOK 路由

**文件：** `sdk/src/impl/llm.ts`、`sdk/src/impl/model-provider.ts`、
`sdk/src/provider-config.ts`

`promptAiSdkStream()` 根据 `openbuff.json`，
将每个请求路由至用户配置的提供商：

- **OpenAI 兼容**（`openai-compatible`）——使用用户的
  API 密钥访问 OpenAI、OpenRouter、GLM、Ollama、vLLM、llama.cpp
  和类似端点。按需使用各提供商的 `compatibility` 标志，移除缓存控制、
  降级不受支持的 `tool_choice`，或在本地强制执行停止序列。
- **Anthropic 兼容**（`anthropic-compatible`）——使用用户的
  Anthropic 密钥直接调用 Claude Messages API。
- **ChatGPT/Codex OAuth**（`chatgpt-oauth`）——使用已连接的 ChatGPT/Codex
  订阅（`/provider connect
codex`）直接调用 ChatGPT 后端。仅用于该订阅支持的 OpenAI 模型。

如果路由无法匹配提供商条目，Openbuff 会失败即拒绝，并给出
清晰的配置错误。没有托管后端回退，也不会扣除
额度。

当顶层或单次运行的 `spending` 策略设有上限时，SDK 会将一个
由宿主持有的权限主体绑定到根智能体及其所有后代。每次重试/故障转移
尝试都会在路由解析后、提供商调用前，预留定点表示的美元额度。
严格模式需要已知的美元价格以及上下文/输出边界；
估算模式使用其显式的降级固定预留；无上限模式不添加
准入门禁。缺失/失败的用量继续占用预留，完整的已知用量可以
结算，而中断的活跃尝试会在恢复时转为保留状态。持久化
记录独立于 `AgentState.creditsUsed` 遥测，也独立于可裁剪的
运行事件日志。如果一个已结算尝试超出其自身预留，即使
总额仍低于上限，也会阻止新的有上限请求；已经获准的
请求仍可结算，也可能在远端超支。这不是计费保证。

由宿主选择的 `migrateRepositoryAuthority` 操作会排空已登记的
写入者，捕获旧版事务回执及所提供的任何运行日志
清单，并依据守护进程暂存的清单激活。它会保留
原始事务日志，并使未解决的导入路径继续处于隔离状态，直至
恢复。仍存活或未经确认的子进程会阻止切换。重启会保留
选定的纪元，并重新检查待恢复记录。

提供运行日志的宿主可以通过
`createRunJournal({ path, captureProgrammaticReplay: true })`，选择启用有界的生成器观测。
日志保留精确序列化的 `handleSteps` 摘要（活的可调用对象是不透明的）、
已识别的运行时组件、在配置和输入为纯数据时的相应摘要，
以及按顺序发生的 yield 和显式传给 `next()` 的输入。当这些观测可用时，
候选模型生成还会记录一对有界的运行时请求和响应。
生产者将生成器返回与运行完成分开观测。
这种捕获需要显式启用，因为回复值可能包含私有工具结果；
它不会包含生成器源代码的重复副本。无法记录的输入和限额
会使记录带停止，而不是编造一次完成。记录带不捕获
JS 堆、任意宿主 I/O 或完整依赖闭包。这些行是
观测记录，并非精确重放的许可；未经验证的重新进入仍会
在产生新效果之前失败即拒绝。

SDK 独立的 Linux/Bun `runReplayableReads` 入口可以恢复一个
显式的内置计划，该计划由项目相对路径的 `read_files` 批次组成，不包含模型
或有副作用的工具调用。宿主使用
`openReplayableReadJournal` 打开日志，指定其所控制的私有目录
（模式 `0700`）中的绝对文件路径。SQLite 日志可能包含原始文件文本；
请保持其私密性，并在重启时使用同一个 SDK 产物和工作区。
新进程必须验证保留的前缀及其原始持久化尾部
封印，之后才可认领该运行一次。它按顺序将每个已确认的回复反馈给
内置迭代器，将重复请求保留为不同的
出现项。仅尚未记录的后缀会进入派发。没有封印的旧
日志无法恢复；这不是备份机制，也不防止整个存储
回滚。此 API 不启用通用智能体、终端和 MCP 的重新进入。

构建后的 Linux/Bun SDK 还提供 `runReplayableProgram`，用于一种小型、
带版本的纯数据配方。配方可以组合纯文本模型请求、
时钟和随机数观测，以及针对捕获的输入或先前
结果计算 SHA-256。宿主选择一个显式的 OpenAI 兼容 `/chat/completions`
路由。在每次尝试前，宿主将精确请求写入私有
SQLite 日志；恢复时先用已确认的回复重建迭代器，之后
一次针对已死亡所有者的认领才可以派发尚未记录的后缀。缺失或不匹配的
请求、变化的构建/输入/模型以及未知配方都会被拒绝。未构建的源代码
无法证明其加载的产物。这是一个独立的 SDK API，并非
`client.run()` 的重放模式：它不运行任意 JavaScript、模型工具调用、
shell/MCP 工作、重试或回退，也不继承 `client.run()` 的
支出配置。请将日志放在仅所有者可访问的目录中；它可能
包含提示词和回复。这不意味着提供商端恰好执行一次，也不提供备份回滚
保护。

<a id="6-response-flow-back-to-cli"></a><!-- translation-anchor -->

### 6. 响应返回 CLI 的流程

1. 提供商将 token 以流式方式传回本地 AI SDK 客户端。
2. `promptAiSdkStream()` 产出数据块（`text-delta`、`tool-call`、`error`）。
3. agent-runtime 中的 `processStream()` 处理每个数据块：
   - 文本 → `sendAction({ type: 'response-chunk', chunk })` → SDK → CLI UI。
   - 工具调用 → `requestToolCall()` → SDK 在本地执行 → 结果
     反馈到流中。
4. 智能体循环结束时，`callMainPrompt` 发出 `response-chunk`
   `finish` 事件，以及包含最终会话
   状态和输出的 `prompt-response` 操作。
5. SDK 根据 `AgentOutputSchema` 验证输出，并兑现
   promise。
6. CLI 将消息标记为完成，并渲染耗时。不查询或显示
   额度余额。

<a id="tool-call-lifecycle"></a><!-- translation-anchor -->

## 工具调用生命周期

工具调用始终在用户的计算机上执行：

```
LLM Response (tool_call)          Agent Runtime processes stream
        │                                    │
        ▼                                    ▼
  processStream()  ─── requestToolCall ──▶  SDK run.ts
        │                                    │
        │                              handleToolCall()
        │                                    │
        │                              Executes locally
        │                              (file edit, terminal, search)
        │                                    │
        ◀─────── tool result ───────────────┘
        │
  Feeds result back into next provider call
```

控制平面读取和验证使用同一条本地派发路径。定向验证调用必须包含执行前观测到的快照 ID；如果工作区已经过时，SDK 会拒绝调用；如果命令运行期间文件发生变更，SDK 会拒绝其结果。这可防止旧的编译器/测试结果或审查结论放行更新的变更。

已配置的文件变更钩子可以声明仓库相对路径的 `root` 作为工作目录，并声明由生产方和消费方检查共享的 `contractGroup`。任意成员匹配都会选中整个组。没有文件模式的钩子在其根目录内发生变更时被选中。分组验证报告参与的根目录，并要求在同一个经过证明的快照上获得成功结果。

每次新的工具尝试之前，运行时都会与宿主同步其工作区视图，
子智能体也一样。尝试保留其原始快照
和输入身份；同步绝不会续期已注册的操作。
对于效果未知的命令，宿主只有在观测到进入目标执行后，
才推进工作区，包括之后失败或被取消的命令。
进入目标执行前的拒绝不会创建工作区修订版本。一次
`stale-authority` 拒绝允许每次智能体运行刷新工作区一次；第二次
拒绝会停止运行。其他执行拒绝会立即停止。该恢复
预算与格式错误工具调用的循环防护相互独立。

<a id="staged-read-before-edit-enforcement"></a><!-- translation-anchor -->

### 分阶段先读后改的强制执行

面向编辑的事务变体和兼容处理器参与
分阶段先读后改策略。在
严格模式编辑流程中，运行时要求每个路径在编辑获准前
都具有近期的 `read_files` 授权：

- 成功的整文件 `read_files.paths` 调用，仅在具有经过认证的完整无损字节
  和完整原始字节基准时，才签发逐路径
  授权。只要精确原始哈希仍匹配，授权就保持可用。范围
  和符号读取不会授予整文件授权；后续编辑必须
  携带其限定范围的 `readCapability`。
- 每个完整读取结果都在 `editAnchor` 下归集其规范内容哈希、精确边界
  和可直接复制的能力。SDK v1 结果为了兼容保留旧的
  重复字段；运行时会从模型可见结果中移除它们。编辑调用方
  仅复制 `editAnchor.readCapability`；
  被截断的结果不提供锚点。
- `basedOnRead`（新鲜 `read_files`
  范围读取所返回的读取能力）是经过认证的不透明 `cap.v4` 令牌，绑定到规范
  项目身份、规范化目标路径、签发运行、行范围，
  以及观测哈希和原始字节基准。跨路径和跨运行的重放
  在匹配前就会被拒绝。历史 v3 解析不提供新的原始字节编辑
  权限；编辑前需获取 v4 读取。限定范围的读取即使
  其切片覆盖了可见文件，也仍然保持限定范围。
- 已确认的编辑可以根据已提交回执覆盖的精确修改后内容，
  刷新整文件授权。运行时丢弃先前准备的队列，
  并在后续变更前再次验证精确字节。混合事务中未变化的路径，
  如果没有自身的确认，就不会获得新的权限。
- 遇到锚点过时或锚点未找到的失败，应重新读取
  精确目标范围，并使用新的 `basedOnRead` 重试，
  而不是凭记忆猜测。失败响应绝不签发替代
  能力；只有成功的新鲜读取才能签发权限。
- 当失败编辑已经标识其行边界时，恢复结果使用精确的
  `read_files.ranges` 选择器，避免对大文件进行浪费性的整文件读取
  和陷入截断循环。

这一策略使确定性编辑与智能体实际检查过的磁盘内容
保持一致，即使多个智能体或生成器驱动的
步骤交错读取和写入也是如此。

<a id="reviewer--validation-gate-semantics"></a><!-- translation-anchor -->

### 审查/验证门禁语义

当轮次选择启用审查/验证门禁时，运行时会跟踪一组
**待处理的门禁文件**、验证钩子和审查门禁，
并向用户提供稳定的结构化契约：

- 待处理的门禁文件使用形如
  `sha256:<hash>:<byteLength>` 的工作树内容标记记录，
  以便门禁检测已审查快照与实时文件之间的漂移。
- 持久化通过记录的新鲜度也以同一标记为键：只有当前
  文件标记仍然匹配，才认可先前记录的通过结果。
  如果已获认可的文件发生漂移，或 HEAD 变化使
  仍然为脏的路径失去认可，门禁会重新开启，而非凭过时的认可完成。
  仅提交请求可以在相同检出目录、HEAD、
  验证策略和已批准文件内容下复用已完成的通过结果。
- **在变更集中被删除**的文件使用稳定标记
  `missing` 记录，这种标记可获认可：审查者通过缺失状态作证，
  稳定的 `missing` 标记会保持已认可状态，而不会在
  每次循环重新触发门禁。如果文件重新出现在磁盘上，删除认可仍会被撤销，
  并重新审查（标记变为文件存在时的 `sha256:...` 哈希，不再匹配）。
- 真正**不可读**的文件（`unreadable:<code>`、缺少密码学支持等）
  仍然**失败即拒绝**：门禁拒绝将轮次标绿，
  而不会默默将缺失或不可读文件当作通过，且绝不
  为不可认可的标记授予持久化认可。
- 用户可见契约是结构化的 `<gate-state>` 块。工具
  和下游智能体应解析该块，而非抓取
  周围的叙述文本。
- 门禁状态保留文件标记、可执行模式位和结论。审查
  交接包含针对精确比较 HEAD 的限定范围补丁。当
  初始补丁被裁剪时，审查者使用 `get_change_review_bundle`，传入
  精确的 `review_paths`、`expected_head` 和连续的 `patch_offset` 值。
  门禁在接受结论前检查这些读取。链接工作树
  解析其本地 HEAD 和仓库的共享引用。
- 带版本的审查结果必须证明每个待处理文件，并回传
  为该次审查文件范围提供的精确指纹。缺失文件、
  不受支持的模式，以及缺失或不匹配的指纹都会阻止认可。
  专家审查还会在审查者返回后重新检查限定范围的字节。
  协议失败可获得一次仅审查重试，之后仍保持阻塞；
  无论 `LOOKS_GOOD`、由父级持有的要求，还是已耗尽的重试预算，
  都不能在没有证明的情况下授予认可。普通审查要求所有五个审查
  维度和非空的需求证据。显式源标准会将
  ID 带入每次审查，包括 `Continue` 之后。带有可执行问题的 `LOOKS_GOOD` 回执
  会触发协议重试。
- 分诊可以使用属于任务的未跟踪文件中的有界文本。专家
  每次派发最多审查 200 个指定路径，每个路径都有自己的快照
  指纹。显式运行时标准会保持未解决状态，直到指定的
  专家评估了测量证据。
- 缺失钩子或没有匹配任何变更文件的钩子会以
  `REDUCED_ASSURANCE` 显示。进度消息将验证报告为已跳过，
  而非已通过，即使源代码审查仍可继续。在 HEAD 不变时，
  已确认的钩子跳过或精确回执复用不需要额外的状态扫描；
  门禁仍会比较已批准的字节，并重新检查脏变更范围，
  然后才授予认可。可按需使用 `/diff` 查看差异。
- 混合的源代码问题和测试覆盖问题会经过分开的修复交接。
  源代码修复先落地。测试编写者获得精确测试目标，
  并标识新用例供宿主运行。覆盖问题会保持未解决状态，
  等待相应审查者处理，恢复后的门禁会在授予认可前检查保留的用例选择。
- 在同一次运行中，当命令、检出目录、HEAD、执行配置和捕获的输入
  与成功回执匹配时，Base2 会复用已识别的验证命令。
  `reuse_validation: false` 请求重新执行。
- 显式审查绕过会保留原因、授权时间戳、
  待处理文件、指纹和已完成的验证摘要。

关于轮次中途脏变更（`selfMutatedPaths` /
终端 `touchedPaths`）的并发实例隔离，参见
[并发门禁隔离](agents-and-tools.zh-CN.md#concurrent-gate-isolation-selfmutatedpaths)。

<a id="git-committer-commit-guard-and-commit-anyway-bypass"></a><!-- translation-anchor -->

### Git-committer 提交防护与 COMMIT ANYWAY 绕过

Git-committer 检查其负责的工作树变更，并提供提交
消息。SDK 从已批准的 HEAD 准备私有索引，验证
文件字节和模式位，运行提交检查，并针对预期分支尖端
发布精确的 Git 树。不相关的暂存变更保留在
调用方的索引中。其负责文件中已有的部分暂存会阻止交付。
已获授权的推送使用已发布的提交 ID 及其功能分支。

当门禁系统处于活跃状态（`canSuggestFollowups !== undefined`）时，
工具执行器（`packages/agent-runtime/src/tools/tool-executor.ts`）会运行两个
相互独立的 `git-committer` 派生防护：

- **门禁未绿防护：** 当验证/审查门禁尚未
  通过（`canSuggestFollowups === false`）时，`git-committer` 派生
  会被直接阻止。此防护无法绕过。
- **未提交且未验证文件防护：** 当某个 `git-committer` 派生的
  `owned_path` 之一覆盖了尚未通过门禁的脏工作树文件时，
  该派生会被阻止。路径匹配双方都经过规范化，
  并采用失败即拒绝策略：不确定的脏文件集合，或无法
  规范化的 `owned_path`，都会阻止提交。
- 发布的脏文件集合仅限于智能体触及的文件。base2
  （`agents/base2/base2.ts`）发布的 `uncommittedUnvalidatedFiles`
  被筛选为智能体实际触及的文件（`touchedFiles`/
  `changedFiles`/`pendingGateFiles`/`gatePassedFiles`），因此共享仓库的
  其他智能体或进程留下的不相关脏文件不会阻止
  提交。
- 被阻止时，错误会列出具体的未验证文件，
  并指向绕过短语。

以精确的独立用户消息 `COMMIT ANYWAY` 回复（仅在去除首尾空白、
忽略大小写后精确匹配——正文中的子串及 assistant/tool 角色
消息都不构成授权）会持久化发布 `commitScopeBypassAuthorized`
和一个 `commitScopeBypassRecord`，记录授权时的
`unvalidatedFiles`。此绕过：

- **仅**跳过未提交且未验证文件防护，绝不跳过
  门禁未绿防护——验证/审查仍待完成或失败时，
  提交绝不可能落地；
- 作用域仅限已记录的文件集合——声称负责授权后才变脏的文件的
  提交仍会被阻止；
- 在会话中持久有效。

<a id="consumer-visible-change-dependency-manager-output-schemaversion-2"></a><!-- translation-anchor -->

## 消费方可见变更：dependency-manager 输出 `schemaVersion` 2

`dependency-manager`（`agents/dependency-manager/dependency-manager.ts`）是一个
可发布的随附智能体，因此其 `set_output` 载荷是外部派生调用方
可见的消费契约。载荷信封和嵌套的
`rollbackReceipt` 都携带 `schemaVersion`，两者都从 `1` 升至 `2`。

v2 中的不兼容变更：

- `rollbackReceipt.deletedCreatedFiles` 现在**仅**列出
  `edit_transaction` 删除操作实际生效的锁文件删除项。在 v1 中，同一字段列出
  回滚_尝试_过的每个删除项，包括被拒绝或未获授权的
  项，因此 v1 消费方若将其视为“已不存在的文件”，就可能
  判断错误。
- 新的 `rollbackReceipt.undeletedCreatedFiles` 携带其余项：
  被拒绝、未授权（没有完整的整文件读取授权）
  或其他未确认的删除项。
- 非空的 `undeletedCreatedFiles` 强制使 `rollbackReceipt.status`
  为 `incomplete`，且 `rollbackRequired: true`。

针对按 v1 语义读取的消费方，迁移方式如下：

- 按 `schemaVersion`（信封或回执中的版本——两者同步发出）进行分支处理，
  然后再解释 `deletedCreatedFiles`。
- 要恢复 v1 的“尝试删除”集合，使用
  `[...deletedCreatedFiles, ...undeletedCreatedFiles]`；完整的逐尝试审计
  轨迹仍保留在 `rollbackReceipt.results` 中。
- 将缺失的 `undeletedCreatedFiles` 视为 v1 载荷，而非“没有
  遗留项”。

<a id="session-state"></a><!-- translation-anchor -->

## 会话状态

会话状态在同一对话的多次提示词之间保持持久：

- `sessionState.mainAgentState.messageHistory` — 完整对话历史。
- `sessionState.fileContext` — 项目文件、知识文件、自定义工具。
- CLI 存储每次运行的 `RunState`，并将其作为 `previousRun`
  传入下一次 `client.run()` 调用。

<a id="cancellation"></a><!-- translation-anchor -->

## 取消

当用户按 Escape 时：

1. CLI 中止 `AbortController`。
2. `abort` 信号经 SDK → 智能体运行时 → AI SDK 传播。
3. `loopAgentSteps` 捕获 `AbortError`，并将运行最终确定为
   已取消。
4. CLI 的中止处理器显示中断通知，并将消息标记为
   完成。

---

<a id="removed-upstream-hosted-server-path"></a><!-- translation-anchor -->

## 已移除的上游托管服务器路径

上游 Codebuff 项目通过托管服务器路由推理和认证，该服务器提供产品计费、运行记录和提供商代理。这条路径不属于 Openbuff，托管 Web、计费、BigQuery 和免费模式相关的产品功能已从活跃工作区中移除。

Openbuff 用本地进程直接发起的 BYOK 提供商调用替代了整个中间跳转。不扣除 Openbuff 额度，不向托管数据库写入运行记录，也不上传遥测。

<a id="repository-context-and-validation-evidence"></a><!-- translation-anchor -->

## 仓库上下文与验证证据

宿主注册参与者实际的运行、模板和任务输入身份后，运行时请求仓库上下文包。宿主查询可复用的源代次和投影知识，证明相关源依赖，解析适用的完整规程，并包含当前验证回执。这发生在参与者首次模型/程序化执行之前，也通过监督桥接适用于转录隔离的子参与者。

宿主在发现、`query_index` 和确认编辑时复用已获准的源控制器。对于支持可见性修订号的记忆库，宿主在每次发送提供商请求和重试时检查修订号。修订号变化时刷新原参与者的查询，检查失败时不发送召回的记录。分离运行的任务完成后，SDK 关闭自行创建的控制器。注入的控制器由宿主管理其生命周期。

原生编译器/测试执行在启动前捕获其依赖基线。只有成功、可信且运行后依赖仍匹配的结果才会签发验证回执。执行中的子参与者在门禁处从宿主注册表请求当前证据；源代码/配置/工具/安装变更会使其失效。终端规程事实复用执行扫描器，包括常规 Git 暂存，而不会引入暂存或监督者审批要求。

达到期限、源覆盖不确定、查找失败或可选索引不可用，都会产生明确的降级上下文。发现提示和检索到的记忆不能授权源代码编辑或执行。变更仍由现有的工作区/操作权限检查负责。参见 [repository-intelligence.md](repository-intelligence.zh-CN.md)。
