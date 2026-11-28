# dsh-tool-economizer

DSH 原生插件：把微软 TokenEconomizer（arXiv:2610.22732）的两套机制搬进 DSH——**自动精简工具**（tool pruning）+ **记经验**（micro-skills）。loop guard 不做（DSH 的 `/compact` 规则是轻量等价物）。

## 它省什么

2026-11-28 的工具使用审计（25 个会话，152 个工具）：只有 57 个工具被用过，95 个从没用过；工具定义约 36k tokens/请求，其中约 25.5k（70%）是浪费。

本插件以审计为种子（25 个会话）：新会话创建时，连续多会话未用的工具自动从模型上下文里拿掉。按种子算，web profile 首日精简 **30 个工具，约 4,582 tokens/请求**。剩下的“浪费”主要在用户明令保留的类别里（ui_* 约 11k、remote_* 约 3.4k、redteam_* 37 个工具），按用户要求不动。

## 两套机制

### 1. 自动精简工具

每个 agent 创建时（`agent/created`，在首个 prompt 组装前），插件按已持久化的使用统计算出精简集，用 `tools.restrict({ deny })` 从该会话的模型上下文里拿掉。精简只影响当前会话，不删工具、不改配置，随时可恢复。

触发条件（可配置，默认值 = TokenEconomizer 论文参考值）：

- `sessionsUnusedThreshold`（s=5）：一个工具连续 5 个会话没用上，就精简；
- 或 `promptsThreshold`（p=10）跨 `sessionsThreshold`（m=2）个会话：累计 10 个 prompt 没用上、且跨至少 2 个会话，就精简。

计数规则：

- 只有 ≥ `minSubstantivePrompts`（默认 3）个 prompt 的会话才算“实质会话”，计入 `sessionsUnused`；瘦小的子 agent 会话不计（但其中的工具调用仍会重置计数器）。
- `maxPruned`（默认 40）：单会话最多精简 40 个，保守上限。
- `minDefChars`（默认 0）：只精简定义 ≥ 该字符数的工具；设为 0 表示不限。

**硬保护（写死在代码里，配置改不了）：** `ui_*`、`remote_*`、`redteam_*`、`economizer_*`、`poc_*`、`mcp__*` 前缀，以及 `glob`、`grep`、`bash`、`read`、`write`、`edit`、`economizer`、`send_message`、`ask_user_question`、`ask_user`、`subagent_fork`、`skill`。`remote_*` 是 ds-harness-remote 编译进 dist 的一部分，没有单独开关；`ui_*` 是用户明确要用的富 UI 渲染；`redteam_*` 是红队功能；`glob`/`grep` 是写代码用的。配置里的 `neverPrune` 只能往这个清单上加，不能减。

**被精简工具的名字提示（v0.1.2）：** 只拿掉定义、把名字留下来。每个 agent 创建时，插件以独立的短系统提示词段（`tool-economizer:pruned-tools`，order 845）注入一句提示，只列被精简工具的名字、不带定义：

> 以下工具已精简（定义不在上下文中），如需使用请用 economizer restore_tool 恢复：session_search、schedule_create、……。

模型知道这些工具存在，需要时自己调 `economizer restore_tool` 恢复，不用用户记、不用用户开口；恢复的工具会被钉住，以后不再自动精简。名字才几个 token，省 token 的大头（完整定义）还在。被精简工具为空时不注入这句。

### 2. 记经验（micro-skills）

跨会话重复出现的教训（agent 反复犯的错、用户纠正过的事）记成本地小文件；新会话开始时把相关的经验注入系统提示词。

- 任何人（用户或 agent）都可以用 `economizer` 工具提议一条经验（`lesson_propose`，标题 + 内容）。
- 同一条经验在 **3 个不同会话**（`confirmSessions`，默认 3）里被确认后生效；被反驳的（`lesson_reject`）永不注入。
- 生效的经验在新会话开始时注入系统提示词（`tool-economizer:micro-skills` 段，order 850），最多 5 条，每条 ≤280 字符。经验段只讲经验，被精简的工具名在独立的提示段里（见上）。
- 插件**不会**自动从失败记录生成经验文本——失败只记签名备查，经验必须由人或模型显式提议。避免把噪声写进提示词。

## 管理工具

插件只注册一个工具 `economizer`（它自己受硬保护，永不被精简），动作如下：

| action | 说明 |
|---|---|
| `status` | 当前状态：会话数、已跟踪工具数、已精简列表及省下的 tokens、最近失败、已确认的经验 |
| `restore_tool` | 恢复一个被精简的工具，并把它钉住（pin），以后不再自动精简 |
| `restore_all` | 恢复全部被精简的工具（并全部钉住） |
| `unpin_tool` | 取消钉住，让工具重新参与自动精简 |
| `lesson_propose` | 提议一条经验（标题 + 内容） |
| `lesson_confirm` | 在当前会话确认一条已提议的经验 |
| `lesson_reject` | 反驳一条经验（永不注入） |
| `lesson_list` | 列出所有经验及状态 |

## 配置

`cordis.patch.yml` 里插一条（默认值即下）：

```yaml
- id: tool-economizer
  config:
    enabled: true
    pruningEnabled: true
    microSkillsEnabled: true
    promptsThreshold: 10
    sessionsThreshold: 2
    sessionsUnusedThreshold: 5
    minSubstantivePrompts: 3
    minDefChars: 0
    maxPruned: 40
    maxInjectedSkills: 5
    confirmSessions: 3
    statePath: ~/.dsh/tool-economizer/state.json
    neverPrune: []
```

- 想彻底关掉精简但保留经验：`pruningEnabled: false`；反之 `microSkillsEnabled: false`。
- 想停用整个插件：`enabled: false`（或从 profile 的 bundles 里去掉）。

状态文件在 `~/.dsh/tool-economizer/state.json`（首次启动无状态文件时，从审计种子 `seed/state.json` 播种：25 个会话，95 个从未用过的工具 `sessionsUnused=25`，其余为 0——审计只能证明“从没用过”，不能证明“连续未用”，所以只给从未用过的工具设 25）。

## 安装

```sh
# 在 DSH 服务器上（web profile）
cd ~/.dsh/profiles/web
cp package.json package.json.bak-<日期>-economizer
dsh plugin --profile web add dsh-tool-economizer  # 或手动加 file: 依赖 + bundles 条目后
dsh plugin --profile web install
sudo systemctl restart dsh-web.service
```

验证：`journalctl -u dsh-web.service | grep tool-economizer` 应出现 `loaded v0.1.2 …`；下一个新会话创建时出现 `pruned N tools (~X tokens/request)`；会话文件的 `request/header` 里工具数应下降、被精简的工具名不在其中、`economizer` 在其中；会话的系统提示词里应有那句只列被精简工具名字的提示。

## 实测验证（2026-11-28，DSH 服务器，headless profile 临时装插件验证）

- 插件加载、审计种子播种正常；agent 创建时精简 8 个工具（headless 的工具集比 web 小），约 1,205 tokens/请求。
- 真实会话的 `request/header` 核对：8 个被精简工具全部不在 header 里，`economizer` 在，header 工具数 20（28−8）。
- 模型现场调用 `economizer` → `restore_tool team_task_list`，返回 `ok: true, pinned: true`；下个新会话精简数 8→7，被恢复的工具回到 header。
- 状态跨会话正常结算（sessionsObserved 25→28）。
- web profile 的种子推算：首日精简 30 个工具，约 4,582 tokens/请求；下个真实 web 会话的 header 是最终复核点。

### v0.1.2 隔离验证（2026-11-28，临时 DSH_HOME `/tmp/econ-v012-home`，测试 profile，生产 0 写入，验证完已删，生产会话数仍 25）

- 新会话的系统提示词里确有那句提示，只列 8 个被精简工具名 + 恢复办法；header 20 个工具，8 个被精简全不在、`economizer` 在。
- 任务“列出当前的团队任务。”（没提工具名）：模型第一步就是 `economizer restore_tool team_task_list`，随后调了 3 次 `team_task_list`；状态里 `pinned: true`。
- 恢复后下个新会话：其余被恢复的工具（create_goal、get_goal、update_goal、working_directory）回到 header；被精简名单为空时不注入提示。
- 附注：`team_task_*` 4 个工具在 headless 的工具集里本身有时不出现——关掉精简再跑一遍对照，header 仍是 24 个、仍无 `team_task_*`，与插件无关（应是 team 插件按上下文注册）；pin 已记，team 插件暴露它们时即不精简。

## 边界

- 精简是按会话的上下文限制，不是卸载；`restore_tool` / `restore_all` 立即恢复。
- 插件监听器全部包了 try/catch，自身出错绝不会导致 agent 创建失败。
- 经验注入只在会话开始时；会话中途确认的经验下个会话才注入。
- 失败记录（工具 + 错误签名）只用于 `status` 展示，不自动生成经验。
