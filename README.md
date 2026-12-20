# codex-home-config

## 选哪个版本?

| 对比项 | 完整版 (默认) | 精简版 (`-Slim`) |
|---|---|---|
| 子代理调度 | 鼓励并行分工, `principal` 负责技术规划, 架构决策和独立审查 | 沿用 Codex 默认调度, 不禁用子代理 |
| 并发和等待 | 每个会话最多 96 个并发线程, 默认等待 5 分钟 | 沿用 Codex 默认值 |
| 代理角色 | 提供 `worker`, `explorer`, `awaiter`, `principal` 4 种角色 | 不使用仓库的角色配置 |
| 本地代理文件 | 只保留仓库版本 | 删除整个 `agents/` 目录, 包括自定义代理 |
| 模型列表 | 使用仓库的 `models.local.json` | 删除 `models.local.json`, 由 Codex 管理 |
| 上下文窗口 | 删除 `model_context_window` | 保留本地设置, 未设置时不添加 |

## 在线安装

在 PowerShell 中任选一条命令, 将 `release` 版本安装到 `$HOME/.codex`. 需要 PowerShell 7+ 和 Node.js 18+.

> Windows 安装器会将 pwsh 和 Windows PowerShell 5.1 的当前用户执行策略设为 `Unrestricted`, 包括预览时. 正式安装前会备份已有配置.

**交互选择** | 输入 `1` 安装完整版, `2` 安装精简版, 回车取消.

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Interactive"
```

**完整版**

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1')))"
```

**精简版**

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Slim"
```

**精简版可选设置** | 如果模型支持 500K 上下文, 可在 `$HOME/.codex/config.toml` 的第一个表头 (如 `[features]`) 之前添加或修改这一行.

```toml
model_context_window = 500_000
```

500K 表示 500,000 个 token. 不确定模型上限时可省略这一行. 两个版本都会删除自动压缩阈值 `model_auto_compact_token_limit`.

首次在线安装会尝试用 `winget` 安装缺失的 `gh`. 提示登录时, 复制终端中的一次性代码, 按回车打开浏览器并授权. 若浏览器未打开, 请访问 [GitHub 设备登录页](https://github.com/login/device).

<details>
<summary>找不到 gh 或登录失败</summary>

运行 `gh --version`. 如果已显示版本号, 跳过安装. 否则在 Windows 上任选一种安装方式, 完成后重新打开 PowerShell.

仅当前用户使用.

```powershell
winget install --id GitHub.cli --exact --source winget --scope user
```

所有 Windows 用户共用, 可能需要管理员授权.

```powershell
winget install --id GitHub.cli --exact --source winget --scope machine
```

没有 `winget` 时可从 [GitHub CLI 官网](https://cli.github.com/) 下载. 每个 Windows 用户分别登录. 先检查登录状态.

```powershell
gh auth status --active --hostname github.com
```

未登录或登录失效时运行以下命令, 在浏览器中完成授权后重试原命令.

```powershell
gh auth login --hostname github.com --git-protocol https --web
```

</details>

<details>
<summary>在线预览和自定义目录</summary>

`-DryRun` 显示变更, 不写入目标目录或创建备份. 在线预览要求 `gh` 已安装并登录. 只报告 `models.local.json` 是否有差异, 不显示文件内容.

**先选择版本, 再预览变更**

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Interactive -DryRun"
```

**预览从完整版切换到精简版时会删除的内容**

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Slim -DryRun"
```

**预览将完整版安装到自定义目录**

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -TargetCodexPath 'D:\Codex Home' -DryRun"
```

</details>

<details>
<summary>本地仓库安装和预览</summary>

在仓库根目录任选一条命令. 正式安装要求工作区干净, 会先从 `origin` 拉取当前分支. 加 `-DryRun` 可跳过拉取并预览本地变更. `-Slim` 与 `-Interactive` 互斥.

完整版

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1
```

精简版

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Slim
```

交互选择

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Interactive
```

交互预览

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Interactive -DryRun
```

指定精简版安装目录

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Slim -TargetCodexPath 'D:\Codex Home'
```

忽略本地分支, 预览已发布的版本 (需要登录 gh)

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -UsePublishedRelease -Interactive -TargetCodexPath 'D:\Codex Home' -DryRun
```

本地分支安装无需 `gh`. 若执行策略阻止加载脚本, 可运行 `pwsh -NoProfile -ExecutionPolicy Bypass -File .\install-codex-home-config.ps1`.

</details>

<details>
<summary>切换版本和备份</summary>

每次安装都按本次选择的版本更新. 切回完整版会使用当前仓库快照, 不会自动恢复上次备份.

深度审查和修复复核现由 `principal` (`gpt-6.3-astra`, `xhigh`) 负责. 从旧版升级时, 两个版本都会移除 `agents/deep_reviewer.toml`.

安装前会备份已有的 `agents/` 目录, 包括自定义代理和子目录. 完整版随后用仓库版本替换该目录, 精简版删除后不再创建. 当前仓库未定义 `config.toml` 中的 `[agents]` 表, 两个版本都会移除本地的这张表.

精简版会删除目标目录中的 `models.local.json` 和 `model_catalog_json` 设置. 如果该设置指向其他文件, 文件本身会保留. 完整版在仓库缺少模型快照时保留目标文件, 只要目标目录中有 `models.local.json` 就将其绝对路径写入 `model_catalog_json`.

两种模式都会替换 `skills/jiangxiaoxu/`. 快照缺少该目录时会移除目标同名目录, 并清理空的 `skills/`.

备份位于 `<TargetCodexPath>/sync_codex-home-config_backup/<timestamp>/`. 仅保留最新 5 份, 旧备份先尝试移入回收站, 失败时永久删除. `models.local.json` 在覆盖或删除前按原样备份.

</details>

<details>
<summary>发布同步和 config.toml 合并规则</summary>

发布同步仅将本机 `AGENTS.md` 中的 `## Agent 协作` 章节及其子章节存入 `managed/AGENTS-multi-agent.md`, 其余内容存入 `managed/AGENTS.md`.

显式的 `[features.multi_agent_v2]` 表单独存入 `managed/config-multi-agent.toml`. 两份子代理调度片段必须存在, 允许为空. 本机缺少对应章节或显式表时, 同步会保留已有的对应片段. 完整版将两份片段分别合并到目标 `AGENTS.md` 和 `config.toml`, 精简版移除这两项覆盖.

`models.local.json` 整个文件原样同步, 不受 TOML 排除规则影响. 源文件缺失时保留仓库快照.

配置 snapshot 由三个必需的 TOML 文件组成. `managed/config.toml` 存放基础配置, `managed/config-multi-agent.toml` 存放上述子代理覆盖, `managed/config-thread-memory.toml` 仅存放显式的 `[features.token_budget]` table 及其子项. 片段允许为空, 表示不安装该配置. 安装器根据目标安装前的配置决定是否组合该片段, 并在目标目录生成单个 `config.toml`.

同步脚本不会上传完整的 `config.toml`. 默认只同步 `managed/config.toml` 中已经管理的顶层配置, 并排除 `features.multi_agent_v2`, `features.token_budget` 及下方列出的配置. 基础快照和本机均有 `[features]` 时, 即使筛选后为空仍保留该 table, 以便后续同步普通 feature. `apps` 整张 table 都不会上传. `mcp_servers`, `plugins` 和 `marketplaces` 按仓库中已经管理的名称过滤, 本地新增的条目不会自动进入仓库. `mcp_servers` 筛选后为空时省略整个配置项. `hooks` 只同步 managed snapshot 已管理的字段.

仅在本地 `[plugins."thread-memory@jxx-codex-plugins"]` 的 `enabled` 为布尔值 `true`, 且本地配置使用显式 `[features.token_budget]` table 时, 才同步 `managed/config-thread-memory.toml`. 插件未启用、未配置、本地缺少该 table 或使用旧式 dotted key/inline table 等定义时, 保留已有片段的原文.

安装时, `config.toml` 使用 syntax-preserving merge. 输入和生成的 TOML 均通过严格的语法校验, 写入前还会验证生成内容的语义. `mcp_servers`, `plugins` 和 `marketplaces` 按名称合并, `hooks` 按 snapshot 管理的字段合并. 以下配置有专门的移除规则.

- 两个版本都移除 `model_auto_compact_token_limit` 和 `notice.model_migrations`. 完整版还会移除 `model_context_window`, 精简版保留其本地原值.
- 仅在目标 `config.toml` 安装前的 `[plugins."thread-memory@jxx-codex-plugins"]` 中的 `enabled` 为布尔值 `true` 时, 才应用 `managed/config-thread-memory.toml` 中的显式 `[features.token_budget]` table. 目标中已有的旧式 dotted key/inline table 等定义会被清理, 满足安装条件时以显式 table 替换. 插件未启用或片段为空时, 移除目标配置中的整个 `features.token_budget` 及其子项. 基础快照缺少 `[features]` 时, 保留目标的其他 feature.
- `managed/config.toml` 缺少顶层 `agents` 时, 删除本地整个 `agents` 配置及其所有子项. 快照定义 `agents` 时, 按快照整表替换, 移除本地独有的子项.
- 发布同步和安装都移除各自输出中的 `plugins."context-window-rollover-reminder@jxx-codex-plugins"`, 以及 `hooks.state` 下以 `context-window-rollover-reminder@jxx-codex-plugins:` 开头的全部条目. 共享的 `marketplaces.jxx-codex-plugins` 继续按现有规则同步和合并. 清理范围限于输出的 `config.toml`.

其他未管理或未变化的顶层条目/表块会保留原始引号, 注释, 布局和行尾. `node_repl` 不参与同步, 因而保留目标文件中的原文.

安装时在 TOML 对象层组合配置, `multi_agent_v2` 在其他 feature 子表之前, `token_budget` 追加为 `features` 的末项. 安装生成的 managed 更新片段遵循组合后的顺序; 与目标 dotted key 的隐式 table 定义冲突时, 在原作用域生成需要更新的字段. publish-sync 分别保留三个 TOML snapshot 文件中已有字段的顺序, 包括嵌套表和 allowlisted MCP child; 允许同步的新增字段按本地顺序追加, 字段值和数组元素顺序以本地配置为准. 顶层条目和 MCP child 仍受现有 allowlist 限制. 未管理的目标顶层条目/表块保留原文中的相对位置.

例如, 本机独有的 `mcp_servers.local_mcp` 不会上传, 安装时仍会保留. 仓库快照不包含 `apps` 时, 安装也会保留本机的 `apps`.

以下配置不会同步到 GitHub.

| 类型 | 配置 |
| --- | --- |
| 顶层配置 | `projects`, `model`, `model_context_window`, `model_auto_compact_token_limit`, `model_reasoning_effort`, `model_catalog_json`, `service_tier`, `plan_mode_reasoning_effort`, `apps` |
| 嵌套配置 | `notice.model_migrations`, `sandbox_workspace_write.writable_roots` |
| 本地专属配置 | `features.workspace_dependencies`, `features.apps`, `tui.model_availability_nux` |

备份会原样保留上述配置. 安装更新时, `features.workspace_dependencies`, `features.apps`, `tui.model_availability_nux`, `projects`, `service_tier`, `plan_mode_reasoning_effort` 和 `sandbox_workspace_write.writable_roots` 保留本机值.

请勿在此仓库中存储 secret.

</details>
