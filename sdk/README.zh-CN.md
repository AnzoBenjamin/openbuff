<!-- translation-source: sdk/README.md; sha256: a3168f01c60b811d38366f5f63ea00c37c0773e1a99d95b74d2ec86d5f4f721f -->
# Openbuff SDK

[English](README.md) | 简体中文

Openbuff 是一个本地优先、自带密钥（BYOK）的编码智能体 SDK：工具在本地运行，模型
请求直接发送到你配置的提供商。**不存在托管的
Openbuff 后端，也不存在推理回退服务**。请先配置提供商，然后
将[共享示例设置](#shared-example-setup)保存在每个示例所在的目录中。

<a id="quickstart"></a><!-- translation-anchor -->

## 快速入门

保存为 `quickstart.ts`；完成下方设置后，运行 `bun quickstart.ts`。

<!-- sdk-example: quickstart.ts -->
```ts
import { OpenbuffClient, type PrintModeEvent } from '@openbuff/sdk'
import { clientOptions } from './example-setup'
const client = new OpenbuffClient(clientOptions)
try {
  const result = await client.run({ agent: 'base2', prompt: 'Say hello without running tools.',
    handleEvent: (event: PrintModeEvent) => { if (event.type === 'text') process.stdout.write(event.text) } })
  if (result.output.type === 'error') throw new Error(result.output.message)
  console.log('\nFinal output:', JSON.stringify(result.output))
} catch (error) { console.error(error); process.exitCode = 1 }
```

`handleEvent` 接收 `PrintModeEvent` 进度事件，包括流式 `text`
事件和每次请求的 `usage` 事件。用量计数不可用时会被省略；
`complete: true` 表示已报告有效的输入/输出计数，并不表示缓存
计数或远程费用已知。`result.output` 是最终的可判别结果，并非只是字符串。
Promise 已兑现并不能证明成功：请像上例一样检查错误输出，并
捕获被拒绝的调用。执行完成也不能证明任务已被验收；
请参阅[结果与取消](#outcomes-and-cancellation)。

<a id="configure-the-examples"></a><!-- translation-anchor -->

## 配置示例

在你的应用中使用 `bun add @openbuff/sdk`（或
`npm install @openbuff/sdk`）安装 SDK。SDK 支持 Node.js 20.3+；这些 TypeScript
示例使用 Bun 直接运行 TypeScript。

此具体配置要求 Ollama 服务器已在
`127.0.0.1:11434` 上监听，并且已安装 `qwen3:8b` 和 `qwen3-coder:30b`。如有需要，
使用 `ollama pull qwen3:8b` 和
`ollama pull qwen3-coder:30b` 安装这些模型，并使用 `ollama serve` 启动服务器。
将以下内容保存为运行示例所在目录中的 `openbuff.json`：

<!-- sdk-example-config: openbuff.json -->
```json
{
  "defaultModel": "local/qwen3:8b",
  "providers": {
    "local": {
      "type": "openai-compatible",
      "baseURL": "http://127.0.0.1:11434/v1",
      "models": ["qwen3:8b", "qwen3-coder:30b"]
    }
  },
  "sandbox": { "mode": "project" },
  "indexing": { "enabled": false }
}
```

对于使用 HTTPS 的 BYOK 提供商，请配置其端点、支持的模型及
`apiKeyEnv`，并以私密方式提供对应环境变量。不要将密钥放入
提示词、源文件、对话记录或子命令环境覆盖项中。
本地 HTTP 端点必须被识别为本地端点，且不使用密钥；使用凭据
必须通过 HTTPS。有关其他提供商和路由方式，请参阅[本地/BYOK 提供商设置](../docs/local-mode.zh-CN.md)和
[配置](../docs/configuration.zh-CN.md)。

<a id="shared-example-setup"></a><!-- translation-anchor -->

### 共享示例设置

**本 README 中的所有 TypeScript 围栏代码块都是完整文件**，文件名
显示在各代码块上方。请将以下内容保存为 `example-setup.ts`，放在与
`quickstart.ts`、`structured-output.ts`、`continuation.ts` 和 `deadline.ts` 相同的目录中。
这是它们唯一的共享依赖；也可以使用
`bun example-setup.ts` 运行它（它导出选项，但不会启动模型运行）。

<!-- sdk-example: example-setup.ts -->
```ts
import path from 'node:path'
import type { AgentDefinition, OpenbuffClientOptions } from '@openbuff/sdk'

// SDK hosts supply definitions; this is a minimal prompt-only example agent.
const base2: AgentDefinition = {
  id: 'base2',
  displayName: 'Example base2',
  systemPrompt: 'Answer the user directly. Use the reporting tool when an output schema is supplied.',
  toolNames: [],
  outputMode: 'last_message',
}
const cwd = process.cwd()
export const clientOptions: OpenbuffClientOptions = {
  cwd,
  agentDefinitions: [base2],
  projectContextMode: 'paths',
  harnessStateDir: path.join(cwd, '.openbuff', 'harness'),
  handleEvent: (event) => { if (event.type === 'error') console.error(event.message) },
  hostConfiguration: {
    environment: { ...process.env },
    platform: process.platform,
    invocationCwd: cwd,
    projectRoot: cwd,
    home: { kind: 'none' },
    globals: { kind: 'disabled' },
    selection: {
      kind: 'explicit',
      path: path.resolve(cwd, process.env.OPENBUFF_PROVIDER_CONFIG ?? 'openbuff.json'),
      required: true,
    },
    trust: { ancestorConfig: false, projectReadableRoots: false },
  },
}
```

SDK 宿主负责提供自己的智能体定义；SDK 不会自动填充
CLI 的完整智能体注册表。此设置定义了一个名为 `base2` 的最小化**仅提示词**
智能体，使示例自成一体。它并不是 CLI 的
完整编码/编排智能体。编码宿主应通过 `agentDefinitions` 提供经过审查的
智能体定义和工具权限。

此宿主显式选择你已审查的提供商文件，禁用主目录和
全局发现，并将运行框架状态保存在当前工作区。设置现有的
`OPENBUFF_PROVIDER_CONFIG` 变量可选择另一个经过审查的
文件。显式选择属于宿主的信任决策，并不意味着可以信任
仓库提供的任意配置。它也不会自动信任
项目智能体、技能或 MCP 启动。示例禁用了索引，因为
这些提示词无需仓库检索；普通编码宿主可以启用
索引。示例设置的任何步骤都不会创建或修改用户全局配置。

<a id="per-run-model-and-validated-structured-output"></a><!-- translation-anchor -->

## 按次运行选择模型与经验证的结构化输出

配合共享设置运行 `bun structured-output.ts`。`model` 为
本次运行及其后代运行选择已配置的主模型，而不改变智能体
模板或提供商文件。已配置的故障转移仍然适用。无效或
未配置的模型 ID 会导致失败，而不会静默选择其他主模型。

<!-- sdk-example: structured-output.ts -->
```ts
import { OpenbuffClient } from '@openbuff/sdk'
import { clientOptions } from './example-setup'

const client = new OpenbuffClient(clientOptions)
try {
  const result = await client.run({
    agent: 'base2',
    model: 'local/qwen3-coder:30b',
    prompt: 'Return a greeting as summary and an empty changedFiles array. Do not run workspace tools.',
    outputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1 },
        changedFiles: { type: 'array', items: { type: 'string' }, maxItems: 10 },
      },
      required: ['summary', 'changedFiles'],
      additionalProperties: false,
    },
  })
  if (result.output.type === 'error') throw new Error(result.output.message)
  if (result.output.type !== 'structuredOutput' || result.output.value === null)
    throw new Error('No validated structured output was returned')
  console.log('Structured output:', JSON.stringify(result.output.value))
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
```

`outputSchema` 是一个**仅作用于根智能体、按次运行生效的 JSON Schema draft-7 契约**，
其 `type: 'object'`。SDK 会在异步设置之前捕获普通、无环的 JSON，
上限为 64 KiB、4,096 个节点和 32 层深度。请内联模式：实际的
模式引用 `$ref` 关键字（包括本地引用）会被拒绝；不会
获取外部引用。普通输出属性名以及字面形式的
注解/常量数据可以包含 `$ref`。访问器、序列化钩子、不支持的方言和无效
模式都会被拒绝，而不会被执行或静默放宽限制。

运行时提供根智能体的报告工具，并验证其结构化
输出，不会强制转换类型、添加默认值或删除额外属性。
请像上例一样检查非空的 `structuredOutput`；任意最后一条消息或
缺失输出都不是经过验证的结果。此选项不会在
模板或后代智能体上安装模式。这些示例使用进程内后端；
它们并不意味着支持 ACP 远程模型/模式协商。

<a id="continue-a-conversation"></a><!-- translation-anchor -->

## 继续对话

运行 `bun continuation.ts`。将**返回的整个 `RunState`** 作为
`previousRun` 传入，而不只是其输出。请将会话状态视为私密数据：它可能
包含源码、提示词和工具历史。应将其保存在所属工作区中，
并且不要将恢复的状态视为新的批准或读取权限。

<!-- sdk-example: continuation.ts -->
```ts
import { OpenbuffClient } from '@openbuff/sdk'
import { clientOptions } from './example-setup'

const client = new OpenbuffClient(clientOptions)
try {
  const first = await client.run({
    agent: 'base2',
    model: 'local/qwen3-coder:30b',
    prompt: 'Remember the word ORCHID-27; repeat it without tools.',
  })
  if (first.output.type === 'error') throw new Error(first.output.message)
  const next = await client.run({
    agent: 'base2',
    prompt: 'What word did I ask you to remember? Answer without tools.',
    previousRun: first,
  })
  if (next.output.type === 'error') throw new Error(next.output.message)
  console.log('Continued output:', JSON.stringify(next.output))
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
```

第二轮会保留对话上下文，但会恢复为已配置的模型
路由。运行级别的 `model` 和 `outputSchema` **不会**通过
`previousRun` 保留；需要时请重新提供。实时工作区上下文会
刷新，恢复的安全映射会经过清理。

<a id="reference"></a><!-- translation-anchor -->

## 参考

<a id="host-configuration-credentials-and-trust"></a><!-- translation-anchor -->

### 宿主配置、凭据与信任

每次运行都会在设置之前捕获宿主配置、提供商凭据和可读根目录。
如果未显式提供 `hostConfiguration`，SDK 会使用常规的
本地配置发现机制。`configReadFs` 可以注入同步
配置读取器；它不会静默回退到其他读取器。
必需的所选配置不可读时，该次运行将不可用。禁用全局配置后，
不会读取全局配置或 OAuth 存储；`home: { kind: 'none' }` 还会禁用
主目录中的知识/智能体发现。

`env` 和 `inheritEnv` 控制子命令，**不控制** SDK 的提供商选择
或凭据。`inheritEnv: false` 仅在凭据清理之前提供所选的子进程环境；
显式的 `undefined` 会删除对应条目。请将
提供商凭据保留在仅供宿主使用的配置/凭据边界内。
子进程环境控制和工具过滤都不等同于操作系统隔离。

项目配置在被信任之前只能收紧策略。SDK 宿主可以
选择 `trustProjectConfig`；如果显式提供了 `hostConfiguration`，则改用其中的
`trust.projectConfig`（`'trusted'` 或 `'untrusted'`）。祖先目录配置
信任、额外可读根目录信任和执行信任是彼此独立的授权。
不要仅因模型或仓库提出请求就授予这些权限。

<a id="local-source-index"></a><!-- translation-anchor -->

### 本地源索引

对受信任的本地目录使用 `createSourceIndex`。控制器选择一个后端并检查仓库权限。显式请求原生后端时，如果该后端不可用，请求将失败。默认不会调用嵌入服务。向运行注入 `sourceIndex` 的宿主负责其生命周期。使用完毕后调用 `close()`，等待未完成的查询结束，并在最后一个用户退出后释放原生连接。

生产包在 `dist/native/<target>/` 下提供经过验证的边车程序，覆盖 Linux 和 macOS 的 x64/arm64，以及 Windows x64。ESM 和 CommonJS 从包位置解析已安装目标的清单、校验和与可执行文件头。源码/宿主构建使用同级边车程序。原生查询将策略对账、结果和关注文件绑定到同一快照；`signal` 与 `timeoutMs` 仅取消限定作用域的请求，保留共享连接。

SDK 运行使用 `SourceIndex.attachProducerHost` 附加各自经过认证的 LSP 宿主。已安装的工具须通过原生执行准入；编辑使待处理工作失效，精确提交绑定源代次。清理会释放该次运行的生产者。工具缺失或执行被拒绝时保留结构覆盖；未解析的图依赖公开 `unknownClosure`。打包输入、回归覆盖和仍未完成的发布认证要求参见[仓库智能](../docs/repository-intelligence.zh-CN.md)。

<!-- sdk-example: source-index.ts -->
```ts
import { createSourceIndex } from '@openbuff/sdk'

const source = createSourceIndex({ root: process.cwd(), config: {} })
try {
  const answer = await source.query('invoice', { limit: 5 })
  console.log(answer.status.backend, answer.status.freshness, answer.results)
} finally {
  await source.close()
}
```

虚拟工作区请使用 `projectFiles` 或宿主适配器。直接源控制器可以读取本地工作区，避免将其暴露给不受信任的智能体或经过过滤的视图。

<a id="filesystem-broker-and-authenticated-read-anchors"></a><!-- translation-anchor -->

### 文件系统代理与经认证的读取锚点

文件系统工具通过 `CodebuffFileSystem` 操作。如果设置了 `cwd`、未使用自定义
`fsSource`，且运行框架状态根目录可用，运行会为 Node 适配器创建一个
工作区范围的 `WorkspaceMutationBroker`。常规
状态根目录是 Openbuff 配置目录下的 `state/harness`；共享
设置则选择 `.openbuff/harness`。代理故障时，受保护的
变更会默认拒绝，而不会静默失去保护。

结构化 `read_files` v1 结果是运行的原生接口。最新的完整
读取带有**不透明且经认证的 `cap.v4` 读取锚点**，绑定到
项目、规范化路径、运行及经认证的原始字节基准。仅将
锚点复制到与之匹配的编辑目标；绝不能构造或解码锚点来
绕过宿主授权。整文件写入需要整文件基准；
行/结构读取仅保留限定范围的权限。截断读取不会签发新的
编辑权限。精确且经确认的编辑后内容回执可以刷新原始字节
权限；失效处理会移除过期锚点。历史锚点不
提供新的原始字节编辑权限。

代理提供有条件的提交/删除/移动，以及排他创建。
这是**参与的 Openbuff 进程之间的协作式 CAS**，并非
由内核强制阻止外部编辑器介入。工作区修订检查
和文件系统监听仍然是应对外部更改的后备措施。裸的
`createNodeFileSystem()` 有意不提供条件变更权限。
宿主直接使用时，应使用你的工作区及自行管理的状态目录创建 `WorkspaceMutationBroker`，
然后将它作为 Node 适配器的 `mutationBroker` 传入。
代理/日志工厂会一次性捕获引导阶段的宿主权限；观测到的 Git
身份或观测到的非 Git 文件系统回退结果用于选择工作区。
权限/I/O 错误、空 Git 响应和执行拒绝均不能
静默选择不同的身份。

自定义适配器只应声明其能够保证的能力：

| 能力 | 必须提供的保证 |
| --- | --- |
| `readTextRange` | 有界的文本范围读取，包括大于 10 MB 的文件。 |
| `streamDirectory` | 返回异步可迭代对象的 Promise；其 `return()` 释放目录句柄，且 `readdirView` 是适配器当前的 `readdir`。 |
| `createFileExclusive` | 无冲突的排他创建。 |
| `conditionalCommit` | 精确的预期状态检查和受保护的覆盖。 |
| `conditionalDelete` | 根据精确字节的预期哈希执行删除。 |
| `conditionalMove` | 源文件哈希符合预期，且目标不存在。 |

错误配对的 `readdirView` 会静默禁用惰性目录流式读取，
并回退到完整物化。请通过
`supportsStreamDirectory()` 检查完成的适配器，而不是仅检查成员是否存在。如果本地
进程不能代表相应工作区，虚拟/远程文件系统
宿主必须单独覆盖或禁用基于进程的工具。`code_search` 和
`find_files_matching_content` 接受项目外经过 realpath 解析且已存在的目录
`cwd`；根路径缺失、不可读或为文件时会失败。这并
不放宽终端或其他读取/执行工具的路径范围限制。

<a id="sandbox-and-execution-enforcement"></a><!-- translation-anchor -->

### 沙箱与执行强制约束

智能体的文件系统访问**默认不受限制**。示例显式
启用了 `sandbox.mode: 'project'`，这是工具级别的路径范围策略。受信任的
`sandbox.allowPaths` 授予额外的可写路径；`readableRoots` 授予
只读例外。请参阅[文件系统沙箱](../docs/configuration.zh-CN.md#filesystem-sandbox)。
可移植后端会执行路径检查并清理子进程环境，
但不会强制实施操作系统级文件系统/网络隔离，也不会证明进程树
已终止。仅使用远程文件系统适配器无法改变这一点。

`executionProfile` 声明策略、首选后端和必需能力；
缺少必需能力时会返回不可用，而不会据此证明隔离有效。
原生执行要求经过验证的宿主安装和受支持的平台。
计划谱系中的终端命令要求经过验证的原生只读强制约束；
可移植回退、批准以及终端覆盖都无法绕过此门槛。
请参阅[执行后端](../docs/configuration.zh-CN.md#execution-backend)。
`recordExecution` 区分计划、准入、派发和观测到的启动；
只有实际运行时 PID/事件才算观测到启动，派发或复用都不算。

<a id="high-impact-action-approvals-and-terminal-profiles"></a><!-- translation-anchor -->

### 高影响操作批准与终端权限配置

`approvalMode` 决定如何准入经过分类的终端影响：

- `balanced`（默认）：常规依赖更改、提交、功能分支
  推送、拉取请求、下载、读取、项目脚本、流水线/测试
  以及仅恢复暂存区的操作不会提示。破坏性的工作区/历史
  操作、默认分支推送、部署/发布/迁移、
  上传/远程 shell、解释器求值和未知可执行文件适配器
  需要批准。普通管道、项目脚本替换和常规
  后台任务不会自动被视为任意代码。
- `strict`：对每个已分类的软件包、Git、远程或破坏性影响都请求批准。
- `allow-all`：自动批准已分类影响，但它不是沙箱，也
  不能绕过强制授权、路径范围或受保护操作检查。

`requestApproval` 暂停同一次工具调用并返回决策。批准后
会签发绑定到仓库、工作区、根运行、精确
操作和当前快照的单次使用回执。宿主可以使用
`HarnessApprovalService` 预先创建回执，并提供 `approvalReceiptIds`。范围错误或过期的
回执会被拒绝；智能体不能签发回执或扩大其范围。由客户端发起的 MCP
进程启动需要单独批准，仅有工具批准还不够。

运行时将智能体的 `terminalPermissionProfile` 转发给终端
处理程序/覆盖实现。声明的 `read-only` 和 `workspace-write` 策略是
已捕获宿主权限配置之上的额外上限，而非替代配置。
任务专用权限配置尚未全部绑定到运行时。导出的
`evaluateTerminalCommandPolicy` 可直接评估它们的词法规则；
其中的 `mode: 'user'` 绕过行为和 `full-access` 结果都不能证明操作系统安全。

| 权限配置 | 词法策略概述 |
| --- | --- |
| `read-only` | 检查；禁止写入、依赖/Git 变更、不安全重定向或解释器逃逸。 |
| `workspace-write` | 一般的范围内写入和普通 shell 流程；仍禁止转储环境变量。 |
| `validation-diagnosis` | 检查，以及范围内的调试输出写入和项目内的父目录引用。 |
| `git-commit` | 对归属路径暂存、有实际意义且不使用 amend 的提交，以及显式的非强制功能分支推送；禁止数据丢失/历史重写。 |
| `dependency-mutation` | 受支持生态系统的依赖操作；禁止全局安装或组合式 shell 载荷。 |
| `tmux-test` | 严格检查；不授权创建 shell 测试夹具。 |
| `librarian-read-only` | 只读，另允许将 GitHub 仓库以受限的浅克隆方式克隆到 librarian 临时目录。 |
| `full-access` | 绕过词法策略门槛；批准要求仍然适用。 |

在策略评估中，`projectRoot` 是路径范围限制的基准，可选的 `cwd`
用于解析相对路径，对归属路径进行 Git 暂存时必须提供 `allowedPaths`。
非完全访问规则保留对外部路径/逃逸和环境转储的拒绝；
具体例外因权限配置而异。优先使用编写好的项目脚本，而不是
内联解释器求值。批准分类和词法策略
是不同的检查，两者都不提供操作系统级强制约束。

<a id="deadlines-and-process-lifetimes"></a><!-- translation-anchor -->

### 截止期限与进程生命周期

`runTimeoutMs` 用于启用整体墙钟时间截止期限，计时从**配置捕获
之前**开始；省略时不会自动设置运行超时。
`maxAgentSteps` 和 `maxMissingOutputRetries` 是显式预算，并非新的
默认截止限制。有限的父级截止期限和调用方取消仍然适用。

如需计入更早的异步准备时间，请先捕获截止期限，再
传入 `runDeadline`。这个完整示例特意选择了 30 秒；
请配合共享设置使用 `bun deadline.ts` 运行：

<!-- sdk-example: deadline.ts -->
```ts
import { access } from 'node:fs/promises'
import { captureRunDeadline, OpenbuffClient } from '@openbuff/sdk'
import { clientOptions } from './example-setup'

try {
  const deadline = captureRunDeadline(30_000)
  if (!deadline.ok) throw new Error(deadline.cause)
  await access(process.cwd())
  const client = new OpenbuffClient(clientOptions)
  const result = await client.run({
    agent: 'base2',
    prompt: 'Say ready without running tools.',
    runDeadline: deadline.value,
  })
  if (result.output.type === 'error') throw new Error(result.output.message)
  console.log('Deadline output:', JSON.stringify(result.output))
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
```

同时提供的 `runTimeoutMs` 可以缩短已捕获的到期时间。种子必须来自
同一个已加载 SDK 时钟实例；过期、格式错误或来自其他时钟的
种子会在配置/原生设置之前被拒绝。种子包含时钟坐标，
不包含凭据或授权令牌。

直接进程辅助函数需要已注册的宿主执行权限。使用
`createConfiguredDirectHostExecution` 建立基于配置的宿主边界，
或使用 `createDirectHostExecution` 建立显式选择的宿主上下文。将
其 `executionContext`、捕获的 `terminalShell` 和启动元数据传给
`runTerminalCommand`；缺少上下文的辅助函数会返回结构化拒绝结果。

SYNC 的 stdin 会关闭（提示读取到 EOF）。省略 `timeout_seconds` 不会添加
自动本地超时。显式工具时限包含批准/启动时间；
选定的 `terminalTimeoutPolicy.defaultSyncSeconds` 从准入之后开始计时。
`maxSeconds` 和 `allowUnbounded` 用于选择进一步的宿主限制。已配置钩子
默认没有本地时间上限；正数 `timeoutSeconds` 用于启用上限。
有限的父级上限和取消仍然适用。只有
`autoFileChangeHooks` 显式为 true 时才会运行钩子推断。请参阅
[终端超时策略](../docs/configuration.zh-CN.md#terminal-timeout-policy)。
SYNC 结果在 30 秒无输出后可能带有 `idleOutputHint`；
超时/取消会保留部分输出。

附着的 BACKGROUND 任务（`detach: false`）会在宿主进程
自然退出、显式退出或收到 SIGINT/SIGTERM/SIGHUP 时结束。如果没有其他信号
处理程序，SDK 会先清理，再以 128 + 信号编号退出。分离
会在准入之前将所有权转移给已注册的会话接收方；其
接收方生命周期和原有的有限时限会在宿主退出后继续有效。这并不
证明操作系统进程树已终止。等待方取消时，可以释放运行所拥有的 LSP/MCP 请求租约，
同时已注册的运行仍拥有该进程；每条
运行终止路径都会结束运行生命周期，并关闭已捕获的 MCP 客户端。
共享仍限定于宿主、所有者、配置和生命周期范围内。

<a id="outcomes-and-cancellation"></a><!-- translation-anchor -->

### 结果与取消

使用调用方拥有的 `AbortSignal`，通过 `signal` 请求取消。
原生读取、图像、补丁和钩子会接收运行信号。已经在进行中的可移植
文件系统提交仍可能完成；取消是
协作式的，并不保证回滚。

- `runOutcome` 描述执行终止情况；`taskAcceptance` 单独
  描述任务已验收/被拒绝/未知的证据。`actionOutcomes` 描述
  各次工具尝试；`executionCleanup` 包含物理清理事实。
- 变更结果 `applied` 表示最终状态已验证且已签发授权回执；
  `not_applied` 表示授权机制已证明请求的操作均未提交。
- `unconfirmed` 表示无法确定最终磁盘状态；重试之前
  请重新读取。中断之后仍可能收到权威变更结果。
- `onFilesystemMutation` 会被等待完成，用于精确同步已确认的路径/操作/哈希；
  `onFilesChanged` 则是尽力而为的兼容性回调。
- 外部变更覆盖实现仍为 `unconfirmed`，除非宿主的
  `verifyExternalMutation` 为规范 v1 结果作出证明。自行认证的
  远程结果不会自动获得本地权限。

<a id="public-helpers-and-executable-documentation-tests"></a><!-- translation-anchor -->

### 公共辅助函数与可执行文档测试

包根入口导出 `OpenbuffClient`、`run`、结构化读取/变更
辅助函数、`FilesystemAuthority`、代理/日志工厂、Node 适配器、
能力检测/类型和 `ToolHelpers` 命名空间，以及宿主集成所需的公共
运行/配置/工具契约。

在此检出的仓库中，执行并对**每个 TypeScript 围栏代码块**进行类型检查：

```sh
bun --no-env-file --no-install test ./sdk/e2e/readme-examples.test.ts
```

该测试使用无需密钥的环回假提供商、自行管理的临时工作区/配置/运行框架目录，
运行实际 SDK/运行时，禁止外部
获取请求，并为子进程设置有限截止期限。它检查子进程自然退出及清理、
流式/最终输出、模型选择、结构化验证和对话续接。
无需修改用户 HOME/配置，也无需模型 mock、安装或构建。
如需作为公共使用者在已构建的版本上重新运行，请显式选择其入口：

```sh
OPENBUFF_README_SDK_INDEX="$PWD/sdk/dist/index.mjs" bun --no-env-file --no-install test ./sdk/e2e/readme-examples.test.ts
```
