<!-- translation-source: docs/configuration.md; sha256: 7e247d00cc06f3cfdac207cb41faa29ea852cafed9d81c922861da55fb789922 -->
<a id="openbuff-configuration"></a><!-- translation-anchor -->

# Openbuff 配置

[English](configuration.md) | 简体中文

Openbuff 采用本地优先 / BYOK 模式：所有模型路由、提供商凭据和
文件变更钩子都在 JSON 配置文件中声明。没有托管后端作为回退——每个请求
都会解析到你配置的某个提供商。

本文介绍配置的存放位置、多个配置文件的合并方式，
以及如何配置 `fileChangeHooks`（在智能体编辑文件后运行的
验证关卡）。

日常 CLI 工作流程请从[英文 CLI 指南](cli-guide.md)
或[简体中文使用指南](cli-guide.zh-CN.md)开始。配置文件按
严格 JSON 解析。下文标记为 `jsonc` 的代码块使用注释或片段进行
说明；保存前，请删除注释和尾随逗号，并将其组装为完整的 JSON
对象。完整的 `json` 示例在替换为你自己的路由和命令后，
可以直接复制使用。

<a id="config-file-locations"></a><!-- translation-anchor -->

## 配置文件位置

Openbuff 使用 `OPENBUFF_CONFIG_DIR` 选择的配置目录，或平台
默认目录（Windows 上为 `APPDATA/openbuff`；其他情况下，若设置了
XDG_CONFIG_HOME，则为 `XDG_CONFIG_HOME/openbuff`，否则为 `~/.config/openbuff`）。在
下方列表中，`<configDir>` 表示解析得到的配置目录。

如果设置了 **`OPENBUFF_PROVIDER_CONFIG`**，它会选定一个根文件及该
文件的包含项和隐式片段。此时会跳过通常的全局配置和祖先目录配置
发现过程。相对路径选项基于调用/配置
工作目录解析。

否则，文件按以下顺序加载。符合条件的后续声明会覆盖
先前声明，但仍受下文的信任/来源检查约束：

1. **`<configDir>/provider-config.json`**——用户全局配置。
2. **`<configDir>/openbuff.json`**——用户全局配置（另一个文件名）。
3. **从当前目录向上遍历祖先目录中的 `openbuff.json`**。
   此遍历最多访问十个目录，在到达用户主目录
   或文件系统根目录时停止；只有设置了
   `OPENBUFF_TRUST_ANCESTOR_CONFIG=1` 时，才不受这些主目录/深度限制。
   遍历开始前并不要求起始目录位于主目录之下。由于遍历方向向上，
   符合条件的后续祖先目录声明可能覆盖更近的项目中的值。

在此遍历中找到的主目录文件 `~/openbuff.json` 具有祖先目录/项目
来源；它与用户全局配置目录中的文件并非同一来源。
可通过 `/provider status` 查看生效值及其来源路径。

> **项目信任。** 从当前目录/祖先目录遍历中获取的配置（以及其中的
> `openbuff.d/` 片段）属于项目作用域。在你信任该项目之前，它只能收紧策略：
> 带有 `apiKeyEnv` 的提供商、ChatGPT OAuth 提供商以及对
> 你自己的提供商的重新定义会被忽略；只有当 `defaultModel`、`visionModel`、模式、智能体、
> 故障转移和语义索引路由解析到你已配置的提供商时，才会保留它们；
> `fileChangeHooks` 和 `autoFileChangeHooks` 会被
> 忽略；`approvalMode` 只能变得更严格；`sandbox.mode` 不能被
> 关闭。项目技能、`.agents/` 智能体和 `.agents/mcp.json` 遵循
> 同一决定。交互式 TUI 会为每个项目询问一次，并列出将启用的内容；
> `openbuff run` 和 `serve` 会打印提示，并保持
> 不受信任状态。`--trust-project-agents`（TUI、`run`、`serve`）会记录一次
> 显式授权。决定存储在
> `~/.config/openbuff/project-trust.json` 中（仅所有者可访问），以项目的
> 真实路径以及其配置文件和 `.agents/mcp.json` 的哈希为键；这些文件的任何变更
> 都会触发重新询问。CI 可以设置 `OPENBUFF_TRUST_PROJECT_CONFIG=1`，
> SDK 宿主则向 `run()` 传入 `trustProjectConfig: true | false`（省略时使用
> 已存储的决定）。显式选择的根文件和用户全局文件各自具有
> 受信任的来源；包含文件中位于授权来源之外的路由或凭据声明
> 仍会接受单独检查。项目信任并不授予
> 祖先配置的信任。

> **凭据：** 配置可以包含环境变量名，但不能包含密钥值。
> `openbuff provider account ... --key-stdin` 会在支持所有者权限的平台上将密钥存储在本地用户
> 配置目录中，并保存一个绑定到该提供商 ID 和 HTTPS 端点的不透明
> `secretRef`。这是一个仅所有者可访问的
> 文件，而非系统钥匙串。在 Windows 上或本地存储不可用时，使用 `--key-env`。
> ChatGPT OAuth 仍存储在其独立的 `credentials.json` 中。

使用 `/setup` 可以预览对 **Global**（全局，推荐）、**This project**（当前项目）
或 **pinned config**（固定配置）的编辑。新建的全局编辑使用用户
配置目录下的 `openbuff.json`；如果只存在 `provider-config.json`，则直接编辑该文件。
编辑仅更新所选文档，不会更新继承的配置或
包含的片段。审阅界面会说明其他配置层或项目信任是否会
阻止该变更生效。无界面写入必须指定 `--scope`；
添加 `--dry-run` 可在不写入、也不从标准输入读取密钥的情况下预览。

<a id="fragmented-configs-openbuffd"></a><!-- translation-anchor -->

### 分片配置（`openbuff.d/`）

任何配置文件都可以通过 `extends`、
`include` 或 `includes` 将配置委托给片段目录（也可以使用
与该文件相邻的隐式 `openbuff.d/` 目录）。片段目录按字母顺序读取；其中的每个 `*.json`
文件都会在父文件之前依次合并。本仓库提供了一个
可复制的模式示例（`openbuff.json.example` 和
`openbuff.d.example/`）；将其复制为 `openbuff.json` 和 `openbuff.d/` 即可
采用此模式：

```
openbuff.json.example      # root (minimal / pointer)
openbuff.d.example/
  providers.json           # provider definitions
  routes.json              # defaultModel, modes, agents overrides
  indexing.json            # local index settings
  hooks.json               # fileChangeHooks (see below)
```

<a id="what-goes-in-a-config"></a><!-- translation-anchor -->

## 配置内容

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5", "gpt-5.4-mini"]
    }
  },
  "defaultModel": "openai/gpt-5.5",
  "modes": {
    "default": "openai/gpt-5.5",
    "plan": "openai/gpt-5.5",
    "executePlan": "openai/gpt-5.5"
  },
  "agents": {
    "thinker": "openai/gpt-5.5",
    "code-reviewer": "openai/gpt-5.5"
  },
  "fileChangeHooks": [
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240
    }
  ]
}
```

请替换为你的账户可用的模型以及项目中存在的
命令。设置 `defaultModel` 不会移除现有的模式/智能体覆盖项。

<a id="model-routing-resolution"></a><!-- translation-anchor -->

### 模型路由解析

对于每个智能体步骤，Openbuff 按以下优先级顺序解析模型：

1. 内置根智能体的 `modes[mode]`：`default`（`base`、`base2`）、
   `plan`（`base-plan`、`base2-plan`）和 `executePlan`
   （`base-execute-plan`、`base2-execute-plan`）。
2. 子智能体和非模式智能体的 `agents[agentId]`。
3. 上述规则均未匹配时使用 `defaultModel`。
4. 调用方显式传入的 `model`（最后的备选项）。
5. **硬错误**——如果没有配置任何模型，Openbuff 会抛出：
   `No model configured for agent '<id>'. Run /setup or set defaultModel
(or agents['<id>']) in your openbuff.json.`

如需在单次运行范围内覆盖主模型，使用 `openbuff run --model <provider/model>`
或 SDK `client.run({ ..., model })`。它会应用到该次运行中的根智能体及其后代，
保留配置的故障转移，不会延续到后续
轮次，也不会改动这些配置文件。目前，远程 ACP 后端
在支持模型协商之前会拒绝显式覆盖。

**不存在按智能体硬编码的回退模型**。智能体
模板上的 `model:` 字段仅用于说明意图——运行时绝不会读取它。这
确保 `openbuff.json` / `routes.json` 是 BYOK 路由的权威来源。

新预设会为随附的实现、修复、审查和专家智能体初始化路由。这些路由条目复用所选预设模型；不会增加提供商定义或凭据。现有安装会保留其提供商设置，而仅配置了一个模型的用户可以将所有智能体都路由到同一模型。只有添加、移除或编辑提供商本身时，`providers.json` 才会变更。

<a id="selecting-a-provider-api"></a><!-- translation-anchor -->

### 选择提供商 API

`openai-compatible` 提供商可以通过 `apis` 同时声明
`chat-completions` 和 `responses`。`defaultApi` 为普通模型路由选择 API；
没有这些字段的现有配置会保持当前行为。两个
API 可以使用相同的基础 URL 和凭据。例如，在某个提供商内部：

```jsonc
"apis": ["chat-completions", "responses"],
"defaultApi": "chat-completions",
```

`/provider` 为自定义 OpenAI 兼容提供商提供此选择。可以在 `/models` 中选择
特定 API 的路由，或在配置或 `--model` 中使用
`gateway/gpt-5.5#responses`（或 `#chat-completions`）这样的限定路由。
后缀是本地路由选择器，不会作为提供商
模型 ID 的一部分发送。只声明你的网关实际提供的 API；配置路由
不会探测该 API，也不会仅因为请求失败就回退到其他 API。

Responses 请求默认使用一个在对话作用域内稳定的提示缓存键。
对于拒绝该字段的提供商，使用 `compatibility.promptCacheKey: false`；
只有在支持的情况下，才将其设置为 `true`，以在 Chat Completions 上启用它。
这请求的是缓存亲和性，而非延长保留时间，也不保证缓存命中。

<a id="model-discovery-auth"></a><!-- translation-anchor -->

### 模型发现的身份验证

OpenAI 兼容提供商可以从提供商
端点发现可用模型。推断出的发现端点使用 `<baseURL>/models`（或提供商
特定的自动检测方式，例如 Ollama `/api/tags`）。通过 `discovery.endpoint`
可以将模型发现指向自定义目录端点，而不妨碍
本地/BYOK 工作流程。

当提供商具有 `apiKeyEnv` 时，发现身份验证由
`discovery.auth` 控制：

- `auto`（默认）：对于推断出的端点，以及与 `baseURL` 同源的显式端点，
  发送 `Authorization: Bearer <apiKeyEnv>`；对于
  显式的跨源端点则省略该请求头。
- `provider`：始终发送提供商 Authorization 请求头，包括发送到
  你显式信任的跨源自定义发现端点。
- `none`：发现时绝不发送提供商 Authorization 请求头。

```jsonc
{
  "providers": {
    "custom": {
      "type": "openai-compatible",
      "baseURL": "https://api.example.com/v1",
      "apiKeyEnv": "EXAMPLE_API_KEY",
      "models": [],
      "discovery": {
        "strategy": "custom",
        "endpoint": "https://catalog.example.com/models",
        "auth": "provider",
        "arrayPath": "results.models",
        "idPath": "slug",
      },
    },
  },
}
```

<a id="failover-routing"></a><!-- translation-anchor -->

### 故障转移路由

使用**命名路由**可为一次选择指定有序候选项。每个
候选项都指定一个确切配置的提供商、模型，以及可选的
API 和账户。例如，将下方示意端点和模型 ID
替换为你自己的网关：

```jsonc
{
  "providers": {
    "direct": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apis": ["responses", "chat-completions"],
      "defaultApi": "responses",
      "models": ["gpt-5.5"],
      "accounts": { "work": { "apiKeyEnv": "OPENAI_WORK_KEY" } }
    },
    "gateway": {
      "type": "openai-compatible",
      "baseURL": "https://gateway.example/v1",
      "models": ["vendor/gpt-5.5"],
      "accounts": { "team": { "apiKeyEnv": "TEAM_GATEWAY_KEY" } }
    }
  },
  "routes": {
    "coding": {
      "candidates": [
        { "provider": "direct", "model": "gpt-5.5", "api": "responses", "account": "work" },
        { "provider": "gateway", "model": "vendor/gpt-5.5", "account": "team" }
      ]
    }
  },
  "defaultModel": "route:coding"
}
```

也可以在 `modes`、`agents` 或 `--model` 中使用 `route:coding`。命名
路由不会继承全局 `failoverModels` 列表，也不会根据模型名称
猜测等价关系。受信任配置必须授权整条链。同一
服务上的账户可能共用配额；使用 `quotaGroup` 标记共享限额。

在产生任何输出或工具效果之前，命名路由可以因凭据或模型不可用、
配额耗尽、速率限制或瞬时传输
故障而切换。该提供商提示的等待时间不会被缩短以提前重试；
可以转而尝试显式配置了独立配额的候选项。
在后续请求中，Openbuff 会避免重新使用处于配额冷却期的账户，
直到其冷却结束。下一次尝试仍必须满足请求
能力、支出策略，以及剩余的尝试次数和已用时间
预算。取消、内容策略拒绝以及
一般验证或权限错误不会触发提供商切换。调用方的敏感
请求头和提供商专属选项不会转发给替代项。
一旦已有可观察输出或任何已提交的工具派发，生成过程在出错时就会停止，
而不会重放。

<a id="legacy-global-list"></a><!-- translation-anchor -->

#### 旧版全局列表

`failoverModels` 字段（位于 `openbuff.json` / `routes.json` 的顶层）
列出用于旧版模型选择的备用模型 ID：

```jsonc
{
  "defaultModel": "openai/gpt-5.5",
  "failoverModels": [
    "openrouter/anthropic/claude-sonnet-4.5",
    "opencode-go/glm-5.1",
  ],
}
```

以下行为与 `sdk/src/impl/failover.ts` 和
`sdk/src/impl/llm.ts` 中的实现一致：

- **条目列表是模型 ID，而非提供商 ID。** 每个条目都经过与主模型
  相同的提供商解析步骤，因此必须能够解析到
  `providers` 中的提供商。
- **主模型符合条件时优先尝试。** 已配置的和隐式的
  ChatGPT OAuth 路由会遵守请求的 OAuth 排除条件及本地
  速率限制缓存。被排除的 OAuth 路由会在读取 OAuth 凭据之前选择符合条件的已配置
  BYOK 备选项，或返回可据以采取行动的
  路由错误。故障转移列表会针对
  主模型去重，因此重复主模型的 `failoverModels` 条目不会
  导致冗余的同模型尝试（`resolveModelsToTry`）。
- **重复备选项会自动合并。** `resolveModelsToTry` 还会对
  `failoverModels` _内部_去重，并保留首次出现的顺序——因此，
  像 `["backup-a", "backup-a", "backup-b"]` 这样配置错误的列表会被视为
  `["backup-a", "backup-b"]`，循环不会浪费性地对同一
  备用模型尝试两次。
- **可触发故障转移的错误：** `401`、`403`（身份验证）、`500`、`502`、`503`、
  `504`（服务器）和 `529`（Anthropic 过载，包括状态为 200 的流中出现的 SSE
  `overloaded_error` 事件）。这些与
  `FAILOVER_ELIGIBLE_STATUS_CODES` 一致。身份验证错误会立即进行故障转移（
  内层重试循环不会重试此类错误）；5xx 和 529 会先由
  内层循环重试，只有重试耗尽后才进行故障转移。
- **身份验证失败会在当前会话中降低该路由的优先级：** 在 `401`/`403`
  故障转移之后，后续请求会从备选项开始，而不再向失败的主路由
  多发起一次往返请求。降级的路由仍留在列表中，作为
  最后的备选项。默认路由健康状态的作用域由捕获的配置
  和已配置的凭据值限定，因此共享模型 ID 的无关 SDK 宿主
  不会相互降低路由优先级。进程最多保留最近使用的 64 个
  作用域。自定义凭据端口按宿主对象身份隔离；
  已存储 OAuth 文件元数据的修订仅会使 OAuth 路由的健康状态失效，
  而无需加载尚未使用的令牌值。在自定义端口内部就地轮换凭据的宿主
  必须清除健康状态，或注入自己的注册表。
  凭据变更或重启会清除相应的降级状态。CLI 会持续显示
  一行警告，指出接下来将尝试哪条已配置路由。
- **仅重试的例外：** `429`（速率限制）和 `408`（超时）**不属于**
  可触发故障转移的错误——退避是经过验证的应对方式，而因 429 进行故障转移
  可能使负载在提供商之间级联传播。
- **尚未产出内容的门控条件：** 只有在**尚未产出任何内容**时才触发故障转移，
  因而不会在多次尝试之间重复部分输出。如果
  流已经传递了文本、推理或工具调用，则会
  直接报告错误。尚未传递的工具调用会在重试前丢弃。
- **重试由单一主体负责：** Openbuff 会禁用 AI SDK 对
  流式、文本和结构化请求的自动重试。其共享策略默认在
  初次尝试之后重试三次，采用带抖动的指数等待，
  上限为八秒。有效的整数或 HTTP 日期形式的 `Retry-After` 提示
  最多会遵守 120 秒，单个请求的等待总时间最多为 180 秒；
  格式错误的提示会回退到指数等待。等待会随
  运行取消，因此绝不会超出运行截止时间。流式
  重试状态包含实时剩余时间倒计时；计时更新会合并为
  CLI 中的一行弱化显示，在取消/结束时停止，并且不会增加尝试次数
  或重新开始已捕获的等待。不带倒计时的历史事件仍保留
  原有的静态延迟显示。整个生成过程还受到一个已用时间截止限制，
  而不只是退避等待受限。
  内容策略拒绝和中止不会重试或故障转移，即便
  它们包装了可重试的 HTTP 状态也是如此。上下文修复和 OAuth 恢复
  会消耗同一份有限的请求尝试账本。流式、文本和
  结构化请求共享协调器；仅支持流式的 OAuth 路由
  无法处理非流式请求。
- **未启用的凭据：** 上下文窗口和视觉能力检查
  使用路由元数据，而不验证 API 密钥。只有选中某条请求路由时，
  才会验证其凭据。备用密钥缺失不会阻止
  健康的主路由；选择该备选项时会返回可据以采取行动的配置
  错误，并将主路由的失败保留为其原因。
- **`preferModelParam` 绕过：** 每次尝试备选项时，故障转移循环在解析智能体模型时都会设置
  `preferModelParam: failoverIndex > 0`。这
  使该次尝试中显式指定的备用模型 ID 优先于模式/智能体/defaultModel 路由，
  因此每个 `failoverModels` 条目都会被实际尝试，而不会
  通过 `openbuff.json` 路由被悄然重新解析回主模型。
  主模型尝试（索引 0）仍正常遵循路由。

故障转移与 `fileChangeHooks` 无关：它是一种提供商请求级
机制，而非编辑后的验证关卡。

<a id="model-capabilities"></a><!-- translation-anchor -->

### 模型能力

能力（上下文窗口、图像输入、推理支持、定价等）
**仅**根据提供商配置中的显式元数据解析：

- `provider.defaultCapabilities`——应用于该提供商下的每个模型。
- `provider.modelCapabilities[modelId]`——每个模型的覆盖项。

从 `contextWindowTokens` / `compatibility.*` 推断能力的旧方式已经
移除。请显式声明能力：

```jsonc
{
  "providers": {
    "pioneer": {
      "type": "openai-compatible",
      "baseURL": "https://api.pioneer.ai/v1",
      "apiKeyEnv": "PIONEER_API_KEY",
      "models": ["claude-opus-4-8", "claude-sonnet-4-6"],
      "defaultCapabilities": { "input": { "image": true } },
      "modelCapabilities": {
        "claude-opus-4-8": {
          "context": { "windowTokens": 200000 },
          "quality": { "tier": "frontier" },
        },
      },
    },
  },
}
```

<a id="usage-negotiation-and-pricing"></a><!-- translation-anchor -->

#### 用量协商与定价

Openbuff 随附一份从
[models.dev](https://models.dev) 派生、范围受限且纳入版本控制的能力快照。运行时请求绝不会访问该服务。
目录仅在以下确切的规范路由上匹配完全一致的提供商模型 ID：

- 位于 `https://api.openai.com/v1` 的 `openai-compatible`
- 位于 `https://api.anthropic.com`（或 `/v1`）的 `anthropic-compatible`
- 位于 `https://openrouter.ai/api/v1` 的 `openai-compatible`

自定义网关、ChatGPT 订阅路由、未知 ID、标点/日期
变体，或挂在错误销售方下的模型，其能力仍保持未知。OpenRouter 记录绝不会
借用 OpenAI 或 Anthropic 直连价格。目录是优先级最低的
能力层；显式的 `defaultCapabilities` 和 `modelCapabilities` 仍然
优先。显式定价对象作为一个整体处理：缺失费率不会从
其他目录/发现来源的价目表中补齐。

生成的快照记录了 models.dev API 载荷哈希、单独
观测到的上游修订、生成的目录哈希、时间戳及 MIT 许可证。
API 不会证明其 Git 修订，因此清单会如实说明，而不会
声称存在密码学关联。上游的条件/分层价目表
不会被扁平化：这些记录仍可提供上下文/输出限制和
推理支持，但在实现支持分层的计费之前，定价仍保持未知。
使用以下命令离线验证纳入版本控制的产物：

```sh
bun run check:model-catalog
```

不同的 OpenAI 兼容端点对是否接受
`stream_options.include_usage` 存在差异。规范的 OpenAI 和 OpenRouter 路由默认请求
该选项，以保留在 `finish_reason: "tool_calls"` 之后延迟到达的用量。
设置 `compatibility.includeUsage: false` 可以退出此行为。对于其他已知
支持此选项的端点，将该字段设为 `true`；省略时，未知/自定义
端点请求中不会包含它。

仍可通过 `defaultCapabilities.pricing` 或
`modelCapabilities[modelId].pricing` 手动配置定价：

```jsonc
{
  "compatibility": { "includeUsage": true },
  "defaultCapabilities": {
    "pricing": {
      "inputPerMillionTokens": 3,
      "outputPerMillionTokens": 15,
      "cachedInputPerMillionTokens": 0.3,
      "cacheWriteInputPerMillionTokens": 3.75,
      "currency": "USD",
    },
  },
}
```

规范化输入分为未缓存、缓存读取和缓存写入三类。
Anthropic 兼容用量从其原始缓存字段进行规范化；如果
缓存写入量为正，但没有 `cacheWriteInputPerMillionTokens`，则保持未知，
而不会按普通输入费率收费。缺失或相互矛盾的
计数、不可能成立的分类总量、未定价的正数计费分项，以及缺失或
非 USD 的货币，也都会保持未知。这些值是每次请求的估算值，
并非提供商账单。

<a id="provider-request-spending-admission"></a><!-- translation-anchor -->

#### 提供商请求的支出准入

顶层 `spending` 会为本次运行及每次
前台、后台、重试、故障转移或受监督子智能体的提供商
尝试选择一套由根运行共享的策略：

```jsonc
{
  "spending": {
    "mode": "strict-capped",
    "capCents": 250,
    "currency": "USD",
  },
}
```

`strict-capped` 会在派发前，根据模型完整上下文窗口的
输入上界、强制执行的输出 token 上限，以及已启用的输入/缓存费率中的最坏值预留额度。
货币/定价未知、缺失上下文/输出边界、订阅路由，
或在可能写入缓存时缺失缓存写入定价，都会在 HTTP
请求发出前被拒绝。显式的零美元价格仍然有效。

对于无法提供此类边界的路由，可主动选择降级方案；该选择必须
显式作出，并在执行前固定：

```jsonc
{
  "spending": {
    "mode": "estimated-capped",
    "capCents": 250,
    "currency": "USD",
    "estimator": {
      "id": "team-conservative-v1",
      "reservationCents": 25,
      "maxConcurrentAttempts": 2,
    },
  },
}
```

每次未知/不完整/失败的尝试都会保留其全部预留额度。完整
且经过验证的用量加上已配置的 USD 定价，或提供商报告的费用，可以
用于核算调整；观测到的超支会被保留，并阻止后续准入。
重启后，活跃尝试会转为保留中的不确定费用。仅所有者可访问的权威
记录存储在配置的宿主框架状态目录下，并通过原子锁
在进程间共享。如果持久化存储不可用或损坏，设有上限的策略
会采取拒绝执行的封闭式失败。`{"mode":"uncapped"}` 保留完全访问
执行，并在没有本地上限的情况下报告未知费用。如果未选择顶层/运行策略，旧版根智能体的
`maxCostCents` 会映射为 `strict-capped`；
子智能体上限不会创建独立余额。这是本地准入控制，并非
精确的远程计费保证：已经准入且正在进行的请求仍然可能
导致超支。

`/provider models <provider> --refresh` 会在
仅所有者可访问的本地缓存中保留发现来源信息。受大小限制的响应与规范化的能力载荷
各自具有独立哈希；条目以端点/策略/提取
身份为键，并在跨进程锁保护下进行原子替换。添加恰好一个
匹配的已发现模型时，会持久化其完整的上下文/推理/定价
能力。现有的提供商默认字段或每模型字段仍具有
权威性；重复、缺失或不完整的价格记录不会凭空构造出
完整价目表。

<a id="output-token-ceiling"></a><!-- translation-anchor -->

#### 输出 token 上限

`context.outputTokens` 声明模型每次响应的输出 token 上限。
当智能体模板未声明自己的 `maxOutputTokens` 时，
该值会在智能体流式请求中以 `maxOutputTokens` 转发给提供商。
优先级：智能体模板的 `maxOutputTokens` > 每模型的
`modelCapabilities[modelId].context.outputTokens` >
`defaultCapabilities.context.outputTokens` > 提供商默认行为。

例如，将你的提供商的 `openbuff.d/providers.json` 中的
`modelCapabilities["your-model"].context.outputTokens` 设置为该模型支持的值。
这是请求的上限，并不能用来超过提供商实际的输出
或上下文限制。随附的基础智能体和编辑器智能体显式请求 64,000
个 token，因此其模板值优先于提供商配置。

工具和子智能体输出有各自独立的限制。在
256,000 字符父级预算内的子智能体输出会保留完整字符串；结构性
限制仍可能适用。输出被压缩时，回执会报告截断，
并在持久化成功时提供一个包含完整结果的 `artifactPath`。
如果该产物过大，无法一次读取，请分段读取。
提供商的 `maxOutputBytes` 设置控制的是传输诊断，而非
模型的 token 上限或这些父级回执的大小。

如果未设置上述任一值，则使用提供商自身的默认值（
Anthropic 兼容路径默认的上限较小，约为 4k，可能导致
多重编辑事务之类的大型工具调用载荷在 JSON 中途被截断）。注意：
`chatgpt-oauth` 后端不支持 `max_output_tokens`/`max_tokens`，
因此该上限在那里不生效。

随附的示例 `openbuff.d.example/providers.json` 在每个提供商上设置了
`defaultCapabilities.context.windowTokens: 500000`，作为
回退基线（将 `openbuff.d.example/` 复制到你自己的 `openbuff.d/`
即可采用）。因此，没有声明显式
`modelCapabilities[modelId].context.windowTokens` 覆盖项的模型会在
约 450k 个 token 时裁剪（500k 减去 10% 预留），而不是完全不裁剪。
每模型覆盖项仍优先于提供商默认值——如果某个模型的真实上下文窗口与
500k 基线不同，请在该模型上声明
`context.windowTokens`。（500k 这个值是仓库本地配置在
实际读取的 `defaultCapabilities` 字段中的选择；它不会恢复已移除的
旧版顶层 `contextWindowTokens` 字段。）

<a id="indexing-and-retrieval"></a><!-- translation-anchor -->

### 索引与检索

`indexing` 配置（参见随附的 `openbuff.d.example/indexing.json`
示例，或你自己的 `openbuff.d/` 中的 `indexing.json` 片段）控制
`query_index` 使用的本地仓库索引。
词法和图搜索在本机执行。语义索引需要主动启用，可能将查询和符合条件的源元数据
发送到配置的嵌入模型。嵌入式后端还可能包含每个文件最多 4,000 个字符的实现文本。
仅在允许提供商接收这些数据并接受相应费用时启用此功能。

`intelligence.backend` 默认为 `auto`。选择 `rust-sqlite` 或 `embedded` 需要设置
`intelligence.authorizedMigration: true`。已有的仓库权限来源仍然决定谁可以发布。
`intelligence.watchBudget.maxWatches` 限制监视的目录数量，与文件数量上限相互独立。
可用 `/index status` 查看覆盖缺口。下例的权重适用于嵌入式排序。

```jsonc
{
  "indexing": {
    "enabled": true,
    "cacheDir": ".codebuff-index",
    "exclude": [],
    "maxFiles": 20000,
    "weights": {
      "lexical": {
        "fileName": 5,
        "path": 2,
        "symbol": 3,
        "heading": 2.5,
        "concept": 1.5,
        "import": 1,
      },
      "graph": {
        "defines": 1,
        "imports": 0.7,
        "references": 0.9,
        "containsHeading": 0.8,
        "mentions": 0.6,
        "calls": 1.1,
      },
      "semanticBlend": 1,
    },
    "semantic": {
      "enabled": false,
      "model": "openai/text-embedding-3-small",
    },
  },
}
```

- `enabled`（`true`）——为 false 时，禁用所有索引构建和查询。
- `cacheDir`（`.codebuff-index`）——必须是单个隐藏目录名，且不能
  是 `.git`。Openbuff 拥有此目录，并且只会将其拥有的缓存
  输出从 Git 中排除。
- `exclude`（`[]`）——额外的目录名或忽略规则风格的路径。
  遍历器还会强制执行敏感路径规则、嵌套的 `.gitignore` 和
  `.openbuffignore` 文件规则，以及默认的临时/构建产物排除规则，包括
  `.agents/sessions`、`.omx`、`node_modules`、构建输出、缓存和
  生成的评测日志。位于 `.agents` 下其他位置的项目本地智能体定义
  仍可被索引。
- `maxFiles`（`20000`，允许范围为 `100..100000`）——索引文件数上限。
  遍历是确定性的。如果达到上限，状态会报告部分
  覆盖、跳过数量及未覆盖的前缀，而不会将
  索引呈现为完整状态。
- `lexical`——各匹配位置的词项匹配权重：
  - `fileName`（5）、`path`（2）、`symbol`（3）、`heading`（2.5）、
    `concept`（1.5）、`import`（1）。
- `graph`——代码图边权重：
  - `defines`（1）、`imports`（0.7）、`references`（0.9）、
    `containsHeading`（0.8）、`mentions`（0.6）、`calls`（1.1）。
- `semanticBlend`（1）——语义相似度融入最终
  词法+图分数的强度。设为 `0` 可禁用仅来自语义的贡献。
- `semantic.enabled`（`false`）和 `semantic.model`——通过
  显式配置的模型选择启用嵌入。现有向量按文件内容
  哈希复用；仅对已变更文件重新生成嵌入。

所有排名权重必须是有限的非负数。省略某个权重时，使用
上面显示的默认值。

<a id="index-lifecycle-status-and-repair"></a><!-- translation-anchor -->

#### 索引生命周期、状态与修复

Openbuff 会立即加载兼容的缓存快照，以增量方式
使其与文件系统变更保持一致，并在刷新期间明确将该快照标记为
`stale` 来提供服务。仅缓存年龄本身不会强制触发完整解析或
完整重新嵌入。只有配置或
模式发生不兼容变更、缓存无效/不属于 Openbuff，或显式请求重建时，才会进行完整重建。

索引状态区分 `disabled`、`building`、`ready`、`stale`、
`degraded` 和 `empty`。它还会报告语义状态、已索引文件数、
年龄、刷新状态、解析诊断和部分覆盖详情。在
CLI 中，使用 `/index status` 查看状态，使用 `/index explain <query>` 查看
排名依据，使用 `/index rebuild` 修复缓存。降级索引
会尽可能保留仍可用的最近一次已知有效元数据；返回的路径仍然只是
发现线索，应通过 `read_files` 或 `read_subtree` 验证。

`openbuff.d.example/indexing.json` 中的示例与这些默认值一致。

<a id="adaptive-reasoning"></a><!-- translation-anchor -->

## 自适应推理

`adaptiveReasoning` 默认启用，且绝不会更改已解析的模型
或提供商。显式设置的模式、智能体或默认推理强度仍然
具有权威性。否则，会根据所选模型声明的能力，为
规划/调试/审查选择高强度，为实现和根级
编排选择中等强度，为检索或上下文压缩选择低强度。声明
不支持推理的模型不会收到推理参数。单模型配置只会
在每个阶段复用该模型。设置 `"adaptiveReasoning": false` 可禁用
此回退行为。

<a id="context-budget-and-proactive-retrieval"></a><!-- translation-anchor -->

## 上下文预算与主动检索

Openbuff 随附多种减少上下文窗口占用的机制（上下文预算账本、
模型感知的语义压缩、主动检索缓存、git_status
门控和工具结果生命周期裁剪）。可以在受信任配置中通过
`"contextPlanner": "shadow" | "active" | "legacy"` 选择 Base2 上下文规划器
（或使用 SDK `run({ contextPlannerMode: ... })`）：

- **`active`（符合条件的 Base2 根智能体的默认值）：** 将仅供提供商使用的上下文与已确定的历史记录分开，使用来源链接和保守的取代规则跟踪显式用户需求，并在任务/工作区观测仍然有效时，跨步骤复用限定作用域且经过验证的归档片段。保留的转录批次遵循现有归档的脱敏和保留限制。估算预算不匹配时，会在派发前选择旧版构建器；绝不会触发第二次生成。
- **`shadow`：** 在请求边界构建并比较本地替代方案。旧版请求仍然只发出一次；shadow 不会写入转录批次，也不会改变回退/重放的决定权。
- **`legacy`：** 使用之前的请求组装方式。精确匹配片段的归档恢复仍然适用。非 Base2 根智能体、受监督后代、严格限定为项目范围的读取方以及只读重放仍保留旧版请求路径。

`context_plan` 事件包含估算值、稳定前缀一致性、选择和
回退原因，以及被省略的指令数量。它们不暴露提示文本或
哈希，也不预测提供商缓存命中。工作区/任务变更会使
保留的恢复内容失效；五秒 TTL 会重新检查外部计划/证据变更。

其他缩减机制保留其代码中的默认值：

- **`progressivePromptDisclosure`** 是 `createBase2` 上的 SDK/智能体选项，
  并非 JSON 配置键。省略此选项时默认为 `true`，
  显式的 `true`/`false` 选项值始终优先于该默认值。
  它没有对应的环境变量——传入 `progressivePromptDisclosure: false`
  可恢复渐进披露之前的提示组装方式。启用后，冗长的建议性
  提示章节会替换为指向
  `agents/guides/*.md` 的 `read_files` 指针。
- **`progressiveToolDisclosure`** 是 `createBase2` 上的 SDK/智能体选项，
  并非 JSON 配置键。它默认为 `true`：base2 从核心工具
  集开始。`tool_search` 列出匹配工具的用途和别名，但不包含
  其模式。精确且唯一的名称或别名（如 `run tests`）会为
  下一个模型步骤暂存匹配层级，并报告 `autoLoaded`，从而省去
  单独的 `tool_load` 调用。对于宽泛或有歧义的搜索，通过
  `tool_load` 选择层级；传入 `loadIfExact: false` 可仅返回搜索结果。设置
  `progressiveToolDisclosure: false` 可在开始时就暴露模式允许的完整
  工具集。搜索和加载都遵守模式解析得到的 `fullToolSurface`；
  计划模式无法解锁代码编辑或终端执行。加载模式
  并不执行工具，也不授予批准。没有对应的环境变量。
- **`unlockedTiers`** 供 SDK/智能体嵌入方在初始静态工具集中
  预置层级；它并非 JSON 配置键。启用渐进披露时，
  默认值为 `[]`（仅核心）；显式退出渐进披露而使用完整工具集时，
  省略层级会保留历史上的完整工具集。模式门控始终适用。
- **`maxReviewerRepairRounds`** 是 `createBase2` 上的 SDK/智能体选项（同样
  并非 JSON 配置键）。默认**无限制**（以进展为门控：无进展
  指纹和不完整回执会触发退出）。可选的正整数上限，
  最大为 `20`。省略时，仅当
  `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS` 环境变量为有效正整数时才从其解析；
  未设置/无效 → 无限制。显式选项值优先于环境变量。
  计数器仍会跟踪轮数用于遥测；在仅凭 LOOKS_GOOD 结束的规则下，NON_BLOCKING 发现仍会
  消耗计数。
- **`maxRepairRounds`** 是 `createBase2` 上的 SDK/智能体选项（并非 JSON
  配置键）。默认**无限制**（以进展为门控）。可选的正整数
  上限，最大为 `20`。省略时，仅当 `OPENBUFF_MAX_REPAIR_ROUNDS`
  设置为有效正整数时才从其解析；未设置/无效 → 无限制。显式选项
  值优先于环境变量。对于可解析的失败，验证会持续修复，
  直到进展防护条件失败；基础设施故障仍使用降低的
  保证级别。
- **`maxSpecialistRepairRounds`** 是 `createBase2` 上的 SDK/智能体选项（并非
  JSON 配置键）。默认**无限制**（以进展为门控）。可选的
  正整数上限，最大为 `20`。省略时，仅当
  `OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS` 设置为有效正整数时才从其解析；
  未设置/无效 → 无限制。显式选项值优先于环境变量。
- **`maxMissingOutputRetries`** 是 `openbuff.json` 键（也是 SDK 运行
  选项）。默认**无限制**：如果结构化输出智能体在未调用
  `set_output` 的情况下结束轮次，则每次轮次结束时都会被重新提示，直到
  配置的 `maxAgentSteps` 上限或用户取消终止运行。
  设置正整数会限制这些重试；达到上限后，父智能体
  会收到一个空的结构化值。可在 `openbuff.json` 中配置为
  `"maxMissingOutputRetries": 3`，也可将
  `OPENBUFF_MAX_MISSING_OUTPUT_RETRIES` 环境变量设为正整数；
  JSON 配置优先于环境变量回退值。
- **`/context`** 是一个只读斜杠命令，用于打印当前轮次记录的各组件
  token 明细（参考性遥测，并非
  硬性关卡）。它还始终打印生效的关卡修复预算
  （验证 / 审查者 / 专家），默认显示为 `unlimited`，或显示
  来自环境变量的可选正整数上限（`OPENBUFF_MAX_REPAIR_ROUNDS`、
  `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS`、`OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS`；
  智能体加载时，createBase2 选项仍然优先）。未设置硬性上限时，进展防护条件会终止
  循环。
- **索引**（`indexing.enabled`、语义设置）控制为
  `query_index` 和主动检索缓存提供支持的本地索引；参见上文
  [索引与检索](#indexing-and-retrieval)。

所有缩减机制和关卡默认启用，包括渐进提示
披露；由于该标志没有环境变量，需通过显式的
`progressivePromptDisclosure: false` 选项退出。
完整工具集默认不会全部启用：base2 从核心工具开始，按需加载
允许的层级。设置 `progressiveToolDisclosure: false` 可恢复
历史上的完整静态工具集，或使用 `unlockedTiers` 预置静态层级
子集。关卡修复循环默认为无限制/以进展为门控；
仍可选择通过环境变量或 createBase2 设置上限。

<a id="merge-semantics"></a><!-- translation-anchor -->

## 合并语义

配置发现会先加载用户全局文件，然后从当前目录
向上遍历祖先目录。在包含树内，片段先于
声明它的父文件加载。符合条件的后续声明采用**覆盖项优先**语义；
这并非全局 → 祖先目录 → 最近项目的顺序。
大多数字段采用浅记录合并（`{ ...base, ...override }`）：对于相同的键，
覆盖条目替换基础条目。提供商、路由、
模式、智能体和推理强度均遵循此规则。同 ID 的提供商
会被整体替换，而不会对其字段进行深度合并。
`execution` 块会整体替换较早的块；省略它时则
继承较早的声明及其声明文件。

<a id="filechangehooks--concat-with-dedup"></a><!-- translation-anchor -->

### `fileChangeHooks`——拼接并去重

`fileChangeHooks` 是例外：它会被**拼接**，而非
替换，因此项目可以扩展全局钩子集，无需重新声明。

- **身份键：** `command + filePattern + name`。具有相同
  command、filePattern 和 name 的两个钩子被视为同一钩子。
- **冲突时覆盖项优先：** 如果项目钩子与全局钩子的
  身份匹配，则项目版本替换全局版本（例如提高
  超时时间或调整命令），但会保留全局钩子在
  顺序中的位置。
- **顺序：** 未被覆盖的基础（全局）条目最先出现，
  保持原有顺序；随后是仅存在于覆盖层的条目，按覆盖层顺序排列。
- **基础层内去重：** 同一层内部的重复条目会合并。

这意味着全局的 `~/.config/openbuff/openbuff.json` 可以定义通用的
类型检查钩子，而项目 `openbuff.json`（或 `openbuff.d/hooks.json`）
可以添加项目专用钩子或调整全局钩子，且两者都不会丢失。

示例：

```jsonc
// ~/.config/openbuff/openbuff.json (global)
{
  "fileChangeHooks": [
    {
      "name": "prettier",
      "command": "prettier --check",
      "filePattern": "**/*.{ts,tsx}",
    },
  ],
}
```

```jsonc
// openbuff.d/hooks.json (project)
{
  "fileChangeHooks": [
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    // Override the global prettier hook to also write fixes.
    {
      "name": "prettier",
      "command": "prettier --write",
      "filePattern": "**/*.{ts,tsx}",
    },
  ],
}
```

合并结果（按顺序）：`[prettier (project version), typecheck-sdk]`。

<a id="filesystem-sandbox"></a><!-- translation-anchor -->

## 文件系统沙箱

智能体运行默认具有不受限的文件系统访问权限。文件工具接受
绝对路径和相对于当前项目的路径，包括 `../`。
智能体可以读取配置目录和日志、搜索其他目录、使用
外部终端工作目录，以及编辑临时文件。

如需启用范围限制，将以下内容添加到 `openbuff.json`：

```json
{
  "sandbox": {
    "mode": "project"
  }
}
```

项目模式会将文件工具和终端路径检查限制在项目和
操作系统临时目录中。它还会恢复敏感文件过滤，以及对
临时作业日志、捕获证据和可执行文件的保护。
这是一项工具级策略；可移植终端后端不会在操作系统级别隔离
子进程，也不会限制其网络访问。

如需添加可写目录，使用绝对路径的 `sandbox.allowPaths`：

```json
{
  "sandbox": {
    "mode": "project",
    "allowPaths": ["/opt/my-workspace", "/var/log/my-service"]
  }
}
```

请在用户全局配置中声明这些路径。当 `OPENBUFF_TRUST_PROJECT_READABLE_ROOTS=1` 时，
项目/祖先目录片段可以授予额外路径；
否则其条目会被忽略。现有的 `readableRoots` 在项目模式下仍是只读
例外。省略 sandbox 块会继承先前的
配置块；`"sandbox": { "mode": "unrestricted" }` 会显式禁用它。
每次运行都会独立于其他并发运行捕获自身策略，
其子智能体也包含在内。变更在下一次运行时生效。

<a id="terminal-timeout-policy"></a><!-- translation-anchor -->

## 终端超时策略

内置终端命令从配置中捕获 `terminalTimeoutPolicy`。
SDK 调用方也可以将其传给客户端或某次运行；显式的运行/客户端
策略会替换配置策略，包括显式的空对象。
策略在异步初始化之前会经过验证并冻结。工具载荷
无法替换它们。

```json
{
  "terminalTimeoutPolicy": {
    "defaultSyncSeconds": 120,
    "maxSeconds": 900,
    "allowUnbounded": false
  }
}
```

- `defaultSyncSeconds` 显式为未指定超时的 SYNC 命令启用执行时间
  限制。没有选定策略时，终端命令没有自动的本地超时。
  选定的默认值从准入后开始计时，而不是在等待批准时开始，
  并且在存在 `maxSeconds` 时会受其约束而缩短。
- `maxSeconds` 为 SYNC/BACKGROUND
  命令中显式的有限超时及 `-1` 请求设置上限。它也限制未指定超时的 BACKGROUND 请求。
  这些有限限制会在原始操作准入时注册，因此派生请求或
  转移作业都无法重新开始或移除该上限。
- `allowUnbounded: false` 显式选择有界的 SYNC 策略。如果没有
  选定默认值或最大值，那么未指定超时/使用 `-1` 的 SYNC 命令会采用 120 秒
  执行时间回退值。BACKGROUND 需要 `maxSeconds` 才有本地上限。
  未配置的终端命令和手动 `/bash` 命令在本地仍不受时间限制。

时长必须是有限正数，且能够用整数毫秒表示。
可接受但很大的默认值使用有界计时器分段，而不会溢出 Node 的
单次计时器范围。有限的父级/运行截止时间及用户取消仍然
适用。部分输出和归属进程清理观测会被保留。
交互式 `/bash` 命令也遵守捕获的策略。

配置片段会合并各个字段。在项目信任之前，
声明及其包含请求方链都只能收紧
用户的策略：仓库不能提高上限，也不能重放先前更宽松的用户
片段。项目控制的请求方文件会纳入信任哈希，
即使它们是通过用户配置的包含项访问到的，也是如此。

<a id="execution-backend"></a><!-- translation-anchor -->

## 执行后端

SDK 和普通本地 CLI 运行可以通过
可选的 `execution` 块选择执行配置。在用户全局配置
目录中，或由 `OPENBUFF_PROVIDER_CONFIG` 精确选中的文件中声明它。包含文件
保留其自身来源：外部包含文件不会继承
父文件的执行信任。项目和祖先目录的读取信任标志不授予
执行信任。不受信任的执行声明会导致启动失败。

```json
{
  "execution": {
    "profile": {
      "policy": "workspace-write",
      "preferredBackend": "native-exec",
      "required": [
        "exact-env",
        "filesystem-isolation",
        "process-tree-containment"
      ],
      "optional": ["network-isolation"],
      "allowBackendFallback": false
    },
    "native": {
      "artifact": {
        "path": "/absolute/installation/openbuff-native",
        "sha256": "<trusted lowercase SHA-256 of the installed artifact>",
        "platform": "linux-x64-gnu",
        "crateVersion": "0.1.0",
        "workspaceProtocol": "1"
      },
      "bwrap": {
        "path": "/usr/bin/bwrap",
        "sha256": "<trusted lowercase SHA-256 of bubblewrap>"
      },
      "runtimePaths": ["/usr", "/bin", "/lib", "/lib64"],
      "network": "deny",
      "landlock": "optional"
    }
  }
}
```

将两个校验和占位符都替换为可信的 64 字符小写十六进制
摘要。路径必须是绝对路径。原生初始化会验证该产物，
并在原始运行截止时间及两秒初始化上限内执行由宿主管理的版本/时钟探测。
验证失败或初始化清理未确认，
都会阻止目标派发。仅版本探测本身无法证明操作系统级
强制执行已经建立。

当前原生适配器支持 Linux x64 GNU 的单次 shell、后台、
诊断和原生角色进程。其他平台和进程类别
仍无法被选择为原生执行。所有必需能力必须
可用；可选能力可以不被强制执行。完全访问配置
继承网络访问，且不提供文件系统或进程树隔离。
`portable-ts` 选择现有的可移植适配器，并省略 `native`。
显式的 SDK `executionProfile` 或 `nativeExecution` 选项会替换
整个配置决定；SDK 调用方负责注入的安装。

<a id="plan-mode-terminal-enforcement"></a><!-- translation-anchor -->

### 计划模式的终端强制执行

原生环境配置仍需通过受信任的 `execution` 块
或显式 SDK 原生安装/校准注入来**主动启用**。Openbuff 不会
仅因为计划请求了某条命令，就构建、下载或安装沙箱。
没有经过验证的原生强制执行时，计划谱系中的终端命令会
以 `plan_mode_read_only` 被拒绝；词法批准和 `allow-all` 均
不提供替代执行路径。

宿主会捕获计划祖先关系，并将每个终端操作绑定到只读的
`native-exec` 配置，要求精确环境、文件系统隔离、
网络隔离和进程树约束。必需的宿主/父级
能力会被保留，即使更宽泛的执行配置允许可移植回退，
这里也会禁用该回退。副本、派生/重新绑定的请求、
资源复用和分离作业都不能扩大已注册的权限。
在进入目标之前，必须观测到每项必需机制已被强制执行。
计划模式会拒绝终端覆盖，因为它们不具备经过验证的
原生只读执行契约。

所有挂载的宿主路径，包括项目和运行时路径，都是只读的；
子进程继承这些限制。沙箱的私有 `/tmp` 仍然
可写，且不会暴露宿主临时文件。宿主拥有的日志式记录、日志
及显式允许的计划产物工具与此命令
沙箱分离。文件/搜索工具、提供商调用以及现有的执行模式行为
保持不变。非计划智能体配置声明保留其现有的
词法层面上限，而不会获得新的操作系统只读保证。

当前支持的原生平台组合为 Linux x64 GNU。其他平台或
缺少可用内核机制的环境会拒绝计划终端执行。不受支持的
原生基础设施类别可能需要显式配置宿主
回退；该回退绝不会放宽计划终端要求。

<a id="harness-approval-mode"></a><!-- translation-anchor -->

## 宿主框架批准模式

`approvalMode` 控制终端效果何时暂停以等待确认：

使用 `openbuff --approval-mode balanced` 可进行会话级覆盖，或在聊天中通过
`/permissions balanced` 更改。运行 `/permissions` 查看可选项
和当前设置。`/permissions reset` 会恢复为 JSON 配置。
变更在下一次运行时生效；已经等待批准的命令会保留
其运行开始时捕获的策略。

无界面和服务器调用接受同一标志：

```bash
openbuff run --approval-mode allow-all "run the tests and fix failures"
openbuff serve --approval-mode balanced
```

对于附加会话，在 `openbuff serve` 上设置策略。附加的
客户端无法覆盖服务器的命令批准设置。

```jsonc
{
  "approvalMode": "balanced", // balanced | strict | allow-all
}
```

- `balanced` 为默认值。依赖变更、提交、功能分支
  推送、拉取请求及普通下载无需提示即可继续。
  破坏性操作、默认分支推送、发布、部署、
  迁移、上传/远程 shell 以及任意代码求值会询问一次。
- `strict` 会对每个已分类的软件包、Git、远程或破坏性
  效果进行询问。
- `allow-all` 禁用批准提示。文件系统访问由
  `sandbox` 单独控制；其默认不受限制。

普通读取、搜索、项目脚本、构建和测试在
`balanced` 和 `strict` 下无需批准提示即可运行。内联解释器求值
（例如 `python -c`）以及分类器无法解析的 shell 语法
在这些模式下仍会询问。`allow-all` 也允许这些命令无需
提示即可运行；格式错误的命令仍会被拒绝。使用上述 JSON 设置
可在 CLI 会话之间保留偏好。SDK 运行遵守相同的已加载
配置；显式的 SDK `approvalMode` 选项会覆盖它。

<a id="file-change-hooks-verification-gate"></a><!-- translation-anchor -->

## 文件变更钩子（验证关卡）

`fileChangeHooks` 是 Openbuff 在智能体
编辑文件后自动运行的命令。它们驱动“验证关卡”——类型检查、代码检查器和
测试，只有这些检查通过后智能体才能结束轮次。

只有在受信任项目显式设置 `autoFileChangeHooks: true` 时，
Openbuff 才会从常见项目清单推断验证钩子，并使用上文的
拼接并去重规则将其与已配置的 `fileChangeHooks` 合并。
未设置或设为 `false` 时，仅运行显式配置的钩子；推断命令
默认禁用，因为项目清单可能描述
由仓库控制的代码。

当前推断出的钩子包括：

| 清单                                   | 推断出的钩子                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `package.json`                         | 当 `dependencies` 或 `devDependencies` 中列出 `eslint` 时使用 `bunx eslint .`；列出 `typescript` 时使用 `bunx tsc --noEmit`。Openbuff 默认不会推断或执行 `package.json` 脚本。 |
| `go.mod`                               | `gofmt -l .`（通过不修改文件的管道检查）、`go vet ./...`、`go test ./...`                                                                                                                  |
| `Cargo.toml`                           | `cargo fmt --check`、`cargo clippy --all-targets --all-features -- -D warnings`                                                                                                                        |
| `pyproject.toml` 或 `requirements.txt` | `ruff check .`                                                                                                                                                                                         |
| `Gemfile`                              | `rubocop`                                                                                                                                                                                              |
| `Package.swift`                        | `swift-format lint --recursive .`                                                                                                                                                                      |
| `*.csproj`                             | `dotnet format --verify-no-changes`                                                                                                                                                                    |

这些命令默认仅用于验证。出于安全考虑，推断出的钩子使用
根据依赖/清单是否存在而选择的固定命令；除非你显式将仓库控制的
`package.json` 脚本命令添加为已配置的
`fileChangeHooks`，否则它们不会运行这些脚本。如果缺少某个推断工具，钩子会
报告该命令的 shell 错误；请安装该工具、添加使用
项目专用命令的覆盖钩子，或通过
`autoFileChangeHooks: false` 禁用推断钩子。

<a id="hook-fields"></a><!-- translation-anchor -->

### 钩子字段

```jsonc
{
  "name": "typecheck-sdk", // optional, used for display + dedup identity
  "command": "cd sdk && bun run typecheck", // shell command, run from repo root
  "filePattern": "sdk/src/**/*.ts", // optional glob; hook runs only when a changed file matches
  "timeoutSeconds": 240, // optional; omitted/-1: no local cap, maximum finite value 3600
}
```

省略 `timeoutSeconds` 不会增加本地超时。使用正值可设置
显式本地时间限制，或用 `-1` 显式表示不受时间限制；宿主有限的
父级截止时间和用户取消仍然适用。配置的正值
上限为 3,600 秒。

- **不带** `filePattern` 的钩子会在每次文件变更时运行。
- **带有** `filePattern` 的钩子仅在至少一个已变更文件
  匹配 glob 时运行（使用相对于仓库根目录的路径进行匹配）。
- 钩子从仓库根目录运行，因此使用 `cd <pkg> && …` 将
  命令限制在某个软件包中。

<a id="hook-naming-convention"></a><!-- translation-anchor -->

### 钩子命名约定

`name` 字段是**自由格式字符串**——没有模式字段或
验证来强制命名格式。不过，编排器的修复循环
会在关卡状态框和修复指引中直接显示钩子名称（例如
`typecheck-sdk failed (exit 1)`），因此一致的前缀约定可以让
智能体立即明确失败的是_哪一类_验证以及如何
应对。

**约定：以验证类别作为钩子名称的前缀。**

| 前缀         | 用途                                   | 示例名称             |
| ------------ | -------------------------------------- | -------------------- |
| `typecheck-` | TypeScript / 语言类型检查              | `typecheck-sdk`      |
| `lint-`      | 代码检查器（eslint、prettier、ruff 等）  | `lint-cli`           |
| `test-`      | 测试套件（单元、集成、端到端）          | `test-agent-runtime` |
| `build-`     | 编译 / 打包                            | `build-sdk`          |

- **为何采用约定，而非模式字段？** `FileChangeHook` 类型没有
  `kind`/`category` 字段——新增该字段需要迁移所有
  现有的 `hooks.json` 配置和提供商配置合并逻辑。名称
  前缀零成本、向后兼容，并且足以让智能体
  从 `hookName` 字符串推断失败类别。
- **可以混用前缀。** 仓库可以同时包含 `typecheck-*` 和 `lint-*`
  钩子；关卡会运行所有匹配的钩子，并按名称逐一报告。
- **没有前缀也可以**——名为 `prettier` 或 `my-custom-check` 的钩子
  仍然有效；只是智能体不会在修复
  指引中获得类别提示。

<a id="recommended-recipe-this-repo"></a><!-- translation-anchor -->

### 推荐配置方案（本仓库）

此 monorepo 的每个软件包都有独立的 `typecheck` 脚本，因此单个
根目录级 `bun run typecheck` 会重新检查无关软件包。
下方按软件包配置的模式会将每个钩子限定到文件发生变更的软件包，
使关卡保持快速，并避免无关失败造成的错误阻塞。

```jsonc
// openbuff.d/hooks.json
{
  "fileChangeHooks": [
    {
      "name": "typecheck-common",
      "command": "cd common && bun run typecheck",
      "filePattern": "common/src/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-cli",
      "command": "cd cli && bun run typecheck",
      "filePattern": "cli/src/**/*.{ts,tsx}",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-agents",
      "command": "cd agents && bun run typecheck",
      "filePattern": "agents/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-.agents",
      "command": "cd .agents && bun run typecheck",
      "filePattern": ".agents/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-agent-runtime",
      "command": "cd packages/agent-runtime && bun run typecheck",
      "filePattern": "packages/agent-runtime/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-indexer",
      "command": "cd packages/indexer && bun run typecheck",
      "filePattern": "packages/indexer/src/**/*.ts",
      "timeoutSeconds": 180,
    },
  ],
}
```

<a id="tips"></a><!-- translation-anchor -->

### 提示

- **按软件包限定范围**，避免一个软件包的测试失败阻塞另一个软件包的
  工作。每个钩子的 `filePattern` 应只匹配该钩子
  验证的文件。
- **使用 `name`**，以便关卡输出标识运行了哪个钩子，也让
  项目能够通过身份匹配覆盖全局钩子。
- **为类型检查设置充足的 `timeoutSeconds`**（240 秒以上）——超时的
  钩子会被视为失败，并阻止轮次结束。
- **钩子会跨层累加。** 将通用钩子（例如
  prettier）放入 `~/.config/openbuff/openbuff.json`，将项目专用钩子
  放入仓库的 `openbuff.d/hooks.json`。它们的合并方式参见
  [合并语义](#filechangehooks--concat-with-dedup)。

<a id="see-also"></a><!-- translation-anchor -->

## 另请参阅

- [本地 / BYOK 提供商模式](local-mode.zh-CN.md)——提供商设置、预设，
  以及 `/setup`、`/provider`、`/models` 命令。
- [环境变量](environment-variables.zh-CN.md)——`apiKeyEnv` 名称、
  `OPENBUFF_PROVIDER_CONFIG`、`OPENBUFF_TRUST_ANCESTOR_CONFIG`。
- [Codebuff → Openbuff 迁移](codebuff-to-openbuff-migration.zh-CN.md)——
  旧品牌更名说明。
