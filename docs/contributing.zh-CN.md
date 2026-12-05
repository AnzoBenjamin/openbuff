<!-- translation-source: CONTRIBUTING.md; sha256: d9cd8761db423c4f3addd22c4afd9687e198c4a2ed53aeeb04662d69408d79b5 -->
<a id="contributing-to-openbuff"></a><!-- translation-anchor -->

# 为 Openbuff 做贡献

[English](../CONTRIBUTING.md) | 简体中文

你好！感谢你为 Openbuff 做贡献。欢迎提交错误修复、新功能和文档改进。

> **Openbuff 采用本地优先和 BYOK（自带密钥）模式。** 如果你只是想使用自己的 API 密钥来使用或开发 CLI，就**不**需要 Docker、数据库、GitHub OAuth 凭据或额度——只需在 `openbuff.json` 中配置提供商，然后运行 `bun start-cli`。

<a id="getting-started"></a><!-- translation-anchor -->

## 快速开始

<a id="prerequisites"></a><!-- translation-anchor -->

### 前置条件

开始之前，你需要安装以下工具：

1. **Bun**（我们的主要包管理器）：请遵循 [Bun installation guide](https://bun.sh/docs/installation)
2. **Docker**：可选；仅特定的本地集成服务需要它。大多数 CLI/SDK 贡献者不需要。

<a id="setting-up-your-development-environment"></a><!-- translation-anchor -->

### 设置开发环境

1. **克隆仓库**：

   ```bash
   git clone https://github.com/AnzoBenjamin/openbuff.git
   cd openbuff
   ```

2. **配置本地提供商**：

   创建或更新 `openbuff.json`，填写提供商端点、模型路由和
   `apiKeyEnv` 变量名。导出对应的凭据环境变量，
   例如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 或 `OPENROUTER_API_KEY`。
   不要将 API 密钥值放入提交到仓库的配置中。

> **团队成员**：有关共享密钥管理，请参阅 [Infisical Setup Guide](../INFISICAL_SETUP_GUIDE.md)。

3. **安装依赖**：

   ```bash
   bun install
   ```

4. **启动 CLI**：

   ```bash
   bun run start-cli
   # Expected: Welcome to Openbuff! + agent list
   ```

   CLI 以本地/BYOK 模式运行，使用你配置的提供商凭据。不需要 Openbuff 托管的登录、额度、订阅或仪表盘。

<a id="understanding-the-codebase"></a><!-- translation-anchor -->

## 了解代码库

Openbuff 采用 monorepo 结构，包含以下主要软件包。部分包名仍使用 `@codebuff/*` 作为兼容性/内部工作区名称；请勿随意重命名。

- **cli/**：用户交互的 CLI 应用
- **common/**：保留的软件包共用的工具、契约、schema 和类型
- **sdk/**：供程序化使用的 TypeScript SDK
- **agents/**：代理定义文件和模板
- **packages/**：为 CLI/SDK 功能保留的内部运行时与支持软件包
- **evals/**：评估框架和基准测试

<a id="making-contributions"></a><!-- translation-anchor -->

## 参与贡献

<a id="finding-something-to-work-on"></a><!-- translation-anchor -->

### 寻找可参与的工作

不知道从哪里开始？以下是一些很好的切入点：

- **初来乍到？** 查找标有 `good first issue` 的 issue——它们非常适合用来熟悉代码库
- **准备迎接更多挑战？** 看看标有 `help wanted` 的 issue，我们很需要你的专业知识
- **有想法？** 浏览现有的开放 issue，或新建一个 issue 来讨论
- **想聊聊？** 发起一个 [GitHub Issue](https://github.com/AnzoBenjamin/openbuff/issues)——团队很乐意讨论新想法！

<a id="development-workflow"></a><!-- translation-anchor -->

### 开发工作流

1. **Fork 并创建分支**——创建 fork 和新分支
2. **遵循风格指南**——见下文
3. **测试**——添加适当的回归覆盖，并运行受影响工作区的 `bun run test` 脚本
4. **类型检查**——运行 `bun run typecheck`
5. **CI-local 前置门禁**——运行 `bun run check:ci-local`（检查工具定义相对 git HEAD 的偏移——包括已暂存的更改——以及记忆偏移、配置同步和完整的 agents/common 测试套件）。可选：`bun run install:pre-push` 会安装仅限本地的 pre-push 钩子。每个步骤都可通过 `OPENBUFF_CI_LOCAL_STEP_TIMEOUT_MS` 设置时限（单位为毫秒；未设置/`0` = 不超时）。如果运行崩溃并遗留 `.openbuff/ci-local.lock`，该文件会记录持锁进程的 PID（用 `ps -p <pid>` 确认）——没有运行仍在进行后即可删除它。
6. **提交 PR**——清楚描述更改

小型 PR 合并更快。

<a id="code-style-guidelines"></a><!-- translation-anchor -->

### 代码风格指南

我们注重一致性和可读性：

- **全面使用 TypeScript**——有助于发现错误，并让代码自带文档说明
- **明确导入**——使用 `import { thing }`，而不是 `import *`（让打包产物更小！）
- **遵循现有模式**——参考已有代码以保持风格一致
- **复用工具**——检查是否已有满足需求的辅助工具
- **使用 `spyOn()` 测试**——这是我们在测试中模拟函数的首选方式
- **清晰的函数名**——代码应像故事一样易读

<a id="testing"></a><!-- translation-anchor -->

### 测试

测试很重要！以下是运行方式：

在仓库根目录运行：

```bash
bun run test
```

对于 CLI 单元测试，请使用软件包运行器，以应用 CI 的发现流程、
隔离设置和原生资源准备：

```bash
cd cli
bun run test
```

从 `cli/` 运行单个渲染器套件：

```bash
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate src/components/__tests__/subagent-card-layout.test.tsx
```

其他工作区和集成测试调度请参阅 [testing](testing.zh-CN.md)。

**编写测试：** 使用 `spyOn()` 模拟函数（它比 `mock.module()` 更清晰），并始终在 `afterEach()` 块中使用 `mock.restore()` 清理。

<a id="interactive-cli-testing"></a><!-- translation-anchor -->

#### 交互式 CLI 测试

要测试交互式 CLI 功能（用户输入、实时响应），请安装 tmux：

```bash
# macOS
brew install tmux

# Ubuntu/Debian
sudo apt-get install tmux

# Windows (via WSL)
wsl --install
sudo apt-get install tmux
```

运行概念验证以确认环境设置：

```bash
cd cli
bun run test:tmux-poc
```

完整的交互式测试文档请参阅 [cli/src/**tests**/README.md](../cli/src/__tests__/README.md)。

<a id="commit-messages"></a><!-- translation-anchor -->

### 提交消息

我们使用约定式提交格式：

```
feat: add new agent for React component generation
fix: resolve WebSocket connection timeout
docs: update API documentation
test: add unit tests for file operations
```

<a id="areas-where-we-need-help"></a><!-- translation-anchor -->

## 需要帮助的领域

<a id="-agent-development"></a><!-- translation-anchor -->

### **代理开发**

在 `agents/` 中为不同的语言、框架或工作流构建代理。

<a id="-tool-system"></a><!-- translation-anchor -->

### **工具系统**

为 `common/src/tools` 和 SDK 辅助工具添加能力：文件操作、API 集成、开发环境辅助工具。

<a id="-sdk-improvements"></a><!-- translation-anchor -->

### **SDK 改进**

为 `sdk/` 添加新方法、更完善的 TypeScript 支持和集成示例。

<a id="-cli"></a><!-- translation-anchor -->

### **CLI**

改进 `cli/`：更好的命令、错误消息和交互功能。

<a id="getting-help"></a><!-- translation-anchor -->

## 获取帮助

**环境设置有问题？**

- **脚本错误？** 再次确认所有命令都使用 bun
- **使用 Infisical？** 团队密钥管理请参阅 [Infisical Setup Guide](../INFISICAL_SETUP_GUIDE.md)

**有疑问？** 发起一个 [GitHub Issue](https://github.com/AnzoBenjamin/openbuff/issues)——我们很友善，始终乐于提供帮助！

<a id="resources"></a><!-- translation-anchor -->

## 资源

- **文档**：参阅 [文档目录](README.md) 目录和 [AGENTS.md](../AGENTS.md)
- **社区与支持**：[GitHub Issues](https://github.com/AnzoBenjamin/openbuff/issues)
- **报告问题**：[GitHub Issues](https://github.com/AnzoBenjamin/openbuff/issues)
