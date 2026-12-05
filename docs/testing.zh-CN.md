<!-- translation-source: docs/testing.md; sha256: 659f1cdaf35426054c62c2851ea48f33d9a424897c4d4383f38ebf205801d184 -->
<a id="testing"></a><!-- translation-anchor -->

# 测试

[English](testing.md) | 简体中文

- 优先使用依赖注入，而不是模块模拟；在 `common/src/types/contracts/` 中定义契约。
- 仅对全局对象 / 旧代码接缝使用 `spyOn()`。
- 避免使用 `mock.module()` 模拟函数；仅对常量使用 `@codebuff/common/testing/mock-modules.ts` 辅助工具。

SDK 终端分支控制测试从 `sdk/src/__tests__/fixtures/` 读取输入表。执行分支测试夹具在常规测试期间将捕获内容保存在内存中。如需保留回执，请将 `B19_TOOLCHAIN_BRANCH_EVIDENCE_DIR`、`B19_SDK_SUPERVISION_EVIDENCE_DIR` 或 `B19_TERMINAL_BRANCH_R3_EVIDENCE_DIR` 设置为由你管理的路线图捕获目录。

<a id="running-per-package-scripts-with-bun"></a><!-- translation-anchor -->

## 使用 bun 运行各软件包的脚本

`bun --cwd <pkg> run <script>` 并不会执行脚本——它会悄无声息地打印
根软件包的脚本列表，然后以状态码 0 退出。这很危险，
因为即使什么都没运行，也很容易误以为类型检查/测试已经通过。请改用以下方式之一：

- `cd <pkg> && bun run <script>`（推荐用于临时操作 / 脚本化 basher 调用）
- `bun --filter=@codebuff/<pkg> run <script>`（支持工作区）
- `bun --filter='*' run <script>`（所有工作区）

这适用于 `typecheck`、`test`、`build` 等脚本。

CLI hook 测试说明：React 19 + Bun + RTL `renderHook()` 并不可靠；对于 hook 行为，优先使用基于组件的集成测试。

<a id="test-infra-notes-bun"></a><!-- translation-anchor -->

## 测试基础设施说明（bun）

- **渲染路径开销检查使用配对样本。** 布局基准测试会预热所有
  实现，将批次校准到至少 5 ms，并轮换测量顺序。
  它报告中位数比值，但门禁采用九个配对样本计算出的保守下界，
  与现有的 2 倍/4 倍限制比较。噪声较大的比较会一起重新测量；
  为应对负载较高的运行器，有界基准用例的时间预算为 20 秒。
  换行遍历和分配不变量仍保持确定性。

- **Code-map 打包测试需要已构建的语法。** CI 会在 code-map 套件之前
  构建 SDK，并将 `CODEBUFF_WASM_DIR` 设置为生成的语法目录，
  以便每个隔离测试工作进程都能加载所有宣称支持的语言。
  GDScript 来自固定校验和的修复来源，而不是已安装的依赖。
  在仓库根目录运行以下命令，复现该前置步骤和测试套件：

  ```bash
  (cd sdk && bun run build)
  CODEBUFF_WASM_DIR="$PWD/sdk/dist/wasm" bun test --isolate packages/code-map
  ```

- **固定的 Bun 和 OpenTUI 运行时。** 开发和 CI 使用 Bun 1.4.4
  与 OpenTUI 0.9.9。运行时版本固定在 `.bun-version`、工作区
  清单和 CI 设置步骤中。OpenTUI 0.9.9 要求 Bun >= 1.3.14；
  旧的 Bun 1.3.5 渲染器测试变通方案已不再兼容。
  运行单独的渲染器套件时，保留原生资源预加载与测试隔离：

  ```bash
  cd cli && bun test --preload ./scripts/preload-opentui.ts --isolate <test-files>
  ```

  复现 CI 失败前，请检查 `bun --version`。较早的 Bun 1.3.x
  版本存在 FFI/TDZ 初始化失败问题（oven-sh/bun#30651 和
  oven-sh/bun#30717）；请使用当前固定版本，而不是为 OpenTUI 测试降级。

- **推送前运行与 CI 完全相同的发现流程和调用。** `bun test --isolate`
  不会为每个文件分配独立进程——文件共享一组工作进程，
  因此哪些文件共用模块注册表取决于机器的核心数，
  跨文件模拟泄漏的调度在不同机器上也不同。本地的单文件隔离运行或
  小规模成对运行无法证明 CI 调度下的正确性，因此请先在本地运行
  CI 自身的发现流程和调用：

  ```bash
  cd cli && bun run test
  ```

  运行器会应用空列表守卫，并在加载模块模拟之前绑定已安装的 OpenTUI
  原生资源。它还会在父进程环境中预置 `OTUI_ASSET_ROOT`，
  以便 Bun 复用的隔离工作进程避开原生软件包默认导出的异步
  初始化竞态。不会修补任何依赖文件。

  这与 `.github/workflows/ci.yml` 中的测试发现命令完全一致
  （同时收集 `*.test.ts` 和 `*.test.tsx`，排除
  `*.integration.test.ts`）。

  各软件包的 `test` 脚本只能使用文档中说明的 `bun test` 选项：
  `cli` 的脚本是 `bun run scripts/run-cli-tests.ts`，它会精确复现
  该 CI 发现流程（对相同的 `*.test.ts`/`*.test.tsx` 集合使用 `--isolate`，
  排除 `*.integration.test.ts`），然后针对该列表运行 `bun test`，因此
  在仓库根目录执行 `bun run test` 不会偏离此处说明的调度。
  `packages/indexer` 仅额外添加 `--isolate`。

  发现流程放在该由 bun 运行的 TypeScript 脚本中，而不是
  `find | sort | tr` 管道中，因为 `engines` 只声明了 bun：软件包的
  测试入口不得依赖未声明、也未固定版本或锁定的 POSIX 用户空间工具。
  它使用 `node:fs` 遍历目录树，并显式失败，而不是悄悄降级：
  - 空的发现结果会抛出 `No test files found in cli ...` 并以状态码 1 退出，
    与 CI 的空 glob 策略一致，而不会展开为空并退化为不带参数的
    `bun test`（即下文所述的停滞调用）；
  - 不可读的目录会触发包含路径名称的异常，因此不完整的列表绝不可能
    因未实际验证任何内容而报告通过；
  - 排序后的文件列表和 `--isolate` 调用由
    `cli/src/__tests__/run-cli-tests.test.ts` 固定验证。

  排除 `*.integration.test.ts` 是关键保障，而非表面修饰，但它
  **不是**下述停滞的原因：这些套件会驱动真实的 tmux
  服务器，因此在已安装 tmux、但未运行服务器时，它们会失败而不是
  跳过（实测：将其包含在内时出现 18 个失败）。任何其他软件包如果添加
  自定义 `test` 脚本，也必须提供同样的空列表守卫和显式失败的发现流程。

  单纯执行 `cd cli && bun test` **并不**等价，而且会稳定地停滞。
  原因是 bun 默认（非隔离）模式下的跨文件共存，而不是
  集成套件——解决它的是 `--isolate`，排除集成测试
  与停滞问题彼此独立。以下是在一台 12 核机器上的测量结果，
  每次运行都以强制终止结束，并记录停止的位置：

  | 调用                                       | 结果                                    |
  | ------------------------------------------------ | ----------------------------------------- |
  | 仅运行 `bun test`                                  | 停滞，在 300 秒时终止（无摘要）      |
  | 所有套件，排除集成测试，不使用 `--isolate` | 停滞，在 200 秒时终止                   |
  | 单独运行全部 39 个 `*.test.tsx` 套件，不使用 `--isolate` | **通过**，477 个测试，2.8 秒                 |
  | 单独运行一个 `.tsx` 套件（`single-block-markdown`） | **通过**，3 个测试，1.3 秒                   |
  | 所有套件 + 集成测试，使用 `--isolate`            | 完成，100 秒（18 个集成测试失败） |

  每次停滞的运行都停止在同一个 `src/components/__tests__/*.test.tsx`
  区段，而每个 `.tsx` 文件无论单独运行还是成组运行都能通过。
  因此，只有当 tsx 渲染套件加载到一个已被非 tsx 套件的模块模拟填充过的
  注册表中时，才会发生该死锁——此时 OpenTUI FFI 渲染器无法
  初始化，其进度条让进程永久存活，却始终不打印摘要。
  以下影响值得牢记：
  - 不要通过删除或排除 tsx 套件来“修复”停滞：它们在隔离状态下
    全部通过。应添加 `--isolate`。
  - 停滞表现为**没有**输出，而不是失败消息，因此很容易
    被误认为套件运行缓慢。请在严格的 `timeout` 下运行可疑调用，
    并将缺少 `Ran N tests` 行视为停滞。
  - 用 `timeout` 包装停滞运行，本身并不会终止 `bun` 子进程；
    请终止整个进程组（`setsid`，或 `pkill -f 'bun test'`），否则孤儿
    运行器会持续占用一个核心，让此后的所有测量看起来都更糟。

  `--parallel=<n>` 确实存在（`bun test --help`，bun >= 1.3.14），并隐含
  `--isolate`，但不要在软件包脚本中采用它：它会按本地核心数固定工作
  进程数量，而这恰好决定了跨文件 `mock.module` 泄漏（见下文），
  因此本地通过的结果将无法再与 CI 的调度进行对照解读。

- **`mock.module` 使用规范。** 优先使用 `spyOn(ns, 'fn')` + `mock.restore()`，
  而不是 `mock.module`。如果必须使用 `mock.module`：
  - 在注册之前捕获真实模块，并保存为普通对象快照：
    `const real = { ...(await import('spec')) }`——模块命名空间是实时
    绑定，`mock.module` 会就地修改它，因此静态命名空间导入
    不是安全的捕获方式。
  - 在工厂中展开捕获的导出，并让每个覆盖项在未启用时委托给原实现
    （启用标志在 `beforeEach` 中设置，在 `afterAll` 中清除）。
    在整个注册表范围无条件替换导出的覆盖会泄漏到同级套件。
  - 切勿通过 `createRequire` 捕获真实模块——它会桥接 CJS/ESM
    注册表，并可能让同级套件忙循环。

  来自 `@codebuff/common/testing/mock-modules` 的共享辅助工具
  `mockModule()` / `clearMockedModules()` 有一个严格的解析契约：
  `modulePath` 是相对于 `common/src/testing/mock-modules.ts`
  本身解析的，而不是相对于调用它的测试文件，因此相对于调用者的路径
  会抛出 'Cannot find module'。只能对可从 common/src/testing 解析的
  说明符使用它们（现有使用者采用不带路径的包名）。

  `createRequire` 捕获有一个获准的例外：当某个工作区软件包的
  ESM `import` 条件解析到在 `bun test` 下可能过期或损坏的构建制品时
  （例如 `@openbuff/sdk` 解析到 sdk 软件包的 dist 打包输出，
  而不是源码），请通过 `createRequire`（即 `require` 条件）
  捕获真实导出，并立即将其展开到工厂中，绝不要延迟读取捕获对象——
  通过 require 捕获的绑定进行延迟委托，本身就是 CJS/ESM 桥接
  陷阱（守卫的第一项检查）。

  恢复工厂也必须展开：
  `mock.module(spec, () => ({ ...realSnapshot }))`——直接返回快照的
  工厂没有展开操作，会被标记为完全替换。
  推送前请运行 `bun --cwd=scripts run guard:mock-module`（已接入
  check:ci-local 的步骤 F）；它会标记延迟的实时绑定委托，以及第一方的
  完全替换工厂（可用 `mock-module-guard: intentional
full replacement` 注释豁免）。

- **OAuth 回调测试使用每个测试独立的端口。** `setChatGptOAuthRedirectUriForTests()`
  （`cli/src/utils/chatgpt-oauth.ts`）将回调服务器重定向到每个测试唯一的
  端口；生产环境保持提供商注册的固定端口（1455）。不要
  在新的 OAuth 测试中重新加入固定端口绑定的假设。

<a id="opt-in-linux-plan-terminal-enforcement"></a><!-- translation-anchor -->

## 选择启用的 Linux 规划终端强制执行

常规 SDK 调度排除集成文件，并且从不准备原生沙箱。
本地 Linux x64 GNU 对照验证可以显式选择一个现有且可信的
原生 ELF 和已安装的 bubblewrap：

```sh
OPENBUFF_TEST_PLAN_NATIVE=1 \
OPENBUFF_TEST_NATIVE_ARTIFACT="$PWD/rust/target/release/openbuff-native" \
bun --no-env-file --no-install test --isolate \
  ./sdk/src/__tests__/plan-terminal-native.integration.test.ts
```

该夹具会拒绝未指定制品的情况。它使用自己管理的临时
项目/配置目录，验证所选可执行文件的身份，
测试直接调用与子代理的规划命令以及分离的后台作业，
并检查实际的宿主机写入和 TCP/Unix 套接字拒绝行为。
私有沙箱临时空间写入仍被允许。配对的执行命令证明宿主机写入和
继承的回环网络访问仍然有效。禁止提供商请求，
且不会重新指定 `HOME`。该夹具不安装或下载工具。

可选择将 `OPENBUFF_TEST_PLAN_NATIVE_EVIDENCE_DIR` 设置为一个新的、绝对路径的、
由你管理的目录，以保留其 JSON 结果、原生入口事实和清理观测记录。
如果没有显式启用，或不满足平台矩阵单元条件，则跳过测试；这不能算作操作系统
执行验证的成果。该夹具仅证明选定的本地行为，不证明发布
来源、跨平台支持或正式的路线图验收。

<a id="offline-shipped-lifecycle"></a><!-- translation-anchor -->

## 离线交付生命周期

在具备 Bun、`ip` 和可用 Bubblewrap 命名空间的 Linux 上，重新生成
捆绑代理，并在不允许非回环外连的情况下运行脚本化的 Base2 链：

```sh
bun --no-env-file --no-install run ./cli/scripts/prebuild-agents.ts
bash scripts/run-offline-base2.sh
```

该夹具检查限定范围内的编辑和具名 Bun 用例、对确切文件字节的
独立审查，以及同一次运行中获批的 Execute Plan 检查点。
Execute Plan 对照验证会跨越真实的语义压缩边界，并在重启后
召回完全相同的已归档结果。并发对照验证会暂缓两个编辑器回复，
取消其中一个所有者，并证明另一个仍能验证和完成，
且不会携带被取消运行的影响。
SDK 验证器通过 `--require-packed-lifecycle` 增加解包后的 ESM 路径。
CLI 发布路径则接受一个确切的、已构建的 Linux x64 tarball：

```sh
bun --no-env-file --no-install test/fixtures/body/cli-release-candidate.ts \
  /path/to/openbuff-linux-x64.tar.gz <built-version>
```

CLI 夹具要求 help/version/code-map 资源匹配、限定范围内的编辑已验证，
并要求在缺少钩子或编辑器无法路由时失败。它不使用
工作区配置档或已安装的 CLI，也不执行发布。SDK 发布
还会在固定版本的 Node 上检查一个全新安装的干净使用者环境。
如需从已准备的缓存中验证保留的候选版本（只读）：

```sh
bun --no-env-file --no-install sdk/scripts/verify-installed.ts \
  --candidate-dir <absolute-owned-candidate-dir> --sha256 <verified-sha256> \
  --require-pinned-node --npm-cache <absolute-cache-dir>
```

若要从官方注册表中固定完整性校验值的 tarball 显式准备环境，
请使用 `--fetch-locked-cache` 代替 `--npm-cache`。两条路径都会在
私有使用者环境中运行 `npm ci --offline --ignore-scripts`，并排除
工作区链接和祖先目录搜索路径。仅构建通过或使用工作区链接的通过结果，
不能替代安装验证回执。若所需制品、锁文件、运行时或沙箱
不可用，验证器会拒绝继续。

<a id="workspace-orchestration-acceptance"></a><!-- translation-anchor -->

## 工作区编排验收

构建 SDK 后，运行由测试自行管理的 Linux tmux/Unix 套接字夹具。
这些夹具使用私有临时配置档和仅回环访问的提供商。需要验证
聊天优先启动、保留草稿的会话导航、关联的只读
恢复、两个具名工作代理与实时工具进度、精确的审批返回，
以及彼此独立的 Worktree 和进程清理。导航不得发送提示：

```bash
(cd sdk && bun run build)
cd cli
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/__tests__/managed-workers.integration.test.ts \
  ./src/__tests__/workspace-navigation.integration.test.ts \
  ./src/__tests__/workspace-service.integration.test.ts
```

如需保留结构化回执以及窄屏/宽屏终端捕获内容，请将
`OPENBUFF_MANAGED_TERMINAL_EVIDENCE` 设置为由你管理的目录中的新文件。
夹具拒绝覆盖该文件。这些检查不会验证 Linux 测试宿主机之外的
其他受支持平台，也不会重放受管工作。

<a id="coding-harness-experiments"></a><!-- translation-anchor -->

## 编码 harness 实验

- `bun run --cwd scripts harness:lsp -- <diagnostic-command> <file...>` 运行
  显式选定的仓库本地语言服务器/诊断适配器。
- `bun run --cwd scripts harness:repro -- <name> <command> [file...]` 在
  `.agents/repros/<name>/` 下创建复现清单。
- `bun run --cwd scripts harness:mutation -- <mutation-command> [arg...]` 通过
  `OPENBUFF_MUTATION_GATE=1` 运行需主动启用的变异测试框架。
- `bun run --cwd evals harness:ablation -- <runs.json>` 汇总受控的
  harness 变体。
- `bun run --cwd evals harness:cross-model -- <experiment.json>` 展开
  已配置的模型/阶段矩阵，不会凭空添加提供商。

检索运行可以将仅保留在本地的 JSONL 指标追加到
`.agents/analytics/retrieval.jsonl`。

<a id="cli-tmux-testing"></a><!-- translation-anchor -->

## CLI tmux 测试

通过 tmux 测试 CLI 行为时，请使用 `scripts/tmux/` 中的辅助脚本。它们会自动处理括号粘贴模式和会话日志。会话数据以 YAML 格式保存到 `debug/tmux-sessions/`，可使用 `bun scripts/tmux/tmux-viewer/index.tsx` 查看（这是 @cli-tester 捕获 harness，并非面向用户的运行查看器）。如需检查某次代理运行的已记日志步骤，请使用 `openbuff dash`（`cli/src/commands/dash-command.ts`），它会读取实时 P2-T2 运行日志；tmux-viewer 仍然仅用于查看捕获工具的数据。详细信息见 `scripts/tmux/README.md`。

适用于代理的实用工作流：

```bash
# Start the dev CLI in a detached tmux session.
SESSION=$(./scripts/tmux/tmux-cli.sh start --name cli-check -w 160 -h 40 --wait 6)

# Capture the initial screen. Captures are written to debug/tmux-sessions/$SESSION/.
./scripts/tmux/tmux-cli.sh capture "$SESSION" --label initial

# Send a prompt. The helper uses bracketed paste so text is not dropped.
./scripts/tmux/tmux-cli.sh send "$SESSION" "Search for getAgentBaseName and report what you find" --wait-idle 4

# Capture after the run, then inspect the saved capture text.
./scripts/tmux/tmux-cli.sh capture "$SESSION" --label after-search --wait 2

# Clean up when finished.
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

如果某项更改可以通过小型本地 harness 验证，而无需运行真实模型驱动的 CLI，也请在 tmux 中运行该 harness。这样仍能检查终端渲染并生成捕获内容：

```bash
SESSION=$(./scripts/tmux/tmux-cli.sh start \
  --name render-check \
  -w 160 -h 20 \
  --wait 1 \
  --command "bun .context/my-render-check.tsx")

./scripts/tmux/tmux-cli.sh capture "$SESSION" --label rendered
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

验证 UI 输出时，优先检查保存的捕获文件中应当出现和不应出现的具体字符串。例如，展开文件选择器代理后，检查捕获内容是否显示搜索摘要，同时不包含 `results:` 或 `stdout:` 等原始结构化载荷键。

<a id="deterministic-lifecycle-e2e-coverage"></a><!-- translation-anchor -->

## 确定性的生命周期 E2E 覆盖

门禁和审查者派生的生命周期行为，由 agents 软件包中基于生成器边界的
E2E 测试覆盖：

- `agents/e2e/gate-lifecycle.e2e.test.ts`——验证待处理门禁
  文件集合、验证钩子、相对于
  `sha256:<hash>:<byteLength>` 标记的持久化通过状态新鲜度，
  以及结构化的 `<gate-state>` 用户可见契约。
- `agents/e2e/reviewer-spawn-conditions.e2e.test.ts`——验证
  审查者门禁被派生或被跳过的条件。

这两个测试都使用合成的工具结果而非真实提供商来驱动代理生成器，
因此无需 API 密钥或网络访问，就能确定性地运行。

<a id="diagnosing-long-test-output"></a><!-- translation-anchor -->

## 诊断冗长的测试输出

对于大型测试套件或输出冗长的失败，先保留完整日志，再提取聚焦的失败视图。不要仅依赖终端工具截断后的摘要，也不要仅依赖 `tail`，因为它可能掩盖第一个失败的断言。

```bash
cd packages/agent-runtime
set -o pipefail
bun test 2>&1 | tee /tmp/openbuff-agent-runtime-test.log >/dev/null
status=${PIPESTATUS[0]}
grep -n -E "\\(fail\\)|error:|Expected|Received|panic|Unhandled" /tmp/openbuff-agent-runtime-test.log | head -120
exit "$status"
```

然后使用 `sed -n '<start>,<end>p' /tmp/openbuff-agent-runtime-test.log`，查看保存日志中所报告行号附近的内容。这样既能保留真实退出状态，又能在命令输出被截断时仍然诊断失败。

<a id="rebuilt-cli-and-context-telemetry-smoke-tests"></a><!-- translation-anchor -->

## 重建 CLI 与上下文遥测冒烟测试

使用 `cd cli && bun run build:binary` 重建打包后的 CLI 之后，请先直接对二进制文件进行冒烟测试，再认定新打包产物已生效：

```bash
cd cli
./bin/openbuff --version
./bin/openbuff --help | sed -n '1,40p'
```

如需从仓库根目录运行真实模型驱动的冒烟测试，请使用简短且不修改文件的提示，并捕获终端输出：

```bash
cli/bin/openbuff --agent base2 "Say READY and stop."
```

预期输出包括 Openbuff 横幅、提示文本和 `READY`。CLI 在回答前仍可能运行 `git_status` 等只读检查。

如需在不使用真实模型的情况下验证消息裁剪上下文遥测，请运行一个小型 Bun harness：导入 `trimMessagesToFitTokenLimit`，创建超出限制的合成历史，其中包含用户/助手消息、待办事项、文件读取、子代理输出和终端输出，并传入一个记录 `debug()` 调用的日志记录器。调试载荷应包含 `contextCategoryTelemetry.before` 和 `.after`，以及各类别的 token/消息计数。
