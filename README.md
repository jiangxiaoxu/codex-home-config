# codex-home-config

用于发布和安装 Codex home 配置. 可安装内容位于 `managed/`, 包括 `config.toml`, `AGENTS.md`, 各自的配置片段, `models.local.json`, `agents/` 和 `skills/jiangxiaoxu/`.

## 使用前提

- 安装器要求 PowerShell 7+ (`pwsh`). 下列安装命令会启动 `pwsh`.
- 配置安装要求 `Node.js 18+`, 不依赖 Codex CLI 或 npm.
- Windows 上的脚本先在启动阶段分别检查已安装的 `pwsh` 和 Windows PowerShell 5.1 的 `CurrentUser` 执行策略. 不是 `Unrestricted` 时自动执行 `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy Unrestricted -Force` 并复查, 失败则停止后续操作. `-DryRun` 也会进行这项持久化调整; 不修改 `LocalMachine` 或 Group Policy.
- 如果本地 `.ps1` 在加载前就被执行策略阻止, 可用 `pwsh -NoProfile -ExecutionPolicy Bypass -File .\install-codex-home-config.ps1` 启动.
- 公开在线安装只使用已发布的 `release` 分支, 不会安装 `main` 上尚未发布的内容.
- 在线安装需要 GitHub CLI (`gh`) 认证. Windows 缺少 `gh` 时, 安装器通过 `winget` 自动安装; 系统需已有 `winget`, 安装过程可能要求管理员授权. 未登录或认证失效时, 安装器启动浏览器登录, 授权成功后自动继续. 已有有效登录会直接复用. 安装或登录失败时, 不修改目标 Codex 配置.
- 在线安装只将认证 token 用于 GitHub API 请求, 不写入 Codex 配置或安装日志; 登录凭据由 `gh` 管理. 本地仓库安装不要求 `gh`. 在线 `-DryRun` 需要预先安装 `gh` 并登录, 不会自动安装或启动登录.

## 安装和更新

无参数时直接将完整版安装到 `$HOME/.codex`, 包含子代理调度覆盖和本地模型目录覆盖.

```powershell
pwsh -NoProfile -Command "iwr -useb 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1' | iex"
```

使用 `-Slim` 直接安装精简版.

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Slim"
```

使用 `-Interactive` 在安装前选择版本. 输入 `1` 安装完整版, 输入 `2` 安装精简版, 直接回车取消.

```powershell
pwsh -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/jiangxiaoxu/codex-home-config/release/install-codex-home-config.ps1'))) -Interactive"
```

`-Slim` 和 `-Interactive` 不能同时使用. 两者都可以搭配 `-DryRun`, `-TargetCodexPath` 和 `-UsePublishedRelease`.

已安装 `gh` 时, 可以用以下命令在需要时启动浏览器登录, 例如在运行在线 `-DryRun` 前. 在浏览器完成授权即可.

```powershell
gh auth status --active --hostname github.com *> $null
$ghAuthExitCode = $LASTEXITCODE
if ($ghAuthExitCode -ne 0) {
    gh auth login --hostname github.com --git-protocol https --web
}
```

### 精简安装

精简安装会先备份再移除以下内容, 包括其中的本地修改. 再次运行默认安装命令即可恢复仓库提供的完整版.

- `managed/AGENTS-multi-agent.md` 对应 `AGENTS.md` 的 `## 子代理调度` 章节.
- `managed/config-multi-agent.toml` 对应 `config.toml` 的 `[features.multi_agent_v2]` 及其子项.
- 不复制 `agents/`. 只删除目标 `agents/` 中与 `managed/agents/` 相对路径相同的文件, 保留本地独有的代理和其他文件.
- 不复制 `models.local.json`. 删除目标目录已有的 `models.local.json` 和 `config.toml` 中的 `model_catalog_json` 设置, 即使仓库没有模型快照也会清理. 如果该设置指向其他文件, 保留该文件.

两个片段文件都必须存在, 可以为空. 安装后目标目录只生成合并后的 `AGENTS.md` 和 `config.toml`, 不单独复制片段. 同步时按章节标题和显式 TOML 表分别提取内容. 本机缺少对应章节或显式表时, 保留仓库中已有的对应片段, 因此从精简版同步也能保留完整版.

### 安装时替换或移除的目录

- 完整版会用快照替换整个 `agents/` 目录, 本地独有的文件和子目录会被移除. 精简版只移除上述同名文件.
- `skills/jiangxiaoxu/` 在快照提供时整目录替换. 快照缺少该目录时, 会删除本地同名目录. 此后若 `skills/` 为空, 也会移除它.

## 本地仓库强制使用已发布版本

即使从本地 checkout 运行, 也可忽略本地分支和 `git pull`, 改为从 GitHub 下载已发布的 `release` snapshot:

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -UsePublishedRelease
```

该参数可与 `-DryRun` 组合.

## 本地仓库安装和预览

在本地仓库中按需选择一条命令. 去掉 `-DryRun` 即可执行安装.

```powershell
# 完整版
pwsh -NoProfile -File .\install-codex-home-config.ps1 -DryRun

# 精简版
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Slim -DryRun

# 交互选择
pwsh -NoProfile -File .\install-codex-home-config.ps1 -Interactive -DryRun
```

指定目标路径时:

```powershell
pwsh -NoProfile -File .\install-codex-home-config.ps1 -TargetCodexPath '<path>' -DryRun
```

`-DryRun` 在安装范围内只读取 managed snapshot 和目标配置, 跳过本地仓库 `git pull`, 不创建备份且不修改目标. 启动时仍会按上面的规则调整 `CurrentUser` 执行策略. 它会输出按实际安装规则计算的目标文件 diff; 对 `models.local.json` 只报告文件是否存在差异, 不显示文件内容.

## 备份

备份保存在 `<TargetCodexPath>/sync_codex-home-config_backup/<timestamp>/`. 每次更新会在替换或移除前备份目标路径中已有的可安装内容. `models.local.json` 是独立的可选 snapshot 文件: 默认仅在 managed snapshot 和目标文件都存在时备份. 精简安装在删除目标文件前始终备份该文件. 文件会完整复制, 不应用下面的同步排除规则. `models.local.json` 会原样复制, 不处理 CRLF. 更新成功后仅保留最新 5 个备份版本. 更早的版本会移入 Recycle Bin, 移入失败时会永久删除.

## models.local.json 同步策略

`models.local.json` 是独立的可选 snapshot 文件. 同步时, 本地 `.codex/models.local.json` 存在才会原样复制到 `managed/models.local.json`, 不处理 CRLF, 也不受 `config.toml` 同步排除规则影响; 源文件缺失时会跳过并保留 managed 现状. 默认安装更新时, managed snapshot 存在才会原样复制并覆盖目标文件; snapshot 缺失时会跳过并保留目标现状.

默认安装后若目标目录中有 `models.local.json` (来自 snapshot 或目标原有文件), 安装器会将目标 `config.toml` 的 `model_catalog_json` 设置为该文件的绝对路径, 包括使用 `-TargetCodexPath` 指定的自定义目录. `-DryRun` 显示同一实际目标路径, 不写入临时目录路径. 若两处都没有该文件, 安装器不会更改此配置项.

## config.toml 同步策略

配置 snapshot 由三个必需的 TOML 文件组成. `managed/config.toml` 存放基础配置, `managed/config-multi-agent.toml` 存放上述子代理覆盖, `managed/config-thread-memory.toml` 仅存放显式的 `[features.token_budget]` table 及其子项. 片段允许为空, 表示不安装该配置. 安装器根据目标安装前的配置决定是否组合该片段, 并在目标目录生成单个 `config.toml`.

同步脚本不会上传完整的 `config.toml`. 默认只同步 `managed/config.toml` 中已经管理的顶层配置, 并排除 `features.multi_agent_v2`, `features.token_budget` 及下方列出的配置. 基础快照和本机均有 `[features]` 时, 即使筛选后为空仍保留该 table, 以便后续同步普通 feature. `apps` 整张 table 都不会上传. `mcp_servers`, `plugins` 和 `marketplaces` 按仓库中已经管理的名称过滤, 本地新增的条目不会自动进入仓库. `mcp_servers` 筛选后为空时省略整个配置项. `hooks` 只同步 managed snapshot 已管理的字段.

仅在本地 `[plugins."thread-memory@jxx-codex-plugins"]` 的 `enabled` 为布尔值 `true`, 且本地配置使用显式 `[features.token_budget]` table 时, 才同步 `managed/config-thread-memory.toml`. 插件未启用、未配置、本地缺少该 table 或使用旧式 dotted key/inline table 等定义时, 保留已有片段的原文.

安装时, `config.toml` 使用 syntax-preserving merge. 输入和生成的 TOML 均通过严格的语法校验, 写入前还会验证生成内容的语义. `mcp_servers`, `plugins` 和 `marketplaces` 按名称合并, `hooks` 按 snapshot 管理的字段合并. 以下配置有专门的移除规则.

- 始终移除 `model_context_window` 和 `notice.model_migrations`.
- 仅在目标 `config.toml` 安装前的 `[plugins."thread-memory@jxx-codex-plugins"]` 中的 `enabled` 为布尔值 `true` 时, 才应用 `managed/config-thread-memory.toml` 中的显式 `[features.token_budget]` table. 目标中已有的旧式 dotted key/inline table 等定义会被清理, 满足安装条件时以显式 table 替换. 插件未启用或片段为空时, 移除目标配置中的整个 `features.token_budget` 及其子项. 基础快照缺少 `[features]` 时, 保留目标的其他 feature.
- `managed/config.toml` 缺少顶层 `agents` 时, 删除本地整个 `agents` 配置及其所有子项. 快照定义 `agents` 时, 按快照整表替换, 移除本地独有的子项.
- 发布同步和安装都移除各自输出中的 `plugins."context-window-rollover-reminder@jxx-codex-plugins"`, 以及 `hooks.state` 下以 `context-window-rollover-reminder@jxx-codex-plugins:` 开头的全部条目. 共享的 `marketplaces.jxx-codex-plugins` 继续按现有规则同步和合并. 清理范围限于输出的 `config.toml`.

其他未管理或未变化的顶层条目/表块会保留原始引号, 注释, 布局和行尾. `node_repl` 不参与同步, 因而保留目标文件中的原文.

安装时在 TOML 对象层组合配置, `multi_agent_v2` 在其他 feature 子表之前, `token_budget` 追加为 `features` 的末项. 安装生成的 managed 更新片段遵循组合后的顺序; 与目标 dotted key 的隐式 table 定义冲突时, 在原作用域生成需要更新的字段. publish-sync 分别保留三个 TOML snapshot 文件中已有字段的顺序, 包括嵌套表和 allowlisted MCP child; 允许同步的新增字段按本地顺序追加, 字段值和数组元素顺序以本地配置为准. 顶层条目和 MCP child 仍受现有 allowlist 限制. 未管理的目标顶层条目/表块保留原文中的相对位置.

例如, 本机包含 `apps.github`, `apps.local_app`, `mcp_servers.docs` 和 `mcp_servers.local_mcp`, 仓库已管理 `mcp_servers.docs`:

| 操作 | `apps` | `mcp_servers` |
| --- | --- | --- |
| 同步 | `apps` 整张 table 不会上传, 包括 `github`, `local_app` 和 `_default`. | 只采集 `docs`; `local_mcp` 不会上传. |
| 安装更新 | 正常发布的 snapshot 不包含 `apps`, 因此本机 `apps` 会完整保留. | 按名称合并; `docs` 更新同名配置, 本机独有的 `local_mcp` 保留. |

以下配置不会同步到 GitHub:

| 类型 | 配置 |
| --- | --- |
| 顶层配置 | `projects`, `model`, `model_context_window`, `model_reasoning_effort`, `model_catalog_json`, `service_tier`, `plan_mode_reasoning_effort`, `apps` |
| 嵌套配置 | `notice.model_migrations`, `sandbox_workspace_write.writable_roots` |
| 本地专属配置 | `features.workspace_dependencies`, `features.apps`, `tui.model_availability_nux` |

例如, 以下配置均不会同步:

```toml
model = "local-model"
model_context_window = 200000
model_reasoning_effort = "high"
model_catalog_json = "C:\\path\\to\\models.json"
service_tier = "default"
plan_mode_reasoning_effort = "high"

[projects."C:\\path\\to\\project"]
trust_level = "trusted"

[notice.model_migrations]
"old-model" = "new-model"

[sandbox_workspace_write]
writable_roots = ["C:\\local-workspace"]

[tui.model_availability_nux]
"model-name" = 1

[apps._default]
enabled = false

[features]
workspace_dependencies = false
apps = false
```

备份会原样保留上述配置. 安装更新时, `features.workspace_dependencies`, `features.apps`, `tui.model_availability_nux`, `projects`, `service_tier`, `plan_mode_reasoning_effort` 和 `sandbox_workspace_write.writable_roots` 保留本机值.

请勿在此仓库中存储 secret.
