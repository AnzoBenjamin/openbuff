<!-- translation-source: cli/README.md; sha256: 3039dfc3e4b9ab4470c3da7db11a0182fdb34fc41d10a265454448e427fa56ea -->
<a id="openbuff-cli-package"></a><!-- translation-anchor -->

# Openbuff CLI 软件包

[English](README.md) | 简体中文

此工作区包含 Openbuff 基于 OpenTUI/React 的终端客户端。其私有工作区名称为 `@codebuff/cli`；已发布的软件包为 [`@openbuff/cli`](https://www.npmjs.com/package/@openbuff/cli)。

关于产品使用方式，请阅读 **[English CLI guide](../docs/cli-guide.md)** 或 **[简体中文 CLI 使用指南](../docs/cli-guide.zh-CN.md)**。根目录的 [English](../README.md) 和 [Chinese](../README.zh-CN.md) README 介绍安装、提供商、模式、代理、自动化及 SDK。

<a id="install-the-published-cli"></a><!-- translation-anchor -->

## 安装已发布的 CLI

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

在 TUI 中运行 `/setup`，检查提供商/模型配置，然后使用 `/provider status` 和 `/models`。shell 命令 `openbuff provider doctor` 会检查本地就绪状态，不发起模型请求。[Getting started](../docs/getting-started.zh-CN.md) 介绍凭据与作用域。

终端客户端包含聊天、Workspace、Agents、Jobs、输出检查、规划、提供商路由、扩展、上下文和记忆视图。已加入的代理会独立发布多行最终结果，并在可用时提供观测到的实例级遥测。高级协调和原生执行功能取决于宿主机/平台；用户指南列出了这些边界。

<a id="develop-from-source"></a><!-- translation-anchor -->

## 从源码开发

请使用仓库 `.bun-version` 指定的 **Bun 1.4.4**。在 monorepo 根目录安装依赖：

```sh
bun install
bun run start-cli
```

或者从此目录运行软件包任务：

```sh
bun run dev
```

开发任务会重新生成捆绑代理，并针对仓库根目录启动 CLI。推理仍然需要提供商凭据和已配置的路由；无需额外的 Openbuff 服务。

<a id="validate"></a><!-- translation-anchor -->

## 验证

在 `cli/` 中运行：

```sh
bun run test
bun run typecheck
```

请使用软件包测试运行器：它会应用隔离工作进程、OpenTUI 资源准备，以及与 CI 相同的单元测试发现流程。单独运行 `bun test` 无法复现该调度。

在 tmux 可用时：

```sh
bun run test:integration
```

对于聚焦的渲染器测试，请保留资源预加载：

```sh
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate src/components/__tests__/subagent-card-layout.test.tsx
```

参阅 [testing](../docs/testing.zh-CN.md) 和 [CLI test infrastructure](src/__tests__/README.md)。通过 tmux 驱动输入时，请使用括号粘贴传入字面文本，而不要依赖普通的 `send-keys` 键入。

<a id="build-and-run"></a><!-- translation-anchor -->

## 构建与运行

在 monorepo 根目录运行：

```sh
bun --no-env-file --no-install cli/scripts/build-binary.ts openbuff 1.0.0 --smoke-built-binary
cli/bin/openbuff --help
```

在 `cli/` 中也可以使用 `bun run build:binary`。构建输出包含可执行文件，以及解析器语法、查询、清单、ripgrep 和为目标选择的仓库智能后端。手动安装二进制文件时，请保留与之匹配的同目录资源；仅复制可执行文件是不够的。参阅 [release assets](../docs/development.zh-CN.md#tree-sitter-release-assets)。

<a id="find-implementation-and-reference-material"></a><!-- translation-anchor -->

## 查找实现与参考资料

| 领域 | 位置 |
| --- | --- |
| 入口与 shell 参数 | `cli/src/index.tsx`, `cli/src/cli-args.ts` |
| 聊天/输入编辑器与运行生命周期 | `cli/src/chat.tsx`, `cli/src/hooks/use-send-message.ts`, `cli/src/utils/sdk-event-handlers.ts` |
| 斜杠命令目录与处理程序 | `cli/src/data/slash-commands.ts`, `cli/src/commands/command-registry.ts` |
| 代理卡片与结果渲染 | `cli/src/components/blocks/` |
| Workspace、Agents、Jobs、输出阅读器 | `cli/src/components/` |
| 提供商与模型配置 UI | `cli/src/utils/openbuff-provider.ts`, `cli/src/components/` |
| 持久化的 UI 偏好设置与聊天状态 | `cli/src/state/`, `cli/src/utils/settings.ts` |

修改跨软件包契约前，请阅读 [architecture](../docs/architecture.zh-CN.md)、[request flow](../docs/request-flow.zh-CN.md)、[configuration](../docs/configuration.zh-CN.md) 和 [agents/tools](../docs/agents-and-tools.zh-CN.md)。[development guide](../docs/development.zh-CN.md) 介绍了仓库的推送前检查。
