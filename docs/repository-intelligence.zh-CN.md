<!-- translation-source: docs/repository-intelligence.md; sha256: 6811d48a2ec530792a05fbfb254f1b303298af95b4bd3517995e0752c8dbb8e1 -->
<a id="repository-intelligence-and-durable-records"></a><!-- translation-anchor -->

# 仓库智能与持久化记录

[English](repository-intelligence.md) | 简体中文

宿主在每个已注册参与者执行前，为其准备源发现、记忆知识、适用规程
和验证证据。提示词智能体在首次模型请求及请求重建后
接收该上下文包；程序化智能体通过 `agentState.repositoryContext` 接收。
经过认证的受监督子参与者使用同一个宿主编译器，并带有各自的角色和任务 ID。
转录继承与这一交付机制相互独立。上下文准备有
三秒的期限；本地发现最多可用 2.5 秒，将
剩余预算留给知识和验证证据。

<a id="boundaries"></a><!-- translation-anchor -->

## 边界

- `common/src/types/contracts/repository-intelligence.ts` 定义带版本的
  上下文请求和上下文包。SDK 编译器位于
  `sdk/src/services/repository-intelligence.ts`。
- `packages/indexer/src/source-index.ts` 为 CLI、SDK 和 MCP 选择同一个源索引引擎。
  未绑定的原生工作区通过 `openbuff-intelligence` 使用本地协议 v2 和
  `openbuff-intelligence-core`。绑定状态为 `native-active` 时由 `openbuff-native`
  发布，`ts-active` 保留注册的 TypeScript 写入者。静默过渡期间禁止写入。
  若写入响应丢失，应通过操作 ID 确认结果。
- Rust 管理原生监视、SQLite FTS5 倒排索引、依赖图、向量和排序。TypeScript
  管理源访问、提供商调用、提示词组装和规范记忆。`packages/indexer/src/storage-port.ts`
  为嵌入式 Bun SQLite 和可移植 Node 安装保留 v1 存储。
- 知识、规程和执行权限保留各自独立的契约。
  发现提示和旧事实不授予权限，也不满足先读
  后改能力的要求。当前的执行和变更门禁仍然适用。

<a id="source-lifecycle"></a><!-- translation-anchor -->

## 源生命周期

仓库身份和工作树身份分别持久化。Git 工作树
通过公共 Git 目录共享不可变对象，而可变
代次和日志以工作树为作用域。原生存储使用从
该存储位置派生的稳定键；升级可执行文件字节不会改变存储
身份。非 Git 项目使用其自身的持久化身份。

代次引用不可变、按内容寻址的文件/解析/图/倒排记录，
并以原子方式发布。更新维护变更文件的关系和词法
倒排记录，而不重写单体式解析/索引 JSON。持久化变更
日志跟踪变更路径和缺口。保留机制在发布/CAS 所有权控制下，保留当前头、
被引用对象和固定代次。
对账在发布前将文件内容和解析结果暂存到私有磁盘存储中。有界的持久解析工作器复用
增量语法树；独立的只读 WAL 连接通过按所有者公平调度的队列提供快照读取。
权限宿主在提交栅栏处重新检查纪元和写入者票据。

对账期间可以查询最后一个有效的发现代次。在
离线变更和监视器缺口完成对账前，它会被标记为未验证。
已知脏路径即使大小和时间戳都匹配，也会重新计算哈希。`waitUntilReady`
允许使用缓存的发现；需要已对账源的调用方使用
`waitUntilReconciled`（或显式对账选项）。Linux 监视将描述符与路径的双向映射绑定到
目录身份，因此重命名目录并重新创建旧路径后，两处订阅仍然有效。覆盖丢失会记录缺口并
触发对账。隔离恢复会清除受影响工作树的查询投影，直到源重建成功；后续代次 ID 超过
所有保留的 ID，包括已隔离代次和已提交操作。

原生 `query_current` 将策略对账屏障、查询和关注文件查找绑定到同一个捕获的快照。
请求期限或取消通过限定作用域的 `targetRequestId` 生效，保留并发调用方和共享连接。
变更响应丢失时仍需通过操作 ID 确认结果。

`/index status` 显示选定的后端。`maxFiles` 限制可索引的文件数量。
监视范围有缺口时，即使所有文件均已索引，也无法确认新鲜度。SDK 工具和 MCP
只公开计数，隐藏跳过的前缀和未覆盖的根目录名称。用 `/index explain <query>`
检查匹配证据，用 `/index rebuild` 对账。需要恢复时，先查看 `/index recover`，
再在同一聊天中用 `/index recover --apply <receipt>` 提交一次性回执。

`/index scip` 可运行已安装、受信任且受支持的编译器工具。原生提交有数量限制，
并绑定当前源摘要与代次。SDK 运行通过 `SourceIndex.attachProducerHost` 附加各自的
生产者宿主：已安装的语言服务器使用 SDK 原生 LSP 执行准入和受约束的文档读取。
变更立即使待处理工作失效；`submitPrecise` 拒绝过时代次，运行清理仅分离该次运行的
生产者。工具缺失或执行被拒绝时，仍明确报告结构覆盖。语言感知的导入解析覆盖全部
14 种受支持语言；未解析、歧义或外部依赖会在图查询中公开 `unknownClosure`。
每个获准的生产者都会推进检索代次。依赖变更会使相关引用失效。词法和图搜索可离线运行。
配置嵌入服务并启用语义索引后，查询和符合条件的
源元数据可能发送给选定的提供商。嵌入式索引还可能发送源代码样本。
记忆嵌入有单独的设置，可能发送符合条件的文本。

<a id="knowledge-and-archive-lifecycle"></a><!-- translation-anchor -->

## 知识与归档生命周期

普通参与者只能检索活跃记录。对于支持可见性修订号的仓库，宿主在发送请求和重试前
重新检查修订号。修订号变化时刷新记忆，检查失败时不发送召回内容。遗忘无法撤回
已发送的内容。终止事件在同一事务中将提取任务加入队列。仅读取文件或确认编辑
不会获得任务成功分数。

规范事件仍是重建和审计的来源。模式 8 在模式 7 持续维护的知识投影与不可变原始工具文本引用的基础上，
新增六个规范记忆层（`working`、`episodic`、`semantic`、`procedural`、`user`、`metacognitive`）、
支持毒性任务隔离的事务化回合后提取发件箱（`memory_extraction_outbox`）、隐私隔离的项目级与
`user-global` 偏好（`memory_preferences`），以及带经验贝叶斯 `±10%` 上限的策略自适应
（`memory_strategy_outcomes`）。索引文本候选项和依赖
有效性仍然与归档完整程度分离。事件尾部准入不再决定旧的固定事实是否
可检索。可选语义检索会遍历符合条件的语料库，
而非只考虑近期前缀。

六层生命周期变更持久化规范事件，并以事务方式更新活跃检索。纠正、取代、过期、退役
和遗忘会撤回旧声明，重新打开存储和重建投影后仍然有效。独立记录具有不依赖生成投影
的持久存储。部分验证或已变化的支持证据保留针对选择器的重读义务。私有用户全局偏好
修订号在跨项目和重启后使检索缓存失效，无需将偏好值复制到项目数据库；全局状态
不可读时不提供检索内容。

宿主提示词组装将上下文划分为独立的 `user`、`working`、`claim` 和 `procedure` 分带
（`RepositoryContextPacket.bands`），并在输出 `sourceBriefing` 时避免与 `MEMORY_V2_CONTEXT`
中已交付的声明重复。超出有界简报上限时会记录 `packet:overflow` 与 `overflowCount`。

当前生产者为 `current-knowledge-2`，带有经过检查的序列游标和
游标事件身份。回填按每页 250 个事件进行。已识别的 producer-1
投影会重建派生知识，以修复旧的选择器出现项
冲突；未知生产者采用失败即拒绝策略。

上下文编译器为有界源选择器作证，并区分已变化、
缺失和不可用的证据。不相关的工作区修订版本变化不会
使依赖仍然匹配的源事实失效。当前工作树状态
断言和广域验证回执保留更严格的有效性要求。

精确合并跨任务融合兼容的发现，同时保留
源证据、验证信息、使用计数器、固定状态和冲突依赖。
语义合并产生关联源的未验证候选观测，
保留源观测的活跃状态，且不激活可执行策略。
分歧不能静默替换一项声明。暂存的失败仍可检查
和重试。

显式成功的原生 `record_decision` 结果会在实际
本地处理器完成的边界、UI 交付之前捕获，使用已注册的
参与者/操作/任务身份。受监督的子参与者通过经过认证的
宿主桥接报告。记录的事实、决策和约束在其
支持证据检查通过之前仍为**未验证**；它们可以作为适用的
未验证上下文被检索，而不会将处理器时间戳或模型断言提升为已验证依据。
失败或未确认的主捕获不能撤回其他声明，也不能
发布依赖它的引用。由宿主选择的记忆权限来源按运行捕获，
并在执行前为每个参与者独立解析，因此 V2 检索缺失或失败时，
不会静默注入 V1 影子数据。可变的程序化状态
不能覆盖已捕获的来源选择。

终态记忆元数据有独立且有界的清理等待：取消
会选定已取消状态，但不会放弃将其持久化。未确认的
终态批次保留可重放的 `finishing` 决策；新进程
对账保留其事件身份和幂等性。可选
合并在终态赋值提交之后进行。这些是
元数据/恢复保证，不是新的有效工作超时，也不是
对不确定效果的自动重新执行。在有界记忆
区内，提示词打包将完整的排序声明和理由放在大量支持摘录之前。
关于操作人员批准的维护提案，参见[只读知识与记忆智能体](agents-and-tools.zh-CN.md#read-only-knowledge-and-memory-agents)；
智能体审查不是经过认证的验证回执。

转录快照包含指向共享消息身份和正文的不可变有序引用。
FTS 使用外部内容。追加快照时存储新的
正文和引用，而非将整个转录复制到多个
表中。快照身份包含经过检查的清单；仅有时间戳
并不足够。搜索保留源所有权和出现项身份。归档加载失败
或仅部分成功时会返回降级状态，而不是成功的空结果。

<a id="procedures-and-validation"></a><!-- translation-anchor -->

## 规程与验证

提示词渲染和确定性门禁共享针对
仓库、执行角色、已知路径、状态和到期时间的适用性过滤。终端触发器
使用现有的执行效果分类器。针对 committer 派生的规则
属于发起派生的参与者；提交规则在提交操作时检查。
成功验证不会停用其他方面仍活跃的规则。选中的
指令会将其先决条件和条件一起保留；预算较小时，
可以包含完整引用，而非不完整的命令式指令。作用域
路径支持有界的路径段通配符、递归 `**`、字符类和
逗号花括号（例如 `src/**/*.{ts,tsx}`）。不受支持的作用域语法会被
排除，并附带降级宿主上下文原因 `procedure-scope-unsupported`，
而不会静默当作全局规程。未知任务关注范围仍会明确标识；
这既不推断任意 shell 命令的路径，也不证明特定操作的关注范围。

记忆反馈是特定于源的效率遥测，而不是事实质量
判断。只有实际打包进模型请求的完整观测记录
才符合条件。已完成且经过认证的原生读取记录其精确来源、
摘要/范围，以及读取是否未变化、是否为必要刷新，或状态未知。
读取另一个文件、遇到变化的字节、满足重读要求，
或裁剪记录，都不能惩罚不相关的记忆。仅有旧版聚合
`full` 计数不会带来任何“被忽略”的计分。仅注入的规程渲染
绝不虚构门禁触发计数器。

两个内置的警告模式规则要求在派生
`git-committer` 之前以及直接 `git push` 之前完成验证。它们接受
30 分钟内的 `ci-local` 或 `package-checks` 回执。派生先决条件属于
调用方；没有额外的内置直接提交触发器。宿主
捕获的门禁模式通过运行时契约传递给受监督的子参与者。

`sdk/src/services/validation-receipts.ts` 围绕可信的原生
终端/钩子执行签发回执。配方必须解析为已识别的检查；echo/空操作
脚本、被抑制的失败和不透明包装器不能证明成功。回执
绑定生产参与者/根任务、命令、源代码/配置清单、
锁文件、捕获的环境，以及所用可执行文件/包的依赖闭包。
消费方在复用前重新证明该闭包。工具包文件全部进行哈希，
配合高分辨率摘要缓存，不会递归监视不相关的
安装。准备过程可中止，最长三秒，并受文件/字节/
工作量边界限制；存在不确定性时不产生可用回执。

对于实际使用的工具名，捕获的原生 PATH 和包运行器的 `.bin` 解析
都会被绑定。回执在该次运行期间保留于宿主注册表，
并在清理时清除。

分开的必需检查只有在依赖匹配时才会合并，并保留
最早的完成时间戳。成功的原生钩子结果可将这些
检查提供给子参与者门禁。自定义/MCP/覆盖输出不能冒充原生
验证回执。回执复用不授予执行批准。

当前配方解析器覆盖已识别的 JavaScript 包/编译器/测试
命令。不受支持或不透明的配方需要走其常规验证路径；
它们不会静默产生广域 CI 证据。保守的依赖扫描
排除常规 `.openbuff` 状态和生成输出，但可能包含
放置在源输入之间的自定义运行时输出。

<a id="configuration-and-packaging"></a><!-- translation-anchor -->

## 配置与打包

CLI 候选构建为 Linux 和 macOS 的 x64、arm64，以及 Windows x64 打包 Rust v2
边车程序；Windows 使用原生命名管道传输。CLI 还构建两个旧版 macOS 变体。
Linux arm64 候选冒烟测试使用 QEMU；认证需要另行进行原生 arm64 运行。
每份 `repository-intelligence-manifest.json` 记录目标、后端、协议、可执行文件与
SHA-256。受信任的宿主可将
`OPENBUFF_INTELLIGENCE_BINARY` 设置为可执行文件的绝对路径。请求失败时继续使用
选定的发布者。重新打开工作区时重新检查权限。

生产 SDK 构建要求 `OPENBUFF_SDK_NATIVE_MODE=production`，以及指向绝对路径的
`OPENBUFF_SDK_NATIVE_ASSETS_DIR`，其中恰好包含 `linux-x64`、`linux-arm64`、
`darwin-x64`、`darwin-arm64` 和 `win32-x64` 目录，每个目录都有其清单和目标可执行文件。
这些文件随包发布到 `dist/native/<target>/` 下。ESM 与 CommonJS 从已安装的包位置解析，
验证所选清单、校验和及可执行文件头。源码/宿主构建保留同级边车程序；宿主模式可通过
`OPENBUFF_SDK_INTELLIGENCE_BINARY` 选择构建输入。

生产晋级使用已提交版本号的候选包，不重新构建。调度 `cli-release-build.yml` 时传入
`binary-name=openbuff`、`new-version`、`checkout-ref` 和 `qualification-mode=candidate`，
或调度 `sdk-release.yml` 并传入 `mode=candidate`、`release_commit` 和 `release_version`。
随后在同一精确提交上调度 `repository-intelligence-qualification.yml`，传入 `product`、
`release_commit`、`release_version`、`candidate_run_id`、`signed_evidence_run_id` 和
`signed_evidence_artifact`（默认为 `repository-intelligence-signed-evidence`）。该流程在
各原生平台上运行解压后的候选包契约，包括 CLI 的旧版变体，并使用原始、独立签名的
`bench.json`、`train.json` 和 `paired.json`。

受保护的 `repository-intelligence-qualification` 环境提供 `INTELLIGENCE_BROKER_PUBLIC_KEY`
和 `INTELLIGENCE_BROKER_PRIVATE_KEY`。签名发布清单绑定仓库、候选/认证运行、产品/版本、
提交、源树、工作树变更摘要、证据/制品哈希和打包二进制身份。通过 `cli-release-prod.yml`
或带 `mode=promote` 的 `sdk-release.yml` 晋级时，传入 `release_commit`、`release_version`
和 `qualification_run_id`。其生产环境提供独立的 `INTELLIGENCE_BROKER_PUBLIC_KEY`；
晋级在发布前重新运行完整门禁并验证制品绑定。认证流程本身不调用提供商；真实配对
证据必须事先存在。

SDK 用户可以传入 `repositoryIntelligence: false` 来禁用自动上下文包，
也可以传入为其本地/虚拟源提供 `query` 的源适配器，或提供
`projectFiles` 用于不可变的虚拟发现。`indexing.enabled: false` 禁用
默认本地源索引。记忆注入继续遵循
现有的 Memory V2 权限来源配置；启用源上下文本身不会
启用规范知识注入。

<a id="migration-and-recovery"></a><!-- translation-anchor -->

## 迁移与恢复

旧版源 JSON 是迁移输入，会予以保留。新代次使用
规范化存储。知识生产者升级从规范事件重建派生投影，
并使用可恢复检查点。归档 v4/v5 升级在移除
旧版重复数据之前，验证规范化清单、消息成员关系和正文引用；
损坏的暂存迁移会保持降级状态，并保留其
可恢复数据。

归档保留默认采用滚动 30 天、500 个快照以及 32 MiB 的
聚合逻辑归档/原始载荷上限；宿主可在打开存储时选择其他策略，
或显式选择无上限的 `keep-until-delete`。路线图中的 4 MiB 信封是
夹具输入，而非产品默认值。显式固定会保护其完整正文
闭包；受保护数据溢出时会原子性拒绝。源运行/调用截止点防止旧
信封使已过期或被逐出的原文复活，当前运行记录
也不豁免。必需的截止点元数据也计入容量；元数据容量耗尽时，
可能需要操作人员处理，而不会静默丢弃这些截止点。

`recall_context` 接受精确的 `toolCallId`，或类型化
`message: { role,
messageId }` 及其 `sourceRunId`，还可指定可选的 `expectedSha256` 以及
UTF-8 `offsetBytes`/`maxBytes` 分页（默认 16 KiB，最大 64 KiB）。用户和
助手正文只包含可见文本，不含推理、工具参数或
附件。返回的偏移量绝不会拆分一个码点。正文哈希覆盖完整的
被回忆 UTF-8 文本，而非序列化消息 JSON。新引用区分
原文、摘录和指针；旧版完整程度仍为未知。歧义、过期、
缺失和损坏结果均有明确表示。宿主查找绑定参与者/任务，
在有受保护的归档契约之前，不向严格的仅项目读取者提供。
经过净化的原文在仅引用的聊天发布之前提交；存储未经确认时，
采用有界内联回退，并明确披露截止点。
CLI 保留规范转录消息，同时渲染可分页/虚拟化
窗口；选定会话缺失/损坏时会阻止发送，并提供重试/取消。
在活跃的 Base2 规划器模式中，已稳定的可见转录批次追加到
同一个规范化归档中；它们不是压缩输入，也不是仅供提供商使用的
临时区域。热转录批次有独立上限，不会挤占
压缩/逐出槽位。限定范围的自动恢复使用来自
已验证原文的匹配 UTF-8 偏移量；被裁剪的摘录绝不能证明字节位置。
归档条目和恢复的片段不授权重放或工具效果。

SQLite 已分配页、WAL/FTS 开销和逻辑载荷分别
报告。迁移释放可复用的 SQLite 页，但不会自动运行
`VACUUM`，也不会立即缩小已分配的文件大小。

如需回滚规范记忆，请先停止写入者并保留一致的 SQLite
备份（包括 WAL 状态），再使用较旧的二进制文件。派生源缓存
可以重建；规范事件、转录和操作人员策略不能
视为可丢弃缓存。迁移和恢复测试使用一次性存储，
绝不对操作人员的在线记忆数据库运行。

旧版二进制文件拒绝较新的 SQLite 模式。回滚时使用升级前备份（`/memory backup --apply`）或
`/memory restore <project-relative-backup-path> --apply`（在原子替换前验证 `PRAGMA quick_check`、
模式兼容性与序列连续性），或兼容的较新二进制文件提供的规范导出；绝不要降低
`user_version` 来绕过兼容性检查。逻辑遗忘（`/memory forget`）会立即从活跃参与者检索中隐藏记录，
而规范审计历史（`/memory history`）、归档和备份遵循各自的保留策略。其他操作员子命令包括
`/memory verify`、`/memory preferences`、`/memory strategies` 和 `/index recover`。

`sdk/src/provider-config.ts` 中的共享设置（`intelligence` 块）可配置后端选择（默认 `auto`，
`embedded` 与 `rust-sqlite` 都需要显式 `authorizedMigration: true`）、`watchBudget`、`reranker`、记忆
`retention`（`archiveDays: 30`、`maxSnapshots: 500`、`maxLogicalBytes: 33554432`）、
`strategyAdaptation`（`enabled: false`、`maxRankDelta: 0.1`）以及仅限本地的 `diagnostics`
（`telemetryOptIn: false`）。

<a id="validation-and-measurements"></a><!-- translation-anchor -->

## 验证与测量

当前修复的重点回归测试路径：

- 监视身份与隔离：`rust/crates/openbuff-intelligence-core/tests/watch_recovery.rs` 和 `rust/crates/openbuff-intelligence-core/src/publication.rs`。
- 策略/工作树快照与取消：`packages/indexer/src/source-index-concurrency.test.ts`、`packages/indexer/src/repository-service-deadline.test.ts` 和 `sdk/src/__tests__/query-index-worktree.test.ts`。
- 暂存、读取器与权限栅栏：`rust/crates/openbuff-intelligence-core/src/runtime/tests.rs` 和 `rust/crates/openbuff-native/tests/intelligence-runtime.rs`。
- 语言图与生产者：`rust/crates/openbuff-intelligence-core/tests/language_graph.rs`、`packages/indexer/src/__tests__/live-producers.test.ts` 和 `sdk/src/__tests__/live-producer-host.test.ts`（可用时包括已安装的 clangd）。
- 记忆生命周期与打包：`cli/src/services/memory-v2/__tests__/memory-lifecycle-regressions.test.ts`、`sdk/src/__tests__/native-packaging.test.ts` 和 `evals/repository-intelligence/__tests__/release-qualification.test.ts`。

以上描述已实现的行为和重点回归覆盖。最终构建与认证仍在进行中；本次文档更新
不证明外部平台运行或真实提供商调用已完成。

从仓库根目录使用显式 `./` 路径运行，避免 Bun 同时选择
证据目录中的历史源副本：

```sh
cargo test --manifest-path rust/Cargo.toml --workspace --locked
bun --no-env-file test --isolate ./packages/indexer/src/durable-index-store.test.ts ./packages/indexer/src/repository-service-client.test.ts
bun --no-env-file test --isolate ./sdk/src/__tests__/repository-intelligence-knowledge.test.ts ./sdk/src/__tests__/validation-receipts.test.ts
(cd cli && bun test --preload ./scripts/preload-opentui.ts --isolate ./src/services/memory-v2/__tests__ ./src/commands/__tests__/memory-command.test.ts)
cargo build --manifest-path rust/Cargo.toml --release --locked -p openbuff-intelligence -p openbuff-native
(cd sdk && bun run build)
export CODEBUFF_WASM_DIR="$PWD/sdk/dist/wasm"
export OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE=1
out=$(mktemp -d)
(cd evals && bun run intelligence:train --dir "$out")
bun --cwd=evals run intelligence:contracts --dir "$out"
bun --cwd=evals run intelligence:bench --profile dev --dir "$out"
bun --cwd=evals run intelligence:gate --dir "$out" --commit "$(git rev-parse HEAD)" --kinds contracts,bench,train
```

`intelligence:contracts` 在临时环境中运行 `reproductions.test.ts` 中的复现用例。
回执记录 `manifest.json` 的摘要和每个已列出问题的断言数。即使指定 `--contracts-only`，
门禁仍会核对这份清单。清单变更后请重新生成回执。跳过复现用例或使用
`--skip-subprocess-suite` 运行都无法通过这项检查。

请使用受支持的原生宿主，测量期间保持源文件和解析器资源不变。这组命令仅检查开发证据。
发布认证尚未完成。认证要求 `--profile qualification`、独立测量、已评分的留出语料、
各平台安装验证和已签名的真实编码结果。只有在预算获批并提供 `--opt-in`、`--corpus-dir`
和 `--broker-config` 后才可运行 `intelligence:paired`。完整门禁要求通过独立来源提供
`--broker-public-key`。离线夹具和导入的尝试记录不能用于发布认证。

进行实测时，请将私有输入和输出目录放在检出目录之外。请通过独立渠道获取 SPKI PEM
格式的 Ed25519 公钥，并将其保存在结果目录之外。收集证据前请固定源代码版本、工作树
变更摘要和原生二进制文件。在 `evals/` 下使用已批准的文件路径和新的输出目录运行以下命令。

```sh
bun --cwd=evals run intelligence:train --dir "$out" --development-data "$development" --broker-public-key "$key"
bun --cwd=evals run intelligence:bench --dir "$out" --profile qualification --training-bundle "$out/train.json" --broker-public-key "$key" --holdout "$holdout"
```

仓库结构图也可以通过 `scripts/structural-map-native.ts`（由 `scripts/build-structural-map.ts` 调用）直接查询原生引擎，而无需发布嵌入式图。

开发数据文件包含 `train-development.ts` 定义的已签名 `measured-development-v1` 观测记录。
实测训练禁止使用 `--export-weights`。代理配置中的 `trainingBundle` 需指向生成的
`train.json` 的绝对路径，`policies` 也必须与训练结果一致。门禁会重算训练结果，并核对
已签名试验使用的原生二进制文件、工作进程、排序模型和策略。SDK 计时基线采用固定排序。
独立的重排序对比和原生试验组采用训练得到的权重。

私有 `--holdout` JSON 包含 `corpora` 以及对 `bench-holdout.ts` 中
`JSON.stringify(holdoutReview(revision, corpora))` 所作签名的 base64 编码。
按基准测试顺序为每个完整语料集提供至少 100 个互不重复的问题，附带源文件摘要、
分级标注的相对路径和从 1 开始且包含两端的行号范围。两个 Openbuff 问题集使用相同的源文件
摘要，问题必须互不重复。文件数量受限的测试沿用完整多语言语料集的全部标注。报告保留
已签名的哈希值、相关性等级和行号范围。排序分数衡量文件相关性。每个工作进程都会根据
已索引的源文件核对行号范围。测量混合检索时，将 `OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256`
设为本地已安装的 `qwen3-embedding:0.6b` 模型的摘要。执行完整门禁时，请将所有平台的
契约结果包与训练、基准测试和配对试验结果包一起作为显式文件参数传入。

已安装的 CLI 支持 `--smoke-intelligence`，它会创建一个
一次性项目，演练打包后的解析/查询/发布，并检查
声明的原生后端是否确实被采用。请先运行 `--help`。

`OPENBUFF_KNOWLEDGE_EVIDENCE_PATH=/absolute/report.json` 捕获真实的重新打开
SQLite/全新 SDK 参与者夹具：首次执行前的有用知识、参与者
隔离、源证明读取、耗时、网络尝试和终端
工具启动。索引工作量计数测量与实现
状态一起存放在 `.agents/sessions/index-records-architecture-20261114/`。

这些夹具确立了交付与复用契约。它们并不证明
Rust 带来了加速、真实模型所需的架构推理有所减少，或覆盖
所有项目规模的延迟表现。应将这些主张与确定性工作量计数分开，
并在固定提供商/任务设置下报告成对模型评估。
