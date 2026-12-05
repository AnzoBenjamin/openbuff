# Openbuff

[English](README.md) | 简体中文

**Openbuff 是一款本地优先的编程 CLI 和 SDK，支持自选模型、专用智能体，以及交互式终端工作区。** 你可以用它理解代码库、规划改动、编辑代码、执行检查、审查差异，并查看每个智能体的工作过程。

智能体运行时和工具在你的机器上执行。模型请求直接发送到你配置的提供商，使用你自己的 API 密钥或受支持的 OAuth 连接。Openbuff 没有托管推理兜底服务，也没有积分系统。使用云端模型时，请求仍会携带完成任务所需的上下文；需要本地模型推理时，请配置本地提供商。

[CLI 使用指南](docs/cli-guide.zh-CN.md) · [快速入门](docs/getting-started.zh-CN.md) · [配置参考](docs/configuration.zh-CN.md) · [SDK](sdk/README.zh-CN.md) · [文档目录](docs/README.md)

<a id="installation"></a>

## 安装并连接模型

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

npm 启动器会安装对应平台的二进制文件和运行资源。建议使用当前受支持的 Node.js 版本运行 npm；从源码开发则需要仓库固定的 Bun 版本。发布目标包括 Linux、macOS 的 x64/arm64，以及 Windows x64。部分原生审计、进程隔离和会话协作功能有更严格的平台要求，详见 [CLI 指南](docs/cli-guide.zh-CN.md)。

macOS 至少需要 11 版本。Windows 终端工具需要 Bash：可安装 Git for Windows、在 WSL 内运行 Openbuff，或通过 `OPENBUFF_GIT_BASH_PATH` 指定自定义 Bash 路径。

在终端界面中输入：

```text
/setup
```

选择提供商或自定义网关、连接凭据、选择模型，然后核对保存路径和作用范围。**Global** 用于跨项目配置，**This project** 用于当前仓库覆盖；通过环境变量明确指定的配置文件有独立的保存范围。

- API 提供商使用 `apiKeyEnv` 指定的环境变量，例如 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`。请在启动 CLI 前导出该变量。
- ChatGPT/Codex 订阅通过 `/provider connect codex` 连接，使用单独的 OAuth 凭据。OpenAI Platform API 密钥与 ChatGPT 订阅是两种不同的连接方式。
- Ollama 等兼容本地服务需要先启动服务，并安装所选模型。

只检查本地就绪状态、不发送推理请求：

```sh
openbuff provider doctor
```

在聊天中，`/provider status` 显示实际加载的配置和缺失凭据，`/models` 打开模型路由设置。模型和故障转移候选项由你的配置决定，Openbuff 不会悄悄切换到未配置的托管服务。

使用 npm 启动器时，`openbuff --check-update` 检查更新，`openbuff --update` 安装经过验证的更新。参见[连接与故障排查](docs/cli-guide.zh-CN.md#提供商与模型路由)。

## 在终端中工作

普通本地启动会恢复当前工作树中可用的会话，并聚焦输入框，不会自动发送提示词。也可以明确选择目录或携带初始任务：

```sh
openbuff --cwd /path/to/project
openbuff "解释这个仓库的身份验证流程"
openbuff --plan "规划迁移，并指出需要补充哪些测试"
openbuff --continue
```

项目目录应通过 `--cwd` 指定；位置参数会被当作提示词。

| 界面 | 用途 |
| --- | --- |
| 聊天 | 提交任务、附加文件或图片、阅读 Markdown 回复、检查工具结果、排队后续任务。 |
| Workspace — **F7**、`/workspace` | 当前工作、最近会话、已连接会话，以及 Jobs 和托管工作智能体入口。 |
| Agents — **F8** | 当前轮次的智能体树、各自任务说明、活动记录、保留结果，以及对可引导智能体的补充指示。 |
| Jobs — **F10**、`/jobs` | Openbuff 拥有的后台进程、已捕获日志，以及需要确认的停止请求。 |
| 命令面板 — **Ctrl+P** | 命令、文件、已捕获输出、工作队列和会话详情。 |
| 提示词历史 — **Ctrl+R** | 查找并复用以前的提示词。 |
| Extensions — `/extensions` | 管理技能、MCP 服务器及其工具授权。 |
| Models — `/models` | 选择已配置的提供商、模型和路由。 |
| Permissions — `/permissions` | 检查或调整命令审批设置。 |

**Enter** 提交消息；终端支持时，**Ctrl+J**、**Shift+Enter** 或 **Option+Enter** 插入换行。局部面板或编辑器未占用按键时，**Esc** 或 **Ctrl+C** 可中断正在生成的回复。**Ctrl+T** 折叠或展开智能体活动。`/help` 提供命令目录，[CLI 指南](docs/cli-guide.zh-CN.md) 说明不同界面的快捷键。

### 查看每个智能体的结果

Openbuff 可以将检索、推理、编辑、测试、审查等工作交给专用智能体。每个等待汇总的子智能体都会在自身结果确认后独立发布报告，较慢的同批任务不会阻塞已完成任务的结果。

折叠卡片中的 **Result** 保留多行文本，较长报告可以通过 **Show more result** 直接展开。Agents 界面继续提供任务和工具细节。运行时或提供商有上报时，卡片及详情会显示该智能体实例的上下文用量、已观察到的输入/输出/缓存 token，以及记忆复用计数。缺失的数据保持未知。智能体运行完成、任务只完成一部分、验证关卡通过，是不同的状态。

## 选择工作方式

| 模式 | 适用流程 |
| --- | --- |
| **Default** | 根据已配置的智能体和审批策略，完成探索、实现、验证和审查。 |
| **Plan** | 在受限工具权限下调查并制定计划。修改源码的工具会被拒绝，指定的计划产物仍可创建；子智能体执行终端命令需要受支持的原生隔离。 |
| **Execute Plan** | 从选定的持久化计划推进实现，并维护执行进度。 |

使用 `/mode:default`、`/mode:plan`、`/mode:execute_plan` 切换模式。选择会跨 New Chat 和重启保存。`--plan` 为本次启动明确请求兼容的 Plan 权限。

持久化计划位于 `.agents/sessions/<slug>/`。`/plans` 浏览计划，`/plan-use`、`/resume-plan`、`/update-plan`、`/plan-status`、`/lessons`、`/plan-timeline` 连接规划与执行。未提供所需目标时，相关命令可以打开计划选择器。详见[规划与执行](docs/cli-guide.zh-CN.md#规划与执行)。

## 代码理解、验证与记忆

- **仓库检索：** 本地索引提供路径、符号、导入关系、关联文件和命令发现。智能体还可以读取具体文件、大纲和目录子树。索引命中是调查线索，不等于已经读过源码，也不等于验证过改动。
- **代码编辑：** 结构化文件操作使用先读后改的证据，并区分已确认、失败和未确认的改动。多个智能体或进程共享工作树时，仍需通过当前检查。
- **验证与审查：** 使用 `fileChangeHooks` 配置项目检查。`/review` 是静态建议性审查，与执行测试、强制的编辑后关卡分开。无界面运行的 `--require-gate` 要求本次运行的新验证和独立 Base2 审查。
- **上下文与记忆：** `/context`、`/compact`、`/index`、`/usage`、`/memory` 分别展示不同的上下文和检索能力。`knowledge.md` 保存项目指导；持久化记忆保留关联源码的知识和决策。记忆复用计数不是模型记忆 token，也不保证内容正确。
- **其他工具：** 网页检索、本地图片读取、浏览器流程、MCP，以及语言和工具链分析，取决于模型能力、智能体声明的工具、宿主能力与配置。

详见 [CLI 指南](docs/cli-guide.zh-CN.md)、[智能体与工具参考](docs/agents-and-tools.zh-CN.md)、[仓库智能与记忆](docs/repository-intelligence.zh-CN.md)。

## 在脚本或 CI 中运行

`openbuff run` 是无交互界面的入口，使用已配置的提供商，也可以调用 CLI 打包的智能体：

```sh
openbuff run --timeout 120 -p "解释失败测试，先不要修改文件"
printf '%s\n' '概述这个仓库' | openbuff run --json
openbuff run --continue -p "继续检查 API 包"
openbuff run --require-gate --timeout 600 -p "修复回归并验证改动"
```

`--json` 输出逐行 JSON 事件；`--model` 为本次运行及其子智能体选择已配置的主模型。`--output-schema <file>` 要求经过验证的 JSON 对象结果；未使用 `--json` 时，直接输出该对象。项目扩展和配置仍受信任策略约束，请在检查仓库后再使用 `--trust-project-agents`。

Shell 命令还包括 `provider`、`init`、`serve`、`jobs`、`service`、`mcp`、`ext`、`review-runtime`、`dash`、`replay`。Shell 命令与聊天中的斜杠命令是不同接口。使用 `openbuff <command> --help` 或[命令目录](docs/cli-guide.zh-CN.md#shell-命令)查看用法。

## 会话协作与后台工作

普通子智能体派生属于一个任务内部。关联会话、托管工作智能体和后台进程任务使用不同的控制方式：

- **Sessions & inbox：** 通过明确的 Observe、Message、Steer、Assign 授权连接本地会话。任务邀请不会自动启动另一位操作者的模型轮次。
- **Lead 与托管工作智能体：** 在受支持的 Linux 宿主上，使用明确授权、本地分配、预算和结果凭据。工具集受限，不继承父智能体审批，也不是任意执行 Shell 的智能体。
- **Worktrees：** 支持审阅后的工作树分配及手动集成流程。创建工作智能体或工作树不代表自动合并。
- **命名服务：** 经过审批的调用者可以在同一工作树和配置档案中共享一个受管理的开发进程。
- **`serve` / `--attach`：** 通过 ACP 连接本地服务会话。执行、信任和审批权限由服务宿主持有，Jobs 的远程访问需要宿主明确启用。

支持平台和设置步骤见[工作区、会话与 Jobs](docs/cli-guide.zh-CN.md#工作区会话与-jobs)。

## 自定义智能体、技能和工具

无需打开 TUI，即可生成项目上下文和智能体类型：

```sh
openbuff init --cwd /path/to/project
```

项目智能体位于 `.agents/`，用户级智能体可放在 `~/.agents/`。例如，将以下内容保存为 `.agents/source-reader.md`：

```markdown
---
name: source-reader
description: Explain a focused set of source files.
tools: [read_files, read_outline, code_search]
---
回答前先读取相关源码。报告文件路径、发现，以及无法验证的部分。
不要修改源码。
```

TypeScript 智能体还可以声明提示词、工具、可派生的智能体、结构化输出和 `handleSteps` 生成器。生成器工具调用使用 `{ toolName, input }`，参见[可运行示例](docs/cli-guide.zh-CN.md#自定义智能体技能与-mcp)。CLI 加载已受信任的项目定义后，可以在普通聊天中用 `@agent-id` 选择可用智能体。

技能位于 `.agents/skills/` 或 `~/.agents/skills/`。添加 MCP 服务器并不意味着授予所有工具：请在 `/extensions` 中检查授权。[配置参考](docs/configuration.zh-CN.md)说明了信任与作用范围。

## 嵌入 SDK

```sh
npm install @openbuff/sdk
```

SDK 的宿主需要提供智能体定义，不会自动加载 CLI 的完整编程智能体注册表。以下完整示例使用一个仅回复文本的简单智能体，以及你配置的默认模型：

```ts
import { OpenbuffClient, type AgentDefinition } from '@openbuff/sdk'

const greeter: AgentDefinition = {
  id: 'greeter',
  displayName: 'Greeter',
  toolNames: [],
  instructionsPrompt: '直接回答用户。',
}
const client = new OpenbuffClient({ cwd: process.cwd() })
const result = await client.run({
  agent: greeter,
  prompt: '用中文和英文问好。',
})
if (result.output.type === 'error') throw new Error(result.output.message)
console.log(result.output)
```

[SDK README](sdk/README.zh-CN.md)提供明确的宿主配置、经过审阅的智能体定义、事件流、模型覆盖、JSON Schema 输出、继续会话和取消示例。`OpenbuffClient` 是主导出，`CodebuffClient` 保留为兼容别名。

## 开发与贡献

使用 `.bun-version` 固定的 **Bun 1.4.4**；CI 的 Node 版本记录在 `.node-version`。

```sh
git clone https://github.com/AnzoBenjamin/openbuff.git
cd openbuff
```

在克隆的仓库根目录执行：

```sh
bun install
bun run start-cli
```

CLI 测试和类型检查应通过包脚本执行：

```sh
cd cli
bun run test
bun run typecheck
```

测试脚本会设置所需的隔离、原生资源预加载和单元测试发现规则。安装 tmux 后，在仓库根目录使用 `(cd cli && bun run test:integration)` 执行终端集成测试。在仓库根目录构建：

```sh
bun --no-env-file --no-install cli/scripts/build-binary.ts openbuff 1.0.0 --smoke-built-binary
```

手动安装开发版本时，需要将二进制与构建生成的配套资源一同保留。详见[开发指南](docs/development.zh-CN.md)、[测试指南](docs/testing.zh-CN.md)、[CLI 包说明](cli/README.zh-CN.md)、[贡献指南](docs/contributing.zh-CN.md)。

## 文档与支持

| 主题 | 指南 |
| --- | --- |
| CLI 日常使用 | [English](docs/cli-guide.md) · [简体中文](docs/cli-guide.zh-CN.md) |
| 首次连接 | [快速入门](docs/getting-started.zh-CN.md) |
| 提供商、路由、检查钩子与信任 | [配置参考](docs/configuration.zh-CN.md) · [本地模式](docs/local-mode.zh-CN.md) |
| 智能体和工具契约 | [智能体与工具](docs/agents-and-tools.zh-CN.md) |
| 记忆与仓库检索 | [仓库智能](docs/repository-intelligence.zh-CN.md) |
| SDK | [SDK README](sdk/README.zh-CN.md) |
| 开发与架构 | [文档目录](docs/README.md) |

通过 [GitHub Issues](https://github.com/AnzoBenjamin/openbuff/issues)报告问题或提出功能需求。新配置应使用 `openbuff`、`OPENBUFF_*`、`openbuff.json`。`CODEBUFF_API_KEY` 仍可作为 `OPENBUFF_API_KEY` 的兼容回退，但其他历史配置名称不应被视为仍受支持。
