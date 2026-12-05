<!-- translation-source: docs/codebuff-to-openbuff-migration.md; sha256: 815307b8ba1fe256c4980bdc42c62ec93cfc4187a01ec813999bf4b43b64440b -->
<a id="codebuff--openbuff-migration-reference"></a><!-- translation-anchor -->

# CODEBUFF → OPENBUFF 迁移参考

[English](codebuff-to-openbuff-migration.md) | 简体中文

> **目的：** 本文档列出 Openbuff 代码库中每一处 CODEBUFF→OPENBUFF 迁移点。可用它评估迁移进度、识别剩余工作，并在添加应使用 Openbuff 品牌的新功能时避免回归。

<a id="overview"></a><!-- translation-anchor -->

## 概述

Openbuff 是 Codebuff 的分支，专注于本地优先、自带密钥（BYOK）的使用方式。当前状态：

- **Openbuff 名称**（`OPENBUFF_*`、`openbuff.json`、`openbuff` 二进制文件）是主要名称；对于路由/配置路径，它们也是唯一名称。
- **Codebuff 名称**（`CODEBUFF_*`、`codebuff.json`、`codebuff` 二进制文件）仅在下表明确标注的位置，作为兼容别名**有选择地保留**。BYOK 旧版清理已**移除**路由/配置别名（`CODEBUFF_LOCAL_MODE`、`CODEBUFF_PROVIDER_CONFIG`、`codebuff.json`、`~/.config/manicode/*`、`~/.config/openbuff-<env>/`）——这些名称不再有效，也没有迁移兼容层（现有用户需重新认证）。
- 代码库使用 `isLocalMode()` 检测 BYOK 模式，并据此确定品牌名称。

<a id="migration-philosophy"></a><!-- translation-anchor -->

### 迁移理念

- **以 Openbuff 名称为准**——使用 `OPENBUFF_*` 环境变量、`openbuff.json` 路径和 `openbuff` 品牌名称。
- **保留的 Codebuff 别名仅用于兼容**——只在下表标为 `✅ Alias` 的位置保持其可用；不要引入新的别名。
- **已清理的 Codebuff/Manicode 别名已被移除**——不要重新引入已移除的路由/配置别名；应改为显示明确的配置错误（参阅 `docs/configuration.md`）。
- **品牌名称动态确定**——Openbuff 应是默认面向用户的品牌；旧版 Codebuff 名称只应在说明保留的兼容接口时出现。

<a id="branding-checklist"></a><!-- translation-anchor -->

### 品牌检查清单

添加或编辑面向用户的文档、示例、CLI 帮助文本、网站文案或模板文件时：

- 产品品牌和正文使用 **Openbuff**。
- 新命令、环境变量和配置示例使用 `openbuff`、`OPENBUFF_*` 和 `openbuff.json`。
- 仅在它们确实是已实现的兼容/API 名称时，保留 `@codebuff/*`、`CodebuffClient`、`CODEBUFF_*`、`codebuff.json`、`codebuff-local-cli` 和 `codebuff/*` 智能体 ID。
- 将兼容名称明确标记为旧版名称、兼容名称或当前 SDK/工作区名称。
- 除非上下文明确涉及历史或兼容性，否则不要引导用户前往上游 Codebuff 仓库、问题跟踪、文档、支持渠道或 Star 徽章链接。
- 如果文档中介绍了新的 `OPENBUFF_*` 别名，先验证代码中已实现该别名。

---

<a id="1-environment-variables"></a><!-- translation-anchor -->

## 1. 环境变量

<a id="11-local-mode-control"></a><!-- translation-anchor -->

### 1.1 本地模式控制

| 变量              | 状态                  | 文件                                 |
| --------------------- | ----------------------- | ------------------------------------ |
| `OPENBUFF_LOCAL_MODE` | ✅ 主要名称              | `common/src/constants/local-mode.ts` |
| `CODEBUFF_LOCAL_MODE` | ❌ 已移除（BYOK 清理） | `common/src/constants/local-mode.ts` |

**详情：** `isLocalModeEnabled()` 检查 `OPENBUFF_LOCAL_MODE`，默认值为 `true`（开启本地模式）。`CODEBUFF_LOCAL_MODE` 回退已在 BYOK 旧版清理中移除。

```
common/src/constants/local-mode.ts
  - OPENBUFF_LOCAL_MODE_ENV_VAR = 'OPENBUFF_LOCAL_MODE'
```

<a id="12-provider-config-path"></a><!-- translation-anchor -->

### 1.2 提供商配置路径

| 变量                   | 状态                  | 文件                         |
| -------------------------- | ----------------------- | ---------------------------- |
| `OPENBUFF_PROVIDER_CONFIG` | ✅ 主要名称              | `sdk/src/provider-config.ts` |
| `CODEBUFF_PROVIDER_CONFIG` | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts` |

<a id="13-api-key"></a><!-- translation-anchor -->

### 1.3 API 密钥

| 变量           | 状态                    | 文件                                              |
| ------------------ | ------------------------- | ------------------------------------------------- |
| `OPENBUFF_API_KEY` | ✅ 主要名称                | `sdk/src/env.ts`                                  |
| `CODEBUFF_API_KEY` | ✅ 兼容回退 | `sdk/src/env.ts`, `common/src/constants/paths.ts` |

**详情：** SDK 通过 `process.env.OPENBUFF_API_KEY ?? process.env.CODEBUFF_API_KEY`（`sdk/src/env.ts`）解析 API 密钥，因此 `OPENBUFF_API_KEY` 是主要名称，`CODEBUFF_API_KEY` 是唯一保留的运行时回退。它用于旧版/托管 Codebuff API 认证和实时集成测试。BYOK 模式不需要它。

```
sdk/src/env.ts
  - return process.env.OPENBUFF_API_KEY ?? process.env.CODEBUFF_API_KEY
common/src/constants/paths.ts
  - API_KEY_ENV_VAR = 'CODEBUFF_API_KEY'
```

### 1.4 BYOK OpenRouter

| 变量                   | 状态       | 文件                           |
| -------------------------- | ------------ | ------------------------------ |
| `CODEBUFF_BYOK_OPENROUTER` | ⚠️ 唯一名称 | `common/src/constants/byok.ts` |

**详情：** 请求头为 `x-openrouter-api-key`。此环境变量从未添加过 Openbuff 别名。

<a id="15-chatgpt-oauth-token"></a><!-- translation-anchor -->

### 1.5 ChatGPT OAuth 令牌

| 变量                       | 状态                                        | 文件                                                            |
| ------------------------------ | --------------------------------------------- | --------------------------------------------------------------- |
| `CODEBUFF_CHATGPT_OAUTH_TOKEN` | ✅ 兼容回退（旧名称优先） | `common/src/constants/chatgpt-oauth.ts`, `sdk/src/env.ts`       |
| `OPENBUFF_CHATGPT_OAUTH_TOKEN` | ✅ 别名                                      | `common/src/constants/chatgpt-oauth.ts`, `common/src/env-ci.ts` |

**详情：** SDK 通过 `process.env.CODEBUFF_CHATGPT_OAUTH_TOKEN ?? process.env.OPENBUFF_CHATGPT_OAUTH_TOKEN`（`sdk/src/env.ts`）解析 ChatGPT OAuth 令牌。注意，这里的优先级与 API 密钥**相反**：旧版 `CODEBUFF_*` 名称优先于 `OPENBUFF_*` 别名（原有的不一致行为）。`common/src/env-ci.ts` 将两者都映射到 CI 环境契约中。

<a id="16-ciinternal-variables"></a><!-- translation-anchor -->

### 1.6 CI/内部变量

| 变量                           | 状态                    | 文件                                                        | 说明                                                                                                                                                  |
| ---------------------------------- | ------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CODEBUFF_GITHUB_ACTIONS`          | ⚠️ 唯一名称              | `common/src/env.ts`                                         | `IS_CI` 检查                                                                                                                                          |
| `CODEBUFF_GITHUB_TOKEN`            | ✅ 兼容回退 | `cli/scripts/release.ts`                                    | 发布脚本先读取 `OPENBUFF_GITHUB_TOKEN`（主要名称），再读取 `CODEBUFF_GITHUB_TOKEN`（回退）；评估/CI 脚本仍仅使用 `CODEBUFF_GITHUB_TOKEN` |
| `CODEBUFF_IS_BINARY`               | ⚠️ 唯一名称              | `cli/scripts/build-binary.ts`                               | 构建标志                                                                                                                                             |
| `CODEBUFF_CLI_VERSION`             | ⚠️ 唯一名称              | `cli/scripts/build-binary.ts`                               | 构建标志                                                                                                                                             |
| `CODEBUFF_CLI_TARGET`              | ⚠️ 唯一名称              | `cli/scripts/build-binary.ts`                               | 构建标志                                                                                                                                             |
| `CODEBUFF_CLI_EDITOR`              | ⚠️ 唯一名称              | `cli/src/types/env.ts`, `common/src/types/contracts/env.ts` | CLI 编辑器覆盖设置                                                                                                                                    |
| `CODEBUFF_EDITOR`                  | ⚠️ 唯一名称              | `cli/src/types/env.ts`                                      | 回退编辑器                                                                                                                                        |
| `OPENBUFF_GIT_BASH_PATH`           | ✅ 主要名称                | `sdk/src/tools/run-terminal-command.ts`                     | Windows bash.exe 路径覆盖设置；回退到 `CODEBUFF_GIT_BASH_PATH`                                                                                 |
| `CODEBUFF_GIT_BASH_PATH`           | ✅ 兼容回退 | `sdk/src/tools/run-terminal-command.ts`                     | 旧版 Windows bash.exe 路径覆盖设置                                                                                                                  |
| `CODEBUFF_FULL_TELEMETRY`          | ⚠️ 唯一名称              | `common/src/util/analytics-sampling.ts`                     | 调试遥测                                                                                                                                        |
| `CODEBUFF_RG_PATH`                 | ⚠️ 唯一名称              | `sdk/src/env.ts`                                            | Ripgrep 二进制文件路径                                                                                                                                    |
| `CODEBUFF_WASM_DIR`                | ⚠️ 唯一名称              | `sdk/src/env.ts`                                            | WASM 目录                                                                                                                                         |
| `CODEBUFF_NPM_REGISTRY`            | ⚠️ 唯一名称              | `cli/scripts/build-binary.ts`                               | 构建标志                                                                                                                                             |
| `NEXT_PUBLIC_CODEBUFF_APP_URL`     | ⚠️ 必填的主要字段 | `common/src/env-schema.ts`                                  | Web 应用 URL                                                                                                                                            |
| `NEXT_PUBLIC_OPENBUFF_APP_URL`     | ✅ 可选别名字段   | `common/src/env-schema.ts`                                  | 可选的客户端公开环境字段；当前主要应用 URL 访问器仍读取 `NEXT_PUBLIC_CODEBUFF_APP_URL`                                          |
| `NEXT_PUBLIC_CODEBUFF_BACKEND_URL` | ⚠️ 唯一名称              | `scripts/cleanup-worktree.ts`                               | 后端 URL                                                                                                                                            |

> ⚠️ **关于 `NEXT_PUBLIC_*` 变量的说明：** 这些是构建时/客户端环境变量，必须在环境模式、环境夹具及所有访问器之间保持协调。`NEXT_PUBLIC_OPENBUFF_APP_URL` 已被接受为可选模式字段，但 `NEXT_PUBLIC_CODEBUFF_APP_URL` 仍是当前应用 URL 访问器使用的必填主要字段。更多 `OPENBUFF_*` 别名应在独立的构建配置迁移阶段处理。

**待办：** 考虑为最常用的变量添加 `OPENBUFF_*` 别名（至少包括 `OPENBUFF_CLI_VERSION`、`OPENBUFF_IS_BINARY`）。 <!-- allow-todo -->

---

<a id="2-config-file-paths"></a><!-- translation-anchor -->

## 2. 配置文件路径

<a id="21-provider-config-files"></a><!-- translation-anchor -->

### 2.1 提供商配置文件

| 路径                                      | 状态                  | 文件                         |
| ----------------------------------------- | ----------------------- | ---------------------------- |
| `openbuff.json`（项目目录及祖先目录） | ✅ 主要名称              | `sdk/src/provider-config.ts` |
| `codebuff.json`（项目目录）             | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts` |

<a id="22-global-config-directories"></a><!-- translation-anchor -->

### 2.2 全局配置目录

| 路径                                            | 状态                  | 文件                                                     |
| ----------------------------------------------- | ----------------------- | -------------------------------------------------------- |
| `~/.config/openbuff/`                           | ✅ 主要名称              | `sdk/src/provider-config.ts`（`getOpenbuffConfigDirs()`） |
| `~/.config/openbuff/provider-config.json`       | ✅ 主要名称              | `sdk/src/provider-config.ts`                             |
| `~/.config/openbuff/openbuff.json`              | ✅ 主要名称              | `sdk/src/provider-config.ts`                             |
| `~/.config/openbuff-<env>/`                     | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts`                             |
| `~/.config/openbuff-<env>/provider-config.json` | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts`                             |
| `~/.config/openbuff-<env>/openbuff.json`        | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts`                             |
| `~/.config/manicode/provider-config.json`       | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts`                             |
| `~/.config/manicode/codebuff.json`              | ❌ 已移除（BYOK 清理） | `sdk/src/provider-config.ts`                             |

> 📝 **关于 `manicode` / 环境后缀路径的说明：** `~/.config/manicode/` 目录（来自 **Manicode** 项目——一个独立的、更早的分支）以及带环境后缀的 `~/.config/openbuff-<env>/` 变体已在 BYOK 旧版清理中移除，因此 `~/.config/openbuff/` 成为唯一的全局配置目录。没有迁移兼容层；现有用户需通过 `/setup` 或 `/provider connect codex` 重新认证。参阅 [docs/configuration.md](configuration.zh-CN.md)。

**详情：** 提供商配置的发现顺序定义在 `loadProviderConfigSync()` 中。当前目录和祖先目录中只会搜索 `openbuff.json`。

```
sdk/src/provider-config.ts
  - PROVIDER_CONFIG_ENV_VAR = 'OPENBUFF_PROVIDER_CONFIG'
  - PROVIDER_CONFIG_FILE_NAME = 'openbuff.json'
  - GLOBAL_PROVIDER_CONFIG_FILE_NAME = 'provider-config.json'
  - getOpenbuffConfigDirs() returns [getConfigDir()]  // ~/.config/openbuff only
  - getConfigDir() returns ~/.config/openbuff (no env suffix)
```

---

<a id="3-constants"></a><!-- translation-anchor -->

## 3. 常量

<a id="31-byok-constants"></a><!-- translation-anchor -->

### 3.1 BYOK 常量

| 常量                  | 值                        | 状态       | 文件                           |
| ------------------------- | ---------------------------- | ------------ | ------------------------------ |
| `BYOK_OPENROUTER_HEADER`  | `'x-openrouter-api-key'`     | ⚠️ 唯一名称 | `common/src/constants/byok.ts` |
| `BYOK_OPENROUTER_ENV_VAR` | `'CODEBUFF_BYOK_OPENROUTER'` | ⚠️ 唯一名称 | `common/src/constants/byok.ts` |

<a id="32-local-mode-constants"></a><!-- translation-anchor -->

### 3.2 本地模式常量

| 常量                      | 值                    | 状态                  | 文件                                 |
| ----------------------------- | ------------------------ | ----------------------- | ------------------------------------ |
| `OPENBUFF_LOCAL_MODE_ENV_VAR` | `'OPENBUFF_LOCAL_MODE'`  | ✅ 主要名称              | `common/src/constants/local-mode.ts` |
| `CODEBUFF_LOCAL_MODE_ENV_VAR` | `'CODEBUFF_LOCAL_MODE'`  | ❌ 已移除（BYOK 清理） | `common/src/constants/local-mode.ts` |
| `LOCAL_MODE_API_KEY`          | `'openbuff-local-mode'`  | ✅ Openbuff             | `common/src/constants/local-mode.ts` |
| `LOCAL_MODE_USER_ID`          | `'local-user'`           | — 通用               | `common/src/constants/local-mode.ts` |
| `LOCAL_MODE_USER_EMAIL`       | `'local@openbuff.local'` | ✅ Openbuff             | `common/src/constants/local-mode.ts` |

<a id="33-api-key"></a><!-- translation-anchor -->

### 3.3 API 密钥

| 常量          | 值                | 状态       | 文件                            |
| ----------------- | -------------------- | ------------ | ------------------------------- |
| `API_KEY_ENV_VAR` | `'CODEBUFF_API_KEY'` | ⚠️ 唯一名称 | `common/src/constants/paths.ts` |

### 3.4 ChatGPT OAuth

| 常量                               | 值                            | 状态                         | 文件                                    |
| -------------------------------------- | -------------------------------- | ------------------------------ | --------------------------------------- |
| `CHATGPT_OAUTH_TOKEN_ENV_VAR`          | `'CODEBUFF_CHATGPT_OAUTH_TOKEN'` | ✅ 主要名称（旧名称优先） | `common/src/constants/chatgpt-oauth.ts` |
| `OPENBUFF_CHATGPT_OAUTH_TOKEN_ENV_VAR` | `'OPENBUFF_CHATGPT_OAUTH_TOKEN'` | ✅ 别名                       | `common/src/constants/chatgpt-oauth.ts` |

<a id="35-analytics-events"></a><!-- translation-anchor -->

### 3.5 分析事件

| 事件                          | 状态           | 文件                                       |
| ------------------------------ | ---------------- | ------------------------------------------ |
| `UPDATE_CODEBUFF_FAILED`       | ⚠️ Codebuff 名称 | `common/src/constants/analytics-events.ts` |
| `CODEBUFF_REFERRER_ATTRIBUTED` | ⚠️ Codebuff 名称 | `common/src/constants/analytics-events.ts` |

---

<a id="4-binary--brand-naming"></a><!-- translation-anchor -->

## 4. 二进制文件与品牌命名

<a id="41-brand-name-resolution-pattern"></a><!-- translation-anchor -->

### 4.1 品牌名称解析模式

在整个 CLI 代码库中，品牌名称都是动态解析的：

```typescript
// Compatibility pattern in retained CLI surfaces:
const brandName = isLocalMode() ? 'Openbuff' : 'Codebuff'
const cliName = isLocalMode() ? 'openbuff' : 'codebuff'
```

<a id="42-files-using-dynamic-branding"></a><!-- translation-anchor -->

### 4.2 使用动态品牌名称的文件

| 文件                                            | 用途                                         |
| ----------------------------------------------- | --------------------------------------------- |
| `cli/src/hooks/use-send-message.ts`（约第 368 行） | 错误消息中的品牌名称                        |
| `cli/src/hooks/use-exit-handler.ts`（约第 31 行）  | “要稍后继续此会话，请运行：<name>” |
| `cli/src/hooks/use-send-message.ts`（约第 368 行） | 分析中的产品名称                        |
| `cli/src/hooks/use-exit-handler.ts`（约第 31 行）  | 登录标题和“运行 <name> 以开始”        |
| `cli/src/utils/terminal-title.ts`（约第 18 行）    | 终端窗口标题前缀                  |
| `cli/src/utils/chatgpt-oauth.ts`（约第 125 行）    | OAuth 界面中的品牌名称                             |
| `cli/src/commands/init.ts`（约第 20 行）           | 初始化中的品牌名称                       |

<a id="43-cli-entry-point"></a><!-- translation-anchor -->

### 4.3 CLI 入口

| 文件                | 详情                                                         |
| ------------------- | -------------------------------------------------------------- |
| `cli/src/index.tsx` | 描述：`'Openbuff CLI - local/BYOK AI coding assistant'` |
| `cli/src/index.tsx` | 标志：`--local` 用于本地/BYOK 模式（兼容）            |

<a id="44-binary-names"></a><!-- translation-anchor -->

### 4.4 二进制文件名称

| 二进制文件     | 状态                                                               |
| ---------- | -------------------------------------------------------------------- |
| `openbuff` | ✅ 主要二进制文件名称                                               |
| `codebuff` | ✅ 兼容别名（在此分支仍构建旧二进制文件名称期间） |

---

<a id="5-package-names--sdk"></a><!-- translation-anchor -->

## 5. 包名称与 SDK

<a id="51-published-package"></a><!-- translation-anchor -->

### 5.1 已发布的包

| 名称            | 状态                 | 文件               |
| --------------- | ---------------------- | ------------------ |
| `@openbuff/sdk` | ✅ 主要名称（已发布） | `sdk/package.json` |

> **说明：** npm 上旧的 `@codebuff/sdk` 包是上游 Codebuff 的包，不是此分支的包。此分支发布和使用的是 `@openbuff/sdk`。

<a id="52-sdk-client-class"></a><!-- translation-anchor -->

### 5.2 SDK 客户端类

| 名称             | 状态                 | 文件                |
| ---------------- | ---------------------- | ------------------- |
| `OpenbuffClient` | ✅ 主要名称             | `sdk/src/client.ts` |
| `CodebuffClient` | ✅ 兼容别名 | `sdk/src/client.ts` |

**详情：** `OpenbuffClient` 和 `CodebuffClient` 均从 `@openbuff/sdk` 导出；`OpenbuffClient` 是主要类，`CodebuffClient` 是保留的兼容别名。

<a id="53-import-paths"></a><!-- translation-anchor -->

### 5.3 导入路径

所有内部包都使用 `@codebuff/*` 导入路径（已发布的 SDK 是 `@openbuff/sdk`，见上文 5.1）：

| 包                   | 状态                           |
| ------------------------- | -------------------------------- |
| `@codebuff/common`        | ⚠️ Codebuff 名称（仅内部使用） |
| `@codebuff/internal`      | ⚠️ Codebuff 名称（仅内部使用） |
| `@codebuff/agent-runtime` | ⚠️ Codebuff 名称（仅内部使用） |
| `@codebuff/code-map`      | ⚠️ Codebuff 名称（仅内部使用） |
| `@codebuff/indexer`       | ⚠️ Codebuff 名称（仅内部使用） |

**待办：** 这些需要大量迁移工作（重命名 package.json 中的包名、重写数百个文件中的导入）。 <!-- allow-todo -->

### 5.4 SDK README

`sdk/README.md` 说明该包以 `@openbuff/sdk` 发布，`OpenbuffClient` 为主要导出，`CodebuffClient` 保留为兼容别名。

---

<a id="6-config-file-format"></a><!-- translation-anchor -->

## 6. 配置文件格式

<a id="61-json-config-keys"></a><!-- translation-anchor -->

### 6.1 JSON 配置键

配置文件格式在聊天补全请求中使用 `codebuff_metadata` 作为键名：

```typescript
// sdk/src/impl/llm.ts (line ~1045)
extraCodebuffMetadata?: Record<string, string>
```

> ⚠️ **警告：`codebuff_metadata` 是兼容性传输协议键。**
> SDK/客户端兼容代码仍在使用此字段名。将其重命名为 `openbuff_metadata` 需要协调 SDK/客户端迁移。在没有兼容性方案的情况下，**不要**重命名它。

<a id="62-config-file-content"></a><!-- translation-anchor -->

### 6.2 配置文件内容

`openbuff.json` / `codebuff.json` 中的配置键以提供商为中心，键名不包含“Codebuff”（`providers`、`defaultModel`、`modes`、`agents`）。这些键本身已不受此次迁移影响。

---

<a id="7-system-prompt-placeholders"></a><!-- translation-anchor -->

## 7. 系统提示词占位符

<a id="71-template-placeholders"></a><!-- translation-anchor -->

### 7.1 模板占位符

系统提示词基础设施使用在运行时替换的 `CODEBUFF_*` 占位符：

| 占位符                     | 文件                       |
| ------------------------------- | -------------------------- |
| `{CODEBUFF_TOOLS_PROMPT}`       | 多个智能体定义 |
| `{CODEBUFF_AGENTS_PROMPT}`      | 多个智能体定义 |
| `{CODEBUFF_FILE_TREE_PROMPT}`   | 多个智能体定义 |
| `{CODEBUFF_SYSTEM_INFO_PROMPT}` | 多个智能体定义 |
| `{CODEBUFF_GIT_CHANGES_PROMPT}` | 多个智能体定义 |

**详情：** 这些占位符在 `.agents/types/secret-agent-definition.ts` 中使用 `{CODEBUFF_${name}}` 模式定义。

**待办：** 考虑重命名为 `{OPENBUFF_*}` 或改为通用名称，但由于它们属于内部实现，因此优先级较低。 <!-- allow-todo -->

---

<a id="8-removed-free-mode-product-surfaces"></a><!-- translation-anchor -->

## 8. 已移除的免费模式产品功能

上游免费模式 Web 产品、等候室、托管认证和实例元数据流程已从当前 Openbuff 中移除。Openbuff 本地/BYOK 模式直接路由到用户配置的提供商，不需要产品准入、托管会话或免费模式队列元数据。

---

<a id="9-documentation-references"></a><!-- translation-anchor -->

## 9. 文档引用

<a id="91-files-still-mentioning-codebuff-heavily"></a><!-- translation-anchor -->

### 9.1 仍大量提及“Codebuff”的文件

| 文件                                                | 说明                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `README.md`                                         | 分支兼容性说明解释了命名现状                                            |
| `README.zh-CN.md`                                   | 上述内容的中文版                                                                         |
| `CONTRIBUTING.md`                                   | 对 `CODEBUFF_*` 环境变量的引用                                                              |
| `WINDOWS.md`                                        | 关于本地/BYOK 与云模式的说明                                                             |
| `sdk/README.md`                                     | 说明命名兼容接口                                                       |
| `docs/local-mode.md`                                | BYOK 提供商设置文档                                                                         |
| `docs/environment-variables.md`                     | 环境变量文档                                                                            |
| `common/src/templates/initial-agents-dir/README.md` | 应使用 Openbuff 品牌并明确标注兼容名称的智能体 README 模板 |
| `.github/knowledge.md`                              | CI 配置                                                                                 |
| `cli/release-staging/README.md`                     | 发布说明                                                                                    |

<a id="92-files-with-codebuff-in-the-path-hardcoded"></a><!-- translation-anchor -->

### 9.2 路径中包含 Codebuff 的文件（硬编码）

| 路径                                                                              | 状态 |
| --------------------------------------------------------------------------------- | ------ |
| `common/src/constants/byok.ts`（不在路径中，仅在内容中）                        | —      |
| 没有实际文件路径包含需要迁移的“codebuff”目录名。 | —      |

---

<a id="10-migration-status-summary"></a><!-- translation-anchor -->

## 10. 迁移状态汇总

<a id="-complete-openbuff-primary-legacy-codebuff-names-removed-by-byok-purge"></a><!-- translation-anchor -->

### ✅ 已完成（Openbuff 为主要名称，旧版 Codebuff 名称已通过 BYOK 清理移除）

- 本地模式环境变量——仅使用 `OPENBUFF_LOCAL_MODE`（`CODEBUFF_LOCAL_MODE` 已移除）
- 提供商配置环境变量——仅使用 `OPENBUFF_PROVIDER_CONFIG`（`CODEBUFF_PROVIDER_CONFIG` 已移除）
- 配置文件路径——仅使用 `openbuff.json`（`codebuff.json` 已移除）
- 全局配置目录——仅使用 `~/.config/openbuff/`（`manicode/*` 和 `openbuff-<env>/` 变体已移除；没有迁移兼容层）
- CLI 描述文本（“Openbuff CLI - local/BYOK AI coding assistant”）
- 保留的 Openbuff/Codebuff 兼容接口使用动态品牌名称
- 保留 `--local` CLI 标志用于兼容
- `openbuff` 二进制文件名称
- SDK 以 `@openbuff/sdk` 发布（`OpenbuffClient` 为主要名称，`CodebuffClient` 保留为兼容别名——两者均从 `@openbuff/sdk` 导出）
- `OPENBUFF_API_KEY` 为主要名称，`CODEBUFF_API_KEY` 为运行时回退（`sdk/src/env.ts`）

<a id="-uses-only-codebuff-name-no-openbuff-alias"></a><!-- translation-anchor -->

### ⚠️ 仅使用 CODEBUFF 名称（没有 Openbuff 别名）

- `CODEBUFF_BYOK_OPENROUTER`——无别名
- `CODEBUFF_IS_BINARY`、`CODEBUFF_CLI_VERSION`、`CODEBUFF_CLI_TARGET`——仅用于构建时
- `CODEBUFF_CLI_EDITOR`、`CODEBUFF_EDITOR`——CLI 配置
- `CODEBUFF_GITHUB_ACTIONS`——无别名（`IS_CI` 检查位于 `common/src/env.ts`）；`CODEBUFF_GITHUB_TOKEN` 在 CLI 发布脚本中以 `OPENBUFF_GITHUB_TOKEN` 为主要名称（`CODEBUFF_GITHUB_TOKEN` 为兼容回退），但评估/CI 脚本仍仅使用 `CODEBUFF_GITHUB_TOKEN`
- `CODEBUFF_FULL_TELEMETRY`——调试遥测
- `NEXT_PUBLIC_CODEBUFF_APP_URL`——保留的旧版接口所使用的必填主要应用 URL；`NEXT_PUBLIC_OPENBUFF_APP_URL` 作为可选模式字段存在，但并非主要应用 URL 访问器所使用的字段
- 分析事件（`UPDATE_CODEBUFF_FAILED`、`CODEBUFF_REFERRER_ATTRIBUTED`）

<a id="-package-ecosystem-non-trivial-migration"></a><!-- translation-anchor -->

### ⚠️ 包生态系统（迁移工作量较大）

- 所有 `@codebuff/*` 内部导入路径（`@codebuff/common`、`@codebuff/internal`、`@codebuff/agent-runtime`、`@codebuff/code-map`、`@codebuff/indexer`）
- 这些需要协调修改 package.json 文件、构建配置及所有导入语句

<a id="-internal-placeholders"></a><!-- translation-anchor -->

### ⚠️ 内部占位符

- `{CODEBUFF_TOOLS_PROMPT}` 及类似的模板占位符
- 添加 `{OPENBUFF_*}` 别名可保持向后兼容

---

<a id="11-migration-plan-suggested-order"></a><!-- translation-anchor -->

## 11. 迁移计划（建议顺序）

<a id="phase-1-low-hanging-fruit"></a><!-- translation-anchor -->

### 阶段 1：容易完成的事项

1. ✅ 已完成——添加 `OPENBUFF_API_KEY` 作为与 `CODEBUFF_API_KEY` 并存的别名（`OPENBUFF_API_KEY` 为主要名称，`CODEBUFF_API_KEY` 为运行时回退；参见 §1.3 和 §10）
2. 添加 `OPENBUFF_BYOK_OPENROUTER` 别名
3. ✅ 已完成——添加 `OPENBUFF_CHATGPT_OAUTH_TOKEN` 别名（`OPENBUFF_CHATGPT_OAUTH_TOKEN_ENV_VAR` 位于 `common/src/constants/chatgpt-oauth.ts`；SDK 按 `CODEBUFF_CHATGPT_OAUTH_TOKEN ?? OPENBUFF_CHATGPT_OAUTH_TOKEN` 解析；注意其优先级与 API 密钥相反——参见 §1.5）
4. 添加 `OPENBUFF_CLI_EDITOR` / `OPENBUFF_EDITOR` 别名

<a id="phase-2-buildci-variables"></a><!-- translation-anchor -->

### 阶段 2：构建/CI 变量

5. 添加 `OPENBUFF_IS_BINARY`、`OPENBUFF_CLI_VERSION`、`OPENBUFF_CLI_TARGET` 别名
6. 将 `OPENBUFF_GITHUB_*` 支持扩展到 CLI 发布脚本之外，覆盖仍仅使用 `CODEBUFF_GITHUB_*` 的其他 CI/发布脚本

<a id="phase-3-package-ecosystem-major-effort"></a><!-- translation-anchor -->

### 阶段 3：包生态系统（工作量大）

7. ✅ 已完成——将 `@codebuff/sdk` 重命名为 `@openbuff/sdk`（已发布；`@openbuff/sdk` 已在 npm 上线）
8. ✅ 已完成——将 `CodebuffClient` 重命名为 `OpenbuffClient`（保留 `CodebuffClient` 兼容别名；两者均从 `@openbuff/sdk` 导出）
9. 将 `@codebuff/*` 内部包重命名为 `@openbuff/*`（尚未完成）
10. 更新整个代码库中的所有导入路径（尚未完成）

> ✅ **已完成：** `@openbuff/sdk` 已在 npm 上线，`OpenbuffClient` 为主要名称，`CodebuffClient` 为兼容别名（两者均从 `@openbuff/sdk` 导出）。以下为双重发布的历史说明，供了解背景：将旧的 `@codebuff/sdk` 包重命名为 `@openbuff/sdk` 会破坏所有导入 `CodebuffClient` 时使用旧 `@codebuff/sdk` 包路径的下游使用方。因此需要一个**双重发布的弃用过渡期**，在至少一个主版本周期内，同时将旧的 `@codebuff/sdk` 和新的 `@openbuff/sdk` 发布到 npm。在此期间，旧的 `@codebuff/sdk` 应发出弃用警告，引导用户迁移到 `@openbuff/sdk`。这同样适用于 `CodebuffClient` → `OpenbuffClient`（过渡期间，两个包都导出这两个名称）。

<a id="phase-4-template-placeholders"></a><!-- translation-anchor -->

### 阶段 4：模板占位符

11. 添加映射到相同值的 `{OPENBUFF_*}` 占位符别名
12. 更新内置智能体模板以使用新占位符

---

<a id="12-files-to-update-when-adding-new-openbuff-names"></a><!-- translation-anchor -->

## 12. 添加新 Openbuff 名称时需要更新的文件

添加新的 `OPENBUFF_*` 别名时，通常需要更新以下文件：

1. **常量定义：** 定义该常量的文件（例如 `common/src/constants/paths.ts`）
2. **环境类型模式：** `common/src/types/contracts/env.ts`、`cli/src/types/env.ts` 等。
3. **环境访问器——`common/src/env-process.ts`：** 这是显式枚举所有暴露给运行时的 `CODEBUFF_*` 环境变量的**核心文件**。任何新别名都必须与现有 Codebuff 名称一起添加到此处。还需更新 `sdk/src/env.ts` 和 `cli/src/utils/env.ts`。
4. **提供商配置模式——`sdk/src/provider-config.ts`：** 包含用于验证提供商配置的 Zod 模式（`providerConfigFileSchema`）。任何配置键重命名（例如 `codebuff_metadata` → `openbuff_metadata`）都需要在此处更新模式。此文件还包含 `PROVIDER_CONFIG_ENV_VAR` 和 `LEGACY_PROVIDER_CONFIG_ENV_VAR` 常量。
5. **测试环境夹具：** `common/src/testing-env-process.ts`、`cli/src/testing/env.ts` 等。
6. **文档：** `docs/environment-variables.md`、本文档
7. **README / CONTRIBUTING：** 更新所有引用的变量名称

<a id="validation-checklist"></a><!-- translation-anchor -->

### 验证检查清单

- [ ] 新常量同时定义两个名称（Openbuff 为主要名称 + Codebuff 用于兼容）
- [ ] 如有需要，已更新 `isLocalMode()` / `isLocalModeEnabled()` 检查
- [ ] 已更新 TypeScript 类型
- [ ] 已更新测试夹具
- [ ] 已更新文档
- [ ] 冒烟测试仍然通过
- [ ] 旧版 Codebuff 环境变量仍可用
