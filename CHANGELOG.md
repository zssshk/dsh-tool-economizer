# CHANGELOG

## 0.1.3 — 2026-12-15

- 适配 DSH 0.3.0-rc.2：`engines.dsh` 放宽到 `>=0.2.2-rc.5 <0.4.0-0`，peerDependencies 同步放宽（cordis `>=4.1.0 <5`、schemastery `>=3.19.0 <4`、dsh-* `>=0.2.2-rc.5 <0.4.0-0`），devDependencies 升到 0.3.0-rc.2 / cordis 4.2.0 / schemastery 3.20.0。
- 0.3 把 `ToolsService.definitions()` 换成了 `getAll()`：改为 `getAll()` 优先、`definitions()` 兜底，两代宿主都能列出工具。
- 其余不变。

## 0.1.2 — 2026-11-28

- 被精简工具名字注入：新会话开始时以独立的短系统提示词段（`tool-economizer:pruned-tools`，order 845）注入一句提示，只列被精简工具的名字、不带定义，并讲清恢复办法：“以下工具已精简（定义不在上下文中），如需使用请用 economizer restore_tool 恢复：<名字列表>。”模型知道这些工具存在，需要时自己调 `restore_tool` 恢复，不用用户记。被精简工具为空时不注入。经验段（`tool-economizer:micro-skills`）不再裸列名字，只讲已确认的经验。
- 其余不变：精简阈值、硬保护清单、记经验逻辑、恢复后钉住的逻辑都没动。

## 0.1.1 — 2026-11-28

- description 改成中文（重装后不再恢复成英文）；其余不变。

## 0.1.0 — 2026-11-28

首版。

- 自动精简工具：按 TokenEconomizer 的阈值（p=10 跨 m=2 个会话，或连续 s=5 个会话未用）把长期不用的工具从新会话的模型上下文里拿掉，可恢复、可钉住；单会话上限 40 个。
- 记经验（micro-skills）：跨会话提议 → 3 个会话确认 → 新会话开始时注入系统提示词；被反驳的永不注入；插件不自动从失败记录生成经验文本。
- 管理工具 `economizer`：status / restore_tool / restore_all / unpin_tool / lesson_propose / lesson_confirm / lesson_reject / lesson_list。
- 硬保护清单写死在代码里（配置改不了）：`ui_*`、`remote_*`、`redteam_*`、`economizer_*`、`poc_*`、`mcp__*` 前缀，以及 `glob`、`grep`、`bash`、`read`、`write`、`edit`、`economizer`、`send_message`、`ask_user_question`、`ask_user`、`subagent_fork`、`skill`。
- 种子：2026-11-28 工具审计（25 会话、152 工具、95 从未用过）；web profile 首日预计精简 30 工具、约 4,582 tokens/请求。
- 验证：本地单测 + mock 上下文全生命周期测试全过；DSH 服务器 headless profile 真机验证——header 工具数实降、被精简工具确实不在 header、`economizer` 在、现场 `restore_tool` 返回 ok 并钉住、下个会话精简数相应减少、状态跨会话正常结算。
