# Openbuff documentation / 文档导航

Openbuff is a local-first coding CLI and SDK. The overview, CLI guide, and technical references below are available in English and Simplified Chinese. Language links on each reference preserve section navigation. Code examples, commands, API names, and configuration keys are kept identical across reference translations.

Openbuff 是本地优先的编程 CLI 和 SDK。项目概览、CLI 指南及以下技术参考均提供英文和简体中文版本。各参考页的语言链接保留章节导航；翻译中的代码示例、命令、API 名称和配置键与英文保持一致。

## Start here / 从这里开始

| Need / 需求 | English | 简体中文 |
| --- | --- | --- |
| Product overview and installation / 概览与安装 | [README](../README.md) | [README](../README.zh-CN.md) |
| Complete CLI workflow / 完整 CLI 流程 | [CLI guide](./cli-guide.md) | [CLI 使用指南](./cli-guide.zh-CN.md) |
| First provider connection / 首次连接 | [Getting started](./getting-started.md) | [快速入门](./getting-started.zh-CN.md) |

## Configuration and daily operation / 配置与日常操作

| Reference / 参考 | English | 简体中文 |
| --- | --- | --- |
| File discovery, merging, provider APIs, accounts/routes, reasoning, hooks, approvals and sandbox / 配置发现、合并、提供商、账号路由、推理、钩子、审批与沙箱 | [Configuration](./configuration.md) | [配置参考](./configuration.zh-CN.md) |
| Local setup, plans, linking, managed workers, Jobs, services, ACP and usage / 本地设置、计划、关联会话、托管工作智能体、Jobs、服务、ACP 与用量 | [Local/BYOK mode](./local-mode.md) | [本地/BYOK 模式](./local-mode.zh-CN.md) |
| Profile paths, credentials and runtime environment / 配置路径、凭据与运行环境 | [Environment variables](./environment-variables.md) | [环境变量](./environment-variables.zh-CN.md) |
| Agent definitions, tools, skills/MCP, reviews and events / 智能体定义、工具、技能与 MCP、审查及事件 | [Agents and tools](./agents-and-tools.md) | [智能体与工具](./agents-and-tools.zh-CN.md) |
| Read-before-edit evidence and file-operation outcomes / 先读后改证据与文件操作结果 | [Deterministic edit system](./deterministic-edit-system.md) | [确定性编辑系统](./deterministic-edit-system.zh-CN.md) |
| Source discovery, durable memory, recall, procedures and validation / 源码发现、持久化记忆、召回、流程规则与验证 | [Repository intelligence](./repository-intelligence.md) | [仓库智能与持久化记录](./repository-intelligence.zh-CN.md) |

## SDK and development / SDK 与开发

| Reference / 参考 | English | 简体中文 |
| --- | --- | --- |
| Host configuration, agents, events, schema output, continuation and cancellation / 宿主配置、智能体、事件、结构化输出、继续与取消 | [SDK README](../sdk/README.md) | [SDK 使用参考](../sdk/README.zh-CN.md) |
| CLI source development, renderer checks and binary assets / CLI 源码开发、渲染检查与二进制资源 | [CLI package](../cli/README.md) | [CLI 包说明](../cli/README.zh-CN.md) |
| Pinned runtimes, builds and pre-push checks / 固定运行时、构建与推送前检查 | [Development](./development.md) | [开发指南](./development.zh-CN.md) |
| Workspace runners, isolation, DI and terminal tests / 工作区运行器、隔离、依赖注入与终端测试 | [Testing](./testing.md) | [测试指南](./testing.zh-CN.md) |
| Package graph and execution patterns / 包依赖图与执行模式 | [Architecture](./architecture.md) | [架构概览](./architecture.zh-CN.md) |
| CLI → SDK → runtime → provider lifecycle / CLI → SDK → 运行时 → 提供商生命周期 | [Request flow](./request-flow.md) | [请求流程](./request-flow.zh-CN.md) |
| Contribution workflow / 贡献流程 | [Contributing](../CONTRIBUTING.md) | [贡献指南](./contributing.zh-CN.md) |

[AGENTS.md](../AGENTS.md) remains the executable repository instruction source; translations of product documentation do not replace its instructions.

[AGENTS.md](../AGENTS.md) 仍是仓库的智能体指令来源；产品文档翻译不替代其中的指令。

## Migration, historical material, and proposals / 迁移、历史记录与提案

These pages retain their original historical, proposal, or readiness status. A translated plan is not evidence of shipped behavior or approval to remove compatibility.

以下页面保留原有的历史记录、提案或就绪评估性质；翻译不会使计划成为已发布功能的证据，也不构成移除兼容性的批准。

| Reference / 参考 | English | 简体中文 |
| --- | --- | --- |
| Supported compatibility names and migration / 兼容名称与迁移 | [Codebuff → Openbuff](./codebuff-to-openbuff-migration.md) | [迁移指南](./codebuff-to-openbuff-migration.zh-CN.md) |
| Future Memory V1 removal readiness / 未来 Memory V1 移除就绪评估 | [Readiness plan](./memory-v1-removal-readiness.md) | [就绪计划](./memory-v1-removal-readiness.zh-CN.md) |
| Historical hosted Codebuff auth / 历史托管 Codebuff 认证 | [Authentication](./authentication.md) | [认证流程](./authentication.zh-CN.md) |
| Provider/model setup design proposal / 提供商与模型设置设计提案 | [UX proposal](./openbuff-provider-model-setup-ux.md) | [UX 提案](./openbuff-provider-model-setup-ux.zh-CN.md) |
| Historical UI design and acceptance overview / 历史 UI 设计与验收概览 | [CLI overhaul](./design/cli-overhaul/README.md) | [CLI 改版](./design/cli-overhaul/README.zh-CN.md) |
| Project goal / 项目目标 | [Goal](./goal.md) | [项目目标](./goal.zh-CN.md) |

Use `openbuff --help`, `openbuff <command> --help`, and TUI `/help` to inspect the active interfaces. Shell commands, slash commands, agent tools, and SDK APIs are different surfaces.

使用 `openbuff --help`、`openbuff <command> --help` 和 TUI `/help` 检查实际可用接口。Shell 命令、斜杠命令、智能体工具与 SDK API 是不同的接口。

Translation maintenance: `bun scripts/check-doc-translations.ts` verifies matching section structure, identical fenced examples, and source-version digests for the technical reference pairs. A source change requires reviewing the corresponding translation, not merely updating its digest. Audits, raw acceptance records and linked design artifacts retain their original languages.

翻译维护：`bun scripts/check-doc-translations.ts` 检查技术参考配对的章节结构、代码块一致性与源版本摘要。英文变动后必须审阅对应译文，不能只更新摘要。审计报告、原始验收记录和链接的设计产物保留原始语言。
