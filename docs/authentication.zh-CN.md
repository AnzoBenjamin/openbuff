<!-- translation-source: docs/authentication.md; sha256: a339b4ad4c5337b2aa789104e0c5f2bb44c5aa10a86f3c8404790a078d714865 -->
<a id="authentication-flow-legacy-codebuff-cloud"></a><!-- translation-anchor -->

# 认证流程（旧版 Codebuff 云服务）

[English](authentication.md) | 简体中文

> **⚠️ 仅作旧版文档参考。** 本文描述上游 Codebuff
> 云服务的认证流程。**Openbuff 的本地/BYOK 模式不需要任何
> Codebuff 云认证、Codebuff API 密钥或托管 Codebuff 登录。**
> 可选的 ChatGPT/Codex 提供商 OAuth 是独立的当前连接方式，
> 不属于下文描述的历史托管流程。
> 提供商 API 密钥由你提供，并在本地用于你配置的
> OpenAI 兼容或 Anthropic 兼容提供商（参阅[本地/BYOK 提供商模式](local-mode.zh-CN.md)）。以下流程
> 保留下来供参考，也供可能仍与上游
> Codebuff 托管服务交互的用户查阅。

<a id="overview"></a><!-- translation-anchor -->

## 概述

Codebuff（上游）使用基于指纹的设备识别，在 CLI 与 Web 应用之间实现安全认证。

<a id="core-authentication-flow"></a><!-- translation-anchor -->

## 核心认证流程

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant Web as web app
    participant DB as Database

    CLI->>Web: POST /api/auth/cli/code {fingerprintId}
    Web->>Web: Generate signed auth payload (1h expiry)
    Web->>DB: Store payload behind opaque browser token
    Web->>CLI: Return login URL with opaque token
    CLI->>CLI: Open browser
    Note over Web: User completes OAuth
    Web->>DB: Resolve opaque token to signed payload
    Web->>DB: Mark opaque token consumed
    Web->>DB: Check fingerprint ownership
    Web->>DB: Create/update session
    loop Every 5s
        CLI->>Web: GET /api/auth/cli/status
        Web->>DB: Check session
    end
```

<a id="entry-points"></a><!-- translation-anchor -->

## 入口

<a id="1-first-time-login--missing-credentials"></a><!-- translation-anchor -->

### 1. 首次登录 / 缺少凭据

- CLI 根据硬件信息和 8 个随机字节生成指纹
- 使用 SDK 中的 `calculateFingerprint()`
- 使用新的 fingerprintId 继续核心流程

<a id="2-logout-flow"></a><!-- translation-anchor -->

### 2. 退出登录流程

- CLI 调用 POST `/api/auth/cli/logout`
- 从数据库中删除会话
- 将指纹的 `sig_hash` 重置为 null（未认领）
- 删除本地 `credentials.json`

<a id="exit-points"></a><!-- translation-anchor -->

## 出口

<a id="1-success-new-device"></a><!-- translation-anchor -->

### 1. 成功：新设备

- Web 应用在数据库中创建指纹记录
- 创建包含 fingerprint_id 的新会话
- 向 CLI 返回用户凭据

<a id="2-success-known-device"></a><!-- translation-anchor -->

### 2. 成功：已知设备

- Web 应用找到现有指纹
- 通过 `sig_hash` 匹配或其值为 null 来验证所有权
- 更新/创建会话
- 向 CLI 返回用户凭据

<a id="3-failure-ownership-conflict"></a><!-- translation-anchor -->

### 3. 失败：所有权冲突

- 已存在的指纹具有不同的 `sig_hash`
- 记录安全事件
- 返回认证错误

<a id="4-failure-invalidexpired-code"></a><!-- translation-anchor -->

### 4. 失败：代码无效/已过期

- 认证代码验证失败或已过期（有效期为 1 小时）
- 不透明浏览器令牌会先解析出已过期的签名载荷，再返回代码过期错误
- 返回认证错误

<a id="security-features"></a><!-- translation-anchor -->

## 安全特性

- 签名认证载荷在 1 小时后过期
- 浏览器登录 URL 使用 43 字符的不透明令牌，避免暴露签名认证载荷
- 不透明浏览器令牌存储在 `verificationToken` 中，以 `cli-login:<token>` 为键，并在引导流程解析令牌时原子地转移到 `cli-login-consumed:<token-hash>`；已使用标记会清除 `token` 列中的签名认证载荷
- 指纹唯一性：硬件信息 + 8 个随机字节
- 阻止并记录所有权冲突
- 数据库中的会话关联到 fingerprint_id
- 退出登录会将指纹重置为未认领状态

<a id="key-database-tables"></a><!-- translation-anchor -->

## 关键数据库表

- `fingerprint`：存储设备指纹，并通过 `sig_hash` 标识所有权
- `session`：将用户关联到指纹，并包含过期时间
- `user`：存储用户账户信息

<a id="implementation-guidelines"></a><!-- translation-anchor -->

## 实现指南

1. **指纹管理**：凭据中已有 fingerprintId 时使用现有值，仅为首次使用的用户生成新值
2. **会话处理**：会话绑定到 fingerprint_id，并具有过期日期
3. **所有权验证**：允许访问前，检查 `sig_hash` 是否匹配或为 null
4. **错误处理**：为所有权冲突和无效尝试记录安全事件

---

> **Openbuff 说明：** Openbuff 在本地/BYOK 模式下运行时，不使用上述任何数据库表、会话、指纹
> 或 OAuth 流程。Openbuff
> CLI 跳过此托管认证流程，并通过 `openbuff.json`
> 直接与配置的提供商通信。提供商凭据（包括可选的
> ChatGPT/Codex OAuth）单独配置。
