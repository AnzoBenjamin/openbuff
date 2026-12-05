<!-- translation-source: docs/deterministic-edit-system.md; sha256: c83f0d3d431cfedc5c4668f9aa6cbcf2c5922e61435f2c9c70640f0c5c0fecfc -->
<a id="deterministic-edit-system"></a><!-- translation-anchor -->

# 确定性编辑系统

[English](deterministic-edit-system.md) | 简体中文

本文档记录确定性运行框架工具的使用指导；在智能体提示词推荐这些工具之前，应确保它们始终已注册。

<a id="search-before-editing"></a><!-- translation-anchor -->

## 编辑前先搜索

当你需要获取内容匹配 ripgrep 模式的唯一文件集合，而不希望输出所有匹配行时，请使用 `find_files_matching_content`。这适用于重构规划及后续的定向读取：

```json
{
  "pattern": "handleCodeSearch",
  "cwd": "packages/agent-runtime/src",
  "groupBySymbol": true
}
```

需要匹配行及其周边上下文时，优先使用 `code_search`。如果下一步是对文件路径去重并读取或编辑这些文件，则优先使用 `find_files_matching_content`。该工具在内部将 ripgrep 输出流式汇入有界、去重的文件集合，因此大规模搜索无需将完整 stdout 载荷保存在内存中；未来的客户端协议可以逐步公开这些内部进度更新。

两个搜索工具都接受以单个字符串或 argv
数组形式提供的安全 ripgrep 标志，例如 `"-t ts -g src/**"` 或 `["-t", "ts", "-g",
"src/**"]`。如果整个字符串意外多包了一层引号，会先修复，
然后仍应用常规的严格允许列表。内部已启用
行号；冗余的 `-n`/`--line-number` 输入会作为无害的
空操作丢弃，而改变输出或产生实际影响的标志仍会被拒绝。

<a id="background-jobs-at-turn-boundaries"></a><!-- translation-anchor -->

## 轮次边界处的后台任务

`run_terminal_command` 在设置 `process_type: "BACKGROUND"` 时会将正在运行的任务注册到统一的 `JobRegistry`（位于 `common` 包中）。该注册表是每个后台任务的唯一事实来源，涵盖 shell 进程（`kind: 'process'`）和后台智能体（`kind: 'agent'`），它们由同一个生命周期状态机驱动（`queued -> running -> stopping -> {completed | error | stopped | lost | cancelled}`）。`end_turn` 会显示所有仍在运行的任务 ID，避免智能体在不同轮次之间悄无声息地遗留开发服务器、监听器或日志跟踪进程。适当时，在结束之前使用 `check_job`、`read_logs` 或 `kill_job` 检查或停止它们。实时任务状态和输出通过增量的 `job_update` 事件流式发送到 CLI，因此用户无需智能体轮询即可看到进度。

<a id="staged-read-before-edit-enforcement"></a><!-- translation-anchor -->

## 分阶段的先读后编辑强制约束

随附的根智能体/编辑智能体将 `edit_transaction` 作为唯一
对模型可见的项目变更接口。其编辑变体涵盖定向文本、
范围、符号、补丁、结构化操作和文件生命周期更改。
独立编辑处理程序仍保持注册，用于兼容已持久化的调用及外部
调用。所有活动的变更
路径都参与相同的分阶段先读后编辑策略。
在严格模式编辑流程下，运行时要求每个涉及的路径都具备近期的 `read_files`
授权，才会接受编辑。

原始 UTF-8 字节与显示文本具有不同的身份。观测文本
使用 LF，且排除开头的 UTF-8 BOM；局部拼接会保留无关的
原始字节，包括混合行终止符、后续位置的 U+FEFF 和 Unicode 标量值。
无效 UTF-8 和未配对代理项会被拒绝。新的 v4 能力令牌同时绑定
观测内容及其原始字节基准。历史 v3 仍可解析，
但不提供新的原始字节编辑权限。原始字节发生偏移后，整文件基准不能重新定位。
限定范围的基准只有在完整、有界搜索后找到唯一且未更改的原始字节切片时
才可重新定位；重复范围或超出预算都会导致拒绝。

准备好的变更带有规范化的 `expectedHash` 和独立的精确
`expectedRawHash` 防护条件。SDK 会在暂存之前再次检查原始字节前像，
并保留条件提交及现有的回执/回滚语义。有界
Node 读取器使用自有的结果缓冲区及固定大小的文件描述符读取块，扫描至
EOF 而不保留被丢弃的行，并持续传递取消直到实际
关闭。请求内容的完整性与已知的 EOF/哈希元数据是分开的；
即使 EOF 扫描已知总量，不完整的选定行也不会授予权限。

读取授权分为三个层级，混淆它们是
“我已经读过这个文件，为什么编辑仍被阻止？”最常见的原因：

1. **整文件授权（可复用）。** 一次完整的整文件读取，如果
   具有经认证的完整原始字节基准，就会签发
   运行时记住的逐路径授权，因此后续对该路径的精确匹配编辑
   无需提供能力令牌即可继续。只有具有该基准的完整整文件读取
   才会注册此授权。
2. **限定范围的能力令牌（每次编辑使用）。** 一次_范围_或_符号_读取会签发
   `readCapability`，绑定到精确的项目、路径、行边界、内容
   观测哈希、原始字节基准和运行。它仅授权在
   已观测切片内进行编辑，且必须
   在编辑中显式传入（`basedOnRead` / `readCapability`）；它
   **不会**为该路径授予整文件授权。
3. **无能力令牌（截断/部分读取）。** 截断或超大的读取不会签发
   任何令牌。结果会明确说明（`NO edit capability ... was minted`），
   因此编辑前请重新读取一个完整覆盖的有界范围。

- 成功且完整的整文件 `read_files.paths` 调用会为后续精确匹配编辑签发逐路径
  授权，并返回结构化的
  `editAnchor`，其中包含精确边界、规范内容哈希和简短的
  `readCapability`。需要显式证明时，仅复制 `editAnchor.readCapability`；
  相邻的边界和哈希是诊断元数据。
  截断读取不暴露能力令牌。范围和符号读取仍只作用于限定范围：
  后续编辑必须携带 `editAnchor.readCapability`，而不会获得
  整文件授权。SDK v1 线协议结果保留旧版重复字段，
  但运行时会在构建提供商上下文之前移除它们。
- `basedOnRead`（由 `read_files` 范围
  头部返回的读取能力令牌，或新近确认的编辑后能力令牌）是显式
  授权途径。运行时会验证其中嵌入的观测内容和原始字节
  基准，在更改任何文件之前拒绝过期或不匹配的锚点。
- `replace_range` 事务编辑接受相同的 `readCapability`，并将
  行边界和哈希解码为一个原子目标。对于 Markdown、
  检查清单和格式敏感块，优先使用此形式，而不是将渲染出的
  范围复制到庞大的 `oldString` 中，或手动组合三个范围字段。
- 提供商模式要求 `{ readCapability, newContent }`，并接受
  位于授权范围内的 `startLine`/`endLine` 边界或 `occurrence` 选择器。
  运行时兼容解析器还接受旧版
  `{ startLine, endLine, expectedHash, newContent }` 形式，但调用方不能
  将其与 `readCapability` 混用。仅提供能力令牌的编辑会在内部规范化。
- 每个完全应用的操作都可能返回该操作专属的编辑后 `editAnchor`，
  其中包含已确认的编辑后边界、内容哈希及可复用的
  `readCapability`。它描述该操作产生的内容，而不是
  事务的编辑前快照。当证据足够时，运行时还会将已确认的编辑后
  内容写入自动整文件授权。
  后续工作应优先使用该自动授权或该操作的
  `editAnchor.readCapability`；成功变更之后
  不要求无条件重新读取。
- 当变更已确认且运行时授予编辑后锚点时，
  变更工具结果会追加一个名为
  `postEditCapabilities` 的增量 json 部分：它是 `{ path, contentHash, readCapability }` 数组，
  每个获得授权的路径对应一项。此部分面向模型（会进入消息
  历史），**不会**在面向用户的 CLI 行中渲染。每个
  `readCapability` 都是绑定到范围的 `cap.v4` 令牌，模型可在
  后续编辑中将其作为 `basedOnRead`（write_file）或逐项替换的 `basedOnRead`（str_replace）传入，
  从而避免冗余重读。仅在
  至少授予一个锚点时才会出现此部分；无法签发锚点时会省略
  （例如，运行时未知内容或缺少权威范围）。
- `coordinateEditApplication` 仅确认 `confirmationPaths`（默认是全部
  协调的 `paths`）。`wholeFileContentByPath` 可能包含被排除的无操作
  快照，但确认和新权限均限制于
  `confirmationPaths`。没有已应用操作的额外快照不能撤销
  对已应用子集的确认，也不能获得新的能力令牌。
  客户端输出检查（`hasExplicitError`、信封收集、结构化
  `stale_snapshot`/`stale_state` 分类以及未确认应用
  检测）使用深度上限为 6 的迭代式堆遍历。不使用
  递归，因此深度嵌套或循环引用的工具输出不会导致栈溢出；
  超出上限的节点会被忽略（默认拒绝）。
- 严格先读后编辑的阻止恢复消息会区分
  本次会话中此前已创建或编辑的文件（它具有已确认的
  编辑后锚点）。消息不会给出笼统的“没有新的读取授权；
  请调用 read_files”指导，而是要求模型重试，
  将 `basedOnRead` 设为该创建/编辑结果中
  已确认编辑后锚点的 `readCapability`，并且结构化的 `recovery.basedOnRead` 会回显
  该令牌。其他阻止恢复原因（`stale_snapshot`、此前
  编辑失败、过期撤销、压缩、从未读取）保持不变。
  `stale_snapshot` 的分类依据包括结构化 `errorCode`（位于输出
  对象或 `failures[]` 条目上）以及变更错误/操作中的文件系统 `code: 'stale_state'`
  （SDK CAS），而不只是 `errorCode: 'stale_snapshot'`。
- 已确认的创建或编辑，只有在已提交回执固定了精确、无损的
  编辑后内容时，才能授予整文件权限。运行时会验证
  回执的原始字节编辑后哈希，检查经认证的 v4 整文件锚点或根据这些已确认字节
  签发本地锚点，并存储其原始字节基准、观测
  哈希、边界和签发方。缺少编辑后内容时，不授予新权限。
  未确认的无操作路径以及请求的
  确认集合之外的额外回执信封，都不会获得新的能力令牌。
- 已确认的编辑后锚点可跨轮次持久保留。恢复时仅对
  匹配的受信任本地项目/运行签发方保留原始字节基准；
  无法将 v3 升级为原始字节权限。撤销、工作区修订更改
  和未知工具失效处理会清除过期锚点。后续删除或移动
  需要显式整文件基准，且精确源字节未改变。移动的
  目标始终必须是排他的不存在目标。已确认的操作会丢弃
  之前准备的 Promise 队列，因此后续写入使用当前或不存在的
  源内容。即使最初读取仅限某个范围，局部编辑也能通过已确认的
  完整编辑后内容回执授予整文件权限。

- 当下一次编辑需要不同区域、操作锚点
  缺失或过大、外部活动可能使文件系统状态
  过期，或过期/歧义诊断明确要求新范围时，请重新读取。
  如果发生锚点过期或找不到锚点的失败，请读取指定目标范围，
  并使用新的能力令牌重试，而不要凭记忆猜测。
- 对于单文件恢复请求，运行框架接受
  `{ paths: ["file"], ranges: [{ startLine, endLine }] }`，并安全地推断
  省略的范围路径。当多个文件
  使目标存在歧义时，仍会拒绝缺少范围路径的请求。
- 授权回写发生在所有进行中的工具均结束之后。
  已确认的编辑也会根据已知的编辑后内容刷新整文件授权，
  包括最初由限定范围授权的编辑。
- 同一次提供商响应中发出的读取与编辑仍以安全顺序执行，
  但新的隐式整文件授权要到下一次
  模型步骤才能使用，**除非**编辑携带显式能力令牌，或服务器
  执行其单次自动重读（如下）。来自此前可见上下文的显式经认证能力令牌
  仍然有效。
- 语义压缩和紧急裁剪会保留持久原始字节哈希，同时
  记录 `context_compacted`。唯一精确的 `str_replace` 编辑仍可
  在新的权限下继续，但成功应用它们以及限定范围读取都会保留
  该标记。整文件覆盖需要新的完整 paths 读取，或
  具有匹配整文件原始字节基准的显式 v4 能力令牌，才能清除此标记。
  Range、window、around 和 symbol 选择器保留 `scope: 'lines'`，包括
  覆盖可见文件的切片；仅有覆盖范围本身不能授予整文件权限。

- 严格授权缺失时，`str_replace` 可以通过无损的
  可选文件回调，对唯一替换自动重读一次。`allowMultiple` 需要真正的
  持久授权或显式能力令牌。自动重读不授予持久
  整文件权限；只有已确认应用的结果才能提供新的整文件
  编辑后基准。缺失、歧义或过期结果需要重新读取，且不签发
  能力令牌。提供的无效或过期能力令牌始终被尊重为
  拒绝边界，即使是带有唯一 `oldString` 的小文件也不例外。
  整文件 `write_file` 从不通过盲目重读自动授权：它需要
  未改变的原始字节整文件持久授权，或显式匹配的 v4 整文件
  能力令牌。行和结构令牌不能授权该覆盖。

- `edit_transaction` 在现有文件上执行创建时，其恢复指导会指向
  具有整文件持久授权的 `write_file` 或 `str_replace`，**或者**使用 `basedOnRead`，将其用于
  `write_file` / 替换（端到端可达：签发能力令牌 → 将其作为
  `basedOnRead` 传给 `write_file`）。当已回显能力令牌时，首要
  指导是用能力令牌重试（`write_file`/`str_replace` + `basedOnRead`），
  而不是先进行探索性 `read_files`。同样的优先顺序适用于严格
  授权缺失和残留进程故障恢复消息：内容已知时优先签发令牌/使用 `basedOnRead`；
  只有无法签发能力令牌时，`read_files` 才作为后备。
  自动重读和成功应用唯一的 `str_replace`
  **不会**清除 `context_compacted`；只有完整整文件
  `read_files` 授权或具有整文件原始字节基准的显式 `basedOnRead` 才会清除。
  其他编辑失败标记仍可能在已确认的唯一匹配应用之后清除。
- 从未到达客户端的纯输入失败和预检失败会保留
  仍然有效的整文件授权。使文件系统状态
  不确定的失败则会撤销授权，并跨轮次持久保留带类型的重读原因；下一次
  被阻止的编辑会指出原始工具/原因，成功的恢复
  读取会清除此状态。

此策略仅适用于分阶段/严格模式；在不存在歧义风险时，工具仍会应用唯一锚点
`str_replace` 编辑，即使未提供 `basedOnRead`。

在从结构化 v1 `read_files` 响应派生任何授权之前，
会先将其关联回请求的
选择器。如果响应项未与请求的选择器索引、类型和路径
对齐，则默认拒绝：不允许该批次中的任何内容或能力令牌签发整文件
或限定范围读取授权。失败按选择器报告：每个
请求的选择器保留其真实的逐项诊断（例如该路径实际的
`not_found`/`blocked` 错误），而不是被合并
为单个笼统的不匹配错误；对于响应未能
正确返回的任何选择器，则报告默认拒绝的 `invalid_request` 错误。

以路径为键的旧版结果（`Record<string, string | null>`，路径
用作对象键）属于对抗性输入，会进行防御性规范化：

- **原型链冲突时默认拒绝。** 键查找仅限
  自有且可枚举的属性，因此如果请求的路径与
  `Object.prototype` 成员名称冲突（例如 `constructor`、`toString`、
  `hasOwnProperty` 或 `__proto__`），绝不会将继承内容当作读取结果；
  该选择器会解析为 `not_found`，而不会签发垃圾内容或
  授权。
- **存在歧义的同路径批次默认拒绝。** 路径键映射为每个
  路径存储一个值，因此当某个批次同时请求同一路径的整文件和一个或多个
  范围时，无法安全关联其选择器。该路径上的每个
  选择器都会被拒绝，并返回默认拒绝的 `invalid_request`
  错误，避免范围块泄漏到整文件项，或
  整文件内容泄漏到范围项。请在不同批次中请求该文件及其范围
  （或让覆盖实现返回 structured-v1 结果）。

替换批次只会丢弃不包含操作的占位条目，例如
`{}` 或 `{ allowMultiple: false }`，某些提供商会在有效
替换后追加这些条目。仅有一侧的条目、拼错的载荷键，以及仅包含
占位项的批次，仍会在模式验证时失败。

对于每个活动变更载荷，诸如 `[see patch above]` 的文字引用
都会在模式验证阶段被拒绝。每次编辑调用必须携带精确的
`oldString` 和完整替换字节。由于此拒绝发生在
编辑准备之前，它不会消耗有效的先前读取授权。

`edit_transaction.edits` 应始终作为实际的对象数组传入，
绝不能作为 JSON 字符串。运行时会防御性解码完整的旧版
字符串化或双重字符串化数组及条目，但格式错误或截断的
字符串会在 `edits` 字段边界处失败，而不会被误报为
无效的 `edits[0]`。省略 `type` 时，运行框架仅修复无歧义
载荷（`replacements`、`operation`、`destinationPath`、`diff`、完整
范围载荷，或 `symbol` 加 `content`）。仅含内容的编辑仍会被拒绝，
因为其意图可能是 `create` 或 `write_file`。冲突的载荷形态
以及解码后无效的编辑对象仍会被拒绝。

模式验证错误会为每个失败的问题路径提供有界摘录，
而不只是大型调用的前 500 个字符。恢复提示
针对具体字段：范围与能力令牌冲突会显示能力令牌的实际边界，
`skipIfMissing` 错误会指出其仅用于删除的契约，而不会附加
无关的数组/字符串化说明。

<a id="edit-intent-and-canonical-mixed-mode-compilation"></a><!-- translation-anchor -->

### 编辑意图与规范的混合模式编译

局部精确编辑默认使用 `str_replace`。只有替换内容是完整符号，
包含其完整声明和主体时，才使用 `rewrite_symbol`。
使用 `replace_range` 更改 `read_files` 直接返回的经认证范围；
请传入该次读取的能力令牌，而不要重建
行/哈希元数据。

同一事务只有在这些模式位于同一文件原始快照中的跨度
互不相交，且编译器能够无歧义地映射每个操作时，
才可以混用它们。规范事务编译会解析所有原始跨度，
拒绝重叠或来源有歧义的情况，然后确定性地将已接受操作映射到
先前编辑后的状态。将重叠重写拆成不同
编辑变体并不能绕过此规则。

<a id="multi-file-edit_transaction-abort-recovery"></a><!-- translation-anchor -->

### 多文件 `edit_transaction` 中止恢复

任何 `edit_transaction` 预检失败都意味着事务**没有进行磁盘写入**。
应用过程仍然受到保护并按顺序执行；客户端失败可能
报告部分更改或回滚。对于匹配/无匹配及能力令牌中止，仅
`recovery.paths` 指出的**失败**路径需要重新读取。未失败的
目标保留现有读取授权，**不**需要重读；
这些保留的授权在下次使用时仍会针对实时内容进行哈希验证，
因此如果某个路径被外部参与者更改，届时会默认拒绝，正如
完整重读后也会发生的那样。仍必须重建并
重新提交整个事务，因为尚未应用任何内容。纯语法预检失败
**不会**撤销任何授权（只需修正新内容）。

这**不是**始终要求在首次多文件尝试之前强制读取。
重新读取失败路径仅用于中止时/能力令牌/匹配恢复。

崩溃恢复是另一回事。配置工作区意图日志后，多文件
提交需要经过验证的、由代理支持的文件系统、持久保存的前像、
精确的预期后像，以及每个路径已存在的物理父目录。
准入失败（包括编码后日志的 8 MiB 上限）会在写入之前拒绝。
派发标记并不能证明已产生影响：恢复还必须关联
原始操作的持久代理回执与实时物理后像。
代理会保留这些回执，直到得到持久确认。被
中断的移动通过受保护且不覆盖现有目标的移动来逆转，而不是
单独删除匹配的目标。字节相同的外部替换
不属于自身拥有的操作后状态。

补偿不完整、外来字节或权限、父目录被替换，
以及缺少所有权证据的旧版意图，都保持为 `recovery_required`。
如果所有写入已完成，但组确认未持久化，
即时结果为未确认；后续所有者可对有证据证明的提交进行对账，
而不必再次写入文件。参与的变更工具会报告这些
情况，同时只读工具仍可使用。显式操作员修复
可以恢复前像并重试，而无需赋予代理
重写外来字节的权限。过期的代理锁仍需显式解决；
不支持自动接管。这些属于协作式检查，不是
文件系统级原子性或与外部写入者隔离。私有日志
包含未加密的源码前像；请将其私密保存在工作区之外。

发生这些中止时，对模型可见的结果以增量形式提供，并可供机器读取：

- `requiresFreshRead: true`
- `errorCode`：`no_match` | `stale_capability` | `preflight_failed`
- `failures[].failureKind`：`capability_*`、`no_match`、`preflight_failed` 或
  `generic`
- `recovery`：`{ action: 'rebuild_whole_transaction', requiresFreshRead, paths,
failedEditIndex?, failedReplacementIndex?, preferredStrategy?, tool:
'read_files', input: { paths } }`

正确的下一步：进行一次 `read_files`（paths 或 range/symbol 选择器），读取
`recovery.paths`（仅失败目标），
将精确的实时文本复制到新的
`oldString` 中，或使用 `replace_range` 并附带 `readCapability`，然后基于该快照重新提交
**整个**事务，并复用未失败目标所保留的读取状态。
不要重读 `recovery.paths` 未指定的目标，也
不要对已失去授权的路径凭记忆重放过期令牌或 `oldString`。
大型或低相似度的 `oldString` 诊断可能将
`preferredStrategy` 设为 `replace_range` 或 `smaller_oldString`。

<a id="post-edit-anchors-and-reread-telemetry"></a><!-- translation-anchor -->

### 编辑后锚点与重读遥测

已确认的操作专属锚点是可复用的操作状态。语义
压缩会保留一组有界的、完全应用且与回执关联的锚点，
但不保留 `afterContent`；部分应用、回滚、格式错误、未确认和
未关联的结果会被丢弃。能力令牌只应存在于模型的
操作记忆中。面向用户的 CLI 行仅显示简短的编辑后哈希以及是否
存在新的能力令牌，绝不显示令牌或编辑后正文。

成功进行本地变更后立即重读的行为会被遥测分类，
以区分不必要的重读循环与合理恢复：

- `different_region`：下一次操作需要已确认
  操作锚点之外的字节；
- `missing_or_oversized_anchor`：未生成可复用的有界操作锚点；
- `external_or_stale_state`：其他参与者或不确定的文件系统结果可能
  已更改文件；
- `explicit_diagnostics`：过期、歧义或恢复诊断要求
  重新读取。

默认类别为复用：自动确认的整文件授权或
操作专属能力令牌已经足够，因此不会立即重新读取。

<a id="capability-minting-and-the-default-replace_range-flow"></a><!-- translation-anchor -->

### 能力令牌签发与默认 replace_range 流程

默认流程是读取 -> 能力令牌 -> 编辑。在常见情况下，智能体
会走以下三条路径之一：

1. **整文件读取。** 完整的 `read_files.paths` 读取会返回
   `editAnchor`，并签发可复用的逐路径授权。后续
   对该路径的精确匹配编辑无需传递能力令牌即可继续；
   仅在需要显式证明时复制 `editAnchor.readCapability`。
2. **范围读取。** 完整的 `read_files.ranges` 读取会返回限定范围的
   `editAnchor.readCapability`（cap.v4），绑定到这些精确行。将其
   原样作为编辑能力令牌传入：使用 `edit_transaction` 的 `replace_range`
   `{ readCapability, newContent }`（对块的首选方式），或使用限定范围的
   `str_replace` 并附带 `basedOnRead`。调用方不提供 `startLine`/`endLine` 时，
   运行时会从令牌派生边界和哈希。
3. **截断读取。** 截断或受渲染上限截取的读取不会签发任何令牌，
   并会说明这一点（`NO edit capability ... was minted`）。编辑之前，
   请重新读取一个更小且完整覆盖的范围，以获得新的 `readCapability`。

本节其余内容是该流程背后的详细参考。

完整范围读取会签发一个 `readCapability`，绑定到精确的
请求行边界、观测哈希和原始字节基准。运行时仅通过非空的能力令牌签发方
签发经认证的 cap.v4 令牌；每个令牌
绑定项目、路径、行边界、观测哈希、原始字节基准和运行。如果权威的
项目/运行范围不可用，则不签发编辑能力令牌。截断或
受渲染上限截取的读取同样不会签发任何令牌，因此部分观测或未限定范围的观测
绝不能复用为编辑授权。

结构化范围结果暴露 `editAnchor.readCapability`、诊断
边界、观测哈希以及经认证的原始字节基准。每个行或
结构选择器都保留行级基准，即使它覆盖可见
文件也是如此。要获得可复用的整文件权限，需通过经认证的完整
paths 读取，或已确认的精确编辑后内容回执。

对于 `replace_range`，传入 `{ readCapability, newContent }` 以替换
已观测范围。可选的 `startLine` 和 `endLine` 一起选择其中包含的
子范围；可选的 `occurrence` 则改为定位该范围内的某次字面
出现。运行时从令牌派生并验证原始字节是否仍为最新；
`expectedHash` 不是面向模型的输入。只有在能力令牌与完整 EOF 元数据认证了
显式的最后一个空条目时，才能对其寻址。
省略读取结束边界时，范围仍止于可见上限。

<a id="read_files-windowsaroundsymbol-selectors-and-occurrence-scoped-replace_range"></a><!-- translation-anchor -->

### read_files 的 `windows`/`around`/`symbol` 选择器与按出现位置限定范围的 `replace_range`

对于大文件，`read_files` 是签发能力令牌的块读取接口：其
`windows`/`around`/`symbol` 选择器返回一个或多个完整结构
块，让大文件无需经历
猜测、缩小、重试的循环就能获得可用编辑锚点。这些选择器模式可以组合在同一次调用中；每个
选择器返回一个结果项，具有连续的 `requestIndex` 和自己的
`editAnchor`：

- `windows: [{ path, windowSize?, window? }]` 将文件拆分为完整、
  连续的行窗口（默认 `windowSize` 为 400，最大 5,000）。省略
  `window` 可获得清单（`totalLines`、`windowSize`、`windowCount`）以及
  第一个窗口。
- `around: [{ path, match, occurrence?, contextLines? }]` 查找从 1 开始计数的
  第 `occurrence` 次（默认 1）精确字面 `match`，并返回覆盖它及两侧各
  `contextLines` 行（默认 40，最大 2,000）的完整块，
  在文件边界处截取。它能适应行号漂移。
- `symbol: { path, name, occurrence? }` 提取该名称的第 N 个（默认 1）顶层
  符号，与 `rewrite_symbol` 的出现次数语义一致；批量
  `symbols: [{ path, name, occurrence? }]` 选择器可在一次调用中提取多个
  符号。

每个完整块返回一个结构化 `editAnchor`（`startLine`、`endLine`、
`contentHash` 和绑定到项目、路径、
运行的 cap.v4 `readCapability`）。在后续编辑中，将 `editAnchor.readCapability` 原样复制到 `basedOnRead` /
`readCapability`。部分块或失败块不会签发任何
能力令牌。这些是限定范围的（逐次编辑）授权，而非整文件授权；
它们参与与 `read_files`
范围读取相同的分阶段先读后编辑策略。

`replace_range` 还接受可选的
`occurrence: { match, occurrence? }`，作为 `startLine`/`endLine` 的替代。提供时，
编辑会定位从 1 开始计数的第 `occurrence` 次（默认 1）精确字面 `match`，
且仅在能力令牌授权的范围
（`capabilityStartLine..capabilityEndLine`）内查找；解析出的绝对行号随后
进入现有的新鲜度/哈希验证及替换流程，
流程保持不变。`occurrence` 与 `startLine`/`endLine` 互斥，因此
调用只能提供显式行边界或出现位置目标，不能同时提供两者。
这同时适用于独立的 `replace_range` 工具和
`replace_range` 编辑类型（位于 `edit_transaction` 内）。

每个返回块的 `content` 和精确 `sourceContent` 均独立
限制为 10 MiB。整文件结果内容同样限制为 10 MiB；超大
内容会被省略并带有明确标记，而不会静默当作
完整内容返回。

<a id="explicit-elision-markers"></a><!-- translation-anchor -->

## 显式省略标记

精确匹配失败后，`str_replace.oldString` 支持一种受限的 `...` 省略
标记。只有某行去除首尾空白后的内容
恰好为 `...` 时，该标记才具有特殊含义，而且其两侧必须有精确字面锚点片段。
每个字面片段必须包含至少 10 个非空白字符，
并且整个省略范围必须恰好解析为一个确定性匹配。
有歧义或强度不足的省略锚点会失败并提供恢复指导，而不会
回退到宽泛模糊匹配。`replace_range` 仍保持严格：它
使用 `readCapability` 认证的边界和内容哈希，不
接受用 `...` 代替能力令牌。

<a id="reviewer--validation-gate-semantics"></a><!-- translation-anchor -->

## 审查者 / 验证门禁语义

审查者/验证门禁跟踪待处理的门禁文件、验证钩子
和审查者门禁，以决定某轮是否可以成功通过并结束：

- 每个待处理门禁文件都会记录一个工作树内容标记，
  形式为 `sha256:<hash>:<byteLength>`，取自通过时磁盘上的
  内容。
- 持久通过记录的新鲜度通过比较当前文件标记与
  已记录标记来判断。如果标记发生变化（编辑、截断、字节
  漂移），此前的通过记录会被丢弃，门禁必须重新运行。
- 文件缺失或不可读时默认拒绝：门禁会拒绝将该
  轮标记为通过，而不是将不存在的文件视为隐式通过。
- 对用户可见的契约是结构化 `<gate-state>` 块。
  下游工具和智能体应解析该块，而不是
  抓取周围文字。
- 文件内容本身不会被记录到门禁状态或
  对话记录中。只记录标记（哈希 + 字节长度）和通过/失败
  状态。

<a id="subagent-and-parallelism-policy"></a><!-- translation-anchor -->

### 子智能体与并行策略

子智能体使用是由阶段触发的编排策略，而非随机选择。该策略覆盖每个高影响编排候选情况：

- 上下文收集广度：编辑之前，将每个任务分类为 `tiny`、`focused`、
  `multi-file`、`cross-subsystem` 或 `unknown surface`。
  微小任务读取直接相关文件；聚焦任务还检查
  相邻测试/调用方；多文件任务搜索并读取有代表性的内容；
  跨子系统或范围未知的任务使用 `query_index`、
  `list_directory`、`glob` 以及并行文件挑选分片。
- 工具选择：仓库状态交给 `git_status`，源码检查交给
  `read_files`/`read_outline`/`read_subtree`/`glob`/`list_directory`/
  `query_index`，图像交给 `read_image`，完整符号编辑交给
  `rewrite_symbol`，相关编辑交给 `edit_transaction`，已配置钩子
  交给 `run_file_change_hooks`，视觉冒烟测试交给浏览器/CLI 视觉
  智能体；只有不存在专用工具时，才通过 `basher` 使用 shell 命令。
- 询问用户的决策：对于破坏性命令、
  公共 API 或契约更改、依赖添加、模式/数据
  迁移、发布/推送制品/部署操作、影响生产的脚本，
  以及存在歧义的产品行为，要求确认。对于可逆或显而易见的选择，
  选择保守路径并继续。
- 发现阶段：直接使用 `query_index`，然后在相关文件、API 或
  命令尚不明确时，派生文件挑选或
  研究智能体。
- 推理阶段：完成上下文发现后，对于复杂的
  设计、架构、风险、权衡、规格/计划评议或调试
  策略决策，派生 `thinker`。对于直接明确的编辑，显式跳过它。
- 实现阶段：对于非简单源码更改，派生 `editor`，
  并提供自包含的实现说明。保留直接回答和微小编辑
  等简单任务的例外。
- 验证选择：尽可能将更改路径映射到最小的确定性
  套件：`agents/base2/*` 对应 agents 类型检查，以及行为变化时的提示词、
  门禁或 e2e 子集；`agents/*` 对应 agents
  类型检查及相关智能体测试；`packages/sdk/*` 对应 SDK 检查；
  `packages/agent-runtime/*` 对应 runtime 检查；`common/*` 对应 common
  检查及依赖包类型检查；`cli/src/components/*` 和
  `cli/src/hooks/*` 对应 CLI 类型检查及视觉冒烟测试；仅文档/提示词
  更改对应已配置钩子，或记录跳过原因。
- 修复阶段：验证失败和超时会阻止完成。修复
  确切失败，重新运行相关验证，并在
  反复失败或运行时行为不明确、需要聚焦
  诊断时使用 `debugger`。
- 审查者选择：对编辑过的
  代码使用自动化 `code-reviewer` 门禁；对于认证、密码学、秘密、权限、
  注入、沙箱、路径/进程/网络处理、供应链或
  生产风险更改，使用 `security-reviewer`；行为变化缺少
  覆盖时使用 `test-writer`；反复出现验证/运行时失败后使用 `debugger`。
- 发布/部署流程：对于请求的推送、发布、部署或
  制品发布工作，依次执行状态检查、远程/标签获取、rebase/merge
  决策、推送、等待 CI/CD、触发发布、验证制品/标签/软件包，
  以及本地分支同步/报告。解决
  非快进或冲突决策之前先询问，除非用户已给出
  显式策略。
- 计划产物维护：在 EXECUTE_PLAN 中，于阶段边界、阻塞、验证/审查结果
  及最终完成时更新 `STATUS.md` 和
  `LESSONS.md`。增量更新优先使用 `update_plan_status`。
- 子智能体并行：并行执行独立发现分片、
  独立验证命令，以及不依赖
  验证输出的静态审查。相互依赖的编辑、脆弱的调试循环和
  验证修复周期保持顺序执行。
- 汇合纪律：与验证并行派生的审查者仅提供
  静态审查。审查者批准无法证明仍在运行或
  已失败的验证通过；验证失败/超时以及审查者/安全
  阻塞项都会阻止以通过状态结束。

<a id="plan-artifacts-and-planlink-wiring"></a><!-- translation-anchor -->

## 计划产物与 PlanLink 接入

`.agents/sessions/<plan>/` 下的持久计划产物通过 PlanLink
斜杠命令接入 TUI：

- `/resume-plan` — 将当前会话重新关联到现有计划
  产物，并恢复其工作上下文。
- `/update-plan` — 打开计划产物，进行增量编辑。
- `/plan-status` — 打印从
  `STATUS.md` 派生的当前任务/里程碑状态。
- `/lessons` — 追加或审阅计划过程中记录的经验笔记。
- `/plans`（别名 `/plan-ls`）— 列出
  `.agents/sessions/` 下每个至少持有一个已知计划产物
  （`SPEC.md`、`PLAN.md`、`STATUS.md`、`LESSONS.md`）的计划会话，每个会话一行，
  包含活动标记、`[status]` 徽章、slug、`N/M done` 进度和
  当前任务。不接受参数，在本地运行，不提示
  智能体。当 `.agents/ACTIVE_SESSION` 指定了未被列出的 slug 时，
  会打印 `Stale active session: <slug> ...` 提示。
- `/plan-use <slug>`（别名 `/plan-active`、`/use-plan`）— 将
  `.agents/ACTIVE_SESSION` 指向某个会话，可提供纯 slug 或
  `.agents/sessions/<slug>` 路径形式；不带参数时打开
  计划会话选择器。对于以下目标，它会默认拒绝且不写入指针：
  逃逸项目根目录、解析到
  `.agents/sessions/` 外部、嵌套在某个会话目录下、不是有效
  slug、磁盘上不存在，或不持有任何已知计划产物。指针
  存储纯 slug。

对于计划产物的变更：

- 优先使用 `update_plan_status` 对 `STATUS.md` 进行增量更新，
  包括任务行和仅追加的经验笔记。它会保留周边用户
  文字、顺序以及用户已做的任何手动编辑。
- 仅在创建新计划产物或重写整个产物时使用 `create_plan`。
  `create_plan` 会覆盖内容；它不适合
  任务或经验的增量更新。
