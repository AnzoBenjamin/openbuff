<!-- translation-source: docs/local-mode.md; sha256: c7dca10e3a92c0f87aa9befa61a26de59170eed63ff55e9e99cb81ae3051ac27 -->
<a id="openbuff-localbyok-provider-mode"></a><!-- translation-anchor -->

# Openbuff 本地/BYOK 提供商模式

[English](local-mode.md) | 简体中文

[英文 CLI 指南](cli-guide.md) · [简体中文使用指南](cli-guide.zh-CN.md)

Openbuff 是本地优先的软件，完全专注于本地/BYOK 运行，没有后端回退、积分或 Openbuff 订阅。你需要为用户配置的提供商（例如 OpenAI、Anthropic/Claude、OpenRouter 或本地模型）提供自己的密钥。Openbuff 不要求托管身份验证、积分、运行跟踪或托管模型推理。

绝对没有后端回退。每个 LLM 请求都必须解析到以下之一：

1. `openbuff.json` 中与 OpenAI 兼容或与 Anthropic 兼容的提供商，或
2. 为受支持的 OpenAI 模型配置的 ChatGPT/Codex OAuth 提供商。

旧版 `codebuff.json` / `manicode` 配置路径和大多数 `CODEBUFF_*` 环境变量别名已在 BYOK 旧版清理中移除；`openbuff.json` 和 `OPENBUFF_*` 现在是主要名称。保留的兼容环境变量名称记录在[环境变量](environment-variables.zh-CN.md)中，包括作为 `OPENBUFF_API_KEY` 回退的 `CODEBUFF_API_KEY`。完整的配置分层和合并语义请参阅 [docs/configuration.md](configuration.zh-CN.md)。

<a id="start-openbuff"></a><!-- translation-anchor -->

## 启动 Openbuff

```bash
openbuff          # primary binary
# codebuff --local  # retained only where the legacy binary alias is installed
```

Openbuff 始终采用本地/BYOK 模式——没有云模式切换开关。

代理默认拥有不受限制的文件系统访问权限，包括配置
目录和临时文件。在 `openbuff.json` 中设置 `"sandbox": { "mode": "project" }`
即可选择启用工具级限制。额外允许的路径和策略详情请参阅
[文件系统沙箱](configuration.zh-CN.md#filesystem-sandbox)。

<a id="quickstart"></a><!-- translation-anchor -->

## 快速入门

1. 安装并启动 CLI：

   ```bash
   npm install -g @openbuff/cli
   cd your-project
   openbuff
   ```

2. 在 TUI 内使用 `/setup <preset>`（例如
   `/setup openai`）配置提供商，或使用 `/provider add` 启动交互式向导。
3. 通过 `/provider status`（已加载的配置、提供商 URL、缺失的环境
   变量）和 `/models` 验证。

完整操作流程请参阅[入门指南](getting-started.zh-CN.md)。

运行 `openbuff init`（或 `openbuff init --cwd /path/to/project`）可在本地创建
初始 `knowledge.md` 和 `.agents/types/`，无需加载提供商
配置或启动模型运行。现有文件保持不变；
项目目录缺失或代理输出目录为符号链接时会拒绝操作。

<a id="load-local-agents"></a><!-- translation-anchor -->

### 加载本地代理

顶层声明式 Markdown 代理仍从受信任的 `.agents/`
目录加载。没有清单时，可执行文件发现仅限于目录直属的
`.ts`、`.tsx`、`.js`、`.mjs` 和 `.cjs` 文件，并排除声明文件、测试
和产物文件名。加载器不会扫描嵌套目录中的代码。

要让现有的嵌套定义保留在原处，请创建 `.agents/agent-entrypoints.json`：

```json
["direct-agent.ts", "team/legacy/reader.ts"]
```

列出**所有**可执行入口点，包括直属文件；省略辅助文件和
Markdown。使用字面量的、以 `/` 分隔的路径，每一段只能包含字母、数字、`_`、`-` 或
`.`。产物目录（例如 `sessions`、`evidence`、
`fixtures`、`scratch` 和 `generated`）、隐藏路径和符号链接都会被拒绝。
格式错误的清单不会回退为自动加载直属代码。这控制的是
发现过程，而非受信任入口点可以导入的依赖项。主目录、父级
和项目根目录分别独立应用此规则；项目和父级定义
仍要求项目信任。

<a id="operator-approved-local-playback"></a><!-- translation-anchor -->

## 操作员批准的本地回放

在本地交互式 Linux 终端中，`openbuff --tmux-playback-executable <canonical-absolute-path>` 允许随附的 `tmux-cli` 代理请求回放。选择不等于同意：每次运行仍需针对确切的可执行文件、argv、工作目录、操作和超时选择 **Allow once**（仅允许一次）。批准阅读器（`I`）显示完整请求。PLAN、附加、无界面和项目沙箱会话不能使用此通道；没有 shell 回退。仅捕获或退出而未汇合完成清理，无法通过。

<a id="coordinate-running-sessions"></a><!-- translation-anchor -->

## 协调运行中的会话

在编辑区旁打开 **Agents (F8)**，查看当前轮次及其代理树。
在派生回执中选择子代理可直接打开该代理。在较窄的
终端上，**Enter** 打开活动视图，**Tab** 在名册和
详情之间切换。使用 **←/→** 浏览轮次，**L** 跳到当前轮次，**H**
在可用时加载更早的本地轮次。活动时间线将最新
捕获的工作排在最前。**I** 打开输出阅读器，在其中按 **B** 可浏览捕获的
工具调用及结果。**T** 显示完整的已捕获任务，**S** 为可引导的
代理提供指导。

新一轮运行时，后台工作器仍显示在其原始轮次中。
使用 **C** 打开 **Sessions + inbox**，**U** 筛选未读项，并在其中用 **T**
筛选需要关注的条目。阅读收件箱条目后，它仍保留在
编排器的待处理上下文中。

同一 Openbuff 配置档案下的两个 Unix CLI 会话可以建立关联，无论它们是
独立运行，还是附加到本地 `openbuff serve --socket` 宿主。
模型执行仍留在原进程中。Openbuff 按需启动本地的、
不运行模型的中继。如果路径长度允许，它会选择配置档案中的私有 Unix 套接字；
否则选择 `XDG_RUNTIME_DIR` 或操作系统临时目录下的
简短且仅所有者可访问的目录。客户端
使用中继记录的地址，即使各自的临时目录不同也一样。
Windows 上不提供独立会话关联。

服务宿主仍负责会话检查点和客户端准入。其
邮箱与独立会话使用同一配置档案中继。升级后的宿主
会以原子方式迁移先前的邮箱状态，保留显式授权和
已读状态。仍按原方式附加到宿主：

```text
openbuff --attach --serve-socket /path/to/openbuff.sock --serve-token <token>
```

在 **F8 → C → Sessions** 中按 **G**，选择要共享的范围，然后确认。
在另一个终端中按 **K** 并输入邀请码。Observe 共享
在线状态，Message 允许实时提醒以及持久的交接或阻塞通知，Steer
允许操作员向运行中的编排器提供指导。Assign 允许跟踪任务
请求并共享有界的最终结果。每项授权相互独立；
解除关联会撤销未来的协调权限，并请求取消两个会话之间正在运行的
分配任务。任何授权都不会共享另一会话的
记录、工作区权限、提供商凭据或批准。

在自己的会话上按 **L** 可将其标记为 Lead。选择一个已获得 Assign 关联的工作器，
按 **A** 提出任务。在 **Tasks** 中（使用 **Tab** 切换视图），
工作器的操作员可以按 **A** 接受（Accept）任务，检查其完整指令，然后
按 **S** 开始（Start）工作。**X** 请求取消，而不会取消无关
工作。Lead 审查最终结果后，按 **R** 确认；
未确认的结果不会为了给新任务腾出空间而被驱逐。工作器使用自己的
工作区、模型、预算和批准设置；Lead 可看到任务的
状态，并无需轮询即可收到最终回执。**W** 在同一工作区打开一个独立的
空闲工作器聊天。给它分配工作之前，需显式关联该聊天。
任务提议或普通消息均不会启动模型请求。

活动视图可显示所捕获的任务文本、可用时的思考内容，以及
确切工作器的有界命令参数和结果，附加
会话中也同样如此。**I** 检查输出，**B** 在阅读器中浏览捕获的命令，
**P** 跳到父代理，左右方向键和 Page Up/Down 键
在轮次和页面之间移动。已断开会话的最后快照不会被显示为
已完成运行。

协调仅限于当前配置档案。私有邮箱在重启后仍保留已完成的
工作器回执和持久消息。提醒仅实时有效；
没有汇合回执的未完成工作会被标记为已中断，而不会重放。
托管任务分配会被持久跟踪；中断的执行绝不会
在重启后自动启动。服务器不会仅因普通
邮件到达而启动新的模型轮次。

<a id="workspace-navigation"></a><!-- translation-anchor -->

### 工作区导航

普通的交互式本地启动会恢复此工作树最近可用的会话，
并将焦点放在其编辑区（如果没有已保存的聊天，则打开空白编辑区）。
不会发送提示，也不会重放中断的轮次。要改为首先打开
Workspace，请在配置档案的 `settings.json` 中设置 `"landingView": "workspace"`。
显式提示、模式/代理选择、`--continue`
和 `--attach` 保留各自不同的启动行为。

使用 **F7** 或 `/workspace` 查看当前工作、最近会话和已关联的
在线状态。**Continue** 或 **Start a task** 返回编辑区；**N** 打开
新聊天，**H** 在受支持时打开本地历史。**Enter** 对
选中行执行操作。**A** 打开当前聊天的 Activity，**J** 打开工作树 Jobs，
**C** 打开 Sessions & inbox。返回操作会回到来源视图。问题
或批准请求会临时获取焦点，但不会改变未发送草稿的目标。

对于已通过身份验证且支持持久会话的附加连接，Workspace 会显示
当前席位是有活动轮次还是有已保存的检查点。对于没有活跃所有者的
未提交轮次，会标记为已中断。如果连接
丢失，同一附加连接可以显示上次观测到的状态。这是
只读元数据，并非恢复的会话记录，也不是重放许可。

在 Workspace 中选择当前附加连接并按 **R**，可重新附加到其
已保存的席位。要从使用同一 CLI 配置档案的另一次调用
重新打开该席位，请使用 `--attach --continue <client-chat-id>`，传入 Workspace
显示的客户端聊天 ID、同一套接字和同一工作目录。
仅有套接字令牌还不够。所有者记录缺失或被拒绝时，
不会回退到本地历史或启动替代会话。重新附加
会保留未发送的草稿，且不会发送提示。

<a id="local-lead-and-managed-workers"></a><!-- translation-anchor -->

### 本地 Lead 和托管工作器

托管工作器在具有 `/usr/bin/flock` 的 Linux 上可选择启用。在 Workspace 中，
选择 **Set up Lead (L)** 将这个确切的会话指定为 Lead，然后按 **M**
查看其工作器和授权。命令面板中也有相同的设置操作。
你也可以通过 **F8 → M** 或 Lead 的 Sessions & inbox 进入工作器视图。
直接聊天会一直保持直接聊天，直到你显式选择 Lead。浏览
不会启动模型轮次，也不会接管邮箱或工作器写入方。

在 Managed 面板中，**G** 打开授权表单，用于设置名册代理、访问模式、
美元预算、并发度和到期时间。**Tab** 切换字段，方向键选择
选项，**Enter** 审查确切目标，再按 **Y** 确认。严格的
提供商准入要求路由已定价且有界；如果路由无法
适配工作器的预算份额，工作器会采取封闭失败。此授权独立于已关联的 **Assign**，
后者仍要求对端操作员接受并开始任务。

使用 **D** 选择一个有效授权并命名任务，输入其指令，
并设置美元预算。**Enter** 打开选定工作器；**O** 打开其
报告的进展和证据，**I** 在 Details 中显示确切身份。
**S** 指导该次实时运行，**X** 请求取消，**R** 仅在
确认结算完成或证实未启动后创建新尝试。Grants 选项卡中的 **P/U/V**
可审查暂停、恢复和撤销；准入变更不会
静默取消已准入的工作。获授权的 Lead 可以使用 `agent_inbox` 的
`managed-task` 操作。运行完成不等于编辑已应用，
也不证明任务通过了验证。

托管工作器运行默认没有实际耗时限制。SDK 宿主可以设置
`runTimeoutMs` 来施加限制。

**W** 打开 Worktrees，用于分离的、经过显式批准的分配。
创建检出目录前，请审查确切的引用和提交。使用分配项的
详情查看回执、进行手动集成审查，或仅在目录干净时执行精确移除。
Openbuff 不会从此视图合并或强制移除检出目录。

托管工作器目前仅在其所属的本地宿主上运行；附加的
ACP/stdio 客户端、较旧客户端和不受支持的平台不会获得
此能力。工作器不能派生代理、运行 shell 命令、使用 MCP
或浏览器，也不能继承父级批准。写入授权要求对每个确切的
结构化编辑另行执行一次性批准。借用和停止
开发服务仍通过独立且经过显式批准的 Jobs/Services 路径进行。

私有配置档案将授权和工作器回执记录在
`state/workspace-workers/` 下。同一时间只能有一个所属宿主写入该账本。
观察器报告有界的工具名称、结果、批准和指导
状态，而不报告原始模型文本或工具载荷。另一个实例如果能证明
其现有的 Lead 绑定，就可以在不接管控制权的情况下检查获授权的最近观测证据。
没有此绑定时，该视图不可用，而不会
回退到另一个会话。
一旦工作器获得准入，账本就会保守地保留分配额；
常规用量遥测不代表退款。其容量上限为 64 项授权
和 256 项预留；容量不足时会拒绝新增条目，而不会删除回执
或管辖状态不确定的记录。重启绝不会重放工作器，也不会在清理未确认时
释放写入槽位。工作器可能仍存活时，不要移除或恢复账本。
若要退出使用，请不要授予访问权限，或撤销有效
授权，并在降级前取消确切的活跃工作器。较旧版本
会忽略新增账本，仍使用其原有的关联/Jobs 协议；
旧聊天或批准均不会迁移为托管授权。

<a id="workspace-jobs"></a><!-- translation-anchor -->

### 工作区任务

按 **F10** 或输入 `/jobs` 查看此工作树的后台任务。在
Unix 上，共享视图包含同一私有配置档案中参与协作的 Openbuff 进程；
按 **L** 可显式切换到当前
进程的任务清单。**Enter** 打开选定任务，仅在可用时提供其日志和
所属会话。日志是保留的捕获内容，
不是实时流：本地输出显示末尾内容，共享/附加捕获在所有者支持时
可以通过 **F9** 翻页查看更早输出。**X** 审查对确切选定任务的停止操作。
只有原始的活跃进程所有者才能执行停止，且只有
经验证的进程范围清理才会报告为已确认。如果该所有者
消失，其最后观测为运行中的任务会被标记为丢失，而不是已停止。

附加模式的 Jobs 要求宿主显式启用，且使用所有者范围的 Unix 套接字
会话。从项目中启动 `openbuff serve --socket <path> --workspace-jobs`，
套接字必须位于已存在且仅所有者可访问的目录（`0700`）中。
仅向获准检查日志并停止其已准入工作树中 Openbuff 所属进程的
操作员提供该套接字令牌。这不会暴露
其他工作树、独立配置档案或未验证的已恢复进程
句柄，也不会扩展代理工具。断开后，界面
会标记其最后快照，并禁用远程控制，直到收到
新快照。持久停止回执在中继重启后仍保留；中断的停止
操作视为未确认，绝不会自动重放。

要从已启用此功能的宿主获取只读、机器可读的快照，请使用
`openbuff jobs --serve-socket <path> --cwd <worktree> --json`，并将令牌放在
`OPENBUFF_SERVE_TOKEN` 中（或使用 `--serve-token`）。此命令不会启动
代理轮次，也不会检查调用进程的本地任务清单。

<a id="approved-named-services"></a><!-- translation-anchor -->

### 已批准的命名服务

在 Unix 上，如果同一工作树和配置档案中的两个调用方
需要共享一个后台进程，请使用命名服务：

```sh
openbuff service approve dev --command 'npm run dev' --ready-line 'Ready on port 5173' --port 5173
openbuff service use dev
```

请使用服务实际输出的完整就绪行。Openbuff
会在确切所属任务的输出中检查该行；不会将另一
进程正在监听端口视为就绪证明。`--port` 声明端口
预留，可以重复使用。批准会将审查过的命令存入
此工作树的私有文件，且**不会启动它**。批准不会
从工作区文件导入。不要将机密值放入命令参数。
服务通过现有的用户终端策略启动，使用受限的
运行时环境，不继承提供商凭据。

`service use` 持有前台租约。在第二个终端中运行它，即可借用
同一个已就绪任务。Ctrl+C 仅释放该终端的租约。如果原始
启动方先释放租约，其进程会留在前台，在
其他租约有效期间保持管辖。最后一个租约释放时会停止所属任务并等待
清理。`openbuff service list --json` 列出批准，而不启动
服务。要更改定义，请使用 `openbuff service revoke dev` 然后重新
批准；撤销会阻止新的使用，但不会终止现有借用方。
要有意中断正在运行的服务，请使用 `openbuff service stop dev
--force`，它会报告有效租约数量并验证停止回执。
清理不确定绝不会被视为允许启动重复实例。

如果已准入的代理也应能借用此服务，请在 `service approve` 中添加
`--allow-agent-borrow`。先在该批准下使用 `service use` 启动服务；
代理只能借用匹配且经验证已就绪的任务，不能启动它。
现有批准不会隐式升级。重新批准也不会授予
代理对在其他批准下启动的任务的访问权限。

代理通过 `agent_inbox` 的 `op: "workspace"` 检查有界的 Jobs
元数据、列出可借用的就绪服务，或借用和释放自己的
租约。工作树范围由宿主选择，而非由代理选择。该工具
不会返回 shell 命令、日志或其他工作树的任务清单。宿主
会在所属代理退役时释放已知租约；如果无法连接中继，
它们会到期。只读规划可以检查，但不能借用。
CLI 代理保留现有的精确运行任务控制；看到或借用
共享任务并不意味着可以停止它。代理停止共享任务需要
SDK 宿主针对确切任务另行显式授权。

<a id="connect-an-acp-editor-or-attach-to-a-served-session"></a><!-- translation-anchor -->

## 连接 ACP 编辑器或附加到服务会话

在 Zed 设置中，将 Openbuff 注册为自定义代理服务器：

```json
{
  "agent_servers": {
    "Openbuff": {
      "type": "custom",
      "command": "openbuff",
      "args": ["serve", "--stdio"]
    }
  }
}
```

如果编辑器找不到 `openbuff`，请使用可执行文件的绝对路径，然后
在编辑器的代理面板中选择 Openbuff。按下文所述为服务器
配置模型。ACP 可以传递受支持的文件链接、嵌入式资源和
图像；不受支持的提示块会产生显式错误。stdio 编辑器
连接不会继承另一个服务套接字可恢复的
所有权。

对于 `openbuff --attach`，提供商配置属于服务器。
客户端在提交提示前检查套接字和会话；它不
需要本地模型凭据。在 Linux 上，套接字重启恢复需要
`/usr/bin/flock` 和私有套接字目录。`.lock` 文件被有意保留：
其内核租约在监听器退出时结束。Openbuff 可以
回收先前协作监听器记录的套接字；对于外部
套接字、旧版匿名锁或不完整的所有权记录，它会拒绝操作，
而不会解除其链接。

<a id="configure-providers"></a><!-- translation-anchor -->

## 配置提供商

Openbuff 按以下顺序查找提供商配置（完整的分层详情请参阅
[docs/configuration.md](configuration.zh-CN.md)）：

1. `OPENBUFF_PROVIDER_CONFIG`——显式环境变量；设置后只
   加载此路径
2. `~/.config/openbuff/provider-config.json`——用户全局配置
3. `~/.config/openbuff/openbuff.json`——用户全局配置（另一名称）
4. 当前目录及其每一级祖先目录（直到并包括用户主目录）中的
   `openbuff.json`——项目本地配置

最快的设置方式是在 TUI 内使用 `/setup` 或 **F9**。选择模型，
审查确切的 Global、This project 或固定配置路径，然后保存。
无界面设置使用 `openbuff provider add <preset> --scope global`（添加
`--set-default` 可显式将其激活）。内置预设包括：

```text
/setup opencode-go    # OpenCode Console key in OPENCODE_API_KEY
/setup opencode-console  # separate, pay-as-you-go endpoint
/setup opencode-go-legacy # older endpoint and OPENCODE_GO_API_KEY
/setup openai
/setup anthropic
/setup codex
/setup openrouter
/setup ollama
/setup glm
/setup bedrock
/setup freemodel
```

使用 `/provider status` 或 `openbuff provider doctor` 检查本地就绪状态。
使用 `/models` 选择路由，并使用[命名路由](configuration.zh-CN.md#failover-routing)
为模型指定按顺序排列的回退提供商或账户。

<a id="plan-artifact-commands-planlink"></a><!-- translation-anchor -->

### 计划产物命令（PlanLink）

持久计划产物位于 `.agents/sessions/<plan>/` 下，
通过 PlanLink 附加到 TUI 会话。可用的斜杠命令如下：

- `/resume-plan`——将当前会话重新附加到现有计划
  产物，并恢复其工作上下文。Execute Plan 可以在
  所选会话中认领一个任务，并使用其当前的
  STATE 修订版追加状态或经验记录。任务完成要求在同一次
  运行中获得新的回执；宿主会验证确切任务、计划字节、Git 基准和已审查的
  文件。如果回执授权机制不可用，应报告证据，而不
  将任务标记为完成。
- `/update-plan`——打开计划产物以进行一轮增量编辑。
- `/plan-status`——从 `STATUS.md` 打印当前任务/里程碑
  状态。
- `/lessons`——追加或审查计划执行期间捕获的经验记录。
- `/plans`（别名 `/plan-ls`）——列出在 `.agents/sessions/` 下发现的
  每个持久计划会话，每个会话一行：活动标记、
  `[status]` 标记、slug、`N/M done` 进度和当前任务。
  仅列出至少包含一种已知计划产物（`SPEC.md`、
  `PLAN.md`、`STATUS.md`、`LESSONS.md`）的目录。它不接受
  参数，完全在本地运行，绝不向
  代理发送提示。
- `/plan-use <slug>`（别名 `/plan-active`、`/use-plan`）——将
  `.agents/ACTIVE_SESSION` 指向某个会话。接受单独的 slug 或
  `.agents/sessions/<slug>` 路径形式；不带参数时，会像
  其他计划命令一样打开共享的计划会话选择器。如果目标解析到
  项目根目录之外、解析到 `.agents/sessions/` 之外、是会话目录下的嵌套
  路径、不是有效 slug、磁盘上不存在，或不包含已知计划产物，
  它会采取封闭失败，不写入指针。
  指针文件存储不含路径的 slug。

`/plans` 从其扫描的行中推导活动会话，因此当
`.agents/ACTIVE_SESSION` 指定了 `/plans` 未列出的 slug 时（目录
已删除或不包含计划产物），它会打印一条
`Stale active session: <slug> ...` 提示，指向 `/plan-use <slug>`，
而不是静默省略 `Active session:` 行。

`/help` 横幅同时提供键盘参考和 **All commands**，后者是
根据斜杠补全和路由器使用的相同静态描述及别名生成的本地目录。
可以在其中发现 `/plans`、`/plan-use`、`/plan-timeline` 和
`/compact`。仅用于插入内容的代理/游戏快捷方式被标记为
编辑区插入项，而非可执行命令；旧版
发布功能保持禁用，且有意不列出。

<a id="plan-artifact-read-boundary"></a><!-- translation-anchor -->

### 计划产物读取边界

在 Linux 上，计划前缀/分页/恢复捕获通过持有的目录描述符，
使用禁止跟随链接的打开方式遍历 `.agents/sessions/<slug>`。
打开的文件必须是普通的单硬链接产物；符号链接、硬链接别名和特殊
文件会在读取正文之前被拒绝。`STATE.json` 从同一份
有界捕获中规范化，CLI 活动会话指针也使用此边界；
不会在验证读取后再通过未经检查的词法路径重新打开文件。捕获会在读取后检查
文件身份、大小和时间戳，前缀仍限制为
64 KiB（分页仅增加 UTF-8 边界重叠）。

计划目录会隔离不良条目：安全行仍可选择，而 `/plans`
和选择器会将跳过的不可读/不安全会话作为部分结果予以披露。
这些保护仅适用于持久计划读取器，不适用于有意选定的
通用附件。假设宿主选定的项目根目录在捕获期间保持稳定；
这并不提供针对并发写入同一 inode 的快照隔离。

描述符遍历目前要求 Linux `/proc/self/fd`。在其他
平台或该机制不可用时，这些读取器会采取封闭失败；
要实现跨平台的计划产物功能对等，仍需要经过验证的原生读取实现。
运行时计划写入、时间线事件读取和指针
写入是独立操作，不会因这一保护而获得新的保证。

对于代理驱动的更新，优先使用 `update_plan_status` 增量编辑
`STATUS.md` 和经验记录（它会保留用户文字），仅在
创建或重写整个产物时使用 `create_plan`。工具详情请参阅
[代理与工具](agents-and-tools.zh-CN.md)。

要在 TUI 内进行引导式设置/配置，请使用：

```text
/provider
/provider add
/provider status
/provider connect codex
/provider disconnect codex
/models configure
/models set mode plan codex/gpt-5.5
/models set agent code-reviewer openai/gpt-5.5
/provider account set openai work OPENAI_WORK_KEY
/provider route set coding openai/gpt-5.5,responses,work opencode-go/kimi-k3
```

Openbuff 支持与 OpenAI 兼容的提供商、与 Anthropic 兼容的 Claude
Messages API 提供商，以及用于 ChatGPT/Codex 订阅的
原生支持的 `chatgpt-oauth` 提供商：

```json
{
  "defaultModel": "openai/gpt-5.5",
  "modes": {
    "default": "openai/gpt-5.5",
    "plan": "openai/gpt-5.5"
  },
  "agents": {
    "base2": "openai/gpt-5.5",
    "thinker": "codex/gpt-5.5"
  },
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "supportsStructuredOutputs": true,
      "compatibility": {
        "stripCacheControl": true,
        "stringifyTextContent": true,
        "supportsTools": true,
        "supportsStopSequences": false,
        "stripProviderMetadata": true
      },
      "models": ["gpt-5.5", "gpt-5.4-mini", "gpt-5.4-nano"]
    },
    "zai": {
      "type": "openai-compatible",
      "baseURL": "https://api.z.ai/api/paas/v4",
      "apiKeyEnv": "ZAI_API_KEY",
      "models": ["glm-4.6"]
    },
    "anthropic": {
      "type": "anthropic-compatible",
      "baseURL": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "models": ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"]
    },
    "codex": {
      "type": "chatgpt-oauth",
      "models": ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.1-codex"]
    },
    "local": {
      "type": "openai-compatible",
      "baseURL": "http://localhost:11434/v1",
      "models": ["qwen-coder"]
    }
  }
}
```

<a id="how-model-routing-works"></a><!-- translation-anchor -->

## 模型路由的工作方式

模型路由完全由 `openbuff.json` / `routes.json` 驱动，显式
传给某次运行的 `model` 会作为该次运行及其后代的已捕获
主模型覆盖值。它绝不会改写这些文件或模板，
除非再次提供，否则后续轮次不会继承此值。已配置的故障转移
仍然适用；无效/未配置的显式覆盖会失败，而不会
静默选择已配置的主模型。没有此覆盖时，每个代理
步骤按以下优先级解析模型：

1. `modes.default`、`modes.plan` 或 `modes.executePlan` 覆盖内置的
   根代理（分别为 `base`/`base2`、`base-plan`/`base2-plan` 和
   `base-execute-plan`/`base2-execute-plan`）。
2. 如果存在，`agents[agentId]` 覆盖子代理及其他非模式代理。
3. 如果存在，`defaultModel` 覆盖所有剩余代理。
4. 调用方显式传入的 `model` 用作最后的回退。
5. 将最终请求的模型与提供商的 `models` 匹配。
6. 如果没有任何配置，Openbuff 会以硬错误失败：`No model
configured for agent '<id>'. Run /setup or set defaultModel (or
agents['<id>']) in your openbuff.json.`

使用 `route:<id>` 选择按顺序排列的提供商和账户链。
旧版 `failoverModels` 列表仍适用于现有配置。适用条件和
禁止重放的边界请参阅[故障转移路由](configuration.zh-CN.md#failover-routing)。

代理键可以使用确切 ID（`thinker`）、已发布 ID
（`publisher/agent@1.2.3`），或不带版本/发布者的短 ID。

模型能力元数据还可以包含按语言、任务类型和代理角色
索引的实测 `quality.coding` 指标。这些指标
绝不会静默覆盖显式路由。使用
`/models recommend <language> [task-type] [agent-role]` 可选择获取
透明的推荐；未测量的模型不会参与。

提供商的 `models` 可以是列表。例如，现代 Go 预设
使用 OpenCode Console 密钥，并声明支持两种 OpenAI 风格的 API：

```json
{
  "providers": {
    "opencode-go": {
      "type": "openai-compatible",
      "baseURL": "https://opencode.ai/inference/go/openai/v1",
      "apiKeyEnv": "OPENCODE_API_KEY",
      "apis": ["chat-completions", "responses"],
      "defaultApi": "chat-completions",
      "models": ["kimi-k3", "glm-5.3", "deepseek-v4-pro"]
    },
    "opencode-go-anthropic": {
      "type": "anthropic-compatible",
      "baseURL": "https://opencode.ai/inference/go/anthropic/v1",
      "apiKeyEnv": "OPENCODE_API_KEY",
      "models": ["minimax-m3", "qwen3.8-flash"]
    }
  },
  "defaultModel": "opencode-go/kimi-k3"
}
```

对于 `chatgpt-oauth`，请先运行 `/provider connect codex`，再将流量路由到
该提供商。要断开或轮换订阅凭据，请使用
`/provider disconnect codex`，然后重新连接。

也可以是从 Openbuff 请求的模型到提供商模型的映射：

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": {
        "anthropic/claude-opus-4.7": "gpt-5.5",
        "anthropic/claude-sonnet-4.6": "gpt-5.5"
      }
    }
  }
}
```

<a id="provider-compatibility-flags"></a><!-- translation-anchor -->

## 提供商兼容性标志

严格遵循自身约束的 OpenAI 兼容 API 在接受哪些请求字段方面各不相同。
每个提供商都可以声明兼容行为：

```json
{
  "compatibility": {
    "stripCacheControl": true,
    "stringifyTextContent": true,
    "supportsTools": true,
    "supportsRequiredToolChoice": true,
    "supportsStopSequences": false,
    "stripProviderMetadata": true,
    "includeUsage": true
  }
}
```

- `stripCacheControl`：移除 Anthropic/OpenRouter 提示缓存元数据。对于 OpenAI 兼容提供商，默认为 `true`；对于 `anthropic-compatible` 提供商，默认为 `false`。`openrouter.ai` 上的 `anthropic/*` 模型始终发送这些标记，因为 OpenRouter 会将它们转发给 Anthropic。
- `stringifyTextContent`：将纯文本用户消息作为普通字符串发送。无论此设置如何，`openrouter.ai` 上的 Claude 路由都会将文本保留为有序的内容块，因此移动缓存标记不会改变序列化历史。其他兼容路由保留其配置的形式。
- `supportsTools`：对于拒绝工具模式、仅支持聊天的提供商，设为 `false`。
- `supportsRequiredToolChoice`：对于接受工具但拒绝 `tool_choice: "required"` 的提供商，设为 `false`。
- `supportsStopSequences`：仅对接受 `stop` 请求字段的 OpenAI 兼容提供商设为 `true`；否则 Openbuff 会在本地强制执行停止序列。
- `stripProviderMetadata`：省略 Codebuff/OpenRouter 特有的提供商元数据。
- `includeUsage`：标准 OpenAI 和 OpenRouter 端点默认开启此项，以便 Openbuff 请求 `stream_options.include_usage`，并在工具调用结束后保留不含 choices 的用量块。设为 `false` 可关闭。其他 OpenAI 兼容端点会省略该字段，除非显式设为 `true`，因为部分兼容服务器会拒绝它。
- `reasoningReplay`：对于要求会话历史中包含助手推理内容的 OpenAI 兼容端点，设为 `"required"`。Openbuff 会保留流式推理，并在每条助手消息上发送 `reasoning_content`。`api.ifm.ai` 会自动启用此项；设为 `"none"` 可覆盖该默认值。推理重放会增加存储的历史和输入 token。此前已丢弃推理内容的会话无法恢复原始轨迹。

<a id="model-output-degeneration"></a><!-- translation-anchor -->

## 模型输出退化

退化是指长时间代理会话中出现乱码或质量下降的模型输出：
重复的连续空白、中止或混杂的工具调用语法、失控的
重复。一个典型样本是：先有连贯文本，随后出现数百个重复的
回车符，再出现中止的工具调用标签片段（`<to`、`<tool_call`、
`<tool_c`），接着出现其他协议的片段（`<parameter name="path">...`）。
退化通常是随机的——重试该轮次往往就能消除。
如果反复发生，通常应排查下列诱因。

<a id="known-triggers-and-mitigations"></a><!-- translation-anchor -->

### 已知诱因与缓解措施

- **采样重复循环。** 贪心（temperature 为 0）或
  极高温度的解码可能陷入自我强化的重复：
  重复 token、连续空白、标签片段。重试该轮次，并避免
  在长会话中使用 temperature 0。在 OpenAI 兼容/本地端点上，将
  重复惩罚设为约 1.1（绝不要超过约 1.3），top-p 设为约 0.9–0.95，
  并考虑 min-p 0.05–0.1。将大量使用工具的长会话路由到更强的
  模型（使用 `/models` 或 `openbuff.json` 中的 `agents[agentId]`）。
- **上下文压力。** 输出质量在达到硬性上下文窗口上限之前很久就会下降
  （“上下文腐化”），而不同提供商在达到上限时的失败方式也不同：
  Anthropic 返回明确的 “prompt is too long” 400 错误，Ollama 会按
  其 `num_ctx` 默认值静默截断提示，OpenRouter 的中间截断
  转换则会静默丢弃内容。让会话长度远低于窗口上限
  （Openbuff 会自动裁剪上下文；`/usage` 显示压力），在 Ollama 上显式设置
  `num_ctx`，在 Anthropic 上压缩上下文，而不要重新发送
  完全相同的超大提示，并优先选择上下文窗口明显
  大于会话需求的模型。
- **自托管前缀/KV 缓存缺陷。** vLLM 前缀缓存（问题 #20261、#5543）
  和 SGLang 基数缓存（#4175、#46259）都有已记录的乱码输出案例——
  重复、截断或乱码 token 在禁用缓存后消失。
  没有公开证据表明输出损坏与 OpenAI
  或 Anthropic 的*托管*提示缓存有关（其已记录的问题是缓存
  未命中，属于成本问题）。如果自托管的 OpenAI 兼容端点
  输出乱码，请禁用前缀缓存（vLLM `--no-enable-prefix-caching`、
  SGLang `--disable-radix-cache`）并升级引擎。
- **量化或小型本地模型。** 即使简短演示看起来正常，
  它们在长时间工具使用循环中也会非线性地失效，而且 KV 缓存量化
  曾破坏特定架构的工具调用（Ollama 问题 #10945、
  #17347）。编码代理优先使用 Q4_K_M 或更高精度的权重量化；
  工具调用卡住时，将 KV 缓存保持为 f16；长会话使用更大模型或托管
  API；如果长时间运行后出现退化，则重启本地服务器。
- **工具调用协议混淆。** 在多种序列化方言上训练的模型有时会
  在输出中途混用它们（claude-code 问题 #49747；某些 vLLM 配置下，
  Qwen 在推理中输出工具调用 XML）。在自托管服务器上为模型使用正确的
  工具调用解析器/聊天模板；
  如果模型持续混用格式，请切换模型或提供商。
- **EOS / 停止序列处理不当。** 当服务器
  忽略停止字符串（llama.cpp 问题 #11538：多 token 停止符）或
  启用了 `ignore_eos` 时，生成会失控。避免使用 `ignore_eos`，优先使用单 token 停止
  序列，并为忽略停止字符串的端点声明 `supportsStopSequences: false`，
  以便 Openbuff 在本地强制执行停止序列。
- **max_tokens 在工具调用中途截断。** 有些服务器会将截断的
  工具调用误标为已完成（vLLM 问题 #58228，现已修复；llama.cpp 问题
  #30773）；Anthropic 文档的建议是提高
  max_tokens 后重试，绝不执行截断的 tool_use。设置充足的
  max_tokens，并将 `finish_reason: "length"` 或 `stop_reason: "max_tokens"`
  加上无效参数视为截断——重试该轮次，绝不执行
  通过猜测修补出的调用。

<a id="what-openbuff-already-does"></a><!-- translation-anchor -->

### Openbuff 已有的处理

解析器栈采取封闭失败：退化的字节绝不会变成工具调用。

- 格式错误的工具调用绝不执行：流式解析器
  （`packages/agent-runtime/src/util/stream-xml-parser.ts`）会将无效 JSON
  或缺失工具名称转为结构化解析错误，而不是调用。
- 丢弃调用不会悄无声息：解析错误——包括引发错误字节的有界
  摘录——会作为 `TOOL_CALL_ERROR` 消息持久写入会话，
  并重试该轮次，使模型能够
  纠正自身格式错误的输出，而不是重复它。
- 超过缓冲区限制仍未终止的内容会被丢弃，不会泄漏
  到可见文本流（`tool_call_buffer_exceeded`）；在流结束时仍
  未终止的调用会通过
  `tool_call_unterminated_eof` 报告给模型，使其知道调用已被丢弃，
  可以用更小的载荷重试——绝不执行，也绝不泄漏到
  可见文本流。
- 对常见 JSON 损坏进行保守修复（尾随或重复
  逗号，参见 `common/src/tools/params/utils.ts`），并且仅当传输截断
  丢失的只是容器闭合符时才恢复参数——绝不会凭空猜出
  写到一半的值。
- 工具名称的不同拼写（`tool_name` / `toolName` / `tool` / `name`）会被
  解析，而不是丢弃调用。
- 提供商报告的最大 token 截断被归类为截断，而不是模式
  错误。
- 退化样本——中止的标签片段加上重复控制
  字节——由回归测试固定验证：它们产生纯文本输出，
  执行的工具调用数为零。

<a id="when-it-happens"></a><!-- translation-anchor -->

### 发生时如何处理

- 重试该轮次；退化通常是随机的。
- 如果反复发生：将代理路由到更强的模型（`/models`），通过
  `/usage` 检查上下文压力，审查提供商的 `compatibility` 标志，
  并在本地端点上重新检查采样参数和量化。备用
  提供商请参阅 [docs/configuration.md](configuration.zh-CN.md) 中的
  `failoverModels`。

无界面提示输入支持位置文本、`-p`/`--prompt` 或 UTF-8
管道。未提供显式提示时（或唯一的位置参数为
`-` 时），`openbuff run` 最多从 stdin 读取 1,000,000 字节。空输入、格式错误的 UTF-8、
超限输入和交互式终端输入都会在打开实时
日志或 SDK 客户端之前被拒绝；`--timeout` 也会限制停滞管道的等待时间。显式提示
不会消耗 stdin，混用位置文本与 `-p` 会报错。

`openbuff run --model <provider/model>` 为本次
运行及其后代选择主模型，不更改提供商配置或代理
模板。SDK 调用方将 `model` 传给 `client.run()`。该选择
按次运行捕获，包括并行调用；继续的轮次如果未带此选项，会回到
已配置的路由。已配置的故障转移模型仍适用，无效或
未配置的 ID 会失败，而不会悄悄运行已配置的主模型。
远程 ACP 目前显式拒绝此选项，因为尚未实现按次运行的模型
协商；请改为在服务器上选择模型。

```sh
printf 'Inspect the local changes\n' | openbuff run --json --timeout 60
openbuff run -p 'Inspect the local changes' --json --model my-provider/my-model
openbuff run --continue -p 'Continue with the next task' --json
openbuff run --continue <session-id> -p 'Return the requested JSON' --output-schema result.schema.json
```

无界面运行将私有的、按项目划分的会话快照保存在 Openbuff 配置目录中的
`projects/<project-key>/headless-sessions/` 下，
与 TUI 聊天分开。会话 ID 会打印到 stderr。
`--continue [id]` 会为一个**新轮次**恢复该快照；使用 `-p` 或 stdin
提供提示。省略的模型/模式选项不会继承先前的覆盖值。
这不会启用中断工具重放：从磁盘继续时，会禁用
旧版日志重放读取器，同时保留新轮次的写入器。事务
恢复和重放保证属于独立的日志/恢复
功能。选定会话缺失、损坏、
不安全或忙碌时，会在派发给提供商之前失败，且不会
回退为新会话。协作所有者锁绝不会根据 PID 或时间戳猜测
自动回收。

快照仅所有者可访问，上限为 64 MiB，不会静默裁剪会话记录。
新运行发生存储故障时，会警告结果将无法继续；
继续的轮次若保存失败，则返回非零结果。此存储的
经验证的目录描述符边界目前要求 Linux
`/proc/self/fd`；不受支持的宿主仍可运行新提示，但没有持久
无界面存储，而继续操作会采取封闭失败。现有的用户所有配置
父目录必须保持稳定；租约不会排除任意同用户编辑器的访问。

`--output-schema <file>` 捕获显式指定的普通 UTF-8 JSON Schema 文件
（draft-7，`type: "object"`，至多 64 KiB）。不受支持的模式引用、
格式错误的输入和不安全的文件别名会在日志/提供商
准入前被拒绝。根报告工具验证结果，不改变
子级模式或工具权限。不带 `--json` 时，stdout 仅包含
经验证的最终 JSON，不含中间文字；带 `--json` 时，流式 SDK 事件
之后会有一个显式的 `result` 事件。运行缓慢时，稀疏事件
也会及时刷新。每请求的 `usage` 事件将缺失计数保留为未知，而不是
零。每请求的流式 `usage` 还包含 `costStatus`（`observed`、
`estimated`、`unknown` 或 `subscription`）、可选的可含小数的 `costCents`，以及
成本未知的原因。即使请求的提供商元数据被剥离，
配置的美元 token 定价仍可工作。缺失/格式错误的计数、未定价的正值
组成部分，以及缺失或非美元币种都不会变成零成本估计；显式的
零费率/零成本观测仍予以区分。旧版结束/会话
字段中的总额是已知小计，不能证明未定价请求免费。
Anthropic 兼容路由将缓存读取和写入规范化为互不重叠的
类别；正值缓存写入仅在
`cacheWriteInputPerMillionTokens` 可用时计价。精确匹配标准
OpenAI/Anthropic/OpenRouter 的模型可以从仓库内的 models.dev 快照获取离线估计和上下文
窗口；自定义、未知或采用分级定价的
路由仍为未知。运行时不会获取模型目录。当顶层
`spending` 选择有限策略时，独立且仅所有者可访问的授权机制会在派发给提供商前
为每次根/后代/重试尝试预留额度，并在
重启后保留；严格、显式降级估算和不限额行为
记录在[配置](configuration.zh-CN.md#provider-request-spending-admission)中。
用量遥测本身绝不会授予或退还准入额度。

提供商就绪检查与 TUI 使用相同的路由/凭据检查器和消息，
包括显式模型选择。

<a id="local-usage-observations"></a><!-- translation-anchor -->

## 本地用量观测

`/usage` 报告此 CLI 进程中当前会话观测到的请求事件，
包括后代运行/模型归属、
输入/输出/缓存读取/缓存写入 token 计数、已知的可含小数的成本
小计、未知成本原因以及最后的提示构建上下文快照。它
在本地运行，不联系提供商。缺失计数仍标为不完整，
订阅用量单独列出，对于不报告缓存写入计数的适配器，
该计数仍为不完整。存储保留 100 条明细，显示
最新 20 条；累计观测总数和省略行数仍保留。仅
保留最近八个进程本地会话。不会重建已恢复会话或
未产生用量事件的提供商失败情况；这既不是
提供商账单，本身也不是持久支出上限的授权依据。有限的
`spending` 策略状态来自独立的请求准入记录；`/usage`
不会重建、修改该记录，也不会对其授予权限。

<a id="local-semantic-search"></a><!-- translation-anchor -->

## 本地语义搜索

向量搜索根据文件嵌入向量与查询的相似度对文件排序，
再将此排序与关键词匹配融合。当查询
描述的是行为，而未使用源码中的确切标识符时，它可能有所帮助。
此功能仍为可选：向量被禁用或正在构建时，关键词搜索仍可用。
“Stale · refreshing” 表示在构建新快照时仍提供上次成功的
索引；“ready” 表示该次刷新已完成。

若希望使用比 Nomic Embed Text v1.5 更强的现代本地替代模型，请使用
[Qwen3-Embedding 0.6B](https://ollama.com/library/qwen3-embedding:0.6b)。
其[模型文档](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)
涵盖多语言和代码检索。更大的 4B/8B 变体以更多
内存和 CPU/GPU 工作量换取质量。0.6B 模型在
参考 CPU 机器上使用约 1.4 GB 内存；一次小规模预热查询探测约耗时 168 ms。
这是延迟探测，不是针对整个仓库的质量基准测试。

在本地运行 Ollama，拉取模型，并将以下声明加入提供商
配置（或其对应的 provider/indexing 配置片段）：

```sh
ollama serve
# In another terminal:
ollama pull qwen3-embedding:0.6b
```

```json
{
  "providers": {
    "local-embeddings": {
      "type": "openai-compatible",
      "baseURL": "http://127.0.0.1:11434/v1",
      "models": ["qwen3-embedding:0.6b"]
    }
  },
  "indexing": {
    "semantic": {
      "enabled": true,
      "model": "local-embeddings/qwen3-embedding:0.6b"
    }
  }
}
```

更改索引配置后，请重启 CLI。`/index` 报告向量
状态；`/index explain <query>` 显示排序来源。即使单次查询很快，
大型仓库的首次 CPU 索引构建也可能耗时数小时。
回环地址的嵌入端点使用小型串行批次，以避免 HTTP 超时。
索引在首批完成后保存进度，之后每新增 64 个向量再保存一次，
因此中断的构建可以在模型和源内容不变时恢复。

要在交互式终端之外预热已配置的索引，请从 Openbuff 检出目录中运行
`bun scripts/warm-index.ts /path/to/project`。它使用
目标项目的提供商配置，并在构建期间保留关键词回退。
上述 Ollama 配置不需要云 API 密钥。

<a id="smoke-test"></a><!-- translation-anchor -->

## 冒烟测试

配置提供商并导出其 API 密钥后：

```bash
bun run smoke:openbuff
```
