<a id="openbuff-cli-guide"></a><!-- translation-anchor -->

# Openbuff CLI 使用指南

[English](cli-guide.md) | 简体中文

本指南介绍交互式 CLI、智能体结果、提供商、计划、记忆、自动化，以及本地会话协作。首次连接可从[项目概览](../README.zh-CN.md)开始；安装步骤参见 [快速入门](getting-started.zh-CN.md)。

<a id="contents"></a><!-- translation-anchor -->

## 目录

- [启动与恢复会话](#启动与恢复会话)
- [输入框与导航](#输入框与导航)
- [智能体与结果](#智能体与结果)
- [提供商与模型路由](#提供商与模型路由)
- [规划与执行](#规划与执行)
- [检查、审批与项目信任](#检查审批与项目信任)
- [上下文、索引与记忆](#上下文索引与记忆)
- [工作区、会话与 Jobs](#工作区会话与-jobs)
- [无界面运行](#无界面运行)
- [自定义智能体、技能与 MCP](#自定义智能体技能与-mcp)
- [命令目录](#命令目录)
- [故障排查](#故障排查)

<a id="start-and-resume"></a><!-- translation-anchor -->

## 启动与恢复会话

发布版本的基本要求：macOS 11 或更新版本；Windows 终端工具需要 Bash，可安装 Git for Windows、在 WSL 内运行 Openbuff，或设置 `OPENBUFF_GIT_BASH_PATH` 指向自定义安装。Unix 会话连接及仅 Linux 支持的原生能力在下文单独说明。

```sh
openbuff
openbuff --cwd /path/to/project
openbuff "定位 API 测试失败的原因"
openbuff --plan "先调查迁移方案，不要修改源码"
openbuff --continue
openbuff --continue <conversation-id>
```

在目标仓库中运行，或在交互式启动时传入 `--cwd`。位置参数是提示词，不是目录。普通本地启动会恢复当前工作树中可用的会话，并保持输入框空闲；明确提供提示词才会开始工作。打开会话不会重放中断的工具操作。

`/new` 新建聊天；`/history` 浏览本地历史，Enter 恢复选中会话，Ctrl+O 检查内容。`/prompts` 或 Ctrl+R 查找历史提示词，只填入输入框，不会自动发送。`/undo` 和 `/redo` 改变聊天消息，不负责回滚文件。工作区快照命令 `/undo-turn`、`/restore`、`/bisect-turn` 使用单独的预览和应用流程，并需要对应宿主能力。

希望普通启动先显示 Workspace，可以在配置档案的 `settings.json` 中设置 `"landingView": "workspace"`。界面偏好与提供商配置相互独立，所选智能体模式也属于持久化偏好。[环境变量参考](environment-variables.zh-CN.md)说明了配置目录和覆盖方式。

<a id="composer-and-navigation"></a><!-- translation-anchor -->

## 输入框与导航

| 按键或操作 | 聊天中的行为 |
| --- | --- |
| Enter | 提交消息，或接受当前补全选项。 |
| Ctrl+J / Shift+Enter / Option+Enter | 终端能够区分这些按键时插入换行；反斜杠后按 Enter 也可输入多行。 |
| `@` | 查找可用智能体或项目文件；选择文件也会捕获为附件。 |
| `/` | 查找斜杠命令和已启用的技能命令。 |
| Tab / Shift+Tab | 在补全菜单中移动；菜单外 Tab 会先尝试文件补全，再切换模式，Shift+Tab 切换模式。 |
| Ctrl+V | 在剪贴板支持可用时粘贴文本、文件路径或图片；长文本可能转为附件。 |
| Ctrl+P | 打开命令面板，包括 Files、Output、Work queue、Attachments 和会话详情。 |
| Ctrl+R | 查找历史提示词。 |
| Ctrl+T | 折叠或展开智能体活动。 |
| Page Up / Page Down | 滚动聊天。 |
| F6 | 进入或离开聊天中的可见控件；Tab 在控件间移动。 |
| F2 / F3 / F4 | Files（文件） / Changes（更改） / 完整 Chat（聊天）。 |
| F5 | 在宽终端中切换文档窗格与停靠 Chat 的焦点。 |
| F7 | Workspace。 |
| F8 | Agents。 |
| F9 | 普通聊天中打开 Extensions；缺少提供商的设置界面可能用它进入设置。 |
| F10 | Jobs。 |
| Esc / Ctrl+C | 局部面板和编辑器优先处理；未被占用时中断活动任务。输入框非空时，Ctrl+C 会先清除草稿。 |

快捷键与当前焦点有关。在 Files 和 Changes 中，顶部共享栏显示当前工作树和 Git 分支，聚焦的列表、差异或编辑器底部显示紧凑操作栏，按 **F6 操作** 可打开分组命令和快捷键。Chat 持有输入时，F6 仍用于进入或离开会话控件。

使用 `/files` 可在不发送提示词的情况下浏览本地目录和阅读源码；使用 `/changes` 可审阅当前已暂存、未暂存、未跟踪和冲突路径（也可通过 Ctrl+P、顶部 **Chat / Files / Changes** 导航栏或 **F7 → F 文件 / G 更改** 打开）。终端达到 150 列 × 28 行及以上时，Files 和 Changes 会与同一实时 Chat 并排停靠，按 **F5** 切换焦点；较窄终端使用单主窗格。提问和命令审批始终优先，完成后回到原窗格和阅读位置。在源码或差异预览中，按 **V** 选择行范围，按 **A** 将带路径、行号和版本标记的快照（上限 32 KiB）加入输入框上下文，不会自动发送。点击已完成回答上的 **Citations** 或使用 **Ctrl+P → Answer citations** 可按顺序列出回答引用的源码位置，按 **P** 在 Files 中打开对应位置，按 **F4** 返回 Chat。

在 Files 列表中，按 **.** 切换隐藏文件，顶部也可切换与搜索共享的 **Hidden / Ignored** 范围；按 **Q** 打开模糊 Quick Open，按 **Ctrl+Shift+F** 打开包含未保存缓冲区的项目字面文本搜索，按 **Ctrl+Shift+L** 定位当前文件。256 KiB 以内的完整 UTF-8 文本支持按 **E** 编辑、**Ctrl+S** 经仓库写入权限校验后保存、**Ctrl+Z/Y** 撤销重做（保留最新 100 步 / 8 MiB 预算）、**Ctrl+D** 多选匹配、阅读模式 **B** 块选择、**W** 自动换行、**/** 查找、**G** 跳行，以及 **2 / 3 / 4** 垂直或水平拆分与切换视图；超大文本保持只读窗口（**N** 下一窗口，**G** 查找源行）。外部修改干净文件时自动重载，修改脏缓冲区时保留本地草稿并支持 **I** 对比基准/本地/磁盘、双击 **O** 采用磁盘版本或对比后双击 **M** 更新保存基准。未保存编辑会写入项目外的私有恢复存储，按 **Ctrl+Shift+R** 可查看启动恢复草稿；按 **Ctrl+Shift+H** 打开带预览和逐文件撤销的项目内替换，按 **Ctrl+Shift+N** 打开受保护的新建、另存为、移动或删除；阅读模式下按 **S / D / R / H / C / F / L / Z / U** 按需触发语言服务操作与重构预览。

在 **Changes** 中，按 **S** 切换全部、已暂存和未暂存范围，**B** 比较分支合并基线，**Z** 查看 HEAD 到工作树的合并更改，**E** 审阅单个提交，**H / L** 查看文件历史或逐行追溯（blame），**F6** 还支持比较两个版本、审阅贮藏（stash）快照以及三方文本冲突合并（**Resolve three-way conflict**，保存仅写入工作树而不自动暂存）。按 **[ / ]** 跳转差异块，**, / .** 切换路径，**W** 切换统一/并排差异，**T** 折叠上下文，**J** 显示空白标记。按 **K** 标记当前版本已查看，**C** 在选中差异行保存私有审查备注，**N** 打开备注列表（支持筛选、回复、导出 MD/JSON、按 **A** 加入输入框以及按 **L** 查看关联运行证据）。在受支持的本地 Linux、macOS 和 Windows 普通工作树上，按 **G** 预览并精确暂存或取消暂存文件/差异块/选中行，按 **D** 预览并丢弃未暂存修改（保留私有丢弃恢复记录，按 **U** 可校验恢复），按 **P** 审阅完整暂存补丁并确认本地提交。`/captured-changes` 打开历史智能体差异回执，`/git-status` 与 `/changes <args>` 输出简短 Git 状态。

### 任务终端与问题面板

**F10 Jobs → T 任务终端**（或 **Ctrl+P**）打开本地终端列表。按 **N** 并回车确认可在当前工作树中以你的操作系统权限启动交互式 Shell（Linux/macOS/Windows 本地 PTY/ConPTY；附加会话和 PLAN 模式不可用）。按 **F6 控制** 可查看冻结输出尾部、提取编译器问题（**Capture Problems**）或停止当前子进程；退出视图或按 **F4** 返回 Chat 不会中断运行中的终端，退出 Openbuff 时会停止所属终端子进程（不保证清理所有后代进程，重启 CLI 后不自动恢复终端）。**F10 Jobs → P 问题** 汇总编辑器诊断、智能体验证诊断和任务捕获诊断，支持按严重程度（**S**）与来源（**F**）筛选、打开实时缓冲区位置（**Enter**）或查看只读磁盘预览（**D**）。

### 工作看板、停靠栏与偏好设置

按 **F7 → B 工作看板**（或 **Ctrl+P → Workboard**）可在待处理、全部、已固定、运行中和最近五个标签页中统一查看会话、授权分配、本地任务和未解决的审查备注；按 **T 待我处理** 查看最早的待处理项（浏览或查看不会自动接受分配、解决备注或启动任务），按 **P** 切换私有固定项。按 **D 停靠栏** 管理当前配置档案准入的本地工作树规范路径与分组，支持只读跨工作树观测及经草稿/脏缓冲区/项目信任检查后的显式切换（**Enter → Y**）。按 **S 偏好设置** 可审阅并保存主题、启动页面和自动复制设置；按 **K 导航键位** 可将聊天主界面导航重映射为单个功能键或双键和弦（如 **F12 B**）、设为 **Off** 或恢复 **Inherit**，并在保存前检查按键冲突。

在本地 **F7 Workspace** 中，按 **R 已保存视图** 打开私有视图检查点。按 **S** 保存当前路由、未发送的输入框草稿和附件、编辑器标签页、分屏及锚点。按 **Enter** 在验证工作树范围和恢复限制后还原；不会运行命令或提示词。按 **X** 删除视图记录，但编辑器恢复记录仍可用。

<a id="attachments-and-queued-work"></a><!-- translation-anchor -->

### 附件与工作队列

用 `@path`、命令面板文件选择器、剪贴板或 `/image` 添加上下文。发送前可检查附件，尤其是被转换为附件的大段文本。图片需要已配置的模型支持视觉输入。

忙碌时提交的消息会进入队列，并保留当时的模式和附件。**Ctrl+P → Work queue** 支持检查、编辑、排序、暂停、恢复到输入框或移除任务。Enter 检查条目，E 编辑，M 修改模式，`[`/`]` 调整顺序，P 暂停或继续；清空队列使用界面显示的预览和确认操作。

中断或拒绝可能使后续任务暂停。准备好后使用界面中的 **Resume**；停止一轮运行不代表授权自动重放效果不确定的操作。Ctrl+C 不是通用的队列恢复快捷键。

<a id="agents-and-results"></a><!-- translation-anchor -->

## 智能体与结果

一个任务可以将仓库检索、推理、编辑、命令执行、测试、审查交给不同智能体。可用智能体和工具取决于模式、注册表和宿主。角色名称本身不会赋予模板或宿主未授予的工具权限。

每个子智能体都会在自己的结果凭据及产物写入确认后发送结果，不需要等待同批其他任务。卡片区分 **Complete**、**Partial**、**Failed**、**Cancelled**；模型运行完成时，任务本身仍可能只完成一部分。

折叠卡片中的多行 **Result** 可以通过 **Show more result** / **Show less** 展开或收起。展开活动可查看已捕获的工具调用和可用的推理内容。**Inspect agent** 打开保留证据，Agents 则提供独立的活动视图。被截断或捕获不完整的输出会标注限制。

<a id="agents-screen"></a><!-- translation-anchor -->

### Agents 界面

按 **F8**，再选择工作智能体，或点击派生结果中的智能体链接。窄终端中 Enter 打开详情，Tab 在列表与详情之间切换。

| 控制 | 操作 |
| --- | --- |
| I | 检查已捕获输出。 |
| T | 阅读完整的已捕获任务。 |
| Y | 查看可用的推理捕获。 |
| P | 跳转到父智能体。 |
| S | 向符合条件的活动智能体补充指示，供后续模型步骤使用。 |
| 左 / 右方向键 | 切换轮次。 |
| L | 返回当前轮次。 |
| H | 有历史可用时，加载更早的本地轮次。 |
| C | Sessions & inbox。 |

输出阅读器支持 `/` 或 Ctrl+F 查找，N/Shift+N 切换匹配项，G 跳转行或记录，O 查看大纲，W 切换换行，C 复制，E 导出，D 查看来源信息。阅读器帮助会显示当前文档可用的控制。

<a id="context-and-usage-per-agent"></a><!-- translation-anchor -->

### 每个智能体的上下文与用量

存在实际观测时，卡片及 Agents 详情会显示：

- **Context：** 当前估算的上下文 token 与活动窗口大小。
- **Tokens：** 该实例的提供商已上报输入、输出、缓存读取和缓存写入小计。
- **Memory：** 复用决策、已提供的证据、剩余缺口和已记录决策。

缺失计数保持未知，不完整的小计标为 partial。上下文大小与累计提供商用量不是同一个指标；记忆计数不表示记忆 token。`/usage` 保留会话和进程中的用量观测，但不是提供商账单。子智能体的记忆摘要留在自己的卡片上，不再追加到编排器聊天中。

<a id="providers-and-model-routing"></a><!-- translation-anchor -->

## 提供商与模型路由

<a id="set-up-and-inspect"></a><!-- translation-anchor -->

### 设置与检查

```text
/setup
/provider
/provider status
/provider connect codex
/models
```

`/setup` 会在保存前展示提供商、模型、目标文件和实际生效结果；`/provider` 管理提供商；`/models` 选择已配置的模型或命名路由。自定义服务应选择其真正支持的兼容 API，服务品牌并不代表协议兼容。

支持的提供商类型为 `openai-compatible`、`anthropic-compatible`、`chatgpt-oauth`。OpenAI 兼容提供商可以声明 Chat Completions、Responses，或两者。OAuth 与 OpenAI API 密钥是独立连接。当前 OpenCode Go 预设使用 `OPENCODE_API_KEY`，旧端点预设使用 `OPENCODE_GO_API_KEY`。

下面是完整的用户级 `openbuff.json` 示例。将模型替换为账号可用的模型，并在启动前导出指定的密钥环境变量。配置文件使用严格 JSON，不能有注释或尾随逗号。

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

本地推理需要先启动兼容服务、安装模型，再配置端点与模型 ID。SDK 的 [Ollama 示例](../sdk/README.zh-CN.md#configure-the-examples)给出了具体配置。提供商配置负责路由，不会替你安装或下载模型。

<a id="configuration-scopes-and-precedence"></a><!-- translation-anchor -->

### 配置范围与优先级

- `OPENBUFF_PROVIDER_CONFIG` 选择一个配置入口及其 includes、片段目录，替代普通配置发现流程，而不是再叠加一层。
- 未明确指定文件时，先加载配置档案中的 `provider-config.json`，再加载 `openbuff.json`，然后从当前目录向上查找符合条件的 `openbuff.json`。后加载的声明覆盖前者，因此被发现的祖先配置也可能覆盖先前项目声明，仍需通过信任检查。
- Includes 和按字母序展开的片段先加载，声明它们的父文件后加载。同 ID 的提供商定义整体替换；路由类映射按键合并。
- `OPENBUFF_CONFIG_DIR` 可重定向配置档案目录；否则使用平台目录解析规则：Windows 的 `APPDATA`、XDG 配置目录，再到 `~/.config/openbuff`。祖先查找中的 `~/openbuff.json` 与用户配置档案中的全局文件不同。

用 `/provider status` 或 Shell 的 `openbuff provider status --json` 检查实际来源。最近编辑的文件不一定提供当前生效值。[配置参考](configuration.zh-CN.md)说明了合并、来源和信任细节。

<a id="modes-agents-accounts-and-failover"></a><!-- translation-anchor -->

### 模式、智能体、账号与故障转移

未指定单次运行覆盖时，内置根智能体使用 `modes.default`、`modes.plan`、`modes.executePlan`；智能体专用路由使用 `agents[agentId]`，其余工作再使用 `defaultModel`。已有模式或智能体路由可能优先于刚修改的默认模型。

所有智能体可以使用同一个模型，也可以为检索、编辑、审查分别配置模型。命名路由 `route:<name>` 指定按顺序尝试的提供商、模型、账号候选项。添加命名账号并不会启用它，必须在候选路由中选定该账号。例如，在配置好 `openai` 并导出 `OPENAI_WORK_KEY` 后：

```sh
openbuff provider account openai work --scope global --key-env OPENAI_WORK_KEY
openbuff provider route work --scope global --candidate '{"provider":"openai","model":"gpt-5.5","account":"work"}' --set-default
```

Shell 写入需要 `--scope global|project|explicit`，加 `--dry-run` 可先预览。`--key-env` 接收变量名称，不接收密钥值。[命名路由参考](configuration.zh-CN.md#failover-routing)说明了候选条件、共享配额，以及为什么产生可见输出或工具操作后不会换提供商重放。

推理强度有独立的默认、模式、智能体和路由设置。支持 `high`、`medium`、`low`、`minimal`、`none`。自适应推理仅补充未指定的强度，不选择其他模型；因此即使某模式有明确强度，另一个模式显示 **Auto** 也可能是正确行为。

<a id="diagnostics-and-model-discovery"></a><!-- translation-anchor -->

### 诊断与模型发现

| 命令 | 网络行为 |
| --- | --- |
| `openbuff provider doctor` | 只检查本地就绪状态。 |
| `openbuff provider doctor --catalog openai` | 明确请求获取模型目录。 |
| `openbuff provider doctor --inference` | 发送短小固定测试提示词，可能消耗配额；不验证工具能力。 |
| `/provider models openai` | 查看发现缓存。 |
| `/provider models openai --refresh` | 预览模型发现请求。 |
| `/provider models openai --refresh --confirm` | 授权实时获取模型目录。 |

目前实时发现支持 OpenAI 兼容提供商。发现目录只是缓存，不会自动改写提供商配置；新增模型和路由选择需要单独审阅。

<a id="planning-and-execution"></a><!-- translation-anchor -->

## 规划与执行

使用 `/mode:plan` 或本地启动参数 `--plan` 进行调查和规划。Plan 权限限制修改源码，且沿子智能体继承。指定计划产物操作仍可用；终端工作需要受支持宿主上的原生只读隔离。它并不意味着任意自定义智能体都在通用操作系统沙箱中执行。

```text
/mode:plan
/interview
/plans
/plan-use migration
/plan-status migration
/resume-plan migration
```

`/interview` 协助澄清需求；计划保存在 `.agents/sessions/<slug>/`。`/plan-artifact` 打开保留产物，`/plan-timeline` 展示历史，`/lessons` 请求整理计划经验。`/update-plan`、`/resume-plan` 接收目标和可选备注，未指定目标时可以打开选择器。`/resume-plan` 选择 Execute Plan。不存在独立的 `/plan` 命令。

Default、Plan、Execute Plan 的偏好会跨 New Chat 和重启保存。计划链接属于具体会话，更改当前活动计划指针不会悄悄改变已有会话的目标。

<a id="checks-approvals-and-project-trust"></a><!-- translation-anchor -->

## 检查、审批与项目信任

`/permissions` 管理命令审批；Shell 启动支持 `--approval-mode balanced`、`strict`、`allow-all`。审批与文件系统策略是不同设置；某条命令获准执行不代表改动已经通过审查。

文件工具默认访问模式为 unrestricted。`sandbox.mode: "project"` 为受支持工具启用项目路径边界，额外可信路径单独配置。这不等于操作系统进程或网络隔离。project 模式仍保护真正的凭据路径，不会把所有公开证书和示例文件都当作秘密。对过滤或虚拟文件视图，如果原生工具不能安全表示该视图，工具可能不可用。

项目智能体、技能、MCP 启动、提供商和检查钩子遵循项目信任决定。交互界面会说明将启用哪些设置；无界面 `run` 和 `serve` 未经明确授权时保持不信任。`--trust-project-agents` 为已检查的项目配置记录授权；相关配置改变时可能需要重新信任。祖先配置及额外读取根目录仍有独立检查。

用真实项目命令和路径模式配置 `fileChangeHooks`；推断钩子需要文档中规定的明确启用。`/review` 只做静态建议性审查，不执行完整验证关卡。`openbuff review-runtime --command '<可信本地检查命令>'` 执行选定检查并返回观察凭据，但不会通过审查关卡。自动化必须要求本次验证和独立 Base2 审查时，使用 `--require-gate`。

<a id="context-indexing-and-memory"></a><!-- translation-anchor -->

## 上下文、索引与记忆

| 命令 | 用途 |
| --- | --- |
| `/context` | 检查已记录的上下文组成和预算。 |
| `/compact [focus]` | 请求上下文压缩。 |
| `/index` | 检查索引；命令用法列出状态、重建、解释、精确索引以及 `/index recover --apply <receipt>` 选项。 |
| `/usage` | 查看提供商用量观测及归属。 |
| `/memory` | 检查六层项目记忆（`status`、`history`、`verify`、`preferences`、`strategies`、`backup`、`restore`、`playbooks`、`correct`、`forget`、`pin`）。 |
| `/memory operator` | 通过操作者流程审阅对受支持本地记忆和知识的明确修改。 |

用 `/index status` 检查选定的引擎、文件上限和监视范围。即使所有文件都已索引，监视有缺口时也无法确认新鲜度。用 `/index explain <query>` 查看匹配依据，再阅读源码确认。需要恢复时，先用 `/index recover` 预览，再在同一聊天中提交回执。

`knowledge.md` 是可编辑的项目指导。持久化知识、决策、聊天原文召回和流程规则有各自的证据与保留要求。记录决策不会自动验证其正确性，复用也不同于重新验证。维护命令可能修改或删除记录，请先阅读界面中的用法和预览/应用要求。详见[仓库智能](repository-intelligence.zh-CN.md)和[记忆智能体边界](agents-and-tools.zh-CN.md#read-only-knowledge-and-memory-agents)。

<a id="workspace-sessions-and-jobs"></a><!-- translation-anchor -->

## 工作区、会话与 Jobs

**F7** 或 `/workspace` 将工作分为需要输入、正在执行、最近会话。Enter 操作当前行。相关功能可用时，N 新建聊天、H 历史、A Activity、J Jobs、C Sessions & inbox、L 将当前会话设置为 Lead、M 托管工作智能体。浏览不会自行启动任务。

### 持久化工作区会话

在安装了 tmux 的 Unix 主机上，可以启动命名工作区会话，在客户端断开后继续保留运行中的编辑器、聊天和任务终端（普通 CLI 启动仍保持相互独立）：

```sh
openbuff workspace-session start project --root "$PWD"
# 按 Ctrl+B 再按 D 分离客户端
openbuff workspace-session status project --root "$PWD"
openbuff workspace-session attach project --root "$PWD"
```

使用 `start --detached` 可在后台启动；启动时添加 `--share-tasks` 可允许读取该主机实例的只读工作树任务摘要。在会话内正常退出 Openbuff 可结束会话并释放同名重用；客户端意外断开后可先检查 `status`，再用 `attach --takeover` 接管闲置租约（活动客户端会阻止竞争连接）。远程连接需要在目标主机安装 Openbuff 与 tmux、配置非交互式 OpenSSH 公钥认证，并提供可信管理员确认的单钥 OpenSSH 主机公钥文件与规范绝对路径：

```sh
openbuff workspace-session start project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub --allow-interactive
openbuff workspace-session status project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub
openbuff workspace-session attach project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub --allow-interactive
openbuff workspace-session tasks project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub \
  --and ci --ssh dev@ci.example.org --root /srv/project --host-key /trusted/ci.pub
```

按需传入 `--port`、`--identity` 和 `--remote-cli /absolute/path/to/openbuff`。传输层绕过本地 SSH 配置文件、禁用 Agent 转发并固定所给主机公钥；远程 `start` 与 `attach` 必须显式传入 `--allow-interactive`，连接或身份校验失败时立即中止，不会回退到本地路径或自动重放命令。`workspace-session tasks` 最多汇总 8 台已启用 `--share-tasks` 的 SSH 主机只读任务状态（不含日志或停止控制）。不支持原生 Windows 托管。

<a id="linked-sessions-and-managed-workers"></a><!-- translation-anchor -->

### 关联会话与托管工作智能体

**F8 → C** 打开 Sessions & inbox。受支持 Unix 平台上，同一配置档案中的会话可交换邀请，明确授予 Observe、Message、Steer、Assign 权限。每个关联工作会话使用自己的工作区、模型、预算和审批。任务邀请需要该会话操作者接受并开始，消息不会自动触发推理。

托管工作智能体是独立的本地 Linux 可选能力，需要 `/usr/bin/flock`。先明确设置 Lead、审阅授权和预算，再分配任务。工作智能体工具集受限，不能继续派生智能体、执行 Shell 或继承父审批。Worktrees 界面提供审阅后的分配和手动集成；经验证的原生发布需要单独配置的权限和凭据。工作智能体完成不代表自动合并。

邀请、恢复、平台限制和具体控制见[本地协作参考](local-mode.zh-CN.md#coordinate-running-sessions)。

<a id="background-processes-and-shared-services"></a><!-- translation-anchor -->

### 后台进程与共享服务

**F10** 或 `/jobs` 展示当前工作树中 Openbuff 拥有的进程、已捕获日志和凭据细节。Enter 打开日志，X 审阅停止请求。失去所有权或清理未确认不等于进程已停止。共享视图覆盖同一配置档案中参与协议的进程，不是通用系统进程管理器。

在 Unix 上，命名服务允许经过批准的调用者共享一个受管理进程：

```sh
openbuff service approve dev --command 'npm run dev' --ready-line 'Ready on port 5173' --port 5173
openbuff service use dev
```

将命令、端口和完整就绪行替换为项目的实际值。审批不会启动服务；`use` 持有前台租约。只释放一个租约不会停止仍被其他调用者借用的进程。[命名服务参考](local-mode.zh-CN.md#approved-named-services)说明生命周期和停止行为。

<a id="serve-and-attach"></a><!-- translation-anchor -->

### Serve 与 Attach

`openbuff serve` 默认通过 ACP stdio 服务。需要套接字连接时，先在 Unix 上创建权限仅属于当前用户的目录，再执行：

```sh
openbuff serve --socket /path/to/private/openbuff.sock --workspace-jobs
```

目录必须已存在且权限为 `0700`。未明确提供 token 时，宿主会在 stderr 输出生成的 token。在另一个终端中私下设置 `OPENBUFF_SERVE_TOKEN`，然后执行：

```sh
openbuff --attach --serve-socket /path/to/private/openbuff.sock
openbuff jobs --serve-socket /path/to/private/openbuff.sock --cwd /path/to/project --json
```

Jobs 访问需要宿主启用 `--workspace-jobs`。智能体选择、执行、审批与信任由宿主持有；附加客户端不能覆盖本地模式、智能体或审批设置。重新连接依赖 Workspace 展示的确切客户端聊天 ID 和已保存所有者记录；恢复不可用时不会替换成新会话。

<a id="headless-use"></a><!-- translation-anchor -->

## 无界面运行

在目标项目目录运行 `openbuff run`，它没有 `--cwd` 选项。

```sh
openbuff run -p "解释这个包，不修改文件"
printf '%s\n' '检查 API' | openbuff run --json
openbuff run --agent general-agent --timeout 120 -p "检查错误处理"
openbuff run --model openai/gpt-5.5 -p "概述差异"
openbuff run --continue -p "接着检查测试"
```

无界面继续会话使用保存的 headless 状态，并添加新轮次，不重放中断效果。建议使用 `--continue -p "..."`，避免提示词被误认为可选会话 ID。

| 选项 | 含义 |
| --- | --- |
| `-p`、`--prompt` | 明确提供提示词；省略或使用单独的 `-` 时读取 UTF-8 stdin。 |
| `--json` | stdout 输出 NDJSON 事件，人类可读诊断写入 stderr。 |
| `--agent` | 选择 CLI 智能体 ID。 |
| `--model` | 为本轮根智能体和子智能体选择已配置主模型；配置的故障转移仍生效。 |
| `--timeout <seconds>` | 整体截止时间，省略时不添加默认截止时间。 |
| `--output-schema <file>` | 要求受边界限制的 JSON Schema 对象结果。 |
| `--require-gate` | 要求新执行的配置验证和独立 Base2 审查。 |
| `--approval-mode` | 为本次调用选择命令审批策略。 |
| `--trust-project-agents` | 明确信任经过检查的项目配置和扩展。 |

结构化输出可以使用 `result-schema.json`：

```json
{
  "type": "object",
  "properties": {
    "summary": { "type": "string" },
    "files": { "type": "array", "items": { "type": "string" } }
  },
  "required": ["summary", "files"],
  "additionalProperties": false
}
```

```sh
openbuff run --output-schema result-schema.json -p "概述仓库并列出相关文件"
```

未加 `--json` 时直接输出验证后的对象；加上后输出事件流及最终验证结果事件。不支持的 schema 或未确认结果会失败，而不会伪装成有效 JSON。无界面运行成功退出 0，失败、超时、缺少强制关卡时退出非零。模型运行完成本身不等于任务验收通过。

<a id="custom-agents-skills-and-mcp"></a><!-- translation-anchor -->

## 自定义智能体、技能与 MCP

`openbuff init` 在本地生成缺失的 `knowledge.md` 和 `.agents/types/`，无需模型请求。TUI 的 `/init` 则走助手驱动的初始化流程。已有文件会保留。

通过准入后，项目本地定义优先于祖先和用户目录定义。Markdown 智能体声明名称、说明、工具和指令；TypeScript 还可以使用生成器。初始化后，例如保存 `.agents/package-summary.ts`：

```ts
import type { AgentDefinition } from './types/agent-definition'

const agent: AgentDefinition = {
  id: 'package-summary',
  displayName: 'Package Summary',
  toolNames: ['read_files', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const read = yield {
      toolName: 'read_files',
      input: { paths: ['package.json'] },
    }
    yield {
      toolName: 'set_output',
      input: { packageRead: read.toolResult ?? [] },
    }
  },
}
export default agent
```

示例返回实际读取结果，包括清单文件不可用时的失败结果。项目信任通过、智能体出现在注册表后，在普通聊天中使用 `@package-summary`。顶层交互式参数 `--agent` 的加载语义不同，它会跳过项目本地覆盖。

生成器使用 `{ toolName, input }`、`STEP`、`STEP_ALL`，不使用旧的 `{ tool, command }` 形式。工具权限和派生权限仍需明确声明。

技能提供指令，MCP 服务器提供工具。`/extensions` 的别名是 `/skills`、`/mcp`。Shell 中可以使用：

```sh
openbuff ext list --json
openbuff ext enable my-skill --skill
openbuff ext grant my-server search
```

项目写入需要信任，`--global` 指向用户设置。`openbuff ext probe my-server` 会启动配置的服务器，应只对审阅过的服务器执行。添加 MCP 服务器不自动授权所有工具。Shell 的 `openbuff mcp` 则是通过 stdio 提供 Openbuff 工具，默认只读；修改能力需要明确的 `--mutations`。

### 工作区扩展

在聊天主界面按 **F9 → W** 可发现当前配置档案下 `workspace-extensions/*.extension.json` 中的声明式扩展清单（ACP 套接字附加会话不可用；最多读取 32 个不超过 16 KiB 的普通单链接文件）。按 **Enter** 打开面板、**D** 查看文档、**R** 查看审查快照、**P** 导入问题诊断、**C** 触发已授权的展示动作（如 `show-panel`、`show-document`、`show-review`、`show-diagnostics`），按 **Esc** 返回 MCP 与技能界面。工作区扩展基于显式能力授权，不能执行任意脚本或直接修改工作区文件。

智能体 schema、模型驱动流程、浏览器控制和工具可用性见[智能体与工具参考](agents-and-tools.zh-CN.md)。

<a id="command-directory"></a><!-- translation-anchor -->

## 命令目录

<a id="shell-commands"></a><!-- translation-anchor -->

### Shell 命令

| 命令 | 用途 |
| --- | --- |
| `openbuff` | 交互式 TUI。 |
| `openbuff init` | 生成本地项目上下文和类型。 |
| `openbuff provider` | 就绪检查、提供商和账号配置、命名路由。 |
| `openbuff run` | 无界面模型或智能体任务。 |
| `openbuff ext` | 技能和 MCP 设置。 |
| `openbuff serve` | 通过 stdio 或明确选择的套接字提供 ACP 服务。 |
| `openbuff workspace-session` | 管理 Unix tmux 持久化工作区会话（`start`、`attach`、`status`）或跨 SSH 主机读取只读任务摘要（`tasks ... --and`）。 |
| `openbuff jobs` | 读取已启用访问的宿主上、经过认证的工作树任务快照。 |
| `openbuff service` | 审批、借用、列出、撤销或停止本地命名服务。 |
| `openbuff mcp` | 通过 MCP 提供本地工具。 |
| `openbuff review-runtime` | 执行明确指定的可信检查并输出凭据。 |
| `openbuff replay` | 检查已记录运行证据，不重新执行推理。 |
| `openbuff dash` | 本地运行日志仪表板或静态导出。 |

精确参数见 `openbuff <command> --help`。启动器的 `--check-update`、`--update` 与 TUI 更新界面不同。

<a id="slash-commands"></a><!-- translation-anchor -->

### 斜杠命令

| 类别 | 命令 |
| --- | --- |
| 帮助与诊断 | `/help`、`/info`、`/doctor` |
| 提供商 | `/setup`、`/provider`、`/models`、`/connect` |
| 导航 | `/workspace`、`/files`、`/jobs`、`/extensions`、`/history`、`/prompts` |
| 上下文与记忆 | `/context`、`/compact`、`/index`、`/usage`、`/memory` |
| 模式与计划 | `/mode:default`、`/mode:plan`、`/mode:execute_plan`、`/interview`、`/plans`、`/plan-use`、`/resume-plan`、`/update-plan`、`/plan-status`、`/plan-artifact`、`/plan-timeline`、`/lessons` |
| 改动与审查 | `/diff`、`/changes`、`/git-status`、`/captured-changes`、`/review`、`/undo-turn`、`/restore`、`/bisect-turn` |
| 本地操作 | `/permissions`、`/bash`、`/image`、`/init` |
| 会话与外观 | `/new`、`/undo`、`/redo`、`/theme:toggle`、`/attach`、`/detach`、`/exit` |
| 智能体快捷入口 | `/agent:general` 将 `@general-agent` 插入输入框。 |
| 反馈与更新 | `/feedback`、`/update` |

启用的技能和检测到的项目预设可以添加条目。`/help` 与命令面板显示实际可用目录。存在某个斜杠命令，不代表有同名 Shell 子命令。

<a id="troubleshooting"></a><!-- translation-anchor -->

## 故障排查

| 现象 | 下一步 |
| --- | --- |
| 没有配置模型 | 运行 `/setup`，再检查 `/provider status` 和当前模式/智能体路由。 |
| 缺少 API 密钥变量 | 启动前导出确切的 `apiKeyEnv` 名称；OAuth 需要独立连接。 |
| 修改配置没有效果 | 检查实际来源、明确选择的文件、祖先覆盖、模式/智能体路由和信任状态。 |
| 发现目录有模型却不能选 | 发现缓存与配置路由独立，需审阅模型添加和路由选择。 |
| 子智能体完成但任务仍为 partial | 阅读最终报告、未完成工作和凭据，运行完成不证明覆盖或验收通过。 |
| 索引缺少预期文件 | 检查 `/index`、排除规则、新鲜度，以及宿主是否使用自定义过滤或虚拟视图。 |
| Plan 终端命令被拒绝 | 查看原生隔离拒绝原因；文件读取和检索规划仍可能可用。 |
| 附加会话视图过期 | 查看最后观察状态并连接原所有者，不要当作实时状态或完成证明。 |
| 快捷键表现不同 | 查看当前面板底部提示，菜单和阅读器优先于全局聊天操作。 |
| 手动复制后出现资源失败 | 恢复匹配的二进制和配套资源，或通过启动器重新安装；见[开发资源说明](development.zh-CN.md#tree-sitter-release-assets)。 |

报告问题时请提供版本、系统及架构、所用流程和脱敏诊断。不要未经检查就附带 API 密钥、OAuth token、套接字 token 或私有源码。
