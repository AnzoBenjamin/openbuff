<!-- translation-source: docs/openbuff-provider-model-setup-ux.md; sha256: 6e849e692b0a46f4f5cb0059687f2a29dbee410bc23cfcdfbf8340dfdc78a2c8 -->
<a id="openbuff-provider--model-setup-ux-proposal"></a><!-- translation-anchor -->

# Openbuff 提供商与模型配置 UX 提案

[English](openbuff-provider-model-setup-ux.md) | 简体中文

> **简要结论：** 是的，这是一项可行且影响显著的改进。最大的收益并不是“用方向键代替输入数字”，而是让路由可见、可在同一处编辑，并在连接提供商后，提供能够自动完成全部配置的推荐预设。

<a id="scope-openbuff--byok-only"></a><!-- translation-anchor -->

## 范围：仅限 Openbuff／BYOK

本提案适用于 **Openbuff（自带密钥）模式**。已移除的上游免费模式产品不提供提供商配置；仍在使用的 Openbuff 配置流程应仅关注本地／BYOK 提供商路由。本文是一份历史提案；下文所述“当前”架构、问题及现有行为均指提案撰写时的情况，建议方案不代表产品当前已实现的行为。

<a id="problem-statement"></a><!-- translation-anchor -->

## 问题陈述

Openbuff 的提供商与模型路由配置功能强大，但令用户感到困惑。当时的主要痛点包括：

1. **聊天向导的 UX 是线性且有状态的。** `/models configure` 和 `/provider add` 是位于聊天输入区域内的多步骤文本向导。用户必须输入数字、记住模型 ID，并依次回答提示，却无法看到全貌。

2. **“已连接但未配置”的情况很常见。** 运行 `/provider connect codex` 后，用户的 OAuth 令牌有效，但 `openbuff.json` 中并没有路由配置。用户随后还必须单独运行 `/models set default codex/gpt-5.5` 或 `/models configure`，才能真正将请求路由到 Codex。

3. **模型路由概念未经解释就直接呈现给用户。** 向导会询问“你想对什么进行路由？”，并提供 `default`、`mode`、`agent`、`editor-proposal`、`editor-selector` 等选项；这些术语对新用户并不直观。

4. **不支持搜索或浏览。** 用户必须准确输入 `codex/gpt-5.5` 或 `opencode-go/kimi-k2.6` 等模型 ID，没有模糊搜索或浏览功能。

5. **每次都询问推理强度。** 模型向导总是提示用户选择推理强度，尽管多数用户只想使用提供商的默认值。

<a id="current-architecture"></a><!-- translation-anchor -->

## 当前架构

<a id="entry-points"></a><!-- translation-anchor -->

### 入口

| 命令 | 行为 |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/provider` | 打开提供商选择器 |
| `/provider status` | 显示状态 |
| `/provider add` | 启动文本向导（提供商预设、自定义） |
| `/provider add <preset>` | 直接写入预设配置 |
| `/provider connect codex` | 启动 OAuth 流程 |
| `/provider disconnect codex` | 清除 OAuth 令牌 |
| `/models` | 打开模型路由选择器 |
| `/models configure` | 启动文本向导 |
| `/models set default <model>` | 直接写入配置 |
| `/models set mode <mode> <model>` | 直接写入配置 |
| `/models set agent <id> <model>` | 直接写入配置 |
| `/models set editor-proposal <1-5> <model>` | 直接写入配置 |
| `/models set editor-selector <model>` | 直接写入配置 |
| `/setup <preset>` | `/provider add <preset>` 的简写（需在当前命令注册表中核实其确切可用情况） |

<a id="input-modes"></a><!-- translation-anchor -->

### 输入模式

两种输入模式负责处理向导状态：

- `openbuff:provider` — 提供商向导步骤（选择提供商 → 自定义 ID → 提供商类型 → 基础 URL → API 密钥环境变量 → 模型）
- `openbuff:models` — 模型路由向导步骤（目标 → 模型选择 → 推理强度）

两者均在 `cli/src/utils/openbuff-provider.ts` 中以状态机实现，使用 `providerWizardState` 和 `modelsWizardState` 变量。

<a id="existing-ui-primitives"></a><!-- translation-anchor -->

### 现有 UI 基础组件

代码库中已有用于交互式选择的可复用组件：

- **`SelectableList`**（`cli/src/components/selectable-list.tsx`）— 支持键盘导航、悬停、焦点和滚动的列表
- **`useSearchableList`**（`cli/src/hooks/use-searchable-list.ts`）— 带焦点管理的搜索过滤
- **`ChatHistoryScreen`**（`cli/src/components/chat-history-screen.tsx`）— 支持键盘导航的全屏可搜索列表
- **MultilineInput** — 支持光标的可复用文本输入组件

<a id="config-file-format-illustrative"></a><!-- translation-anchor -->

### 配置文件格式（示意）

`openbuff.json`（或全局 `provider-config.json`）。下面是一个具有代表性的示例；需对照 `sdk/src/provider-config.ts` 中实际使用的模式进行核实：

```json
{
  "defaultModel": "codex/gpt-5.5",
  "modes": {
    "default": "codex/gpt-5.5",
    "plan": "codex/gpt-5.5"
  },
  "providers": {
    "codex": {
      "type": "chatgpt-oauth",
      "models": ["gpt-5.5", "gpt-5.4", "..."]
    },
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5", "gpt-5.4-mini"]
    }
  }
}
```

<a id="viability-assessment"></a><!-- translation-anchor -->

## 可行性评估

<a id="is-this-a-good-idea-yes-absolutely"></a><!-- translation-anchor -->

### 这是个好主意吗？**是的，毫无疑问。**

| 因素 | 评估 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户困惑程度 | 高。当时的文本向导很可能给 Openbuff 新用户带来使用阻力，因为他们必须先学习路由概念，才能发送提示。 |
| 现有基础组件 | 很好。所有 UI 组件（SelectableList、useSearchableList、键盘处理、全屏布局）都已经存在，并经过实际使用验证。 |
| 实现复杂度 | 中等。主要工作是将配置状态连接到交互界面，而非构建新的 UI 基础组件。 |
| 回归风险 | 低。现有文本命令（`/models set`、`/provider add <preset>`）保持不变。新界面是增量添加。 |
| 对高级用户的影响 | 中性到正面。保留文本命令；界面使功能更容易被直观发现。 |
| 对新用户的影响 | 非常正面。从已连接到已路由只需 1–2 次交互，而非 5–7 次。 |

<a id="key-insight"></a><!-- translation-anchor -->

### 核心洞见

最大的 UX 收益并不是“用方向键代替输入数字”，而是**让路由可见且可在同一处编辑**，以及**提供能够自动完成全部配置的推荐预设**。

<a id="recommended-implementation"></a><!-- translation-anchor -->

## 推荐实现方案

<a id="design-full-screen-setup-screen-not-popup"></a><!-- translation-anchor -->

### 设计：全屏配置界面（而非弹窗）

对于终端应用，全屏界面比弹窗更合适，原因包括：

1. 提供商／模型配置包含多个部分（提供商、模式、智能体覆盖配置）
2. 小弹窗中的键盘焦点管理会与聊天输入发生冲突
3. 现有的全屏模式（`ChatHistoryScreen`）已经成熟
4. 全屏界面有足够空间展示状态、帮助和可操作的区块

推荐的键盘交互方式（与现有界面保持一致）：

| 按键 | 操作 |
| --------- | ------------------------------------------------------------------ |
| `↑` / `↓` | 在条目间导航 |
| `Enter` | 选择／编辑 |
| `Esc` | 返回／取消 |
| `/` | 聚焦搜索框（在模型列表中时） |
| `s` | 保存更改 |
| `r` | 重置／还原为已保存状态 |
| `a` | 添加提供商 |
| `d` | 删除提供商／路由覆盖配置 |
| `?` | 切换帮助浮层（仅在焦点不位于文本／搜索输入框中时） |

<a id="phase-1-post-connect-auto-configure"></a><!-- translation-anchor -->

### 阶段 1：连接后自动配置

**目标：** 消除“已连接但未路由”的陷阱。

**改动（规模小、影响大）：**

在 `/provider connect codex` 成功后：

1. 检查已加载配置中是否存在 `codex` 提供商条目
2. 如果不存在（或没有任何路由使用 `codex/*` 模型）：
   - 显示：“你的 ChatGPT 订阅已连接！是否将 Openbuff 模型路由到该订阅？”
   - 提供快捷选项：
     - **将所有模式路由到推荐的 Codex 模型**（写入 `codex` 预设）
     - **自定义路由**（打开 `/models configure`）
     - **暂时不要**（不执行任何操作，即当时的现有行为）
3. 如果存在：“Codex 已连接并完成配置。使用 `/models` 调整路由。”

这需要：

- 在 `connect:chatgpt` 输入模式处理器（或处理 `/provider connect codex` 的命令）中添加一个小型 OAuth 完成后钩子
- 调用 `writeProviderConfigFile`（或 `cli/src/utils/openbuff-provider.ts` 中等效的辅助函数），将 Codex 预设合并到现有配置中
- 使用现有 `Button` / `SelectableList` 模式实现一个简单的确认界面（3 个按钮）

**风险：** 极低。仅在 OAuth 成功后添加提示，不改变现有流程。

<a id="phase-2-searchable-model-route-picker"></a><!-- translation-anchor -->

### 阶段 2：可搜索的模型路由选择器

**目标：** 用支持全屏导航的 UI 替换 `/models configure` 文本向导。

**新增组件：**

```
cli/src/components/model-setup-screen.tsx   — local setup screen + route editor
cli/src/components/model-picker-screen.tsx  — searchable model list
cli/src/components/provider-picker-screen.tsx — preset provider list
cli/src/components/reasoning-effort-picker.tsx — effort selection
cli/src/hooks/use-openbuff-config.ts         — draft config state management
```

**`ModelSetupScreen`** 显示如下：

```
╔═ Openbuff Model Routing ═══════════════════════╗
║                                                  ║
║  Providers                                       ║
║   ✓ codex        ChatGPT subscription connected  ║
║   ! openai       OPENAI_API_KEY not set           ║
║   + Add provider                                 ║
║                                                  ║
║  Model Routing                                   ║
║   default   codex/gpt-5.5                        ║
║   plan      codex/gpt-5.5                        ║
║                                                  ║
║  Config: openbuff.json                           ║
║                                                  ║
║  ↑↓ navigate · Enter edit · a add · d delete      ║
║  s save · r revert · Esc close                   ║
╚══════════════════════════════════════════════════╝
```

**`ModelPickerScreen`**（编辑路由时进入）：

```
╔═ Choose model for Default mode ════════════════╗
║                                                  ║
║  Search models...                                ║
║                                                  ║
║  Codex (ChatGPT subscription)                    ║
║    codex/gpt-5.5                                 ║
║    codex/gpt-5.4                                 ║
║    codex/gpt-5.4-mini                            ║
║                                                  ║
║  OpenAI (OPENAI_API_KEY ✓)                       ║
║    openai/gpt-5.5                                ║
║    openai/gpt-5.4-mini                           ║
║                                                  ║
║  Current: codex/gpt-5.5                         ║
║  ↑↓ navigate · Enter select · Esc back           ║
╚══════════════════════════════════════════════════╝
```

主要功能：

- 按提供商对模型分组，并显示连接状态
- 搜索同时匹配提供商名称和模型 ID
- 高亮显示当前值
- 将缺失的环境变量显示为警告

**配置草稿管理：**

```typescript
type OpenbuffSetupDraft = {
  config: ProviderConfigFileInput
  dirty: boolean
  sourceFilePaths: string[]
}
```

- 组件挂载时，将当前配置加载到草稿中
- 编辑操作修改内存中的草稿
- `s` 将草稿写入配置文件
- `r` 还原为加载时的配置
- 存在未保存更改时按 Esc，在丢弃前显示确认提示

**入口保持兼容：**

- `/models` → 打开模型路由选择器
- `/models configure` → 打开 `ModelSetupScreen`（新行为）
- `/models set ...` → 直接写入配置（不变）
- `/provider` → 打开提供商选择器
- `/provider status` → 显示状态
- `/provider add` → 打开 `ProviderPickerScreen`（新行为）
- `/provider add <preset>` → 直接写入预设（不变）

<a id="phase-3-provider-setup-screen"></a><!-- translation-anchor -->

### 阶段 3：提供商配置界面

**目标：** 用可导航的提供商选择器替换 `/provider add` 文本向导。

**`ProviderPickerScreen`：**

```
╔═ Add Provider ════════════════════════════════╗
║                                                  ║
║  Search providers...                             ║
║                                                  ║
║  Subscriptions                                   ║
║    Codex / ChatGPT        Connect via OAuth       ║
║                                                  ║
║  API Providers                                   ║
║    OpenAI                 OPENAI_API_KEY          ║
║    OpenRouter             OPENROUTER_API_KEY       ║
║    OpenCode Go            OPENCODE_GO_API_KEY     ║
║    GLM / Z.ai             GLM_API_KEY              ║
║    Ollama local           No key required          ║
║                                                  ║
║  Custom                                           ║
║    Custom OpenAI/Anthropic-compatible provider     ║
║                                                  ║
║  ↑↓ navigate · Enter select · Esc back            ║
╚══════════════════════════════════════════════════╝
```

选择 Codex：触发现有的 OAuth 流程。
选择预设：写入预设配置，并提供打开模型路由界面的选项。
选择自定义：显示表单界面，包含提供商 ID、提供商类型（`openai-compatible` 或 `anthropic-compatible`）、基础 URL、API 密钥环境变量以及模型。

<a id="phase-4-unified-setup-dashboard"></a><!-- translation-anchor -->

### 阶段 4：统一的 `/setup` 仪表板

**目标：** 通过单一入口展示所有内容，并允许用户编辑任意配置。

```
/setup           → opens OpenbuffSetupScreen (unified local setup screen)
/provider setup  → opens provider section of setup screen
/models configure → opens model routing section of setup screen
```

统一本地配置界面是在阶段 2 的 `ModelSetupScreen` 基础上加入提供商管理功能。各区块可通过键盘折叠／展开。

<a id="phase-5-model-discovery-optional"></a><!-- translation-anchor -->

### 阶段 5：模型发现（可选）

对于支持此功能的提供商，添加“获取模型”操作，以动态填充模型列表：

- OpenAI：`GET https://api.openai.com/v1/models`
- Ollama：`GET http://localhost:11434/v1/models` 或 `/api/tags`
- OpenRouter：模型目录（硬编码列表或 API）

这样，用户无需手动输入模型 ID，即可查看可用模型。

<a id="implementation-notes"></a><!-- translation-anchor -->

## 实现说明

<a id="reusable-components"></a><!-- translation-anchor -->

### 可复用组件

复用现有基础组件：

| 组件 | 位置 | 复用用途 |
| ------------------- | -------------------------------------------- | ------------------------------------------ |
| `SelectableList` | `cli/src/components/selectable-list.tsx` | 提供商列表、模型列表、路由列表 |
| `useSearchableList` | `cli/src/hooks/use-searchable-list.ts` | 所有选择器中的搜索／过滤 |
| `MultilineInput` | `cli/src/components/multiline-input.tsx` | 搜索输入、自定义提供商字段 |
| `Button` | `cli/src/components/button.tsx` | 操作按钮（保存、添加、删除） |
| `ChatHistoryScreen` | `cli/src/components/chat-history-screen.tsx` | 全屏搜索与列表界面的参考模式 |

<a id="state-management"></a><!-- translation-anchor -->

### 状态管理

使用 Zustand 存储来管理配置界面的草稿状态：

```typescript
// cli/src/state/openbuff-setup-store.ts
interface OpenbuffSetupState {
  draft: ProviderConfigFileInput | null
  dirty: boolean
  activeSection: 'providers' | 'routing' | 'editor' | null
  editingRoute: ModelRouteTarget | null

  loadDraft: () => void
  updateDraft: (patch: Partial<ProviderConfigFileInput>) => void
  saveDraft: () => string // returns config path
  revertDraft: () => void
  clearDraft: () => void
}
```

<a id="input-mode"></a><!-- translation-anchor -->

### 输入模式

在 `cli/src/utils/input-modes.ts` 中添加新的输入模式：

```typescript
| 'openbuff:setup'
```

这是增量改动：新模式承载交互界面，而现有的 `openbuff:provider` 和 `openbuff:models` 文本向导模式在推出期间仍可作为回退方案使用。

<a id="routing"></a><!-- translation-anchor -->

### 路由

在 `cli/src/commands/router.ts` 中添加配置界面的路由处理：

```typescript
if (inputMode === 'openbuff:setup') {
  // The setup screen handles its own keyboard events
  // via useChatKeyboard, so we don't process input here
  return
}
```

这是一个概念性草图。实际的渲染和键盘处理很可能应放在聊天组件树及 `useChatKeyboard` 中，类似于当时 `ChatHistoryScreen` 的挂载方式。

<a id="config-validation"></a><!-- translation-anchor -->

### 配置验证

保存草稿时，复用 `providerConfigFileSchema.safeParse()`（位于 `sdk/src/provider-config.ts`），在写入前进行验证。在界面内就地显示验证错误。

<a id="rollout-plan"></a><!-- translation-anchor -->

## 推出计划

| 阶段 | 范围 | 预计工作量 | 影响 |
| ----- | -------------------------------------------------- | ----------------- | ------------------------------------------ |
| **1** | 连接后自动配置提示 | 小（1–2 天） | 消除新用户最主要的困惑 |
| **2** | 可搜索的模型路由选择器（`ModelSetupScreen`） | 中（3–5 天） | 显著改善所有模型路由的 UX |
| **3** | 提供商选择界面 | 中（2–3 天） | 提供商配置体验优于文本向导 |
| **4** | 统一的 `/setup` 本地配置界面 | 中（2–3 天） | 所有配置的单一入口 |
| **5** | 模型发现（可选） | 中（3–5 天） | 为动态模型列表提供便利的可选增强 |

**建议起点：** 阶段 1（连接后自动配置）的投入产出比最高。其规模小、风险低，并能消除新用户最常见的失败情形。

<a id="open-questions"></a><!-- translation-anchor -->

## 待讨论问题

1. **`/models configure` 应替换文本向导，还是与其共存？**\
   建议：在推出期间共存，待界面稳定后再弃用文本向导。为高级用户保留 `/models set ...`。

2. **配置界面是否应在保存前显示差异？**\
   建议：是，在阶段 4 实现。阶段 2 可以直接保存（配置规模较小，且用户是有意进入该界面的）。

3. **提供商连接应嵌入配置界面，还是保留为独立流程？**\
   建议：将 OAuth 保留为独立流程（浏览器重定向）。配置界面显示 Codex 连接状态，并提供“连接”按钮，用于触发现有的 `connect:chatgpt` 输入模式，完成后再返回配置界面。

4. **是否应缓存提供商的模型列表？**\
   建议：在阶段 5 实现。先使用提供商配置和预设中的静态模型列表。

5. **应如何呈现推荐预设？**\
   建议：连接提供商后，将预设路由作为快捷操作提供。例如，“所有模式均使用 Codex”会直接写入预设配置。这就是阶段 1 的自动配置行为。
