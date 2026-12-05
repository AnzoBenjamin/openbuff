<!-- translation-source: docs/getting-started.md; sha256: 036a92849c570a576753b4b955e1004ccc55ef0f7f0bb9fef39927eb40bf516a -->
<a id="getting-started-with-openbuff"></a><!-- translation-anchor -->

# Openbuff 入门

[English](getting-started.md) | 简体中文

[英文 CLI 指南](cli-guide.md) · [简体中文使用指南](cli-guide.zh-CN.md)

Openbuff 在本地运行编程智能体和工具，并将模型推理请求路由到你配置的提供商。无需 Openbuff 账户或积分。你仍需要具备所选 API 提供商的访问权限、受支持的 ChatGPT/Codex OAuth 连接，或正在运行的本地模型服务器。

<a id="1-install-and-launch"></a><!-- translation-anchor -->

## 1. 安装并启动

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

npm 包装程序会安装对应平台的可执行文件和运行时资源。发布目标涵盖 Linux/macOS 的 x64 和 arm64，以及 Windows x64；某些专用原生功能的要求可能更严格。源码开发使用固定版本的 Bun 运行时，而非 npm 安装方式。

macOS 需要 11 或更新版本。在 Windows 上，终端工具需要 Bash：安装 Git for Windows、在 WSL 中运行 Openbuff，或通过 `OPENBUFF_GIT_BASH_PATH` 指定自定义位置。

要选择其他交互式工作目录，请使用 `openbuff --cwd /path/to/project`。位置参数中的文本会作为初始提示词。直接启动会打开一个可用的本地对话，而不会发送任务。

<a id="2-connect-a-provider"></a><!-- translation-anchor -->

## 2. 连接提供商

<a id="guided-setup"></a><!-- translation-anchor -->

### 引导式设置

在 TUI 中输入：

```text
/setup
```

选择提供商或自定义网关，提供凭据连接，选择模型，然后核对具体变更。**全局**使其在各项目中可用。**此项目**保存仓库级覆盖配置。如果 `OPENBUFF_PROVIDER_CONFIG` 固定指定了某个文件，设置也可以改为面向这一显式作用域。

常见方式：

```text
/setup openai
/setup anthropic
/setup ollama
/provider connect codex
/models
```

对于使用 API 密钥的提供商，请在启动 Openbuff 之前导出其指定的变量：

```sh
export OPENAI_API_KEY="your-key"
openbuff
```

在 Windows 上请使用所用 shell 的等效语法。不要将密钥值粘贴到提示词中，也不要将其提交到仓库。`apiKeyEnv` 是变量名，而不是密钥本身。

ChatGPT/Codex 订阅访问使用独立的 OAuth 连接。OpenAI Platform 密钥无法连接订阅。目前的 OpenCode Go 设置使用符合资格的 OpenCode Console 密钥，其变量名为 `OPENCODE_API_KEY`；`opencode-go-legacy` 使用旧端点和 `OPENCODE_GO_API_KEY`。对于 Ollama，请先启动服务器并安装所选模型，再开始使用。

<a id="shell-setup"></a><!-- translation-anchor -->

### Shell 设置

也可以在 shell 中检查提供商配置：

```sh
openbuff provider add openai --scope global --set-default --dry-run
openbuff provider add openai --scope global --set-default
openbuff provider doctor --json
```

修改操作必须指定作用域；单独运行 `openbuff provider` 只会显示状态。现有定义不会被静默替换——在选择 `--replace` 之前，请检查报告的冲突。

命名账户必须通过路由来选择。仅添加账户不会更改默认凭据：

```sh
openbuff provider account openai work --scope global --key-env OPENAI_WORK_KEY
openbuff provider route work --scope global --candidate '{"provider":"openai","model":"gpt-5.5","account":"work"}' --set-default
```

请先导出 `OPENAI_WORK_KEY`，并替换为你的账户可用的模型。现有模式/智能体覆盖配置的优先级仍可能高于新的默认值；编辑后请检查状态。

<a id="manual-configuration"></a><!-- translation-anchor -->

### 手动配置

一份完整的用户全局 `openbuff.json` 可以如下所示：

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5"]
    }
  },
  "defaultModel": "openai/gpt-5.5"
}
```

请使用严格的 JSON，不含注释或尾随逗号。模型 ID 必须在你的提供商账户中可用。受支持的提供商协议类型为 `openai-compatible`、`anthropic-compatible` 和 `chatgpt-oauth`。

默认配置目录因平台而异；`OPENBUFF_CONFIG_DIR` 可用于更改其位置。`OPENBUFF_PROVIDER_CONFIG` 会选择一个配置根文件及其包含的文件，取代常规的全局/祖先目录发现流程。否则，后加载的符合条件的文件会覆盖较早的声明，其中也包括向上搜索祖先目录时加载的文件。请查阅[配置参考](configuration.zh-CN.md#config-file-locations)，不要假设距离最近的文件总是优先。

<a id="3-select-models-and-verify-readiness"></a><!-- translation-anchor -->

## 3. 选择模型并验证就绪状态

```text
/provider status
/models
```

`/models` 用于选择已配置的模型或命名路由。对于内置根智能体，模式路由为 `modes.default`、`modes.plan` 和 `modes.executePlan`；`agents[agentId]` 提供智能体路由，而 `defaultModel` 用于其他尚未配置的任务。所有智能体可以使用同一个模型，也可以使用不同的已配置模型。只使用已配置的提供商路由。

```sh
openbuff provider doctor
```

此命令会检查本地就绪状态，不执行推理。如需显式进行网络检查：

```sh
openbuff provider doctor --catalog openai
openbuff provider doctor --inference
```

目录模式会获取模型发现信息；推理检查会发送一条简短的固定测试提示词，可能消耗配额。它不会验证工具支持情况。TUI 中的 `/provider models <id> --refresh` 会预览发现操作；添加 `--confirm` 才会允许发出请求。在你审查配置/路由变更之前，发现的模型仅保存在缓存中。

<a id="4-try-a-task-and-follow-its-work"></a><!-- translation-anchor -->

## 4. 尝试任务并跟踪执行过程

先从解释性任务开始：

```text
Explain this project's entry points, test commands, and package boundaries. Read the relevant files and identify anything you could not verify.
```

然后请求一项范围明确的修改及其验证。使用 **F8** 查看每个智能体，使用 **F7** 打开工作区，使用 **F10** 查看后台任务。已完成的子智能体结果会独立于其他同级智能体内联显示，并支持多行展开；如有可用数据，还会显示观测到的用量。

如需规划，请通过 `/mode:plan` 切换模式；使用 `/plans` 和 `/resume-plan` 将持久保存的计划衔接到执行。模式、审批和项目信任是彼此独立的选项。项目信任提示会列出将被启用的本地智能体、技能、MCP 配置及其他设置。

<a id="5-automate-when-ready"></a><!-- translation-anchor -->

## 5. 准备就绪后进行自动化

在项目目录中运行：

```sh
openbuff run --timeout 120 -p "Inspect this repository without editing source"
printf '%s\n' 'Summarize the API package' | openbuff run --json
```

`run` 是无界面命令，不支持 `--cwd`。有关结构化输出、续接会话、显式选择模型，以及 `--require-gate` 所要求的最新验证/审查，请参阅[无界面使用](cli-guide.zh-CN.md#headless-use)。

<a id="troubleshooting"></a><!-- translation-anchor -->

## 故障排查

| 问题 | 检查项 |
| --- | --- |
| `No model configured for agent ...` | `/setup`、`defaultModel`，以及当前启用的模式/智能体路由。 |
| 缺少密钥变量 | `apiKeyEnv` 的确切名称，以及是否在启动前导出。 |
| OAuth 不可用 | 使用 `/provider connect codex` 连接；检查提供商就绪状态。 |
| 启用了错误的配置 | `/provider status`；显式文件选择、加载的祖先目录配置、信任状态及现有路由覆盖配置。 |
| 本地模型不可用 | 服务器地址、已安装的模型 ID 及兼容协议。 |
| 规划终端拒绝执行 | 主机报告的原生强制约束要求；文件/搜索分析可能仍然可用。 |
| 手动安装二进制文件后缺少解析器功能 | 安装匹配的同级资源文件，或使用 npm 包装程序；参阅[开发资源](development.zh-CN.md#tree-sitter-release-assets)。 |

<a id="next-steps"></a><!-- translation-anchor -->

## 后续步骤

- [CLI 指南](cli-guide.zh-CN.md) · [简体中文](cli-guide.zh-CN.md) — 完整工作流和命令目录。
- [配置](configuration.zh-CN.md) — 作用域、合并、账户、路由、钩子、审批和沙箱设置。
- [本地模式](local-mode.zh-CN.md) — 会话关联、Lead/受管工作智能体、任务、服务及附加连接。
- [SDK](../sdk/README.zh-CN.md) — 使用由宿主显式持有的智能体定义进行嵌入式集成。
- [文档索引](README.md) — 技术和开发参考资料。
