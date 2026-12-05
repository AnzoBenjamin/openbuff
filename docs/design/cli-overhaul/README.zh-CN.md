<!-- translation-source: docs/design/cli-overhaul/README.md; sha256: 37b46df9ba565f43a51c8fcb8ce5a7f47187097fba2d9044a8f8ae09d8484667 -->
<a id="cli-uiux-overhaul"></a><!-- translation-anchor -->

# CLI UI/UX 改版

[English](README.md) | 简体中文

CLI 使用结果摘要、受大小限制的行内预览，以及专门阅读保留内容的输出阅读器。阅读器提供本地查找、逻辑位置和源码位置、大纲、行详情与返回操作，同时保留会话和草稿。设置、问题、队列、已保存会话、诊断和辅助命令输出采用相同的恢复与可用性规则。

[设计契约](../../../DESIGN.md) · [计划](PLAN.md) · [验收记录](ACCEPTANCE.json) · [研究](RESEARCH.md) · [线框图](WIREFRAMES.md) · [人工测试](HUMAN-TESTING.md)。

[OpenTUI 0.8 细化记录](REFINEMENT.md)记载了最近一次依赖检查、人类可读结果展示、原生明暗主题预览，以及限定范围的验证。

原始审计覆盖 19 组界面和 200 个条目 ID。验收记录保留全部 200 个 ID 和 516 条已审阅子条款：139 条有实际执行的验收证据，374 条有源码支持，3 条仍存在设计、人工或环境缺口。源码支持不能证明每个精确场景都已通过。后端代码检查仅针对面向 UI 的契约，不属于全面后端或安全审计。

<a id="validation-snapshot"></a><!-- translation-anchor -->

## 验证快照

于 2026-11-05 使用 Bun 1.3.5 记录：

| 检查 | 结果 |
| --- | --- |
| 完整 CLI 测试调度 | 4,419 通过 / 146 跳过 / 0 失败；267 个文件 |
| 隔离的开发模式 React 原生检查 | 148 通过 / 0 跳过 / 0 失败；36 个文件 |
| CLI 和 SDK 类型检查 | 退出码 0 |
| CLI/SDK 构建及独立 OpenTUI | 通过 |
| 编译版本帮助、版本与回答验证 | 通过 |
| 实际编译版本 CLI PTY 导航 | 14 个阶段通过，包括草稿返回和 60×18 大小调整 |
| 测试夹具矩阵 | 阅读器、恢复和输出场景共 1,530 帧 |

完整测试与原生测试的数量有重叠，不可相加。生产模式 React 会跳过原生用例；`test:native-ui` 在独立的开发运行时执行发现的原生测试套件。[参考机器性能](PERFORMANCE.json)记录了测量的阅读器预算和范围。历史捕获、重复凭据、原始日志和一次性实现脚本已在提交前移除，源码回归测试和有用的验证工具仍然保留。

使用受支持的 Bun 1.4.4 运行时，从仓库根目录执行：

```sh
bun run --cwd cli test
bun run --cwd cli test:native-ui
bun run --cwd cli typecheck
```

原生运行器会输出包含日志和摘要的临时目录。还需在 `sdk/` 中执行 `bun run typecheck`。从仓库根目录构建：

```sh
OPENBUFF_LOCAL_MODE=true bun cli/scripts/build-binary.ts openbuff-overhaul-check 1.0.0 --smoke-built-binary
./cli/bin/openbuff-overhaul-check --help
./cli/bin/openbuff-overhaul-check --version
./cli/bin/openbuff-overhaul-check --smoke-answer-validation
```

<a id="remaining-acceptance"></a><!-- translation-anchor -->

## 剩余验收

由源码支持的精确场景仍需认证。CHAT-14 提供针对损坏保存内容的仅检查恢复；权威恢复执行仍保持严格，因此自动支持逐行恢复并继续运行需要另行设计决定。由于子智能体配额错误，未能完成独立的最终源码审阅。此前的设计建议支持将检查与执行分离，不把恢复出的 UI 行视为有效 SDK 历史，但并未批准最终实现。

实际 Alacritty/Kitty 检查虽获批准，却因高负载下自动审批审阅反复失败而无法执行。人工任务耗时比较、受支持终端及屏幕阅读器体验仍未验证。[人工测试协议](HUMAN-TESTING.md)保留了固定本地夹具和观察要求。不声称存在参与者结果或无障碍认证。
